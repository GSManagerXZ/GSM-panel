package instances

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type powerBatchWire struct {
	*lifecycleWire
	snapshots map[string]instancewire.Snapshot
}

func (w powerBatchWire) Get(_ context.Context, _, _, id string) (instancewire.Snapshot, error) {
	return w.snapshots[id], nil
}

func powerBatchFixture(t *testing.T, count int) (*Service, powerBatchWire, []Record) {
	t.Helper()
	s, w, row, now := newLifecycle(t)
	other := store.Node{ID: "other-node", Name: "节点乙"}
	if err := s.db.AddNode(t.Context(), other, *now); err != nil {
		t.Fatal(err)
	}
	wire := powerBatchWire{w, make(map[string]instancewire.Snapshot)}
	s.wire = wire
	rows := make([]Record, count)
	for i := range rows {
		r := row
		r.ID, r.RemoteID, r.StopInput = operationID(), operationID(), "stop"
		if i%2 != 0 {
			r.NodeID, r.NodeName = other.ID, other.Name
		}
		rows[i] = r
		wire.snapshots[r.RemoteID] = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: r.Mode, Revision: r.Revision, State: "running", RunMode: "pty", RunID: operationID()}
		if err := s.put(t.Context(), r); err != nil {
			t.Fatal(err)
		}
	}
	return s, wire, rows
}

func TestPowerBatchOneTaskAndRecovery(t *testing.T) {
	ctx := t.Context()
	s, wire, rows := powerBatchFixture(t, 3)
	a, _ := lifecycleAdmin(t, s)
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	invalid := wire.snapshots[rows[2].RemoteID]
	invalid.State = "stopped"
	wire.snapshots[invalid.ID] = invalid
	in := PowerBatchInput{RequestID: operationID(), InstanceIDs: []string{rows[0].ID, rows[1].ID, rows[2].ID}, Action: "stop"}
	accepted, err := s.BatchPower(ctx, a, in)
	if err != nil || accepted.ID != in.RequestID || accepted.Status != opRunning || len(accepted.Items) != 3 {
		t.Fatal(accepted, err)
	}
	checkTask := func(want string) store.Task {
		t.Helper()
		tasks, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
		if err != nil || len(tasks) != 1 || tasks[0].Type != "instance.stop.batch" || tasks[0].Status != want || !strings.Contains(tasks[0].Message, in.RequestID) {
			t.Fatal(tasks, err)
		}
		return tasks[0]
	}
	card := checkTask("running")
	in.InstanceIDs[0], in.InstanceIDs[2] = in.InstanceIDs[2], in.InstanceIDs[0]
	if out, err := s.BatchPower(ctx, a, in); err != nil || out.ID != accepted.ID {
		t.Fatal("原请求应按目标集合去重", out, err)
	}
	changed := in
	changed.Action = "restart"
	if _, err := s.BatchPower(ctx, a, changed); !errors.Is(err, ErrConflict) {
		t.Fatal("不能用原请求号换动作", err)
	}

	keys := make(map[string]string)
	wire.submit = func(action, key string, input map[string]any) (string, error) {
		id := str(input, "instanceId")
		if action != nativeStopAction || str(input, "runId") != wire.snapshots[id].RunID || str(input, "stopInput") != "stop\r" || keys[id] != "" {
			t.Fatal("重复派发或原代次参数错误", action, input)
		}
		keys[id] = key
		if id == rows[1].RemoteID {
			return "", status.Error(codes.Unavailable, "回包中断")
		}
		return "task-one", nil
	}
	for _, r := range rows {
		s.reconcileInstance(ctx, r.ID)
	}
	if len(keys) != 2 {
		t.Fatal(keys)
	}

	// 模拟面板进程重建，未知回执只能沿用原请求键继续查询。
	s = New(s.db, wire, history, nil)
	wire.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != nativeStopAction {
			t.Fatal(action)
		}
		if key == keys[rows[1].RemoteID] && id == "" {
			return instancewire.TaskResult{State: "unknown"}, nil
		}
		if key != keys[rows[0].RemoteID] || id != "task-one" {
			t.Fatal("查询了非原任务", key, id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: stopReply(rows[0], wire.snapshots[rows[0].RemoteID].RunID, "exited")}, nil
	}
	for range 2 {
		for _, r := range rows {
			s.reconcileInstance(ctx, r.ID)
		}
	}
	if err := s.syncPowerBatchTasks(ctx); err != nil {
		t.Fatal(err)
	}
	if updated := checkTask("running"); updated.ID != card.ID || !strings.Contains(updated.Message, "完成 1，失败 1，待核查 0，等待 0，运行中 1") {
		t.Fatal(updated)
	}
	wire.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != nativeStopAction || key != keys[rows[1].RemoteID] || id != "" {
			t.Fatal("未查询原不明请求", action, key, id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: "task-two", Result: stopReply(rows[1], wire.snapshots[rows[1].RemoteID].RunID, "exited")}, nil
	}
	for range 2 {
		s.reconcileInstance(ctx, rows[1].ID)
	}
	if err := s.syncPowerBatchTasks(ctx); err != nil {
		t.Fatal(err)
	}
	if updated := checkTask("failed"); updated.ID != card.ID || !strings.Contains(updated.Message, "完成 2，失败 1，待核查 0") {
		t.Fatal(updated)
	}
	got, err := s.InstancePowerBatch(ctx, a, accepted.ID)
	if err != nil || got.Status != opFailed {
		t.Fatal(got, err)
	}
	for _, item := range got.Items {
		if item.InstanceID == rows[2].ID && item.Status != opFailed || item.InstanceID != rows[2].ID && item.Status != opCompleted {
			t.Fatal(item)
		}
	}
	if active, err := s.db.ActiveInstancePowerBatches(ctx); err != nil || len(active) != 0 {
		t.Fatal(active, err)
	}
	audits, err := history.List(ctx, 0, 0, 20)
	if err != nil || len(audits) != 4 {
		t.Fatal("仅已受理实例的提交及完成应审计", audits, err)
	}
	for _, entry := range audits {
		detail, err := history.Get(ctx, entry.ID, a.User.ID)
		if err != nil || detail.Operation != "stopInstance" || detail.UserID != a.User.ID || !strings.HasSuffix(detail.TargetID, "/"+accepted.ID) {
			t.Fatal(detail, err)
		}
	}
}

func TestPowerBatchAuthorizationAndGeneration(t *testing.T) {
	ctx := t.Context()
	s, wire, rows := powerBatchFixture(t, 2)
	admin, _ := lifecycleAdmin(t, s)
	const userName, password = "batch-user", "test-password-123"
	if _, err := s.db.CreateUser(userName, password, "user"); err != nil {
		t.Fatal(err)
	}
	u, token, err := s.db.Login(userName, password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := s.db.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	a := Actor{User: u, SessionID: sid, Recheck: func() error { return s.db.CheckInstanceSession(ctx, sid, u.ID) }}
	for _, r := range rows[:1] {
		r.MemberIDs = []int64{u.ID}
		if err := s.update(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	in := PowerBatchInput{RequestID: operationID(), InstanceIDs: []string{rows[0].ID, rows[1].ID}, Action: "restart"}
	if _, err := s.BatchPower(ctx, a, in); !errors.Is(err, ErrNotFound) {
		t.Fatal("任一实例未授权，应整批拒绝", err)
	}
	if tasks, err := s.db.ListTasks(ctx, a.User.ID, 0, 10); err != nil || len(tasks) != 0 {
		t.Fatal(tasks, err)
	}
	rows[1].MemberIDs = []int64{u.ID}
	if err := s.update(ctx, rows[1]); err != nil {
		t.Fatal(err)
	}
	out, err := s.BatchPower(ctx, a, in)
	if err != nil || out.Status != opPending {
		t.Fatal(out, err)
	}
	rows[1].MemberIDs = nil
	rows[1].Version++
	if err := s.update(ctx, rows[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InstancePowerBatch(ctx, a, in.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatal("撤权后不能用批次编号读原结果", err)
	}
	if _, err := s.BatchPower(ctx, a, in); !errors.Is(err, ErrNotFound) {
		t.Fatal("撤权后不能通过重复提交读原结果", err)
	}
	p := wire.snapshots[rows[0].RemoteID]
	p.RunID = operationID()
	wire.snapshots[p.ID] = p
	wire.submit = func(string, string, map[string]any) (string, error) {
		t.Fatal("已换代或撤权，不能向节点派发任何重启步骤")
		return "", nil
	}
	for _, r := range rows {
		s.reconcileInstance(ctx, r.ID)
	}
	out, err = s.InstancePowerBatch(ctx, admin, in.RequestID)
	if err != nil || out.Status != opFailed || out.Items[0].Status != opFailed || out.Items[1].Status != opFailed {
		t.Fatal(out, err)
	}
}

func TestPowerBatchForceStopPrioritizesOriginalGeneration(t *testing.T) {
	ctx := t.Context()
	s, wire, rows := powerBatchFixture(t, 2)
	a, _ := lifecycleAdmin(t, s)
	for _, r := range rows {
		p := wire.snapshots[r.RemoteID]
		p.State = "stopping"
		wire.snapshots[p.ID] = p
		op := s.newOperation(a, r, "stop", false)
		bindPower(&op, r, p)
		slot := addStep(&op, nativeStopAction, "")
		op.Status, op.Steps[slot].Status = opRunning, opRunning
		if err := s.writeOperation(ctx, &op, true); err != nil {
			t.Fatal(err)
		}
	}
	in := PowerBatchInput{RequestID: operationID(), InstanceIDs: []string{rows[0].ID, rows[1].ID}, Action: "forceStop"}
	out, err := s.BatchPower(ctx, a, in)
	if err != nil || out.Status != opPending {
		t.Fatal(out, err)
	}
	p := wire.snapshots[rows[1].RemoteID]
	p.RunID = operationID()
	wire.snapshots[p.ID] = p
	called := false
	wire.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if called || action != forceAction || str(input, "instanceId") != rows[0].RemoteID || str(input, "runId") != wire.snapshots[rows[0].RemoteID].RunID {
			t.Fatal("只允许强停同一个正在等待的原代次", action, input)
		}
		called = true
		return map[string]any{"accepted": true}, nil
	}
	wire.task = func(_, _, _ string) (instancewire.TaskResult, error) {
		if !called {
			t.Fatal("不应先等待原停止操作的轮询")
		}
		return instancewire.TaskResult{State: "running"}, nil
	}
	for _, r := range rows {
		s.reconcileInstance(ctx, r.ID)
	}
	out, err = s.InstancePowerBatch(ctx, a, in.RequestID)
	if err != nil || out.Status != opRunning || !called {
		t.Fatal(out, err)
	}
	for _, item := range out.Items {
		if item.InstanceID == rows[1].ID && item.Status != opFailed || item.InstanceID == rows[0].ID && item.Status != opRunning {
			t.Fatal(item)
		}
	}
}

func TestPowerBatchAtomicStorage(t *testing.T) {
	ctx := t.Context()
	s, _, rows := powerBatchFixture(t, 1)
	a, _ := lifecycleAdmin(t, s)
	id := operationID()
	op := store.InstancePowerBatchOperation{ID: operationID(), NodeID: rows[0].NodeID, InstanceID: rows[0].ID, Data: []byte(`{}`)}
	missing := op
	missing.ID, missing.InstanceID = operationID(), operationID()
	task := store.ExternalTaskUpdate{ExternalKey: "instance-power-batch:" + id, OwnerID: a.User.ID, TaskType: "instance.start.batch", Status: "queued"}
	if err := s.db.CreateInstancePowerBatch(ctx, id, []byte(`{}`), []store.InstancePowerBatchOperation{op, missing}, false, task); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("目标已被移除时应回退整个事务", err)
	}
	if _, err := s.db.InstancePowerBatch(ctx, id); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if _, err := s.db.InstanceOperation(ctx, op.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if tasks, err := s.db.ListTasks(ctx, a.User.ID, 0, 10); err != nil || len(tasks) != 0 {
		t.Fatal(tasks, err)
	}
}
