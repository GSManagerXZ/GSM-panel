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
	return &pb.CapabilityList{Plugins: []*pb.Capability{
		{PluginId: instancewire.Native, PluginVersion: "0.3.9", Actions: []*pb.Action{{Name: "instance.get"}}},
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
}

func (m *modTestMarket) Resolve(_ context.Context, _ minecraftmarket.Target, choice minecraftmarket.Selection) (minecraftmarket.Artifact, error) {
	a := m.artifact
	a.Selection, a.FileID = choice, choice.FileID
	return a, m.err
}

func (m *modTestMarket) Search(_ context.Context, _ minecraftmarket.Target, source, _ string) ([]minecraftmarket.Project, error) {
	return []minecraftmarket.Project{{Source: source, ProjectID: "example"}}, m.err
}

func (m *modTestMarket) Versions(_ context.Context, _ minecraftmarket.Target, _, _ string) ([]minecraftmarket.Version, error) {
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
			file["fileId"] != w.selection.FileID || file["loader"] != w.scope.Core || file["url"] != nil {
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
		Provider: catalogProvider(mode), Version: 1, Revision: 2, WorkDir: dir}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	op := steamOperation{SteamView: SteamView{OperationID: operationID(), NodeID: node.ID, Phase: "succeeded", TaskID: operationID(), InstanceID: r.ID, Action: minecraftInstall},
		RemoteID: r.RemoteID, Provider: r.Provider, Directory: dir, Config: map[string]any{"mode": mode},
		Minecraft: &minecraftOperation{Registration: node.Registration, Core: core, Version: "1.21.4", Build: "123"}}
	b, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.InsertSteamOperation(ctx, store.SteamRow{ID: op.OperationID, NodeID: node.ID, InstanceID: r.ID, OwnerID: a.User.ID, Status: "succeeded", Data: b}, nil, ""); err != nil {
		t.Fatal(err)
	}
	in := MinecraftModRequest{RequestID: operationID(), Selection: minecraftmarket.Selection{Source: "modrinth", ProjectID: "example", VersionID: "v123", FileID: strings.Repeat("f", 128)}}
	file := minecraftmarket.Artifact{File: minecraftmarket.File{Name: "Example.jar", Size: 100}, ServerSide: true,
		Algorithm: "sha256", Digest: strings.Repeat("b", 64), URL: "https://cdn.modrinth.com/data/example/versions/v123/Example.jar?ephemeral-fixture"}
	market := &modTestMarket{Client: minecraftmarket.New(""), artifact: file}
	w := &modTestWire{t: t, state: "stopped", counts: map[string]int{}, selection: in.Selection, entries: []MinecraftModEntry{},
		scope:  minecraftModTarget{InstanceID: r.RemoteID, Revision: "3", DeploymentTaskID: op.TaskID, Mode: mode, Directory: dir, Core: core, MinecraftVersion: "1.21.4", Build: "123"},
		config: map[string]any{"mode": mode, "cwd": dir}}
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
			if v, err := s.SearchMinecraftMods(ctx, owner, r.ID, "modrinth", "Example"); err != nil || len(v) != 1 {
				t.Fatal("受配用户可搜索", v, err)
			}
			if v, err := s.MinecraftModVersions(ctx, owner, r.ID, "modrinth", "example"); err != nil || len(v) != 1 {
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
