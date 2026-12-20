package instances

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

type lifecycleWire struct {
	Gateway
	snap   instancewire.Snapshot
	getErr error
	call   func(action, key string, input map[string]any) (map[string]any, error)
	submit func(action, key string, input map[string]any) (string, error)
	task   func(action, key, id string) (instancewire.TaskResult, error)
}

func (w *lifecycleWire) Get(context.Context, string, string, string) (instancewire.Snapshot, error) {
	return w.snap, w.getErr
}
func (w *lifecycleWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"pty": {GracefulStop: true, ForceStop: true}}}, nil
}
func (w *lifecycleWire) Call(_ context.Context, _, _, action, key string, in map[string]any) (map[string]any, error) {
	return w.call(action, key, in)
}
func (w *lifecycleWire) Submit(_ context.Context, _, _, action, key string, in map[string]any) (string, error) {
	return w.submit(action, key, in)
}
func (w *lifecycleWire) Task(_ context.Context, _, _, action, key, id string) (instancewire.TaskResult, error) {
	return w.task(action, key, id)
}

func newLifecycle(t *testing.T) (*Service, *lifecycleWire, Record, *time.Time) {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	clock := time.Date(2026, 3, 4, 23, 59, 59, 0, time.FixedZone("test", 8*60*60))
	if err = db.AddNode(t.Context(), store.Node{ID: "node", Name: "节点"}, clock); err != nil {
		t.Fatal(err)
	}
	r := Record{ID: "instance", NodeID: "node", NodeName: "节点", RemoteID: operationID(), Provider: instancewire.Native, Name: "实例", Version: 1, Revision: 1, Mode: "pty", WorkDir: "/srv/instances/target"}
	w := &lifecycleWire{snap: instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, State: "stopped", Mode: "pty", Revision: 1}}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return clock }
	if err = s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	return s, w, r, &clock
}

func lifecycleAdmin(t *testing.T, s *Service) (Actor, string) {
	t.Helper()
	const name, pass = "admin", "test-password-123"
	if err := s.db.CreateAdmin(name, pass); err != nil {
		t.Fatal(err)
	}
	u, token, err := s.db.Login(name, pass, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := s.db.InstanceSessionID(t.Context(), token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	return Actor{User: u, SessionID: sid, Recheck: func() error { _, err := s.db.Session(token); return err }}, token
}

func TestLifecycleDeleteConfirmationAndReadOnlyAudit(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	ctx := t.Context()
	first, err := s.PreviewDelete(ctx, a, r.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if first.Thorough || len(first.Paths) != 1 || first.Paths[0].Remove || first.NotBefore.Sub(*now) != 3*time.Second {
		t.Fatal(first)
	}
	if _, err = s.Delete(ctx, a, r.ID, first.Token); !errors.Is(err, ErrConflict) {
		t.Fatal("未满三秒", err)
	}
	second, err := s.PreviewDelete(ctx, a, r.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	*now = now.Add(3 * time.Second)
	if _, err = s.Delete(ctx, a, r.ID, first.Token); !errors.Is(err, ErrConflict) {
		t.Fatal("重开后旧令牌仍可用", err)
	}
	w.snap.Revision++
	if _, err = s.Delete(ctx, a, r.ID, second.Token); !errors.Is(err, ErrConflict) {
		t.Fatal("节点定义版本变更不应确认", err)
	}
	third, err := s.PreviewDelete(ctx, a, r.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	*now = now.Add(3 * time.Second)
	other := a
	other.SessionID = "other-session"
	if _, err = s.Delete(ctx, other, r.ID, third.Token); !errors.Is(err, ErrConflict) {
		t.Fatal("其他会话复用", err)
	}
	v, err := s.Delete(ctx, a, r.ID, third.Token)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Steps) != 2 || v.Steps[0].Action != deleteNative || v.Steps[1].Status != stepPreserved {
		t.Fatal(v)
	}
	if _, err = s.Operation(ctx, a, v.ID); err != nil {
		t.Fatal(err)
	}
	list, err := history.List(ctx, 0, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Operation != "deleteInstance" || !strings.Contains(list[0].OperationLabel, r.Name) {
		t.Fatal("仅持久删除意图应审计", list)
	}
}

func TestLifecycleExpiryDeadlineRenewalAndMaintenance(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	ctx := t.Context()
	end := now.Add(time.Second)
	r.ExpiresAt = &end
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := s.scheduleExpiry(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	ops, _ := s.operations(ctx, r.ID, true)
	if len(ops) != 0 {
		t.Fatal("提前停机")
	}
	*now = end
	if err := s.scheduleExpiry(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	ops, err := s.operations(ctx, r.ID, true)
	if err != nil || len(ops) != 1 {
		t.Fatal(ops, err)
	}
	id := ops[0].ID
	w.getErr = store.ErrNodeMaintenance
	if err = s.advanceOperation(ctx, id, r.ID); err != nil {
		t.Fatal(err)
	}
	op, err := s.readOperation(ctx, id)
	if err != nil || op.Status != opPending || !strings.Contains(op.Message, "维护") {
		t.Fatal(op, err)
	}
	later := now.Add(2 * time.Hour)
	r.ExpiresAt = &later
	r.Version++
	if err = s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	w.getErr = nil
	w.snap.State = "running"
	w.snap.RunID = operationID()
	w.snap.RunMode = "pty"
	if err = s.advanceOperation(ctx, id, r.ID); err != nil {
		t.Fatal(err)
	}
	op, err = s.readOperation(ctx, id)
	if err != nil || op.Status != opFailed {
		t.Fatal("续期后旧意图没有撤销", op, err)
	}
	if deletionDue(r, later.AddDate(0, 0, 8)) {
		t.Fatal("默认不删")
	}
	r.AutoDelete = true
	if deletionDue(r, later.UTC().AddDate(0, 0, 7).Add(-time.Nanosecond)) || !deletionDue(r, later.UTC().AddDate(0, 0, 7)) {
		t.Fatal("默认延迟应从截止时刻按UTC计7天")
	}
	r.DeleteAfterDays = 3
	if deletionDue(r, later.UTC().AddDate(0, 0, 3).Add(-time.Nanosecond)) || !deletionDue(r, later.UTC().AddDate(0, 0, 3)) {
		t.Fatal("自定延迟未应用")
	}
}

func TestLifecycleAutomaticDeleteAtDaySevenAndRecovery(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	ctx := t.Context()
	deadline := *now
	r.AutoDelete, r.ExpiresAt = true, &deadline
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := s.scheduleExpiry(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	ops, err := s.operations(ctx, r.ID, true)
	if err != nil || len(ops) != 1 {
		t.Fatal(ops, err)
	}
	w.getErr = store.ErrNodeMaintenance
	if err = s.advanceOperation(ctx, ops[0].ID, r.ID); err != nil {
		t.Fatal(err)
	}
	w.getErr = nil
	w.snap.State, w.snap.RunID, w.snap.RunMode = "running", operationID(), "pty"
	run := w.snap.RunID
	w.submit = func(action, key string, in map[string]any) (string, error) {
		if action != nativeStopAction || str(in, "runId") != run {
			t.Fatal(action, in)
		}
		return "expiry-task", nil
	}
	if err = s.advanceOperation(ctx, ops[0].ID, r.ID); err != nil {
		t.Fatal(err)
	}
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if id != "expiry-task" {
			t.Fatal(id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: stopReply(r, run, "exited")}, nil
	}
	w.snap.State = "exited"
	for range 2 {
		if err = s.advanceOperation(ctx, ops[0].ID, r.ID); err != nil {
			t.Fatal(err)
		}
	}
	*now = deadline.UTC().AddDate(0, 0, 7).Add(-time.Nanosecond)
	if err = s.scheduleExpiry(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	ops, err = s.operations(ctx, r.ID, true)
	if err != nil || len(ops) != 0 {
		t.Fatal(ops, err)
	}
	*now = now.Add(time.Nanosecond)
	if err = s.scheduleExpiry(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	ops, err = s.operations(ctx, r.ID, true)
	if err != nil || len(ops) != 1 || ops[0].Action != "delete" || !ops[0].Automatic || !ops[0].Thorough || ops[0].Steps[1].Action != purgeNative {
		t.Fatal(ops, err)
	}
}

func TestLifecycleReconcileLostTaskWithoutReplayOrNewGeneration(t *testing.T) {
	s, w, r, _ := newLifecycle(t)
	ctx := t.Context()
	a, _ := lifecycleAdmin(t, s)
	w.snap.State, w.snap.RunID, w.snap.RunMode = "running", operationID(), "pty"
	v, err := s.Power(ctx, a, r.ID, "restart")
	if err != nil {
		t.Fatal(err)
	}
	var originalKey string
	var submissions int
	w.submit = func(action, key string, in map[string]any) (string, error) {
		submissions++
		originalKey = key
		if action != nativeStopAction || str(in, "runId") != w.snap.RunID {
			t.Fatal(action, in)
		}
		// 意图和原编号在 Agent 收到调用时已经持久化。
		persisted, e := s.readOperation(ctx, v.ID)
		if e != nil || persisted.Steps[0].Status != opReview || persisted.Steps[0].RequestID != key {
			t.Fatal(persisted, e)
		}
		return "", status.Error(codes.Unavailable, "transport disconnected")
	}
	if err = s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	fresh := New(s.db, w, nil, nil)
	fresh.now = s.now
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != nativeStopAction || key != originalKey || id != "" {
			t.Fatal(action, key, id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: "original-task", Result: stopReply(r, w.snap.RunID, "exited")}, nil
	}
	if err = fresh.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	w.snap.State = "stopped"
	w.snap.RunID = operationID()
	if err = fresh.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	op, err := fresh.readOperation(ctx, v.ID)
	if err != nil || submissions != 1 || op.Steps[0].TaskID != "original-task" || op.Status != opFailed {
		t.Fatal(op, submissions, err)
	}
}

func TestManualPowerReleasesWhenBootLostOriginalGeneration(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	ctx := t.Context()
	w.snap.State, w.snap.RunID, w.snap.RunMode = "running", operationID(), "pty"
	v, err := s.Power(ctx, a, r.ID, "restart")
	if err != nil {
		t.Fatal(err)
	}
	var submissions int
	w.submit = func(action, key string, input map[string]any) (string, error) {
		submissions++
		if action != nativeStopAction || key != v.Steps[0].RequestID {
			t.Fatal("禁止补发重启的下一步", action, key)
		}
		return "", status.Error(codes.Unavailable, "发送后断开")
	}
	step := func(phase string) OperationView {
		t.Helper()
		if err := s.advanceOperation(ctx, v.ID, r.ID); err != nil {
			t.Fatal(err)
		}
		got, err := s.Operation(ctx, a, v.ID)
		if err != nil || got.Status != phase {
			t.Fatal(got, err, phase)
		}
		return got
	}
	step(opRunning)
	legacy, err := s.readOperation(ctx, v.ID)
	if err != nil {
		t.Fatal(err)
	}
	legacy.Status, legacy.Steps[0].Status = opReview, opReview
	if err := s.writeOperation(ctx, &legacy, false); err != nil {
		t.Fatal(err)
	}
	w.getErr = status.Error(codes.Unavailable, "节点断电")
	if view, err := s.Detail(ctx, a, r.ID); err != nil || view.State != "unknown" || view.OperationStatus != opRunning {
		t.Fatal("普通旧电源待核查不应叠加在线故障告警", view, err)
	}
	w.task = func(_, key, _ string) (instancewire.TaskResult, error) {
		if key != v.Steps[0].RequestID {
			t.Fatal("只核对原编号", key)
		}
		if w.getErr != nil {
			return instancewire.TaskResult{}, w.getErr
		}
		return instancewire.TaskResult{}, status.Error(codes.NotFound, "节点已重启，无原任务")
	}
	step(opRunning)
	*now = now.Add(2 * time.Minute)
	w.getErr, w.snap.State, w.snap.RunID, w.snap.RunMode = nil, "stopped", "", ""
	if got := step(opFailed); got.Steps[1].Status != opPending || submissions != 1 {
		t.Fatal(got, submissions)
	}
	if next, err := s.Power(ctx, a, r.ID, "start"); err != nil || next.ID == v.ID {
		t.Fatal("原操作不应继续占用", next, err)
	}
}

func TestLifecycleForceDoesNotWaitForTaskPoll(t *testing.T) {
	t.Run("原生单实例", func(t *testing.T) { checkForceDuringPoll(t, false, false) })
	t.Run("Docker镜像锁忙单实例", func(t *testing.T) { checkForceDuringPoll(t, true, false) })
	t.Run("Docker镜像锁忙批量", func(t *testing.T) { checkForceDuringPoll(t, true, true) })
}

func checkForceDuringPoll(t *testing.T, docker, batch bool) {
	s, w, r, _ := newLifecycle(t)
	ctx := t.Context()
	a, _ := lifecycleAdmin(t, s)
	if docker {
		r.ID, r.Provider, r.Mode = operationID(), instancewire.Docker, "docker"
		if err := s.put(ctx, r); err != nil {
			t.Fatal(err)
		}
		schema, err := structpb.NewStruct(map[string]any{"properties": map[string]any{"config": map[string]any{"properties": map[string]any{"mode": map[string]any{"enum": []any{"docker"}}}}}})
		if err != nil {
			t.Fatal(err)
		}
		node := dockerDeleteCapsNode{actions: []*pb.Action{
			{Name: "instance.get"}, {Name: "instance.list"}, {Name: "instance.save", InputSchema: schema}, {Name: "image.list"},
			{Name: startAction, Asynchronous: true}, {Name: directStopAction, Asynchronous: true}, {Name: forceAction},
		}}
		images := cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			if req.GetAction() != "image.list" {
				return nil, errors.New("错误探测动作")
			}
			if w.snap.State == "stopping" {
				return nil, status.Error(codes.Unavailable, "容器插件正在核对另一项操作，请稍后查询")
			}
			out, err := structpb.NewStruct(map[string]any{"images": []any{}})
			return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: out}, err
		})
		s.wire = cleanupGateway{lifecycleWire: w, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
			return fn(store.Node{ID: r.NodeID}, &agentclient.Client{Node: node, Invoke: images})
		})}
	}
	w.snap.State, w.snap.RunID, w.snap.RunMode, w.snap.Mode = "running", operationID(), r.Mode, r.Mode
	oldRun := w.snap.RunID
	v, err := s.Power(ctx, a, r.ID, "restart")
	if err != nil {
		t.Fatal(err)
	}
	w.submit = func(action, key string, in map[string]any) (string, error) {
		if action != stopAction(r.Provider) || str(in, "runId") != oldRun {
			t.Fatal(action, in)
		}
		return "original-stop", nil
	}
	if err = s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	w.snap.State = "stopping"
	if view, err := s.Detail(ctx, a, r.ID); err != nil || !view.ForceStop || view.State != "stopping" || view.RunID != oldRun {
		t.Fatal("停止中的原代次应提供立即终止", view, err)
	}
	w.snap.RunID = operationID()
	if _, err := s.Power(ctx, a, r.ID, "forceStop"); !errors.Is(err, ErrConflict) {
		t.Fatal("不得强停另一代次", err)
	}
	w.snap.RunID = oldRun
	entered, release := make(chan struct{}), make(chan struct{})
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if id != "original-stop" {
			return instancewire.TaskResult{}, errors.New("错误任务")
		}
		close(entered)
		<-release
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: stopReply(r, oldRun, "forced")}, nil
	}
	done := make(chan error, 1)
	go func() { done <- s.advanceOperation(ctx, v.ID, r.ID) }()
	<-entered
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action != forceAction || str(in, "runId") != oldRun {
			return nil, errors.New("错误目标")
		}
		return map[string]any{"accepted": true}, nil
	}
	type response struct {
		view OperationView
		err  error
	}
	forced := make(chan response, 1)
	go func() {
		if !batch {
			f, e := s.Power(ctx, a, r.ID, "forceStop")
			forced <- response{f, e}
			return
		}
		if _, err := s.BatchPower(ctx, a, PowerBatchInput{RequestID: operationID(), InstanceIDs: []string{r.ID}, Action: "forceStop"}); err != nil {
			forced <- response{err: err}
			return
		}
		ops, err := s.operations(ctx, r.ID, true)
		for _, op := range ops {
			if op.Action != "forceStop" {
				continue
			}
			if err = s.advanceOperation(ctx, op.ID, r.ID); err != nil {
				break
			}
			f, e := s.Operation(ctx, a, op.ID)
			forced <- response{f, e}
			return
		}
		forced <- response{err: errors.Join(err, errors.New("未找到可派发的批次强停操作"))}
	}()
	var fv OperationView
	select {
	case f := <-forced:
		close(release)
		if f.err != nil || f.view.Status != opRunning {
			t.Fatal(f)
		}
		fv = f.view
	case <-time.After(time.Second):
		close(release)
		<-forced
		<-done
		t.Fatal("立即终止被原任务查询阻塞")
	}
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	w.snap.State = "exited"
	if err = s.advanceOperation(ctx, fv.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	if err = s.advanceOperation(ctx, fv.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	if err = s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	f, _ := s.readOperation(ctx, fv.ID)
	p, _ := s.readOperation(ctx, v.ID)
	if f.Status != opCompleted || p.Status != opFailed || p.StopMode != "forced" {
		t.Fatal(f, p)
	}
}

func TestLifecycleRevokedSessionDiscardsPendingStart(t *testing.T) {
	s, _, r, _ := newLifecycle(t)
	ctx := t.Context()
	a, token := lifecycleAdmin(t, s)
	v, err := s.Power(ctx, a, r.ID, "start")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.db.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	if err = s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	op, err := s.readOperation(ctx, v.ID)
	if err != nil || op.Status != opFailed || !strings.Contains(op.Message, "会话") {
		t.Fatal(op, err)
	}
}

func TestLifecycleDirectoryIdentityAndAtomicDeletion(t *testing.T) {
	s, _, r, _ := newLifecycle(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	binding := map[string]any{"hostPath": `\\?\C:\games\instance`, "filePath": "/instance", "generation": "scope1", "canRemove": true, "proof": map[string]any{"identity": "volume:object", "birth": "birth"}}
	d := Directory{Path: `C:\GAMES\instance`, Binding: binding, Owned: true}
	if !validBinding(d) || !directoryShared(d, []Directory{{Path: `c:\games\instance\share`}}) || !directoryShared(d, []Directory{{Path: `c:\other\alias`, Binding: binding}}) || directoryShared(d, []Directory{{Path: `c:\games\instance-other`}}) {
		t.Fatal("必须按物理身份和路径边界识别共享，而非简单前缀")
	}
	op := s.newOperation(Actor{}, r, "delete", true)
	op.Thorough = true
	def := addStep(&op, deleteNative, "")
	rm := addStep(&op, removeBound, d.Path)
	op.Bindings = map[int]map[string]any{rm: binding}
	resp := map[string]any{"nodeId": r.NodeID, "expected": binding, "removed": float64(1)}
	if !receivedStep(op, rm, resp) {
		t.Fatal("原目录回执应验证成功")
	}
	compactID := op
	compactID.NodeID = "00000000000040008000000000000001"
	resp["nodeId"] = "00000000-0000-4000-8000-000000000001"
	if !receivedStep(compactID, rm, resp) {
		t.Fatal("同一个节点的 UUID 格式不同不应拒绝原目录回执")
	}
	resp["nodeId"] = "00000000-0000-4000-8000-000000000002"
	if receivedStep(compactID, rm, resp) {
		t.Fatal("不得接受另一节点的回执")
	}
	resp["nodeId"] = r.NodeID
	wrong := map[string]any{"hostPath": binding["hostPath"], "filePath": binding["filePath"], "generation": "replaced-root", "canRemove": true, "proof": binding["proof"]}
	resp["expected"] = wrong
	if receivedStep(op, rm, resp) {
		t.Fatal("同名但授权换根不能当作删除原对象")
	}
	op.Steps[def].Status = opCompleted
	op.Steps[rm].Status = opRunning
	r.Deleting = true
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := s.enqueueOperation(ctx, &op); err != nil {
		t.Fatal(err)
	}
	if err := s.applyPolled(ctx, op, rm, instancewire.TaskResult{State: "failed"}, powerUnobserved); err != nil {
		t.Fatal(err)
	}
	partial, err := s.readOperation(ctx, op.ID)
	if err != nil || partial.Status != opReview || !partial.Frozen {
		t.Fatal(partial, err)
	}
	if _, err = s.load(ctx, r.ID); err != nil {
		t.Fatal("半途失败不得解除实例关系", err)
	}
	if err = s.advanceOperation(ctx, op.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	audited, e := history.List(ctx, 0, 0, 20)
	if e != nil || len(audited) != 2 || audited[0].Operation != "deleteInstance" || audited[0].Outcome != opReview {
		t.Fatal(audited, e)
	}
	// 模拟所有同一清单均拿到可信回执后，只有事务同时改终态并删除原归属。
	partial.Steps[rm].Status = opCompleted
	partial.Status = opRunning
	partial.Frozen = false
	if err = s.writeOperation(ctx, &partial, false); err != nil {
		t.Fatal(err)
	}
	if err = s.advanceOperation(ctx, op.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = s.load(ctx, r.ID); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	finished, err := s.readOperation(ctx, op.ID)
	if err != nil || finished.Status != opCompleted {
		t.Fatal(finished, err)
	}
}

func TestLifecycleDockerKeepExplicitRejectionPreservesAndUnlocks(t *testing.T) {
	s, _, r, _ := newLifecycle(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	r.ID, r.Provider, r.Deleting = "docker-instance", instancewire.Docker, true
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	op := s.newOperation(Actor{}, r, "delete", false)
	i := addStep(&op, deleteDockerKeep, "")
	op.Steps[i].Status = opRunning
	if err := s.enqueueOperation(ctx, &op); err != nil {
		t.Fatal(err)
	}
	if err := s.applyPolled(ctx, op, i, instancewire.TaskResult{State: "failed", Message: dockerKeepRejected}, powerUnobserved); err != nil {
		t.Fatal(err)
	}
	failed, err := s.readOperation(ctx, op.ID)
	if err != nil || failed.Status != opFailed || !strings.Contains(failed.Message, "可写层") {
		t.Fatal(failed, err)
	}
	kept, err := s.load(ctx, r.ID)
	if err != nil || kept.Deleting {
		t.Fatal("节点明确未删除，允许管理员重新选择模式", kept, err)
	}
	audited, e := history.List(ctx, 0, 0, 20)
	if e != nil || len(audited) != 2 || audited[0].Operation != "deleteInstance" || audited[0].Outcome != opFailed {
		t.Fatal(audited, e)
	}
}

func stopReply(r Record, run, mode string) map[string]any {
	return map[string]any{"instanceId": r.RemoteID, "name": r.Name, "config": map[string]any{"mode": r.Mode}, "revision": float64(r.Revision), "state": "exited", "run": map[string]any{"state": "exited", "mode": r.Mode, "runId": run}, "stopMode": mode}
}
