package instances

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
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

// blockerSaveNode 提供满足存档协议与异步电源能力的节点能力清单。
type blockerSaveNode struct{ pb.NodeServiceClient }

func (blockerSaveNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{
		{PluginId: instancewire.Files, PluginVersion: "0.2.3", Actions: []*pb.Action{{Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true}, {Name: "file.instanceSaveCapabilities"}}},
		{PluginId: instancewire.Native, Actions: []*pb.Action{{Name: startAction, Asynchronous: true}, {Name: nativeStopAction, Asynchronous: true}}},
	}}, nil
}

// blockerFixtureConfig 控制 blocker 固件的行为。
type blockerFixtureConfig struct {
	presetOld       bool // 预置一份旧备份
	shrinkLimit     bool // 实例备份上限收缩到 1
	running         bool // 实例处于运行中（配合 stopAndResume）
	bindDirectories bool // true = Directories 携带绑定对象；false = 正式 minecraftInstall 只登记路径
}

// blockerSaveFixture 搭建单节点单实例的存档固件，可模拟正式 minecraftInstall
// 实例（Directories 只登记 Path、无绑定对象）的定时备份全流程。
type blockerSaveFixture struct {
	s              *Service
	wire           *saveScheduleWire
	g              *catalogTestWire
	db             *store.Store
	instanceID     string
	nodeID         string
	binding        map[string]any
	workDir        string
	owner          store.User
	ownerActor     Actor
	admin          store.User
	lastSave       map[string]any
	powerActions   []string
	deletes        []string
	deleteKey      string
	packKey        string
	recoverInputs  []map[string]any
	cleanupSubmits []map[string]any
	receiptUnknown bool
	resolveProof   map[string]any
}

func newBlockerSaveFixture(t *testing.T, cfg blockerFixtureConfig) *blockerSaveFixture {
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
	adminUser, e := db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	state, runID := "stopped", uuid.NewString()
	if cfg.running {
		state = "running"
	}
	record := Record{ID: instanceID, NodeID: nodeID, NodeName: "调度节点", Provider: instancewire.Native, RemoteID: remoteID, Name: "测试实例",
		Mode: "native", WorkDir: workDir, GamePresetID: "builtin:paper", State: state, RunID: runID, RunMode: "native", Version: 1, Revision: 1,
		MemberIDs: []int64{ownerUser.ID}, ExpiresAt: new(now.Add(time.Hour))}
	if cfg.bindDirectories {
		record.Directories = []Directory{{Path: workDir, Binding: binding}}
	} else {
		// 正式 minecraftInstall 实例形态：目录只登记 Path，没有绑定对象。
		record.Directories = []Directory{{Path: workDir}}
	}
	if e = (&Service{db: db}).put(ctx, record); e != nil {
		t.Fatal(e)
	}
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: blockerSaveNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, nodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	if cfg.running {
		caps.ByMode["native"] = instancewire.ModeCaps{GracefulStop: true, ManagedStdin: true, SendCommand: true}
	}
	snap := instancewire.Snapshot{ID: remoteID, Name: record.Name, Mode: "native", State: state, RunID: runID, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "managedStdin": true, "cwd": workDir}, RunManagedStdin: true}
	g := &catalogTestWire{c: caps, snap: snap}
	f := &blockerSaveFixture{g: g, db: db, instanceID: instanceID, nodeID: nodeID, binding: binding, workDir: workDir,
		owner: ownerUser.User, admin: adminUser.User, resolveProof: binding["proof"].(map[string]any)}
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": nodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			proof := f.resolveProof
			if proof == nil {
				proof = map[string]any{"identity": "node-root-inode", "birth": "root-birth"}
			}
			return map[string]any{"nodeId": nodeID, "binding": map[string]any{"hostPath": f.workDir, "filePath": "/instance", "generation": "authorized", "proof": proof, "canRemove": true}}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{}, "itemsScanned": false, "nextItemsCursor": "", "pendingOps": []any{}}, nil
		}
		return nil, nil
	}
	wire := &saveScheduleWire{catalogTestWire: g}
	s := New(db, wire, nil, nil)
	s.now = func() time.Time { return now }
	f.wire, f.s = wire, s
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
	if cfg.shrinkLimit {
		limit, e := db.BackupLimit(ctx, instanceID)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = s.BackupSettings(ctx, Actor{User: adminUser.User, Recheck: func() error { return nil }}, instanceID, &SaveInput{Version: limit.Version, Max: new(int64(1))}); e != nil {
			t.Fatal(e)
		}
	}
	wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action != instancewire.SaveAction {
			f.powerActions = append(f.powerActions, action)
			return "power-" + request, nil
		}
		f.lastSave = input
		switch input["operation"] {
		case "delete":
			f.deleteKey = request
			f.deletes = append(f.deletes, str(input, "saveId"))
		case "recover":
			f.recoverInputs = append(f.recoverInputs, input)
		case "cleanup":
			f.cleanupSubmits = append(f.cleanupSubmits, input)
		default:
			f.packKey = request
		}
		return "save-" + request, nil
	}
	wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
		return f.saveTaskResult(plugin, action, request, taskID)
	}
	if cfg.presetOld {
		in := SaveInput{RequestID: uuid.NewString()}
		if cfg.running {
			// 运行中实例用热备方式预置旧备份，避免停服模式冲突。
			in.Mode = "javaBestEffort"
		}
		out, e := s.CreateSave(ctx, f.ownerActor, instanceID, "", "backup", in)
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
	}
	return f
}

// saveTaskResult 默认任务回执：入库成功；recover 默认确认已提交；receiptUnknown 模拟回执不明。
func (f *blockerSaveFixture) saveTaskResult(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
	if action != instancewire.SaveAction {
		return instancewire.TaskResult{}, errors.New("不应查询非存档任务：" + action)
	}
	if f.receiptUnknown {
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	ops, e := f.s.db.SaveOps(context.Background(), f.instanceID, "")
	if e != nil || len(ops) == 0 {
		return instancewire.TaskResult{State: "failed"}, nil
	}
	if str(f.lastSave, "operation") == "recover" {
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"committed": true}}, nil
	}
	return instancewire.TaskResult{State: "succeeded", TaskID: taskID, Result: map[string]any{
		"committed": true, "saveId": ops[0].SaveID, "libraryId": ops[0].Library, "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split",
	}}, nil
}

func (f *blockerSaveFixture) adminActor(t *testing.T) Actor {
	t.Helper()
	_, token, e := f.db.Login(f.admin.Username, "fixture-admin-password", time.Hour)
	if e != nil {
		t.Fatal(e)
	}
	sess, e := f.db.InstanceSessionID(t.Context(), token, f.admin.ID)
	if e != nil {
		t.Fatal(e)
	}
	return Actor{User: f.admin, SessionID: sess, Recheck: func() error { _, err := f.db.Session(token); return err }}
}

// blockerClaim 创建一次性定时备份计划并在触发点领取执行记录。
func blockerClaim(t *testing.T, f *blockerSaveFixture, mode string) (string, string, store.SaveOp, time.Time) {
	t.Helper()
	ctx := t.Context()
	count := int64(1)
	created, e := f.s.CreateSchedule(ctx, f.ownerActor, f.instanceID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "blocker 备份", Rule: ScheduleRule{Type: "interval", TimeZone: "UTC", IntervalSeconds: 3}, RemainingRuns: &count,
		Actions: []ScheduleAction{{Type: "backup", Mode: mode}},
	}})
	if e != nil {
		t.Fatal(e)
	}
	p, e := f.db.InstanceSchedule(ctx, f.instanceID, created.ID)
	if e != nil || p.NextAt == nil {
		t.Fatal(e)
	}
	started := f.s.now()
	f.s.now = func() time.Time { return *p.NextAt }
	if e = f.s.claimSchedule(ctx, p, started); e != nil {
		t.Fatal(e)
	}
	f.s.scheduleWG.Wait()
	runs, e := f.db.InstanceScheduleRuns(ctx, f.instanceID, created.ID)
	if e != nil || len(runs) == 0 {
		t.Fatal(runs, e)
	}
	ops, e := f.s.db.SaveOps(ctx, f.instanceID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	return created.ID, runs[len(runs)-1].ID, ops[0], started
}

// blockerDrive 驱动存档队列、计划步骤与电源子操作直到条件满足。
func blockerDrive(t *testing.T, f *blockerSaveFixture, runID string, started time.Time, until func(store.SaveOp) bool) store.SaveOp {
	t.Helper()
	ctx := t.Context()
	var live store.SaveOp
	for range 40 {
		f.s.dispatchSaveQueue(ctx)
		f.s.scheduleWG.Wait()
		f.s.advanceScheduleRun(ctx, runID, started)
		f.s.scheduleWG.Wait()
		ops, e := f.s.operations(ctx, f.instanceID, true)
		if e != nil {
			t.Fatal(e)
		}
		for _, op := range ops {
			if e = f.s.advanceOperation(ctx, op.ID, f.instanceID); e != nil {
				t.Fatal(e)
			}
		}
		f.s.scheduleWG.Wait()
		live = blockerLive0(t, f)
		if until != nil && until(live) {
			return live
		}
	}
	return live
}

func blockerLive0(t *testing.T, f *blockerSaveFixture) store.SaveOp {
	t.Helper()
	ops, e := f.s.db.SaveOps(t.Context(), f.instanceID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	return ops[0]
}

// BLOCKER ① 场景 A：正式 minecraftInstall 实例（Directories 只登记 Path）首次定时
// 备份入库后没有 retiring 旧包，必须直接收尾 succeeded，绝不进 needsReview 死循环。
func TestBlockerInstallFirstScheduledBackupFinishesWithoutRetiring(t *testing.T) {
	f := newBlockerSaveFixture(t, blockerFixtureConfig{bindDirectories: false})
	ctx := t.Context()
	_, runID, _, started := blockerClaim(t, f, "")
	live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || !live.Published || live.Outcome != "succeeded" {
		t.Fatalf("首次定时备份入库后必须直接收尾成功，不得卡 needsReview：%+v", live)
	}
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].State != "ready" || rows[0].Source != "scheduled" {
		t.Fatalf("备份应入库就绪：%+v %v", rows, e)
	}
	if len(f.deletes) != 0 {
		t.Fatalf("无 retiring 旧包时不得派发删除：%v", f.deletes)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER ① 场景 B：满额定时备份（有 retiring 旧包）按原登记重新解析当前工作目录
// 并比对 Scope 与 proof，正常删除旧包收尾成功；工作目录对象确被替换时转 needsReview
// 且绝不删旧包。
func TestBlockerInstallRotateResolvesFreshBindingAndDeletesRetiring(t *testing.T) {
	for _, tc := range []struct {
		name         string
		replaceProof bool
	}{
		{"same-binding-deletes", false},
		{"replaced-binding-needs-review", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: false})
			ctx := t.Context()
			rows, e := f.db.Saves(ctx, f.instanceID)
			if e != nil || len(rows) != 1 {
				t.Fatal(rows, e)
			}
			oldSaveID := rows[0].ID
			_, runID, _, started := blockerClaim(t, f, "")
			// 用活跃下载引用挡住删除派发，稳定停在"已入库、带 retiring、未删除"的中态。
			now := f.s.now()
			receipt := fileReceipt{
				FileOperationView: FileOperationView{ID: uuid.NewString()},
				ActorID:           f.owner.ID, ActorRole: f.owner.Role, Session: "blocker-session",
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
			live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Published && o.Phase == "rotate" && o.Status == "running" })
			if !live.Published || live.Phase != "rotate" {
				t.Fatalf("定时备份应入库并进入收尾轮换：%+v", live)
			}
			parked, e := f.db.Saves(ctx, f.instanceID)
			retiring := ""
			for _, x := range parked {
				if x.ID == oldSaveID {
					retiring = x.State
				}
			}
			if e != nil || len(parked) != 2 || retiring != "retiring" {
				t.Fatalf("旧包应处于 retiring 待淘汰：%+v %v", parked, e)
			}
			if tc.replaceProof {
				// 工作目录对象在非独占期被同名替换：出生证明已变化。
				f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "replaced-birth"}
				live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
				if live.Status != "needsReview" {
					t.Fatalf("目录对象被替换必须转待核查：%+v", live)
				}
				if len(f.deletes) != 0 {
					t.Fatalf("目录被替换后不得派发删除 retiring 旧包：%v", f.deletes)
				}
				rows, e = f.db.Saves(ctx, f.instanceID)
				if e != nil || len(rows) != 2 {
					t.Fatalf("旧包必须原样保留待管理员核查：%+v %v", rows, e)
				}
				return
			}
			// 释放下载引用后按重新解析的原绑定完成淘汰删除并收尾成功。
			receipt.TransferState.Status = "completed"
			raw, _ = json.Marshal(receipt)
			if e = f.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
				t.Fatal(e)
			}
			live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
			if live.Status != "succeeded" || live.Outcome != "succeeded" {
				t.Fatalf("目录一致时必须完成淘汰并收尾成功：%+v", live)
			}
			if len(f.deletes) == 0 || f.deletes[len(f.deletes)-1] != oldSaveID {
				t.Fatalf("必须按重新解析的原绑定派发删除 retiring 旧包：%v", f.deletes)
			}
			rows, e = f.db.Saves(ctx, f.instanceID)
			if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
				t.Fatalf("旧包应被淘汰删除且新备份就绪：%+v %v", rows, e)
			}
			if len(f.powerActions) != 0 {
				t.Fatalf("收尾淘汰不得派发电源动作：%v", f.powerActions)
			}
		})
	}
}

// BLOCKER ②：运行中实例 stopAndResume 满额备份入库进入 resume（Rotate=true）后，
// 修改计划或封禁主人导致失权时，不得把已入库结果错转 failed，也不得自动复开电源；
// 操作应自动转入 rotate 删除 retiring 旧包并收尾 succeeded。
func TestBlockerStopAndResumeFullBackupLosesAuthorizationStillRotates(t *testing.T) {
	for _, tc := range []struct {
		name   string
		modify string
	}{
		{"plan-modified", "plan"},
		{"owner-banned", "ban"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, running: true, bindDirectories: true})
			ctx := t.Context()
			rows, e := f.db.Saves(ctx, f.instanceID)
			if e != nil || len(rows) != 1 {
				t.Fatal(rows, e)
			}
			oldSaveID := rows[0].ID
			record, e := f.s.load(ctx, f.instanceID)
			if e != nil {
				t.Fatal(e)
			}
			// 停服任务回执：同代次正常退出。
			baseTask := f.wire.task
			f.wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
				if action == nativeStopAction {
					f.g.snap.State = "exited"
					reply := stopReply(record, record.RunID, "exited")
					return instancewire.TaskResult{State: "succeeded", Result: reply}, nil
				}
				return baseTask(plugin, action, request, taskID)
			}
			scheduleID, runID, _, started := blockerClaim(t, f, "stopAndResume")
			var live store.SaveOp
			for range 40 {
				f.s.dispatchSaveQueue(ctx)
				f.s.scheduleWG.Wait()
				f.s.advanceScheduleRun(ctx, runID, started)
				f.s.scheduleWG.Wait()
				ops, e := f.s.operations(ctx, f.instanceID, true)
				if e != nil {
					t.Fatal(e)
				}
				for _, op := range ops {
					if e = f.s.advanceOperation(ctx, op.ID, f.instanceID); e != nil {
						t.Fatal(e)
					}
				}
				f.s.scheduleWG.Wait()
				live = blockerLive0(t, f)
				if live.Published && live.Phase == "resume" && live.Rotate && live.Stopped {
					break
				}
			}
			if !live.Published || live.Phase != "resume" || !live.Rotate || !live.Stopped || live.Outcome != "succeeded" {
				t.Fatalf("停服备份应入库并进入待复开轮换：%+v", live)
			}
			// 失权触发：修改计划或封禁原主人。
			switch tc.modify {
			case "plan":
				p, e := f.db.InstanceSchedule(ctx, f.instanceID, scheduleID)
				if e != nil {
					t.Fatal(e)
				}
				p.Name = "停服备份-改名"
				if e = f.db.UpdateInstanceSchedule(ctx, p); e != nil {
					t.Fatal(e)
				}
			case "ban":
				if e := f.db.BanUser(f.admin.ID, f.owner.ID); e != nil {
					t.Fatal(e)
				}
			}
			live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
			if live.Status != "succeeded" || live.Outcome != "succeeded" {
				t.Fatalf("失权后已入库备份必须转入轮换并收尾成功，不得 failed/needsReview：%+v", live)
			}
			if live.Resume == "" || !strings.Contains(live.Resume, "未自动恢复") {
				t.Fatalf("未复开原服时必须留有说明：%+v", live)
			}
			for _, action := range f.powerActions {
				if action == startAction {
					t.Fatalf("失权后绝不能自动复开电源：%v", f.powerActions)
				}
			}
			if len(f.deletes) == 0 || f.deletes[len(f.deletes)-1] != oldSaveID {
				t.Fatalf("轮换必须删除 retiring 旧包：%v", f.deletes)
			}
			rows, e = f.db.Saves(ctx, f.instanceID)
			if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
				t.Fatalf("旧包应被淘汰且新备份就绪：%+v %v", rows, e)
			}
			if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
				t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
			}
		})
	}
}

// BLOCKER ③ 场景 A：淘汰删除提交后回执丢失进入 needsReview，管理员 recover(recheck)
// 的 targetOpId 必须等于删除任务的提交键（绝不是旧 pack 编号）；确认提交后删除库内
// retiring 行、回到 rotate 并收尾成功。
func TestBlockerRotateDeleteReceiptLostRecheckUsesDeleteDispatchKey(t *testing.T) {
	f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	_, runID, op, started := blockerClaim(t, f, "")
	live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return f.deleteKey != "" })
	if len(f.deletes) != 1 || f.deletes[0] != oldSaveID {
		t.Fatalf("应先派发一次删除：%v", f.deletes)
	}
	packKey := op.ID
	deleteKey := f.deleteKey
	// 删除提交后回执永久不明。
	f.receiptUnknown = true
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
	if live.Status != "needsReview" {
		t.Fatalf("删除回执不明应转待核查：%+v", live)
	}
	if live.Journal != deleteKey {
		t.Fatalf("淘汰删除的私有日志必须指向删除提交键：%s != %s（pack=%s）", live.Journal, deleteKey, packKey)
	}
	// 管理员核查恢复：恢复动作按删除编号定向。
	if _, e = f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("管理员必须可核查恢复淘汰删除：%v", e)
	}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 {
		t.Fatalf("应恰好派发一次恢复动作：%+v", f.recoverInputs)
	}
	if str(f.recoverInputs[0], "targetOpId") != deleteKey {
		t.Fatalf("recover.targetOpId 必须是删除提交键：%s != %s（pack=%s）", str(f.recoverInputs[0], "targetOpId"), deleteKey, packKey)
	}
	// Agent 确认删除已提交且无需再清理。
	f.receiptUnknown = false
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("确认删除提交后必须删除 retiring 行并收尾成功：%+v", live)
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
		t.Fatalf("retiring 旧行必须从库删除且新备份就绪：%+v %v", rows, e)
	}
	if len(f.powerActions) != 0 {
		t.Fatalf("收尾淘汰不得派发电源动作：%v", f.powerActions)
	}
}

// BLOCKER ③ 场景 B：删除回执丢失后管理员 recover(rollback) 且 Agent 返回已回滚时，
// 操作绝不转 failed，而是退回 rotate 重新发起删除并最终成功。
func TestBlockerRotateDeleteRollbackReturnsToRotateAndRetries(t *testing.T) {
	f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	_, runID, op, started := blockerClaim(t, f, "")
	live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return f.deleteKey != "" })
	firstDeleteKey := f.deleteKey
	// 删除提交后回执永久不明。
	f.receiptUnknown = true
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
	if live.Status != "needsReview" {
		t.Fatalf("删除回执不明应转待核查：%+v", live)
	}
	// 管理员回滚：Agent 明确返回淘汰删除已回滚（旧包仍在）。
	if _, e = f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, op.ID, "recover", SaveInput{Action: "rollback"}); e != nil {
		t.Fatalf("管理员必须可发起回滚：%v", e)
	}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 || str(f.recoverInputs[0], "action") != "rollback" {
		t.Fatalf("应派发回滚动作：%+v", f.recoverInputs)
	}
	if str(f.recoverInputs[0], "targetOpId") != firstDeleteKey {
		t.Fatalf("回滚必须按原删除编号定向：%s != %s", str(f.recoverInputs[0], "targetOpId"), firstDeleteKey)
	}
	// 回滚后：退回 rotate 重新派发删除并成功收尾，绝不变 failed。
	f.receiptUnknown = false
	f.wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction {
			return instancewire.TaskResult{}, errors.New("不应查询非存档任务：" + action)
		}
		if str(f.lastSave, "operation") == "recover" {
			return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"phase": "rolledBack"}}, nil
		}
		ops, e := f.s.db.SaveOps(ctx, f.instanceID, "")
		if e != nil || len(ops) == 0 {
			return instancewire.TaskResult{State: "failed"}, nil
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: taskID, Result: map[string]any{
			"committed": true, "saveId": ops[0].SaveID, "libraryId": ops[0].Library, "sha256": strings.Repeat("f", 64), "sizeBytes": 123, "edition": "java", "layout": "split",
		}}, nil
	}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" && len(f.deletes) >= 2 })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("回滚后退回 rotate 重试删除必须最终成功，绝不变 failed：%+v（deletes=%v）", live, f.deletes)
	}
	if len(f.deletes) < 2 || f.deletes[len(f.deletes)-1] != oldSaveID {
		t.Fatalf("回滚后必须重新派发删除 retiring 旧包：%v", f.deletes)
	}
	if f.deleteKey == firstDeleteKey {
		t.Fatal("重试删除必须使用新的提交键")
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
		t.Fatalf("旧包应最终被淘汰删除：%+v %v", rows, e)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 9：满额轮换在生成删除提交键前因目录解析被拒进入 needsReview 时，
// 库内 o.Retiring 必须保持为空、绝不与旧 pack 日志编号共存；管理员
// recover(finishCleanup)/recover(rollback) 必须被拒绝（ErrConflict），只有
// recover(recheck) 允许切回 rotate 重新核验并派发真正的 delete。绝不能拿旧
// pack 日志的 committed 回执误删 retiring 元数据并把节点旧包留成孤儿。
func TestBlockerRotateReviewBlocksStaleJournalRecover(t *testing.T) {
	f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: false})
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	_, runID, op, started := blockerClaim(t, f, "")
	// 用活跃下载引用挡住删除派发，稳定停在"已入库、带 retiring、未删除"的中态。
	now := f.s.now()
	receipt := fileReceipt{
		FileOperationView: FileOperationView{ID: uuid.NewString()},
		ActorID:           f.owner.ID, ActorRole: f.owner.Role, Session: "blocker-session",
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
	live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Published && o.Phase == "rotate" && o.Status == "running" })
	if !live.Published || live.Phase != "rotate" || live.Status != "running" {
		t.Fatalf("定时备份应入库并停在收尾轮换：%+v", live)
	}
	if len(f.deletes) != 0 {
		t.Fatalf("被引用挡住时不得派发删除：%v", f.deletes)
	}
	// 工作目录对象在删除派发前被同名替换：出生证明已变化，advanceRotate 转 needsReview。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "replaced-birth"}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
	if live.Status != "needsReview" || live.ReviewPhase != "rotate" {
		t.Fatalf("目录被替换必须转待核查且 ReviewPhase 为 rotate：%+v", live)
	}
	// 结构性不变量：删除提交键生成前的待核查绝不登记 retiring 淘汰目标，
	// o.Journal 仍指向上一步 pack 日志编号而非任何删除键。
	if live.Retiring != "" {
		t.Fatalf("删除提交键生成前不得登记 o.Retiring（会与旧 pack 日志共存）：%+v", live)
	}
	if live.Journal != op.ID {
		t.Fatalf("待核查时 o.Journal 必须仍是 pack 日志编号：%s != %s", live.Journal, op.ID)
	}
	// 恢复目录绑定后：finishCleanup 与 rollback 必须被拒绝，绝不落回旧日志恢复路径。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "root-birth"}
	admin := f.adminActor(t)
	for _, action := range []string{"finishCleanup", "rollback"} {
		if _, e = f.s.SaveOperations(ctx, admin, f.instanceID, op.ID, "recover", SaveInput{Action: action}); !errors.Is(e, ErrConflict) {
			t.Fatalf("ReviewPhase=rotate 时 recover(%s) 必须拒绝，不得拿旧 pack 日志恢复：%v", action, e)
		}
	}
	live = saveRead(t, f.s, f.instanceID, op.ID)
	if live.Status != "needsReview" || live.Retiring != "" || len(f.recoverInputs) != 0 || len(f.deletes) != 0 {
		t.Fatalf("被拒绝的恢复不得改动操作或派发任何动作：%+v recovers=%v deletes=%v", live, f.recoverInputs, f.deletes)
	}
	parked, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(parked) != 2 || parked[0].ID != oldSaveID || parked[0].State != "retiring" {
		t.Fatalf("库内旧包必须保持 retiring 待淘汰：%+v %v", parked, e)
	}
	// 释放下载引用并 recover(recheck)：切回 rotate 按重新解析的原绑定派发真正的删除。
	receipt.TransferState.Status = "completed"
	raw, _ = json.Marshal(receipt)
	if e = f.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
		t.Fatal(e)
	}
	if _, e = f.s.SaveOperations(ctx, admin, f.instanceID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("recheck 必须允许切回 rotate：%v", e)
	}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" && len(f.deletes) >= 1 })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("recheck 后必须派发删除并收尾成功：%+v（deletes=%v）", live, f.deletes)
	}
	if len(f.deletes) != 1 || f.deletes[0] != oldSaveID {
		t.Fatalf("必须按原绑定派发删除 retiring 旧包：%v", f.deletes)
	}
	if len(f.recoverInputs) != 0 {
		t.Fatalf("recheck 不得派发针对旧 pack 日志的 recover 动作：%+v", f.recoverInputs)
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
		t.Fatalf("旧包应被真正删除且新备份就绪：%+v %v", rows, e)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
	}
}

// rotateCrashFixture 控制"删除意图已落盘、Submit 前中断"固件的行为开关。
type rotateCrashFixture struct {
	f              *blockerSaveFixture
	opID           string
	runID          string
	started        time.Time
	deleteKey      string
	oldSaveID      string
	oldSHA         string
	deleteSubmits  []string
	keyLookup      func(request, taskID string) (instancewire.TaskResult, error)
	recoverMissing bool
	resubmitted    bool
}

// blockerRotateCrashStuck 驱动到"淘汰删除意图已 BeginSaveTask 落盘、Submit 前进程
// 中断、重启后按键查询得终态未知转 needsReview"的中态，返回可切换的固件控制柄。
func blockerRotateCrashStuck(t *testing.T, cfg blockerFixtureConfig) *rotateCrashFixture {
	t.Helper()
	f := newBlockerSaveFixture(t, cfg)
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	c := &rotateCrashFixture{f: f, oldSaveID: rows[0].ID, oldSHA: rows[0].SHA}
	_, runID, op, started := blockerClaim(t, f, "")
	c.opID, c.runID, c.started = op.ID, runID, started
	// 首次删除提交在"已受理落盘但 Panel 从未收到回执"处中断（等同写键后 Submit 前崩溃）。
	baseSubmit := f.wire.submit
	f.wire.submit = func(action, request string, input map[string]any) (string, error) {
		if action == instancewire.SaveAction && str(input, "operation") == "delete" {
			c.deleteSubmits = append(c.deleteSubmits, request)
			out, err := baseSubmit(action, request, input)
			if len(c.deleteSubmits) == 1 {
				return "", status.Error(codes.Unavailable, "节点受理后回执丢失")
			}
			return out, err
		}
		return baseSubmit(action, request, input)
	}
	blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(c.deleteSubmits) > 0 })
	if len(c.deleteSubmits) != 1 || len(f.deletes) != 1 || f.deletes[0] != c.oldSaveID {
		t.Fatalf("应恰好派发一次删除意图：%v %v", c.deleteSubmits, f.deletes)
	}
	c.deleteKey = c.deleteSubmits[0]
	baseTask := f.wire.task
	f.wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
		if action == instancewire.SaveAction && c.keyLookup != nil && request == c.deleteKey && taskID == "" {
			return c.keyLookup(request, taskID)
		}
		if action == instancewire.SaveAction && c.recoverMissing && str(f.lastSave, "operation") == "recover" {
			return instancewire.TaskResult{State: "failed", Message: "缺少插件私有事务日志"}, nil
		}
		if action == instancewire.SaveAction && c.resubmitted && request == c.deleteKey {
			return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"committed": true}}, nil
		}
		return baseTask(plugin, action, request, taskID)
	}
	// Agent 重启后既无该任务也无该日志：重启轮询按键查询得终态未知 → needsReview。
	c.keyLookup = func(string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
	if live.Status != "needsReview" || live.Retiring != c.oldSaveID || live.Journal != c.deleteKey || live.Dispatch != c.deleteKey || live.TaskID != "" {
		t.Fatalf("删除意图落盘但从未派发时必须以原删除键转待核查：%+v（key=%s）", live, c.deleteKey)
	}
	return c
}

// BLOCKER 10：淘汰删除意图落盘后、Submit 前崩溃，重启按键查得终态未知转 needsReview，
// Agent 无该任务也无该日志导致 recover 死循环。显式 recover(recheck) 收到"缺少插件
// 私有事务日志"后，必须在二次核实（原键确无任务、无未决日志、目录绑定与库内
// retiring 行一致）后按原删除键与原参数幂等补交 delete，最终删除旧包收尾成功并
// 释放实例独占锁。
func TestBlockerRotateDeleteCrashBeforeSubmitReissuesWithOriginalKey(t *testing.T) {
	c := blockerRotateCrashStuck(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	f := c.f
	ctx := t.Context()
	// 管理员显式 recover(recheck)：恢复动作按原删除键定向，Agent 返回缺少插件私有事务日志。
	c.recoverMissing = true
	if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("管理员必须可核查恢复淘汰删除：%v", e)
	}
	live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 || str(f.recoverInputs[0], "targetOpId") != c.deleteKey || str(f.recoverInputs[0], "action") != "recheck" {
		t.Fatalf("recover 必须按原删除键定向：%+v（key=%s）", f.recoverInputs, c.deleteKey)
	}
	// 复核全部通过后按原删除键幂等补交 delete（绝不换新键）。
	live = blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(c.deleteSubmits) >= 2 })
	if len(c.deleteSubmits) != 2 || c.deleteSubmits[1] != c.deleteSubmits[0] {
		t.Fatalf("补交必须复用原删除键：%v", c.deleteSubmits)
	}
	if str(f.lastSave, "operation") != "delete" || str(f.lastSave, "saveId") != c.oldSaveID || str(f.lastSave, "expectedSha256") != c.oldSHA {
		t.Fatalf("补交必须携带完全相同的删除参数：%+v", f.lastSave)
	}
	if live.Status != "running" || live.Phase != "poll" || live.Recovery != "" || live.TaskID == "" {
		t.Fatalf("补交后应回到 poll 等待删除回执：%+v", live)
	}
	// 删除成功后移除 retiring 行并收尾成功，实例独占锁释放。
	c.resubmitted = true
	live = blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("补交删除成功后必须移除 retiring 行并收尾成功：%+v", live)
	}
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == c.oldSaveID || rows[0].State != "ready" {
		t.Fatalf("节点旧包对应的 retiring 行必须被删除且新备份就绪：%+v %v", rows, e)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收尾后实例独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER 10 对照：原删除键查询返回离线错误或普通未知（非终态未知）时绝不补交，
// 保持 needsReview 等待管理员稍后重试。
func TestBlockerRotateDeleteReissueRefusedWhenKeyNotConfirmedMissing(t *testing.T) {
	for _, tc := range []struct {
		name   string
		lookup func(request, taskID string) (instancewire.TaskResult, error)
	}{
		{"offline-error", func(string, string) (instancewire.TaskResult, error) {
			return instancewire.TaskResult{}, status.Error(codes.Unavailable, "connection refused")
		}},
		{"plain-unknown", func(string, string) (instancewire.TaskResult, error) {
			return instancewire.TaskResult{State: "unknown"}, nil
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := blockerRotateCrashStuck(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
			f := c.f
			ctx := t.Context()
			c.recoverMissing = true
			c.keyLookup = tc.lookup
			if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil {
				t.Fatal(e)
			}
			blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
			if len(f.recoverInputs) != 1 {
				t.Fatalf("应恰好派发一次恢复动作：%+v", f.recoverInputs)
			}
			// 恢复动作失败后：绝不补交，保持 needsReview 与原状态字段。
			live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return false })
			if live.Status != "needsReview" || live.Retiring != c.oldSaveID || live.Recovery != "recheck" || live.Journal != c.deleteKey {
				t.Fatalf("原键未确认无任务时必须保持待核查且绝不补交：%+v", live)
			}
			if len(c.deleteSubmits) != 1 {
				t.Fatalf("原键未确认无任务时绝不能补交删除：%v", c.deleteSubmits)
			}
		})
	}
}

// BLOCKER 10 对照：目录绑定已变更时绝不补交，恢复被拒或复核失败后保持 needsReview。
func TestBlockerRotateDeleteReissueRefusedWhenBindingChanged(t *testing.T) {
	c := blockerRotateCrashStuck(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	f := c.f
	ctx := t.Context()
	// 工作目录对象被同名替换：出生证明已变化。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "replaced-birth"}
	c.recoverMissing = true
	if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil && !errors.Is(e, ErrConflict) {
		t.Fatalf("目录已变更时恢复必须被拒或进入复核后拒绝补交：%v", e)
	}
	live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return false })
	if live.Status != "needsReview" || live.Retiring != c.oldSaveID {
		t.Fatalf("目录已变更时必须保持待核查且不删除 retiring：%+v", live)
	}
	if len(c.deleteSubmits) != 1 || len(f.recoverInputs) > 1 {
		t.Fatalf("目录已变更时绝不能补交删除或重复派发恢复：%v %+v", c.deleteSubmits, f.recoverInputs)
	}
	// 恢复目录绑定后管理员重试 recheck：按原删除键幂等补交并最终成功。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "root-birth"}
	if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(c.deleteSubmits) >= 2 })
	if len(c.deleteSubmits) != 2 || c.deleteSubmits[1] != c.deleteKey {
		t.Fatalf("恢复目录后必须按原删除键补交：%v", c.deleteSubmits)
	}
	c.resubmitted = true
	live = blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" {
		t.Fatalf("补交删除成功后必须收尾成功：%+v", live)
	}
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == c.oldSaveID {
		t.Fatalf("retiring 行应被移除：%+v %v", rows, e)
	}
}

// blockerExpiredExportStuck 建立已成功导出到期、清理提交键已落盘但 Submit 前中断
// 的固件，返回固件与已落盘的原提交键。
func blockerExpiredExportStuck(t *testing.T) (*Service, *saveTestWire, Actor, Record, string) {
	t.Helper()
	ctx := t.Context()
	s, w, a, r := saveFixture(t)
	out, e := s.CreateSave(ctx, a, r.ID, "", "export", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	exportID := out.(store.SaveView).ID
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction {
			return instancewire.TaskResult{}, errors.New("不应查询非存档任务：" + action)
		}
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"exportRelPath": exportPath(exportID), "edition": "java"}}, nil
	}
	for range 2 {
		if e = s.advanceSave(ctx, saveRead(t, s, r.ID, exportID)); e != nil {
			t.Fatal(e)
		}
	}
	if live := saveRead(t, s, r.ID, exportID); live.Status != "succeeded" {
		t.Fatalf("导出应成功：%+v", live)
	}
	// 首次清理提交在"提交键已落盘但 Panel 未收到回执"处中断（等同 Submit 前崩溃）。
	var cleanupKeys []string
	w.submit = func(m map[string]any) (string, error) {
		if str(m, "operation") == "cleanup" {
			cleanupKeys = append(cleanupKeys, str(m, "requestId"))
			if len(cleanupKeys) == 1 {
				return "", status.Error(codes.Unavailable, "节点受理后回执丢失")
			}
			return "cleanup-task", nil
		}
		return uuid.NewString(), nil
	}
	// 导出已成功：立即撤销导出阶段的任务桩。清理派发只走 Submit，绝不应查询任务；
	// 任何残留查询（含并发竞速下的提前核对）都必须显式失败，绝不残留无条件返回
	// succeeded 的导出桩把 expire 中态误标成 expired 终态。
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		t.Errorf("清理派发阶段不应查询任何任务：%s/%s/%s/%s/%s", node, plugin, action, request, task)
		return instancewire.TaskResult{}, errors.New("清理派发阶段不应查询任务")
	}
	base := s.now()
	s.now = func() time.Time { return base.Add(2 * time.Hour) }
	// 先确定性推进到期回收：reapSaveTransfers 只调度回收工作，Wait 后导出必然处于
	// expire 且无提交键；随后 dispatchSaveQueue 恰好执行且仅执行一次 dispatchSaveCleanup
	// 并命中 Unavailable 崩溃，绝不依赖回收 goroutine 与待清理扫描在同一帧内竞速。
	s.reapSaveTransfers(ctx)
	s.scheduleWG.Wait()
	if live := saveRead(t, s, r.ID, exportID); live.Phase != "expire" || live.Dispatch != "" || live.TaskID != "" {
		t.Fatalf("到期导出应由回收器转入 expire 且无提交键：%+v", live)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live := saveRead(t, s, r.ID, exportID)
	if len(cleanupKeys) != 1 || live.Dispatch != cleanupKeys[0] || live.TaskID != "" || live.Phase != "expire" {
		t.Fatalf("崩溃中态必须保留已落盘提交键且无任务编号：%+v keys=%v", live, cleanupKeys)
	}
	return s, w, a, r, cleanupKeys[0]
}

// BLOCKER 11：过期导出清理在提交键落盘后、Submit 前崩溃，重启按键查询获得
// 终态未知时必须按原提交键与原 targetOpId 幂等补交 cleanup（绝不换新键），
// 成功后导出包标记 expired 完成回收；对照普通未知/离线错误绝不补交。
func TestBlockerExportCleanupTerminalUnknownReissuesWithOriginalKey(t *testing.T) {
	s, w, _, r, stuckKey := blockerExpiredExportStuck(t)
	ctx := t.Context()
	ops, e := s.db.SaveOps(ctx, r.ID, "")
	if e != nil || len(ops) == 0 {
		t.Fatal(ops, e)
	}
	exportID := ops[0].ID
	submits := w.submitted
	// Agent 重启后按键查询：确认任务不存在（终态未知）→ 按原键幂等补交。
	resubmitted := false
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if request != stuckKey {
			t.Fatalf("必须按已落盘原键查询：%s != %s", request, stuckKey)
		}
		if resubmitted {
			return instancewire.TaskResult{State: "succeeded"}, nil
		}
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if w.submitted != submits+1 {
		t.Fatalf("终态未知必须按原键幂等补交恰好一次清理：%d -> %d", submits, w.submitted)
	}
	live := saveRead(t, s, r.ID, exportID)
	if live.TaskID != "cleanup-task" || live.Dispatch != stuckKey {
		t.Fatalf("补交必须复用原提交键并写回任务编号：%+v（原键 %s）", live, stuckKey)
	}
	if str(w.lastCleanup, "targetOpId") != exportID || str(w.lastCleanup, "requestId") != stuckKey {
		t.Fatalf("补交必须指向原操作与原键：%+v（原键 %s）", w.lastCleanup, stuckKey)
	}
	// 补交的清理被节点确认后标记 expired 完成回收。
	resubmitted = true
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, exportID)
	if live.Phase != "expired" || live.Message != "临时导出包已回收" {
		t.Fatalf("补交清理成功后应完成回收：%+v", live)
	}
}

// BLOCKER 11 对照：普通未知（非终态）与离线错误绝不补交，保持原提交键继续查证。
func TestBlockerExportCleanupPlainUnknownKeepsOriginalKey(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reply func() (instancewire.TaskResult, error)
	}{
		{"plain-unknown", func() (instancewire.TaskResult, error) {
			return instancewire.TaskResult{State: "unknown"}, nil
		}},
		{"offline-error", func() (instancewire.TaskResult, error) {
			return instancewire.TaskResult{}, status.Error(codes.Unavailable, "connection refused")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, _, r, stuckKey := blockerExpiredExportStuck(t)
			ctx := t.Context()
			submits := w.submitted
			w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
				if request != stuckKey {
					t.Fatalf("必须按已落盘原键查询：%s != %s", request, stuckKey)
				}
				return tc.reply()
			}
			for range 3 {
				s.dispatchSaveQueue(ctx)
				s.scheduleWG.Wait()
			}
			ops, e := s.db.SaveOps(ctx, r.ID, "")
			if e != nil || len(ops) == 0 {
				t.Fatal(ops, e)
			}
			live := ops[0]
			if live.Dispatch != stuckKey || live.TaskID != "" || live.Phase != "expire" {
				t.Fatalf("普通未知/离线错误不得补交或换键，必须按原键继续查证：%+v（原键 %s）", live, stuckKey)
			}
			if w.submitted != submits {
				t.Fatalf("普通未知/离线错误绝不能重发清理：%d -> %d", submits, w.submitted)
			}
		})
	}
}

// blockerImportCanceled 建立"取消导入后清理待执行"的固件，返回原操作编号。
func blockerImportCanceled(t *testing.T, s *Service, w *saveTestWire, a Actor, r Record) string {
	t.Helper()
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke", fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "cancel", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	return op.ID
}

// BLOCKER ④：导入清理提交回执丢失后，Agent 重启使按键查询返回终态未知时，必须
// 立即清空两个提交键转 needsReview；管理员恢复后按原 targetOpId 换新键重发幂等清理。
func TestBlockerImportCleanupTerminalUnknownClearsKeysThenRecoverReissues(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	// 清理提交回执丢失：保留已落盘提交键等待核对。
	w.submit = func(m map[string]any) (string, error) {
		return "", status.Error(codes.Unavailable, "节点受理后回执丢失")
	}
	opID := blockerImportCanceled(t, s, w, a, r)
	live := saveRead(t, s, r.ID, opID)
	if live.Dispatch == "" || live.TaskID != "" || live.Phase != "cleanup" {
		t.Fatalf("回执丢失后必须保留已落盘提交键等待核对：%+v", live)
	}
	stuckKey := live.Dispatch
	// Agent 重启后按键查询：确认任务不存在（终态未知）。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "needsReview" || live.Dispatch != "" || live.TaskID != "" {
		t.Fatalf("终态未知必须清空两个提交键并转待核查：%+v", live)
	}
	// 管理员恢复：换新提交键按原 targetOpId 重发幂等清理。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	w.submit = func(m map[string]any) (string, error) { return "cleanup-task", nil }
	if _, e := s.SaveOperations(ctx, a, r.ID, opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if len(w.cleanupKey) == 0 || w.cleanupKey == stuckKey {
		t.Fatalf("恢复必须换新提交键重发幂等清理：%q（原键 %s）", w.cleanupKey, stuckKey)
	}
	if w.lastCleanup == nil || str(w.lastCleanup, "targetOpId") != opID {
		t.Fatalf("重发的清理必须仍指向原操作：%+v", w.lastCleanup)
	}
	// 重发的清理被节点确认后按原结果收尾。
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("清理确认后必须按原结果收尾：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER ④ 对照：普通未知（非终态）与离线错误保留原提交键按原编号核对，
// 超期转 needsReview 时也不换键；恢复后仍按原键核对并重试。
func TestBlockerImportCleanupPlainUnknownKeepsOriginalKey(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	opID := blockerImportCanceled(t, s, w, a, r)
	live := saveRead(t, s, r.ID, opID)
	stuckKey := live.Dispatch
	// 普通未知（非终态）：未超期时保持原状态等待。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "canceled" || live.Phase != "cleanup" || live.Dispatch != stuckKey {
		t.Fatalf("普通未知不得转状态或换键：%+v（原键 %s）", live, stuckKey)
	}
	// 超期转 needsReview 且仍保留原提交键。
	live.Deadline = s.now().Add(-time.Second)
	if e := s.persistSave(ctx, live); e != nil {
		t.Fatal(e)
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "needsReview" || live.Dispatch != stuckKey {
		t.Fatalf("超期转待核查必须保留原提交键：%+v（原键 %s）", live, stuckKey)
	}
	// 恢复后仍按原键核对：不换键、不重发新提交。
	if _, e := s.SaveOperations(ctx, a, r.ID, opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	queried := ""
	submits := w.submitted
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		queried = request
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if queried != stuckKey {
		t.Fatalf("恢复后必须按原提交键核对：%s != %s", queried, stuckKey)
	}
	if w.submitted != submits {
		t.Fatalf("原键核对成功时不得重发新提交：%d -> %d", submits, w.submitted)
	}
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("原键确认成功后必须收尾：%+v", live)
	}
}

// BLOCKER ⑤：dispatchSaveCleanup 必须先持久化提交键再派发；Submit 回调内读取
// DB 应能看到已落盘且等于请求编号的提交键。同时覆盖导入清理与导出清理。
func TestBlockerDispatchCleanupPersistsKeyBeforeSubmit(t *testing.T) {
	// Submit 回调内读取 DB：提交键必须在派发前已持久化，且与请求编号、目标操作一致。
	assertKey := func(s *Service, r Record, m map[string]any) (string, error) {
		opID := str(m, "targetOpId")
		stored, e := s.findSaveOp(context.Background(), r.ID, opID)
		if e != nil {
			return "", e
		}
		if stored.Dispatch == "" || stored.Dispatch != str(m, "requestId") || stored.ID != opID {
			return "", errors.New("cleanup 提交键未在 Submit 前持久化或与请求编号不符")
		}
		return "cleanup-task", nil
	}
	// 导入清理：取消导入触发 cleanup 派发。
	s, w, a, r := saveFixture(t)
	w.submit = func(m map[string]any) (string, error) {
		if m["operation"] == "cleanup" {
			return assertKey(s, r, m)
		}
		return uuid.NewString(), nil
	}
	opID := blockerImportCanceled(t, s, w, a, r)
	live := saveRead(t, s, r.ID, opID)
	if live.Dispatch == "" || live.TaskID != "cleanup-task" {
		t.Fatalf("导入清理应按先落盘键派发并写回任务编号：%+v", live)
	}

	// 导出清理：导出成功后到期回收触发 cleanup 派发。
	s2, w2, a2, r2 := saveFixture(t)
	out, e := s2.CreateSave(t.Context(), a2, r2.ID, "", "export", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	exportID := out.(store.SaveView).ID
	w2.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if action != instancewire.SaveAction {
			return instancewire.TaskResult{}, errors.New("不应查询非存档任务：" + action)
		}
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"exportRelPath": exportPath(exportID), "edition": "java"}}, nil
	}
	for range 2 {
		if e = s2.advanceSave(t.Context(), saveRead(t, s2, r2.ID, exportID)); e != nil {
			t.Fatal(e)
		}
	}
	if live := saveRead(t, s2, r2.ID, exportID); live.Status != "succeeded" {
		t.Fatalf("导出应成功：%+v", live)
	}
	// 导出已成功：立即撤销导出阶段任务桩，绝不让无条件返回 succeeded 的导出桩
	// 泄露进清理阶段（与 blockerExpiredExportStuck 同一纪律）。
	w2.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		t.Errorf("清理派发阶段不应查询任何任务：%s/%s/%s/%s/%s", node, plugin, action, request, task)
		return instancewire.TaskResult{}, errors.New("清理派发阶段不应查询任务")
	}
	w2.submit = func(m map[string]any) (string, error) {
		if m["operation"] == "cleanup" {
			return assertKey(s2, r2, m)
		}
		return uuid.NewString(), nil
	}
	base := s2.now()
	s2.now = func() time.Time { return base.Add(2 * time.Hour) }
	// 到期回收先确定性入库 expire 清理，随后一次 dispatchSaveQueue 按新提交键派发，
	// 绝不依赖回收 goroutine 与待清理扫描在同一帧内竞速。
	s2.reapSaveTransfers(t.Context())
	s2.scheduleWG.Wait()
	live = saveRead(t, s2, r2.ID, exportID)
	if live.Phase != "expire" || live.Dispatch != "" || live.TaskID != "" {
		t.Fatalf("到期导出应转入 expire 清理：%+v", live)
	}
	s2.dispatchSaveQueue(t.Context())
	s2.scheduleWG.Wait()
	live = saveRead(t, s2, r2.ID, exportID)
	if live.TaskID != "cleanup-task" || live.Dispatch == "" || live.Phase != "expire" {
		t.Fatalf("导出清理应按先落盘键派发并写回任务编号：%+v", live)
	}
	stuckExportKey := live.Dispatch
	// 模拟 Submit 被受理但回执丢失：下一轮必须按已落盘原键查询而非换新键。
	w2.submit = func(m map[string]any) (string, error) {
		return "", status.Error(codes.Unavailable, "节点受理后回执丢失")
	}
	w2.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if request != stuckExportKey {
			t.Fatalf("回执丢失后必须按已落盘原键查询：%s != %s", request, stuckExportKey)
		}
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s2.dispatchSaveQueue(t.Context())
	s2.scheduleWG.Wait()
	if live := saveRead(t, s2, r2.ID, exportID); live.Phase != "expired" {
		t.Fatalf("原键核对成功后应完成回收：%+v", live)
	}
}

// BLOCKER ⑥：取消导入后工作目录从 A 切到 B，原 A 清理失败转 needsReview 后，
// 管理员 recover 不得被当前 B 的作用域拒绝；后台清理必须仍按原 A 绑定派发，
// 完成后独占锁解除且实例在 B 目录下可正常编辑与启动。
func TestBlockerAdminCleanupRecoverSurvivesWorkdirSwitch(t *testing.T) {
	s, g, a, _, r, bindingA := fileFixture(t)
	ctx := t.Context()
	r.GamePresetID = "builtin:paper"
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	adminUser, e := s.db.CreateUser("管理员", "fixture-admin-password", "admin")
	if e != nil {
		t.Fatal(e)
	}
	admin := Actor{User: adminUser.User, Recheck: func() error { return nil }}
	w := &saveTestWire{filesTestGateway: g}
	s.wire = w
	// 提供满足存档协议的节点能力，使导入创建与取消可以正常执行。
	saveWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Node: saveTestNode{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, err := structpb.NewStruct(map[string]any{"version": 1})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
		})})
	})
	caps, e := saveWire.Capabilities(ctx, r.NodeID)
	if e != nil || caps.MinecraftSavesProblem() != "" {
		t.Fatal(e, caps.MinecraftSavesProblem())
	}
	g.c = caps
	// 解析目录按请求路径返回对应绑定：A 为原目录、B 为切换后的目录。
	bindingB := map[string]any{"hostPath": "/games/other/b", "filePath": "/b", "generation": "authorized", "proof": map[string]any{"identity": "node-b-inode", "birth": "b-birth"}, "canRemove": true}
	g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			binding := bindingA
			if str(m, "path") == "/games/other/b" {
				binding = bindingB
			}
			return map[string]any{"nodeId": r.NodeID, "binding": binding, "canonicalHostPath": str(m, "path")}, nil
		case instancewire.SaveAction:
			if m["operation"] == "inspect" {
				return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
			}
			return map[string]any{}, nil
		}
		return map[string]any{}, nil
	}
	opID := blockerImportCanceled(t, s, w, a, r)
	// 清理任务明确失败：键已清空，操作转待核查。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live := saveRead(t, s, r.ID, opID)
	if live.Status != "needsReview" || live.Dispatch != "" || live.TaskID != "" {
		t.Fatalf("清理明确失败后应清键转待核查：%+v", live)
	}
	// 非独占期把工作目录与预设从 A 切到 B。
	fresh, e := s.load(ctx, r.ID)
	if e != nil {
		t.Fatal(e)
	}
	fresh.WorkDir = "/games/other/b"
	fresh.GamePresetID = "builtin:terraria"
	fresh.Directories = []Directory{{Path: fresh.WorkDir, Binding: bindingB}}
	fresh.FileWorkProof = bindingB["proof"].(map[string]any)
	if e = s.update(ctx, fresh); e != nil {
		t.Fatal(e)
	}
	// 管理员恢复：不再被当前 B 的作用域拒绝。
	if _, e = s.SaveOperations(ctx, admin, r.ID, opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("管理员恢复暂存清理不得被目录切换阻断：%v", e)
	}
	// 后台清理必须按原 A 绑定派发，绝不携带 B 的绑定。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if w.lastCleanup == nil || !reflect.DeepEqual(w.lastCleanup["scope"], bindingA) {
		t.Fatalf("后台清理必须携带原 A 的目录绑定：%+v（A=%v）", w.lastCleanup, bindingA)
	}
	if reflect.DeepEqual(w.lastCleanup["scope"], bindingB) {
		t.Fatal("后台清理绝不能携带切换后的 B 绑定")
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("清理完成后必须按原结果收尾：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("清理完成后独占锁必须解除：%v %v", busy, e)
	}
	// 实例在 B 目录下可正常编辑与启动（空闲检查通过）。
	if e = s.ensureInstanceIdle(ctx, r.ID); e != nil {
		t.Fatalf("切换后实例必须可正常编辑与启动：%v", e)
	}
	if current, e := s.load(ctx, r.ID); e != nil || current.WorkDir != "/games/other/b" {
		t.Fatalf("实例应保留切换后的 B 工作目录：%+v %v", current, e)
	}
}

// blockerImportFinalized 建立已完成上传签票与 finalize 的普通导入操作。
func blockerImportFinalized(t *testing.T, s *Service, w *saveTestWire, a Actor, r Record) string {
	t.Helper()
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	transferID := ticket.(FileTransferTicket).ID
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 123}, nil
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "finalize", SaveInput{Transfer: transferID}); e != nil {
		t.Fatal(e)
	}
	return op.ID
}

// BLOCKER ⑦：普通导入 finalize 后、inspect 期间撤销会话（模拟登出），派发事务的
// 原子复核必须拒绝 normalize；操作保持 failed 并由后台按原绑定回收暂存文件。
func TestBlockerPlainImportNormalizeBlockedWhenSessionRevokedMidFlight(t *testing.T) {
	s, w, a, token, r := saveFixtureWithToken(t)
	ctx := t.Context()
	normalizeSubmits, cleanupSubmits := 0, 0
	w.submit = func(m map[string]any) (string, error) {
		switch m["operation"] {
		case "normalize":
			normalizeSubmits++
		case "cleanup":
			cleanupSubmits++
		}
		return uuid.NewString(), nil
	}
	opID := blockerImportFinalized(t, s, w, a, r)
	// 在下一次 inspect RPC 执行期间撤销会话：fileRoot 校验已通过，
	// 只有派发事务内的原子复核还能拦截。
	baseCall := w.call
	revoked := false
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" && !revoked {
			revoked = true
			if e := s.db.RevokeSession(token); e != nil {
				t.Fatal(e)
			}
		}
		return baseCall(action, key, m)
	}
	// 清理任务先保持运行中：同帧被 CleanupSaveOps 抢先轮询也稳定停在 cleanup 中间态。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "running"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if normalizeSubmits != 0 {
		t.Fatalf("会话撤销后绝不能派发 normalize：%d", normalizeSubmits)
	}
	live := saveRead(t, s, r.ID, opID)
	if live.Status != "failed" || live.Phase != "cleanup" {
		t.Fatalf("操作必须保持 failed 并进入后台清理：%+v", live)
	}
	if cleanupSubmits == 0 || w.lastCleanup == nil || str(w.lastCleanup, "targetOpId") != opID {
		t.Fatalf("必须向原绑定派发 cleanup 回收暂存文件：%+v", w.lastCleanup)
	}
	// 放行清理任务并推进，验证最终收尾。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "failed" || live.Phase != "failed" {
		t.Fatalf("清理完成后应按原结果终止：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("收尾后独占锁应释放：%v %v", busy, e)
	}
}

// BLOCKER ⑦ 对照：排队期间撤销实例授权（移出成员）同样不得派发 normalize，
// 失败结果由后台按原绑定清理暂存文件。
func TestBlockerPlainImportNormalizeBlockedWhenAuthorizationRevoked(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	normalizeSubmits := 0
	w.submit = func(m map[string]any) (string, error) {
		if m["operation"] == "normalize" {
			normalizeSubmits++
		}
		return uuid.NewString(), nil
	}
	opID := blockerImportFinalized(t, s, w, a, r)
	fresh, e := s.load(ctx, r.ID)
	if e != nil {
		t.Fatal(e)
	}
	fresh.MemberIDs = nil
	if e = s.update(ctx, fresh); e != nil {
		t.Fatal(e)
	}
	// 清理任务先保持运行中：同帧被 CleanupSaveOps 抢先轮询也稳定停在 cleanup 中间态。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "running"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	if normalizeSubmits != 0 {
		t.Fatalf("撤销实例授权后绝不能派发 normalize：%d", normalizeSubmits)
	}
	live := saveRead(t, s, r.ID, opID)
	if live.Status != "failed" || live.Phase != "cleanup" {
		t.Fatalf("操作必须保持 failed 并进入后台清理：%+v", live)
	}
	// 放行清理任务并推进，验证最终收尾。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	s.dispatchSaveQueue(ctx)
	s.scheduleWG.Wait()
	live = saveRead(t, s, r.ID, opID)
	if live.Status != "failed" || live.Phase != "failed" {
		t.Fatalf("清理完成后应按原结果终止：%+v", live)
	}
}

// BLOCKER ⑧：清理队列必须按 rowid 游标翻页，前 16 条离线节点的过期导出
// 不得饿死第 17 条在线节点的导入清理。
func TestBlockerCleanupQueuePagesPastStaleExports(t *testing.T) {
	ctx := t.Context()
	now := time.Date(2026, 12, 11, 4, 0, 0, 0, time.UTC)
	db, e := store.Open(t.TempDir() + "/panel.sqlite")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	nodeA, nodeB := uuid.NewString(), uuid.NewString()
	instA, instB := uuid.NewString(), uuid.NewString()
	if e = db.AddNode(ctx, store.Node{ID: nodeA, Name: "离线节点"}, now); e != nil {
		t.Fatal(e)
	}
	if e = db.AddNode(ctx, store.Node{ID: nodeB, Name: "在线节点"}, now); e != nil {
		t.Fatal(e)
	}
	if e = db.SaveInstance(ctx, instA, nodeA, instancewire.Native, uuid.NewString(), []byte(`{}`)); e != nil {
		t.Fatal(e)
	}
	if e = db.SaveInstance(ctx, instB, nodeB, instancewire.Native, uuid.NewString(), []byte(`{}`)); e != nil {
		t.Fatal(e)
	}
	g := &catalogTestWire{c: instancewire.Caps{OS: "linux"}}
	w := &saveTestWire{filesTestGateway: &filesTestGateway{catalogTestWire: g}}
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		return map[string]any{}, nil
	}
	// 跨 goroutine 共享：不同节点的清理可能并发进入 Submit，必须加锁。
	var cleanupMu sync.Mutex
	var cleanupTargets []string
	var cleanupSubmits int
	w.submit = func(m map[string]any) (string, error) {
		if m["operation"] == "cleanup" {
			cleanupMu.Lock()
			cleanupTargets = append(cleanupTargets, str(m, "targetOpId"))
			cleanupSubmits++
			cleanupMu.Unlock()
		}
		return "cleanup-task", nil
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if node == nodeB {
			// 在线节点的导入清理立即成功。
			return instancewire.TaskResult{State: "succeeded"}, nil
		}
		// 离线节点 A 的过期导出清理永远普通未知，持续占用待清理扫描。
		return instancewire.TaskResult{State: "unknown"}, nil
	}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return now }
	// 前 16 条（较早 rowid）：离线节点 A 上的过期导出。预填非空提交键使其只按
	// 原键查询（永远离线/未知），绝不与在线节点并发抢 Submit 竞写共享字段。
	for range 16 {
		o := store.SaveOp{SaveView: store.SaveView{ID: uuid.NewString(), RequestID: uuid.NewString(), Kind: "export", Status: "succeeded", Phase: "expire", Revision: 1},
			InstanceID: instA, NodeID: nodeA, Library: "lib-a", Edition: "java", Dispatch: uuid.NewString()}
		if e = db.AddSaveOp(ctx, o); e != nil {
			t.Fatal(e)
		}
	}
	// 第 17 条（更大 rowid）：在线节点 B 的导入清理。
	imp := store.SaveOp{SaveView: store.SaveView{ID: uuid.NewString(), RequestID: uuid.NewString(), Kind: "import", Status: "canceled", Phase: "cleanup", Revision: 1},
		InstanceID: instB, NodeID: nodeB, Library: "lib-b", Edition: "java", Deadline: now.Add(time.Hour), Binding: map[string]any{"hostPath": "/b"}}
	if e = db.AddSaveOp(ctx, imp); e != nil {
		t.Fatal(e)
	}
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live, e := s.findSaveOp(ctx, instB, imp.ID)
	if e != nil {
		t.Fatal(e)
	}
	if live.Status != "canceled" || live.Phase != "canceled" || live.Dispatch == "" {
		t.Fatalf("第 17 条在线导入清理必须被翻页选中、派发并完成：%+v", live)
	}
	cleanupMu.Lock()
	targets, submits := cleanupTargets, cleanupSubmits
	cleanupMu.Unlock()
	found := false
	for _, id := range targets {
		if id == imp.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("在线导入清理必须被派发：%v", targets)
	}
	if submits != 1 {
		t.Fatalf("离线过期导出预填提交键后不得触发清理派发：%d", submits)
	}
}

// 回归（GPT 六轮 BLOCKER ①a）：终态未知必须区分"节点确认原提交键从未受理"（任务
// 编号为空）与"已有任务处于 OUTCOME_UNKNOWN"（任务编号非空）。后者按同提交键重复
// Submit 只会拿回同一旧任务，绝不能再次补交；过期导出清理在 o.TaskID 为空（按键
// 查询）与 o.TaskID 非空（按任务编号查询）两种形态下都不得重复提交、不得清空键
// 空烧 DB Revision；对照节点确认原键无任务时仍按原键幂等补交。
func TestBlockerExportCleanupOutcomeUnknownWithTaskNeverResubmits(t *testing.T) {
	for _, tc := range []struct {
		name       string
		seedTaskID string // 预置到库内的 o.TaskID（空表示按原提交键查询形态）
		reply      func() (instancewire.TaskResult, error)
		wantNew    int // 期望新增 Submit 次数
	}{
		{"key-lookup-existing-task", "", func() (instancewire.TaskResult, error) {
			return instancewire.TaskResult{TaskID: "task-existing", State: "unknown", TerminalUnknown: true}, nil
		}, 0},
		{"task-lookup-existing-task", "task-existing", func() (instancewire.TaskResult, error) {
			return instancewire.TaskResult{TaskID: "task-existing", State: "unknown", TerminalUnknown: true}, nil
		}, 0},
		{"key-lookup-confirmed-missing", "", func() (instancewire.TaskResult, error) {
			return instancewire.TaskResult{TaskID: "", State: "unknown", TerminalUnknown: true}, nil
		}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, _, r, stuckKey := blockerExpiredExportStuck(t)
			ctx := t.Context()
			ops, e := s.db.SaveOps(ctx, r.ID, "")
			if e != nil || len(ops) == 0 {
				t.Fatal(ops, e)
			}
			opID := ops[0].ID
			live := saveRead(t, s, r.ID, opID)
			if live.Dispatch != stuckKey || live.TaskID != "" || live.Phase != "expire" {
				t.Fatalf("崩溃中态必须保留已落盘提交键且无任务编号：%+v（原键 %s）", live, stuckKey)
			}
			if tc.seedTaskID != "" {
				live.TaskID = tc.seedTaskID
				if e = s.persistSave(ctx, live); e != nil {
					t.Fatal(e)
				}
			}
			revision := saveRead(t, s, r.ID, opID).Revision
			submits := w.submitted
			w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
				if action != instancewire.SaveAction {
					return instancewire.TaskResult{}, errors.New("不应查询非存档任务：" + action)
				}
				return tc.reply()
			}
			s.dispatchSaveQueue(ctx)
			s.scheduleWG.Wait()
			if w.submitted != submits+tc.wantNew {
				t.Fatalf("终态未知（TaskID=%q）时 Submit 应新增 %d 次：%d -> %d",
					tc.seedTaskID, tc.wantNew, submits, w.submitted)
			}
			live = saveRead(t, s, r.ID, opID)
			if tc.wantNew == 0 {
				if live.Dispatch != stuckKey || live.TaskID != tc.seedTaskID || live.Phase != "expire" || live.Revision != revision {
					t.Fatalf("OUTCOME_UNKNOWN 已有任务时必须保留原键、任务编号与 Revision：%+v（原键 %s）", live, stuckKey)
				}
				return
			}
			// 对照：节点确认原键从未受理（终态未知且无任务编号）仍按原键幂等补交。
			if live.TaskID != "cleanup-task" || live.Dispatch != stuckKey {
				t.Fatalf("确认原键无任务后必须按原提交键幂等补交并写回任务编号：%+v（原键 %s）", live, stuckKey)
			}
			if str(w.lastCleanup, "targetOpId") != opID || str(w.lastCleanup, "requestId") != stuckKey {
				t.Fatalf("补交必须指向原操作与原键：%+v（原键 %s）", w.lastCleanup, stuckKey)
			}
		})
	}
}

// 回归（GPT 六轮 BLOCKER ①b）：reissueRotateDelete 的二次核实必须确认原删除键
// 从未受理（终态未知且任务编号为空）才允许原键补交；带非空任务编号的终态未知
// 说明原删除任务仍在节点上（OUTCOME_UNKNOWN），同键补交只会拿回同一旧任务，
// 必须保持 needsReview 且绝不调用 Submit。
func TestBlockerRotateDeleteReissueRefusedWhenTaskStillExists(t *testing.T) {
	c := blockerRotateCrashStuck(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	f := c.f
	ctx := t.Context()
	// 原删除键查询返回带非空任务编号的终态未知（原任务已在节点登记）。
	c.keyLookup = func(string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: "task-existing", State: "unknown", TerminalUnknown: true}, nil
	}
	c.recoverMissing = true
	if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 || str(f.recoverInputs[0], "action") != "recheck" {
		t.Fatalf("应恰好派发一次核查恢复动作：%+v", f.recoverInputs)
	}
	live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return false })
	if live.Status != "needsReview" || live.Retiring != c.oldSaveID || live.Recovery != "recheck" || live.Journal != c.deleteKey {
		t.Fatalf("原删除任务仍处于终态未知时必须保持待核查且原键原状不变：%+v", live)
	}
	if len(c.deleteSubmits) != 1 {
		t.Fatalf("原删除任务仍在节点上时绝不能按原键补交删除：%v", c.deleteSubmits)
	}
}

// 回归（GPT 六轮 BLOCKER ②）：reissueRotateDelete 补交前的未决日志核实必须拦截
// 一切非空 pendingOps——只要节点目录仍保留任何未决事务日志（即使编号与原删除键
// 不同），Agent 都会在写新日志前拒绝本次补交并把原提交键永久记为 failed，后续
// 核查无法解锁；因此必须保持待核查，绝不贸然补交烧毁原提交键。
func TestBlockerRotateDeleteReissueRefusedWhenOtherPendingOpsExist(t *testing.T) {
	c := blockerRotateCrashStuck(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: true})
	f := c.f
	ctx := t.Context()
	// 节点明确确认原删除键从未受理过任务（终态未知且无任务编号）。
	c.keyLookup = func(string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	// 节点目录存在另一编号（other-op != o.Journal）的非空未决事务日志。
	baseCall := f.g.call
	f.g.call = func(action, key string, m map[string]any) (map[string]any, error) {
		out, err := baseCall(action, key, m)
		if action == instancewire.SaveAction && err == nil {
			out["pendingOps"] = []any{map[string]any{
				"opId": "other-op-id", "kind": "delete", "phase": "poll",
				"committed": false, "canRollback": true, "canFinishCleanup": false,
			}}
		}
		return out, err
	}
	c.recoverMissing = true
	if _, e := f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, c.opID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 || str(f.recoverInputs[0], "action") != "recheck" {
		t.Fatalf("应恰好派发一次核查恢复动作：%+v", f.recoverInputs)
	}
	live := blockerDrive(t, f, c.runID, c.started, func(o store.SaveOp) bool { return false })
	if live.Status != "needsReview" || live.Retiring != c.oldSaveID || live.Recovery != "recheck" || live.Journal != c.deleteKey {
		t.Fatalf("存在其他未决事务时必须保持待核查且原键原状不变：%+v", live)
	}
	if len(c.deleteSubmits) != 1 {
		t.Fatalf("存在其他未决事务时绝不能补交删除烧毁原提交键：%v", c.deleteSubmits)
	}
}

// 回归（GPT 六轮 BLOCKER ③）：满额轮换因目录核查失败进 needsReview（ReviewPhase
// 为 rotate）→ 恢复目录后 recheck 消费 rotate 并清空 ReviewPhase → 淘汰删除提交
// 成功且带 cleanupPending 时操作转入 needsReview 且 Phase/ReviewPhase 同为 cleanup
// → 管理员 recover(finishCleanup) 不再被 ErrConflict 误拒，而是向删除日志编号
// 发出 recover(finishCleanup) 清理日志并最终收敛 succeeded，绝不遗留阻塞新存档
// 的节点未决日志。
func TestBlockerRotateRecheckConsumedThenCleanupPendingFinishesCleanup(t *testing.T) {
	f := newBlockerSaveFixture(t, blockerFixtureConfig{presetOld: true, shrinkLimit: true, bindDirectories: false})
	ctx := t.Context()
	rows, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	oldSaveID := rows[0].ID
	_, runID, op, started := blockerClaim(t, f, "")
	// 用活跃下载引用挡住删除派发，稳定停在"已入库、带 retiring、未删除"的中态。
	now := f.s.now()
	receipt := fileReceipt{
		FileOperationView: FileOperationView{ID: uuid.NewString()},
		ActorID:           f.owner.ID, ActorRole: f.owner.Role, Session: "blocker-session",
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
	live := blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Published && o.Phase == "rotate" && o.Status == "running" })
	if !live.Published || live.Phase != "rotate" || live.Status != "running" {
		t.Fatalf("定时备份应入库并停在收尾轮换：%+v", live)
	}
	// 工作目录对象在删除派发前被同名替换：出生证明已变化，轮换前核查失败进 needsReview。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "replaced-birth"}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" })
	if live.Status != "needsReview" || live.ReviewPhase != "rotate" || live.Retiring != "" || live.Journal != op.ID {
		t.Fatalf("轮换前核查失败必须转待核查且 ReviewPhase 为 rotate、不登记删除键：%+v", live)
	}
	// 恢复目录并释放下载引用，管理员 recheck 消费 rotate（修复后必须清空 ReviewPhase）。
	f.resolveProof = map[string]any{"identity": "node-root-inode", "birth": "root-birth"}
	receipt.TransferState.Status = "completed"
	raw, _ = json.Marshal(receipt)
	if e = f.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
		t.Fatal(e)
	}
	// 淘汰删除提交成功后返回 cleanupPending=true（节点清理尚未完成）。
	baseTask := f.wire.task
	f.wire.task = func(plugin, action, request, taskID string) (instancewire.TaskResult, error) {
		if action == instancewire.SaveAction && request == f.deleteKey && taskID != "" {
			return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"committed": true, "cleanupPending": true}}, nil
		}
		return baseTask(plugin, action, request, taskID)
	}
	if _, e = f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatalf("recheck 必须允许切回 rotate：%v", e)
	}
	live = saveRead(t, f.s, f.instanceID, op.ID)
	if live.Status != "queued" || live.Phase != "rotate" || live.ReviewPhase != "" {
		t.Fatalf("recheck 消费 rotate 后必须清空 ReviewPhase：%+v", live)
	}
	// 删除按原绑定提交成功且带 cleanupPending：库内 retiring 行删除，操作进 cleanup 待核查。
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "needsReview" && o.Phase == "cleanup" })
	if len(f.deletes) != 1 || f.deletes[0] != oldSaveID {
		t.Fatalf("recheck 后必须按原绑定派发恰好一次删除：%v", f.deletes)
	}
	if live.Status != "needsReview" || live.Phase != "cleanup" || live.ReviewPhase != "cleanup" || live.Retiring != "" || live.Outcome != "succeeded" {
		t.Fatalf("cleanupPending 落库后 Phase 与 ReviewPhase 必须同为 cleanup：%+v", live)
	}
	parked, e := f.db.Saves(ctx, f.instanceID)
	if e != nil || len(parked) != 1 || parked[0].ID == oldSaveID || parked[0].State != "ready" {
		t.Fatalf("retiring 行必须已删除且新备份就绪：%+v %v", parked, e)
	}
	// 管理员 finishCleanup 不再被 ErrConflict 误拒：按删除日志编号派发清理日志。
	if _, e = f.s.SaveOperations(ctx, f.adminActor(t), f.instanceID, op.ID, "recover", SaveInput{Action: "finishCleanup"}); e != nil {
		t.Fatalf("cleanup 待核查必须允许 finishCleanup，不得 ErrConflict：%v", e)
	}
	live = saveRead(t, f.s, f.instanceID, op.ID)
	if live.Status != "queued" || live.Phase != "recover" || live.Recovery != "finishCleanup" {
		t.Fatalf("finishCleanup 应排队按删除日志恢复：%+v", live)
	}
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return len(f.recoverInputs) > 0 })
	if len(f.recoverInputs) != 1 || str(f.recoverInputs[0], "action") != "finishCleanup" || str(f.recoverInputs[0], "targetOpId") != f.deleteKey {
		t.Fatalf("finishCleanup 必须按删除日志编号定向：%+v（删除键 %s）", f.recoverInputs, f.deleteKey)
	}
	// 清理日志确认提交后收敛 succeeded，且绝不重复提交删除。
	live = blockerDrive(t, f, runID, started, func(o store.SaveOp) bool { return o.Status == "succeeded" })
	if live.Status != "succeeded" || live.Outcome != "succeeded" {
		t.Fatalf("finishCleanup 确认后必须收敛成功：%+v", live)
	}
	if len(f.deletes) != 1 {
		t.Fatalf("收敛过程绝不能重复提交删除：%v", f.deletes)
	}
	rows, e = f.db.Saves(ctx, f.instanceID)
	if e != nil || len(rows) != 1 || rows[0].ID == oldSaveID || rows[0].State != "ready" {
		t.Fatalf("旧包应保持已淘汰且新备份就绪：%+v %v", rows, e)
	}
	if busy, e := f.s.db.SaveBusy(ctx, f.instanceID); e != nil || busy {
		t.Fatalf("收敛后实例独占锁应释放：%v %v", busy, e)
	}
}
