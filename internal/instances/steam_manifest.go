package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
)

const (
	steamManifestURL   = "https://web.files.xiaozhuhouses.asia/files/开源项目/GSManager4/" + market.Filename
	steamManifestLimit = 4 << 20
)

var (
	ErrSteamCatalogDownload = errors.New("下载 Steam 部署清单失败")
	ErrSteamCatalogWrite    = errors.New("保存 Steam 部署清单失败，请检查面板数据目录权限和磁盘后重试")
	ErrSteamCatalogStale    = errors.New("Steam 部署清单已变化，请刷新后重新选择游戏和启动命令")
)

type steamManifestState struct {
	path           string
	migrationError error        // 仅启动时赋值；有效本地清单不再读取旧预设。
	files          sync.RWMutex // Windows 读文件句柄关闭后才能替换同一文件。
	update         sync.Mutex
	download       func(context.Context) ([]byte, error) // 默认使用唯一项目发行地址。
	coverMu        sync.Mutex
	coverLoaded    bool
	coverLocal     bool
	coverModUnix   int64
	coverSize      int64
	coverByID      map[string]string
}

type SteamCatalogStatus struct {
	SHA256              string `json:"sha256"`
	GameCount           int    `json:"gameCount"`
	Source              string `json:"source"`
	OnlineAllowed       bool   `json:"onlineAllowed"`
	OnlineBlockedReason string `json:"onlineBlockedReason,omitempty"`
	Warning             string `json:"warning,omitempty"`
}

type steamManifestSnapshot struct {
	SteamCatalogStatus
	data    []byte
	games   []market.Game
	invalid error
}

// ConfigureSteamCatalog 在开始接收请求前迁移；已有统一清单和旧预设原件都不覆盖。
func (s *Service) ConfigureSteamCatalog(dataDir string) error {
	m := &s.steamManifest
	m.path = filepath.Join(dataDir, market.Filename)
	if _, err := os.Lstat(m.path); errors.Is(err, os.ErrNotExist) {
		old, err := readSteamManifestFile(filepath.Join(dataDir, legacySteamPresetsFilename))
		if !errors.Is(err, os.ErrNotExist) {
			if err == nil {
				var merged []byte
				merged, err = migrateSteamPresets(old)
				if err == nil && len(merged) > steamManifestLimit {
					err = errors.New("迁移后的 Steam 清单超过 4 MiB 上限")
				}
				if err == nil {
					_, err = market.Parse(merged)
				}
				if err == nil {
					err = writeSteamManifestFile(m.path, merged)
				}
			}
			if err != nil {
				m.migrationError = fmt.Errorf("迁移 Steam 本地启动预设失败，请修正旧文件并重启面板，或手动更新部署清单：%w", err)
				return m.migrationError
			}
		}
	}
	v, err := m.snapshot()
	if err != nil {
		return err
	}
	return v.invalid
}

func readSteamManifest(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, steamManifestLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > steamManifestLimit {
		return nil, errors.New("Steam 清单超过 4 MiB 上限")
	}
	return data, nil
}

func readSteamManifestFile(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return readSteamManifest(file)
}

func writeSteamManifestFile(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".steam-catalog-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func steamManifestSHA(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func validSteamManifestSHA(value string) bool {
	if len(value) != sha256.Size*2 || value != strings.ToLower(value) {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func buildSteamCoverIndex(games []market.Game) map[string]string {
	index := make(map[string]string, len(games))
	for _, g := range games {
		url := strings.TrimSpace(g.ImageURL)
		if url == "" {
			continue
		}
		index[strings.ToLower(g.ID())] = url
	}
	return index
}

// steamMarketImageURL 按当前生效的 Steam 清单（本地更新优先，否则内置清单）返回游戏封面地址；
// 仅按文件元信息缓存索引，不因列表/详情读取重复解析清单 JSON。
func (s *Service) steamMarketImageURL(marketGameID string) string {
	key := strings.ToLower(strings.TrimSpace(marketGameID))
	if key == "" {
		return ""
	}
	m := &s.steamManifest
	var hasLocal bool
	var modUnix, size int64
	if m.path != "" {
		if info, err := os.Stat(m.path); err == nil && !info.IsDir() {
			hasLocal = true
			modUnix = info.ModTime().UnixNano()
			size = info.Size()
		}
	}
	m.coverMu.Lock()
	defer m.coverMu.Unlock()
	if m.coverLoaded && m.coverLocal == hasLocal && (!hasLocal || (m.coverModUnix == modUnix && m.coverSize == size)) {
		return m.coverByID[key]
	}
	var games []market.Game
	if hasLocal {
		if snap, err := m.snapshot(); err == nil && snap.invalid == nil {
			games = snap.games
		}
	}
	if len(games) == 0 {
		if builtin, err := market.Catalog(); err == nil {
			games = builtin
		}
	}
	m.coverByID = buildSteamCoverIndex(games)
	m.coverLoaded = true
	m.coverLocal = hasLocal
	m.coverModUnix = modUnix
	m.coverSize = size
	return m.coverByID[key]
}

func (m *steamManifestState) snapshot() (steamManifestSnapshot, error) {
	m.files.RLock()
	defer m.files.RUnlock()
	return m.readSnapshot()
}

func (m *steamManifestState) readSnapshot() (steamManifestSnapshot, error) {
	var v steamManifestSnapshot
	var err error
	if m.path != "" {
		v.data, err = readSteamManifestFile(m.path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return v, fmt.Errorf("读取 Steam 部署清单失败，请检查面板数据目录中的文件后重试：%w", err)
		}
	}
	if v.data == nil {
		v.Source, v.data = "builtin", market.BuiltinData()
		v.games, v.invalid = market.Catalog()
		if v.invalid == nil {
			v.invalid = m.migrationError
		}
	} else {
		v.Source = "local"
		v.games, v.invalid = market.Parse(v.data)
	}
	v.SHA256 = steamManifestSHA(v.data)
	if v.invalid != nil {
		v.Warning = v.invalid.Error()
	} else {
		v.GameCount = len(v.games)
	}
	return v, nil
}

func (s *Service) steamDeploymentManifest() (steamManifestSnapshot, error) {
	v, err := s.steamManifest.snapshot()
	if err != nil {
		return v, catalogInvalid(err.Error())
	}
	if v.invalid != nil {
		return v, catalogInvalid(v.Warning)
	}
	return v, nil
}

func steamManifestStatus(v steamManifestSnapshot, reason string) SteamCatalogStatus {
	v.OnlineAllowed, v.OnlineBlockedReason = reason == "", reason
	return v.SteamCatalogStatus
}

func (s *Service) SteamCatalogStatus(a Actor, reason string) (SteamCatalogStatus, error) {
	if err := a.check(true); err != nil {
		return SteamCatalogStatus{}, err
	}
	v, err := s.steamManifest.snapshot()
	if err != nil {
		return SteamCatalogStatus{}, catalogInvalid(err.Error())
	}
	return steamManifestStatus(v, reason), nil
}

func fetchSteamManifest(ctx context.Context, transport http.RoundTripper) ([]byte, error) {
	client := &http.Client{
		Transport: transport,
		Timeout:   12 * time.Second,
		// 预设在后续开服时可执行，不能让其他地址借更新接口提供内容。
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, steamManifestURL, nil)
	if err != nil {
		return nil, fmt.Errorf("%w：发行地址无效", ErrSteamCatalogDownload)
	}
	request.Header.Set("Cache-Control", "no-cache")
	request.Header.Set("Accept", "application/json")
	resp, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("%w：无法连接官方 HTTPS 地址或请求超时，请检查网络后重试", ErrSteamCatalogDownload)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w：官方地址返回 HTTP %d（不跟随重定向），请确认文件已发布后重试", ErrSteamCatalogDownload, resp.StatusCode)
	}
	data, err := readSteamManifest(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("%w：文件超过 4 MiB 或传输中断，请检查发行文件后重试", ErrSteamCatalogDownload)
	}
	return data, nil
}

func (s *Service) UpdateSteamCatalog(ctx context.Context, a Actor, expected string, blockOnline func() string) (SteamCatalogStatus, error) {
	var empty SteamCatalogStatus
	if err := a.check(true); err != nil {
		return empty, err
	}
	if !validSteamManifestSHA(expected) {
		return empty, catalogInvalid("请先读取当前 Steam 清单，提交其 SHA-256 后重试")
	}
	checkOnline := func() error {
		if reason := blockOnline(); reason != "" {
			return fmt.Errorf("%w：%s", ErrForbidden, reason)
		}
		return nil
	}
	if err := checkOnline(); err != nil {
		return empty, err
	}
	m := &s.steamManifest
	if m.path == "" {
		return empty, ErrSteamCatalogWrite
	}
	if !m.update.TryLock() {
		return empty, fmt.Errorf("%w：另一个更新尚未完成，请先读取当前清单状态", ErrConflict)
	}
	defer m.update.Unlock()
	checkCurrent := func(v steamManifestSnapshot, err error) error {
		if err != nil {
			return catalogInvalid(err.Error())
		}
		if v.SHA256 != expected {
			return fmt.Errorf("%w：Steam 部署清单已变化，请先读取当前状态再决定是否更新", ErrConflict)
		}
		return nil
	}
	if err := checkCurrent(m.snapshot()); err != nil {
		return empty, err
	}
	outcome, target := "failed", market.Filename+"/"+expected
	defer func() {
		s.record(ctx, a, "updateSteamDeploymentCatalog", "更新 Steam 部署清单", target, outcome)
	}()
	download := m.download
	if download == nil {
		download = func(ctx context.Context) ([]byte, error) { return fetchSteamManifest(ctx, nil) }
	}
	data, err := download(ctx)
	if err != nil {
		return empty, err
	}
	games, err := market.Parse(data)
	if err != nil {
		return empty, fmt.Errorf("%w：%v；已保留原清单，请修正发行文件后重试", ErrSteamCatalogDownload, err)
	}
	sha := steamManifestSHA(data)
	m.files.Lock()
	defer m.files.Unlock()
	current, err := m.readSnapshot()
	if err := checkCurrent(current, err); err != nil {
		return empty, err
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if err := a.check(true); err != nil {
		return empty, err
	}
	if err := checkOnline(); err != nil {
		return empty, err
	}
	if sha == current.SHA256 && current.invalid == nil {
		outcome, target = "unchanged", target+"/"+sha
		return steamManifestStatus(current, ""), nil
	}
	if current.invalid == nil {
		err = writeSteamManifestFile(m.path+".bak", current.data)
	}
	if err == nil {
		err = writeSteamManifestFile(m.path, data)
	}
	if err != nil {
		return empty, fmt.Errorf("%w：%v", ErrSteamCatalogWrite, err)
	}
	outcome, target = "succeeded", target+"/"+sha
	return SteamCatalogStatus{SHA256: sha, GameCount: len(games), Source: "local", OnlineAllowed: true}, nil
}
