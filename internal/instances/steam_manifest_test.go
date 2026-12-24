package instances

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const steamManifestFixture = `{"source":{"formatVersion":1,"recordCount":1},"games":[{"key":"Rust","name":"测试游戏","appId":"258550","anonymous":true,"system":["linux"],"ports":[],"launchPresets":{"linux":{"program":"./new-server","args":[],"processType":"docker","architectures":["amd64"]}}}]}`

func allowSteamManifestUpdate() string { return "" }

func TestSteamManifestConcurrentUpdateAndDeployment(t *testing.T) {
	s, w, a, req := steamFixture(t)
	dir := t.TempDir()
	if err := s.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	initial, err := s.SteamCatalogStatus(a, "")
	if err != nil || initial.Source != "builtin" || initial.GameCount != 74 {
		t.Fatal(initial, err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	s.steamManifest.download = func(ctx context.Context) ([]byte, error) {
		close(started)
		select {
		case <-release:
			return []byte(steamManifestFixture), nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	type result struct {
		SteamCatalogStatus
		err error
	}
	done := make(chan result, 1)
	go func() {
		v, e := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate)
		done <- result{v, e}
	}()
	select {
	case <-started:
	case v := <-done:
		t.Fatal("未进入下载", v)
	}
	if got, err := s.SteamCatalogStatus(a, ""); err != nil || got != initial {
		t.Fatal("下载时应仍可读原清单", got, err)
	}
	if _, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate); !errors.Is(err, ErrConflict) {
		t.Fatal("并发更新不得重复请求发行文件", err)
	}
	close(release)
	v := <-done
	if v.err != nil || v.Source != "local" || v.GameCount != 1 || v.SHA256 != steamManifestSHA([]byte(steamManifestFixture)) {
		t.Fatal(v)
	}
	if backup, err := os.ReadFile(filepath.Join(dir, market.Filename+".bak")); err != nil || steamManifestSHA(backup) != initial.SHA256 {
		t.Fatal("未保留更新前有效清单", err)
	}
	if _, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate); !errors.Is(err, ErrConflict) {
		t.Fatal("旧摘要不得覆盖现行清单", err)
	}
	for _, mode := range []string{store.SingleNode, store.MultiNode} {
		nodeIDs := []string{req.NodeID}
		if mode == store.MultiNode {
			other := store.Node{ID: operationID(), Name: "第二个 Steam 测试节点"}
			if err := s.db.AddNode(t.Context(), other, s.now()); err != nil {
				t.Fatal(err)
			}
			nodeIDs = append(nodeIDs, other.ID)
		}
		if _, _, err := s.db.SetPanelNodeMode(t.Context(), mode); err != nil {
			t.Fatal(err)
		}
		for _, nodeID := range nodeIDs {
			if catalog, err := s.SteamCatalog(t.Context(), a, nodeID, ""); err != nil || catalog.NodeID != nodeID || catalog.CatalogSHA256 != v.SHA256 || len(catalog.Games) != 1 || catalog.Games[0]["startCommand"] != "./new-server" {
				t.Fatal(mode, "节点清单未读取同一份更新后的预设", catalog, err)
			}
		}
	}
	if id, err := s.resolveSteamBranchAppID("", "steam:Rust"); err != nil || id != "258550" {
		t.Fatal("分支查询未使用现行清单", id, err)
	}
	req.CatalogSHA256 = initial.SHA256
	if _, err := s.StartSteam(t.Context(), a, req); !errors.Is(err, ErrSteamCatalogStale) || w.submits != 0 {
		t.Fatal("旧部署草稿不应派发", err, w.submits)
	}
	restarted := New(s.db, w, s.history, nil)
	if err := restarted.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if status, err := restarted.SteamCatalogStatus(a, ""); err != nil || status != v.SteamCatalogStatus {
		t.Fatal("重启没有加载更新后的清单", status, err)
	}
	entries, err := s.history.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "updateSteamDeploymentCatalog" || entries[0].Outcome != "succeeded" {
		t.Fatal("只读和并发冲突不应记为已执行更新", entries, err)
	}
	if entry, err := s.history.Get(t.Context(), entries[0].ID, 0); err != nil || entry.TargetID != market.Filename+"/"+initial.SHA256+"/"+v.SHA256 {
		t.Fatal("审计应能核对原摘要和发布后的摘要", entry, err)
	}
	req.CatalogSHA256 = v.SHA256
	op, err := restarted.StartSteam(t.Context(), a, req)
	if err != nil || w.submits != 1 {
		t.Fatal("新摘要对应的部署应能正常提交", op, err)
	}
	row, err := s.db.SteamOperation(t.Context(), op.OperationID)
	var accepted steamOperation
	if err != nil || json.Unmarshal(row.Data, &accepted) != nil || accepted.CatalogSHA256 != v.SHA256 || string(mustSteamJSON(t, accepted.Config["args"])) != `["./new-server"]` {
		t.Fatal("在途部署未保存更新后的实际启动命令", accepted.Config, err)
	}
}

func TestSteamManifestFailedUpdatePreservesFiles(t *testing.T) {
	s, _, a, _ := steamFixture(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, market.Filename), []byte(steamManifestFixture), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	initial, err := s.SteamCatalogStatus(a, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{
		`<!doctype html>未找到`,
		steamManifestFixture + `{}`,
		strings.Replace(steamManifestFixture, `"formatVersion":1`, `"formatVersion":99`, 1),
		strings.Replace(steamManifestFixture, `"recordCount":1`, `"recordCount":2`, 1),
		strings.Replace(steamManifestFixture, `"args":[]`, `"args":null`, 1),
		strings.Replace(steamManifestFixture, `"./new-server"`, `"./new\u0000server"`, 1),
	} {
		s.steamManifest.download = func(context.Context) ([]byte, error) { return []byte(invalid), nil }
		if _, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate); !errors.Is(err, ErrSteamCatalogDownload) {
			t.Fatalf("非法清单未拒绝：%s：%v", invalid, err)
		}
		if got, err := s.SteamCatalogStatus(a, ""); err != nil || got != initial {
			t.Fatal("更新失败改变了当前清单", got, err)
		}
	}
	s.steamManifest.download = func(context.Context) ([]byte, error) { return []byte(steamManifestFixture), nil }
	if v, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate); err != nil || v != initial {
		t.Fatal("相同清单应返回当前内容", v, err)
	}
	backup := filepath.Join(dir, market.Filename+".bak")
	if _, err := os.Stat(backup); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("失败或同一内容不应生成备份", err)
	}
	if err := os.Mkdir(backup, 0o700); err != nil {
		t.Fatal(err)
	}
	s.steamManifest.download = func(context.Context) ([]byte, error) { return market.BuiltinData(), nil }
	if _, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, allowSteamManifestUpdate); !errors.Is(err, ErrSteamCatalogWrite) {
		t.Fatal("无法备份原清单时不得替换", err)
	}
	if v, err := s.SteamCatalogStatus(a, ""); err != nil || v != initial {
		t.Fatal("落盘失败未保留原清单", v, err)
	}
	if files, err := filepath.Glob(filepath.Join(dir, ".steam-catalog-*")); err != nil || len(files) != 0 {
		t.Fatal("写盘失败后未清理暂存", files, err)
	}
}

func TestSteamManifestRechecksPolicyAfterDownload(t *testing.T) {
	s, _, a, _ := steamFixture(t)
	dir := t.TempDir()
	if err := s.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	initial, err := s.SteamCatalogStatus(a, "")
	if err != nil {
		t.Fatal(err)
	}
	blocked := ""
	s.steamManifest.download = func(context.Context) ([]byte, error) {
		blocked = "已切换为离线部署"
		return []byte(steamManifestFixture), nil
	}
	if _, err := s.UpdateSteamCatalog(t.Context(), a, initial.SHA256, func() string { return blocked }); !errors.Is(err, ErrForbidden) {
		t.Fatal("下载开始后切换为离线部署，应停止发布", err)
	}
	if _, err := os.Stat(filepath.Join(dir, market.Filename)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("离线部署不得落盘网络清单", err)
	}
}

type steamManifestRoundTrip func(*http.Request) (*http.Response, error)

func (f steamManifestRoundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestFetchSteamManifestOfficialURLAndLimits(t *testing.T) {
	for _, tc := range []struct {
		code int
		body []byte
		want string
	}{
		{200, []byte(steamManifestFixture), ""},
		{301, nil, "HTTP 301"},
		{404, nil, "HTTP 404"},
		{200, make([]byte, steamManifestLimit+1), "4 MiB"},
	} {
		calls := 0
		transport := steamManifestRoundTrip(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.URL.Host != "web.files.xiaozhuhouses.asia" || r.URL.Path != "/files/开源项目/GSManager4/steam-deployment-catalog.json" || r.Header.Get("Cookie") != "" {
				t.Fatalf("下载没有绑定项目地址：%s %s", r.Method, r.URL)
			}
			return &http.Response{StatusCode: tc.code, Body: io.NopCloser(bytes.NewReader(tc.body)), Header: http.Header{"Location": {"http://example.test/new.json"}}}, nil
		})
		got, err := fetchSteamManifest(t.Context(), transport)
		if tc.want == "" && (err != nil || !bytes.Equal(got, tc.body)) || tc.want != "" && (!errors.Is(err, ErrSteamCatalogDownload) || !strings.Contains(err.Error(), tc.want)) || calls != 1 {
			t.Fatal(tc.code, tc.want, len(got), err, calls)
		}
	}
}

func TestSteamMarketImageURLResolution(t *testing.T) {
	s, _, _, _ := steamFixture(t)
	dir := t.TempDir()
	if err := s.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}

	// 内置清单应为管理员和普通用户统一返回幻兽帕鲁封面图地址
	palRecord := Record{
		ID:             "inst-pal",
		NodeID:         "node-1",
		Name:           "幻兽帕鲁服",
		Mode:           "docker",
		MarketGameID:   "steam:palworld",
		MarketGameName: "幻兽帕鲁",
	}
	adminView := s.catalogView(palRecord, true, nil, instancewire.Caps{})
	userView := s.catalogView(palRecord, false, nil, instancewire.Caps{})
	if !strings.Contains(adminView.MarketGameImageURL, "/steam/apps/1623730/") {
		t.Fatalf("管理员视图缺少幻兽帕鲁封面图：%q", adminView.MarketGameImageURL)
	}
	if userView.MarketGameImageURL != adminView.MarketGameImageURL {
		t.Fatalf("普通用户视图应展示同一游戏封面图：admin=%q user=%q", adminView.MarketGameImageURL, userView.MarketGameImageURL)
	}

	// 通用实例不返回市场游戏封面图
	plainView := s.catalogView(Record{ID: "inst-plain", NodeID: "node-1", Name: "通用服", Mode: "pty"}, true, nil, instancewire.Caps{})
	if plainView.MarketGameImageURL != "" {
		t.Fatalf("非 Steam 实例不应填充市场封面图：%q", plainView.MarketGameImageURL)
	}

	// 写入本地清单更新封面图后，缓存应随文件变更刷新
	customCover := "https://example.test/covers/palworld-custom.jpg"
	customManifest := `{"source":{"formatVersion":1,"recordCount":1},"games":[{"key":"palworld","name":"幻兽帕鲁","appId":"2394010","storeAppId":"1623730","imageUrl":"` + customCover + `","anonymous":true,"system":["linux"],"ports":[],"launchPresets":{"linux":{"program":"./PalServer.sh","args":[],"processType":"docker","architectures":["amd64"]}}}]}`
	if err := os.WriteFile(filepath.Join(dir, market.Filename), []byte(customManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	updatedView := s.catalogView(palRecord, false, nil, instancewire.Caps{})
	if updatedView.MarketGameImageURL != customCover {
		t.Fatalf("本地清单更新后未刷新封面图缓存：got=%q want=%q", updatedView.MarketGameImageURL, customCover)
	}
}
