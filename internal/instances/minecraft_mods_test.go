package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/minecraftmarket"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type modTestCaps struct {
	pb.NodeServiceClient
	compat    bool
	minecraft string
	docker    string
	native    string
}

func (c *modTestCaps) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	v := "0.2.0"
	if !c.compat {
		v = "0.1.0"
	}
	if c.minecraft != "" {
		v = c.minecraft
	}
	docker := c.docker
	if docker == "" {
		docker = "0.2.14"
	}
	native := c.native
	if native == "" {
		native = "0.3.9" // 原部署绑定路径的既有最低版本；按预设安装另需 0.3.12。
	}
	return &pb.CapabilityList{Plugins: []*pb.Capability{
		{PluginId: instancewire.Native, PluginVersion: native, Actions: []*pb.Action{{Name: "instance.get"}}},
		{PluginId: instancewire.Docker, PluginVersion: docker, Actions: []*pb.Action{{Name: "instance.get"}}},
		{PluginId: instancewire.Minecraft, PluginVersion: v, Actions: []*pb.Action{
			{Name: instancewire.MinecraftModsList, Asynchronous: true}, {Name: instancewire.MinecraftModsPrepare},
			{Name: instancewire.MinecraftModsInstall, Asynchronous: true}, {Name: instancewire.MinecraftModsReconcile, Asynchronous: true},
		}},
	}}, nil
}

type modTestInventory struct {
	pb.PluginManagementServiceClient
	os      string
	enabled bool
}

func (i *modTestInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{AgentVersion: "0.8.0", NodeTarget: &pb.PluginTarget{Os: i.os, Arch: "x86_64"}, Installed: []*pb.InstalledPlugin{{
		Metadata: &pb.PluginMetadata{PluginId: "network.egress", Version: "0.1.1"}, Enabled: i.enabled, WorkerGeneration: new(uint64(2)),
	}}}, nil
}

type modTestMarket struct {
	*minecraftmarket.Client
	artifact minecraftmarket.Artifact
	err      error
	target   minecraftmarket.Target
}

func (m *modTestMarket) Resolve(_ context.Context, target minecraftmarket.Target, choice minecraftmarket.Selection) (minecraftmarket.Artifact, error) {
	a := m.artifact
	m.target = target
	a.Selection, a.FileID = choice, choice.FileID
	return a, m.err
}

func (m *modTestMarket) Search(_ context.Context, target minecraftmarket.Target, source, _ string) ([]minecraftmarket.Project, error) {
	m.target = target
	return []minecraftmarket.Project{{Source: source, ProjectID: "example"}}, m.err
}

func (m *modTestMarket) Versions(_ context.Context, target minecraftmarket.Target, _, _ string) ([]minecraftmarket.Version, error) {
	m.target = target
	return []minecraftmarket.Version{{VersionID: "v123", Files: []minecraftmarket.File{m.artifact.File}}}, m.err
}

type modTestWire struct {
	t              *testing.T
	state          string
	loseReply      bool
	install        *pb.TaskStatus
	deploy         *pb.TaskStatus
	repair         *pb.TaskStatus
	list           *pb.TaskStatus
	counts         map[string]int
	scope          minecraftModTarget
	target         map[string]any
	config         map[string]any
	selection      minecraftmarket.Selection
	entries        []MinecraftModEntry
	secretAtTicket bool
	onGet          func(*pb.TaskStatus)
	onInvoke       func(string)
}

func modTestOutput(t *testing.T, raw map[string]any) *structpb.Struct {
	t.Helper()
	data, err := structpb.NewStruct(minecraftModMap(raw))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func (w *modTestWire) invoke(ctx context.Context, req *pb.InvokeRequest) (*pb.InvokeReply, error) {
	action := req.GetAction()
	w.counts[action]++
	if w.onInvoke != nil {
		w.onInvoke(action)
	}
	in := req.GetInput().AsMap()
	out := &pb.InvokeReply{RequestId: req.GetRequestId(), Output: &structpb.Struct{}}
	task := func(state pb.TaskState) *pb.TaskStatus {
		return &pb.TaskStatus{PluginId: instancewire.Minecraft, Action: action, RequestId: req.GetRequestId(), TaskId: operationID(), State: state}
	}
	switch action {
	case "instance.get":
		if in["instanceId"] != w.scope.InstanceID || req.GetPluginId() != catalogProvider(w.scope.Mode) {
			w.t.Fatal("实例 GET 串到其他目标", in)
		}
		snap := map[string]any{"instanceId": w.scope.InstanceID, "name": "重名实例", "state": w.state, "revision": 3, "config": w.config}
		if w.state == "running" {
			snap["run"] = map[string]any{"runId": operationID(), "mode": w.scope.Mode, "state": "running"}
		}
		out.Output = modTestOutput(w.t, snap)
	case instancewire.MinecraftModsList:
		var got minecraftModTarget
		w.target, _ = in["target"].(map[string]any)
		if len(in) != 1 || !minecraftModDecode(in["target"], &got) || got != w.scope {
			w.t.Fatal("清单未绑定原部署回执和当前修订", in)
		}
		w.list = task(pb.TaskState_TASK_STATE_SUCCEEDED)
		w.list.Output = modTestOutput(w.t, map[string]any{"target": w.scope, "folder": w.scope.folder(), "snapshot": strings.Repeat("a", 64), "entries": w.entries})
		out.Task = w.list
	case instancewire.MinecraftModsPrepare:
		w.secretAtTicket = strings.Contains(catalogString(in, "url"), "ephemeral-fixture")
		file, _ := in["file"].(map[string]any)
		var got minecraftModTarget
		if !catalogRemoteID(catalogString(in, "requestId")) || !minecraftModDecode(in["target"], &got) || got != w.scope ||
			in["snapshot"] != strings.Repeat("a", 64) || file["serverSide"] != true || file["required"] == nil || file["conflicts"] == nil ||
			file["fileId"] != w.selection.FileID || file["loader"] != w.scope.Core || file["minecraftVersion"] != w.scope.MinecraftVersion || file["url"] != nil {
			w.t.Fatal("准备票据参数不符合交接", in)
		}
		out.Output = modTestOutput(w.t, map[string]any{"ticketId": operationID(), "expiresInSeconds": 120})
	case instancewire.MinecraftModsInstall:
		if len(in) != 1 || !catalogRemoteID(catalogString(in, "ticketId")) {
			w.t.Fatal("任务持久参数只能有短期票据编号", in)
		}
		w.install = task(pb.TaskState_TASK_STATE_RUNNING)
		if w.loseReply {
			return nil, status.Error(codes.Unavailable, "连接中断")
		}
		out.Task = w.install
	case instancewire.MinecraftModsReconcile:
		if in["taskId"] != w.install.TaskId || in["requestId"] != w.install.RequestId || req.GetRequestId() == w.install.RequestId {
			w.t.Fatal("查证未绑定原安装或误用了原写入键", in)
		}
		w.repair = task(pb.TaskState_TASK_STATE_SUCCEEDED)
		w.repair.Output = modTestOutput(w.t, w.receipt("installed"))
		out.Task = w.repair
	default:
		w.t.Fatal("不应发额外节点动作", action)
	}
	return out, nil
}

func (w *modTestWire) receipt(state string) map[string]any {
	return map[string]any{"taskId": w.install.TaskId, "requestId": w.install.RequestId, "status": state,
		"target": w.scope, "folder": w.scope.folder(), "alreadyInstalled": false, "restartRequired": true,
		"installed": struct {
			MinecraftModInstalled
			Identity string `json:"identity"`
		}{MinecraftModInstalled{Selection: w.selection, TaskID: w.install.TaskId, Name: "Example.jar", SHA256: strings.Repeat("b", 64)}, "fixture-file-identity"}}
}

func (w *modTestWire) get(_ context.Context, q *pb.GetTaskRequest) (*pb.TaskStatus, error) {
	for _, tr := range []*pb.TaskStatus{w.install, w.list, w.repair, w.deploy} {
		if tr == nil {
			continue
		}
		k := q.GetSubmissionKey()
		if q.GetTaskId() == tr.TaskId || k.GetRequestId() == tr.RequestId && k.GetAction() == tr.Action && k.GetPluginId() == tr.PluginId {
			if w.onGet != nil {
				w.onGet(tr)
			}
			return tr, nil
		}
	}
	return nil, status.Error(codes.NotFound, "原任务不存在")
}

func (w *modTestWire) cancel(_ context.Context, q *pb.CancelTaskRequest) (*pb.TaskStatus, error) {
	w.counts["cancel"]++
	if q.GetTaskId() != w.install.GetTaskId() {
		w.t.Fatal("取消串到另一任务")
	}
	return w.install, nil
}

func modTestFixture(t *testing.T, os, mode, core string) (*Service, Actor, Record, MinecraftModRequest, *modTestWire, *modTestCaps, *modTestInventory, *modTestMarket) {
	t.Helper()
	return modTestScopeFixture(t, os, mode, core, true)
}

// modTestScopeFixture 建立绑定了对应内置预设的实例；deployed 为 false 时不留原部署记录，按纯预设安装。
func modTestScopeFixture(t *testing.T, os, mode, core string, deployed bool) (*Service, Actor, Record, MinecraftModRequest, *modTestWire, *modTestCaps, *modTestInventory, *modTestMarket) {
	t.Helper()
	ctx := t.Context()
	s, _, a, old := steamFixture(t)
	node, err := s.db.Node(ctx, old.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	node.Endpoint = "https://fixture.example:443"
	if err := s.db.UpdateNode(ctx, node); err != nil {
		t.Fatal(err)
	}
	dir := "/srv/game"
	if os == "windows" {
		dir = `D:\Game Servers\Minecraft`
	}
	r := Record{ID: operationID(), NodeID: node.ID, RemoteID: operationID(), Name: "重名实例", Mode: mode,
		Provider: catalogProvider(mode), Version: 1, Revision: 2, WorkDir: dir, GamePresetID: "builtin:" + core}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	op := steamOperation{SteamView: SteamView{OperationID: operationID(), NodeID: node.ID, Phase: "succeeded", TaskID: operationID(), InstanceID: r.ID, Action: minecraftInstall},
		RemoteID: r.RemoteID, Provider: r.Provider, Directory: dir, Config: map[string]any{"mode": mode},
		Minecraft: &minecraftOperation{Registration: node.Registration, Core: core, Version: "1.21.4", Build: "123"}}
	if deployed {
		b, err := json.Marshal(op)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.db.InsertSteamOperation(ctx, store.SteamRow{ID: op.OperationID, NodeID: node.ID, InstanceID: r.ID, OwnerID: a.User.ID, Status: "succeeded", Data: b}, nil, ""); err != nil {
			t.Fatal(err)
		}
	}
	in := MinecraftModRequest{RequestID: operationID(), Selection: minecraftmarket.Selection{Source: "modrinth", ProjectID: "example", VersionID: "v123", FileID: strings.Repeat("f", 128)}}
	file := minecraftmarket.Artifact{File: minecraftmarket.File{Name: "Example.jar", Size: 100}, ServerSide: true,
		Algorithm: "sha256", Digest: strings.Repeat("b", 64), URL: "https://cdn.modrinth.com/data/example/versions/v123/Example.jar?ephemeral-fixture"}
	market := &modTestMarket{Client: minecraftmarket.New(""), artifact: file}
	w := &modTestWire{t: t, state: "stopped", counts: map[string]int{}, selection: in.Selection, entries: []MinecraftModEntry{},
		scope:  minecraftModTarget{InstanceID: r.RemoteID, Revision: "3", Mode: mode, Directory: dir, Core: core, MinecraftVersion: "1.21.4"},
		config: map[string]any{"mode": mode, "cwd": dir}}
	if deployed {
		w.scope.DeploymentTaskID, w.scope.Build = op.TaskID, "123"
	}
	w.deploy = &pb.TaskStatus{PluginId: instancewire.Minecraft, Action: instancewire.MinecraftDeploy, TaskId: op.TaskID,
		RequestId: op.OperationID, State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: modTestOutput(t, map[string]any{
			"status": "deployed", "directory": dir, "core": core, "minecraftVersion": "1.21.4", "build": "123",
			"artifact": map[string]any{"file": "server.jar", "sha256": strings.Repeat("e", 64)},
		})}
	if mode == "docker" {
		w.config = map[string]any{"mode": mode, "workingDir": "/data", "mounts": []any{map[string]any{"source": dir, "target": "/data"}}}
	}
	caps, inventory := &modTestCaps{compat: true}, &modTestInventory{os: os, enabled: true}
	s.minecraftMarket = market
	s.wire = instancewire.New(func(ctx context.Context, id string, f func(store.Node, *agentclient.Client) error) error {
		if id != node.ID {
			t.Fatal("节点调用串到其他同名实例", id)
		}
		current, err := s.db.Node(ctx, id)
		if err != nil {
			return err
		}
		return f(current, &agentclient.Client{Node: caps, Plugins: inventory, Invoke: steamBranchWireInvokeStub(w.invoke), Tasks: steamBranchWireTasksStub{get: w.get, cancel: w.cancel}})
	})
	return s, a, r, in, w, caps, inventory, market
}

func modTestMember(t *testing.T, s *Service, name string) Actor {
	t.Helper()
	u, err := s.db.CreateUser(name, "test-mc-assigned-123456", "user")
	if err != nil {
		t.Fatal(err)
	}
	return Actor{User: store.User{ID: u.ID, Username: u.Username, Role: u.Role}, Recheck: func() error { return nil }}
}

func TestMinecraftModsAssignedUsersAndOwnCancellation(t *testing.T) {
	for _, mode := range []string{"native", "docker"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			s, admin, r, in, w, _, _, _ := modTestFixture(t, "linux", mode, "fabric")
			if mode == "docker" {
				if err := s.db.AddNode(ctx, store.Node{ID: operationID(), Name: "另一同名目标所在节点"}, s.now()); err != nil {
					t.Fatal(err)
				}
			}
			owner := modTestMember(t, s, "mod-owner")
			peer := modTestMember(t, s, "mod-peer")
			outsider := modTestMember(t, s, "mod-outsider")
			if _, err := s.MinecraftMaintenance(ctx, owner, r.ID); !errors.Is(err, ErrNotFound) || len(w.counts) != 0 {
				t.Fatal("未分配用户不应访问节点", w.counts, err)
			}
			if _, err := s.Assign(ctx, admin, r.ID, AssignmentInput{Version: r.Version, MemberIDs: []int64{owner.User.ID, peer.User.ID}}); err != nil {
				t.Fatal(err)
			}
			if v, err := s.Detail(ctx, owner, r.ID); err != nil || v.MinecraftCore != "fabric" {
				t.Fatal("受配用户详情须取得模组入口所需的核心", v, err)
			}
			if v, err := s.MinecraftMaintenance(ctx, owner, r.ID); err != nil || !v.CanInstall || v.NodeID != r.NodeID {
				t.Fatal("受配用户可预检原节点", v, err)
			}
			if v, err := s.SearchMinecraftMods(ctx, owner, r.ID, "modrinth", "Example", ""); err != nil || len(v) != 1 {
				t.Fatal("受配用户可搜索", v, err)
			}
			if v, err := s.MinecraftModVersions(ctx, owner, r.ID, "modrinth", "example", ""); err != nil || len(v) != 1 {
				t.Fatal("受配用户可查版本", v, err)
			}
			if v, err := s.InstallMinecraftMod(ctx, owner, r.ID, in); err != nil || v.Status != "queued" || !v.CanCancel {
				t.Fatal("受配用户可安装、可取消本人任务", v, err)
			}
			if v, err := s.InstallMinecraftMod(ctx, owner, r.ID, in); err != nil || v.TaskID != w.install.TaskId || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("原号幂等", v, w.counts, err)
			}
			if v, err := s.MinecraftMaintenance(ctx, peer, r.ID); err != nil || len(v.Operations) != 1 || v.Operations[0].CanCancel || v.CanInstall {
				t.Fatal("共同受配用户可核对未结任务，但不能取消或绕过占用", v, err)
			}
			if v, err := s.GetMinecraftModOperation(ctx, peer, r.ID, in.RequestID); err != nil || v.CanCancel || v.TaskID != w.install.TaskId {
				t.Fatal("同实例回执应可读，取消权仍归发起人", v, err)
			}
			if _, err := s.CancelMinecraftMod(ctx, peer, r.ID, in.RequestID); !errors.Is(err, ErrForbidden) || w.counts["cancel"] != 0 {
				t.Fatal("共同受配用户不能取消他人安装", w.counts, err)
			}
			if _, err := s.GetMinecraftModOperation(ctx, outsider, r.ID, in.RequestID); !errors.Is(err, ErrNotFound) {
				t.Fatal("猜到编号也不能查看未分配实例回执", err)
			}
			if v, err := s.GetMinecraftModOperation(ctx, admin, r.ID, in.RequestID); err != nil || !v.CanCancel {
				t.Fatal("超级管理仍可取消", v, err)
			}
			if v, err := s.CancelMinecraftMod(ctx, owner, r.ID, in.RequestID); err != nil || !v.CancelRequested || v.CanCancel || w.counts["cancel"] != 1 {
				t.Fatal("仅发起者的取消写入节点一次", v, w.counts, err)
			}
			entries, err := s.history.List(ctx, owner.User.ID, 0, 10)
			if err != nil || len(entries) != 1 || entries[0].Operation != "cancelMinecraftMaintenanceOperation" || entries[0].UserID != owner.User.ID {
				t.Fatal("只记录真实取消及其普通用户身份", entries, err)
			}
		})
	}
}

func TestMinecraftModsAssignmentChangesDuringInstall(t *testing.T) {
	for _, stage := range []string{instancewire.MinecraftModsPrepare, instancewire.MinecraftModsInstall} {
		t.Run(stage, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			s, admin, r, in, w, _, _, _ := modTestFixture(t, "linux", "native", "fabric")
			owner := modTestMember(t, s, "mod-owner")
			assigned, err := s.Assign(ctx, admin, r.ID, AssignmentInput{Version: r.Version, MemberIDs: []int64{owner.User.ID}})
			if err != nil {
				t.Fatal(err)
			}
			arrived, release := make(chan struct{}), make(chan struct{})
			w.onInvoke = func(action string) {
				if action == stage {
					close(arrived)
					select {
					case <-release:
					case <-ctx.Done():
					}
				}
			}
			result := make(chan error, 1)
			go func() {
				_, err := s.InstallMinecraftMod(ctx, owner, r.ID, in)
				result <- err
			}()
			select {
			case <-arrived:
			case err := <-result:
				t.Fatal("尚未到节点阶段", err)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			_, revokeErr := s.Assign(ctx, admin, r.ID, AssignmentInput{Version: assigned.Version})
			close(release)
			if err := <-result; revokeErr != nil || !errors.Is(err, ErrNotFound) {
				t.Fatal("撤权后不向原用户展示回执", revokeErr, err)
			}
			if _, err := s.InstallMinecraftMod(ctx, owner, r.ID, in); !errors.Is(err, ErrNotFound) {
				t.Fatal("不能通过原号重入绕过撤权", err)
			}
			if _, err := s.CancelMinecraftMod(ctx, owner, r.ID, in.RequestID); !errors.Is(err, ErrNotFound) || w.counts["cancel"] != 0 {
				t.Fatal("不能通过旧编号取消", w.counts, err)
			}
			v, err := s.GetMinecraftModOperation(ctx, admin, r.ID, in.RequestID)
			if err != nil {
				t.Fatal(err)
			}
			if stage == instancewire.MinecraftModsPrepare {
				if v.Status != "notPublished" || w.counts[instancewire.MinecraftModsInstall] != 0 {
					t.Fatal("票据准备期间撤权，必须在派发前终结", v, w.counts)
				}
			} else if v.Status != "queued" || v.TaskID != w.install.TaskId || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("已下发的原回执必须保存，不可取消或重发", v, w.counts)
			}
		})
	}
}

func TestMinecraftModsNativeAndPTYChangeRetainsOriginalDirectory(t *testing.T) {
	for _, mode := range []struct{ original, current string }{{"native", "pty"}, {"pty", "native"}} {
		t.Run(mode.original, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, _, _, _ := modTestFixture(t, "linux", mode.original, "fabric")
			w.scope.Mode, w.config["mode"] = mode.current, mode.current
			w.config["cwd"] = "/srv/wrong"
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || v.CanInstall ||
				!strings.Contains(v.Reason, "工作目录") || w.counts[instancewire.MinecraftModsList] != 0 {
				t.Fatal("即使同属原生提供方，目录变化仍须拒绝", v, w.counts, err)
			}
			w.config["cwd"] = r.WorkDir
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.CanInstall || !v.Eligible {
				t.Fatal("原目录不变时可在原生与 PTY 间切换", v, err)
			}
			if v, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || v.Status != "queued" || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("提交须绑定当前运行方式和原部署", v, w.counts, err)
			}
		})
	}
}

func TestMinecraftModsRecoverOriginalWithoutResubmission(t *testing.T) {
	for _, tc := range []struct{ os, mode, core string }{{"windows", "pty", "paper"}, {"linux", "native", "fabric"}, {"linux", "docker", "forge"}} {
		t.Run(tc.core, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, _, _, _ := modTestFixture(t, tc.os, tc.mode, tc.core)
			if tc.mode == "docker" {
				other := r
				other.NodeID, other.ID = operationID(), operationID()
				if err := s.db.AddNode(ctx, store.Node{ID: other.NodeID, Name: "重名节点"}, s.now()); err != nil {
					t.Fatal(err)
				}
				if err := s.put(ctx, other); err != nil {
					t.Fatal(err)
				}
			}
			pre, err := s.MinecraftMaintenance(ctx, a, r.ID)
			if err != nil || !pre.CanInstall || !pre.Eligible || pre.Entries == nil || pre.NodeID != r.NodeID || pre.Folder != w.scope.folder() {
				t.Fatal(pre, err)
			}
			w.loseReply = true
			a.ViaMCP = true
			view, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
			if err != nil || view.Status != "needsReview" || view.TaskID != "" || view.OperationID != in.RequestID || !w.secretAtTicket {
				t.Fatal(view, err)
			}
			row, err := s.db.MinecraftModOperation(ctx, in.RequestID)
			if err != nil || strings.Contains(string(row.Data), "ephemeral-fixture") {
				t.Fatal("原始秘密下载地址不应持久化", err)
			}
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("同输入应返回原操作", err, w.counts)
			}
			other := in
			other.VersionID = "different"
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, other); !errors.Is(err, ErrConflict) {
				t.Fatal("不同输入不得复用原号", err)
			}
			w.install.State = pb.TaskState_TASK_STATE_SUCCEEDED
			w.install.Output = modTestOutput(t, map[string]any{"status": "installed", "taskId": w.install.TaskId})
			// 模拟面板重启，以新服务读取原 SQLite，不复用进程锁或任意提交态。
			fresh := New(s.db, s.wire, s.history, nil)
			if err := fresh.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
				t.Fatal(err)
			}
			if got, err := fresh.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || got.Status != "needsReview" || got.TaskID != w.install.TaskId {
				t.Fatal("残缺回执不得视作安装", got, err)
			}
			for range 2 {
				if err := fresh.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := fresh.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID)
			if err != nil || got.Status != "installed" || got.Installed == nil || got.Installed.SHA256 != strings.Repeat("b", 64) ||
				w.counts[instancewire.MinecraftModsInstall] != 1 || w.counts[instancewire.MinecraftModsReconcile] != 1 {
				t.Fatal(got, err, w.counts)
			}
			cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
			if err != nil || len(cards) != 1 || cards[0].Status != "succeeded" || !strings.Contains(cards[0].Message, in.RequestID) {
				t.Fatal(cards, err)
			}
			logs, err := s.history.List(ctx, a.User.ID, 0, 10)
			if err != nil || len(logs) != 1 || logs[0].Operation != "installMinecraftMod" || logs[0].Transport != "mcp" || logs[0].Outcome != "success" || strings.Contains(logs[0].TargetID, "ephemeral-fixture") {
				t.Fatal(logs, err)
			}
		})
	}
}

func TestMinecraftModsRejectUnsupportedOrUntrustedAndCancelOriginal(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, caps, inventory, market := modTestFixture(t, "linux", "native", "fabric")
	ordinary := a
	ordinary.User.Role = "user"
	if _, err := s.MinecraftMaintenance(ctx, ordinary, r.ID); !errors.Is(err, ErrNotFound) || len(w.counts) != 0 {
		t.Fatal("未分配的普通用户不应提交或读取节点数据", err)
	}
	caps.compat = false
	if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.CanInstall || !strings.Contains(v.Reason, "版本不兼容") || v.Entries != nil {
		t.Fatal(v, err)
	}
	caps.compat, inventory.enabled = true, false
	if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || !strings.Contains(v.Reason, "未启用") {
		t.Fatal(v, err)
	}
	inventory.enabled, w.state = true, "running"
	if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.Eligible || v.CanInstall || v.RunningState != "running" {
		t.Fatal(v, err)
	}
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || w.counts[instancewire.MinecraftModsPrepare] != 0 {
		t.Fatal("运行中的实例不能领取写票据", err)
	}
	w.state = "stopped"
	market.artifact.Required = []minecraftmarket.Dependency{{ProjectID: "distinct-required-dependency"}}
	w.entries = []MinecraftModEntry{{Name: "dependency.jar"}}
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "distinct-required-dependency") {
		t.Fatal("未知 JAR 不能满足依赖", err)
	}
	market.artifact.Required = nil
	w.entries = []MinecraftModEntry{{Name: "Example.jar", SHA256: strings.Repeat("c", 64)}}
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "同名") {
		t.Fatal("同名来源不明 JAR 不允许覆盖", err)
	}
	w.entries = []MinecraftModEntry{}
	node, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	node.Endpoint = "http://fixture.example:80"
	if err := s.db.UpdateNode(ctx, node); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || w.counts[instancewire.MinecraftModsPrepare] != 0 {
		t.Fatal("明文节点不得收到含临时凭据的地址", err)
	}
	market.artifact.URL = "https://cdn.modrinth.com/data/example/versions/v123/Example.jar"
	if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" || got.TaskID == "" {
		t.Fatal("公开发行可用于显式明文节点", got, err)
	}
	if v, err := s.CancelMinecraftMod(ctx, a, r.ID, in.RequestID); err != nil || v.Status != "running" || !v.CancelRequested {
		t.Fatal("取消请求不应提前报告完成", v, err)
	}
	if _, err := s.CancelMinecraftMod(ctx, a, r.ID, in.RequestID); err != nil || w.counts["cancel"] != 1 {
		t.Fatal(w.counts, err)
	}
	w.install.State = pb.TaskState_TASK_STATE_CANCELLED
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	if v, err := s.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || v.Status != "canceled" {
		t.Fatal(v, err)
	}
	logs, err := s.history.List(ctx, a.User.ID, 0, 10)
	if err != nil || len(logs) != 2 || logs[0].Operation != "installMinecraftMod" || logs[0].Outcome != "cancelled" || logs[1].Operation != "cancelMinecraftMaintenanceOperation" {
		t.Fatal(logs, err)
	}
}

func TestMinecraftModRegistrationCannotTransferOriginalTask(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, _, _, _ := modTestFixture(t, "windows", "native", "paper")
	if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" {
		t.Fatal(got, err)
	}
	node, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.RemoveNode(ctx, node.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.db.AddNode(ctx, node, s.now()); err != nil {
		t.Fatal(err)
	}
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || got.Status != "needsReview" || !strings.Contains(got.Message, "重新登记") {
		t.Fatal(got, err)
	}
	if _, err := s.CancelMinecraftMod(ctx, a, r.ID, in.RequestID); !errors.Is(err, ErrConflict) {
		t.Fatal("新登记不能取消原任务", err)
	}
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || w.counts[instancewire.MinecraftModsInstall] != 1 || w.counts["cancel"] != 0 || w.counts[instancewire.MinecraftModsReconcile] != 0 {
		t.Fatal("原号仍可查，不迁移、不重发", w.counts, err)
	}
}

func TestMinecraftModFailureDoesNotExposeDetailsOrRedispatch(t *testing.T) {
	for _, tc := range []struct{ name, detail, want string }{
		{"原目录权限失败", "[MC_MOD_CHECK] 创建同目录暂存文件失败: Permission denied (os error 13)", "没有权限写入实例"},
		{"目录权限仍不足", "[MC_MOD_DIR_DENIED]", "没有权限写入实例"},
		{"Docker 写入能力不可用", "[MC_MOD_DOCKER_WRITER_UNAVAILABLE]", "无法使用兼容的 Docker 模组写入能力"},
		{"Fabric 客户端专用或缺少标识", "[MC_MOD_CHECK] Fabric 模组仅客户端可用或缺少标识；请核对后重试", "仅限客户端，或缺少模组 ID"},
		{"原镜像缺失", "[MC_IMAGE_UNAVAILABLE] 下载失败", "核对原容器及其镜像"},
		{"包装的原镜像缺失", "[MC_MOD_CHECK] [MC_IMAGE_UNAVAILABLE] 下载超时", "核对原容器及其镜像"},
		{"普通下载失败不误判", "[MC_MOD_CHECK] 下载超时", "节点下载或核验超时或失败"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, _, _, _ := modTestFixture(t, "linux", "docker", "fabric")
			if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" {
				t.Fatal(got, err)
			}
			const raw = "https://example.invalid/private-host-path?token=fixture"
			w.install.State, w.install.Error = pb.TaskState_TASK_STATE_FAILED, new(tc.detail+" "+raw)
			if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
				t.Fatal(err)
			}
			got, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
			if err != nil || got.Status != "failed" || got.TaskID != w.install.TaskId ||
				!strings.Contains(got.Message, tc.want) || strings.Contains(got.Message, "fixture") ||
				w.counts[instancewire.MinecraftModsInstall] != 1 || w.counts[instancewire.MinecraftModsReconcile] != 0 {
				t.Fatal(got, w.counts, err)
			}
		})
	}
}

func TestMinecraftModLegacyWriterRecoveryClaimsOnceAfterBothPluginsUpdate(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, caps, _, _ := modTestFixture(t, "linux", "docker", "fabric")
	if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" {
		t.Fatal(got, err)
	}
	const uncleared = "[MC_MOD_REVIEW] 原容器尚未确认清理，保留目录占用；请按原任务号查证，不要重发"
	w.install.State, w.install.Error = pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, new(uncleared)
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	oldKey := w.repair.RequestId
	w.repair.State, w.repair.Error = pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, new(uncleared)
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	rows, err := s.db.MinecraftModLegacyReviews(ctx)
	if err != nil || len(rows) != 1 || rows[0].ID != in.RequestID {
		t.Fatal(rows, err)
	}
	caps.minecraft, caps.docker = "0.2.2", "0.2.15"
	if err := s.recoverLegacyMinecraftWriter(ctx, in.RequestID); err != nil || w.counts[instancewire.MinecraftModsReconcile] != 1 {
		t.Fatal("未成对升级时不得派发", err, w.counts)
	}
	caps.docker = "0.2.16"
	arrived, proceed := make(chan struct{}, 2), make(chan struct{})
	w.onGet = func(task *pb.TaskStatus) {
		if task.RequestId == oldKey {
			arrived <- struct{}{}
			<-proceed
		}
	}
	second := New(s.db, s.wire, s.history, nil)
	var calls sync.WaitGroup
	results := make(chan error, 2)
	for _, service := range []*Service{s, second} {
		calls.Go(func() { results <- service.recoverLegacyMinecraftWriter(ctx, in.RequestID) })
	}
	for range 2 {
		select {
		case <-arrived:
		case early := <-results:
			close(proceed)
			calls.Wait()
			t.Fatal("原回执需要真实交错", early)
		}
	}
	close(proceed)
	calls.Wait()
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	w.onGet = nil
	if w.counts[instancewire.MinecraftModsReconcile] != 2 || w.repair.RequestId == oldKey || w.counts[instancewire.MinecraftModsInstall] != 1 {
		t.Fatal("两次查证仍只派发过一次安装", w.counts, w.repair.RequestId)
	}
	w.repair.Output = modTestOutput(t, map[string]any{"taskId": w.install.TaskId, "requestId": in.RequestID,
		"target": w.scope, "folder": w.scope.folder(), "status": "notPublished"})
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || got.Status != "notPublished" || got.TaskID != w.install.TaskId {
		t.Fatal(got, err)
	}
	if err := second.recoverLegacyMinecraftWriter(ctx, in.RequestID); err != nil || w.counts[instancewire.MinecraftModsReconcile] != 2 {
		t.Fatal("同一恢复完成后不重复查证", err, w.counts)
	}
}

func TestMinecraftModLegacyWriterRecoveryDoesNotReopenOtherUnknownResults(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, caps, _, _ := modTestFixture(t, "linux", "docker", "fabric")
	caps.minecraft, caps.docker = "0.2.2", "0.2.16"
	if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil {
		t.Fatal(err)
	}
	w.install.State, w.install.Error = pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, new("[MC_MOD_REVIEW] 成品身份不明")
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	w.repair.State, w.repair.Error = pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, new("[MC_MOD_REVIEW] 原容器尚未确认清理，保留目录占用")
	if err := s.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	if err := s.recoverLegacyMinecraftWriter(ctx, in.RequestID); err != nil || w.counts[instancewire.MinecraftModsReconcile] != 1 {
		t.Fatal("其他封存原因不能借旧故障派发查证", err, w.counts)
	}
	rows, err := s.db.MinecraftModLegacyReviews(ctx)
	if err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	if got, err := s.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || got.Status != "needsReview" {
		t.Fatal(got, err)
	}
}

// modTestPresetPlugins 把节点插件升到按预设安装所需的最低配套版本。
func modTestPresetPlugins(caps *modTestCaps, mode string) {
	caps.minecraft = "0.2.3"
	if mode == "docker" {
		caps.docker = "0.2.19"
	} else {
		caps.native = "0.3.12"
	}
}

func TestMinecraftModsMatchInstancePresetWithoutDeployment(t *testing.T) {
	for _, tc := range []struct{ os, mode, core, folder string }{
		{"linux", "native", "paper", "plugins"}, {"windows", "pty", "purpur", "plugins"}, {"linux", "native", "spigot", "plugins"},
		{"linux", "pty", "leaves", "plugins"}, {"windows", "native", "pufferfish", "plugins"}, {"linux", "native", "folia", "plugins"},
		{"windows", "native", "bukkit", "plugins"}, {"linux", "docker", "neoforge", "mods"}, {"windows", "pty", "fabric", "mods"},
	} {
		t.Run(tc.core+"/"+tc.mode, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, caps, _, market := modTestScopeFixture(t, tc.os, tc.mode, tc.core, false)
			modTestPresetPlugins(caps, tc.mode)
			w.scope.MinecraftVersion = ""
			if v, err := s.Detail(ctx, a, r.ID); err != nil || v.MinecraftCore != tc.core {
				t.Fatal("详情须按实例预设给出加载器", v.MinecraftCore, err)
			}
			before, err := s.load(ctx, r.ID)
			if err != nil || before.MinecraftModVersion != "" {
				t.Fatal("手工实例起初没有记住版本", before.MinecraftModVersion, err)
			}
			pre, err := s.MinecraftMaintenance(ctx, a, r.ID)
			if err != nil || !pre.Eligible || !pre.CanInstall || pre.Core != tc.core || pre.Folder != tc.folder || pre.MinecraftVersion != "" || pre.Build != "" ||
				pre.Entries == nil || w.counts[instancewire.MinecraftModsList] != 1 {
				t.Fatal("没有原部署记录也应按预设核实并列出目录", pre, err)
			}
			if _, ok := w.target["minecraftVersion"]; ok {
				t.Fatal("无版本清单请求必须省略 minecraftVersion", w.target)
			}
			if _, ok := w.target["deploymentTaskId"]; ok {
				t.Fatal("按预设安装不应向节点声明原部署任务", w.target)
			}
			if _, ok := w.target["build"]; ok {
				t.Fatal("没有原部署时不向节点声明构建", w.target)
			}
			for name, call := range map[string]func() error{
				"search":   func() error { _, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", ""); return err },
				"versions": func() error { _, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", ""); return err },
				"install":  func() error { _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); return err },
			} {
				if err := call(); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "目标 Minecraft 版本") {
					t.Fatalf("%s 没有目标版本时须提示先选版本：%v", name, err)
				}
			}
			if w.counts[instancewire.MinecraftModsPrepare] != 0 {
				t.Fatal("没有目标版本不得领取写票据", w.counts)
			}
			if _, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", "1.21 1/x"); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "格式无效") {
				t.Fatal("显式版本格式无效须拒绝", err)
			}
			const version = "1.21.1"
			w.scope.MinecraftVersion = version
			if v, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", version); err != nil || len(v) != 1 ||
				market.target != (minecraftmarket.Target{Core: tc.core, MinecraftVersion: version}) {
				t.Fatal("搜索须使用显式版本和预设核心", v, market.target, err)
			}
			if v, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", version); err != nil || len(v) != 1 ||
				market.target != (minecraftmarket.Target{Core: tc.core, MinecraftVersion: version}) {
				t.Fatal("版本查询须使用显式版本和预设核心", v, market.target, err)
			}
			in.MinecraftVersion = version
			got, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
			if err != nil || got.Status != "queued" || got.MinecraftVersion != version || got.TaskID != w.install.TaskId ||
				market.target != (minecraftmarket.Target{Core: tc.core, MinecraftVersion: version}) || !w.secretAtTicket {
				t.Fatal("按预设安装须带目标版本派发到原节点", got, market.target, err)
			}
			saved, err := s.load(ctx, r.ID)
			if err != nil || saved.MinecraftModVersion != version || saved.Version != before.Version || saved.GamePresetID != "builtin:"+tc.core {
				t.Fatal("安装所选版本须记入实例且不改变策略版本", saved.MinecraftModVersion, saved.Version, err)
			}
			row, err := s.db.MinecraftModOperation(ctx, in.RequestID)
			if err != nil || strings.Contains(string(row.Data), `"deploymentTaskId"`) || strings.Contains(string(row.Data), `"build"`) ||
				strings.Contains(string(row.Data), "ephemeral-fixture") {
				t.Fatal("原操作不应持久化空的部署绑定或下载地址", err)
			}
			op, err := decodeMinecraftMod(row)
			if err != nil || op.Target != w.scope || op.MinecraftVersion != version {
				t.Fatal("原操作须保存按预设解析出的目标", op.Target, err)
			}
			if pre, err = s.MinecraftMaintenance(ctx, a, r.ID); err != nil || pre.MinecraftVersion != version || pre.Build != "" || pre.Core != tc.core ||
				len(pre.Operations) != 1 || pre.Operations[0].MinecraftVersion != version {
				t.Fatal("再次预检须默认带回已记住的版本", pre.MinecraftVersion, err)
			}
			if v, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || v.TaskID != w.install.TaskId || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("同输入重入须返回原操作", v, err)
			}
		})
	}
}

func TestMinecraftModsPresetModeRequiresNewerNodePlugins(t *testing.T) {
	for _, mode := range []string{"native", "pty", "docker"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, caps, _, _ := modTestScopeFixture(t, "linux", mode, "purpur", false)
			w.scope.MinecraftVersion = ""
			in.MinecraftVersion = "1.21.1"
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || v.Core != "purpur" || !strings.Contains(v.Reason, "0.2.3") ||
				w.counts[instancewire.MinecraftModsList] != 0 {
				t.Fatal("0.2.0 节点须提示升级 minecraft.deployment", v, err)
			}
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "0.2.3") {
				t.Fatal("旧节点不能按预设安装", err)
			}
			caps.minecraft = "0.2.3"
			plugin, old, current := "process.docker 0.2.19", "", ""
			if mode == "docker" {
				old, current = "0.2.14", "0.2.19"
			} else {
				// 原生与 PTY 依赖 process.native 处理仅运行方式的维护检查。
				plugin, old, current = "process.native 0.3.12", "0.3.11", "0.3.12"
				caps.native = old
			}
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || !strings.Contains(v.Reason, plugin) ||
				w.counts[instancewire.MinecraftModsList] != 0 {
				t.Fatalf("%s 实例在 %s 上须提示升级 %s：%+v", mode, old, plugin, v)
			}
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), plugin) ||
				w.counts[instancewire.MinecraftModsPrepare] != 0 {
				t.Fatal("配套插件未达标时不能按预设安装", err)
			}
			if mode == "docker" {
				caps.docker = current
			} else {
				caps.native = current
			}
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.CanInstall || v.Build != "" || v.MinecraftVersion != "" {
				t.Fatal("配套插件满足后可按预设安装", v, err)
			}
			w.scope.MinecraftVersion = "1.21.1"
			if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" || got.MinecraftVersion != "1.21.1" {
				t.Fatal(got, err)
			}
		})
	}
}

func TestMinecraftModsRejectUnsupportedInstancePreset(t *testing.T) {
	for _, preset := range []string{"", "builtin:minecraft-java", "builtin:sponge", "builtin:mohist", "builtin:bungeecord", "builtin:velocity",
		"builtin:geyser", "builtin:mcdr", "builtin:minecraft-bedrock", "builtin:bds", "builtin:terraria", "builtin:hytale", "local:paper", "builtin:unknown"} {
		t.Run(preset, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, _, _, _ := modTestScopeFixture(t, "linux", "native", "paper", false)
			r.GamePresetID = preset
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			if v, err := s.Detail(ctx, a, r.ID); err != nil || v.MinecraftCore != "" || v.GamePresetID != preset {
				t.Fatal("不匹配的预设不显示模组入口核心", v.MinecraftCore, err)
			}
			v, err := s.MinecraftMaintenance(ctx, a, r.ID)
			if err != nil || v.Eligible || v.CanInstall || v.Core != "" || v.Folder != "" || !strings.Contains(v.Reason, "预设") ||
				w.counts[instancewire.MinecraftModsList] != 0 {
				t.Fatal("不匹配的预设须说明先绑定预设且不查询目录", v, err)
			}
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "预设") ||
				w.counts[instancewire.MinecraftModsPrepare] != 0 {
				t.Fatal("不匹配的预设不能安装", err)
			}
			if _, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", "1.21.1"); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "预设") {
				t.Fatal("不匹配的预设不能搜索", err)
			}
			if _, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", "1.21.1"); !errors.Is(err, ErrInvalid) {
				t.Fatal("不匹配的预设不能查询版本", err)
			}
			if w.counts[instancewire.MinecraftModsList]+w.counts[instancewire.MinecraftModsPrepare] != 0 {
				t.Fatal("不匹配的预设不应访问节点", w.counts)
			}
		})
	}
}

func TestMinecraftModsDeploymentRecordIsOnlyAReference(t *testing.T) {
	ctx := t.Context()
	t.Run("原部署核心与预设不同", func(t *testing.T) {
		s, a, r, in, w, caps, _, market := modTestScopeFixture(t, "linux", "native", "paper", true)
		r.GamePresetID = "builtin:purpur"
		if err := s.put(ctx, r); err != nil {
			t.Fatal(err)
		}
		w.scope.Core, w.scope.DeploymentTaskID, w.scope.Build, w.scope.MinecraftVersion = "purpur", "", "", ""
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || v.Core != "purpur" || v.Build != "" || !strings.Contains(v.Reason, "0.2.3") {
			t.Fatal("原部署与预设不符时按预设运行并要求新插件", v, err)
		}
		modTestPresetPlugins(caps, "native")
		w.scope.MinecraftVersion = "1.20.6"
		in.MinecraftVersion = "1.20.6"
		if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" ||
			market.target != (minecraftmarket.Target{Core: "purpur", MinecraftVersion: "1.20.6"}) {
			t.Fatal("不借用其他核心原部署的版本和构建", got, market.target, err)
		}
		if saved, err := s.load(ctx, r.ID); err != nil || saved.MinecraftModVersion != "1.20.6" {
			t.Fatal("按预设安装后须记住所选版本", saved.MinecraftModVersion, err)
		}
	})
	t.Run("原部署回执无法核实", func(t *testing.T) {
		s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "fabric", true)
		w.deploy.State = pb.TaskState_TASK_STATE_FAILED
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || !strings.Contains(v.Reason, "0.2.3") || !strings.Contains(v.Reason, "未能核实原 Minecraft 部署回执") {
			t.Fatal("旧节点不能沿用无法核实的原部署", v, err)
		}
		modTestPresetPlugins(caps, "native")
		w.scope.DeploymentTaskID, w.scope.Build, w.scope.MinecraftVersion = "", "", ""
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.CanInstall || v.Build != "" || v.MinecraftVersion != "" || v.Folder != "mods" {
			t.Fatal("新节点不因原部署无法核实而阻断", v, err)
		}
		if _, ok := w.target["deploymentTaskId"]; ok {
			t.Fatal("未沿用原部署时不得把其任务号交给节点", w.target)
		}
	})
	t.Run("原部署目录与当前工作目录不符", func(t *testing.T) {
		s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "paper", true)
		w.config["cwd"] = "/srv/moved"
		r.WorkDir = "/srv/moved"
		if err := s.put(ctx, r); err != nil {
			t.Fatal(err)
		}
		w.scope.Directory = "/srv/moved"
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || !strings.Contains(v.Reason, "0.2.3") {
			t.Fatal("旧节点仍要求原部署目录一致", v, err)
		}
		modTestPresetPlugins(caps, "native")
		w.scope.DeploymentTaskID, w.scope.Build, w.scope.MinecraftVersion = "", "", ""
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.CanInstall || v.Build != "" || w.target["directory"] != "/srv/moved" {
			t.Fatal("新节点按实例当前工作目录运行", v, err)
		}
	})
	for _, tc := range []struct{ name, workDir, cwd, reason string }{
		{"没有工作目录", "", "/srv/game", "工作目录"},
		{"工作目录与运行配置不符", "/srv/game", "/srv/other", "工作目录"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "paper", false)
			modTestPresetPlugins(caps, "native")
			r.WorkDir, w.config["cwd"] = tc.workDir, tc.cwd
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || v.Core != "paper" || v.Folder != "plugins" ||
				!strings.Contains(v.Reason, tc.reason) || w.counts[instancewire.MinecraftModsList] != 0 {
				t.Fatal("没有可核实的工作目录须说明原因", v, err)
			}
		})
	}
	t.Run("Docker 数据挂载不是登记的工作目录", func(t *testing.T) {
		s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "docker", "paper", false)
		modTestPresetPlugins(caps, "docker")
		w.config["mounts"] = []any{map[string]any{"source": "/srv/other", "target": "/data"}}
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.Eligible || !strings.Contains(v.Reason, "工作目录") {
			t.Fatal("Docker 须核对 /data 挂载来源", v, err)
		}
	})
}

func TestMinecraftModsPresetOperationRecoversCancelsAndReadsWithoutDeployment(t *testing.T) {
	for _, mode := range []string{"native", "docker"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, caps, _, _ := modTestScopeFixture(t, "linux", mode, "forge", false)
			modTestPresetPlugins(caps, mode)
			w.scope.MinecraftVersion, in.MinecraftVersion = "1.20.1", "1.20.1"
			a.ViaMCP = true
			w.loseReply = true
			view, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
			if err != nil || view.Status != "needsReview" || view.TaskID != "" || view.MinecraftVersion != "1.20.1" {
				t.Fatal(view, err)
			}
			if _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || w.counts[instancewire.MinecraftModsInstall] != 1 {
				t.Fatal("同输入应返回原操作", err)
			}
			w.install.State = pb.TaskState_TASK_STATE_SUCCEEDED
			w.install.Output = modTestOutput(t, map[string]any{"status": "installed", "taskId": w.install.TaskId})
			// 模拟面板重启：新服务按原号读取回执不足的原任务，再另行查证，不重发安装。
			fresh := New(s.db, s.wire, s.history, nil)
			for range 2 {
				if err := fresh.reconcileMinecraftMod(ctx, in.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := fresh.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID)
			if err != nil || got.Status != "installed" || got.Installed == nil || got.Installed.SHA256 != strings.Repeat("b", 64) ||
				got.MinecraftVersion != "1.20.1" || w.counts[instancewire.MinecraftModsInstall] != 1 || w.counts[instancewire.MinecraftModsReconcile] != 1 {
				t.Fatal("没有部署绑定也能按原号查证落盘", got, err)
			}
			second := in
			second.RequestID, second.FileID = operationID(), strings.Repeat("e", 128)
			w.loseReply = false
			w.selection = second.Selection
			if got, err := s.InstallMinecraftMod(ctx, a, r.ID, second); err != nil || got.Status != "queued" || !got.CanCancel {
				t.Fatal("第二次安装可按原号取消", got, err)
			}
			if got, err := s.CancelMinecraftMod(ctx, a, r.ID, second.RequestID); err != nil || !got.CancelRequested {
				t.Fatal("取消须写入原节点任务", got, err)
			}
			w.install.State = pb.TaskState_TASK_STATE_CANCELLED
			if err := s.reconcileMinecraftMod(ctx, second.RequestID); err != nil {
				t.Fatal(err)
			}
			if got, err := s.GetMinecraftModOperation(ctx, a, r.ID, second.RequestID); err != nil || got.Status != "canceled" || got.TaskID != w.install.TaskId {
				t.Fatal("取消终态按原任务确认", got, err)
			}
			if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || len(v.Operations) != 2 || !v.CanInstall {
				t.Fatal("已结操作不阻断后续安装", v.Operations, err)
			}
		})
	}
}

func TestMinecraftModsExplicitOtherVersionDropsDeploymentBinding(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, caps, _, market := modTestFixture(t, "linux", "native", "fabric")
	deploymentTask := w.scope.DeploymentTaskID
	in.MinecraftVersion = "1.20.1"
	// 未指定或指定与原部署相同的版本时沿用原部署，0.2.2 节点照旧可用。
	if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || !v.CanInstall || v.Build != "123" || v.MinecraftVersion != "1.21.4" {
		t.Fatal("未指定其他版本时仍沿用原部署", v, err)
	}
	if _, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", "1.21.4"); err != nil || w.target["deploymentTaskId"] != deploymentTask {
		t.Fatal("指定与原部署相同的版本仍沿用原部署绑定", w.target, err)
	}
	for name, call := range map[string]func() error{
		"search": func() error {
			_, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", in.MinecraftVersion)
			return err
		},
		"versions": func() error {
			_, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", in.MinecraftVersion)
			return err
		},
		"install": func() error { _, err := s.InstallMinecraftMod(ctx, a, r.ID, in); return err },
	} {
		if err := call(); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "0.2.3") || !strings.Contains(err.Error(), "与原部署不同") {
			t.Fatalf("%s 指定其他版本时不得借原部署绑定绕过预设能力门：%v", name, err)
		}
	}
	if w.counts[instancewire.MinecraftModsPrepare] != 0 || w.counts[instancewire.MinecraftModsInstall] != 0 {
		t.Fatal("指定其他版本时不得带着原部署任务号领取票据", w.counts)
	}
	// 新节点按预设分支安装：目标不携带原部署任务号和构建，目录取实例工作目录。
	modTestPresetPlugins(caps, "native")
	w.scope.MinecraftVersion, w.scope.DeploymentTaskID, w.scope.Build = "1.20.1", "", ""
	if _, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", in.MinecraftVersion); err != nil ||
		market.target != (minecraftmarket.Target{Core: "fabric", MinecraftVersion: "1.20.1"}) {
		t.Fatal("搜索须按预设分支使用指定版本", market.target, err)
	}
	if _, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", in.MinecraftVersion); err != nil ||
		market.target != (minecraftmarket.Target{Core: "fabric", MinecraftVersion: "1.20.1"}) ||
		w.target["deploymentTaskId"] != nil || w.target["build"] != nil || w.target["directory"] != r.WorkDir {
		t.Fatal("版本查询须按预设分支核对实例工作目录，不携带原部署绑定", market.target, w.target, err)
	}
	got, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
	if err != nil || got.Status != "queued" || got.MinecraftVersion != "1.20.1" || market.target.Core != "fabric" {
		t.Fatal("指定其他版本须按预设分支安装", got, market.target, err)
	}
	if saved, err := s.load(ctx, r.ID); err != nil || saved.MinecraftModVersion != "1.20.1" {
		t.Fatal("按预设分支安装后记住所选版本", saved.MinecraftModVersion, err)
	}
	row, err := s.db.MinecraftModOperation(ctx, in.RequestID)
	if err != nil || strings.Contains(string(row.Data), `"deploymentTaskId"`) || strings.Contains(string(row.Data), `"build"`) {
		t.Fatal("原操作不得保存与指定版本矛盾的原部署绑定", err)
	}
}

func TestMinecraftModsBlockedWhileDeletingOrWithoutRemoteInstance(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		mutate       func(*Record)
	}{
		{"删除中", "正在删除", func(r *Record) { r.Deleting = true }},
		{"没有有效远端实例", "尚未关联", func(r *Record) { r.RemoteID = "not-a-uuid" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			s, a, r, in, w, _, _, _ := modTestFixture(t, "linux", "native", "fabric")
			// 先留下一条未结的原操作：阻断安装后仍须能按原编号查证。
			if got, err := s.InstallMinecraftMod(ctx, a, r.ID, in); err != nil || got.Status != "queued" {
				t.Fatal(got, err)
			}
			current, err := s.load(ctx, r.ID)
			if err != nil {
				t.Fatal(err)
			}
			originalRemote := current.RemoteID
			tc.mutate(&current)
			data, err := json.Marshal(current)
			if err != nil {
				t.Fatal(err)
			}
			// 直接改写库内记录：面板不允许经正常入口把实例改成无效的远端编号。
			if err := s.db.UpdateInstance(ctx, current.ID, current.NodeID, current.Provider, originalRemote, data); err != nil {
				t.Fatal(err)
			}
			calls := modTestCalls(w)
			v, err := s.MinecraftMaintenance(ctx, a, r.ID)
			if err != nil || v.Eligible || v.CanInstall || !strings.Contains(v.Reason, tc.reason) || modTestCalls(w) != calls {
				t.Fatal("删除中或没有有效远端实例须提前阻断且不访问节点", v, err)
			}
			for name, call := range map[string]func() error{
				"search": func() error {
					_, err := s.SearchMinecraftMods(ctx, a, r.ID, "modrinth", "Example", "1.21.4")
					return err
				},
				"versions": func() error {
					_, err := s.MinecraftModVersions(ctx, a, r.ID, "modrinth", "example", "1.21.4")
					return err
				},
				"install": func() error {
					other := in
					other.RequestID = operationID()
					_, err := s.InstallMinecraftMod(ctx, a, r.ID, other)
					return err
				},
			} {
				if err := call(); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tc.reason) {
					t.Fatalf("%s 须被阻断并说明原因：%v", name, err)
				}
			}
			if modTestCalls(w) != calls {
				t.Fatal("被阻断的实例不得访问节点或领取票据", w.counts)
			}
			if got, err := s.GetMinecraftModOperation(ctx, a, r.ID, in.RequestID); err != nil || got.Status != "queued" {
				t.Fatal("既有原操作仍可按原编号查证", got, err)
			}
			if v, err = s.MinecraftMaintenance(ctx, a, r.ID); err != nil || len(v.Operations) != 1 || v.Operations[0].OperationID != in.RequestID {
				t.Fatal("预检仍返回既有原操作列表", v.Operations, err)
			}
		})
	}
}

func modTestCalls(w *modTestWire) int {
	total := 0
	for _, n := range w.counts {
		total += n
	}
	return total
}

// modTestBlockSnapshot 让详情读取节点快照的那次调用停住，模拟它持有实例锁等待节点期间发生并发写入。
func modTestBlockSnapshot(w *modTestWire) (arrived, release chan struct{}) {
	arrived, release = make(chan struct{}, 1), make(chan struct{})
	var first sync.Once
	w.onInvoke = func(action string) {
		if action != "instance.get" {
			return
		}
		mine := false
		first.Do(func() { mine = true })
		if !mine {
			return
		}
		arrived <- struct{}{}
		<-release
	}
	return arrived, release
}

func TestMinecraftModsRememberedVersionSurvivesDetailWriteBack(t *testing.T) {
	t.Run("版本记忆先于详情整行回写落库", func(t *testing.T) {
		ctx := t.Context()
		s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "paper", false)
		modTestPresetPlugins(caps, "native")
		if _, err := s.Detail(ctx, a, r.ID); err != nil {
			t.Fatal(err)
		}
		arrived, release := modTestBlockSnapshot(w)
		done := make(chan error, 1)
		go func() {
			_, err := s.Detail(ctx, a, r.ID)
			done <- err
		}()
		<-arrived
		// 详情已读取旧记录且尚未回写：此刻安装流程记下的版本不能被随后的旧记录覆盖。
		if err := s.db.RememberMinecraftModVersion(ctx, r.ID, "1.21.1"); err != nil {
			t.Fatal(err)
		}
		close(release)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if saved, err := s.load(ctx, r.ID); err != nil || saved.MinecraftModVersion != "1.21.1" {
			t.Fatal("详情整行回写不得丢失并发写入的版本记忆", saved.MinecraftModVersion, err)
		}
	})
	t.Run("详情回写着过期旧版本时不回退新记住的版本", func(t *testing.T) {
		ctx := t.Context()
		s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "paper", false)
		modTestPresetPlugins(caps, "native")
		if err := s.db.RememberMinecraftModVersion(ctx, r.ID, "1.20.1"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Detail(ctx, a, r.ID); err != nil {
			t.Fatal(err)
		}
		arrived, release := modTestBlockSnapshot(w)
		done := make(chan error, 1)
		go func() {
			_, err := s.Detail(ctx, a, r.ID)
			done <- err
		}()
		<-arrived
		// 详情读到的是 1.20.1；此刻安装流程把记住的版本更新为 1.21.1。
		if err := s.db.RememberMinecraftModVersion(ctx, r.ID, "1.21.1"); err != nil {
			t.Fatal(err)
		}
		close(release)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if saved, err := s.load(ctx, r.ID); err != nil || saved.MinecraftModVersion != "1.21.1" {
			t.Fatal("详情带着过期旧版本回写时不得回退新记住的版本", saved.MinecraftModVersion, err)
		}
		w.scope.MinecraftVersion = "1.21.1"
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.MinecraftVersion != "1.21.1" {
			t.Fatal("再次预检须带回最新记住的版本", v.MinecraftVersion, err)
		}
	})
	t.Run("安装与详情读取并发", func(t *testing.T) {
		ctx := t.Context()
		s, a, r, in, w, caps, _, _ := modTestScopeFixture(t, "linux", "native", "paper", false)
		modTestPresetPlugins(caps, "native")
		in.MinecraftVersion, w.scope.MinecraftVersion = "1.21.1", "1.21.1"
		// 先提交一次节点观察，避免修订号变化让并发安装因版本核对失败。
		if _, err := s.Detail(ctx, a, r.ID); err != nil {
			t.Fatal(err)
		}
		arrived, release := modTestBlockSnapshot(w)
		done := make(chan error, 1)
		go func() {
			_, err := s.Detail(ctx, a, r.ID)
			done <- err
		}()
		<-arrived
		installed := make(chan error, 1)
		go func() {
			_, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
			installed <- err
		}()
		close(release)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if err := <-installed; err != nil {
			t.Fatal("与详情并发的安装应正常受理", err)
		}
		if saved, err := s.load(ctx, r.ID); err != nil || saved.MinecraftModVersion != "1.21.1" || w.counts[instancewire.MinecraftModsInstall] != 1 {
			t.Fatal("并发详情同步不得丢失安装记下的版本", saved.MinecraftModVersion, w.counts, err)
		}
		if v, err := s.MinecraftMaintenance(ctx, a, r.ID); err != nil || v.MinecraftVersion != "1.21.1" {
			t.Fatal("再次预检须带回已记住的版本", v.MinecraftVersion, err)
		}
	})
}

func TestMinecraftModPresetMounts(t *testing.T) {
	for _, tc := range []struct {
		core, target string
		allowed      bool
	}{
		{"fabric", "/data/world", true}, {"fabric", "/data/mods", false}, {"fabric", "/data/mods/extra", false},
		{"paper", "/data/mods", true}, {"paper", "/data/plugins", false}, {"fabric", "/data", false}, {"fabric", "", false},
	} {
		t.Run(tc.core+tc.target, func(t *testing.T) {
			s, a, r, _, w, caps, _, _ := modTestScopeFixture(t, "linux", "docker", tc.core, false)
			modTestPresetPlugins(caps, "docker")
			w.scope.MinecraftVersion = ""
			w.config["mounts"] = append(w.config["mounts"].([]any), map[string]any{"source": "/srv/other", "target": tc.target})
			v, err := s.MinecraftMaintenance(t.Context(), a, r.ID)
			if err != nil || v.Eligible != tc.allowed || (w.counts[instancewire.MinecraftModsList] == 1) != tc.allowed {
				t.Fatal(v, w.counts, err)
			}
		})
	}
}

func TestMinecraftModPresetChangedDuringPrepare(t *testing.T) {
	ctx := t.Context()
	s, a, r, in, w, _, _, _ := modTestFixture(t, "linux", "native", "fabric")
	w.onInvoke = func(action string) {
		if action == instancewire.MinecraftModsPrepare {
			preset := "builtin:paper"
			if _, err := s.SetGamePreset(ctx, a, r.ID, SetGamePresetInput{Version: r.Version, GamePresetID: &preset}); err != nil {
				t.Fatal(err)
			}
		}
	}
	for range 2 {
		got, err := s.InstallMinecraftMod(ctx, a, r.ID, in)
		if err != nil || got.Status != "notPublished" || w.counts[instancewire.MinecraftModsPrepare] != 1 || w.counts[instancewire.MinecraftModsInstall] != 0 {
			t.Fatal(got, w.counts, err)
		}
	}
}
