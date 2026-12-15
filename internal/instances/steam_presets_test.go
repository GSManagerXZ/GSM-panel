package instances

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func TestSteamPresetsFileReloadAndIsolation(t *testing.T) {
	s := New(nil, nil, nil, nil)
	path := filepath.Join(t.TempDir(), SteamPresetsFilename)
	if err := s.ConfigureSteamPresets(path); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var defaults steamPresetsFile
	if err := json.Unmarshal(data, &defaults); err != nil || len(defaults.Games) != 74 {
		t.Fatal(len(defaults.Games), err)
	}
	loadedDefaults, err := loadSteamGames(path)
	if err != nil {
		t.Fatal(err)
	}
	builtins, _ := market.Catalog()
	for i, game := range loadedDefaults {
		for platform, preset := range game.LaunchPresets {
			if !reflect.DeepEqual(preset, builtins[i].LaunchPresets[platform]) {
				t.Fatal("生成的配置未无损保留启动参数", game.Key, platform, preset)
			}
		}
	}
	_, original, err := market.Find("steam:Rust", "linux")
	if err != nil {
		t.Fatal(err)
	}
	custom := `{"version":1,"games":{"steam:Rust":{"linux":"/bin/bash -lc 'exec ./server --name \"my game\"'"}}}`
	if err := os.WriteFile(path, []byte(custom), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureSteamPresets(path); err != nil {
		t.Fatal(err)
	}
	games, err := loadSteamGames(s.steamPresetsPath)
	if err != nil {
		t.Fatal(err)
	}
	_, p, err := market.FindIn(games, "steam:Rust", "linux")
	if err != nil || p.Program != "/bin/bash" || !reflect.DeepEqual(p.Args, []string{"-lc", `exec ./server --name "my game"`}) {
		t.Fatal(p, err)
	}
	_, unchanged, _ := market.Find("steam:Rust", "linux")
	if !reflect.DeepEqual(unchanged, original) {
		t.Fatal("加载配置污染了共享内置清单")
	}
	after, _ := os.ReadFile(path)
	if string(after) != custom {
		t.Fatal("既有配置被启动过程覆盖")
	}
	if err := os.WriteFile(path, []byte(`{"version":1,"games":{"steam:Rust":{"linux":""}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	games, err = loadSteamGames(path)
	if err != nil {
		t.Fatal(err)
	}
	_, p, _ = market.FindIn(games, "steam:Rust", "linux")
	if p.Program != "" {
		t.Fatal("显式清空配置应要求部署时手填")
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
		if err := os.WriteFile(path, []byte(invalid), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadSteamGames(path); err == nil {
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
	for _, command := range []string{"", "   ", `"" --arg`, `"unterminated`, "server\x00argument"} {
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
