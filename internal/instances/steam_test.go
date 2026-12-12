package instances

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type steamWire struct {
	*catalogTestWire
	task           instancewire.TaskResult
	submits, saves int
	submit         func(string, string, map[string]any) (string, error)
	readTask       func() instancewire.TaskResult
}

func (w *steamWire) SubmitSteam(_ context.Context, node, action, id string, in map[string]any) (string, error) {
	w.submits++
	return w.submit(action, id, in)
}
func (w *steamWire) Task(_ context.Context, node, plugin, action, request, id string) (instancewire.TaskResult, error) {
	if w.readTask != nil {
		return w.readTask(), nil
	}
	return w.task, nil
}

func steamFixture(t *testing.T) (*Service, *steamWire, Actor, SteamRequest) {
	t.Helper()
	ctx := t.Context()
	s, gw, a, create := catalogFixture(t)
	s.now = time.Now
	if err := s.db.CreateAdmin("admin", "steam-test-123456"); err != nil {
		t.Fatal(err)
	}
	h, err := audit.Open(filepath.Join(t.TempDir(), "steam.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.Close() })
	s.history = h
	if err := s.db.SetInstanceBase(ctx, create.NodeID, "/base"); err != nil {
		t.Fatal(err)
	}
	w := &steamWire{catalogTestWire: gw}
	s.wire = w
	w.c.Architecture = "x86_64"
	w.c.SteamCreate = true
	w.c.Images = []string{strings.TrimPrefix(steamImage, "docker.io/")}
	w.c.Modes = []string{"docker"}
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: true}
	w.task = instancewire.TaskResult{TaskID: operationID(), State: "running"}
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "environment.get" {
			return map[string]any{"ready": true, "platform": w.c.OS, "imageId": "sha256:local"}, nil
		}
		if action != "instance.save" {
			t.Fatalf("意外的同步调用：%s", action)
		}
		w.saves++
		config := in["config"].(map[string]any)
		_, preset, findErr := market.Find("steam:Rust", "linux")
		if findErr != nil {
			t.Fatal(findErr)
		}
		want := []any{preset.Program}
		for _, arg := range preset.Args {
			want = append(want, arg)
		}
		if !reflect.DeepEqual(config["args"], want) {
			t.Fatal("部署保存的实例没有直接运行游戏", config["args"])
		}
		if in["instanceId"] != nil || !catalogRemoteID(catalogString(in, "createId")) {
			t.Fatal("实例创建未使用固定编号")
		}
		out := catalogReply(catalogString(in, "createId"), 1, in)
		w.snap, err = instancewire.DecodeSnapshot(catalogProvider(catalogString(in["config"].(map[string]any), "mode")), out)
		if err != nil {
			t.Fatal(err)
		}
		return nil, context.DeadlineExceeded
	}
	w.submit = func(action, id string, in map[string]any) (string, error) { return w.task.TaskID, nil }
	req := SteamRequest{NodeID: create.NodeID, RequestID: create.RequestID, Name: "测试实例", Directory: "/srv/custom", MarketGameID: "steam:Rust", Action: "install"}
	return s, w, a, req
}

func TestSteamDeployRecoveryAndMaintenance(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	v, e := s.StartSteam(ctx, a, req)
	if e != nil || v.Phase != "pending" || v.InstanceID != "" {
		t.Fatal(v, e)
	}
	if again, e := s.StartSteam(ctx, a, req); e != nil || again != v || w.submits != 1 {
		t.Fatal(again, e)
	}
	changed := req
	changed.Name = "另一名称"
	if _, e := s.StartSteam(ctx, a, changed); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	w.task.Progress = &pb.TaskProgress{Phase: "downloading", BytesTransferred: 5, TotalBytes: new(uint64(10))}
	poll := func(id string) SteamView {
		t.Helper()
		if e := s.reconcileSteam(ctx, id); e != nil {
			t.Fatal(e)
		}
		v, e := s.SteamStatus(ctx, a, id)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	for _, phase := range []string{"checkingSteamCMD", "downloadingSteamCMD", "installingSteamCMD", "loadingSteamAPI", "unloadingSteamAPI"} {
		w.task.Progress.Phase = phase
		p := poll(v.OperationID).Progress
		if p == nil || p.Phase == "" || p.Bytes != "" || p.TotalBytes != "" {
			t.Fatal(phase, p)
		}
		cards, e := s.db.ListTasks(ctx, a.User.ID, 0, 10)
		if e != nil || len(cards) != 1 || cards[0].Progress != 0 || !strings.Contains(cards[0].Message, p.Phase) || w.submits != 1 {
			t.Fatal(phase, cards, e)
		}
	}
	w.task.Progress.Phase = "downloading"
	if p := poll(v.OperationID).Progress; p == nil || p.TotalBytes != "10" || p.Phase != "正在下载游戏" {
		t.Fatal(p)
	}
	cards, e := s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if e != nil || len(cards) != 1 || cards[0].Progress != 50 || !strings.Contains(cards[0].Message, req.RequestID) {
		t.Fatal(cards, e)
	}
	w.task.Progress = &pb.TaskProgress{Phase: "verifying"}
	if p := poll(v.OperationID).Progress; p == nil || p.TotalBytes != "" {
		t.Fatal(p)
	}
	if cards, e = s.db.ListTasks(ctx, a.User.ID, 0, 10); e != nil || len(cards) != 1 || cards[0].Progress != 0 {
		t.Fatal(cards, e)
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true}
	if v = poll(v.OperationID); v.Phase != "needsReview" || v.InstanceID != "" || w.saves != 1 {
		t.Fatal(v, w.saves)
	}
	if records, e := s.all(ctx); e != nil || len(records) != 0 {
		t.Fatal(records, e)
	}
	s = New(s.db, w, s.history, nil)
	if v = poll(v.OperationID); v.Phase != "succeeded" || v.InstanceID != w.snap.ID || w.saves != 1 || w.submits != 1 {
		t.Fatal(v)
	}
	r, e := s.load(ctx, v.InstanceID)
	if e != nil || r.MarketGameID != req.MarketGameID || r.State != "stopped" || r.Mode != "docker" || r.GamePresetID != "" || len(r.SteamPorts) == 0 {
		t.Fatal(r, e)
	}
	r.MemberIDs = []int64{7}
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	presetFile := filepath.Join(t.TempDir(), SteamPresetsFilename)
	if err := os.WriteFile(presetFile, []byte(`{"version":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureSteamPresets(presetFile); err == nil {
		t.Fatal("现有预设文件无效时必须报告错误")
	}
	if _, err := s.SteamCatalog(ctx, a, req.NodeID); !errors.Is(err, ErrInvalid) {
		t.Fatalf("新部署目录必须报告无效预设：%v", err)
	}
	newDeploy := req
	newDeploy.RequestID = operationID()
	newDeploy.Directory = "/srv/another-game"
	if _, err := s.StartSteam(ctx, a, newDeploy); !errors.Is(err, ErrInvalid) || w.submits != 1 {
		t.Fatalf("预设损坏时不能提交新部署：%v", err)
	}
	for _, action := range []string{"update", "validate", "reinstall"} {
		in := SteamRequest{RequestID: operationID(), InstanceID: r.ID, Action: action}
		if action == "reinstall" {
			if _, e := s.StartSteam(ctx, a, in); !errors.Is(e, ErrInvalid) {
				t.Fatal(e)
			}
			in.ConfirmReinstall = true
		}
		w.task.TaskID = operationID()
		w.submit = func(act, key string, input map[string]any) (string, error) {
			game := input["game"].(map[string]any)
			if act != "deployment.submit" || game["action"] != action || game["instanceId"] != w.snap.ID || game["revision"] != "1" || game["appId"] != "258550" || (game["confirmReinstall"] == true) != (action == "reinstall") {
				t.Fatal(input)
			}
			return w.task.TaskID, nil
		}
		if _, e := s.StartSteam(ctx, a, in); e != nil {
			t.Fatal(e)
		}
		other := in
		other.Action = "update"
		if action == "update" {
			other.Action = "validate"
		}
		if _, e := s.StartSteam(ctx, a, other); !errors.Is(e, ErrConflict) {
			t.Fatal(e)
		}
		if _, e := s.Power(ctx, a, r.ID, "start"); !errors.Is(e, ErrConflict) {
			t.Fatal(e)
		}
		view := s.catalogView(r, true, nil, w.c)
		if e := s.steamProjection(ctx, &view, true); e != nil || view.Status != "deploying" || view.State != "stopped" {
			t.Fatal(view, e)
		}
		if v = poll(in.RequestID); v.Phase != "succeeded" || v.InstanceID != r.ID {
			t.Fatal(v)
		}
	}
	r, e = s.load(ctx, r.ID)
	if e != nil || len(r.MemberIDs) != 1 || r.MemberIDs[0] != 7 || r.State != "stopped" {
		t.Fatal(r, e)
	}
	cards, e = s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if e != nil || len(cards) != 4 || cards[0].Type != "steam.reinstall" || cards[1].Type != "steam.validate" || cards[2].Type != "steam.update" {
		t.Fatal(cards, e)
	}
	audits, e := s.history.List(ctx, 0, 0, 10)
	if e != nil || len(audits) != 4 || audits[1].Operation != "validateSteamGame" {
		t.Fatal(audits, e)
	}
}

func TestSteamQueuedTaskAndTerminalRace(t *testing.T) {
	s, w, actor, req := steamFixture(t)
	ctx := t.Context()
	database := filepath.Join(t.TempDir(), "queued.sqlite")
	primary, err := store.Open(database)
	if err != nil {
		t.Fatal(err)
	}
	defer primary.Close()
	secondary, err := store.Open(database)
	if err != nil {
		t.Fatal(err)
	}
	defer secondary.Close()
	node, err := s.db.Node(ctx, req.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	if err = primary.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err = primary.CreateAdmin("admin", "steam-test-123456"); err != nil {
		t.Fatal(err)
	}
	if err = primary.SetInstanceBase(ctx, node.ID, "/games"); err != nil {
		t.Fatal(err)
	}
	s.db = primary
	w.task.Queued = true
	view, err := s.StartSteam(ctx, actor, req)
	if err != nil || view.Phase != "pending" {
		t.Fatal(view, err)
	}
	if err = s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	cards, err := primary.ListTasks(ctx, actor.User.ID, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Status != "queued" || !strings.Contains(cards[0].Message, "等待节点调度") {
		t.Fatal(cards, err)
	}
	w.task.Queued = false
	w.task.Progress = &pb.TaskProgress{Phase: "connecting"}
	if err = s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	view, err = s.SteamStatus(ctx, actor, req.RequestID)
	if err != nil || view.Phase != "running" || view.Progress == nil || view.Progress.Phase != "正在连接 Steam" {
		t.Fatal(view, err)
	}

	entered, release := make(chan struct{}), make(chan struct{})
	stale := *w
	stale.readTask = func() instancewire.TaskResult {
		close(entered)
		<-release
		return instancewire.TaskResult{TaskID: w.task.TaskID, State: "running", Queued: true}
	}
	old := New(primary, &stale, nil, nil)
	done := make(chan error, 1)
	go func() { done <- old.reconcileSteam(ctx, req.RequestID) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("旧任务查询未进入竞争")
	}
	w.task.State, w.task.Message = "failed", "[STEAM_CONNECTION_FAILED]"
	other := New(secondary, w, nil, nil)
	if err = other.reconcileSteam(ctx, req.RequestID); err != nil {
		close(release)
		<-done
		t.Fatal(err)
	}
	close(release)
	if err = <-done; !errors.Is(err, store.ErrSteamBusy) {
		t.Fatal("旧快照不能覆盖新的终态", err)
	}
	view, err = s.SteamStatus(ctx, actor, req.RequestID)
	cards, cardErr := primary.ListTasks(ctx, actor.User.ID, 0, 10)
	if err != nil || cardErr != nil || view.Phase != "failed" || len(cards) != 1 || cards[0].Status != "failed" || w.submits != 1 || w.saves != 0 {
		t.Fatal(view, cards, err, cardErr, w.submits, w.saves)
	}
}

func TestSteamConcurrentDirectoryClaim(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	database := filepath.Join(t.TempDir(), "concurrent.sqlite")
	primary, e := store.Open(database)
	if e != nil {
		t.Fatal(e)
	}
	defer primary.Close()
	secondary, e := store.Open(database)
	if e != nil {
		t.Fatal(e)
	}
	defer secondary.Close()
	n, e := s.db.Node(ctx, req.NodeID)
	if e != nil {
		t.Fatal(e)
	}
	if e = primary.AddNode(ctx, n, time.Now()); e != nil {
		t.Fatal(e)
	}
	if e = primary.CreateAdmin("admin", "steam-test-123456"); e != nil {
		t.Fatal(e)
	}
	if e = primary.SetInstanceBase(ctx, n.ID, "/games"); e != nil {
		t.Fatal(e)
	}
	s.db = primary
	entered, release := make(chan struct{}), make(chan struct{})
	w.submit = func(act, key string, input map[string]any) (string, error) {
		close(entered)
		<-release
		return "", context.DeadlineExceeded
	}
	done := make(chan error, 1)
	go func() { _, e := s.StartSteam(ctx, a, req); done <- e }()
	select {
	case <-entered:
	case e := <-done:
		t.Fatal(e)
	case <-time.After(5 * time.Second):
		t.Fatal("未派发")
	}
	defer func() {
		if release != nil {
			close(release)
		}
	}()
	other := New(secondary, w, nil, nil)
	second := req
	second.RequestID = operationID()
	second.Directory += "/child"
	if _, e := other.StartSteam(ctx, a, second); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	if e := s.db.SetInstanceBase(ctx, req.NodeID, "/unrelated"); e != nil {
		t.Fatal(e)
	}
	close(release)
	release = nil
	if e := <-done; e != nil {
		t.Fatal(e)
	}
	w.task.State = "failed"
	w.task.Message = "[STEAM_NO_SUBSCRIPTION] 原始输出不得回传"
	if e := other.reconcileSteam(ctx, req.RequestID); e != nil {
		t.Fatal(e)
	}
	v, e := s.SteamStatus(ctx, a, req.RequestID)
	if e != nil || v.Phase != "failed" || !strings.Contains(v.Error, "下载许可") || strings.Contains(v.Error, "原始") || w.submits != 1 || w.saves != 0 {
		t.Fatal(v, e)
	}
}

func TestSteamFileViewDirectory(t *testing.T) {
	s, w, a, req := steamFixture(t)
	w.c.DirectoryGeneration, w.c.DirectoryBinding = "root-2", true
	req.Directory, req.DirectoryView, req.DirectoryGeneration = "/visible", "file", "root-1"
	if _, err := s.StartSteam(t.Context(), a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("旧目录授权被接受", err)
	}
	previous := w.call
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action != "file.resolveDirectory" {
			return previous(action, key, input)
		}
		if input["view"] != "file" || input["path"] != req.Directory {
			t.Fatal(input)
		}
		return map[string]any{"nodeId": req.NodeID, "binding": map[string]any{"filePath": req.Directory, "hostPath": "/srv/selected/visible", "generation": "root-2", "proof": map[string]any{"identity": "bound", "birth": "1"}, "canRemove": true}}, nil
	}
	w.submit = func(action, id string, payload map[string]any) (string, error) {
		if payload["game"].(map[string]any)["directory"] != "/srv/selected/visible" {
			t.Fatal("未使用已核实的宿主目录")
		}
		return w.task.TaskID, nil
	}
	req.DirectoryGeneration = "root-2"
	if _, err := s.StartSteam(t.Context(), a, req); err != nil || w.submits != 1 {
		t.Fatal(err)
	}
}

func TestSteamPlatformPreflight(t *testing.T) {
	s, w, a, in := steamFixture(t)
	ctx := t.Context()
	check := func(ready bool, count int, code string) {
		t.Helper()
		v, e := s.SteamCatalog(ctx, a, in.NodeID)
		if e != nil || v.Ready != ready || len(v.Games) != count || !ready && (len(v.Blockers) == 0 || v.Blockers[0]["code"] != code) {
			t.Fatal(v, e)
		}
	}
	check(true, 46, "")
	w.c.Images = []string{steamImage + "-wrong"}
	check(false, 0, "imageMissing")
	w.c.Architecture = "aarch64"
	check(false, 0, "architecture")
	w.c.OS = "windows"
	w.c.Architecture = "amd64"
	w.c.Modes = []string{"pty"}
	check(false, 0, "steamcmdDirectory")
	n, e := s.db.Node(ctx, in.NodeID)
	if e != nil {
		t.Fatal(e)
	}
	n.SteamCMDDirectory = `C:\Steam Tools`
	if e := s.db.UpdateNode(ctx, n); e != nil {
		t.Fatal(e)
	}
	check(true, 72, "")
	w.c.SteamProblem = "未启用"
	check(false, 0, "steamPlugin")
	a.User.Role = "user"
	if _, e = s.StartSteam(ctx, a, in); !errors.Is(e, ErrForbidden) {
		t.Fatal(e)
	}
}

func TestSteamLaunchPresetsRunGameDirectly(t *testing.T) {
	games, err := market.Catalog()
	if err != nil {
		t.Fatal(err)
	}
	for _, game := range games {
		for platform, preset := range game.LaunchPresets {
			t.Run(game.Key+"/"+platform, func(t *testing.T) {
				dir := "/srv/game with spaces"
				if platform == "windows" {
					dir = `C:\Games\game with spaces`
				}
				config := steamConfig(SteamCatalog{Platform: platform, image: steamImage}, game, preset, dir)
				if platform == "windows" {
					program := preset.Program
					if strings.HasPrefix(program, `.\`) {
						program = catalogJoin(platform, dir, program[2:])
					}
					if config["program"] != program || !reflect.DeepEqual(config["args"], preset.Args) || config["cwd"] != dir {
						t.Fatal("Windows 游戏启动预设或目录丢失", config)
					}
					return
				}
				want := append([]string{preset.Program}, preset.Args...)
				mounts := []any{map[string]any{"source": dir, "target": "/data"}}
				if !reflect.DeepEqual(config["args"], want) || config["workingDir"] != "/data/server" || !reflect.DeepEqual(config["mounts"], mounts) {
					t.Fatal("Linux 实例没有直接运行游戏，或持久目录丢失", config)
				}
			})
		}
	}
}

func TestSteamFailureRedaction(t *testing.T) {
	for _, tc := range []struct{ action, message, want string }{
		{"probe", "无法启动节点私有 SteamCMD 会话", "私有会话"},
		{"probe", "[STEAM_START_FAILED]", "私有会话"},
		{"install", "Permission denied (os error 13)", "节点服务账号"},
		{"install", "[STEAM_DIRECTORY_DENIED]", "父目录"},
		{"install", "[STEAM_DISK_FULL]", "空间不足"},
		{"install", "[STEAM_DISK_WRITE]", "写入失败"},
		{"install", "[STEAM_ACCESS_DENIED]", "访问被拒绝"},
		{"auth", "[STEAM_CHALLENGE_EXPIRED]", "已过期"},
		{"auth", "[STEAM_AUTH_PROCESS_FAILED] 退出码 8", "认证进程异常结束"},
		{"auth", "[STEAM_AUTH_REJECTED]", "未确认本次登录成功"},
		{"auth", "[STEAM_PROMPT_UNSUPPORTED]", "无法识别"},
		{"auth", "[STEAM_CONNECTION_FAILED]", "连接 Steam"},
		{"auth", "[UNRECOGNIZED]", "未能确认"},
		{"install", "[STEAM_INSTALL_FAILED] SteamCMD 下载或校验失败（退出码 8）", "退出码 8"},
		{"install", "[STEAM_INSTALL_FAILED] SteamCMD 下载或校验失败（退出码 secret）", "具体原因未确认"},
	} {
		got := steamFailure(tc.action, tc.message+" private-output")
		if !strings.Contains(got, tc.want) || strings.Contains(got, "private-output") {
			t.Errorf("%s 映射不符：%s", tc.message, got)
		}
	}
}

func TestSteamAuthenticationAndDeletionReceipt(t *testing.T) {
	s, w, a, in := steamFixture(t)
	ctx := t.Context()
	account := operationID()
	oldCall := w.call
	w.call = func(action, key string, payload map[string]any) (map[string]any, error) {
		if action == "accounts.list" {
			return map[string]any{"accounts": []any{map[string]any{"accountId": account, "loginName": "fixture"}}, "activeAccountId": account}, nil
		}
		return oldCall(action, key, payload)
	}
	request := SteamRequest{NodeID: in.NodeID, Action: "auth", RequestID: operationID(), LoginName: "fixture"}
	w.submit = func(action, id string, payload map[string]any) (string, error) {
		if action != "auth.begin" || payload["loginName"] != "fixture" || len(payload) != 2 {
			t.Fatal("认证提交载荷不符")
		}
		return w.task.TaskID, nil
	}
	if _, e := s.StartSteam(ctx, a, request); e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct{ phase, want string }{
		{"checkingSteamCMD", "检查 SteamCMD"}, {"loadingSteamAPI", "加载 Steam API"},
		{"waitingForInput", "等待认证应答"}, {"authenticating", "登录结果"},
		{"waitingForApproval", "手机应用"}, {"verifyingCache", "复用"},
		{"private-output", ""}, {"downloading", ""},
	} {
		w.task.Progress = &pb.TaskProgress{Phase: tc.phase, BytesTransferred: 3, TotalBytes: new(uint64(10))}
		if e := s.reconcileSteam(ctx, request.RequestID); e != nil {
			t.Fatal(e)
		}
		v, e := s.SteamStatus(ctx, a, request.RequestID)
		if e != nil || v.Phase != "running" || (v.Progress == nil) != (tc.want == "") || v.Progress != nil && (!strings.Contains(v.Progress.Phase, tc.want) || v.Progress.Bytes != "" || v.Progress.TotalBytes != "") {
			t.Fatal(tc.phase, v.Progress, e)
		}
		cards, e := s.db.ListTasks(ctx, a.User.ID, 0, 10)
		if e != nil || len(cards) != 1 || cards[0].Progress != 0 || !strings.Contains(cards[0].Message, tc.want) || strings.Contains(cards[0].Message, "private-output") || w.submits != 1 {
			t.Fatal(tc.phase, cards, e)
		}
	}
	w.task.Progress = nil
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"account": map[string]any{"accountId": account, "loginName": "fixture", "private": "not-for-panel"}, "cacheVerified": true}
	if e := s.reconcileSteam(ctx, request.RequestID); e != nil {
		t.Fatal(e)
	}
	row, e := s.db.SteamOperation(ctx, request.RequestID)
	if e != nil || strings.Contains(string(row.Data), "not-for-panel") {
		t.Fatal("原始账号结果不得入库", e)
	}
	if view, e := s.SteamStatus(ctx, a, request.RequestID); e != nil || view.Phase != "succeeded" || view.AccountID != account {
		t.Fatal(view, e)
	}
	in.LoginMode, in.AccountID = "account", account
	w.submit = func(action, id string, payload map[string]any) (string, error) {
		if action != "deployment.submit" || payload["login"].(map[string]any)["accountId"] != account {
			t.Fatal("下载未绑定账号")
		}
		return w.task.TaskID, nil
	}
	w.task.TaskID = operationID()
	if _, e := s.StartSteam(ctx, a, in); e != nil {
		t.Fatal(e)
	}
	remove := SteamRequest{NodeID: in.NodeID, Action: "deleteAccount", AccountID: account, RequestID: operationID()}
	if _, e := s.StartSteam(ctx, a, remove); !errors.Is(e, ErrConflict) {
		t.Fatal("下载期间不能清除原缓存", e)
	}
	w.task.Result = map[string]any{"completed": true, "accountId": account, "appId": "258550", "directory": in.Directory}
	for range 2 {
		if e := s.reconcileSteam(ctx, in.RequestID); e != nil {
			t.Fatal(e)
		}
	}
	w.task.TaskID = operationID()
	w.submit = func(action, id string, payload map[string]any) (string, error) {
		if action != "accounts.delete.submit" || payload["accountId"] != account || len(payload) != 1 {
			t.Fatal("缓存删除目标有误")
		}
		return w.task.TaskID, nil
	}
	if _, e := s.StartSteam(ctx, a, remove); e != nil {
		t.Fatal(e)
	}
	w.task.Result = map[string]any{"deleted": true, "accountId": account}
	if e := s.reconcileSteam(ctx, remove.RequestID); e != nil {
		t.Fatal(e)
	}
	if r, e := s.load(ctx, w.snap.ID); e != nil || r.SteamAccountID != account {
		t.Fatal("删除账号不应解绑实例", e)
	}
	cards, e := s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if e != nil || len(cards) != 3 || cards[0].Type != "steam.deleteaccount" || cards[0].Status != "succeeded" {
		t.Fatal(cards, e)
	}
	entries, e := s.history.List(ctx, 0, 0, 10)
	if e != nil || len(entries) != 4 || entries[0].Operation != "deleteSteamAccount" || entries[2].Operation != "authenticateSteamAccount" || entries[3].Operation != "addSteamAccount" {
		t.Fatal(entries, e)
	}
}

func TestLinuxSteamAndInstanceDefaultsFollowAuthorizedRoot(t *testing.T) {
	s, w, actor, req := steamFixture(t)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "generation-1", "/"
	root := "/games/first"
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		switch action {
		case "file.resolveDirectory":
			if input["path"] != "/" || input["view"] != "file" {
				t.Fatal("解析了错误的文件视图", input)
			}
			return map[string]any{"nodeId": req.NodeID, "binding": map[string]any{
				"filePath": "/", "hostPath": root, "generation": w.c.DirectoryGeneration,
				"proof": map[string]any{"identity": root}, "canRemove": false,
			}}, nil
		case "environment.get":
			return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:local"}, nil
		default:
			t.Fatal("意外的调用", action)
			return nil, nil
		}
	}
	for _, next := range []string{"/games/first", "/games/second"} {
		root = next
		w.c.DirectoryGeneration += "x"
		options, err := s.Options(t.Context(), actor, req.NodeID)
		if err != nil || options.BasePath != root || !strings.HasPrefix(options.SuggestedPath, root+"/") {
			t.Fatal("实例默认目录未跟随授权根", options, err)
		}
		catalog, err := s.SteamCatalog(t.Context(), actor, req.NodeID)
		if err != nil || catalog.BasePath != root {
			t.Fatal("Steam 默认目录未跟随授权根", catalog.BasePath, err)
		}
	}
	if _, err := s.SetBase(t.Context(), actor, req.NodeID, "/other"); !errors.Is(err, ErrInvalid) {
		t.Fatal("Linux 不应把旧设置冒充授权根", err)
	}
	w.c.DirectoryBinding = false
	options, err := s.Options(t.Context(), actor, req.NodeID)
	if err != nil || options.BasePath != "" || options.SuggestedPath != "" {
		t.Fatal("授权不可核实时不能沿用旧路径", options, err)
	}
	view, err := s.StartSteam(t.Context(), actor, req)
	if err != nil || view.Phase != "pending" || w.submits != 1 {
		t.Fatal("默认路径不可用时仍应允许手填合法路径", view, err)
	}
}
