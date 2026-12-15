package instances

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
)

type scheduleTestGateway struct {
	Gateway
	caps     instancewire.Caps
	snapshot instancewire.Snapshot
	submit   func(string, string, map[string]any) (string, error)
	task     func(string, string, string, string, string) (instancewire.TaskResult, error)
}

func (w *scheduleTestGateway) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return w.caps, nil
}
func (w *scheduleTestGateway) Get(context.Context, string, string, string) (instancewire.Snapshot, error) {
	return w.snapshot, nil
}
func (w *scheduleTestGateway) Submit(_ context.Context, _, plugin, action, requestID string, input map[string]any) (string, error) {
	if w.submit != nil {
		return w.submit(action, requestID, input)
	}
	return "task-" + requestID, nil
}
func (w *scheduleTestGateway) Task(_ context.Context, _ string, plugin, action, requestID, taskID string) (instancewire.TaskResult, error) {
	if w.task != nil {
		return w.task(plugin, action, requestID, taskID, "")
	}
	return instancewire.TaskResult{TaskID: taskID, State: "unknown"}, nil
}

func scheduleServiceFixture(t *testing.T, mode string, snap instancewire.Snapshot, caps instancewire.Caps) (*Service, *store.Store, Actor, Record, *scheduleTestGateway) {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	user, err := db.CreateUser("管理员", "correct horse battery staple", "admin")
	if err != nil {
		t.Fatal(err)
	}
	nodeID, remoteID, instanceID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	snap.ID = remoteID
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	if err := db.AddNode(t.Context(), store.Node{ID: nodeID, Name: "调度节点"}, now); err != nil {
		t.Fatal(err)
	}
	provider := instancewire.Native
	if mode == "docker" {
		provider = instancewire.Docker
	}
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: provider, RemoteID: remoteID, Name: "测试实例",
		Mode: mode, State: snap.State, RunID: snap.RunID, RunMode: snap.RunMode, Version: 1, Revision: 1}
	if err := (&Service{db: db}).put(t.Context(), record); err != nil {
		t.Fatal(err)
	}
	wire := &scheduleTestGateway{caps: caps, snapshot: snap}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	actor := Actor{User: store.User{ID: user.ID, Username: user.Username, Role: "admin"}, Recheck: func() error { return nil }}
	return s, db, actor, record, wire
}

func TestInstanceScheduleCRUDAndVersionGuard(t *testing.T) {
	snapshot := instancewire.Snapshot{ID: "remote", Name: "测试实例", Mode: "native", State: "stopped", Revision: 1, Config: map[string]any{"mode": "native"}}
	s, db, actor, instance, _ := scheduleServiceFixture(t, "native", snapshot, instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"native": {}}})
	requestID := uuid.NewString()
	payload := SchedulePayload{Name: "每三秒", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: new(int64), Actions: []ScheduleAction{{Type: "delay", DelayMs: 0}}}
	*payload.RemainingRuns = 2
	created, err := s.CreateSchedule(t.Context(), actor, instance.ID, CreateScheduleInput{RequestID: requestID, SchedulePayload: payload})
	if err != nil || created.Version != 1 || created.NextRunAt == nil {
		t.Fatalf("创建计划失败：%+v %v", created, err)
	}
	repeated, err := s.CreateSchedule(t.Context(), actor, instance.ID, CreateScheduleInput{RequestID: requestID, SchedulePayload: payload})
	if err != nil || repeated.ID != created.ID {
		t.Fatalf("同请求应回显原计划：%+v %v", repeated, err)
	}
	list, err := s.ListSchedules(t.Context(), actor, instance.ID)
	if err != nil || len(list.Schedules) != 1 || list.Schedules[0].ID != created.ID {
		t.Fatalf("列表错误：%+v %v", list, err)
	}
	update := UpdateScheduleInput{Version: created.Version, SchedulePayload: payload}
	update.Name = "已改名"
	updated, err := s.UpdateSchedule(t.Context(), actor, instance.ID, created.ID, update)
	if err != nil || updated.Version != 2 || updated.Name != "已改名" {
		t.Fatalf("更新计划失败：%+v %v", updated, err)
	}
	if _, err := s.UpdateSchedule(t.Context(), actor, instance.ID, created.ID, update); !errors.Is(err, store.ErrInstanceScheduleConflict) {
		t.Fatalf("旧版本不得覆盖新规则：%v", err)
	}
	runs, err := s.ScheduleRuns(t.Context(), actor, instance.ID, created.ID)
	if err != nil || len(runs.Runs) != 0 {
		t.Fatalf("只读执行记录查询错误：%+v %v", runs, err)
	}
	if err := s.DeleteSchedule(t.Context(), actor, instance.ID, created.ID, DeleteScheduleInput{Version: updated.Version}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetSchedule(t.Context(), actor, instance.ID, created.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("已删除计划仍可读：%v", err)
	}
	if rows, err := db.InstanceScheduleSummaries(t.Context(), instance.ID, nil); err != nil || len(rows) != 0 {
		t.Fatalf("已删除计划仍进入列表：%+v %v", rows, err)
	}
}

func TestInstanceScheduleDueRunConsumesOnceAndCompletesOneShot(t *testing.T) {
	trigger := time.Date(2026, 12, 11, 4, 0, 3, 0, time.UTC)
	snapshot := instancewire.Snapshot{ID: "remote", Name: "测试实例", Mode: "native", State: "stopped", Revision: 1, Config: map[string]any{"mode": "native"}}
	s, db, actor, instance, _ := scheduleServiceFixture(t, "native", snapshot, instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"native": {}}})
	count := int64(1)
	input := CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "仅一次", Rule: ScheduleRule{Type: "once", TimeZone: "UTC", Date: "2026-12-11", Time: "04:00:03"}, RemainingRuns: &count,
		Actions: []ScheduleAction{{Type: "delay", DelayMs: 0}},
	}}
	created, err := s.CreateSchedule(t.Context(), actor, instance.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return trigger }
	row, err := db.InstanceSchedule(t.Context(), instance.ID, created.ID)
	if err != nil || row.NextAt == nil {
		t.Fatal(row, err)
	}
	if err := s.claimSchedule(t.Context(), row, trigger.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	runs, err := db.InstanceScheduleRuns(t.Context(), instance.ID, created.ID)
	if err != nil || len(runs) != 1 {
		t.Fatalf("执行记录应恰好一条：%+v %v", runs, err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		run, err := db.InstanceScheduleRun(t.Context(), runs[0].ID)
		if err == nil && run.Status == "completed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	run, err := db.InstanceScheduleRun(t.Context(), runs[0].ID)
	if err != nil || run.Status != "completed" {
		t.Fatalf("零延迟执行未结束：%+v %v", run, err)
	}
	stored, err := db.InstanceSchedule(t.Context(), instance.ID, created.ID)
	if err != nil || stored.Status != "completed" || stored.NextAt != nil || stored.Remaining == nil || *stored.Remaining != 0 {
		t.Fatalf("单次计划应在执行终态收尾且不再排期：%+v %v", stored, err)
	}
	s.wire = nil
	repeated, err := s.CreateSchedule(t.Context(), actor, instance.ID, input)
	if err != nil || repeated.ID != created.ID || repeated.Status != "exhausted" || repeated.LastRun == nil {
		t.Fatalf("节点离线且触发已过，原请求仍能读取原计划和最近结果：%+v %v", repeated, err)
	}
}

func TestNativeScheduleSendCommandUnknownReceiptNeverSubmitsAgain(t *testing.T) {
	runID := uuid.NewString()
	snapshot := instancewire.Snapshot{ID: "remote", Name: "测试实例", Mode: "native", State: "running", RunID: runID, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true}, RunManagedStdin: true}
	caps := instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"native": {ManagedStdin: true, SendCommand: true}}}
	s, db, actor, instance, wire := scheduleServiceFixture(t, "native", snapshot, caps)
	trigger := time.Date(2026, 12, 11, 4, 0, 3, 0, time.UTC)
	var submitted atomic.Int32
	var queried atomic.Int32
	wire.submit = func(action, _ string, _ map[string]any) (string, error) {
		if action != "instance.sendCommand" {
			t.Fatalf("unexpected action %s", action)
		}
		submitted.Add(1)
		return "", fmt.Errorf("连接超时")
	}
	wire.task = func(_, action, _, _, _ string) (instancewire.TaskResult, error) {
		if action != "instance.sendCommand" {
			t.Fatalf("unexpected task action %s", action)
		}
		queried.Add(1)
		return instancewire.TaskResult{State: "unknown", Message: "原任务结果未确定"}, nil
	}
	created, err := s.CreateSchedule(t.Context(), actor, instance.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "发消息", Rule: ScheduleRule{Type: "once", TimeZone: "UTC", Date: "2026-12-11", Time: "04:00:03"},
		Actions: []ScheduleAction{{Type: "command", Text: "say hello"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return trigger }
	row, err := db.InstanceSchedule(t.Context(), instance.ID, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	if err := s.claimSchedule(ctx, row, trigger.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	runs, err := db.InstanceScheduleRuns(ctx, instance.ID, created.ID)
	if err != nil || len(runs) != 1 {
		t.Fatal(runs, err)
	}
	s.scheduleWG.Wait()
	if submitted.Load() != 1 {
		t.Fatalf("应仅提交一次，got=%d", submitted.Load())
	}
	storedRun, err := db.InstanceScheduleRun(ctx, runs[0].ID)
	if err != nil || storedRun.Status != "needsReview" {
		t.Fatalf("超时结果必须待核查：%+v %v", storedRun, err)
	}
	s.resumeScheduleRuns(ctx, trigger)
	s.scheduleWG.Wait()
	if submitted.Load() != 1 || queried.Load() != 1 {
		t.Fatalf("待核查只查询原提交、不重发：submit=%d query=%d", submitted.Load(), queried.Load())
	}
}

type scheduleCapsNode struct{ pb.NodeServiceClient }

func (scheduleCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Native, Actions: []*pb.Action{
		{Name: startAction, Asynchronous: true}, {Name: "instance.kill", Asynchronous: true},
	}}}}, nil
}

func TestInstanceScheduleStopDelayKillUsesOriginalStop(t *testing.T) {
	ctx := t.Context()
	capsWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleCapsNode{}})
	})
	caps, err := capsWire.Capabilities(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	caps.ByMode["pty"] = instancewire.ModeCaps{GracefulStop: true, ForceStop: true, Kill: true}
	runID := uuid.NewString()
	snap := instancewire.Snapshot{Name: "测试实例", State: "running", Mode: "pty", RunMode: "pty", RunID: runID, Revision: 1}
	s, db, actor, instance, wire := scheduleServiceFixture(t, "pty", snap, caps)
	now := s.now()
	started := now
	s.now = func() time.Time { return now }
	plan, err := s.CreateSchedule(ctx, actor, instance.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "停机后终止", Rule: ScheduleRule{Type: "interval", IntervalSeconds: 3},
		Actions: []ScheduleAction{{Type: "stop"}, {Type: "delay", DelayMs: 100}, {Type: "kill"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	p, err := db.InstanceSchedule(ctx, instance.ID, plan.ID)
	if err != nil {
		t.Fatal(err)
	}
	now = *p.NextAt
	if err := s.claimSchedule(ctx, p, started); err != nil {
		t.Fatal(err)
	}
	s.scheduleWG.Wait()
	runs, err := s.ScheduleRuns(ctx, actor, instance.ID, plan.ID)
	if err != nil || len(runs.Runs) != 1 || runs.Runs[0].Steps[0].OperationID == "" {
		t.Fatal(runs, err)
	}
	run := runs.Runs[0]
	parentID := run.Steps[0].OperationID
	var stopRequest string
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action != nativeStopAction || str(input, "runId") != runID || str(input, "instanceId") != instance.RemoteID {
			t.Fatalf("必须正常停止原代次：%s %+v", action, input)
		}
		stopRequest = request
		wire.snapshot.State = "stopping"
		return "stop-task", nil
	}
	if err := s.advanceOperation(ctx, parentID, instance.ID); err != nil {
		t.Fatal(err)
	}
	s.advanceScheduleRun(ctx, run.ID, started)
	now = now.Add(100 * time.Millisecond)
	s.advanceScheduleRun(ctx, run.ID, started)
	runs, err = s.ScheduleRuns(ctx, actor, instance.ID, plan.ID)
	if err != nil {
		t.Fatal(err)
	}
	steps := runs.Runs[0].Steps
	force, err := s.readOperation(ctx, steps[2].OperationID)
	if err != nil || steps[0].Status != "running" || steps[1].Status != "completed" || force.OriginalOperationID != parentID {
		t.Fatalf("只在本次原停止仍等待时关联强停：%+v %+v %v", steps, force, err)
	}
	wire.Gateway = &lifecycleWire{call: func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != forceAction || str(input, "runId") != runID {
			t.Fatal(action, input)
		}
		return map[string]any{"accepted": true}, nil
	}}
	if err := s.advanceOperation(ctx, force.ID, instance.ID); err != nil {
		t.Fatal(err)
	}
	wire.task = func(_, action, request, task, _ string) (instancewire.TaskResult, error) {
		if action != nativeStopAction || request != stopRequest || task != "stop-task" {
			t.Fatal(action, request, task)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: stopReply(instance, runID, "forced")}, nil
	}
	for _, id := range []string{parentID, parentID, force.ID, force.ID} {
		if err := s.advanceOperation(ctx, id, instance.ID); err != nil {
			t.Fatal(err)
		}
	}
	s.advanceScheduleRun(ctx, run.ID, started)
	runs, err = s.ScheduleRuns(ctx, actor, instance.ID, plan.ID)
	if err != nil || runs.Runs[0].Status != "completed" || runs.Runs[0].Steps[0].TaskID != "stop-task" || runs.Runs[0].Steps[2].Status != "completed" {
		t.Fatalf("须以原停止退出回执完成两个步骤：%+v %v", runs, err)
	}
}

func TestInstanceScheduleCommandDelayRestartBindsStartReceipt(t *testing.T) {
	ctx := t.Context()
	capsWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleCapsNode{}})
	})
	caps, err := capsWire.Capabilities(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	caps.ByMode["native"] = instancewire.ModeCaps{GracefulStop: true, ManagedStdin: true, SendCommand: true}
	original, restarted := uuid.NewString(), uuid.NewString()
	snap := instancewire.Snapshot{Name: "测试实例", State: "running", Mode: "native", RunMode: "native", RunID: original, Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true}, RunManagedStdin: true}
	s, db, actor, instance, wire := scheduleServiceFixture(t, "native", snap, caps)
	now := s.now()
	started := now
	s.now = func() time.Time { return now }
	const command = "say hello"
	plan, err := s.CreateSchedule(ctx, actor, instance.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "消息后重启", Rule: ScheduleRule{Type: "interval", IntervalSeconds: 3},
		Actions: []ScheduleAction{{Type: "command", Text: command}, {Type: "delay", DelayMs: 100}, {Type: "restart"}, {Type: "command", Text: command}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	p, err := db.InstanceSchedule(ctx, instance.ID, plan.ID)
	if err != nil {
		t.Fatal(err)
	}
	requests := map[string]string{}
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if requests[action] != "" || str(input, "instanceId") != instance.RemoteID || action != startAction && str(input, "runId") != original {
			return "", fmt.Errorf("派发目标或次数错误：%s", action)
		}
		requests[action] = request
		return "task-" + request, nil
	}
	wire.task = func(_, action, request, id, _ string) (instancewire.TaskResult, error) {
		if requests[action] != request || id != "task-"+request {
			t.Fatal("查询未绑定原任务", action, request, id)
		}
		var result map[string]any
		switch action {
		case "instance.sendCommand":
			result = map[string]any{"instanceId": instance.RemoteID, "runId": original, "delivery": "written", "bytesWritten": float64(len(command) + 1)}
		case nativeStopAction:
			wire.snapshot.State = "exited"
			result = stopReply(instance, original, "exited")
		case startAction:
			result = map[string]any{"instanceId": instance.RemoteID, "name": instance.Name, "revision": float64(1), "state": "running",
				"config": snap.Config, "run": map[string]any{"runId": restarted, "mode": "native", "state": "running"}}
			wire.snapshot.State, wire.snapshot.RunID = "running", uuid.NewString()
		default:
			t.Fatal(action)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: result}, nil
	}
	now = *p.NextAt
	if err := s.claimSchedule(ctx, p, started); err != nil {
		t.Fatal(err)
	}
	s.scheduleWG.Wait()
	runs, err := s.ScheduleRuns(ctx, actor, instance.ID, plan.ID)
	if err != nil || len(runs.Runs) != 1 {
		t.Fatal(runs, err)
	}
	runID := runs.Runs[0].ID
	s.advanceScheduleRun(ctx, runID, started)
	now = now.Add(100 * time.Millisecond)
	s.advanceScheduleRun(ctx, runID, started)
	runs, err = s.ScheduleRuns(ctx, actor, instance.ID, plan.ID)
	if err != nil || runs.Runs[0].Steps[2].OperationID == "" {
		t.Fatal(runs, err)
	}
	for range 5 {
		if err := s.advanceOperation(ctx, runs.Runs[0].Steps[2].OperationID, instance.ID); err != nil {
			t.Fatal(err)
		}
	}
	s.advanceScheduleRun(ctx, runID, started)
	row, err := db.InstanceScheduleRun(ctx, runID)
	if err != nil {
		t.Fatal(err)
	}
	run, err := scheduleRunFromRow(row)
	if err != nil || run.RunID != restarted || run.Status != "failed" || run.Steps[2].Status != "completed" || run.Steps[3].Status != "cancelled" || run.Steps[3].RequestID != "" || len(requests) != 3 {
		t.Fatalf("续步只绑定启动回执；发现另一运行代次时不得发送命令：%+v %v", run, err)
	}
}

func TestInstanceScheduleMissedTicksPreserveCountAndAnchor(t *testing.T) {
	for _, maintenance := range []bool{false, true} {
		t.Run(fmt.Sprint(maintenance), func(t *testing.T) {
			ctx := t.Context()
			snapshot := instancewire.Snapshot{Name: "测试实例", Mode: "native", State: "stopped", Revision: 1}
			s, db, actor, instance, _ := scheduleServiceFixture(t, "native", snapshot, instancewire.Caps{})
			anchor := s.now()
			count := int64(2)
			plan, err := s.CreateSchedule(ctx, actor, instance.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
				Name: "跨触发点", Rule: ScheduleRule{Type: "interval", IntervalSeconds: 3}, RemainingRuns: &count,
				Actions: []ScheduleAction{{Type: "delay"}},
			}})
			if err != nil {
				t.Fatal(err)
			}
			if maintenance {
				if err := db.SetNodeMaintenance(ctx, instance.NodeID, true); err != nil {
					t.Fatal(err)
				}
			}
			current := anchor.Add(16 * time.Second)
			s.now = func() time.Time { return current }
			started := current
			if maintenance {
				started = anchor
			}
			row, err := db.InstanceSchedule(ctx, instance.ID, plan.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.claimSchedule(ctx, row, started); err != nil {
				t.Fatal(err)
			}
			run, err := s.GetSchedule(ctx, actor, instance.ID, plan.ID)
			if err != nil || run.LastRun == nil || run.LastRun.Status != "skipped" || !run.LastRun.ScheduledAt.Equal(anchor.Add(3*time.Second)) ||
				run.NextRunAt == nil || !run.NextRunAt.Equal(anchor.Add(18*time.Second)) || run.RemainingRuns == nil || *run.RemainingRuns != 2 {
				t.Fatalf("恢复后跳过旧时点并保留剩余次数及原序列：%+v %v", run, err)
			}
		})
	}
}
