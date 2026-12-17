package systemupgrade

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

const (
	windowsInnerPath = "gsmanager-windows-x86_64.zip"
	linuxInnerPath   = "gsmanager-linux-x86_64.tar.gz"
	fileBundlePath   = "web-upgrade/file-components-linux-x86_64.tar.gz"
)

type ArchiveSlice struct {
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type Distribution struct {
	Main           ArchiveSlice  `json:"main"`
	FileComponents *ArchiveSlice `json:"fileComponents,omitempty"`
	FileResult     *Result       `json:"-"`
}

// MainArchive 返回真正签名和提交给节点/本机更新器的字节范围，而非外层摘要。
func (r Result) MainArchive() ArchiveSlice {
	if r.Distribution != nil {
		return r.Distribution.Main
	}
	return ArchiveSlice{0, r.ArchiveSize, r.ArchiveSHA256}
}

func (m *Manager) ReleaseArchivePath(id string) string {
	if !validInspectionID(id) {
		return ""
	}
	return filepath.Join(m.dir, "release-"+id+".archive")
}

// StageReleaseArchive 只保留将交给独立面板更新器的签名内包。
// 调用者须持有原预检的 ClaimArchive，并串行化同一面板上的交接。
func (m *Manager) StageReleaseArchive(ctx context.Context, id, inspectionID string, part ArchiveSlice) error {
	name := m.ReleaseArchivePath(id)
	if name == "" || !validInspectionID(inspectionID) || part.Offset < 0 || part.Size <= 0 || part.Size > MaxCompressed-part.Offset {
		return ErrApplyUnavailable
	}
	input, err := os.Open(m.archivePath(inspectionID))
	if err != nil {
		return err
	}
	defer input.Close()
	if err := syncedFile(name, func(output *os.File) error {
		hash := sha256.New()
		n, err := io.Copy(io.MultiWriter(output, hash), io.NewSectionReader(cancelReaderAt{ctx, input}, part.Offset, part.Size))
		if err != nil {
			return err
		}
		if n != part.Size || hex.EncodeToString(hash.Sum(nil)) != part.SHA256 {
			return errors.New("签名面板内包与已确认的大小或摘要不同")
		}
		return nil
	}); err != nil {
		return err
	}
	return syncDir(m.dir)
}

func (m *Manager) PruneReleaseArchives(keep func(string) (bool, error)) error {
	items, err := os.ReadDir(m.dir)
	if err != nil {
		return err
	}
	for _, item := range items {
		id, ok := strings.CutPrefix(item.Name(), "release-")
		id, suffix := strings.CutSuffix(id, ".archive")
		if !ok || !suffix || !validInspectionID(id) {
			continue
		}
		want, err := keep(id)
		if err != nil {
			return err
		}
		if !want {
			if err := os.Remove(m.ReleaseArchivePath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
	}
	return nil
}

func analyzeDistribution(ctx context.Context, file io.ReaderAt, size int64, current Target, panelKey, nodeKey []byte) (Result, error) {
	r := cancelReaderAt{ctx, file}
	var magic [4]byte
	if size < 4 || size > MaxCompressed || !readAt(r, magic[:], 0) || string(magic[:]) != "PK\x03\x04" {
		return analyzeWithKeys(ctx, file, size, current, panelKey, nodeKey)
	}
	entries, err := zipIndex(r, size)
	if err != nil {
		return analyzeWithKeys(ctx, file, size, current, panelKey, nodeKey)
	}
	var main, combo zipEntry
	for _, e := range entries {
		switch strings.ToLower(e.name) {
		case windowsInnerPath, linuxInnerPath:
			if main.name != "" || e.name != strings.ToLower(e.name) {
				return Result{}, errors.New("完整发行 ZIP 的签名内包路径重复或不规范")
			}
			main = e
		case fileBundlePath:
			if combo.name != "" || e.name != fileBundlePath {
				return Result{}, errors.New("完整发行 ZIP 的 Linux 文件组合路径重复或不规范")
			}
			combo = e
		}
	}
	if main.name == "" && combo.name == "" {
		return analyzeWithKeys(ctx, file, size, current, panelKey, nodeKey)
	}
	if main.name == "" || combo.name != "" && main.name != linuxInnerPath {
		return Result{}, errors.New("完整发行 ZIP 缺少匹配平台的签名内包")
	}
	if n, err := r.ReadAt(magic[:1], size); n != 0 || err != io.EOF {
		return Result{}, errors.New("完整发行 ZIP 的实际大小与记录不符")
	}
	c := catalog{names: map[string]pathKind{}, files: map[string]string{}, dirs: map[string]bool{}, plugins: map[string]checkedPlugin{}, distribution: true}
	for _, e := range entries {
		if (e.name == main.name || e.name == combo.name) && (e.dir || e.method != 0 || e.size < 4) {
			return Result{}, errors.New("完整发行 ZIP 的签名归档须为非空的 Store 普通文件")
		}
		if err := readZIPEntry(r, e, &c); err != nil {
			return Result{}, fmt.Errorf("完整发行 ZIP 条目无效：%w", err)
		}
	}
	if _, ok := c.files[manifestPath]; ok {
		return Result{}, errors.New("完整发行 ZIP 不能同时声明裸归档的根清单")
	}
	inspect := func(e zipEntry) (Result, error) {
		return analyzeWithKeys(ctx, io.NewSectionReader(r, e.data, e.size), e.size, current, panelKey, nodeKey)
	}
	result, err := inspect(main)
	if err != nil {
		return Result{}, fmt.Errorf("签名内包校验失败：%w", err)
	}
	if (main.name == linuxInnerPath) != (result.TargetOS == "linux") ||
		result.TargetArch != "x86_64" || result.ManifestVersion != 3 || result.Panel == nil || len(result.signature) == 0 || !hasReleaseAgent(result) {
		return Result{}, errors.New("完整发行 ZIP 的签名内包缺少发行签名或完整组件，或平台不符")
	}
	result.Distribution = &Distribution{Main: ArchiveSlice{main.data, main.size, result.ArchiveSHA256}}
	if combo.name != "" {
		files, err := inspect(combo)
		if err != nil {
			return Result{}, fmt.Errorf("Linux 文件组合校验失败：%w", err)
		}
		if !matchingFileComponents(result.manifest, files.manifest) ||
			!(result.keyID != "" && result.keyID == files.keyID || result.NodeSigningKeyID != "" && result.NodeSigningKeyID == files.NodeSigningKeyID) {
			return Result{}, errors.New("Linux 文件组合的签名不受信，或组件与同批内包不符；请换用正确的完整发行 ZIP")
		}
		result.Distribution.FileComponents = &ArchiveSlice{combo.data, combo.size, files.ArchiveSHA256}
		result.Distribution.FileResult = &files
	}
	h := sha256.New()
	if n, err := io.Copy(h, io.NewSectionReader(r, 0, size)); err != nil || n != size {
		return Result{}, errors.New("无法计算完整发行 ZIP 的 SHA-256")
	}
	result.ArchiveSHA256 = hex.EncodeToString(h.Sum(nil))
	result.ArchiveSize = size
	return result, nil
}

func hasReleaseAgent(r Result) bool {
	for _, component := range r.NodeComponents {
		if component.ID == "gsm-agent" && component.Kind == "agent" {
			return true
		}
	}
	return false
}

func matchingFileComponents(main, combo releaseManifest) bool {
	if combo.FormatVersion != 2 || combo.OS != "linux" || combo.Arch != "x86_64" || len(combo.Components) != 2 {
		return false
	}
	matched := 0
	for _, c := range combo.Components {
		if !(c.ID == "file.manager" && c.Kind == "plugin" || c.ID == "gsm-file-executor" && c.Kind == "fileExecutor") {
			return false
		}
		for _, other := range main.Components {
			if other.ID == c.ID && reflect.DeepEqual(c, other) {
				matched++
			}
		}
	}
	for _, file := range combo.Files {
		found := false
		for _, other := range main.Files {
			found = found || file == other
		}
		if !found {
			return false
		}
	}
	return matched == 2
}
