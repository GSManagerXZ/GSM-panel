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

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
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
	rows, err := restarted.List(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range rows {
		if r.ID == created.InstanceID && r.OperationID == created.ID && r.OperationStatus == opReview {
			found = true
		}
	}
	if !found {
		t.Fatal("重开实例列表无法定位原操作", rows)
	}
}

func TestCatalogRecoverConfirmedReceiptRechecksMembers(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	member, err := s.db.CreateUser("封禁成员", "test-password-2026", "user")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.db.BanUser(member.ID); err != nil {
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
