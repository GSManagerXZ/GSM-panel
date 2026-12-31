package instances

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

// BLOCKER 7：定时 backup(stopAndResume) 后接 command，复开子操作必须写回非空新代次。
func TestMinecraftSaveScheduledStopAndResumeThenCommand(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	db, e := store.Open(t.TempDir() + "/panel.sqlite")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	admin, e := db.CreateUser("管理员", "correct horse battery staple", "admin")
	if e != nil {
		t.Fatal(e)
	}
	nodeID, remoteID, instanceID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	if e = db.AddNode(ctx, store.Node{ID: nodeID, Name: "调度节点", Endpoint: "http://127.0.0.1:4950"}, now); e != nil {
		t.Fatal(e)
	}
	workDir := "/games/base/instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}
	original, restarted := uuid.NewString(), uuid.NewString()
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: instancewire.Native, RemoteID: remoteID, Name: "测试实例",
		Mode: "native", WorkDir: workDir, GamePresetID: "builtin:paper", State: "running", RunID: original, RunMode: "native", Version: 1, Revision: 1,
		MemberIDs: []int64{admin.ID}, Directories: []Directory{{Path: workDir, Binding: binding}}, ExpiresAt: new(now.Add(time.Hour))}
	if e = (&Service{db: db}).put(ctx, record); e != nil {
		t.Fatal(e)
	}
	// 构造满足存档协议且支持异步启动的节点能力与快照。
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleSaveNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, nodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	caps.ByMode["native"] = instancewire.ModeCaps{GracefulStop: true, ManagedStdin: true, SendCommand: true}
	snap := instancewire.Snapshot{ID: remoteID, Name: record.Name, Mode: "native", State: "running", RunID: original, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true, "cwd": workDir}, RunManagedStdin: true}
	g := &catalogTestWire{c: caps, snap: snap}
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": nodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": nodeID, "binding": binding}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
		}
		return nil, nil
	}
	wire := &saveScheduleWire{catalogTestWire: g}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	actor := Actor{User: store.User{ID: admin.ID, Username: admin.Username, Role: "admin"}, Recheck: func() error { return nil }}
	var saveLast map[string]any
	var saveTaskID string
	var commandSubmitted, commandSucceeded bool
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		switch action {
		case instancewire.SaveAction:
			saveLast = input
			saveTaskID = "save-" + request
			return saveTaskID, nil
		case nativeStopAction:
			if str(input, "runId") != original {
				t.Fatal("停服必须绑定原代次", input)
			}
			return "stop-task", nil
		case startAction:
			if str(input, "instanceId") != remoteID {
				t.Fatal(input)
			}
			return "start-task", nil
		case "instance.sendCommand":
			if str(input, "runId") != restarted {
				t.Fatalf("命令必须绑定复开后的新代次：%v", input)
			}
			commandSubmitted = true
			return "cmd-task", nil
		}
		t.Fatal(action, input)
		return "", nil
	}
	wire.task = func(plugin, action, request, task string) (instancewire.TaskResult, error) {
		switch action {
		case instancewire.SaveAction:
			item := map[string]any{"saveId": saveLast["saveId"], "libraryId": saveLast["libraryId"], "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split"}
			return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: item}, nil
		case nativeStopAction:
			g.snap.State = "exited"
			return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: stopReply(record, original, "exited")}, nil
		case startAction:
			g.snap.State, g.snap.RunID = "running", restarted
			return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: map[string]any{
				"instanceId": remoteID, "name": record.Name, "config": snap.Config, "revision": float64(1), "state": "running",
				"run": map[string]any{"runId": restarted, "mode": "native", "state": "running"},
			}}, nil
		case "instance.sendCommand":
			commandSucceeded = true
			return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: map[string]any{
				"instanceId": remoteID, "runId": restarted, "delivery": "written", "bytesWritten": float64(len("say ok") + 1),
			}}, nil
		}
		t.Fatal(plugin, action, request, task)
		return instancewire.TaskResult{}, nil
	}
	created, e := s.CreateSchedule(ctx, actor, instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "备份后发命令", Rule: ScheduleRule{Type: "interval", IntervalSeconds: 3},
		Actions: []ScheduleAction{{Type: "backup", Mode: "stopAndResume"}, {Type: "command", Text: "say ok"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	p, e := db.InstanceSchedule(ctx, instanceID, created.ID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	started := now
	now = *p.NextAt
	if e = s.claimSchedule(ctx, p, started); e != nil {
		t.Fatal(e)
	}
	s.scheduleWG.Wait()
	runs, e := db.InstanceScheduleRuns(ctx, instanceID, created.ID)
	if e != nil || len(runs) != 1 {
		t.Fatal(runs, e)
	}
	run, e := scheduleRunFromRow(runs[0])
	if e != nil {
		t.Fatal(e)
	}
	// 推进存档队列、电源子操作和计划步骤，直到整轮收敛。
	for range 24 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
		s.advanceScheduleRun(ctx, run.ID, started)
		s.scheduleWG.Wait()
		ops, e := s.operations(ctx, instanceID, true)
		if e != nil {
			t.Fatal(e)
		}
		for _, op := range ops {
			if e = s.advanceOperation(ctx, op.ID, instanceID); e != nil {
				t.Fatal(e)
			}
		}
		row, e := db.InstanceScheduleRun(ctx, run.ID)
		if e != nil {
			t.Fatal(e)
		}
		if current, e := scheduleRunFromRow(row); e == nil && !scheduleRunIsLive(current.Status) {
			break
		}
	}
	s.advanceScheduleRun(ctx, run.ID, started)
	s.scheduleWG.Wait()
	row, e := db.InstanceScheduleRun(ctx, run.ID)
	if e != nil {
		t.Fatal(e)
	}
	run, e = scheduleRunFromRow(row)
	if e != nil {
		t.Fatal(e)
	}
	if run.RunID != restarted || run.RunMode != "native" {
		t.Fatalf("计划必须写回复开后的新代次：%+v", run)
	}
	if !commandSubmitted || !commandSucceeded {
		t.Fatalf("复开后应继续派发并完成 command：submitted=%v succeeded=%v steps=%+v", commandSubmitted, commandSucceeded, run.Steps)
	}
	if run.Status != "completed" || run.Steps[0].Status != "completed" || run.Steps[1].Status != "completed" {
		t.Fatalf("backup(stopAndResume) → command 应完整完成：%+v", run)
	}
}

// BLOCKER 3：定时 stopAndResume 的子停服在派发意图写事务中必须复核原计划绑定；
// 计划主人封禁再解封（OwnerGeneration 变化）后必须中止停服派发并暂停计划。
func TestMinecraftSaveScheduledChildStopRechecksPlanAtDispatch(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	db, e := store.Open(t.TempDir() + "/panel.sqlite")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	nodeID, remoteID, instanceID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	if e = db.AddNode(ctx, store.Node{ID: nodeID, Name: "调度节点", Endpoint: "http://127.0.0.1:4950"}, now); e != nil {
		t.Fatal(e)
	}
	workDir := "/games/base/instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}
	original := uuid.NewString()
	ownerUser, e := db.CreateUser("普通用户", "fixture-owner-password", "user")
	if e != nil {
		t.Fatal(e)
	}
	managerUser, e := db.CreateUser("管理员", "fixture-manager-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: instancewire.Native, RemoteID: remoteID, Name: "测试实例",
		Mode: "native", WorkDir: workDir, GamePresetID: "builtin:paper", State: "running", RunID: original, RunMode: "native", Version: 1, Revision: 1,
		MemberIDs: []int64{ownerUser.ID}, Directories: []Directory{{Path: workDir, Binding: binding}}, ExpiresAt: new(now.Add(time.Hour))}
	if e = (&Service{db: db}).put(ctx, record); e != nil {
		t.Fatal(e)
	}
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleSaveNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, nodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	caps.ByMode["native"] = instancewire.ModeCaps{GracefulStop: true, ManagedStdin: true, SendCommand: true}
	snap := instancewire.Snapshot{ID: remoteID, Name: record.Name, Mode: "native", State: "running", RunID: original, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true, "cwd": workDir}, RunManagedStdin: true}
	g := &catalogTestWire{c: caps, snap: snap}
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": nodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": nodeID, "binding": binding}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
		}
		return nil, nil
	}
	wire := &saveScheduleWire{catalogTestWire: g}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	actor := Actor{User: store.User{ID: ownerUser.ID, Username: ownerUser.Username, Role: "user"}, Recheck: func() error { return nil }}
	stopSubmits := 0
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action == nativeStopAction {
			stopSubmits++
			return "stop-task", nil
		}
		return uuid.NewString(), nil
	}
	created, e := s.CreateSchedule(ctx, actor, instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "停服备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, Actions: []ScheduleAction{{Type: "backup", Mode: "stopAndResume"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	p, e := db.InstanceSchedule(ctx, instanceID, created.ID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	started := now
	now = *p.NextAt
	if e = s.claimSchedule(ctx, p, started); e != nil {
		t.Fatal(e)
	}
	s.scheduleWG.Wait()
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	// 找到 pending 的子停服意图。
	childID := ""
	ops, e := s.operations(ctx, instanceID, true)
	if e != nil {
		t.Fatal(e)
	}
	for _, op := range ops {
		if op.Action == "stop" && op.SaveOperationID != "" {
			childID = op.ID
		}
	}
	if childID == "" {
		t.Fatal("定时 stopAndResume 应先生成 pending 的子停服意图")
	}
	// 计划主人（普通用户）封禁再解封：登录代次变化，原计划绑定失效。
	if e = db.BanUser(managerUser.ID, ownerUser.ID); e != nil {
		t.Fatal(e)
	}
	if e = db.UnbanUser(managerUser.ID, ownerUser.ID); e != nil {
		t.Fatal(e)
	}
	// 派发子停服：意图写事务复核计划绑定失败，必须中止派发并暂停计划。
	if e = s.advanceOperation(ctx, childID, instanceID); e != nil {
		t.Fatal(e)
	}
	if stopSubmits != 0 {
		t.Fatal("计划授权失效后子停服不得派发")
	}
	child, e := s.readOperation(ctx, childID)
	if e != nil || child.Steps[0].Status != "failed" {
		t.Fatalf("子停服步骤应被拒绝：%+v %v", child, e)
	}
	if paused, e := db.InstanceSchedule(ctx, instanceID, created.ID); e != nil || paused.Status != "paused" {
		t.Fatalf("授权失效应暂停计划：%+v %v", paused, e)
	}
	if live, e := s.db.SaveOps(ctx, instanceID, ""); e != nil || len(live) == 0 || live[0].Stopped {
		t.Fatalf("原服不得被停止：%+v %v", live, e)
	}
}

// BLOCKER 4：计划备份留有未决日志后计划被修改，管理员 recover 不再因旧计划失效被拒；
// 恢复派发按恢复人授权与目录绑定核验，recheck 明确提交后正常收敛。
func TestMinecraftSaveAdminRecoversScheduledBackupAfterPlanModified(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	db, e := store.Open(t.TempDir() + "/panel.sqlite")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	nodeID, remoteID, instanceID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	if e = db.AddNode(ctx, store.Node{ID: nodeID, Name: "调度节点", Endpoint: "http://127.0.0.1:4950"}, now); e != nil {
		t.Fatal(e)
	}
	workDir := "/games/base/instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}
	original := uuid.NewString()
	ownerUser, e := db.CreateUser("普通用户", "fixture-owner-password", "user")
	if e != nil {
		t.Fatal(e)
	}
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: instancewire.Native, RemoteID: remoteID, Name: "测试实例",
		Mode: "native", WorkDir: workDir, GamePresetID: "builtin:paper", State: "stopped", RunID: original, RunMode: "native", Version: 1, Revision: 1,
		MemberIDs: []int64{ownerUser.ID}, Directories: []Directory{{Path: workDir, Binding: binding}}, ExpiresAt: new(now.Add(time.Hour))}
	if e = (&Service{db: db}).put(ctx, record); e != nil {
		t.Fatal(e)
	}
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleSaveNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, nodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	snap := instancewire.Snapshot{ID: remoteID, Name: record.Name, Mode: "native", State: "stopped", RunID: original, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true, "cwd": workDir}, RunManagedStdin: true}
	g := &catalogTestWire{c: caps, snap: snap}
	var s *Service
	taskFailed := true
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": nodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": nodeID, "binding": binding}, nil
		case instancewire.SaveAction:
			if m["operation"] == "inspect" {
				pending := []any{}
				if s != nil && taskFailed {
					if o, e := s.db.SaveOps(ctx, instanceID, ""); e == nil && len(o) > 0 && o[0].Journal != "" {
						pending = append(pending, map[string]any{"opId": o[0].Journal, "kind": "pack", "phase": "needsReview", "committed": false, "canRollback": true})
					}
				}
				return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{}, "itemsScanned": false, "nextItemsCursor": "", "pendingOps": pending}, nil
			}
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
		}
		return nil, nil
	}
	wire := &saveScheduleWire{catalogTestWire: g}
	s = New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	actor := Actor{User: store.User{ID: ownerUser.ID, Username: ownerUser.Username, Role: "user"}, Recheck: func() error { return nil }}
	var recoverSubmits int
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action == instancewire.SaveAction {
			if input["operation"] == "recover" {
				recoverSubmits++
			}
			return "save-task-" + request, nil
		}
		return uuid.NewString(), nil
	}
	wire.task = func(plugin, action, request, task string) (instancewire.TaskResult, error) {
		if taskFailed {
			return instancewire.TaskResult{State: "failed", Message: "回滚未完成，已保留待恢复日志"}, nil
		}
		o, e := s.db.SaveOps(ctx, instanceID, "")
		if e != nil || len(o) == 0 {
			return instancewire.TaskResult{State: "failed"}, nil
		}
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{
			"committed": true, "saveId": o[0].SaveID, "libraryId": o[0].Library, "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split",
		}}, nil
	}
	created, e := s.CreateSchedule(ctx, actor, instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "计划备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, Actions: []ScheduleAction{{Type: "backup"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	p, e := db.InstanceSchedule(ctx, instanceID, created.ID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	started := now
	now = *p.NextAt
	if e = s.claimSchedule(ctx, p, started); e != nil {
		t.Fatal(e)
	}
	s.scheduleWG.Wait()
	for range 5 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	ops, e := s.db.SaveOps(ctx, instanceID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	op := ops[0]
	if op.Status != "needsReview" || op.RunID == "" {
		t.Fatalf("保留未决日志的计划备份应转待核查：%+v", op)
	}
	// 修改计划：版本+1，旧计划绑定对原运行失效。
	p, e = db.InstanceSchedule(ctx, instanceID, created.ID)
	if e != nil {
		t.Fatal(e)
	}
	p.Name = "计划备份-改名"
	if e = db.UpdateInstanceSchedule(ctx, p); e != nil {
		t.Fatal(e)
	}
	// 管理员核查恢复：不再因旧计划失效被拒或转 failed。
	var adminActor Actor
	admin, e := db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	if _, token, e := db.Login(admin.Username, "fixture-admin-password", time.Hour); e != nil {
		t.Fatal(e)
	} else {
		sess, e := db.InstanceSessionID(ctx, token, admin.ID)
		if e != nil {
			t.Fatal(e)
		}
		adminActor = Actor{User: store.User{ID: admin.ID, Username: admin.Username, Role: "admin"}, SessionID: sess, Recheck: func() error { _, err := db.Session(token); return err }}
	}
	if _, e = s.SaveOperations(ctx, adminActor, instanceID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("计划修改后管理员必须仍可发起核查恢复：%v", e)
	}
	live := saveRead(t, s, instanceID, op.ID)
	if live.Status != "queued" || live.ReviewPhase != "poll" {
		t.Fatalf("恢复应重新排队并保留原阶段：%+v", live)
	}
	taskFailed = false
	for range 5 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if dbg := saveRead(t, s, instanceID, op.ID); recoverSubmits == 0 {
		t.Fatalf("恢复必须按原编号派发 recover 动作：status=%s phase=%s recovery=%s dispatch=%s task=%s rev=%d msg=%s", dbg.Status, dbg.Phase, dbg.Recovery, dbg.Dispatch, dbg.TaskID, dbg.Revision, dbg.Message)
	}
	live = saveRead(t, s, instanceID, op.ID)
	if !live.Published || live.Outcome != "succeeded" {
		t.Fatalf("recheck 确认提交后应补账入库：%+v", live)
	}
	// 计划已被修改：已发布备份的收尾轮换不再要求计划绑定仍活跃，调度器自行收敛。
	for range 5 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
		if live = saveRead(t, s, instanceID, op.ID); live.Status == "succeeded" {
			break
		}
	}
	if live = saveRead(t, s, instanceID, op.ID); live.Status != "succeeded" {
		t.Fatalf("已发布备份应在计划被修改后完成收尾：%+v", live)
	}
	rows, e := s.db.Saves(ctx, instanceID)
	if e != nil || len(rows) != 1 || rows[0].State != "ready" || rows[0].Source != "scheduled" {
		t.Fatalf("恢复的定时备份应入库：%+v %v", rows, e)
	}
}

// rotateSaveFixture 搭建满额（max=1）且已有一份旧备份的停服 Minecraft 实例，
// 供 BLOCKER 4 的收尾淘汰场景使用。
type rotateSaveFixture struct {
	s              *Service
	wire           *saveScheduleWire
	db             *store.Store
	instanceID     string
	nodeID         string
	binding        map[string]any
	owner          store.User
	ownerActor     Actor
	admin          store.User
	lastSave       map[string]any
	powerActions   []string
	deletes        []string
	receiptUnknown bool
}

func newRotateSaveFixture(t *testing.T) *rotateSaveFixture {
	t.Helper()
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	db, e := store.Open(t.TempDir() + "/panel.sqlite")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	nodeID, remoteID, instanceID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	if e = db.AddNode(ctx, store.Node{ID: nodeID, Name: "调度节点", Endpoint: "http://127.0.0.1:4950"}, now); e != nil {
		t.Fatal(e)
	}
	workDir := "/games/base/instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}
	ownerUser, e := db.CreateUser("普通用户", "fixture-owner-password", "user")
	if e != nil {
		t.Fatal(e)
	}
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: instancewire.Native, RemoteID: remoteID, Name: "测试实例",
		Mode: "native", WorkDir: workDir, GamePresetID: "builtin:paper", State: "stopped", RunID: uuid.NewString(), RunMode: "native", Version: 1, Revision: 1,
		MemberIDs: []int64{ownerUser.ID}, Directories: []Directory{{Path: workDir, Binding: binding}}, ExpiresAt: new(now.Add(time.Hour))}
	if e = (&Service{db: db}).put(ctx, record); e != nil {
		t.Fatal(e)
	}
	adminUser, e := db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: scheduleSaveNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, nodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	snap := instancewire.Snapshot{ID: remoteID, Name: record.Name, Mode: "native", State: "stopped", RunID: record.RunID, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true, "cwd": workDir}, RunManagedStdin: true}
	g := &catalogTestWire{c: caps, snap: snap}
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": nodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": nodeID, "binding": binding}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{}, "itemsScanned": false, "nextItemsCursor": "", "pendingOps": []any{}}, nil
		}
		return nil, nil
	}
	wire := &saveScheduleWire{catalogTestWire: g}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	f := &rotateSaveFixture{s: s, wire: wire, db: db, instanceID: instanceID, nodeID: nodeID, binding: binding, owner: ownerUser.User, admin: adminUser.User}
	// 计划主人持真实登录会话；saveActor 会按持久化的原会话复核。
	_, token, e := db.Login(ownerUser.Username, "fixture-owner-password", time.Hour)
	if e != nil {
		t.Fatal(e)
	}
	sess, e := db.InstanceSessionID(ctx, token, ownerUser.ID)
	if e != nil {
		t.Fatal(e)
	}
	f.ownerActor = Actor{User: ownerUser.User, SessionID: sess, Recheck: func() error { _, err := db.Session(token); return err }}
	// 收缩上限到 1（实例级上限仅管理员可改），使下一次定时备份必然触发 retiring 淘汰。
	limit, e := db.BackupLimit(ctx, instanceID)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.BackupSettings(ctx, Actor{User: adminUser.User, Recheck: func() error { return nil }}, instanceID, &SaveInput{Version: limit.Version, Max: new(int64(1))}); e != nil {
		t.Fatal(e)
	}
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action != instancewire.SaveAction {
			f.powerActions = append(f.powerActions, action)
			return "power-" + request, nil
		}
		f.lastSave = input
		return "save-" + request, nil
	}
	wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction {
			t.Fatalf("不应派发非存档任务查询：%s %s", plugin, action)
		}
		if f.receiptUnknown {
			return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
		}
		if str(f.lastSave, "operation") == "delete" {
			f.deletes = append(f.deletes, str(f.lastSave, "saveId"))
		}
		ops, e := s.db.SaveOps(ctx, instanceID, "")
		if e != nil || len(ops) == 0 {
			return instancewire.TaskResult{State: "failed"}, nil
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: taskID, Result: map[string]any{
			"committed": true, "saveId": ops[0].SaveID, "libraryId": ops[0].Library, "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split",
		}}, nil
	}
	// 预置一份旧备份。
	out, e := s.CreateSave(ctx, f.ownerActor, instanceID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	key := out.(store.SaveView).ID
	for range 2 {
		if e = s.advanceSave(ctx, saveRead(t, s, instanceID, key)); e != nil {
			t.Fatal(e)
		}
	}
	if old := saveRead(t, s, instanceID, key); old.Status != "succeeded" {
		t.Fatalf("预置旧备份应完成：%+v", old)
	}
	rows, e := db.Saves(ctx, instanceID)
	if e != nil || len(rows) != 1 || rows[0].State != "ready" {
		t.Fatalf("预置旧备份应就绪：%+v %v", rows, e)
	}
	return f
}

func rotateSaveClaim(t *testing.T, f *rotateSaveFixture, scheduleID string) (string, store.SaveOp, time.Time) {
	t.Helper()
	ctx := t.Context()
	p, e := f.db.InstanceSchedule(ctx, f.instanceID, scheduleID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	started := f.s.now()
	f.s.now = func() time.Time { return *p.NextAt }
	if e = f.s.claimSchedule(ctx, p, started); e != nil {
		t.Fatal(e)
	}
	f.s.scheduleWG.Wait()
	runs, e := f.db.InstanceScheduleRuns(ctx, f.instanceID, scheduleID)
	if e != nil || len(runs) == 0 {
		t.Fatal(runs, e)
	}
	runID := runs[len(runs)-1].ID
	ops, e := f.s.db.SaveOps(ctx, f.instanceID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	return runID, ops[0], started
}

func rotateSaveDrive(t *testing.T, f *rotateSaveFixture, runID string, started time.Time, until func(store.SaveOp) bool) store.SaveOp {
	t.Helper()
	var live store.SaveOp
	for range 30 {
		f.s.dispatchSaveQueue(t.Context())
		f.s.scheduleWG.Wait()
		f.s.advanceScheduleRun(t.Context(), runID, started)
		f.s.scheduleWG.Wait()
		live = saveRead(t, f.s, f.instanceID, live0(t, f).ID)
		if until != nil && until(live) {
			return live
		}
	}
	return live
}

// live0 returns the scheduled save op (the newest one) for drive loops.
func live0(t *testing.T, f *rotateSaveFixture) store.SaveOp {
	t.Helper()
	ops, e := f.s.db.SaveOps(t.Context(), f.instanceID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	return ops[0]
}

// BLOCKER 4 场景 A：满额旧包 + 定时备份回执不明 + 计划被修改。管理员 recheck 确认入库后，
// 收尾淘汰必须按原绑定独立完成：删除 retiring 旧包并正常收尾 succeeded，绝不把已入库
// 操作改成 failed，也不自动复开电源。
func TestMinecraftSaveRotateFinishesAfterPlanModified(t *testing.T) {
	f := newRotateSaveFixture(t)
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	count := int64(1)
	created, e := f.s.CreateSchedule(ctx, f.ownerActor, f.instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "轮换备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: &count, Actions: []ScheduleAction{{Type: "backup"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	// 定时备份派发后回执不明，操作转待核查。
	f.receiptUnknown = true
	runID, op, started := rotateSaveClaim(t, f, created.ID)
	for range 4 {
		f.s.dispatchSaveQueue(ctx)
		f.s.scheduleWG.Wait()
	}
	live := saveRead(t, f.s, f.instanceID, op.ID)
	if live.Status != "needsReview" || live.Published {
		t.Fatalf("回执不明的定时备份应转待核查：%+v", live)
	}
	// 修改定时计划：版本递增，旧计划绑定对原执行记录失效。
	p, e := f.db.InstanceSchedule(ctx, f.instanceID, created.ID)
	if e != nil {
		t.Fatal(e)
	}
	p.Name = "轮换备份-改名"
	if e = f.db.UpdateInstanceSchedule(ctx, p); e != nil {
		t.Fatal(e)
	}
	// 管理员核查确认提交。
	var adminActor Actor
	if _, token, e := f.db.Login(f.admin.Username, "fixture-admin-password", time.Hour); e != nil {
		t.Fatal(e)
	} else {
		sess, e := f.db.InstanceSessionID(ctx, token, f.admin.ID)
		if e != nil {
			t.Fatal(e)
		}
		adminActor = Actor{User: f.admin, SessionID: sess, Recheck: func() error { _, err := f.db.Session(token); return err }}
	}
	if _, e = f.s.SaveOperations(ctx, adminActor, f.instanceID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("计划修改后管理员必须仍可核查恢复：%v", e)
	}
	// 确认入库并进入收尾淘汰；此时旧包置 retiring，runner 按原绑定自动完成删除。
	f.receiptUnknown = false
	live = rotateSaveDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || !live.Published || live.Outcome != "succeeded" {
		t.Fatalf("计划被修改后收尾淘汰必须完成且不得转 failed/needsReview：%+v", live)
	}
	if len(f.deletes) == 0 || f.deletes[len(f.deletes)-1] != oldSaveID {
		t.Fatalf("必须按原绑定派发删除 retiring 旧包：%v", f.deletes)
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" || rows[0].Source != "scheduled" {
		t.Fatalf("新备份应就绪且旧包已从库删除：%+v %v", rows, e)
	}
	if len(f.powerActions) != 0 {
		t.Fatalf("收尾淘汰不得派发任何电源动作：%v", f.powerActions)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾完成后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 4 场景 B：定时备份确认入库进入 rotate 后原计划主人被封禁。收尾淘汰不得循环
// needsReview，须正常删除 retiring 旧包并收尾 succeeded，且不自动复开电源。
func TestMinecraftSaveRotateFinishesAfterOwnerBanned(t *testing.T) {
	f := newRotateSaveFixture(t)
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	count := int64(1)
	created, e := f.s.CreateSchedule(ctx, f.ownerActor, f.instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "轮换备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: &count, Actions: []ScheduleAction{{Type: "backup"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	runID, op, started := rotateSaveClaim(t, f, created.ID)
	// 推进入库直到进入 rotate（新备份已入库、旧包置 retiring），用下载引用挡住删除派发。
	for range 30 {
		f.s.dispatchSaveQueue(ctx)
		f.s.scheduleWG.Wait()
		if live := saveRead(t, f.s, f.instanceID, op.ID); live.Phase == "rotate" && live.Published {
			break
		}
	}
	published := saveRead(t, f.s, f.instanceID, op.ID)
	if !published.Published || published.Phase != "rotate" {
		t.Fatalf("定时备份应先入库并进入 rotate：%+v", published)
	}
	now := f.s.now()
	receipt := fileReceipt{
		FileOperationView: FileOperationView{ID: uuid.NewString()},
		ActorID:           f.owner.ID, ActorRole: f.owner.Role, Session: "rotate-fixture-session",
		Instance: f.instanceID, Node: f.nodeID, NodeName: "调度节点", Action: "download",
		FilePath: savePath(oldSaveID), TransferUntil: now.Add(time.Hour),
		TransferState: &FileTransferView{Status: "ready", BytesTransferred: "0"},
	}
	raw, e := json.Marshal(receipt)
	if e != nil {
		t.Fatal(e)
	}
	if added, e := f.db.AddInstanceFileReceipt(ctx, receipt.ID, now.Add(time.Hour), new(now.Add(5*time.Second)), raw); e != nil || !added {
		t.Fatal(added, e)
	}
	// 原计划主人被封禁后释放引用：收尾淘汰必须在无授权依赖的情况下完成。
	if e = f.db.BanUser(f.admin.ID, f.owner.ID); e != nil {
		t.Fatal(e)
	}
	receipt.TransferState.Status = "completed"
	raw, _ = json.Marshal(receipt)
	if e = f.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
		t.Fatal(e)
	}
	live := rotateSaveDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("原主人被封禁后 rotate 不得循环 needsReview，必须删除旧包并收尾成功：%+v", live)
	}
	if len(f.deletes) == 0 || f.deletes[len(f.deletes)-1] != oldSaveID {
		t.Fatalf("必须按原绑定派发删除 retiring 旧包：%v", f.deletes)
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
		t.Fatalf("旧包应被淘汰删除且新备份就绪：%+v %v", rows, e)
	}
	if len(f.powerActions) != 0 {
		t.Fatalf("收尾淘汰不得自动复开电源：%v", f.powerActions)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾完成后独占锁应释放：%v %v", busy, e)
	}
}

type scheduleSaveNode struct{ pb.NodeServiceClient }

func (scheduleSaveNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{
		{PluginId: instancewire.Files, PluginVersion: "0.2.3", Actions: []*pb.Action{{Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true}, {Name: "file.instanceSaveCapabilities"}}},
		{PluginId: instancewire.Native, Actions: []*pb.Action{{Name: startAction, Asynchronous: true}, {Name: nativeStopAction, Asynchronous: true}}},
	}}, nil
}

type saveScheduleWire struct {
	*catalogTestWire
	submit func(action, request string, input map[string]any) (string, error)
	task   func(plugin, action, request, taskID string) (instancewire.TaskResult, error)
}

func (w *saveScheduleWire) Submit(_ context.Context, _, plugin, action, request string, input map[string]any) (string, error) {
	return w.submit(action, request, input)
}

func (w *saveScheduleWire) Task(_ context.Context, _, plugin, action, request, taskID string) (instancewire.TaskResult, error) {
	return w.task(plugin, action, request, taskID)
}

func saveReadOptional(t *testing.T, s *Service, instanceID string) *store.SaveOp {
	t.Helper()
	ops, e := s.db.SaveOps(t.Context(), instanceID, "")
	if e != nil || len(ops) == 0 {
		return nil
	}
	return &ops[0]
}
