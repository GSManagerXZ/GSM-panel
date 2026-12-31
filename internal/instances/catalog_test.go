package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

type catalogTestWire struct {
	Gateway
	c        instancewire.Caps
	saveID   string
	call     func(action, key string, input map[string]any) (map[string]any, error)
	snap     instancewire.Snapshot
	failCaps error
}

func (w *catalogTestWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return w.c, w.failCaps
}
func (w *catalogTestWire) Get(context.Context, string, string, string) (instancewire.Snapshot, error) {
	return w.snap, nil
}
func (w *catalogTestWire) Call(_ context.Context, _, _, action, key string, in map[string]any) (map[string]any, error) {
	return w.call(action, key, in)
}

func catalogFixture(t *testing.T) (*Service, *catalogTestWire, Actor, CreateInput) {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	w := &catalogTestWire{c: instancewire.Caps{OS: "linux", Modes: []string{"native", "pty"}, ByMode: map[string]instancewire.ModeCaps{"native": {Resources: true}, "pty": {Terminal: true, GracefulStop: true, ForceStop: true}}}, saveID: uuid.NewString()}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC) }
	node := store.Node{ID: uuid.NewString(), Name: "测试节点"}
	if err = db.AddNode(t.Context(), node, s.now()); err != nil {
		t.Fatal(err)
	}
	actor := Actor{User: store.User{ID: 1, Role: "admin", Username: "管理员"}, Recheck: func() error { return nil }}
	in := CreateInput{RequestID: uuid.NewString(), NodeID: node.ID, Name: "同名实例", Mode: "native", WorkDir: "/games/base/instance", Config: map[string]any{"mode": "native", "program": "server", "args": []any{}}}
	return s, w, actor, in
}

func catalogReply(id string, revision int64, in map[string]any) map[string]any {
	return map[string]any{"instanceId": id, "name": in["name"], "config": in["config"], "state": "stopped", "revision": float64(revision)}
}

func TestCatalogCreateUsesPersistedKeyAndNeverReplaysUnknown(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	calls := 0
	w.call = func(action, key string, _ map[string]any) (map[string]any, error) {
		calls++
		op, err := s.readOperation(t.Context(), key)
		if action != "instance.save" || key != in.RequestID || err != nil || op.Status != opRunning || op.InstanceID == "" || op.InstanceID == key {
			t.Fatalf("未在派发前持久绑定 UUID：%s %s %+v %v", action, key, op, err)
		}
		return nil, status.Error(codes.Unavailable, "回执丢失")
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opReview {
		t.Fatal(created, err)
	}
	if _, err := s.load(t.Context(), created.InstanceID); !errors.Is(err, ErrNotFound) {
		t.Fatal("待核查不得发布授权", err)
	}
	inCopy := in
	inCopy.Name = "不同内容"
	if _, err := s.Create(t.Context(), actor, inCopy); !errors.Is(err, ErrConflict) {
		t.Fatal("请求内容须固定", err)
	}
	// 模拟同节点同名的既有实例；绝不能据此认领待核查的关联。
	if err := s.put(t.Context(), Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name, External: true}); err != nil {
		t.Fatal(err)
	}
	restarted := New(s.db, w, nil, nil)
	if err := restarted.catalogRecover(t.Context(), in.NodeID); err != nil {
		t.Fatal(err)
	}
	repeated, err := restarted.Create(t.Context(), actor, in)
	if err != nil || repeated.ID != created.ID || repeated.Status != opReview || calls != 1 {
		t.Fatal(repeated, err, calls)
	}
	listPage, err := restarted.List(t.Context(), actor, ListQuery{})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range listPage.Instances {
		if r.ID == created.InstanceID && r.Status == StatusCreating && r.OperationID == created.ID && r.OperationStatus == opReview {
			found = true
		}
	}
	if !found {
		t.Fatal("重开实例列表无法定位原操作", listPage)
	}
	for _, tc := range []struct {
		err  error
		want Status
	}{{nil, StatusCreating}, {nodes.ErrOffline, StatusNodeOffline}, {nil, StatusCreating}} {
		w.failCaps = tc.err
		v, err := restarted.Detail(t.Context(), actor, created.InstanceID)
		if err != nil || v.Status != tc.want || v.OperationID != created.ID || v.OperationStatus != opReview {
			t.Fatalf("待核查创建应保留原操作并反映节点状态 %s：%+v %v", tc.want, v, err)
		}
	}
}

func TestCatalogRecoverConfirmedReceiptRechecksMembers(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	if err := s.db.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	member, err := s.db.CreateUser("封禁成员", "test-password-2026", "user")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.db.BanUser(1, member.ID); err != nil {
		t.Fatal(err)
	}
	rec := Record{ID: uuid.NewString(), NodeID: in.NodeID, RemoteID: w.saveID, Provider: instancewire.Native, Name: in.Name, Version: 1, MemberIDs: []int64{member.ID}}
	op := s.newOperation(actor, rec, "create", false)
	op.Status, op.CatalogRecord = opReview, &rec
	op.Steps = []OperationStepView{{Action: "instance.save", Status: opCompleted}}
	if err := s.writeOperation(t.Context(), &op, true); err != nil {
		t.Fatal(err)
	}
	// 启动扫描仅重建已核实的本地关联，不需要节点在线。
	restarted := New(s.db, nil, nil, nil)
	if err = restarted.catalogRecover(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	got, err := restarted.load(t.Context(), rec.ID)
	if err != nil || got.RemoteID != w.saveID || len(got.MemberIDs) != 0 {
		t.Fatal(got, err)
	}
	receipt, err := restarted.readOperation(t.Context(), op.ID)
	if err != nil || receipt.Status != opCompleted || !strings.Contains(receipt.Message, "不可用") {
		t.Fatal(receipt, err)
	}
}

func TestCatalogCreateDirectoryAndEditKeepOwnershipHistory(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root-1"
	in.CreateDirectory = true
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		switch action {
		case "file.createBoundDirectory", "file.resolveDirectory":
			p := catalogString(input, "path")
			return map[string]any{"nodeId": in.NodeID, "binding": map[string]any{"filePath": p, "hostPath": p, "generation": "root-1", "proof": map[string]any{"identity": p, "birth": "1"}, "canRemove": true}}, nil
		case "instance.save":
			rev := int64(1)
			if input["instanceId"] != nil {
				rev = 2
			}
			return catalogReply(w.saveID, rev, input), nil
		default:
			t.Fatalf("意外动作：%s", action)
		}
		return nil, nil
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	r, err := s.load(t.Context(), created.InstanceID)
	if err != nil || len(r.Directories) != 1 || !r.Directories[0].Owned || r.RemoteID != w.saveID {
		t.Fatal(r, err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: in.Name, Mode: "native", Revision: 1, State: "stopped"}
	moved, err := s.Edit(t.Context(), actor, r.ID, EditInput{Version: r.Version, Name: in.Name, WorkDir: "/games/new", Config: in.Config})
	if err != nil || moved.Status != opCompleted {
		t.Fatal(moved, err)
	}
	r, err = s.load(t.Context(), r.ID)
	if err != nil || r.WorkDir != "/games/new" || len(r.Directories) != 2 || !r.Directories[0].Owned || r.Directories[0].Path != in.WorkDir || r.Directories[1].Owned {
		t.Fatal(r, err)
	}
}

func TestCatalogEditSuccessDoesNotEmitInterruptedTask(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	if err := s.db.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			t.Fatalf("意外动作：%s", action)
		}
		rev := int64(1)
		if input["instanceId"] != nil {
			rev = 2
		}
		return catalogReply(w.saveID, rev, input), nil
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	r, err := s.load(t.Context(), created.InstanceID)
	if err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: r.Name, Mode: r.Mode, Revision: 1, State: "stopped"}
	events, stop := s.db.SubscribeTasks()
	defer stop()
	moved, err := s.Edit(t.Context(), actor, r.ID, EditInput{Version: r.Version, Name: r.Name, WorkDir: "/games/new", Config: in.Config})
	if err != nil || moved.Status != opCompleted {
		t.Fatal(moved, err)
	}
	var statuses []string
	for draining := true; draining; {
		select {
		case event := <-events:
			statuses = append(statuses, event.Status)
		default:
			draining = false
		}
	}
	if len(statuses) == 0 {
		t.Fatal("编辑成功未同步任务状态")
	}
	for _, status := range statuses {
		if status == "interrupted" {
			t.Fatalf("编辑成功不应同步已中断任务：%v", statuses)
		}
	}
	if statuses[len(statuses)-1] != "succeeded" {
		t.Fatalf("编辑成功后任务应以成功收尾：%v", statuses)
	}
	cards, err := s.db.ListTasks(t.Context(), actor.User.ID, 0, 10)
	if err != nil || len(cards) != 2 || cards[0].Type != "instance.edit" || cards[0].Status != "succeeded" {
		t.Fatalf("任务卡应以成功收尾：%+v %v", cards, err)
	}
}

func TestCatalogGenerationMismatchStopsBeforeWrite(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "new-root"
	in.DirectoryView, in.DirectoryGeneration = "file", "previous-root"
	if _, err := s.Create(t.Context(), actor, in); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := s.readOperation(t.Context(), in.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatal("草稿未通过复核，不应产生操作", err)
	}
}

func TestCatalogDetailRedactsAndUsesActualRunMode(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	record := Record{ID: uuid.NewString(), NodeID: in.NodeID, Name: in.Name, Provider: instancewire.Native, RemoteID: w.saveID, Mode: "native", Version: 1, Revision: 1, StopInput: "secret", WorkDir: in.WorkDir, Directories: []Directory{{Path: in.WorkDir, Owned: true}}, MemberIDs: []int64{2}}
	if err := s.put(t.Context(), record); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: in.Name, Mode: "native", Revision: 2, State: "running", RunID: uuid.NewString(), RunMode: "pty", Terminal: true, Config: map[string]any{"cwd": "/new-path", "program": "secret"}}
	actor.User.ID, actor.User.Role = 2, "user"
	view, err := s.Detail(t.Context(), actor, record.ID)
	if err != nil || !view.Terminal || !view.GracefulStop || !view.ForceStop || view.Resources || view.Version != 2 || view.RunMode != "pty" {
		t.Fatal(view, err)
	}
	body, _ := json.Marshal(view)
	for _, key := range []string{"workDir", "memberIds", "config", "stopInput", "autoDelete", "secret", "/new-path"} {
		if strings.Contains(string(body), key) {
			t.Fatalf("普通用户详情泄露 %s：%s", key, body)
		}
	}
	w.failCaps = errors.New("节点连接失败")
	offline, err := s.Detail(t.Context(), actor, record.ID)
	if err != nil || offline.State != "unknown" || offline.Terminal || offline.GracefulStop || offline.ForceStop || offline.ObservedAt == nil || !offline.ObservedAt.Equal(*view.ObservedAt) {
		t.Fatal(offline, err)
	}
	actor.User.ID = 3
	if _, err := s.Detail(t.Context(), actor, record.ID); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	persisted, err := s.load(t.Context(), record.ID)
	if err != nil || persisted.Version != 2 || len(persisted.Directories) != 2 || !persisted.Directories[0].Owned || persisted.Directories[1].Owned {
		t.Fatal(persisted, err)
	}
}

func TestCatalogAuditAndAssignment(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	now := time.Now().UTC()
	s.now = func() time.Time { return now }
	events, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { events.Close() })
	s.history = events
	w.call = func(_ string, _ string, input map[string]any) (map[string]any, error) {
		return catalogReply(w.saveID, 1, input), nil
	}
	one, err := s.db.CreateUser("测试成员一", "test-password-2026", "user")
	if err != nil {
		t.Fatal(err)
	}
	two, err := s.db.CreateUser("测试成员二", "test-password-2026", "user")
	if err != nil {
		t.Fatal(err)
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: in.Name, Mode: "native", Revision: 1, State: "stopped"}
	if _, err := s.Detail(t.Context(), actor, created.InstanceID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Options(t.Context(), actor, in.NodeID); err != nil {
		t.Fatal(err)
	}
	expiry := s.now().Add(time.Hour)
	v, err := s.Assign(t.Context(), actor, created.InstanceID, AssignmentInput{Version: 1, MemberIDs: []int64{one.ID, two.ID}, ExpiresAt: &expiry, AutoDelete: true})
	if err != nil || v.DeleteAfterDays != 7 || v.MemberIDs == nil || len(*v.MemberIDs) != 2 || v.Version != 2 {
		t.Fatal(v, err)
	}
	if _, err := s.Assign(t.Context(), actor, created.InstanceID, AssignmentInput{Version: 1}); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	auditRows, err := events.List(t.Context(), 0, 0, 20)
	if err != nil || len(auditRows) != 3 || auditRows[0].Operation != "setInstanceExpiry" || auditRows[1].Operation != "setInstanceMembers" || auditRows[2].Operation != "createInstance" {
		t.Fatal(auditRows, err)
	}
}

func TestCatalogBoundPathsAndDockerDataMount(t *testing.T) {
	const node = "00000000000040008000000000000001"
	host := `\\?\C:\Game\Saved`
	out := map[string]any{"nodeId": "00000000-0000-4000-8000-000000000001", "binding": map[string]any{"filePath": host, "hostPath": host, "generation": "1", "proof": map[string]any{"identity": "i", "birth": "b"}, "canRemove": true}}
	d, err := catalogBound(node, "windows", "1", `c:/game/saved`, "host", out, false)
	if err != nil || d.Owned || d.Path != host {
		t.Fatal(d, err)
	}
	binding := out["binding"].(map[string]any)
	binding["canRemove"] = false
	binding["proof"].(map[string]any)["birth"] = nil
	owned, err := catalogBound(node, "windows", "1", `c:/game/saved`, "host", out, true)
	if err != nil || !owned.Owned || owned.Binding["canRemove"] != false {
		t.Fatal("新建归属不能因缺失清理能力而丢弃", owned, err)
	}
	if !catalogOverlap("windows", host, `C:\Game`) || !catalogOverlap("windows", `\\?\UNC\fs\share\game`, `\\fs\share`) || catalogOverlap("linux", "/games", "/games-old") {
		t.Fatal("错误的同节点目录范围判断")
	}
	cfg := map[string]any{"workingDir": "/srv", "mounts": []any{map[string]any{"source": "/selected", "target": "/data"}}}
	newCfg, err := catalogWithDirectory("linux", "docker", "/selected", "/host/selected", cfg)
	if err != nil || !reflect.DeepEqual(newCfg["mounts"], []any{map[string]any{"source": "/host/selected", "target": "/data"}}) || newCfg["workingDir"] != "/srv" {
		t.Fatal(newCfg, err)
	}
	if !reflect.DeepEqual(cfg["mounts"], []any{map[string]any{"source": "/selected", "target": "/data"}}) {
		t.Fatal("改写了调用者参数")
	}
}

type listCapsNode struct{ pb.NodeServiceClient }

func (listCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Native, Actions: []*pb.Action{
		{Name: "instance.list", Asynchronous: false},
	}}}}, nil
}

type listTestWire struct {
	Gateway
	caps      map[string]instancewire.Caps
	snapshots map[string][]instancewire.Snapshot
	byRemote  map[string]instancewire.Snapshot
	capCalls  map[string]int
	listErr   map[string]error
	getErr    map[string]error
}

func (w *listTestWire) Capabilities(_ context.Context, node string) (instancewire.Caps, error) {
	if w.capCalls != nil {
		w.capCalls[node]++
	}
	c, ok := w.caps[node]
	if !ok {
		return instancewire.Caps{}, nodes.ErrOffline
	}
	return c, nil
}
func (w *listTestWire) List(_ context.Context, node, provider string) ([]instancewire.Snapshot, error) {
	return w.snapshots[node+":"+provider], w.listErr[node]
}
func (w *listTestWire) Get(_ context.Context, node, _, remote string) (instancewire.Snapshot, error) {
	if err := w.getErr[node]; err != nil {
		return instancewire.Snapshot{}, err
	}
	s, ok := w.byRemote[remote]
	if !ok {
		return instancewire.Snapshot{}, errors.New("未找到远端实例")
	}
	return s, nil
}

func TestCatalogListPaginationSearchSortingAndSummary(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	nodeSH := store.Node{ID: "node-sh-01", Name: "上海机房"}
	nodeBJ := store.Node{ID: "node-bj-02", Name: "北京机房"}
	nodeOff := store.Node{ID: "node-off-03", Name: "离线节点"}
	for _, n := range []store.Node{nodeSH, nodeBJ, nodeOff} {
		if err := db.AddNode(t.Context(), n, now); err != nil {
			t.Fatal(err)
		}
	}

	nativeCaps, err := instancewire.New(func(_ context.Context, id string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: id}, &agentclient.Client{Node: listCapsNode{}})
	}).Capabilities(t.Context(), nodeSH.ID)
	if err != nil {
		t.Fatal(err)
	}
	nativeCaps.OS = "linux"
	nativeCaps.Modes = []string{"native"}
	nativeCaps.ByMode = map[string]instancewire.ModeCaps{
		"native": {Resources: true, GracefulStop: true, ForceStop: true},
	}
	wire := &listTestWire{
		caps: map[string]instancewire.Caps{
			nodeSH.ID: nativeCaps,
			nodeBJ.ID: nativeCaps,
		},
		snapshots: map[string][]instancewire.Snapshot{},
		byRemote:  map[string]instancewire.Snapshot{},
		capCalls:  map[string]int{},
	}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }

	admin := Actor{User: store.User{ID: 1, Role: "admin", Username: "admin"}, Recheck: func() error { return nil }}
	user := Actor{User: store.User{ID: 2, Role: "user", Username: "player"}, Recheck: func() error { return nil }}

	// 准备 25 个实例：覆盖两节点、不同状态（running/stopped/exited/stopping/unknown/deleting）与普通用户分配边界。
	for i := 1; i <= 25; i++ {
		node := nodeSH
		if i > 15 {
			node = nodeBJ
		}
		if i == 24 || i == 25 {
			node = nodeOff
		}
		remoteID := uuid.NewString()
		name := "Alpha-" + strings.Repeat("0", 2-len(strconvItoa(i))) + strconvItoa(i)
		if i == 3 {
			name = "Minecraft Survival 03"
		}
		state := "stopped"
		switch {
		case i <= 8:
			state = "running"
		case i == 9:
			state = "exited"
		case i == 10:
			state = "stopping"
		}
		rec := Record{
			ID:        "inst-" + strings.Repeat("0", 2-len(strconvItoa(i))) + strconvItoa(i),
			NodeID:    node.ID,
			NodeName:  node.Name,
			Provider:  instancewire.Native,
			RemoteID:  remoteID,
			Name:      name,
			Mode:      "native",
			WorkDir:   "/srv/secret-dir-" + strconvItoa(i),
			StopInput: "secret-stop-token",
			Version:   1,
			Revision:  1,
			Deleting:  i == 23,
		}
		if i <= 4 || i == 24 || i == 25 {
			rec.MemberIDs = []int64{user.User.ID}
		}
		if err := s.put(t.Context(), rec); err != nil {
			t.Fatal(err)
		}
		if node.ID != nodeOff.ID {
			snap := instancewire.Snapshot{ID: remoteID, Name: name, Mode: "native", Revision: 1, State: state}
			if state == "running" || state == "stopping" {
				snap.RunID = "run-" + strconvItoa(i)
				snap.RunMode = "native"
			}
			wire.snapshots[node.ID+":"+instancewire.Native] = append(wire.snapshots[node.ID+":"+instancewire.Native], snap)
			wire.byRemote[remoteID] = snap
		}
	}

	// 1. 默认分页：每页 20 条，第 1 页，稳定按名称排序，汇总包含所有 25 个实例（未知和删除中归入 other）。
	p1, err := s.List(t.Context(), admin, ListQuery{})
	if err != nil {
		t.Fatal(err)
	}
	if p1.Page != 1 || p1.PageSize != 20 || p1.Total != 25 || p1.TotalPages != 2 || len(p1.Instances) != 20 {
		t.Fatalf("默认分页结果异常：page=%d pageSize=%d total=%d totalPages=%d len=%d", p1.Page, p1.PageSize, p1.Total, p1.TotalPages, len(p1.Instances))
	}
	// running: 1..8 (8个), stopped/exited: 9 + 11..22 (13个), other: 10(stopping) + 23(deleting) + 24,25(offline unknown) = 4个
	if p1.Summary != (ListSummary{Total: 25, Running: 8, Stopped: 13, Other: 4}) {
		t.Fatalf("全量汇总不准确：%+v", p1.Summary)
	}
	for i := 1; i < len(p1.Instances); i++ {
		if compareInstanceView(p1.Instances[i-1], p1.Instances[i]) > 0 {
			t.Fatalf("第 1 页未按名称与编号稳定排序：%s > %s", p1.Instances[i-1].Name, p1.Instances[i].Name)
		}
	}

	// 2. 第 2 页返回剩余 5 条，且与第 1 页不重叠；超过总页数与超大页码返回空数组且不溢出。
	p2, err := s.List(t.Context(), admin, ListQuery{Page: 2, PageSize: 20})
	if err != nil {
		t.Fatal(err)
	}
	if p2.Page != 2 || len(p2.Instances) != 5 || p2.Total != 25 || p2.TotalPages != 2 {
		t.Fatalf("第 2 页结果异常：%+v", p2)
	}
	seen := map[string]bool{}
	for _, v := range append(p1.Instances, p2.Instances...) {
		seen[v.ID] = true
	}
	if len(seen) != 25 {
		t.Fatalf("两页合并应恰好覆盖全部 25 个实例，实际 %d", len(seen))
	}
	p3, err := s.List(t.Context(), admin, ListQuery{Page: 3, PageSize: 20})
	if err != nil || p3.Instances == nil || len(p3.Instances) != 0 || p3.Total != 25 || p3.TotalPages != 2 {
		t.Fatalf("超页码应返回空数组并保留总数：%+v %v", p3, err)
	}
	pHuge, err := s.List(t.Context(), admin, ListQuery{Page: 1 << 50, PageSize: 20})
	if err != nil || len(pHuge.Instances) != 0 {
		t.Fatalf("极大页码不得溢出：%+v %v", pHuge, err)
	}

	// 3. 关键词搜索：大小写不敏感、多词跨实例名+节点名、按实例 ID 和节点 ID。
	byName, err := s.List(t.Context(), admin, ListQuery{Query: "  minecraft  上海  "})
	if err != nil || byName.Total != 1 || byName.TotalPages != 1 || byName.Query != "minecraft  上海" || len(byName.Instances) != 1 || byName.Instances[0].ID != "inst-03" {
		t.Fatalf("多词跨字段搜索失败：%+v %v", byName, err)
	}
	byNode, err := s.List(t.Context(), admin, ListQuery{Query: "node-bj-02", PageSize: 5, Page: 2})
	if err != nil || byNode.Total != 8 || byNode.TotalPages != 2 || len(byNode.Instances) != 3 {
		t.Fatalf("按节点 ID 搜索并分页失败：%+v %v", byNode, err)
	}
	byID, err := s.List(t.Context(), admin, ListQuery{Query: "INST-24"})
	if err != nil || byID.Total != 1 || byID.Instances[0].ID != "inst-24" || byID.Summary.Other != 1 || byID.Summary.Stopped != 0 {
		t.Fatalf("按实例 ID 搜索离线实例失败：%+v %v", byID, err)
	}

	// 4. 普通用户隔离与不泄露隐藏字段，且离线节点同次请求只探测一次 Capabilities。
	wire.capCalls = map[string]int{}
	userPage, err := s.List(t.Context(), user, ListQuery{PageSize: 4})
	if err != nil {
		t.Fatal(err)
	}
	if userPage.Total != 6 || userPage.TotalPages != 2 || len(userPage.Instances) != 4 || userPage.Summary != (ListSummary{Total: 6, Running: 4, Stopped: 0, Other: 2}) {
		t.Fatalf("普通用户分页与汇总错误：%+v", userPage)
	}
	if wire.capCalls[nodeOff.ID] != 1 {
		t.Fatalf("离线节点同次请求应只探测一次 Capabilities，实际 %d 次", wire.capCalls[nodeOff.ID])
	}
	// 普通用户不能通过搜索探测管理员专属字段（workDir / stopInput）。
	leaked, err := s.List(t.Context(), user, ListQuery{Query: "secret-dir"})
	if err != nil || leaked.Total != 0 || len(leaked.Instances) != 0 {
		t.Fatalf("普通用户搜索命中了隐藏的 workDir：%+v %v", leaked, err)
	}
	leakedStop, err := s.List(t.Context(), user, ListQuery{Query: "secret-stop-token"})
	if err != nil || leakedStop.Total != 0 || len(leakedStop.Instances) != 0 {
		t.Fatalf("普通用户搜索命中了隐藏的 stopInput：%+v %v", leakedStop, err)
	}

	// 4b. 状态与节点筛选：服务端按唯一状态桶和稳定节点编号筛选，结果、分页和汇总都只反映筛选后的集合。
	wantNodes := []ListNode{{ID: nodeSH.ID, Name: nodeSH.Name}, {ID: nodeBJ.ID, Name: nodeBJ.Name}, {ID: nodeOff.ID, Name: nodeOff.Name}}
	bucketTotal := 0
	for status, want := range map[string]ListSummary{
		FilterRunning:       {Total: 8, Running: 8},
		FilterStopped:       {Total: 13, Stopped: 13},
		FilterTransitioning: {Total: 1, Other: 1},
		FilterDeleting:      {Total: 1, Other: 1},
		FilterNodeOffline:   {Total: 2, Other: 2},
		FilterUnknown:       {},
		FilterCreating:      {},
	} {
		got, err := s.List(t.Context(), admin, ListQuery{Status: " " + status + " ", PageSize: 100})
		if err != nil || got.Total != want.Total || len(got.Instances) != want.Total || got.Summary != want || got.Status != status {
			t.Fatalf("状态筛选 %s 结果异常：%+v %v", status, got, err)
		}
		if !reflect.DeepEqual(got.Nodes, wantNodes) {
			t.Fatalf("状态筛选不应改变节点选项：%+v", got.Nodes)
		}
		for _, v := range got.Instances {
			if instanceFilterBucket(v) != status {
				t.Fatalf("状态筛选 %s 混入了 %s/%s 的实例 %s", status, v.Status, v.State, v.ID)
			}
		}
		bucketTotal += got.Total
	}
	if bucketTotal != 25 {
		t.Fatalf("状态桶应恰好划分全部 25 个实例，实际 %d", bucketTotal)
	}
	byBJ, err := s.List(t.Context(), admin, ListQuery{NodeID: " " + nodeBJ.ID + " ", PageSize: 100})
	if err != nil || byBJ.Total != 8 || byBJ.NodeID != nodeBJ.ID || byBJ.Summary != (ListSummary{Total: 8, Stopped: 7, Other: 1}) || !reflect.DeepEqual(byBJ.Nodes, wantNodes) {
		t.Fatalf("节点筛选异常：%+v %v", byBJ, err)
	}
	for _, v := range byBJ.Instances {
		if v.NodeID != nodeBJ.ID {
			t.Fatalf("节点筛选混入了其他节点实例：%+v", v)
		}
	}
	// 两个筛选与关键词取交集；分页、总数和汇总只按筛选后的集合计算。
	shStopped, err := s.List(t.Context(), admin, ListQuery{Status: FilterStopped, NodeID: nodeSH.ID, PageSize: 4, Page: 2})
	if err != nil || shStopped.Total != 6 || shStopped.TotalPages != 2 || len(shStopped.Instances) != 2 || shStopped.Summary != (ListSummary{Total: 6, Stopped: 6}) {
		t.Fatalf("状态与节点组合筛选分页异常：%+v %v", shStopped, err)
	}
	mcRunning, err := s.List(t.Context(), admin, ListQuery{Query: "minecraft", Status: FilterRunning, NodeID: nodeSH.ID})
	if err != nil || mcRunning.Total != 1 || mcRunning.Instances[0].ID != "inst-03" {
		t.Fatalf("关键词与筛选取交集失败：%+v %v", mcRunning, err)
	}
	mcStopped, err := s.List(t.Context(), admin, ListQuery{Query: "minecraft", Status: FilterStopped})
	if err != nil || mcStopped.Total != 0 || mcStopped.Instances == nil || len(mcStopped.Instances) != 0 {
		t.Fatalf("关键词与不匹配的状态应为空列表：%+v %v", mcStopped, err)
	}
	// 未知节点编号得到空结果而不是错误，选项仍稳定；节点名称不能当作编号。
	for _, id := range []string{"node-missing", nodeBJ.Name} {
		none, err := s.List(t.Context(), admin, ListQuery{NodeID: id})
		if err != nil || none.Total != 0 || none.Instances == nil || len(none.Instances) != 0 || !reflect.DeepEqual(none.Nodes, wantNodes) {
			t.Fatalf("未知节点筛选 %q 应返回空列表：%+v %v", id, none, err)
		}
	}
	// 普通用户的节点选项只包含自己可访问实例的节点，筛选也不能越过实例授权。
	userNodes := []ListNode{{ID: nodeSH.ID, Name: nodeSH.Name}, {ID: nodeOff.ID, Name: nodeOff.Name}}
	userAll, err := s.List(t.Context(), user, ListQuery{PageSize: 100})
	if err != nil || !reflect.DeepEqual(userAll.Nodes, userNodes) {
		t.Fatalf("普通用户节点选项泄露了无权节点：%+v %v", userAll.Nodes, err)
	}
	userBJ, err := s.List(t.Context(), user, ListQuery{NodeID: nodeBJ.ID})
	if err != nil || userBJ.Total != 0 || len(userBJ.Instances) != 0 {
		t.Fatalf("普通用户不应通过节点筛选看到未分配的实例：%+v %v", userBJ, err)
	}
	userRunning, err := s.List(t.Context(), user, ListQuery{Status: FilterRunning})
	if err != nil || userRunning.Total != 4 || userRunning.Summary != (ListSummary{Total: 4, Running: 4}) {
		t.Fatalf("普通用户状态筛选异常：%+v %v", userRunning, err)
	}
	userOffline, err := s.List(t.Context(), user, ListQuery{Status: FilterNodeOffline})
	if err != nil || userOffline.Total != 2 || userOffline.Summary != (ListSummary{Total: 2, Other: 2}) {
		t.Fatalf("普通用户节点离线筛选异常：%+v %v", userOffline, err)
	}

	// 在线插件失败与节点失联分别处理；恢复时回到原生命周期状态。
	for _, tc := range []struct {
		name     string
		rpcErr   error
		maintain bool
		normal   Status
		deleting Status
		state    string
	}{
		{"在线", nil, false, StatusNormal, StatusDeleting, "running"},
		{"插件不可用", status.Error(codes.Unavailable, "plugin is not ready"), false, StatusNormal, StatusDeleting, "unknown"},
		{"身份连接失败", nodes.ErrOffline, false, StatusNodeOffline, StatusNodeOffline, "unknown"},
		{"维护下线", store.ErrNodeMaintenance, true, StatusNodeOffline, StatusNodeOffline, "unknown"},
		{"重新连上", nil, false, StatusNormal, StatusDeleting, "running"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wire.getErr = map[string]error{nodeSH.ID: tc.rpcErr}
			wire.listErr = map[string]error{nodeSH.ID: tc.rpcErr, nodeBJ.ID: tc.rpcErr}
			for _, node := range []store.Node{nodeSH, nodeBJ} {
				if err := db.SetNodeMaintenance(t.Context(), node.ID, tc.maintain); err != nil {
					t.Fatal(err)
				}
			}
			for _, actor := range []Actor{admin, user} {
				listed, err := s.List(t.Context(), actor, ListQuery{Query: "inst-01"})
				if err != nil || len(listed.Instances) != 1 || listed.Instances[0].Status != tc.normal || listed.Instances[0].State != tc.state {
					t.Fatalf("实例列表状态与预期不符：%+v %v", listed, err)
				}
				v, err := s.Detail(t.Context(), actor, "inst-01")
				if err != nil || v.Status != tc.normal || v.State != tc.state || v.ObservedAt == nil {
					t.Fatalf("实例详情状态或最后观测时间不符：%+v %v", v, err)
				}
				if v.Status == StatusNodeOffline && (v.RunID != "" || v.Terminal || v.Resources || v.GracefulStop || v.ForceStop) {
					t.Fatalf("离线实例不得发布旧代次及控制能力：%+v", v)
				}
			}
			listed, err := s.List(t.Context(), admin, ListQuery{Query: "inst-23"})
			if err != nil || len(listed.Instances) != 1 || listed.Instances[0].Status != tc.deleting || !listed.Instances[0].Deleting {
				t.Fatalf("删除状态或标记丢失：%+v %v", listed, err)
			}
		})
	}

	// 5. 非法分页与过长关键词报错。
	for _, bad := range []ListQuery{
		{Page: -1},
		{PageSize: -1},
		{PageSize: 101},
		{Query: strings.Repeat("测", 201)},
		{Status: "paused"},
		{Status: "Running"},
		{NodeID: strings.Repeat("n", MaxListNodeIDRunes+1)},
	} {
		if _, err := s.List(t.Context(), admin, bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("非法查询 %+v 应返回 ErrInvalid，实际 %v", bad, err)
		}
	}
}

func strconvItoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for n > 0 {
		i--
		digits[i] = byte('0' + n%10)
		n /= 10
	}
	return string(digits[i:])
}
