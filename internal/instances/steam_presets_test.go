package instances

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestSteamPresetsMigrationAndIsolation(t *testing.T) {
	s := New(nil, nil, nil, nil)
	dir := t.TempDir()
	legacy := filepath.Join(dir, legacySteamPresetsFilename)
	path := filepath.Join(dir, market.Filename)
	const custom = `{"version":1,"games":{"steam:Rust":{"linux":"/bin/bash -lc 'echo ready\nexec ./server --name \"my game\"'"},"steam:Terraria":{"windows":""},"steam:Valheim":{"linux":"./valheim_server.x86_64 -port 2456"}}}`
	if err := os.WriteFile(legacy, []byte(custom), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	manifest, err := s.steamDeploymentManifest()
	if err != nil || manifest.Source != "local" || len(manifest.games) != 74 {
		t.Fatal(manifest.SteamCatalogStatus, err)
	}
	_, p, err := market.FindIn(manifest.games, "steam:Rust", "linux")
	if err != nil || p.Program != "/bin/bash" || !reflect.DeepEqual(p.Args, []string{"-lc", "echo ready\n" + `exec ./server --name "my game"`}) {
		t.Fatal(p, err)
	}
	if _, builtin, _ := market.Find("steam:Rust", "linux"); reflect.DeepEqual(p, builtin) {
		t.Fatal("迁移污染了共享内置清单")
	}
	if _, p, err := market.FindIn(manifest.games, "steam:Terraria", "windows"); err != nil || p.Program != "" {
		t.Fatal("迁移应保留空预设，由面板在部署时解析默认值", err)
	}
	if _, p, err := market.FindIn(manifest.games, "steam:Valheim", "linux"); err != nil || p.Program != "./valheim_server.x86_64" {
		t.Fatal("原本要手填的平台应可迁入自定义命令", err)
	}
	if original, err := os.ReadFile(legacy); err != nil || string(original) != custom {
		t.Fatal("旧预设原件不应被覆盖", err)
	}
	if err := os.WriteFile(legacy, []byte(`{"version":1,"games":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	restarted := New(nil, nil, nil, nil)
	if err := restarted.ConfigureSteamCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(path); err != nil || steamManifestSHA(after) != manifest.SHA256 {
		t.Fatal("已有统一清单不再读取或迁移旧预设", err)
	}
	for _, invalid := range []string{
		`{"version":2,"games":{}}`,
		`{"version":1,"games":{"steam:missing":{"linux":"server"}}}`,
		`{"version":1,"games":{"steam:Rust":{"macos":"server"}}}`,
		`{"version":1,"games":{"steam:Rust":{"linux":"\"unterminated"}}}`,
		`{"version":1,"games":{"steam:Rust":{"linux":"bad\u0000command"}}}`,
		`{"version":1,"games":{},"unknown":true}`,
		`{"version":1,"games":{}} {}`,
	} {
		if _, err := migrateSteamPresets([]byte(invalid)); err == nil {
			t.Fatalf("错误配置未拒绝：%s", invalid)
		}
	}
}

func TestSteamEditedCommandPersistsAcrossRecovery(t *testing.T) {
	s, w, a, req := steamFixture(t)
	command := `/bin/bash -lc 'exec ./my-server --name "my game" && echo ready'`
	req.StartCommand = &command
	w.submit = func(action, id string, payload map[string]any) (string, error) {
		game := payload["game"].(map[string]any)
		if game["appId"] != "258550" || game["directory"] != req.Directory || game["directoryLayout"] != steamRootLayout || len(game) != 4 || strings.Contains(string(mustSteamJSON(t, payload)), "my-server") {
			t.Fatal("游戏命令污染了 SteamCMD 安装参数", payload)
		}
		return w.task.TaskID, nil
	}
	v, err := s.StartSteam(t.Context(), a, req)
	if err != nil {
		t.Fatal(err)
	}
	row, err := s.db.SteamOperation(t.Context(), v.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	var op steamOperation
	if err := json.Unmarshal(row.Data, &op); err != nil {
		t.Fatal(err)
	}
	want := []any{"/bin/bash", "-lc", `exec ./my-server --name "my game" && echo ready`}
	if !reflect.DeepEqual(op.Config["args"], want) {
		t.Fatal("编辑后的命令未持久化", op.Config)
	}
	w.call = func(action, id string, payload map[string]any) (map[string]any, error) {
		if action != "instance.save" || !reflect.DeepEqual(payload["config"].(map[string]any)["args"], want) {
			t.Fatal("恢复后未保存原命令", action, payload)
		}
		w.saves++
		return catalogReply(catalogString(payload, "createId"), 1, payload), nil
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	restarted := New(s.db, w, s.history, nil)
	if err := restarted.reconcileSteam(t.Context(), v.OperationID); err != nil {
		t.Fatal(err)
	}
	result, err := restarted.SteamStatus(t.Context(), a, v.OperationID)
	if err != nil || result.Phase != "succeeded" || w.saves != 1 || w.submits != 1 {
		t.Fatal(result, err, w.saves, w.submits)
	}
	rows, err := s.history.List(t.Context(), 0, 0, 20)
	if err != nil || len(rows) == 0 || strings.Contains(string(mustSteamJSON(t, rows)), "my-server") {
		t.Fatal("部署未审计或命令正文进入审计", err)
	}
	found := false
	for _, entry := range rows {
		found = found || entry.Operation == "deploySteamGame"
	}
	if !found {
		t.Fatal("缺少部署操作审计")
	}
}

func mustSteamJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestSteamEditedCommandConcurrentIdempotency(t *testing.T) {
	s, w, a, req := steamFixture(t)
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, command := range []string{"./server --first", "./server --second"} {
		go func() {
			<-start
			in := req
			in.StartCommand = &command
			_, err := s.StartSteam(context.Background(), a, in)
			results <- err
		}()
	}
	close(start)
	first, second := <-results, <-results
	if !(first == nil && errors.Is(second, ErrConflict) || second == nil && errors.Is(first, ErrConflict)) || w.submits != 1 {
		t.Fatal("竞争请求重复派发或改写了命令", first, second, w.submits)
	}
}

func TestSteamDeploymentRejectsInvalidCommandsBeforeDispatch(t *testing.T) {
	for _, command := range []string{`"" --arg`, `"unterminated`, "server\x00argument"} {
		t.Run(command, func(t *testing.T) {
			s, w, a, req := steamFixture(t)
			req.StartCommand = &command
			if _, err := s.StartSteam(t.Context(), a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
				t.Fatal("无效命令不应启动下载", err, w.submits)
			}
		})
	}
	p, err := steamCommandPreset(market.Preset{ProcessType: "pty"}, `".\server name.exe" --world "My World"`)
	if err != nil {
		t.Fatal(err)
	}
	cfg := steamConfig(SteamCatalog{Platform: "windows"}, market.Game{}, p, `C:\Games\chosen path`, "")
	if cfg["program"] != `C:\Games\chosen path\server name.exe` || !reflect.DeepEqual(cfg["args"], []string{"--world", "My World"}) {
		t.Fatal("Windows 命令或目录边界丢失", cfg)
	}
	if err := instancewire.ValidateConfig("pty", cfg, instancewire.Caps{Modes: []string{"pty"}}); err != nil {
		t.Fatal(err)
	}
}

func TestSteamDeploymentWithoutLaunchPreset(t *testing.T) {
	const fixture = `{"source":{"formatVersion":1,"recordCount":2},"games":[{"key":"Fallback","name":"无预设","appId":"258550","anonymous":true,"system":["windows","linux"],"ports":[]},{"key":"Preset","name":"有预设","appId":"258551","anonymous":true,"system":["windows","linux"],"ports":[],"launchPresets":{"windows":{"program":"game.exe","args":[],"processType":"pty","architectures":["amd64"]},"linux":{"program":"./game","args":[],"processType":"docker","architectures":["amd64"]}}}]}`
	for _, tc := range []struct{ platform, mode, input string }{
		{"linux", store.SingleNode, " \t"},
		{"linux", store.MultiNode, "./custom-server"},
		{"windows", store.SingleNode, "目录默认"},
		{"windows", store.MultiNode, ""},
	} {
		t.Run(tc.platform+"/"+tc.mode, func(t *testing.T) {
			ctx := t.Context()
			s, w, a, in := steamFixture(t)
			in.MarketGameID = "steam:Fallback"
			if tc.mode == store.MultiNode {
				in.NodeID = operationID()
				if err := s.db.AddNode(ctx, store.Node{ID: in.NodeID, Name: "第二个测试节点"}, s.now()); err != nil {
					t.Fatal(err)
				}
			}
			if _, _, err := s.db.SetPanelNodeMode(ctx, tc.mode); err != nil {
				t.Fatal(err)
			}
			w.c.OS = tc.platform
			if tc.platform == "windows" {
				w.c.Modes = []string{"pty"}
				in.Directory = `C:\Games\Fallback`
			}
			w.call = func(action, _ string, payload map[string]any) (map[string]any, error) {
				if action == "environment.get" {
					return map[string]any{"ready": true, "platform": tc.platform, "steamcmdDirectory": `C:\Tools`, "imageId": "sha256:local", "rootLayout": tc.platform == "linux"}, nil
				}
				t.Fatalf("收到意外的节点动作：%s", action)
				return nil, nil
			}
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, market.Filename), []byte(fixture), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := s.ConfigureSteamCatalog(dir); err != nil {
				t.Fatal(err)
			}
			c, err := s.SteamCatalog(ctx, a, in.NodeID, "")
			if err != nil || !c.Ready || c.NodeID != in.NodeID || len(c.Games) != 2 {
				t.Fatal(c, err)
			}
			idx := slices.IndexFunc(c.Games, func(g map[string]any) bool { return g["marketGameId"] == in.MarketGameID })
			if idx < 0 {
				t.Fatal("无预设游戏未出现在清单", c.Games)
			}
			item, normal := c.Games[idx], c.Games[1-idx]
			command := catalogString(item, "startCommand")
			args, err := splitStartCommand(command)
			if err != nil || len(args) == 0 || item["usesCommandLineFallback"] != true || !strings.Contains(command, steamMissingLaunchNotice) || !strings.Contains(catalogString(item, "launchWarning"), "仍可部署") {
				t.Fatal(item, args, err)
			}
			if normal["usesCommandLineFallback"] != nil || normal["startCommand"] != map[string]string{"linux": "./game", "windows": "game.exe"}[tc.platform] {
				t.Fatal("有效预设不应被替换", normal)
			}
			in.CatalogSHA256 = c.CatalogSHA256
			wantCommand := command
			switch tc.input {
			case "目录默认":
				in.StartCommand = &command
			case "":
			default:
				in.StartCommand = &tc.input
				if strings.TrimSpace(tc.input) != "" {
					wantCommand = tc.input
				}
			}
			w.submit = func(action, _ string, payload map[string]any) (string, error) {
				if action != "deployment.submit" || strings.Contains(string(mustSteamJSON(t, payload)), steamMissingLaunchNotice) || strings.Contains(string(mustSteamJSON(t, payload)), "custom-server") {
					t.Fatal("启动命令不应进入 SteamCMD 参数", payload)
				}
				return w.task.TaskID, nil
			}
			v, err := s.StartSteam(ctx, a, in)
			if err != nil || v.Phase != "pending" || w.submits != 1 {
				t.Fatal(v, err, w.submits)
			}
			w.call = func(action, _ string, payload map[string]any) (map[string]any, error) {
				cfg, _ := payload["config"].(map[string]any)
				if action != "instance.save" || catalogCommandForView(cfg)["startCommand"] != wantCommand {
					t.Fatal("节点未收到所选启动命令", action, payload)
				}
				reply := catalogReply(catalogString(payload, "createId"), 1, payload)
				var err error
				w.snap, err = instancewire.DecodeSnapshot(catalogProvider(catalogString(cfg, "mode")), reply)
				return reply, err
			}
			w.task.State = "succeeded"
			w.task.Result = map[string]any{"appId": "258550", "directory": in.Directory, "accountId": nil, "completed": true}
			if tc.platform == "linux" {
				w.task.Result["directoryLayout"] = steamRootLayout
			}
			if err := s.reconcileSteam(ctx, v.OperationID); err != nil {
				t.Fatal(err)
			}
			result, err := s.SteamStatus(ctx, a, v.OperationID)
			if err != nil || result.Phase != "succeeded" || result.InstanceID == "" || w.submits != 1 {
				t.Fatal(result, err)
			}
			if saved, err := s.Detail(ctx, a, result.InstanceID); err != nil || saved.State != "stopped" || saved.Config["startCommand"] != wantCommand {
				t.Fatal("下载和保存完成后应为停止态", saved, err)
			}
		})
	}
}
