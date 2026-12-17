package minecraftmarket

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	Modrinth   = "modrinth"
	CurseForge = "curseforge"

	modrinthAPI   = "https://api.modrinth.com/v2"
	curseForgeAPI = "https://api.curseforge.com/v1"
	maxResponse   = 8 << 20
)

var (
	ErrInvalid     = errors.New("市场选择不可用")
	ErrUnavailable = errors.New("官方市场暂不可用")
)

type Target struct {
	Core             string `json:"core"`
	MinecraftVersion string `json:"minecraftVersion"`
}

type Selection struct {
	Source    string `json:"source"`
	ProjectID string `json:"projectId"`
	VersionID string `json:"versionId"`
	FileID    string `json:"fileId"`
}

type Dependency struct {
	ProjectID string `json:"projectId"`
	VersionID string `json:"versionId,omitempty"`
}

type File struct {
	FileID    string       `json:"fileId"`
	Name      string       `json:"name"`
	Size      int64        `json:"size"`
	Required  []Dependency `json:"required"`
	Conflicts []Dependency `json:"conflicts"`
	Blockers  []string     `json:"blockers"`
}

type Project struct {
	Source      string `json:"source"`
	ProjectID   string `json:"projectId"`
	Title       string `json:"title"`
	Description string `json:"description"`
}

type Version struct {
	VersionID string `json:"versionId"`
	Name      string `json:"name"`
	Files     []File `json:"files"`
}

// Artifact 只供后端准备节点票据，公有接口只使用 File。
type Artifact struct {
	File
	Selection  Selection `json:"-"`
	Algorithm  string    `json:"-"`
	Digest     string    `json:"-"`
	URL        string    `json:"-"`
	ServerSide bool      `json:"serverSide"`
}

type Client struct {
	http          *http.Client
	curseForgeKey string
}

func New(curseForgeKey string) *Client {
	return &Client{
		http: &http.Client{
			Timeout:       8 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		curseForgeKey: strings.TrimSpace(curseForgeKey),
	}
}

func (c *Client) Sources() []string {
	if c.curseForgeKey != "" {
		return []string{Modrinth, CurseForge}
	}
	return []string{Modrinth}
}

func (c *Client) Search(ctx context.Context, target Target, source, query string) ([]Project, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	source, err := c.validate(target, source)
	if err != nil {
		return nil, err
	}
	query = strings.TrimSpace(query)
	if len(query) > 256 || strings.ContainsFunc(query, unicode.IsControl) {
		return nil, invalid("市场搜索关键词过长或含控制字符")
	}
	if source == CurseForge {
		return c.searchCurseForge(ctx, target, query)
	}
	return c.searchModrinth(ctx, target, query)
}

func (c *Client) Versions(ctx context.Context, target Target, source, projectID string) ([]Version, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	source, err := c.validate(target, source)
	if err != nil {
		return nil, err
	}
	if !marketID(source, projectID) {
		return nil, invalid("市场项目编号格式无效")
	}
	if source == CurseForge {
		return c.curseForgeVersions(ctx, target, projectID)
	}
	return c.modrinthVersions(ctx, target, projectID)
}

func (c *Client) Resolve(ctx context.Context, target Target, selection Selection) (Artifact, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	source, err := c.validate(target, selection.Source)
	if err != nil {
		return Artifact{}, err
	}
	selection.Source = source
	if !marketID(source, selection.ProjectID) || !marketID(source, selection.VersionID) ||
		!fileID(source, selection.FileID) {
		return Artifact{}, invalid("市场项目、版本或文件编号格式无效")
	}
	if source == CurseForge {
		return c.resolveCurseForge(ctx, target, selection)
	}
	selection.FileID = strings.ToLower(selection.FileID)
	return c.resolveModrinth(ctx, target, selection)
}

// pluginCores 与 modCores 列出可按实例预设匹配、并能从官方市场安装的加载器；
// 插件类写入 plugins/，模组类写入 mods/。其他核心不支持市场安装。
var (
	pluginCores = []string{"paper", "spigot", "bukkit", "purpur", "folia", "leaves", "pufferfish"}
	modCores    = []string{"fabric", "forge", "neoforge"}
)

func IsPluginCore(core string) bool { return slices.Contains(pluginCores, core) }

func IsValidCore(core string) bool { return IsPluginCore(core) || slices.Contains(modCores, core) }

// ValidMinecraftVersion 只核对市场查询接受的版本记号，不推断或补全版本。
func ValidMinecraftVersion(version string) bool { return token(version, "._+-") }

func (c *Client) validate(target Target, source string) (string, error) {
	if !IsValidCore(target.Core) {
		return "", invalid("目标核心不支持市场安装，请选择 Paper、Spigot、Bukkit、Purpur、Folia、Leaves、Pufferfish、Fabric、Forge 或 NeoForge 实例")
	}
	if !ValidMinecraftVersion(target.MinecraftVersion) {
		return "", invalid("目标 Minecraft 版本未核实或格式无效")
	}
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "", Modrinth:
		return Modrinth, nil
	case CurseForge:
		if c.curseForgeKey != "" {
			return CurseForge, nil
		}
		return "", invalid("面板尚未配置获授权的 CurseForge 官方 API Key，请配置后重试或选择 Modrinth")
	default:
		return "", invalid("不支持所选市场，请重新选择")
	}
}

func (c *Client) get(ctx context.Context, source, step, path string, query url.Values, result any) error {
	base, name := modrinthAPI, "Modrinth"
	if source == CurseForge {
		base, name = curseForgeAPI, "CurseForge"
	}
	endpoint := base + path
	if len(query) != 0 {
		endpoint += "?" + query.Encode()
	}
	unavailable := func(reason string) error {
		return fmt.Errorf("%w：%s%s失败，%s", ErrUnavailable, name, step, reason)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return unavailable("无法生成官方请求，请刷新后重试")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "GSManagerXZ/GSM-panel (https://github.com/GSManagerXZ/GSM-panel)")
	if source == CurseForge {
		req.Header.Set("x-api-key", c.curseForgeKey)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		// 不传递可能带网址及认证信息的传输层错误。
		if errors.Is(err, context.Canceled) {
			return fmt.Errorf("%s%s已取消：%w", name, step, context.Canceled)
		}
		return unavailable("连接失败或请求超时，请稍后重试")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound, http.StatusGone:
		return invalid(name + step + "未找到所选内容，请刷新市场后重新选择")
	case http.StatusUnauthorized, http.StatusForbidden:
		return unavailable("官方接口拒绝访问，请核对市场授权")
	case http.StatusTooManyRequests:
		return unavailable("官方接口限流，请稍后重试")
	default:
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			return unavailable("官方接口返回重定向，已拒绝跟随")
		}
		return unavailable(fmt.Sprintf("官方接口返回 HTTP %d，请稍后重试", resp.StatusCode))
	}
	if resp.ContentLength > maxResponse {
		return unavailable("响应超过大小上限，请缩小查询范围")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		return unavailable("读取响应中断，请稍后重试")
	}
	if len(body) > maxResponse {
		return unavailable("响应超过大小上限，请缩小查询范围")
	}
	if bytes.Equal(bytes.TrimSpace(body), []byte("null")) || json.Unmarshal(body, result) != nil {
		return unavailable("官方响应格式无效，请稍后重试")
	}
	return nil
}

func invalid(reason string) error { return fmt.Errorf("%w：%s", ErrInvalid, reason) }

func unavailableMetadata(reason string) error {
	return fmt.Errorf("%w：%s，请稍后重试", ErrUnavailable, reason)
}

func marketID(source, id string) bool {
	if source == Modrinth {
		return token(id, "")
	}
	return curseForgeID(id)
}

func token(s, extra string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for i := range len(s) {
		b := s[i]
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte(extra, b) >= 0) {
			return false
		}
	}
	return s != "." && s != ".."
}

func fileID(source, s string) bool {
	if source == CurseForge {
		return marketID(source, s)
	}
	return (len(s) == 128 || len(s) == 64 || len(s) == 40) && isHex(s)
}

func isHex(s string) bool {
	_, err := hex.DecodeString(s)
	return err == nil
}

func strongestHash(hashes map[string]string) (algorithm, digest string) {
	for _, hash := range []struct {
		name string
		size int
	}{{"sha512", 128}, {"sha256", 64}, {"sha1", 40}} {
		if value, ok := hashes[hash.name]; ok {
			if len(value) != hash.size || !isHex(value) {
				return "", ""
			}
			return hash.name, strings.ToLower(value)
		}
	}
	return "", ""
}

func validateFile(file *File, digest, address string) {
	if !jarName(file.Name) {
		file.Blockers = append(file.Blockers, "上游文件不是可安全写入的单个 JAR 文件名")
	}
	if file.Size <= 0 || file.Size > 256<<20 {
		file.Blockers = append(file.Blockers, "上游文件大小缺失或不在 1 字节至 256 MiB 范围内")
	}
	if digest == "" {
		file.Blockers = append(file.Blockers, "上游未提供有效的 SHA-512、SHA-256 或 SHA-1 摘要")
	}
	parsed, err := url.Parse(address)
	if err != nil || len(address) > 8192 || !strings.HasPrefix(address, "https://") ||
		parsed.Hostname() == "" || len(parsed.Path) <= 1 || parsed.User != nil ||
		strings.ContainsAny(address, "#\\") || strings.ContainsFunc(address, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}) {
		file.Blockers = append(file.Blockers, "上游未提供有效的无嵌入账号凭据 HTTPS 文件地址")
	}
}

func jarName(name string) bool {
	if len(name) <= 4 || len(name) > 255 || !strings.HasSuffix(strings.ToLower(name), ".jar") ||
		strings.ContainsAny(name, `/\:?*"<>|`) || strings.ContainsFunc(name, unicode.IsControl) {
		return false
	}
	stem, _, _ := strings.Cut(name, ".")
	stem = strings.ToUpper(strings.TrimRightFunc(stem, unicode.IsSpace))
	switch stem {
	case "CON", "AUX", "PRN", "NUL", "CONIN$", "CONOUT$":
		return false
	}
	if strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT") {
		suffix := stem[3:]
		return utf8.RuneCountInString(suffix) != 1 || !strings.Contains("123456789¹²³", suffix)
	}
	return true
}
