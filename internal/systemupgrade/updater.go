package systemupgrade

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const UpdaterDirEnv = "GSM_PANEL_UPDATER_DIR"

var ErrApplyUnavailable = errors.New("无法应用面板升级，请重新预检并核对本机发行信任")
var ErrApplyBusy = errors.New("已有面板升级待对账，请先核对原升级结果")

type Updater struct {
	dir, currentSHA256 string
}

func (u *Updater) CurrentBuildSHA256() string {
	if u == nil {
		return ""
	}
	return u.currentSHA256
}

type upgradeRequest struct {
	ID                  string `json:"id"`
	ArchiveSHA256       string `json:"archiveSha256"`
	ExpectedPanelSHA256 string `json:"expectedPanelSha256"`
	ComponentSHA256     string `json:"componentSha256"`
}

type Receipt struct {
	ID            string `json:"id"`
	ArchiveSHA256 string `json:"archiveSha256"`
	Status        string `json:"status"`
}

func OpenUpdater(dir string) (*Updater, error) {
	if dir == "" {
		return nil, nil
	}
	if !filepath.IsAbs(dir) || (runtime.GOOS != "windows" && runtime.GOOS != "linux") || runtime.GOARCH != "amd64" {
		return nil, errors.New("面板更新执行器仅支持受管 Windows/Linux x86_64 安装")
	}
	name, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if runtime.GOOS == "linux" {
		name = "/proc/self/exe"
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return nil, err
	}
	return &Updater{dir: filepath.Clean(dir), currentSHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

func readBounded(name string, limit int64) ([]byte, error) {
	info, err := os.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, errors.New("更新资料类型或大小无效")
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return nil, errors.New("更新资料在读取时已变化")
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err == nil && int64(len(data)) != info.Size() {
		return nil, errors.New("更新资料大小在读取时已变化")
	}
	return data, err
}

func (u *Updater) trust() []byte {
	if u == nil {
		return nil
	}
	data, err := readBounded(filepath.Join(u.dir, "trust.hex"), 128)
	value := strings.TrimSpace(string(data))
	if err != nil || !validDigest(value) {
		return nil
	}
	key, _ := hex.DecodeString(value)
	return key
}

func (u *Updater) available() bool {
	if u == nil {
		return false
	}
	for _, path := range []string{u.dir, u.inbox(), filepath.Join(u.dir, "results")} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return updaterReady(u.dir)
}

func (u *Updater) Inspect(ctx context.Context, file io.ReaderAt, size int64, target Target) (Result, error) {
	return u.InspectWithPluginSigning(ctx, file, size, target, nil)
}

func (u *Updater) InspectWithPluginSigning(ctx context.Context, file io.ReaderAt, size int64, target Target, signing *PluginSigning) (Result, error) {
	trusted := u.trust()
	var nodeKey []byte
	if signing != nil {
		nodeKey = signing.key
	}
	result, err := analyzeDistribution(ctx, file, size, target, trusted, nodeKey)
	if err != nil {
		return Result{}, err
	}
	switch {
	case result.Panel == nil:
		result.ApplyUnavailableReason = "发行包不包含面板组件"
	case !result.Panel.Compatible:
		result.ApplyUnavailableReason = "面板平台、架构或数据库格式不兼容"
	case !u.available():
		result.ApplyUnavailableReason = "当前面板未接入本机更新执行器，请用新版统一安装入口检查运行环境"
	case result.componentSHA256 == u.currentSHA256:
		result.ApplyUnavailableReason = "当前面板已是该构建，无需重启"
	case len(trusted) == 0:
		result.ApplyUnavailableReason = "本机未配置受信发行公钥，请从统一安装入口设置"
	case result.SignatureStatus != "verified":
		result.ApplyUnavailableReason = "发行签名缺失或未通过本机受信公钥验证"
	default:
		result.ApplyAvailable = true
	}
	return result, nil
}

func (u *Updater) inbox() string            { return filepath.Join(u.dir, "inbox") }
func (u *Updater) draft(id string) string   { return filepath.Join(u.inbox(), ".request-"+id) }
func (u *Updater) archive(id string) string { return filepath.Join(u.inbox(), id+".archive") }

func syncedFile(name string, fill func(*os.File) error) error {
	f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	err = fill(f)
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return errors.Join(err, os.Remove(name))
	}
	return nil
}

// Draft 持久化未发布的请求。重启时仅用此标记确认请求从未交接，不重新发起升级。
func (u *Updater) Draft(id string, result Result) error {
	key := u.trust()
	if !validInspectionID(id) || !validDigest(result.ArchiveSHA256) || !validDigest(result.componentSHA256) ||
		!result.ApplyAvailable || !u.available() || len(key) == 0 || keyID(key) != result.keyID {
		return ErrApplyUnavailable
	}
	if _, err := os.Lstat(filepath.Join(u.inbox(), "request.json")); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return ErrApplyBusy
	}
	req := upgradeRequest{id, result.ArchiveSHA256, u.currentSHA256, result.componentSHA256}
	if err := syncedFile(u.draft(id), func(f *os.File) error { return json.NewEncoder(f).Encode(req) }); err != nil {
		return err
	}
	if err := syncDir(u.inbox()); err != nil {
		return errors.Join(err, u.RemoveDraftMarker(id))
	}
	return nil
}

func (u *Updater) Stage(ctx context.Context, id, source, digest string) error {
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	info, err := input.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > MaxCompressed {
		return errors.New("预检归档状态已变化")
	}
	return syncedFile(u.archive(id), func(output *os.File) error {
		h := sha256.New()
		r := cancelReaderAt{ctx, input}
		n, err := io.Copy(io.MultiWriter(output, h), io.NewSectionReader(r, 0, MaxCompressed+1))
		if err != nil {
			return err
		}
		if n != info.Size() || hex.EncodeToString(h.Sum(nil)) != digest {
			return errors.New("暂存归档与已确认的 SHA-256 不符")
		}
		return nil
	})
}

func (u *Updater) Publish(id string) (published bool, err error) {
	if err := syncDir(u.inbox()); err != nil {
		return false, err
	}
	if _, err := os.Lstat(filepath.Join(u.inbox(), "request.json")); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return false, err
		}
		return false, ErrApplyBusy
	}
	if err := publishRequest(u.draft(id), filepath.Join(u.inbox(), "request.json")); err != nil {
		return false, err
	}
	return true, syncDir(u.inbox())
}

func (u *Updater) AbortDraft(id string) error {
	if u == nil || !validInspectionID(id) {
		return ErrApplyUnavailable
	}
	// 保留未发布标记，直到对应数据库记录已终态，避免清理途中重启被误判为已交接。
	if err := os.Remove(u.archive(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (u *Updater) RemoveDraftMarker(id string) error {
	if u == nil || !validInspectionID(id) {
		return ErrApplyUnavailable
	}
	if err := os.Remove(u.draft(id)); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (u *Updater) Unpublished(id string) (bool, error) {
	if u == nil || !validInspectionID(id) {
		return false, nil
	}
	info, err := os.Lstat(u.draft(id))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return info.Mode().IsRegular(), nil
}

func (u *Updater) ReadReceipt(id, digest string) (Receipt, error) {
	if u == nil || !validInspectionID(id) || !validDigest(digest) {
		return Receipt{}, os.ErrNotExist
	}
	data, err := readBounded(filepath.Join(u.dir, "results", id+".json"), 4096)
	if err != nil {
		return Receipt{}, err
	}
	var result Receipt
	if !strictJSON(data, &result) || result.ID != id || result.ArchiveSHA256 != digest {
		return Receipt{}, errors.New("面板更新回执与原请求不符")
	}
	switch result.Status {
	case "succeeded", "failed", "rolled_back", "recovery_required":
		return result, nil
	default:
		return Receipt{}, fmt.Errorf("面板更新回执状态无效")
	}
}
