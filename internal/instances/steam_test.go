package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type steamWire struct {
	*catalogTestWire
	task           instancewire.TaskResult
	submits, saves int
	submit         func(string, string, map[string]any) (string, error)
	readTask       func(node, request, id string) (instancewire.TaskResult, error)
	readSaved      func(node, provider, id string) (instancewire.Snapshot, error)
}

func (w *steamWire) SubmitSteam(_ context.Context, node, action, id string, in map[string]any) (string, error) {
	w.submits++
	return w.submit(action, id, in)
}
func (w *steamWire) Task(_ context.Context, node, plugin, action, request, id string) (instancewire.TaskResult, error) {
	if w.readTask != nil {
		return w.readTask(node, request, id)
	}
	return w.task, nil
}

func (w *steamWire) Get(ctx context.Context, node, provider, id string) (instancewire.Snapshot, error) {
	if w.readSaved != nil {
		return w.readSaved(node, provider, id)
	}
	return w.catalogTestWire.Get(ctx, node, provider, id)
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
			return map[string]any{"ready": true, "platform": w.c.OS, "imageId": "sha256:local", "rootLayout": w.c.OS == "linux"}, nil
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
	for _, stage := range []struct{ phase, label string }{
		{"connectingForVerification", "正在为校验连接 Steam"},
		{"waitingForVerification", "已连接 Steam，等待校验进度"},
	} {
		// 这些阶段即使收到旧字节数，也不能显示下载或校验百分比。
		w.task.Progress.Phase = stage.phase
		if p := poll(v.OperationID).Progress; p == nil || p.Phase != stage.label || p.Bytes != "" || p.TotalBytes != "" {
			t.Fatal(stage.phase, p)
		}
		if cards, e = s.db.ListTasks(ctx, a.User.ID, 0, 10); e != nil || len(cards) != 1 || cards[0].Progress != 0 || !strings.HasPrefix(cards[0].Message, stage.label) || w.saves != 0 {
			t.Fatal(stage.phase, cards, e)
		}
	}
	w.task.Progress = &pb.TaskProgress{Phase: "verifying", BytesTransferred: 6, TotalBytes: new(uint64(10))}
	if p := poll(v.OperationID).Progress; p == nil || p.Phase != "正在校验游戏文件" || p.Bytes != "6" || p.TotalBytes != "10" {
		t.Fatal(p)
	}
	if cards, e = s.db.ListTasks(ctx, a.User.ID, 0, 10); e != nil || len(cards) != 1 || cards[0].Progress != 60 {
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
	if v = poll(v.OperationID); v.Phase != "needsReview" || w.saves != 0 || w.submits != 1 {
		t.Fatal("布局缺失的回执不得保存或重发", v, w.saves, w.submits)
	}
	w.task.Result["directoryLayout"] = "legacy"
	if v = poll(v.OperationID); v.Phase != "needsReview" || w.saves != 0 {
		t.Fatal("布局不符的回执不得保存", v, w.saves)
	}
	w.task.Result["directoryLayout"] = steamRootLayout
	if v = poll(v.OperationID); v.Phase != "savingInstance" || v.InstanceID != "" || w.saves != 1 {
		t.Fatal(v, w.saves)
	}
	if records, e := s.all(ctx); e != nil || len(records) != 0 {
		t.Fatal(records, e)
	}
	s = New(s.db, w, s.history, nil)
	if v = poll(v.OperationID); v.Phase != "succeeded" || v.InstanceID != w.snap.ID || w.saves != 1 || w.submits != 1 {
		t.Fatal(v)
	}
	if !reflect.DeepEqual(w.snap.Config["mounts"], []any{map[string]any{"source": req.Directory, "target": steamGameDir}}) {
		t.Fatal("宿主实例根未绑定到游戏工作目录", w.snap.Config["mounts"])
	}
	r, e := s.load(ctx, v.InstanceID)
	if e != nil || r.MarketGameID != req.MarketGameID || r.SteamCatalogSHA256 != steamManifestSHA(market.BuiltinData()) || r.State != "stopped" || r.Mode != "docker" || r.GamePresetID != "" || len(r.SteamPorts) == 0 || r.SteamDirectoryLayout != steamRootLayout {
		t.Fatal(r, e)
	}
	r.MemberIDs = []int64{7}
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	dataDir := t.TempDir()
	presetFile := filepath.Join(dataDir, market.Filename)
	if err := os.WriteFile(presetFile, []byte(`{"source":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureSteamCatalog(dataDir); err == nil {
		t.Fatal("现有预设文件无效时必须报告错误")
	}
	if _, err := s.SteamCatalog(ctx, a, req.NodeID, ""); !errors.Is(err, ErrInvalid) {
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
			if act != "deployment.submit" || game["action"] != action || game["instanceId"] != w.snap.ID || game["revision"] != "1" || game["appId"] != "258550" || game["directoryLayout"] != steamRootLayout || (game["confirmReinstall"] == true) != (action == "reinstall") {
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

func TestSteamRootLayoutRequiresCapabilityButKeepsLegacyMaintenance(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "environment.get" {
			t.Fatal(action)
		}
		return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:old"}, nil
	}
	if _, err := s.StartSteam(ctx, a, req); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), steamRootUpdate) || w.submits != 0 {
		t.Fatal(err, w.submits)
	}
	if _, err := s.db.SteamOperation(ctx, req.RequestID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("不兼容节点未提交原任务，不应预留目录", err)
	}
	r := Record{ID: operationID(), NodeID: req.NodeID, RemoteID: operationID(), Provider: instancewire.Docker, Revision: 1,
		Name: req.Name, MarketGameID: req.MarketGameID, SteamAppID: "258550", WorkDir: req.Directory, SteamDirectory: req.Directory, SteamDirectoryLayout: steamRootLayout}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Mode: "docker", Revision: 1, State: "stopped"}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	maintain := SteamRequest{RequestID: operationID(), InstanceID: r.ID, Action: "reinstall", ConfirmReinstall: true}
	if _, err := s.StartSteam(ctx, a, maintain); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), steamRootUpdate) || w.submits != 0 {
		t.Fatal("旧节点不应维护根布局实例", err, w.submits)
	}
	r.SteamDirectoryLayout = ""
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	w.submit = func(action, key string, in map[string]any) (string, error) {
		game := in["game"].(map[string]any)
		if _, present := game["directoryLayout"]; present || game["instanceId"] != r.RemoteID || game["directory"] != req.Directory {
			t.Fatal("旧实例维护必须保持原布局和身份", game)
		}
		return w.task.TaskID, nil
	}
	if _, err := s.StartSteam(ctx, a, maintain); err != nil || w.submits != 1 {
		t.Fatal(err, w.submits)
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true}
	if err := s.reconcileSteam(ctx, maintain.RequestID); err != nil {
		t.Fatal(err)
	}
	if got, err := s.SteamStatus(ctx, a, maintain.RequestID); err != nil || got.Phase != "succeeded" || got.InstanceID != r.ID {
		t.Fatal(got, err)
	}
}

func TestSteamDeleteAppManifestUsesOriginalNodeAndRequest(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	a.ViaMCP = true
	w.c.SteamBranch = true
	var capability any = "true"
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "environment.get" {
			t.Fatal(action)
		}
		return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:local", "rootLayout": true, "betaBranch": true, "deleteAppManifest": capability}, nil
	}
	r := Record{ID: operationID(), NodeID: req.NodeID, RemoteID: operationID(), Name: req.Name, Provider: instancewire.Docker,
		Mode: "docker", WorkDir: req.Directory, SteamDirectory: req.Directory, SteamDirectoryLayout: steamRootLayout,
		MarketGameID: req.MarketGameID, SteamAppID: "258550", SteamBranch: "experimental", State: "stopped", Version: 1, Revision: 1}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Mode: "docker", State: "stopped", Revision: 1}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	reset := SteamRequest{RequestID: operationID(), InstanceID: r.ID, Action: "update", DeleteAppManifest: true}
	if c, err := s.SteamCatalog(ctx, a, r.NodeID, "Rust"); err != nil || c.SupportsDeleteAppManifest {
		t.Fatalf("旧回执不得宣告支持：%+v %v", c, err)
	}
	if _, err := s.StartSteam(ctx, a, reset); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "升级") || w.submits != 0 {
		t.Fatal(err, w.submits)
	}
	if _, err := s.db.SteamOperation(ctx, reset.RequestID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("旧节点不能留下已受理的回执", err)
	}
	capability = true
	if c, err := s.SteamCatalog(ctx, a, r.NodeID, "Rust"); err != nil || !c.SupportsDeleteAppManifest {
		t.Fatalf("应返回目标节点已确认能力：%+v %v", c, err)
	}
	for _, action := range []string{"install", "reinstall"} {
		in := reset
		in.Action, in.ConfirmReinstall = action, action == "reinstall"
		if _, err := s.StartSteam(ctx, a, in); !errors.Is(err, ErrInvalid) || w.submits != 0 {
			t.Fatal(action, err, w.submits)
		}
	}
	for i, action := range []string{"update", "validate"} {
		mode := store.SingleNode
		if i != 0 {
			if err := s.db.AddNode(ctx, store.Node{ID: operationID(), Name: "其他节点"}, s.now()); err != nil {
				t.Fatal(err)
			}
			mode = store.MultiNode
		}
		if m, err := s.db.PanelNodeMode(ctx); err != nil || m.Mode != mode {
			t.Fatal(m, err)
		}
		in := reset
		in.Action, in.RequestID = action, operationID()
		w.task.TaskID = operationID()
		w.submit = func(operation, request string, payload map[string]any) (string, error) {
			game := payload["game"].(map[string]any)
			if operation != "deployment.submit" || request != in.RequestID || game["deleteAppManifest"] != true || game["action"] != action || game["branch"] != "experimental" || game["directory"] != r.SteamDirectory || game["appId"] != r.SteamAppID || game["instanceId"] != r.RemoteID {
				t.Fatal(operation, request, game)
			}
			return w.task.TaskID, nil
		}
		v, err := s.StartSteam(ctx, a, in)
		if err != nil || v.NodeID != r.NodeID || v.TaskID != w.task.TaskID {
			t.Fatal(v, err)
		}
		if replay, err := s.StartSteam(ctx, a, in); err != nil || replay != v || w.submits != i+1 {
			t.Fatal(replay, err, w.submits)
		}
		in.DeleteAppManifest = false
		if _, err := s.StartSteam(ctx, a, in); !errors.Is(err, ErrConflict) || w.submits != i+1 {
			t.Fatal(err, w.submits)
		}
		w.task.State = "succeeded"
		w.task.Result = map[string]any{"appId": r.SteamAppID, "directory": r.SteamDirectory, "branch": r.SteamBranch, "directoryLayout": steamRootLayout, "accountId": nil, "completed": true}
		if err := s.reconcileSteam(ctx, in.RequestID); err != nil {
			t.Fatal(err)
		}
		if final, err := s.SteamStatus(ctx, a, in.RequestID); err != nil || final.Phase != "succeeded" || final.InstanceID != r.ID {
			t.Fatal(final, err)
		}
	}
	audits, err := s.history.List(ctx, 0, 0, 10)
	if err != nil || len(audits) != 2 || audits[0].Operation != "validateSteamGame" || audits[1].Operation != "updateSteamGame" {
		t.Fatal(audits, err)
	}
	for _, entry := range audits {
		if entry.Transport != "mcp" || entry.Outcome != "success" || !strings.Contains(entry.OperationLabel, "选中删除 Steam 游戏文件清单") {
			t.Fatal(entry)
		}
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
	stale.readTask = func(_, _, _ string) (instancewire.TaskResult, error) {
		close(entered)
		<-release
		return instancewire.TaskResult{}, agentclient.ErrUnresponsive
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
	if err != nil || cardErr != nil || view.Phase != "failed" || view.NodeUnresponsive || len(cards) != 1 || cards[0].Status != "failed" || cards[0].NodeUnresponsive || w.submits != 1 || w.saves != 0 {
		t.Fatal(view, cards, err, cardErr, w.submits, w.saves)
	}
}

func TestSteamOriginalTaskSurvivesNodeDisconnect(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	now := time.Now()
	s.now = func() time.Time { return now }
	w.submit = func(string, string, map[string]any) (string, error) {
		return "", status.Error(codes.DeadlineExceeded, "受理回执超时")
	}
	first, err := s.StartSteam(ctx, a, req)
	if err != nil || first.Phase != "pending" || first.TaskID != "" || !first.NodeUnresponsive {
		t.Fatal(first, err)
	}
	events, unsubscribe := s.db.SubscribeTasks()
	defer unsubscribe()
	cardEvent := func() store.Task {
		t.Helper()
		select {
		case task := <-events:
			return task
		case <-time.After(2 * time.Second):
			t.Fatal("未收到原任务卡变更")
			return store.Task{}
		}
	}
	poll := func() SteamView {
		t.Helper()
		if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
			t.Fatal(err)
		}
		v, err := s.SteamStatus(ctx, a, req.RequestID)
		if err != nil || v.OperationID != req.RequestID || v.NodeID != req.NodeID {
			t.Fatal(v, err)
		}
		return v
	}
	var wantID string
	var taskErr error
	w.readTask = func(node, request, id string) (instancewire.TaskResult, error) {
		if node != req.NodeID || request != req.RequestID || id != wantID {
			t.Fatal("没有按原节点、提交键或任务编号回读", node, request, id)
		}
		return w.task, taskErr
	}
	w.task.Progress = &pb.TaskProgress{Phase: "downloading", BytesTransferred: 5, TotalBytes: new(uint64(10))}
	v := poll()
	if v.NodeUnresponsive || v.Phase != "running" || v.TaskID != w.task.TaskID || v.Progress == nil || v.Progress.Bytes != "5" {
		t.Fatal(v)
	}
	wantID, taskErr = v.TaskID, status.Error(codes.Unavailable, "error reading from server: EOF")
	base := cardEvent()
	if v = poll(); !v.NodeUnresponsive || v.Phase != "running" || v.Progress == nil || v.Progress.Bytes != "5" {
		t.Fatal(v)
	}
	offline := cardEvent()
	if offline.ID != base.ID || !offline.NodeUnresponsive || offline.Progress != base.Progress || !strings.Contains(offline.Message, req.RequestID) {
		t.Fatal(offline, base)
	}
	before, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	poll()
	after, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil || before.Revision != after.Revision || after.MirroredRevision != after.Revision {
		t.Fatal("相同的掉线结果不应反复写入或同步", before.Revision, after.Revision, after.MirroredRevision, err)
	}
	taskErr = status.Error(codes.Unavailable, "plugin is not ready; call not dispatched")
	if v = poll(); v.NodeUnresponsive || v.Phase != "running" {
		t.Fatal(v)
	}
	_ = cardEvent()
	taskErr = status.Error(codes.NotFound, "未找到原任务")
	poll()
	taskErr = agentclient.ErrUnresponsive
	now = now.Add(2 * time.Minute)
	if v = poll(); !v.NodeUnresponsive {
		t.Fatal(v)
	}
	_ = cardEvent()
	taskErr = status.Error(codes.NotFound, "未找到原任务")
	if v = poll(); v.NodeUnresponsive || v.Phase == "needsReview" {
		t.Fatal("离线时段不计入持续查无回执", v)
	}
	_ = cardEvent()
	taskErr = nil
	w.task.Progress.BytesTransferred = 8
	if v = poll(); v.NodeUnresponsive || v.Progress == nil || v.Progress.Bytes != "8" {
		t.Fatal(v)
	}
	if latest := cardEvent(); latest.ID != base.ID || latest.Progress != 80 || latest.NodeUnresponsive {
		t.Fatal(latest)
	}
	taskErr = agentclient.ErrUnresponsive
	poll()
	_ = cardEvent()
	taskErr = nil
	w.task.State, w.task.Message = "failed", "[STEAM_DISK_FULL]"
	if v = poll(); v.Phase != "failed" || v.NodeUnresponsive || !strings.Contains(v.Error, "空间不足") || w.submits != 1 || w.saves != 0 {
		t.Fatal(v, w.submits, w.saves)
	}
	if latest := cardEvent(); latest.ID != base.ID || latest.Status != "failed" || latest.NodeUnresponsive {
		t.Fatal(latest)
	}
}

func TestSteamSaveDistinguishesNotDispatchedFromLostReply(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	if _, err := s.StartSteam(ctx, a, req); err != nil {
		t.Fatal(err)
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	beforeDispatch := instancewire.New(func(context.Context, string, func(store.Node, *agentclient.Client) error) error {
		return agentclient.ErrUnresponsive
	})
	call := w.call
	var remoteID string
	attempts := 0
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "instance.save" {
			attempts++
			if attempts == 1 {
				remoteID = catalogString(in, "createId")
				return beforeDispatch.Call(ctx, req.NodeID, instancewire.Docker, action, key, in)
			}
			if key != req.RequestID || in["createId"] != remoteID {
				t.Fatal("首次保存资格恢复后修改了原编号", in)
			}
		}
		return call(action, key, in)
	}
	poll := func(phase string, disconnected bool) steamOperation {
		t.Helper()
		if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
			t.Fatal(err)
		}
		op, err := s.deploymentStatus(ctx, a, req.RequestID, false)
		if err != nil || op.Phase != phase || op.view().NodeUnresponsive != disconnected || op.RemoteID != remoteID {
			t.Fatal(op.view(), err)
		}
		return op
	}
	if op := poll("savingInstance", true); op.SaveSent || w.saves != 0 {
		t.Fatal("未派发证明未持久化", op.SaveSent, w.saves)
	}
	if op := poll("savingInstance", true); !op.SaveSent || w.saves != 1 {
		t.Fatal("保存回执超时并不证明未派发", op.SaveSent, w.saves)
	}
	w.readSaved = func(node, provider, id string) (instancewire.Snapshot, error) {
		if node != req.NodeID || provider != instancewire.Docker || id != remoteID {
			t.Fatal("只允许按原实例编号核对", node, provider, id)
		}
		return instancewire.Snapshot{}, agentclient.ErrUnresponsive
	}
	poll("savingInstance", true)
	w.readSaved = nil
	op := poll("succeeded", false)
	items, err := s.all(ctx)
	if err != nil || len(items) != 1 || items[0].ID != op.InstanceID || items[0].State != "stopped" || w.saves != 1 || attempts != 2 || w.submits != 1 {
		t.Fatal(items, err, attempts, w.saves, w.submits)
	}
}

func TestSteamOtherNodeKeepsProgressWhileOriginalNodeTimesOut(t *testing.T) {
	s, w, a, first := steamFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	second := first
	second.NodeID, second.RequestID = operationID(), operationID()
	if err := s.db.AddNode(ctx, store.Node{ID: second.NodeID, Name: "另一节点"}, s.now()); err != nil {
		t.Fatal(err)
	}
	if err := s.db.SetInstanceBase(ctx, second.NodeID, "/base"); err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{first.RequestID: operationID(), second.RequestID: operationID()}
	w.submit = func(_, key string, _ map[string]any) (string, error) { return ids[key], nil }
	for _, req := range []SteamRequest{first, second} {
		if _, err := s.StartSteam(ctx, a, req); err != nil {
			t.Fatal(err)
		}
	}
	entered, disconnect := make(chan struct{}, 1), make(chan struct{})
	w.readTask = func(node, key, id string) (instancewire.TaskResult, error) {
		if node == first.NodeID && key == first.RequestID && id == ids[key] {
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-disconnect:
				return instancewire.TaskResult{}, agentclient.ErrUnresponsive
			case <-ctx.Done():
				return instancewire.TaskResult{}, ctx.Err()
			}
		}
		if node == second.NodeID && key == second.RequestID && id == ids[key] {
			return instancewire.TaskResult{TaskID: id, State: "running", Progress: &pb.TaskProgress{Phase: "downloading", BytesTransferred: 3, TotalBytes: new(uint64(10))}}, nil
		}
		return instancewire.TaskResult{}, errors.New("操作串到了另一节点或编号")
	}
	events, unsub := s.db.SubscribeTasks()
	defer unsub()
	done := make(chan struct{})
	go func() { defer close(done); s.runSteam(ctx) }()
	defer func() { cancel(); <-done }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("原节点未进入读回执等待")
	}
	select {
	case event := <-events:
		if event.NodeUnresponsive || event.Progress != 30 || !strings.Contains(event.Message, second.RequestID) {
			t.Fatal(event)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("在线节点的进度不应等原节点读超时")
	}
	close(disconnect)
	select {
	case event := <-events:
		if !event.NodeUnresponsive || !strings.Contains(event.Message, first.RequestID) || w.submits != 2 {
			t.Fatal(event, w.submits)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("没有同步断线提示到原节点任务")
	}
}

func TestSteamReleasedWhileOfflineDoesNotExposeStaleNodeFlag(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	w.submit = func(string, string, map[string]any) (string, error) { return "", context.DeadlineExceeded }
	if _, err := s.StartSteam(ctx, a, req); err != nil {
		t.Fatal(err)
	}
	stale, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	card, _, changed, err := s.db.ReleaseTask(ctx, 0, "steam:"+req.RequestID)
	if err != nil || !changed || card.NodeUnresponsive || card.Status != "interrupted" {
		t.Fatal(card, changed, err)
	}
	if updated, err := s.db.UpdateSteamOperation(ctx, stale); err != nil || updated {
		t.Fatal("晚到回执不能恢复已解除的原操作", updated, err)
	}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	view, err := s.SteamStatus(ctx, a, req.RequestID)
	if err != nil || view.Phase != "failed" || view.NodeUnresponsive || !strings.Contains(view.Error, "已解除面板占用") {
		t.Fatal(view, err)
	}
	if got, err := s.db.GetTask(ctx, card.ID); err != nil || got.Status != "interrupted" || got.NodeUnresponsive || w.submits != 1 {
		t.Fatal(got, w.submits, err)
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
		v, e := s.SteamCatalog(ctx, a, in.NodeID, "")
		if e != nil || v.Ready != ready || len(v.Games) != count || !ready && (len(v.Blockers) == 0 || v.Blockers[0]["code"] != code) {
			t.Fatal(v, e)
		}
	}
	check(true, 46, "")
	w.c.Images = []string{steamImage + "-wrong"}
	if missing, e := s.SteamCatalog(ctx, a, in.NodeID, ""); e != nil ||
		missing.Ready || !missing.NativeConfirmationRequired || len(missing.Blockers) != 0 || len(missing.Warnings) != 1 ||
		missing.Warnings[0]["code"] != "imageMissing" || !strings.Contains(missing.Warnings[0]["message"], "环境管理") {
		t.Fatal("缺镜像只告警，仍可进入原生预检，也可前往当前节点的环境管理", missing, e)
	}
	w.c.Architecture = "aarch64"
	check(false, 0, "architecture")
	w.c.OS = "windows"
	w.c.Architecture = "amd64"
	w.c.Modes = []string{"pty"}
	w.c.ByMode["pty"] = instancewire.ModeCaps{Terminal: true}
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

func TestSteamToolSettingsFromSelectedNode(t *testing.T) {
	s, wire, a, in := steamFixture(t)
	ctx := t.Context()
	wire.c.OS, wire.c.Modes = "windows", []string{"pty"}
	legacy, err := s.db.Node(ctx, in.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	legacy.SteamCMDDirectory = `C:\OldSteamCMD`
	if err := s.db.UpdateNode(ctx, legacy); err != nil {
		t.Fatal(err)
	}
	const pluginDir = `\\server\tools\SteamCMD`
	token := strings.Repeat("c", 64)
	for _, tt := range []struct {
		name, platform, expectedCode string
		response                     map[string]any
		directory                    *string
		policy                       *bool
	}{
		{"新插件覆盖旧路径", "windows", "", map[string]any{"steamcmdDirectory": pluginDir, "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, new(pluginDir), new(true)},
		{"明确清空不会回退", "windows", "steamcmdDirectory", map[string]any{"steamcmdDirectory": "", "disableSteamcmdSelfUpdate": false, "steamcmdConfigToken": token}, new(""), new(false)},
		{"新插件无有效路径不推断旧值", "windows", "steamcmdDirectory", map[string]any{"disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, nil, new(true)},
		{"节点明确缺少工具则引导安装", "windows", "steamcmdMissing", map[string]any{"steamcmdProblem": "directoryMissing", "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, nil, new(true)},
		{"已配置但目录无效不引导安装", "windows", "steamcmdInvalid", map[string]any{"steamcmdProblem": "directoryInvalid", "steamcmdDirectory": pluginDir, "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, new(pluginDir), new(true)},
		{"自动识别受管目录", "windows", "", map[string]any{"steamcmdDirectory": pluginDir, "steamcmdManaged": true, "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, new(pluginDir), new(true)},
		{"裸工具不能探测", "windows", "steamcmdNotInitialized", map[string]any{"steamcmdDirectory": pluginDir, "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token, "steamcmdProblem": "notInitialized", "probeRequired": true}, new(pluginDir), new(true)},
		{"旧插件只报告路径", "windows", "", map[string]any{"steamcmdDirectory": legacy.SteamCMDDirectory}, new(legacy.SteamCMDDirectory), nil},
		{"Linux 不接收旧路径输入且不展示路径", "linux", "", map[string]any{"steamcmdDirectory": pluginDir, "disableSteamcmdSelfUpdate": false, "steamcmdConfigToken": token}, nil, new(false)},
		{"Linux 默认开启但 helper 不支持", "linux", "steamcmdSelfUpdateUnsupported", map[string]any{"disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token, "steamcmdProblem": "selfUpdateUnsupported"}, nil, new(true)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			wire.c.OS = tt.platform
			wire.call = func(action, _ string, input map[string]any) (map[string]any, error) {
				if action != "environment.get" || input["expectedSteamcmdConfigToken"] != nil || (tt.platform == "windows" && input["steamcmdDirectory"] != legacy.SteamCMDDirectory) || (tt.platform == "linux" && len(input) != 0) {
					t.Fatal(action, input)
				}
				tt.response["platform"], tt.response["ready"], tt.response["imageId"] = tt.platform, true, "sha256:local"
				return tt.response, nil
			}
			v, err := s.steamEnvironment(ctx, a, in.NodeID, "")
			code := ""
			if len(v.Blockers) > 0 {
				code = v.Blockers[0]["code"]
			}
			if err != nil || code != tt.expectedCode || v.Ready != (code == "") || v.ProbeRequired || !reflect.DeepEqual(tt.directory, v.SteamCMDDirectory) || !reflect.DeepEqual(tt.policy, v.DisableSelfUpdate) {
				t.Fatalf("SteamCMD 预检设置不符：%+v %v", v, err)
			}
			if code == "steamcmdMissing" && (v.NodeID != in.NodeID || !strings.Contains(v.Blockers[0]["message"], "环境管理")) {
				t.Fatalf("缺少 SteamCMD 时应提示前往所选节点的环境管理：%+v", v)
			}
		})
	}
}

func TestSteamToolSettingsChangeBetweenCheckAndDispatch(t *testing.T) {
	s, wire, a, in := steamFixture(t)
	const platform = "linux"
	preflight := make(chan struct{})
	reloaded := make(chan struct{})
	oldToken, newToken := strings.Repeat("a", 64), strings.Repeat("b", 64)
	current := oldToken
	submitted := 0
	wire.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "environment.get" {
			return nil, errors.New("意外动作：" + action)
		}
		snapshot := current
		if snapshot == oldToken {
			close(preflight)
			<-reloaded
		}
		return map[string]any{"ready": true, "platform": platform, "imageId": "sha256:local", "rootLayout": true,
			"disableSteamcmdSelfUpdate": snapshot == oldToken, "steamcmdConfigToken": snapshot}, nil
	}
	wire.submit = func(_, _ string, payload map[string]any) (string, error) {
		submitted++
		if got := payload["environment"].(map[string]any)["expectedSteamcmdConfigToken"]; got != current {
			if got != oldToken {
				t.Fatalf("未绑定预检配置：%v", got)
			}
			return "", status.Error(codes.FailedPrecondition, "[STEAM_CONFIG_CHANGED] 私有输出")
		}
		return wire.task.TaskID, nil
	}
	go func() {
		<-preflight
		current = newToken
		close(reloaded)
	}()
	v, err := s.StartSteam(t.Context(), a, in)
	if err != nil || v.Phase != "failed" || v.Error != steamToolConfigChanged || submitted != 1 {
		t.Fatalf("改配后不能以原配置启动或重派：%+v %v %d", v, err, submitted)
	}
	if got, err := s.StartSteam(t.Context(), a, in); err != nil || got != v || submitted != 1 {
		t.Fatalf("原号没有复用最终回执：%+v %v %d", got, err, submitted)
	}
	in.RequestID = operationID()
	if got, err := s.StartSteam(t.Context(), a, in); err != nil || got.Phase != "pending" || submitted != 2 {
		t.Fatalf("新操作应可使用新配置：%+v %v %d", got, err, submitted)
	}
}

func TestSteamProbeWithOnlyPluginToolDirectory(t *testing.T) {
	s, wire, a, in := steamFixture(t)
	wire.c.OS, wire.c.Modes = "windows", []string{"pty"}
	token := strings.Repeat("d", 64)
	wire.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "environment.get" || len(input) != 0 {
			t.Fatal(action, input)
		}
		return map[string]any{"platform": "windows", "ready": false, "probeRequired": true,
			"steamcmdDirectory": `C:\NewSteamCMD`, "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": token}, nil
	}
	wire.submit = func(action, _ string, payload map[string]any) (string, error) {
		if action != "environment.probe.submit" || !reflect.DeepEqual(payload, map[string]any{"expectedSteamcmdConfigToken": token}) {
			t.Fatal(action, payload)
		}
		return wire.task.TaskID, nil
	}
	v, err := s.StartSteam(t.Context(), a, SteamRequest{NodeID: in.NodeID, RequestID: in.RequestID, Action: "probe"})
	if err != nil || v.Phase != "pending" || wire.submits != 1 {
		t.Fatal(v, err)
	}
}

func TestSteamLaunchPresetsRunGameDirectly(t *testing.T) {
	games, err := market.Catalog()
	if err != nil {
		t.Fatal(err)
	}
	nonRoot := map[string]bool{"Palworld": true, "Satisfactory": true, "Soulmask_Linux": true, "VEIN": true,
		"Smalland: Survive the Wilds": true, "RuneScape": true, "Nightingale": true, "Garry's Mod": true}
	for _, game := range games {
		if game.LinuxNonRoot != nonRoot[game.Key] {
			t.Fatal("非 root 标记不符", game.Key)
		}
		delete(nonRoot, game.Key)
		for platform, preset := range game.LaunchPresets {
			t.Run(game.Key+"/"+platform, func(t *testing.T) {
				dir := "/srv/game with spaces"
				if platform == "windows" {
					dir = `C:\Games\game with spaces`
				}
				config := steamConfig(SteamCatalog{Platform: platform}, game, preset, dir, "bridge")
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
				if game.LinuxNonRoot {
					want = append([]string{steamRunNonRoot}, want...)
				}
				mounts := []any{map[string]any{"source": dir, "target": "/data/server"}}
				if !reflect.DeepEqual(config["args"], want) || config["image"] != steamImage || config["workingDir"] != "/data/server" || !reflect.DeepEqual(config["mounts"], mounts) {
					t.Fatal("Linux 游戏的命令、镜像或持久目录不符", config)
				}
			})
		}
	}
	if len(nonRoot) != 0 {
		t.Fatal("非 root 游戏从清单丢失", nonRoot)
	}
}

func TestSteamNonRootDeploymentUsesSharedImageAndKeepsEditedCommand(t *testing.T) {
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	req.MarketGameID = "steam:Palworld"
	req.StartCommand = new(`/bin/bash -lc 'exec ./server --name "two words"'`)
	w.c.Images = []string{steamImage + "-wrong"}
	if _, err := s.StartSteam(ctx, a, req); err == nil || !strings.Contains(err.Error(), "请确认原生部署风险") || w.submits != 0 {
		t.Fatal("缺共享镜像时不应提交游戏下载", err, w.submits)
	}
	if _, err := s.db.SteamOperation(ctx, req.RequestID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("镜像导入后应能重用同一个尚未记录的请求", err)
	}

	w.c.Images = []string{strings.TrimPrefix(steamImage, "docker.io/")}
	c, err := s.SteamCatalog(ctx, a, req.NodeID, "")
	if err != nil || !c.Ready {
		t.Fatal(c, err)
	}
	found := false
	for _, game := range c.Games {
		if game["marketGameId"] == req.MarketGameID {
			found = true
			if !strings.Contains(catalogString(game, "launchWarning"), "含降权启动器的新版 steam-games-latest") || strings.Contains(catalogString(game, "startCommand"), steamRunNonRoot) {
				t.Fatal("应提示共享镜像需含启动器，并保持原游戏命令", game)
			}
		}
	}
	if !found {
		t.Fatal("清单缺少目标游戏")
	}
	w.submit = func(_, _ string, in map[string]any) (string, error) {
		want := map[string]any{"appId": "2394010", "directory": req.Directory, "action": "install", "directoryLayout": steamRootLayout}
		if !reflect.DeepEqual(in["game"], want) || len(in) != 3 {
			t.Fatal("SteamCMD 下载参数不应包含降权命令或镜像覆盖", in)
		}
		return w.task.TaskID, nil
	}
	if _, err := s.StartSteam(ctx, a, req); err != nil || w.submits != 1 {
		t.Fatal(err, w.submits)
	}
	row, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	var op steamOperation
	if err := json.Unmarshal(row.Data, &op); err != nil {
		t.Fatal(err)
	}
	want := []any{steamRunNonRoot, "/bin/bash", "-lc", `exec ./server --name "two words"`}
	if op.Config["image"] != steamImage || !reflect.DeepEqual(op.Config["args"], want) {
		t.Fatal("在途部署必须保留封装后的最终命令和镜像", op.Config)
	}
}

func TestSteamGarrysModDeploymentAndLegacyBinding(t *testing.T) {
	const marketID = "steam:Garry's Mod"
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	req.MarketGameID = marketID
	if id, err := s.resolveSteamBranchAppID("", marketID); err != nil || id != "4020" {
		t.Fatal("分支查询应使用盖瑞模组服务端编号", id, err)
	}
	if _, err := s.resolveSteamBranchAppID("1026340", marketID); !errors.Is(err, ErrInvalid) {
		t.Fatal("旧编号与当前游戏不符", err)
	}

	// 旧面板允许手填命令后安装潜渊症。不能用新编号在原目录执行维护。
	old := Record{
		ID: operationID(), NodeID: req.NodeID, RemoteID: operationID(), Provider: catalogProvider("docker"),
		MarketGameID: marketID, SteamAppID: "1026340", WorkDir: "/srv/legacy", SteamDirectory: "/srv/legacy",
	}
	if err := s.put(ctx, old); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"update", "validate", "reinstall"} {
		in := SteamRequest{RequestID: operationID(), InstanceID: old.ID, Action: action, ConfirmReinstall: action == "reinstall"}
		if _, err := s.StartSteam(ctx, a, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "与原部署不符") || w.submits != 0 {
			t.Fatal(action, err, w.submits)
		}
	}
	w.submit = func(action, _ string, in map[string]any) (string, error) {
		game, _ := in["game"].(map[string]any)
		if action != "deployment.submit" || game["appId"] != "4020" {
			t.Fatal("SteamCMD 下载目标错误", action, in)
		}
		return w.task.TaskID, nil
	}
	if _, err := s.StartSteam(ctx, a, req); err != nil || w.submits != 1 {
		t.Fatal(err, w.submits)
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
		{"auth", "[STEAM_LOGIN_CREDENTIALS_INVALID]", "Steam 账号或密码错误"},
		{"update", "[STEAM_LOGIN_CREDENTIALS_INVALID]", "节点未完成 SteamCMD 下载或校验"},
		{"auth", "SteamCMD 原始输出 ERROR (Invalid Password)", "未能确认"},
		{"auth", "内嵌 [STEAM_LOGIN_CREDENTIALS_INVALID]", "未能确认"},
		{"auth", "[STEAM_AUTH_PROCESS_FAILED] 退出码 5", "认证进程异常结束"},
		{"auth", "[STEAM_AUTH_PROCESS_FAILED] 退出码 8", "认证进程异常结束"},
		{"auth", "[STEAM_AUTH_REQUIRED]", "Steam 登录已失效"},
		{"auth", "[STEAM_AUTH_REJECTED]", "未确认本次登录成功"},
		{"auth", "[STEAM_PROMPT_UNSUPPORTED]", "无法识别"},
		{"auth", "[STEAM_CONNECTION_FAILED]", "连接 Steam"},
		{"auth", "[UNRECOGNIZED]", "未能确认"},
		{"install", "[STEAM_BRANCH_MISMATCH]", "目标 Steam 分支未生效（所选分支不存在或当前账号无权访问）"},
		{"update", "[STEAM_BRANCH_MISMATCH] raw stderr", "目标 Steam 分支未生效（所选分支不存在或当前账号无权访问）"},
		{"install", "[STEAM_INSTALL_FAILED] SteamCMD 下载或校验失败（退出码 8）", "退出码 8"},
		{"probe", "[STEAM_LINUX_RUNTIME] 内部诊断", "32 位系统运行库"},
		{"install", "[STEAM_INSTALL_FAILED] SteamCMD 下载或校验失败（退出码 secret）", "具体原因未确认"},
	} {
		got := steamFailure(tc.action, tc.message+" private-output")
		if !strings.Contains(got, tc.want) || strings.Contains(got, "private-output") {
			t.Errorf("%s 映射不符：%s", tc.message, got)
		}
	}
}

func TestSteamMissingConfigurationRedaction(t *testing.T) {
	const private = "https://example.invalid/depot?auth_key=private"
	const failure = "[STEAM_MISSING_CONFIGURATION] " + private + "（退出码 8）"
	want := steamFailure("install", failure)
	if !strings.Contains(want, "Missing configuration") || !strings.Contains(want, "退出码 8") || !strings.Contains(want, "已下载文件保留") || strings.Contains(want, private) {
		t.Fatalf("应显示固定原因和退出码，不应保留原始输出：%s", want)
	}
	s, w, a, req := steamFixture(t)
	ctx := t.Context()
	if _, err := s.StartSteam(ctx, a, req); err != nil {
		t.Fatal(err)
	}
	w.task.State, w.task.Message = "failed", failure
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	view, err := s.SteamStatus(ctx, a, req.RequestID)
	cards, cardErr := s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || cardErr != nil || view.Phase != "failed" || view.Error != want || len(cards) != 1 || cards[0].Status != "failed" || cards[0].Error != want || w.submits != 1 || w.saves != 0 {
		t.Fatal(view, cards, err, cardErr, w.submits, w.saves)
	}
	for _, raw := range []string{
		"[STEAM_INSTALL_FAILED] Failed to install app '2394010' (Missing configuration) " + private,
		"原始输出包含字样 [STEAM_MISSING_CONFIGURATION] " + private,
	} {
		got := steamFailure("install", raw)
		if strings.Contains(got, "Missing configuration") || strings.Contains(got, private) {
			t.Fatalf("未收到固定分类时不应推断或回显原始输出：%s", got)
		}
	}
}

func TestSteamInvalidCredentialsMirrorsSafeFailure(t *testing.T) {
	for _, mode := range []string{store.SingleNode, store.MultiNode} {
		t.Run(mode, func(t *testing.T) {
			s, w, a, in := steamFixture(t)
			ctx := t.Context()
			var otherNode string
			if mode == store.MultiNode {
				other := store.Node{ID: operationID(), Name: "第二个 Steam 测试节点"}
				if err := s.db.AddNode(ctx, other, s.now()); err != nil {
					t.Fatal(err)
				}
				otherNode = other.ID
			}
			if actual, _, err := s.db.SetPanelNodeMode(ctx, mode); err != nil || actual.Mode != mode {
				t.Fatal(actual, err)
			}
			request := SteamRequest{NodeID: in.NodeID, Action: "auth", RequestID: operationID(), LoginName: "fixture_account"}
			if _, err := s.StartSteam(ctx, a, request); err != nil {
				t.Fatal(err)
			}
			w.task.State = "failed"
			w.task.Message = "[STEAM_LOGIN_CREDENTIALS_INVALID] fixture_account raw-terminal-output"
			for range 2 {
				if err := s.reconcileSteam(ctx, request.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			const want = "Steam 账号或密码错误。请核对 Steam 登录名和密码后重新发起认证"
			view, err := s.SteamAuthStatus(ctx, a, request.NodeID, request.RequestID)
			if err != nil || view.Phase != "failed" || view.Error != want || view.Challenge != nil {
				t.Fatal(view, err)
			}
			if otherNode != "" {
				if _, err := s.SteamAuthStatus(ctx, a, otherNode, request.RequestID); !errors.Is(err, ErrNotFound) {
					t.Fatal("第二个节点不能读取原认证操作", err)
				}
			}
			cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
			if err != nil || len(cards) != 1 || cards[0].Status != "failed" || cards[0].Error != want || w.submits != 1 || w.saves != 0 {
				t.Fatal(cards, err, w.submits, w.saves)
			}
			row, err := s.db.SteamOperation(ctx, request.RequestID)
			if err != nil || strings.Contains(string(row.Data), "fixture_account") || strings.Contains(string(row.Data), "raw-terminal-output") {
				t.Fatal("持久化的认证操作不应含登录名或原始输出", err)
			}
		})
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
	w.task.Result = map[string]any{"completed": true, "accountId": account, "appId": "258550", "directory": in.Directory, "directoryLayout": steamRootLayout}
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
			return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:local", "rootLayout": true}, nil
		default:
			t.Fatal("意外的调用", action)
			return nil, nil
		}
	}
	for _, next := range []string{"/games/first", "/games/second"} {
		root = next
		w.c.DirectoryGeneration += "x"
		options, err := s.Options(t.Context(), actor, req.NodeID)
		if err != nil || options.BasePath != root || options.HostBasePath != root || options.DirectoryGeneration != w.c.DirectoryGeneration || options.SuggestedPath != root+"/"+options.RequestID || options.SuggestedFilePath != "/"+options.RequestID {
			t.Fatal("实例默认目录未跟随授权根", options, err)
		}
		catalog, err := s.SteamCatalog(t.Context(), actor, req.NodeID, "")
		if err != nil || catalog.BasePath != root {
			t.Fatal("Steam 默认目录未跟随授权根", catalog.BasePath, err)
		}
	}
	if _, err := s.SetBase(t.Context(), actor, req.NodeID, "/other"); !errors.Is(err, ErrInvalid) {
		t.Fatal("Linux 不应把旧设置冒充授权根", err)
	}
	w.c.DirectoryBinding = false
	options, err := s.Options(t.Context(), actor, req.NodeID)
	if err != nil || options.BasePath != "" || options.SuggestedPath != "" || options.SuggestedFilePath != "" || options.HostBasePath != "" || options.DirectoryGeneration != "" {
		t.Fatal("授权不可核实时不能沿用旧路径", options, err)
	}
	view, err := s.StartSteam(t.Context(), actor, req)
	if err != nil || view.Phase != "pending" || w.submits != 1 {
		t.Fatal("默认路径不可用时仍应允许手填合法路径", view, err)
	}
}

func TestSteamBranchDeployMaintenanceAndReceipt(t *testing.T) {
	// 1. 分支名称校验边界。
	for _, valid := range []string{"public", "staging", "aux01", "v1.2_beta-1", strings.Repeat("a", 64)} {
		if !validSteamBranch(valid) {
			t.Fatalf("合法分支名被拒绝：%q", valid)
		}
	}
	for _, invalid := range []string{"", "-beta", strings.Repeat("a", 65), "beta branch", "测试分支", "beta\n1", "a/b"} {
		if validSteamBranch(invalid) {
			t.Fatalf("非法分支名未被拒绝：%q", invalid)
		}
	}

	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	poll := func(id string) SteamView {
		t.Helper()
		if err := s.reconcileSteam(ctx, id); err != nil {
			t.Fatal(err)
		}
		v, err := s.SteamStatus(ctx, a, id)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}

	// 2. 支持目录布局但不支持分支的节点仍拒绝带 branch 的部署。
	badReq := req
	badReq.RequestID = operationID()
	badReq.Branch = "-invalid"
	if _, err := s.StartSteam(ctx, a, badReq); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatalf("非法分支名必须拒绝：%v submits=%d", err, w.submits)
	}
	req.Branch = "staging"
	if _, err := s.StartSteam(ctx, a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatalf("旧节点不支持分支时必须拒绝：%v submits=%d", err, w.submits)
	}
	// Linux 节点声明 SteamBranch 但旧 Helper 未返回 betaBranch=true：同样拒绝。
	w.c.SteamBranch = true
	if _, err := s.StartSteam(ctx, a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatalf("旧 Linux Helper 未声明 betaBranch 时必须拒绝：%v submits=%d", err, w.submits)
	}

	// 3. 升级节点与 Linux Helper 支持 betaBranch：部署 staging 并核对幂等与回执落库。
	baseCall := w.call
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "environment.get" {
			return map[string]any{"ready": true, "platform": "linux", "imageId": "sha256:new", "rootLayout": true, "betaBranch": true, "inspectAppInfo": true}, nil
		}
		return baseCall(action, key, in)
	}
	var gotGame map[string]any
	w.submit = func(action, _ string, in map[string]any) (string, error) {
		if action != "deployment.submit" {
			t.Fatalf("意外动作 %s", action)
		}
		gotGame = in["game"].(map[string]any)
		return w.task.TaskID, nil
	}
	v, err := s.StartSteam(ctx, a, req)
	if err != nil || v.Phase != "pending" || gotGame["branch"] != "staging" || gotGame["action"] != "install" {
		t.Fatalf("分支首装提交异常：v=%+v err=%v game=%v", v, err, gotGame)
	}
	// 相同 RequestID 改分支必须返回 ErrConflict（分支纳入 SHA-256 Digest）。
	changedBranch := req
	changedBranch.Branch = "public"
	if _, err := s.StartSteam(ctx, a, changedBranch); !errors.Is(err, ErrConflict) {
		t.Fatalf("同 RequestID 换分支必须冲突：%v", err)
	}

	// 回执中分支与请求不符时必须进入 needsReview，不创建实例。
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "branch": "public", "directoryLayout": steamRootLayout}
	if statusView := poll(req.RequestID); statusView.Phase != "needsReview" || w.saves != 0 {
		t.Fatalf("分支回执不符应进入 needsReview：%+v saves=%d", statusView, w.saves)
	}

	// 修正回执为 staging，推进至保存并完成，核对 Record.SteamBranch 与权限隔离。
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "branch": "staging", "directoryLayout": steamRootLayout}
	// 第一次 reconcile 触发 instance.save；回执超时以后仍只按原编号查询。
	if statusView := poll(req.RequestID); statusView.Phase != "savingInstance" || w.saves != 1 {
		t.Fatalf("首次保存预期 savingInstance：%+v saves=%d", statusView, w.saves)
	}
	if statusView := poll(req.RequestID); statusView.Phase != "succeeded" || statusView.InstanceID != w.snap.ID {
		t.Fatalf("二次核对预期成功：%+v", statusView)
	}
	rec, err := s.load(ctx, w.snap.ID)
	if err != nil || rec.SteamBranch != "staging" {
		t.Fatalf("首装成功后未落库 steamBranch：%+v err=%v", rec, err)
	}
	if adminView := s.catalogView(rec, true, nil, w.c); adminView.SteamBranch != "staging" {
		t.Fatalf("超级管理视图应返回 steamBranch：%+v", adminView)
	}
	if userView := s.catalogView(rec, false, nil, w.c); userView.SteamBranch != "" {
		t.Fatalf("普通用户视图不得暴露 steamBranch：%+v", userView)
	}

	// 4. 维护省略 branch：实例当前为 staging 时保持下发 game.branch="staging"，动作仍为 update。
	keepReq := SteamRequest{RequestID: operationID(), InstanceID: rec.ID, Action: "update"}
	w.task.TaskID = operationID()
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "branch": "staging", "directoryLayout": steamRootLayout}
	if _, err := s.StartSteam(ctx, a, keepReq); err != nil {
		t.Fatal(err)
	}
	if gotGame["branch"] != "staging" || gotGame["action"] != "update" {
		t.Fatalf("省略分支维护应保持原分支且不误升级动作：%v", gotGame)
	}
	if statusView := poll(keepReq.RequestID); statusView.Phase != "succeeded" {
		t.Fatalf("保持分支维护失败：%+v", statusView)
	}
	if rec, err = s.load(ctx, rec.ID); err != nil || rec.SteamBranch != "staging" {
		t.Fatalf("保持分支维护后 steamBranch 丢失：%+v err=%v", rec, err)
	}

	// 5. 维护显式传 public 且动作是 update：下发 game.branch="public" 且自动升级为 validate，完成后写回 steamBranch="public"。
	switchToPublic := SteamRequest{RequestID: operationID(), InstanceID: rec.ID, Action: "update", Branch: "public"}
	w.task.TaskID = operationID()
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "branch": "public", "directoryLayout": steamRootLayout}
	accepted, err := s.StartSteam(ctx, a, switchToPublic)
	if err != nil {
		t.Fatal(err)
	}
	if gotGame["branch"] != "public" || gotGame["action"] != "validate" || accepted.Action != "validate" {
		t.Fatalf("切回 public 的 update 必须自动升级为 validate 并透传 branch=public：game=%v view=%+v", gotGame, accepted)
	}
	// 同 RequestID 幂等重放仍须命中原操作。
	if replay, err := s.StartSteam(ctx, a, switchToPublic); err != nil || replay != accepted {
		t.Fatalf("自动升级后的操作幂等重放异常：replay=%+v accepted=%+v err=%v", replay, accepted, err)
	}
	if statusView := poll(switchToPublic.RequestID); statusView.Phase != "succeeded" {
		t.Fatalf("切回 public 维护失败：%+v", statusView)
	}
	if rec, err = s.load(ctx, rec.ID); err != nil || rec.SteamBranch != "public" {
		t.Fatalf("FinishSteamGame 未写回切回后的 steamBranch=public：%+v err=%v", rec, err)
	}

	// 6. 当前已是 public，省略 branch 维护时不发 game["branch"]（兼容旧节点），且不清空已有 steamBranch="public"。
	w.c.SteamBranch = false
	legacyKeep := SteamRequest{RequestID: operationID(), InstanceID: rec.ID, Action: "update"}
	w.task.TaskID = operationID()
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	if _, err := s.StartSteam(ctx, a, legacyKeep); err != nil {
		t.Fatalf("public 实例在旧节点省略分支维护应兼容：%v", err)
	}
	if _, hasBranch := gotGame["branch"]; hasBranch || gotGame["action"] != "update" {
		t.Fatalf("public 实例省略分支不应下发 branch：%v", gotGame)
	}
	if statusView := poll(legacyKeep.RequestID); statusView.Phase != "succeeded" {
		t.Fatalf("旧节点维护失败：%+v", statusView)
	}
	if rec, err = s.load(ctx, rec.ID); err != nil || rec.SteamBranch != "public" {
		t.Fatalf("未产生新分支值时不应清空已有 steamBranch：%+v err=%v", rec, err)
	}

	// 7. 同分支显式 public + update 不误升级 validate；切到新分支 experimental + update 自动升级 validate。
	w.c.SteamBranch = true
	samePublic := SteamRequest{RequestID: operationID(), InstanceID: rec.ID, Action: "update", Branch: "public"}
	w.task.TaskID = operationID()
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "branch": "public", "directoryLayout": steamRootLayout}
	if _, err := s.StartSteam(ctx, a, samePublic); err != nil {
		t.Fatal(err)
	}
	if gotGame["branch"] != "public" || gotGame["action"] != "update" {
		t.Fatalf("同分支显式 public 不应升级为 validate：%v", gotGame)
	}
	if statusView := poll(samePublic.RequestID); statusView.Phase != "succeeded" {
		t.Fatal(statusView)
	}

	toExp := SteamRequest{RequestID: operationID(), InstanceID: rec.ID, Action: "update", Branch: "experimental"}
	w.task.TaskID = operationID()
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	if _, err := s.StartSteam(ctx, a, toExp); err != nil {
		t.Fatal(err)
	}
	if gotGame["branch"] != "experimental" || gotGame["action"] != "validate" {
		t.Fatalf("切换到 experimental 应升级为 validate：%v", gotGame)
	}
	if statusView := poll(toExp.RequestID); statusView.Phase != "succeeded" {
		t.Fatal(statusView)
	}
	// 旧回执省略 branch 时也应落库请求的 experimental。
	if rec, err = s.load(ctx, rec.ID); err != nil || rec.SteamBranch != "experimental" {
		t.Fatalf("切到 experimental 后未写回 steamBranch：%+v err=%v", rec, err)
	}
}
