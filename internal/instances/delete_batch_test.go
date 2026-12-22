package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
)

// batchCapsNode 在克隆探测清单上补充原生删除与本地清理动作，供删除状态机派发。
type batchCapsNode struct {
	pb.NodeServiceClient
}

func (batchCapsNode) ListCapabilities(ctx context.Context, e *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	list, err := cloneCapsNode{}.ListCapabilities(ctx, e, opts...)
	if err != nil {
		return nil, err
	}
	for _, plugin := range list.GetPlugins() {
		if plugin.GetPluginId() == instancewire.Native {
			plugin.Actions = append(plugin.GetActions(),
				&pb.Action{Name: deleteNative}, &pb.Action{Name: purgeNative, Asynchronous: true})
		}
	}
	return list, nil
}

type batchFixture struct {
	s            *Service
	wire         *lifecycleWire
	gateway      Gateway
	rows         []Record
	snapshots    map[string]instancewire.Snapshot
	admin        Actor
	history      *audit.Store
	now          *time.Time
	purges       []string
	purgeTargets map[string]string
	dbPath       string
}

func newBatchFixture(t *testing.T, count int) batchFixture {
	t.Helper()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	clock := time.Date(2026, 3, 4, 23, 59, 59, 0, time.FixedZone("test", 8*60*60))
	if err = db.AddNode(t.Context(), store.Node{ID: "node", Name: "节点"}, clock); err != nil {
		t.Fatal(err)
	}
	const name, pass = "admin", "test-password-123"
	if err = db.CreateAdmin(name, pass); err != nil {
		t.Fatal(err)
	}
	u, token, err := db.Login(name, pass, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := db.InstanceSessionID(t.Context(), token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	admin := Actor{User: u, SessionID: sid, Recheck: func() error { _, err := db.Session(token); return err }}
	history, err := audit.Open(filepath.Join(t.TempDir(), "batch-audit.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	lw := &lifecycleWire{}
	s := New(db, lw, history, nil)
	s.now = func() time.Time { return clock }
	f := batchFixture{s: s, wire: lw, rows: make([]Record, count), admin: admin, history: history, now: &clock, dbPath: path,
		snapshots: map[string]instancewire.Snapshot{}, purgeTargets: map[string]string{}}
	for i := range f.rows {
		r := Record{ID: operationID(), NodeID: "node", NodeName: "节点", RemoteID: operationID(), Provider: instancewire.Native,
			Name: "实例" + string(rune('甲'+i)), Version: 1, Revision: 1, Mode: "pty", WorkDir: "/srv/instances/target-" + string(rune('a'+i))}
		f.rows[i] = r
		f.snapshots[r.RemoteID] = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "pty", Revision: 1, State: "stopped",
			Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": r.WorkDir}}
		if err := s.put(t.Context(), r); err != nil {
			t.Fatal(err)
		}
	}
	lw.call = func(action, key string, input map[string]any) (map[string]any, error) {
		switch action {
		case deleteNative:
			if str(input, "instanceId") == "" {
				t.Fatal("删除缺少目标实例", input)
			}
			return map[string]any{"instanceId": str(input, "instanceId"), "deleted": true}, nil
		case "instance.events.get":
			return map[string]any{"instanceId": str(input, "instanceId"), "events": defaultTestEventPolicy()}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": "node", "binding": cloneHostBinding(str(input, "path"))}, nil
		}
		return nil, errors.New("批量删除测试未实现节点动作 " + action)
	}
	lw.submit = func(action, key string, input map[string]any) (string, error) {
		if action != purgeNative {
			t.Fatal("批量删除测试只应提交本地清理", action)
		}
		f.purgeTargets[key] = str(input, "instanceId")
		return "purge-" + key, nil
	}
	lw.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != purgeNative {
			t.Fatal("批量删除测试只应查询本地清理任务", action)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: map[string]any{"instanceId": f.purgeTargets[key], "logFilesRemoved": float64(2), "journalDirectoriesRemoved": float64(1)}}, nil
	}
	f.gateway = cleanupGateway{lifecycleWire: lw, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: "node"}, &agentclient.Client{Node: batchCapsNode{}, Plugins: cloneCapsInventory{}, Invoke: cloneProbes(t)})
	}), get: func(_ context.Context, _, _, id string) (instancewire.Snapshot, error) {
		snap, ok := f.snapshots[id]
		if !ok {
			return instancewire.Snapshot{}, errors.New("批量删除测试缺少实例快照")
		}
		return snap, nil
	}}
	s.wire = f.gateway
	return f
}

func (f *batchFixture) advanceAll(t *testing.T, ctx context.Context, rounds int) {
	t.Helper()
	for range rounds {
		done := true
		for _, r := range f.rows {
			ops, err := f.s.operations(ctx, r.ID, true)
			if err != nil {
				t.Fatal(err)
			}
			for _, op := range ops {
				done = false
				if err := f.s.advanceOperation(ctx, op.ID, r.ID); err != nil {
					t.Fatal(err)
				}
			}
		}
		if done {
			return
		}
	}
}

func TestDeleteBatchPreviewConfirmAndCompleteLoop(t *testing.T) {
	f := newBatchFixture(t, 2)
	ctx := t.Context()
	ids := []string{f.rows[0].ID, f.rows[1].ID}
	a := f.admin

	// 缺少 thorough 直接拒绝。
	if _, err := f.s.PreviewDeleteBatch(ctx, a, DeleteBatchPreviewInput{InstanceIDs: ids}); !errors.Is(err, ErrInvalid) {
		t.Fatal("缺少 thorough 必须拒绝", err)
	}
	// 任一实例不存在整批 404。
	if _, err := f.s.PreviewDeleteBatch(ctx, a, DeleteBatchPreviewInput{InstanceIDs: append(slices.Clone(ids), operationID()), Thorough: ptrBool(false)}); !errors.Is(err, ErrNotFound) {
		t.Fatal("包含不存在实例必须整批拒绝", err)
	}
	preview, err := f.s.PreviewDeleteBatch(ctx, a, DeleteBatchPreviewInput{InstanceIDs: ids, Thorough: ptrBool(false)})
	if err != nil || !preview.CanConfirm || preview.Token == "" || preview.BlockedCount != 0 || preview.ReadyCount != 2 {
		t.Fatal(preview, err)
	}
	if !preview.NotBefore.After(*f.now) || len(preview.Items) != 2 || preview.Items[0].Blocked {
		t.Fatal(preview)
	}
	if preview.Items[0].DataScope != "保留游戏数据" || preview.Items[0].WillStopFirst {
		t.Fatal(preview.Items[0])
	}
	// 冷静期内拒绝。
	if _, err := f.s.DeleteInstanceBatch(ctx, a, DeleteBatchInput{RequestID: operationID(), Token: preview.Token}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "3 秒") {
		t.Fatal("冷静期未到必须拒绝", err)
	}
	// 预览是只读操作：不得产生审计或任务。
	if entries, err := f.history.List(ctx, 0, 0, 20); err != nil || len(entries) != 0 {
		t.Fatal("预览不得记审计", entries, err)
	}
	if tasks, err := f.s.db.ListTasks(ctx, a.User.ID, 0, 10); err != nil || len(tasks) != 0 {
		t.Fatal("预览不得建任务卡", tasks, err)
	}
	// 过了冷静期后，任一实例版本变化必须整批拒绝且零删除。
	*f.now = f.now.Add(3 * time.Second)
	mutated := f.rows[1]
	mutated.Version++
	if err := f.s.update(ctx, mutated); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.DeleteInstanceBatch(ctx, a, DeleteBatchInput{RequestID: operationID(), Token: preview.Token}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "重新预览") {
		t.Fatal("版本漂移必须冲突", err)
	}
	if ops, err := f.s.operations(ctx, "", true); err != nil || len(ops) != 0 {
		t.Fatal("冲突时不得创建任何删除操作", ops, err)
	}
	// 恢复后原令牌仍可用（未消费）。
	if err := f.s.update(ctx, f.rows[1]); err != nil {
		t.Fatal(err)
	}
	batchID := operationID()
	accepted, err := f.s.DeleteInstanceBatch(ctx, a, DeleteBatchInput{RequestID: batchID, Token: preview.Token})
	if err != nil || accepted.ID != batchID || accepted.Status != opPending || len(accepted.Items) != 2 {
		t.Fatal(accepted, err)
	}
	for _, item := range accepted.Items {
		if item.OperationID == "" || item.Status != opPending {
			t.Fatal(item)
		}
	}
	// 幂等重放返回原批次。
	replay, err := f.s.DeleteInstanceBatch(ctx, a, DeleteBatchInput{RequestID: batchID, Token: preview.Token})
	if err != nil || replay.ID != batchID || replay.Status != opPending {
		t.Fatal("同请求号应幂等返回原批次", replay, err)
	}
	// 令牌已消费：新请求号重用必须拒绝。
	if _, err := f.s.DeleteInstanceBatch(ctx, a, DeleteBatchInput{RequestID: operationID(), Token: preview.Token}); !errors.Is(err, ErrConflict) {
		t.Fatal("已消费令牌必须拒绝", err)
	}
	// 两个实例都标记 deleting。
	for _, r := range f.rows {
		r2, err := f.s.load(ctx, r.ID)
		if err != nil || !r2.Deleting {
			t.Fatal("受理后必须标记 deleting", r2, err)
		}
	}
	// 驱动删除状态机到终态并收口批次。
	f.advanceAll(t, ctx, 8)
	for _, r := range f.rows {
		if _, err := f.s.load(ctx, r.ID); !errors.Is(err, ErrNotFound) {
			t.Fatal("删除完成后实例记录应释放", err)
		}
	}
	if err := f.s.syncDeleteBatchTasks(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := f.s.InstanceDeleteBatch(ctx, a, batchID)
	if err != nil || view.Status != opCompleted || view.Thorough {
		t.Fatal(view, err)
	}
	for _, item := range view.Items {
		if item.Status != opCompleted {
			t.Fatal(item)
		}
	}
	if active, err := f.s.db.ActiveInstanceDeleteBatches(ctx); err != nil || len(active) != 0 {
		t.Fatal("批次应已收口", active, err)
	}
	tasks, err := f.s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || len(tasks) != 1 || tasks[0].Type != "instance.delete.batch" || tasks[0].Status != "succeeded" {
		t.Fatal("批次任务卡应唯一且成功", tasks, err)
	}
	entries, err := f.history.List(ctx, 0, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(entries, func(e audit.Entry) bool { return e.Operation == "deleteInstanceBatch" }) {
		t.Fatal("批量删除必须记业务审计", entries)
	}
	// 查询不再追加审计。
	before := len(entries)
	if _, err := f.s.InstanceDeleteBatch(ctx, a, batchID); err != nil {
		t.Fatal(err)
	}
	if after, err := f.history.List(ctx, 0, 0, 20); err != nil || len(after) != before {
		t.Fatal("查询不得记审计", after, err)
	}
}

func TestDeleteBatchThoroughPurgesAndBlockedDockerPreview(t *testing.T) {
	f := newBatchFixture(t, 2)
	ctx := t.Context()
	// 一个已启动过的 Docker 实例：保留数据模式必须给出友好阻塞。
	docker := f.rows[1]
	docker.ID, docker.Provider, docker.Mode, docker.WorkDir = operationID(), instancewire.Docker, "docker", "/srv/docker-target"
	if err := f.s.put(ctx, docker); err != nil {
		t.Fatal(err)
	}
	f.snapshots[docker.RemoteID] = instancewire.Snapshot{ID: docker.RemoteID, Name: docker.Name, Mode: "docker", Revision: 1, State: "stopped",
		RunID: operationID(), RunMode: "docker",
		Config: map[string]any{"mode": "docker", "image": "game:1", "mounts": []any{map[string]any{"source": "/srv/docker-target", "target": "/data"}}}}
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{f.rows[0].ID, docker.ID}, Thorough: ptrBool(false)})
	if err != nil {
		t.Fatal(err)
	}
	if preview.CanConfirm || preview.Token != "" || preview.BlockedCount != 1 || preview.ReadyCount != 1 {
		t.Fatal(preview)
	}
	blocked, found := slices.BinarySearchFunc(preview.Items, docker.ID, func(item DeleteBatchPreviewItem, id string) int { return strings.Compare(item.InstanceID, id) })
	if !found || !preview.Items[blocked].Blocked || !strings.Contains(preview.Items[blocked].Reason, "彻底删除") {
		t.Fatalf("docker 实例应被友好阻塞：%+v", preview.Items)
	}
	// 彻底删除后可确认并完成，含本地清理步骤。
	thorough, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{f.rows[0].ID}, Thorough: ptrBool(true)})
	if err != nil || !thorough.CanConfirm || thorough.Items[0].DataScope == "保留游戏数据" {
		t.Fatal(thorough, err)
	}
	*f.now = f.now.Add(3 * time.Second)
	accepted, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: operationID(), Token: thorough.Token})
	if err != nil {
		t.Fatal(err)
	}
	if !accepted.Thorough {
		t.Fatal(accepted)
	}
	f.advanceAll(t, ctx, 10)
	if _, err := f.s.load(ctx, f.rows[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if len(f.purgeTargets) != 1 {
		t.Fatal("彻底删除应执行本地清理", f.purgeTargets)
	}
	if err := f.s.syncDeleteBatchTasks(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := f.s.InstanceDeleteBatch(ctx, f.admin, accepted.ID)
	if err != nil || view.Status != opCompleted {
		t.Fatal(view, err)
	}
}

func TestDeleteBatchAuthorizationAndTokenBinding(t *testing.T) {
	f := newBatchFixture(t, 1)
	ctx := t.Context()
	ids := []string{f.rows[0].ID}
	const userName, password = "batch-user", "test-password-123"
	if _, err := f.s.db.CreateUser(userName, password, "user"); err != nil {
		t.Fatal(err)
	}
	u, token, err := f.s.db.Login(userName, password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := f.s.db.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	ordinary := Actor{User: u, SessionID: sid, Recheck: func() error { return f.s.db.CheckInstanceSession(ctx, sid, u.ID) }}
	if _, err := f.s.PreviewDeleteBatch(ctx, ordinary, DeleteBatchPreviewInput{InstanceIDs: ids, Thorough: ptrBool(false)}); !errors.Is(err, ErrForbidden) {
		t.Fatal("非超管预览必须拒绝", err)
	}
	if _, err := f.s.DeleteInstanceBatch(ctx, ordinary, DeleteBatchInput{RequestID: operationID(), Token: "x"}); !errors.Is(err, ErrForbidden) {
		t.Fatal("非超管确认必须拒绝", err)
	}
	if _, err := f.s.InstanceDeleteBatch(ctx, ordinary, operationID()); !errors.Is(err, ErrForbidden) {
		t.Fatal("非超管查询必须拒绝", err)
	}
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: ids, Thorough: ptrBool(false)})
	if err != nil {
		t.Fatal(err)
	}
	*f.now = f.now.Add(3 * time.Second)
	other := f.admin
	other.SessionID = "other-session"
	if _, err := f.s.DeleteInstanceBatch(ctx, other, DeleteBatchInput{RequestID: operationID(), Token: preview.Token}); !errors.Is(err, ErrConflict) {
		t.Fatal("其他会话不得使用令牌", err)
	}
	if _, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: operationID(), Token: "wrong-token"}); !errors.Is(err, ErrConflict) {
		t.Fatal("无效令牌必须拒绝", err)
	}
	if _, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: "not-a-uuid", Token: preview.Token}); !errors.Is(err, ErrInvalid) {
		t.Fatal("非 UUID 请求号必须拒绝", err)
	}
	// 原会话仍可确认（令牌未消费）。
	accepted, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: operationID(), Token: preview.Token})
	if err != nil {
		t.Fatal(err)
	}
	f.advanceAll(t, ctx, 8)
	if _, err := f.s.load(ctx, ids[0]); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	// 普通用户不得读取原批次。
	if _, err := f.s.InstanceDeleteBatch(ctx, ordinary, accepted.ID); !errors.Is(err, ErrForbidden) {
		t.Fatal("非超管不得读取原批次", err)
	}
}

func TestDeleteBatchTaskReleaseUnblocksInstances(t *testing.T) {
	f := newBatchFixture(t, 2)
	ctx := t.Context()
	ids := []string{f.rows[0].ID, f.rows[1].ID}
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: ids, Thorough: ptrBool(false)})
	if err != nil {
		t.Fatal(err)
	}
	*f.now = f.now.Add(3 * time.Second)
	batchID := operationID()
	if _, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: batchID, Token: preview.Token}); err != nil {
		t.Fatal(err)
	}
	card, err := f.s.db.SyncExternalTask(ctx, store.ExternalTaskUpdate{ExternalKey: "instance-delete-batch:" + batchID, OwnerID: f.admin.User.ID, TaskType: "instance.delete.batch", Status: "running"})
	if err != nil || !card.ReleaseSupported {
		t.Fatal("删除批次任务卡应支持管理员释放", card, err)
	}
	if _, _, changed, err := f.s.db.ReleaseTask(ctx, card.ID, "instance-delete-batch:"+batchID); err != nil || !changed {
		t.Fatal("管理员释放应成功", err, changed)
	}
	for _, r := range f.rows {
		r2, err := f.s.load(ctx, r.ID)
		if err != nil || r2.Deleting {
			t.Fatal("释放后必须解除 deleting 标志", r2, err)
		}
	}
	if active, err := f.s.db.ActiveInstanceDeleteBatches(ctx); err != nil || len(active) != 0 {
		t.Fatal("释放后批次应收口", active, err)
	}
	ops, err := f.s.operations(ctx, "", true)
	if err != nil || len(ops) != 0 {
		t.Fatal("未终态子删除操作应标失败", ops, err)
	}
	tasks, err := f.s.db.ListTasks(ctx, f.admin.User.ID, 0, 10)
	if err != nil || len(tasks) != 1 || tasks[0].Status != "interrupted" || !strings.Contains(tasks[0].Error, "仍可能执行") {
		t.Fatal("任务卡应中断并保留节点提示", tasks, err)
	}
}

func TestDeleteBatchConcurrentWriterKeepsReceipt(t *testing.T) {
	f := newBatchFixture(t, 1)
	ctx := t.Context()
	second, err := store.Open(f.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{f.rows[0].ID}, Thorough: ptrBool(false)})
	if err != nil {
		t.Fatal(err)
	}
	*f.now = f.now.Add(3 * time.Second)
	// 另一连接并发写入用户表；批次落库与其任务卡必须在同一 BEGIN IMMEDIATE 事务内原子完成。
	done := make(chan error, 1)
	go func() {
		done <- concurrentUserWrites(ctx, second, 12)
	}()
	accepted, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: operationID(), Token: preview.Token})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal("并发写入不得失败", err)
	}
	batch, err := f.s.db.InstanceDeleteBatch(ctx, accepted.ID)
	if err != nil || len(batch) == 0 {
		t.Fatal("并发写入下批次回执不能丢失", err)
	}
	ops, err := f.s.operations(ctx, f.rows[0].ID, true)
	if err != nil || len(ops) != 1 || ops[0].Action != "delete" {
		t.Fatal("并发写入下子删除操作不能丢失", ops, err)
	}
	tasks, err := f.s.db.ListTasks(ctx, f.admin.User.ID, 0, 10)
	if err != nil || len(tasks) != 1 {
		t.Fatal("一次批次仍只对应一条任务卡", tasks, err)
	}
}

func concurrentUserWrites(ctx context.Context, db *store.Store, rounds int) error {
	for i := range rounds {
		name := "并发用户" + string(rune('A'+i%26)) + string(rune('0'+i/26))
		if _, err := db.CreateUser(name, "concurrent-pass-123", "user"); err != nil && !strings.Contains(err.Error(), "已存在") {
			return err
		}
	}
	return nil
}

// ---------- B9：运行态漂移与预览阻塞 ----------

func TestDeleteBatchPreviewBlocksUnstableStates(t *testing.T) {
	f := newBatchFixture(t, 1)
	ctx := t.Context()
	r := f.rows[0]
	// 启动中的实例在预览阶段就阻塞：不签发必败的确认令牌。
	f.snapshots[r.RemoteID] = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "pty", Revision: 1, State: "starting",
		Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": r.WorkDir}}
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{r.ID}, Thorough: ptrBool(false)})
	if err != nil {
		t.Fatal(err)
	}
	if preview.CanConfirm || preview.Token != "" || preview.ReadyCount != 0 || preview.BlockedCount != 1 {
		t.Fatal("不稳定状态必须阻塞预览", preview)
	}
	if !preview.Items[0].Blocked || preview.Items[0].State != "starting" || len(preview.Items[0].Paths) != 0 {
		t.Fatal(preview.Items[0])
	}
	// 同一 runId 下 running → exited 也必须摘要漂移并拒绝确认。
	runID := operationID()
	running := instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "pty", Revision: 1, State: "running", RunID: runID, RunMode: "pty",
		Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": r.WorkDir}}
	f.snapshots[r.RemoteID] = running
	preview, err = f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{r.ID}, Thorough: ptrBool(false)})
	if err != nil || !preview.CanConfirm || !preview.Items[0].WillStopFirst {
		t.Fatal(preview, err)
	}
	*f.now = f.now.Add(3 * time.Second)
	exited := running
	exited.State = "exited"
	f.snapshots[r.RemoteID] = exited
	if _, err := f.s.DeleteInstanceBatch(ctx, f.admin, DeleteBatchInput{RequestID: operationID(), Token: preview.Token}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "重新预览") {
		t.Fatal("running→exited 的运行态漂移必须拒绝确认", err)
	}
	if ops, err := f.s.operations(ctx, "", true); err != nil || len(ops) != 0 {
		t.Fatal("漂移时不得创建任何删除操作", ops, err)
	}
}

// ---------- B12：paths 始终是数组 ----------

func TestDeleteBatchPreviewPathsAlwaysArray(t *testing.T) {
	f := newBatchFixture(t, 2)
	ctx := t.Context()
	// 一个已启动过的 Docker 实例走提前阻塞分支。
	docker := f.rows[1]
	docker.ID, docker.Provider, docker.Mode, docker.WorkDir = operationID(), instancewire.Docker, "docker", "/srv/docker-target"
	if err := f.s.put(ctx, docker); err != nil {
		t.Fatal(err)
	}
	f.snapshots[docker.RemoteID] = instancewire.Snapshot{ID: docker.RemoteID, Name: docker.Name, Mode: "docker", Revision: 1, State: "stopped",
		RunID: operationID(), RunMode: "docker",
		Config: map[string]any{"mode": "docker", "image": "game:1", "mounts": []any{map[string]any{"source": "/srv/docker-target", "target": "/data"}}}}
	preview, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{InstanceIDs: []string{f.rows[0].ID, docker.ID}, Thorough: ptrBool(false)})
	if err != nil || preview.CanConfirm {
		t.Fatal(preview, err)
	}
	data, err := json.Marshal(preview.Items)
	if err != nil {
		t.Fatal(err)
	}
	body := string(data)
	if strings.Contains(body, `"paths":null`) || strings.Count(body, `"paths":[]`) != 1 {
		t.Fatal("每项 paths 必须是非空数组或空数组，不得为 null", body)
	}
}

func ptrBool(v bool) *bool { return &v }
