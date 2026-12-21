package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
	"sync"
)

type saveTestNode struct{ pb.NodeServiceClient }

func (saveTestNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Files, PluginVersion: "0.2.3", Actions: []*pb.Action{{Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true}, {Name: "file.instanceSaveCapabilities"}}}}}, nil
}

type saveTestWire struct {
	*filesTestGateway
	// mu 保护下列跨 goroutine 共享字段：清理队列会按节点并发调度，
	// 不同节点的操作可能同时进入 Submit，-race 下无锁读写会数据竞争。
	mu          sync.Mutex
	last        map[string]any
	lastCleanup map[string]any
	cleanupKey  string
	submitted   int
	submit      func(m map[string]any) (string, error)
}

func (w *saveTestWire) CreateLimitedFileTransfer(ctx context.Context, node, p string, b map[string]any, up, secure bool, now, until time.Time, rate, maxBytes uint64, revision string) (instancewire.FileTicket, error) {
	return w.transfer(node, p, b, up, secure, now, until, rate, revision)
}

// SubmitCount 原子读取累计受理次数，供并发调度测试断言。
func (w *saveTestWire) SubmitCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.submitted
}

func (w *saveTestWire) Submit(_ context.Context, _, _, _, _ string, m map[string]any) (string, error) {
	w.mu.Lock()
	w.last = m
	if m["operation"] == "cleanup" {
		w.lastCleanup = m
		w.cleanupKey, _ = m["requestId"].(string)
	}
	w.submitted++
	submit := w.submit
	w.mu.Unlock()
	if submit != nil {
		return submit(m)
	}
	return uuid.NewString(), nil
}

func saveFixture(t *testing.T) (*Service, *saveTestWire, Actor, Record) {
	t.Helper()
	s, w, a, _, r := saveFixtureWithToken(t)
	return s, w, a, r
}

func saveFixtureWithToken(t *testing.T) (*Service, *saveTestWire, Actor, string, Record) {
	t.Helper()
	s, g, a, token, r, binding := fileFixture(t)
	r.GamePresetID = "builtin:paper"
	r.Mode = "native"
	if e := s.update(t.Context(), r); e != nil {
		t.Fatal(e)
	}
	wire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: saveTestNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, e := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, e
		})})
	})
	caps, e := wire.Capabilities(t.Context(), r.NodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	g.c = caps
	g.snap.State = "stopped"
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case instancewire.SaveAction:
			if m["operation"] != "inspect" || m["edition"] != "java" || m["layoutHint"] != "split" {
				t.Fatal(m)
			}
			// 轻量浅层 inspect：targetBytes 为 0 仍需以 targetExists/targetRoles 判断世界存在。
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
		}
		t.Fatal(action)
		return nil, nil
	}
	w := &saveTestWire{filesTestGateway: g}
	s.wire = w
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if request != w.last["opId"] || action != instancewire.SaveAction {
			t.Fatal(request, action)
		}
		item := map[string]any{"saveId": w.last["saveId"], "libraryId": w.last["libraryId"], "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split"}
		if w.last["operation"] == "activate" {
			item["saveId"] = w.last["guardSaveId"]
			item = map[string]any{"committed": true, "levelName": "新世界", "guardSave": item}
		}
		return instancewire.TaskResult{State: "succeeded", Result: item}, nil
	}
	return s, w, a, token, r
}

func TestMinecraftSaveBackupAndActivate(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	advance := func(key string) store.SaveOp {
		for range 2 {
			o, e := s.findSaveOp(ctx, r.ID, key)
			if e != nil {
				t.Fatal(e)
			}
			if e = s.advanceSave(ctx, o); e != nil {
				t.Fatal(e)
			}
		}
		o, e := s.findSaveOp(ctx, r.ID, key)
		if e != nil || o.Status != "succeeded" {
			t.Fatal(o, e)
		}
		return o
	}
	in := SaveInput{RequestID: uuid.NewString()}
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", in)
	if e != nil {
		t.Fatal(e)
	}
	again, e := s.CreateSave(ctx, a, r.ID, "", "backup", in)
	if e != nil || out != again {
		t.Fatal(again, e)
	}
	in.Mode = "javaBestEffort"
	if _, e = s.CreateSave(ctx, a, r.ID, "", "backup", in); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	if _, e = s.Power(ctx, a, r.ID, "start"); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	o := advance(out.(store.SaveView).ID)
	if w.last["mode"] != "backup" || w.last["expectedLevelName"] != "新世界" || w.submitted != 1 {
		t.Fatal(w.last)
	}
	for i := 0; i < 2; i++ {
		p, e := s.SaveCatalog(ctx, a, r.ID, o.SaveID, "preview", SaveInput{})
		if e != nil {
			t.Fatal(e)
		}
		input := SaveInput{RequestID: uuid.NewString(), Version: 1, Token: p.(map[string]any)["previewToken"].(string)}
		if i > 0 {
			if _, e = s.CreateSave(ctx, a, r.ID, o.SaveID, "activate", input); !errors.Is(e, ErrConflict) {
				t.Fatal(e)
			}
			input.Confirm = true
		}
		result, e := s.CreateSave(ctx, a, r.ID, o.SaveID, "activate", input)
		if e != nil {
			t.Fatal(e)
		}
		advance(result.(store.SaveView).ID)
		items, e := s.db.Saves(ctx, r.ID)
		if e != nil || len(items) != 2 || items[1].Source != "switchGuard" {
			t.Fatal(items, e)
		}
	}
	b, e := s.db.BackupLimit(ctx, r.ID)
	if e != nil || b.Used != 1 {
		t.Fatal(b, e)
	}
}

func TestMinecraftSavePermissionsAndModes(t *testing.T) {
	s, _, a, r := saveFixture(t)
	ctx := t.Context()
	if _, e := s.BackupSettings(ctx, a, r.ID, &SaveInput{Version: 1}); !errors.Is(e, ErrForbidden) {
		t.Fatal(e)
	}
	if _, e := s.BackupSettings(ctx, a, "", nil); !errors.Is(e, ErrForbidden) {
		t.Fatal(e)
	}
	a.User.ID++
	if _, e := s.SaveCatalog(ctx, a, r.ID, "", "list", SaveInput{}); !errors.Is(e, ErrNotFound) {
		t.Fatal(e)
	}
	if e := s.saveWriteGuard(ctx, r.ID, ".GSM-MC-SAVES/items/a"); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	if e := s.saveWriteGuard(ctx, r.ID, ".gsm-mc-saves-old"); e != nil {
		t.Fatal(e)
	}
	if validSaveMode("bedrock", "javaBestEffort") {
		t.Fatal("bedrock hot copy")
	}
	for _, name := range []string{"velocity", "geyser", "bungeecord", "mcdr", "terraria", "hytale", ""} {
		if _, _, ok := minecraftSavePreset("builtin:" + name); ok {
			t.Fatal(name)
		}
	}
	for _, raw := range []string{`{"type":"backup","text":""}`, `{"type":"backup","delayMs":0}`, `{"type":"stop","mode":"stopped"}`} {
		var v ScheduleAction
		if json.Unmarshal([]byte(raw), &v) == nil {
			t.Fatal(raw)
		}
	}
}

func TestMinecraftSaveScheduledReceipt(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	count := int64(1)
	created, e := s.CreateSchedule(ctx, a, r.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{Name: "备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: &count, Actions: []ScheduleAction{{Type: "backup"}}}})
	if e != nil {
		t.Fatal(e)
	}
	p, e := s.db.InstanceSchedule(ctx, r.ID, created.ID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	s.now = func() time.Time { return *p.NextAt }
	if e = s.claimSchedule(ctx, p, start); e != nil {
		t.Fatal(e)
	}
	s.scheduleWG.Wait()
	runs, e := s.db.InstanceScheduleRuns(ctx, r.ID, p.ID)
	if e != nil || len(runs) != 1 {
		t.Fatal(e)
	}
	run, e := scheduleRunFromRow(runs[0])
	if e != nil || run.Steps[0].SaveOperationID == "" || run.Steps[0].OperationID != "" {
		t.Fatal(run, e)
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	s.advanceScheduleRun(ctx, run.ID, start)
	row, e := s.db.InstanceScheduleRun(ctx, run.ID)
	if e != nil {
		t.Fatal(e)
	}
	run, e = scheduleRunFromRow(row)
	if e != nil || run.Status != "completed" || run.Steps[0].SaveID == "" || w.submitted != 1 || w.last["source"] != "scheduled" {
		t.Fatal(run, w.last, e)
	}
	p, e = s.db.InstanceSchedule(ctx, r.ID, p.ID)
	if e != nil || p.Status != "completed" {
		t.Fatal(p, e)
	}
}

func TestMinecraftSaveStopAfterNodeSlot(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	w.snap.State = "running"
	w.snap.RunID = uuid.NewString()
	w.snap.RunMode = "native"
	result, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString(), Mode: "stopAndResume"})
	if e != nil {
		t.Fatal(e)
	}
	key := result.(store.SaveView).ID
	read := func() store.SaveOp {
		o, e := s.findSaveOp(ctx, r.ID, key)
		if e != nil {
			t.Fatal(e)
		}
		return o
	}
	if read().Power != "" {
		t.Fatal("排队前停服")
	}
	if e = s.advanceSave(ctx, read()); e != nil {
		t.Fatal(e)
	}
	o := read()
	power, e := s.readOperation(ctx, o.Power)
	if e != nil || power.RunID != w.snap.RunID || power.Steps[0].Action != nativeStopAction {
		t.Fatal(power, e)
	}
	if e = s.actorCanDispatch(ctx, power, r); e != nil {
		t.Fatal(e)
	}
	power.Status, power.StopMode = opCompleted, "exited"
	if e = s.writeOperation(ctx, &power, false); e != nil {
		t.Fatal(e)
	}
	w.snap.State = "stopped"
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed"}, nil
	}
	for range 4 {
		if e = s.advanceSave(ctx, read()); e != nil {
			t.Fatal(e)
		}
	}
	o = read()
	power, e = s.readOperation(ctx, o.Power)
	if e != nil || power.Action != "start" || o.Outcome != "failed" {
		t.Fatal(o, power, e)
	}
	power.Status, power.ResultRunID, power.ResultRunMode = opCompleted, uuid.NewString(), "native"
	if e = s.writeOperation(ctx, &power, false); e != nil {
		t.Fatal(e)
	}
	if e = s.advanceSave(ctx, o); e != nil {
		t.Fatal(e)
	}
	if o = read(); o.Status != "failed" || o.Resume != "已自动复开" {
		t.Fatal(o)
	}
}

func TestMinecraftSaveActivationRecoveryDoesNotPublishTwice(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	create := func(key, kind string, in SaveInput) store.SaveOp {
		v, e := s.CreateSave(ctx, a, r.ID, key, kind, in)
		if e != nil {
			t.Fatal(e)
		}
		o, e := s.findSaveOp(ctx, r.ID, v.(store.SaveView).ID)
		if e != nil {
			t.Fatal(e)
		}
		return o
	}
	step := func(o store.SaveOp) store.SaveOp {
		if e := s.advanceSave(ctx, o); e != nil {
			t.Fatal(e)
		}
		o, e := s.findSaveOp(ctx, r.ID, o.ID)
		if e != nil {
			t.Fatal(e)
		}
		return o
	}
	b := step(step(create("", "backup", SaveInput{RequestID: uuid.NewString()})))
	p, e := s.SaveCatalog(ctx, a, r.ID, b.SaveID, "preview", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	op := step(create(b.SaveID, "activate", SaveInput{RequestID: uuid.NewString(), Token: p.(map[string]any)["previewToken"].(string), Version: 1}))
	original := w.task
	w.task = func(n, p, a, r, t string) (instancewire.TaskResult, error) {
		result, e := original(n, p, a, r, t)
		result.Result["cleanupPending"] = true
		return result, e
	}
	op = step(op)
	if op.Status != "needsReview" || !op.Published {
		t.Fatal(op)
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "recover", SaveInput{Action: "finishCleanup"}); e != nil {
		t.Fatal(e)
	}
	op, e = s.findSaveOp(ctx, r.ID, op.ID)
	if e != nil {
		t.Fatal(e)
	}
	op = step(op)
	if w.last["targetOpId"] != op.ID || w.last["operation"] != "recover" {
		t.Fatal(w.last)
	}
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"committed": true}}, nil
	}
	op = step(op)
	items, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(items) != 2 || op.Status != "succeeded" {
		t.Fatal(items, op, e)
	}
}

func TestMinecraftSaveExpiredImportCleanupReleasesLock(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == "file.instanceTransferRevoke" {
			return map[string]any{}, nil
		}
		if action == fileAction {
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	if op.Phase != "upload" {
		t.Fatal(op)
	}
	if _, e = s.Power(ctx, a, r.ID, "start"); !errors.Is(e, ErrConflict) {
		t.Fatal("排队导入仍应占用实例独占锁", e)
	}
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		if !upload || path != uploadPath(op.ID) || node != r.NodeID {
			t.Fatal(node, path, upload)
		}
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_IN_PROGRESS}, nil
	}
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	stored, e := s.findSaveOp(ctx, r.ID, op.ID)
	if e != nil || stored.Transfer != ticket.(FileTransferTicket).ID {
		t.Fatal(stored, e)
	}
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": map[string]any{"hostPath": r.WorkDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}}, nil
		case "file.instanceTransferRevoke":
			return map[string]any{}, nil
		case instancewire.SaveAction:
			w.lastCleanup = m
			return map[string]any{"taskId": "cleanup-task"}, nil
		}
		t.Fatal(action, m)
		return nil, nil
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction || request == "" || task == "" {
			t.Fatal(action, request, task)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: task}, nil
	}
	now = start.Add(time.Hour + time.Minute)
	s.reapSaveTransfers(ctx)
	s.scheduleWG.Wait()
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live, e := s.findSaveOp(ctx, r.ID, op.ID)
	if e != nil {
		t.Fatal(e)
	}
	if live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("过期导入最终应取消并释放锁：%+v", live)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatal("取消/过期后必须派发 cleanup 清理暂存", w.lastCleanup)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("过期导入清理结束后独占锁应已释放：%v %v", busy, e)
	}
}

// BLOCKER 5：过期导出包由后台非独占清理回收，绝不把已成功导出改回占用独占锁的前台状态；
// 管理员改为通用预设后清理仍按原绑定完成，且期间实例可正常启动。
func TestMinecraftSaveExpiredExportPackageIsReclaimed(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	// 时钟前跳超过夹具默认 15 分钟到期；回收前须保证实例本身仍有效。
	r.ExpiresAt = new(now.Add(3 * time.Hour))
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "export", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction {
			t.Fatal(action)
		}
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"exportRelPath": exportPath(op.ID), "edition": "java"}}, nil
	}
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	if op.Status != "succeeded" || op.Phase != "succeeded" {
		t.Fatalf("导出应先正常完成：%+v", op)
	}
	// 改为通用预设：saveContext 不再可用，后台清理必须仍按原节点登记与目录绑定执行。
	r.GamePresetID = ""
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("已成功导出不得占用独占锁：%v %v", busy, e)
	}
	if _, e := s.Power(ctx, a, r.ID, "start"); e != nil {
		t.Fatalf("清理登记期间实例必须可正常启动：%v", e)
	}
	w.lastCleanup = nil
	now = start.Add(time.Hour + time.Minute)
	s.reapSaveTransfers(ctx)
	s.scheduleWG.Wait()
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "succeeded" || live.Phase != "expired" {
		t.Fatalf("过期导出包应后台回收并保留成功状态：%+v", live)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatal("回收必须按原编号派发 cleanup 清理临时包", w.lastCleanup)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("回收完成后独占锁应保持空闲：%v %v", busy, e)
	}
}

// BLOCKER 1 / BLOCKER 5：过期导出包由后台非独占清理回收。旧提交键明确 failed 后必须
// 换新提交键按原 targetOpId 重发；unknown 等未知结果时保留原键继续核对。失败期间保持
// status=succeeded、phase=expire 的非阻塞待清理状态，可重试且绝不锁死实例。
func TestMinecraftSaveExpiredExportCleanupStaysNonBlocking(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	r.ExpiresAt = new(now.Add(6 * time.Hour))
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "export", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"exportRelPath": exportPath(op.ID), "edition": "java"}}, nil
	}
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	now = start.Add(time.Hour + time.Minute)
	s.reapSaveTransfers(ctx)
	s.scheduleWG.Wait()
	// 固定旧提交键（第一次 Dispatch）在假线缆上始终返回明确 failed 终态，
	// 绝不把旧键的终态改写成 succeeded；只有换新键后才允许成功。
	var keys []string
	w.submit = func(m map[string]any) (string, error) {
		keys = append(keys, str(m, "requestId"))
		return "task-" + str(m, "requestId"), nil
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if len(keys) > 0 && request == keys[0] {
			return instancewire.TaskResult{State: "failed", Message: "目录绑定已变化"}, nil
		}
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	// 对照：结果 unknown（非明确失败）时不得清空提交键，也不得再发新提交键。
	if len(keys) != 1 {
		t.Fatalf("第一步只应派发一次清理：%v", keys)
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Dispatch != keys[0] || live.TaskID == "" {
		t.Fatalf("派发后应记录原提交键与任务编号：%+v keys=%v", live, keys)
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown"}, nil
	}
	submitted := w.submitted
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, op.ID)
	if len(keys) != 1 || live.Dispatch != keys[0] || w.submitted != submitted {
		t.Fatalf("unknown 结果必须保留原提交键且不换键重发：%+v keys=%v", live, keys)
	}
	// 旧键明确失败：清理器必须生成新的 Dispatch 提交键，沿用原 targetOpId 重新发起清理。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if request == keys[0] {
			return instancewire.TaskResult{State: "failed", Message: "目录绑定已变化"}, nil
		}
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, op.ID)
	if live.Status != "succeeded" || live.Phase != "expire" || live.Dispatch != "" || live.TaskID != "" {
		t.Fatalf("明确失败后应清空两个提交键并保持非阻塞待清理状态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("待清理状态绝不能占用独占锁：%v %v", busy, e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if len(keys) != 2 || keys[1] == keys[0] {
		t.Fatalf("旧键明确失败后必须生成新的提交键重发清理：%v", keys)
	}
	if str(w.lastCleanup, "targetOpId") != op.ID || w.lastCleanup["operation"] != "cleanup" {
		t.Fatalf("重发的清理必须沿用原 targetOpId：%+v", w.lastCleanup)
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Dispatch != keys[1] {
		t.Fatalf("重发应记录新提交键：%+v", live)
	}
	// 节点恢复后第 2 次清理成功并标记 expired。
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "succeeded" || live.Phase != "expired" {
		t.Fatalf("新键清理成功后应标记 expired：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("回收完成后独占锁应保持空闲：%v %v", busy, e)
	}
}

// BLOCKER 1：finalize 后的导入必须正常派发 normalize 并入库，不再被上传等待分支拦截。
func TestMinecraftSaveFinalizeImportReachesReady(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	baseCall := w.call
	binding := r.Directories[0].Binding
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		if !upload || path != uploadPath(op.ID) {
			t.Fatal(node, path, upload)
		}
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	if stored, e := s.findSaveOp(ctx, r.ID, op.ID); e != nil || stored.Transfer != ticket.(FileTransferTicket).ID {
		t.Fatal(stored, e)
	}
	// 节点确认上传完成且字节数一致。
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 123}, nil
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "finalize", SaveInput{Transfer: ticket.(FileTransferTicket).ID}); e != nil {
		t.Fatal(e)
	}
	finalized := saveRead(t, s, r.ID, op.ID)
	if finalized.Phase != "waiting" || finalized.Status != "queued" {
		t.Fatalf("finalize 后应进入待派发状态：%+v", finalized)
	}
	// 调度推进：finalize 后的导入必须派发 normalize，而不是在等待分支空转或被到期取消。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		item := map[string]any{"saveId": w.last["saveId"], "libraryId": w.last["libraryId"], "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split"}
		return instancewire.TaskResult{State: "succeeded", Result: item}, nil
	}
	for range 3 {
		if e = s.advanceSave(ctx, saveRead(t, s, r.ID, op.ID)); e != nil {
			t.Fatal(e)
		}
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "succeeded" {
		t.Fatalf("finalize 后必须完成 normalize 入库：%+v", live)
	}
	if w.last["operation"] != "normalize" || str(w.last, "inputRelPath") != uploadPath(op.ID) {
		t.Fatalf("必须按原暂存路径派发 normalize：%+v", w.last)
	}
	rows, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(rows) != 1 || rows[0].State != "ready" || rows[0].Size != 123 || rows[0].Source != "import" {
		t.Fatalf("导入存档应就绪入库：%+v %v", rows, e)
	}
}

// finalizeImport prepares a confirmed upload (phase=waiting) for BLOCKER 5 scenarios.
func finalizeImport(t *testing.T, s *Service, w *saveTestWire, a Actor, r Record) store.SaveView {
	t.Helper()
	ctx := t.Context()
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == fileAction {
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		if !upload || path != uploadPath(op.ID) {
			t.Fatal(node, path, upload)
		}
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 123}, nil
	}
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "finalize", SaveInput{Transfer: ticket.(FileTransferTicket).ID}); e != nil {
		t.Fatal(e)
	}
	finalized := saveRead(t, s, r.ID, op.ID)
	if finalized.Phase != "waiting" || finalized.Status != "queued" {
		t.Fatalf("finalize 后应进入待派发状态：%+v", finalized)
	}
	return op
}

// BLOCKER 5：已确认上传的导入在排队期间用户退出登录时必须保持 failed 并自动进入
// 后台清理队列回收暂存 ZIP，绝不直接终态遗留 8 GiB 暂存文件。
func TestMinecraftSaveFinalizedImportLogoutQueuesCleanup(t *testing.T) {
	s, w, a, token, r := saveFixtureWithToken(t)
	ctx := t.Context()
	op := finalizeImport(t, s, w, a, r)
	// 清理任务先保持运行中：同帧被 CleanupSaveOps 抢先轮询也稳定停在 cleanup 中间态。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "running"}, nil
	}
	// 排队期间注销用户会话（模拟退出登录）。
	if e := s.db.RevokeSession(token); e != nil {
		t.Fatal(e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "failed" || live.Phase != "cleanup" {
		t.Fatalf("授权失效后应保持 failed 并进入清理队列：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("failed 清理状态绝不能占用独占锁：%v %v", busy, e)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatalf("必须向原绑定节点派发 cleanup：%+v", w.lastCleanup)
	}
	if w.lastCleanup["scope"] == nil || w.lastCleanup["edition"] != "java" || w.lastCleanup["layoutHint"] != "split" {
		t.Fatalf("cleanup 必须按原目录绑定与版别派发：%+v", w.lastCleanup)
	}
	if w.last["operation"] == "normalize" {
		t.Fatal("授权失效后不得再派发 normalize")
	}
	// 放行清理任务并推进，验证最终收尾。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live = saveRead(t, s, r.ID, op.ID)
	if live.Status != "failed" || live.Phase != "failed" {
		t.Fatalf("清理完成后应保持 failed 终态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 5：已确认上传的导入在排队期间节点/上下文前置检查失败（如预设切换为通用
// 预设）时同样保持 failed 并自动进入后台清理队列，暂存目录被回收。
func TestMinecraftSaveFinalizedImportContextFailureQueuesCleanup(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	op := finalizeImport(t, s, w, a, r)
	// 清理任务先保持运行中：同帧被 CleanupSaveOps 抢先轮询也稳定停在 cleanup 中间态。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "running"}, nil
	}
	// 实例切换为非 Minecraft 通用预设：saveContext 前置检查失败。
	r.GamePresetID = ""
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "failed" || live.Phase != "cleanup" {
		t.Fatalf("前置检查失败后应保持 failed 并进入清理队列：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("failed 清理状态绝不能占用独占锁：%v %v", busy, e)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatalf("必须按原绑定派发 cleanup 回收暂存文件：%+v", w.lastCleanup)
	}
	if w.last["operation"] == "normalize" {
		t.Fatal("前置检查失败后不得再派发 normalize")
	}
	// 放行清理任务并推进，验证最终收尾。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live = saveRead(t, s, r.ID, op.ID)
	if live.Status != "failed" || live.Phase != "failed" {
		t.Fatalf("清理完成后应保持 failed 终态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 6：淘汰删除遇 Agent 日志创建前的明确引用冲突时退回 rotate 等待引用释放并延后重试。
func TestMinecraftSaveRetiringReferenceConflictRetriesRotation(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	adminUser, e := s.db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	if _, e := s.BackupSettings(ctx, Actor{User: adminUser.User, Recheck: func() error { return nil }}, r.ID, &SaveInput{Version: 1, Max: new(int64(1))}); e != nil {
		t.Fatal(e)
	}
	count := int64(2)
	created, e := s.CreateSchedule(ctx, a, r.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "轮换备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: &count, Actions: []ScheduleAction{{Type: "backup"}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	deleteFails, deleteCalls := 0, 0
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if w.last["operation"] == "delete" {
			deleteCalls++
			if deleteFails > 0 {
				deleteFails--
				return instancewire.TaskResult{State: "failed", Message: "存档操作失败：目录正被文件管理占用（未创建未决日志）"}, nil
			}
		}
		item := map[string]any{"saveId": w.last["saveId"], "libraryId": w.last["libraryId"], "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split"}
		return instancewire.TaskResult{State: "succeeded", Result: item}, nil
	}
	claim := func() (string, time.Time) {
		p, e := s.db.InstanceSchedule(ctx, r.ID, created.ID)
		if e != nil || p.NextAt == nil {
			t.Fatal(e)
		}
		started := s.now()
		now := *p.NextAt
		s.now = func() time.Time { return now }
		if e = s.claimSchedule(ctx, p, started); e != nil {
			t.Fatal(e)
		}
		s.scheduleWG.Wait()
		runs, e := s.db.InstanceScheduleRuns(ctx, r.ID, created.ID)
		if e != nil || len(runs) == 0 {
			t.Fatal(runs, e)
		}
		return runs[len(runs)-1].ID, started
	}
	drive := func(runID string, started time.Time, until func() bool) {
		for range 10 {
			s.dispatchSaveQueue(ctx)
			s.scheduleWG.Wait()
			s.advanceScheduleRun(ctx, runID, started)
			s.scheduleWG.Wait()
			if until != nil && until() {
				return
			}
		}
	}

	// 第一轮：入库首个备份。
	runID, started := claim()
	drive(runID, started, nil)
	rows, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(rows) != 1 || rows[0].State != "ready" {
		t.Fatalf("第一轮备份应入库：%+v %v", rows, e)
	}
	retiring := rows[0].ID

	// 第二轮：打包成功后首个备份进入 retiring，淘汰删除遇日志创建前的引用冲突退回 rotate。
	deleteFails = 1
	runID, started = claim()
	ops, e := s.db.SaveOps(ctx, r.ID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	op := ops[0]
	drive(runID, started, func() bool { return deleteCalls >= 1 })
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "running" || live.Phase != "rotate" || live.Retiring != "" || live.Dispatch != "" {
		t.Fatalf("引用冲突必须退回 rotate 等待重试，不得 needsReview：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("轮换未完成前独占锁应保持：%v %v", busy, e)
	}
	// 淘汰目标存在活跃下载引用时延后重试删除。
	now := s.now()
	receipt := fileReceipt{
		FileOperationView: FileOperationView{ID: uuid.NewString()},
		ActorID:           a.User.ID, ActorRole: a.User.Role, Session: a.SessionID,
		Instance: r.ID, Node: r.NodeID, NodeName: r.NodeName, Action: "download",
		FilePath: savePath(retiring), TransferUntil: now.Add(time.Hour),
		TransferState: &FileTransferView{Status: "ready", BytesTransferred: "0"},
	}
	raw, e := json.Marshal(receipt)
	if e != nil {
		t.Fatal(e)
	}
	if added, e := s.db.AddInstanceFileReceipt(ctx, receipt.ID, now.Add(time.Hour), new(now.Add(5*time.Second)), raw); e != nil || !added {
		t.Fatal(added, e)
	}
	before := w.submitted
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, op.ID)); e != nil {
		t.Fatal(e)
	}
	if w.submitted != before {
		t.Fatal("活跃下载引用未释放前不得重试删除")
	}
	receipt.TransferState.Status = "completed"
	raw, _ = json.Marshal(receipt)
	if e = s.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
		t.Fatal(e)
	}
	drive(runID, started, func() bool { return saveRead(t, s, r.ID, op.ID).Status == "succeeded" })
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "succeeded" {
		t.Fatalf("引用释放后应完成淘汰轮换：%+v", live)
	}
	rows, e = s.db.Saves(ctx, r.ID)
	if e != nil || len(rows) != 1 || rows[0].ID == retiring {
		t.Fatalf("旧备份应被淘汰删除：%+v %v", rows, e)
	}
}

// BLOCKER 7：清理回执不明或节点离线满 1 小时后，清理项仍会被扫描并转可恢复的待核查态。
func TestMinecraftSaveCleanupTimeoutBecomesReviewable(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke", fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 0}, nil
	}
	if _, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false); e != nil {
		t.Fatal(e)
	}
	stored := saveRead(t, s, r.ID, op.ID)
	if e = s.queueImportCleanup(ctx, stored, "canceled", "导入已取消"); e != nil {
		t.Fatal(e)
	}
	stored = saveRead(t, s, r.ID, op.ID)
	if stored.Status != "canceled" || stored.Phase != "cleanup" || stored.Dispatch == "" {
		t.Fatalf("取消后应登记清理意图：%+v", stored)
	}
	// 节点持续不可达：清理回执不明。
	unreachable := true
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if unreachable {
			return instancewire.TaskResult{State: "unknown"}, nil
		}
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	now = start.Add(time.Hour + time.Minute)
	r.ExpiresAt = new(now.Add(3 * time.Hour))
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "needsReview" {
		t.Fatalf("清理超时必须转可核查状态而不是永久滞留：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("待核查清理应继续占用独占锁等待恢复：%v %v", busy, e)
	}
	// 节点恢复后经 recover 收尾完成清理。
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "recover", SaveInput{Action: "finishCleanup"}); e != nil {
		t.Fatal(e)
	}
	unreachable = false
	for range 4 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("节点恢复后清理应完成并释放锁：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 2：导入清理取得 taskId 后节点离线（真实 GetTask 返回非 nil gRPC 错误）时
// 不得绕过 Deadline；超期必须转 needsReview 并保留原编号供核查，恢复后仍可按原键收尾。
func TestMinecraftSaveImportCleanupOfflineDeadlineBecomesReviewable(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke", fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 0}, nil
	}
	if _, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false); e != nil {
		t.Fatal(e)
	}
	stored := saveRead(t, s, r.ID, op.ID)
	if e = s.queueImportCleanup(ctx, stored, "canceled", "导入已取消"); e != nil {
		t.Fatal(e)
	}
	stored = saveRead(t, s, r.ID, op.ID)
	if stored.Status != "canceled" || stored.Phase != "cleanup" || stored.Dispatch == "" || stored.TaskID == "" {
		t.Fatalf("取消后应登记清理意图并派发：%+v", stored)
	}
	// 节点持续离线：真实 gRPC Unavailable 错误（非 unknown + nil）。
	offline := true
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if offline {
			return instancewire.TaskResult{}, status.Error(codes.Unavailable, "节点连接不可用")
		}
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "canceled" || live.Phase != "cleanup" || live.Dispatch == "" || live.TaskID == "" {
		t.Fatalf("未超期的离线查询必须保留原状态与原编号：%+v", live)
	}
	// 推进时钟超过 1 小时 Deadline：离线查询同样必须落入可核查状态。
	now = start.Add(time.Hour + time.Minute)
	r.ExpiresAt = new(now.Add(3 * time.Hour))
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, op.ID)
	if live.Status != "needsReview" {
		t.Fatalf("离线查询超期必须转可核查状态而不是永久滞留：%+v", live)
	}
	if live.Dispatch == "" || live.TaskID == "" {
		t.Fatalf("离线超时转核查时必须保留原提交键与任务编号供核查：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("待核查清理应继续占用独占锁等待恢复：%v %v", busy, e)
	}
	// 节点恢复后经 recover 按原编号收尾完成清理。
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "recover", SaveInput{Action: "finishCleanup"}); e != nil {
		t.Fatal(e)
	}
	offline = false
	for range 4 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("节点恢复后清理应完成并释放锁：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 2：导入清理提交持续被节点明确拒绝时不得无限重试；超过 1 小时 Deadline
// 必须停止重试并转入可核查状态。
func TestMinecraftSaveImportCleanupRejectionDeadlineStopsRetry(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke", fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 0}, nil
	}
	if _, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false); e != nil {
		t.Fatal(e)
	}
	stored := saveRead(t, s, r.ID, op.ID)
	// 提交持续收到明确拒绝（FailedPrecondition）。
	w.submit = func(m map[string]any) (string, error) {
		return "", status.Error(codes.FailedPrecondition, "节点拒绝清理存档临时文件")
	}
	if e = s.queueImportCleanup(ctx, stored, "canceled", "导入已取消"); e != nil {
		t.Fatal(e)
	}
	stored = saveRead(t, s, r.ID, op.ID)
	if stored.Status != "canceled" || stored.Phase != "cleanup" || stored.Dispatch != "" || stored.TaskID != "" {
		t.Fatalf("明确拒绝后应清空提交键等待重试：%+v", stored)
	}
	// 未超期时每轮继续重试提交。
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if stored = saveRead(t, s, r.ID, op.ID); stored.Status != "canceled" || stored.Phase != "cleanup" {
		t.Fatalf("未超期的明确拒绝应保持待清理状态重试：%+v", stored)
	}
	// 推进时钟超过 1 小时 Deadline：必须停止无限重试并转可核查状态。
	before := w.submitted
	now = start.Add(time.Hour + time.Minute)
	r.ExpiresAt = new(now.Add(3 * time.Hour))
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if w.submitted != before {
		t.Fatalf("超期后不得继续重试提交清理：before=%d after=%d", before, w.submitted)
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "needsReview" {
		t.Fatalf("持续明确拒绝超期必须转可核查状态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("待核查清理应占用独占锁等待恢复：%v %v", busy, e)
	}
}

// BLOCKER 3：取消导入释放独占后实例改为通用预设，后台清理失败转 needsReview 后，
// 管理员 recover 必须把操作送回按原登记/原目录绑定/targetOpId 的后台清理路径，
// 不再依赖 saveContext 的预设检查；清理完成后操作结束、锁释放，实例可正常启动。
func TestMinecraftSaveCleanupRecoverSurvivesGenericPreset(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	start := s.now()
	now := start
	s.now = func() time.Time { return now }
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke", fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 123}, nil
	}
	if _, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false); e != nil {
		t.Fatal(e)
	}
	// 取消导入：进入后台清理并立即释放独占锁。
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "cancel", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "canceled" || live.Phase != "cleanup" {
		t.Fatalf("取消后应进入后台清理状态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("取消后的后台清理不得占用独占锁：%v %v", busy, e)
	}
	// 清理排队期间实例被切换为非 Minecraft 通用预设。
	r.GamePresetID = ""
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	// 后台清理明确失败转 needsReview（重新占用独占锁）。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed", Message: "目录绑定已变化"}, nil
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "needsReview" {
		t.Fatalf("清理明确失败应转可核查状态：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("待核查清理应占用独占锁：%v %v", busy, e)
	}
	// 管理员 recover：即使实例当前仍是通用预设，也必须成功送回后台清理路径。
	admin, e := s.db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	adminActor := Actor{User: admin.User, Recheck: func() error { return nil }}
	w.lastCleanup = nil
	if _, e = s.SaveOperations(ctx, adminActor, r.ID, op.ID, "recover", SaveInput{Action: "finishCleanup"}); e != nil {
		t.Fatalf("通用预设下管理员必须仍可恢复暂存清理：%v", e)
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "canceled" || live.Phase != "cleanup" {
		t.Fatalf("恢复应送回后台清理路径而不是 advanceSave：%+v", live)
	}
	// 节点恢复后按原目录绑定与 targetOpId 派发清理并完成。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	for range 4 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	if live = saveRead(t, s, r.ID, op.ID); live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("恢复后的清理应完成并释放锁：%+v", live)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatalf("恢复必须按原编号派发 cleanup：%+v", w.lastCleanup)
	}
	if w.lastCleanup["scope"] == nil || w.lastCleanup["edition"] != "java" || w.lastCleanup["layoutHint"] != "split" {
		t.Fatalf("恢复的清理必须按原目录绑定与版别派发：%+v", w.lastCleanup)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁应释放：%v %v", busy, e)
	}
	if _, e := s.Power(ctx, a, r.ID, "start"); e != nil {
		t.Fatalf("清理完成后实例必须可正常启动：%v", e)
	}
}

func TestMinecraftSaveCrossInstanceGetIsNotFound(t *testing.T) {
	s, _, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	other := Record{ID: uuid.NewString(), NodeID: r.NodeID, NodeName: "节点乙", Provider: r.Provider, RemoteID: uuid.NewString(), Name: "实例乙", WorkDir: r.WorkDir, MemberIDs: r.MemberIDs, ExpiresAt: r.ExpiresAt, Directories: r.Directories}
	if e = s.put(ctx, other); e != nil {
		t.Fatal(e)
	}
	if e = s.db.SaveInstance(ctx, other.ID, other.NodeID, other.Provider, other.RemoteID, []byte(`{}`)); e != nil {
		t.Fatal(e)
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "get", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	if _, e = s.SaveOperations(ctx, a, other.ID, op.ID, "get", SaveInput{}); !errors.Is(e, ErrNotFound) && !errors.Is(e, ErrConflict) {
		t.Fatalf("跨实例 GET 必须拒绝，不得泄露其他实例回执：%v", e)
	}
}
