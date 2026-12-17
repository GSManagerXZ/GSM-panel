// Package systemupgrade 只读校验离线发行包，不接触宿主安装状态。
package systemupgrade

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"strings"
)

const (
	MaxCompressed = 1 << 30
	maxPayload    = 2 << 30
	maxFile       = 512 << 20
	maxJSON       = 1 << 20
	maxEntries    = 4096
	maxPath       = 512
	manifestPath  = "release-manifest.json"
	signaturePath = "release-signature.json"
)

// Target 是预览时使用的当前面板版本、平台和数据库 schema。
type Target struct {
	OS, Arch, Version string
	Schema            int
}

type Result struct {
	ArchiveSHA256          string `json:"archiveSha256"`
	ArchiveSize            int64  `json:"-"`
	TargetOS               string `json:"targetOS"`
	TargetArch             string `json:"targetArch"`
	ManifestVersion        uint32 `json:"manifestVersion"`
	SignatureStatus        string `json:"signatureStatus"`
	NodeSignatureStatus    string `json:"nodeSignatureStatus,omitempty"`
	NodeSigningKeyID       string `json:"nodeSigningKeyId,omitempty"`
	ApplyAvailable         bool   `json:"applyAvailable"`
	ApplyUnavailableReason string `json:"applyUnavailableReason,omitempty"`
	keyID                  string
	componentSHA256        string
	manifest               releaseManifest
	plugins                map[string]pluginManifest
	signature              []byte
	Distribution           *Distribution `json:"distribution,omitempty"`
	Upgradeable            bool          `json:"upgradeable"`
	Panel                  *Panel        `json:"panel,omitempty"`
	NodeComponents         []Component   `json:"nodeComponents"`
	AuxiliaryComponents    []Component   `json:"auxiliaryComponents"`
}

func (r Result) VerifiedSigningKeyID() string { return r.keyID }
func (r Result) PanelBuildSHA256() string     { return r.componentSHA256 }

func (r Result) PluginBuildSHA256(id string) string {
	for _, component := range r.manifest.Components {
		if component.ID == id && component.PackageDigest != nil {
			return *component.PackageDigest
		}
	}
	return ""
}

type Component struct {
	ID           string       `json:"id"`
	Kind         string       `json:"kind"`
	Version      string       `json:"version"`
	Dependencies []Dependency `json:"dependencies"`
}

type Dependency struct {
	ID       string  `json:"id"`
	IPCMajor *uint32 `json:"ipcMajor,omitempty"`
}

type Panel struct {
	Version        string   `json:"version"`
	PanelSchema    int      `json:"panelSchema"`
	CurrentVersion string   `json:"currentVersion"`
	CurrentSchema  int      `json:"currentSchema"`
	CurrentOS      string   `json:"currentOS"`
	CurrentArch    string   `json:"currentArch"`
	Compatible     bool     `json:"compatible"`
	Mismatches     []string `json:"mismatches"`
}

// Analyze 校验封存的归档；r 的内容必须在调用期间保持不变，size 为实际压缩大小。
func Analyze(ctx context.Context, r io.ReaderAt, size int64, current Target) (Result, error) {
	return analyzeDistribution(ctx, r, size, current, nil, nil)
}

func analyzeWithKeys(ctx context.Context, r io.ReaderAt, size int64, current Target, panelKey, nodeKey []byte) (result Result, err error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	defer func() {
		if canceled := ctx.Err(); canceled != nil {
			result, err = Result{}, canceled
		}
	}()
	reader := cancelReaderAt{ctx, r}
	if size < 4 || size > MaxCompressed {
		return Result{}, errors.New("归档压缩大小无效或超过上限")
	}
	var magic [4]byte
	if !readAt(reader, magic[:], 0) {
		return Result{}, errors.New("读取归档头失败")
	}
	var targetOS string
	switch {
	case string(magic[:]) == "PK\x03\x04":
		targetOS = "windows"
	case bytes.Equal(magic[:2], []byte{0x1f, 0x8b}):
		targetOS = "linux"
	default:
		return Result{}, errors.New("无法识别归档格式；需要 ZIP 或 TAR.GZ")
	}
	if n, err := reader.ReadAt(magic[:1], size); n != 0 || err != io.EOF {
		return Result{}, errors.New("压缩归档实际大小与记录不符")
	}
	h := sha256.New()
	input := io.NewSectionReader(reader, 0, size)
	c := catalog{names: map[string]pathKind{}, files: map[string]string{}, dirs: map[string]bool{}, plugins: map[string]checkedPlugin{}}
	if targetOS == "windows" {
		if n, err := io.Copy(h, input); err != nil || n != size {
			return Result{}, errors.New("读取压缩归档或计算摘要失败")
		}
		if err := walkZIP(reader, size, &c); err != nil {
			return Result{}, err
		}
	} else {
		if err := walkTAR(ctx, io.TeeReader(input, h), &c); err != nil {
			return Result{}, err
		}
		if n, _ := input.Seek(0, io.SeekCurrent); n != size {
			return Result{}, errors.New("压缩归档实际大小与记录不符")
		}
	}
	result, err = c.result(hex.EncodeToString(h.Sum(nil)), targetOS, current)
	if err == nil {
		result.ArchiveSize = size
		result.signature = c.signature
		if verifySignature(c.manifest, c.signature, panelKey) {
			result.SignatureStatus = "verified"
			result.keyID = keyID(panelKey)
		}
		if len(result.NodeComponents) != 0 {
			result.NodeSignatureStatus, result.NodeSigningKeyID = releaseSignatureStatus(c.manifest, c.signature, nodeKey)
		}
	}
	return result, err
}

type pathKind struct {
	name string
	dir  bool
}

type catalog struct {
	names        map[string]pathKind
	files        map[string]string
	dirs         map[string]bool
	plugins      map[string]checkedPlugin
	manifest     []byte
	signature    []byte
	entries      int
	declared     int64
	actual       int64
	distribution bool
}

func (c *catalog) add(name string, dir bool, size int64, r io.Reader) error {
	if !safePath(name) {
		return errors.New("归档包含不安全或不规范的路径")
	}
	root, _, _ := strings.Cut(name, "/")
	if strings.EqualFold(root, signaturePath) && (name != signaturePath || dir || size < 1 || size > 4096) {
		return errors.New("发行签名的路径、类型或大小无效")
	}
	if strings.EqualFold(root, manifestPath) && (name != manifestPath || dir || size < 1 || size > maxJSON) {
		return errors.New("发行清单的路径、类型或大小无效")
	}
	c.entries++
	limit := int64(maxFile)
	if c.distribution && (name == windowsInnerPath || name == linuxInnerPath || name == fileBundlePath) {
		limit = MaxCompressed
	}
	if c.entries > maxEntries || size < 0 || size > limit || (dir && size != 0) || size > maxPayload-c.declared {
		return errors.New("归档条目数量、类型或声明大小超限")
	}
	c.declared += size
	for i := 0; i < len(name); i++ {
		if name[i] == '/' && !c.record(name[:i], true) {
			return errors.New("归档包含大小写路径别名或文件目录冲突")
		}
	}
	if !c.record(name, dir) {
		return errors.New("归档包含大小写路径别名或文件目录冲突")
	}
	if _, exists := c.files[name]; exists || c.dirs[name] {
		return errors.New("归档包含重复条目")
	}

	h := sha256.New()
	var data bytes.Buffer
	pluginPath := strings.HasPrefix(name, "plugins/") && strings.HasSuffix(name, "/plugin.json") && strings.Count(name, "/") == 2
	var sink io.Writer = h
	if !dir && (name == manifestPath || name == signaturePath || pluginPath) {
		if size > maxJSON {
			return errors.New("清单条目超过大小上限")
		}
		sink = io.MultiWriter(h, &data)
	}
	// 多读一个字节既检测虚报大小，也让解压器核对流尾。
	n, err := io.Copy(sink, io.LimitReader(r, size+1))
	if err != nil || n != size || n > maxPayload-c.actual {
		return errors.New("归档实际载荷大小不符或压缩数据损坏")
	}
	c.actual += n
	if dir {
		c.dirs[name] = true
		return nil
	}
	c.files[name] = hex.EncodeToString(h.Sum(nil))
	if name == manifestPath {
		c.manifest = data.Bytes()
	} else if name == signaturePath {
		c.signature = data.Bytes()
	} else if pluginPath {
		p, err := inspectPlugin(data.Bytes())
		if err != nil {
			return err
		}
		c.plugins[name] = p
	}
	return nil
}

func (c *catalog) record(name string, dir bool) bool {
	key := strings.ToLower(name)
	want := pathKind{name, dir}
	if existing, ok := c.names[key]; ok {
		return existing == want
	}
	c.names[key] = want
	return true
}

func asciiAlnum(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9'
}

func asciiSet(s, extra string) bool {
	for i := 0; i < len(s); i++ {
		if !asciiAlnum(s[i]) && strings.IndexByte(extra, s[i]) < 0 {
			return false
		}
	}
	return true
}

func segment(s string) bool {
	if len(s) == 0 || len(s) > 255 || strings.HasSuffix(s, ".") || !asciiSet(s, ".-_") {
		return false
	}
	stem, _, _ := strings.Cut(strings.ToUpper(s), ".")
	switch stem {
	case "CON", "PRN", "AUX", "NUL":
		return false
	}
	return !(len(stem) == 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) && stem[3] >= '0' && stem[3] <= '9')
}

func safePath(s string) bool {
	if len(s) > maxPath || strings.Count(s, "/") >= 32 {
		return false
	}
	for _, part := range strings.Split(s, "/") {
		if !segment(part) {
			return false
		}
	}
	return true
}

func validID(s string) bool {
	return len(s) <= 120 && segment(s) && asciiAlnum(s[0])
}

func validVersion(s string) bool {
	return len(s) > 0 && len(s) <= 100 && asciiSet(s, ".-_+")
}

func validDigest(s string) bool {
	return len(s) == 64 && strings.IndexFunc(s, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) == -1
}
