package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

func TestStorageQuotaInput(t *testing.T) {
	for _, tc := range []struct {
		in      string
		present bool
		mb      *int64
		invalid bool
	}{
		{in: `{}`},
		{in: `{"storageQuotaMb":null}`, present: true},
		{in: `{"storageQuotaMb":1}`, present: true, mb: new(int64(1))},
		{in: `{"storageQuotaMb":9223372036854}`, present: true, mb: new(int64(9223372036854))},
		{in: `{"storageQuotaMb":9223372036855}`, invalid: true},
		{in: `{"storageQuotaMb":0}`, invalid: true},
		{in: `{"storageQuotaMb":-1}`, invalid: true},
		{in: `{"storageQuotaMb":0.5}`, invalid: true},
		{in: `{"storageQuotaMb":"10"}`, invalid: true},
	} {
		var body CreateInput
		err := json.Unmarshal([]byte(tc.in), &body)
		if tc.invalid {
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: 未拒绝非法配额：%v", tc.in, err)
			}
			continue
		}
		if err != nil || body.StorageQuota.Present != tc.present || !storageEqual(tc.mb, body.StorageQuota.MB) {
			t.Fatal(tc.in, body.StorageQuota, err)
		}
		encoded, err := json.Marshal(body)
		if err != nil || strings.Contains(string(encoded), `"storageQuotaMb"`) != tc.present {
			t.Fatalf("应保留旧请求摘要，显式清空仍必须编码：%s %v", encoded, err)
		}
	}
}

func storageFixture(t *testing.T) (*Service, *catalogTestWire, Actor, Record, map[string]any) {
	t.Helper()
	s, w, a, in := catalogFixture(t)
	r := Record{ID: operationID(), RemoteID: w.saveID, NodeID: in.NodeID, NodeName: "配额测试节点", Provider: instancewire.Native, Name: in.Name, WorkDir: in.WorkDir, Mode: "native", Version: 1}
	scope := map[string]any{"generation": "g", "hostPath": r.WorkDir, "filePath": r.WorkDir, "canRemove": false, "proof": map[string]any{"identity": "original", "birth": "1"}}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	return s, w, a, r, scope
}

func storageFixtureStatus(r Record, scope map[string]any, rev uint64, quota any, used uint64, locked, pending bool) map[string]any {
	return map[string]any{"instanceId": r.RemoteID, "provider": r.Provider, "scope": scope, "revision": strconv.FormatUint(rev, 10),
		"quotaBytes": quota, "scanStatus": "ready", "usedBytes": strconv.FormatUint(used, 10), "sampledAt": "2026-12-08T00:00:00Z", "locked": locked, "scanPending": pending}
}

func TestStorageQuotaRacingEditsAndOldSampleKeepNewPolicy(t *testing.T) {
	s, w, a, r, scope := storageFixture(t)
	ctx := t.Context()
	initial := new(int64(1))
	r.StorageQuotaMB = initial
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	st := storageState{Known: true, Available: true, CanEnforce: true, WorkDir: r.WorkDir, QuotaMB: initial, Scope: scope, Revision: 1, Synced: true, Locked: true, OverQuota: true, UsedBytes: new(uint64(1500000))}
	if err := s.saveStorage(ctx, r.ID, st); err != nil {
		t.Fatal(err)
	}
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		switch action {
		case storageCapabilitiesAction:
			return map[string]any{"nodeId": r.NodeID, "version": float64(1), "generation": "g", "storageQuotaEnabled": true, "runningScanIntervalMinutes": float64(60)}, nil
		case "instance.controlCapabilities":
			return map[string]any{"storageQuotaVersion": float64(1)}, nil
		default:
			return nil, status.Error(codes.Unimplemented, "未预期的测试请求")
		}
	}
	if _, err := s.SetStorageQuota(ctx, Actor{User: store.User{ID: 2, Role: "user"}, Recheck: a.Recheck}, r.ID, SetStorageQuotaInput{Version: r.Version, Quota: StorageQuotaInput{Present: true}}); !errors.Is(err, ErrForbidden) {
		t.Fatal("普通用户不能解除配额", err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	var group sync.WaitGroup
	for _, mb := range []int64{2, 3} {
		group.Go(func() {
			<-start
			v, err := s.SetStorageQuota(ctx, a, r.ID, SetStorageQuotaInput{Version: r.Version, Quota: StorageQuotaInput{Present: true, MB: &mb}})
			if err == nil && (v.Storage == nil || v.Storage.SyncStatus != "pending" || !v.Storage.Locked || !storageEqual(v.Storage.QuotaMB, &mb)) {
				t.Errorf("已保存不等于节点已解锁：%+v", v.Storage)
			}
			results <- err
		})
	}
	close(start)
	group.Wait()
	first, second := <-results, <-results
	if !(first == nil && errors.Is(second, ErrConflict) || second == nil && errors.Is(first, ErrConflict)) {
		t.Fatal("同版本只能成功修改一次", first, second)
	}
	fresh, err := s.load(ctx, r.ID)
	if err != nil || fresh.Version != r.Version+1 {
		t.Fatal(fresh, err)
	}
	if err := s.verifyStorageStop(ctx, fresh, operationRecord{StorageRevision: 1}); !errors.Is(err, ErrConflict) {
		t.Fatal("旧修订停机必须取消", err)
	}
	reply, err := decodeStorageStatus(r, storageFixtureStatus(r, scope, 2, strconv.FormatInt(*fresh.StorageQuotaMB*storageBytesPerMB, 10), 1500000, false, false))
	if err != nil {
		t.Fatal(err)
	}
	st.readNode(fresh, reply)
	if view := st.view(fresh, true, false); view == nil || view.Locked || view.SyncStatus != "synced" {
		t.Fatalf("取得相同修订真实确认后方可释放：%+v", view)
	}
}

func TestStorageQuotaThresholdAndScanScheduling(t *testing.T) {
	_, _, _, r, scope := storageFixture(t)
	r.StorageQuotaMB = new(int64(1))
	st := storageState{Available: true, Known: true}
	for _, used := range []uint64{0, storageBytesPerMB, storageBytesPerMB + 1} {
		node, err := decodeStorageStatus(r, storageFixtureStatus(r, scope, 1, "1000000", used, used > storageBytesPerMB, false))
		if err != nil {
			t.Fatal(err)
		}
		st.readNode(r, node)
		if st.OverQuota != (used > storageBytesPerMB) || st.UsedBytes == nil || *st.UsedBytes != used {
			t.Fatal(st)
		}
	}
	start := instancewire.Snapshot{RunID: operationID(), State: "running"}
	at := *st.SampledAt
	if !st.shouldScan(at, time.Hour, start) {
		t.Fatal("新运行代次应触发检查")
	}
	st.LastFullScan, st.ScannedRunID, st.ScannedRunning = &at, start.RunID, true
	if st.shouldScan(at.Add(time.Hour-time.Second), time.Hour, start) || !st.shouldScan(at.Add(time.Hour), time.Hour, start) {
		t.Fatal("运行周期应以完整扫描时间为准")
	}
	start.State = "stopped"
	if !st.shouldScan(at, time.Hour, start) {
		t.Fatal("同代次退出后应补一次校核")
	}
	st.ScannedRunning = false
	if st.shouldScan(at.Add(2*time.Hour), time.Hour, start) {
		t.Fatal("已停止的实例不应周期性重扫")
	}
}

type storageTaskWire struct {
	*catalogTestWire
	task func(key, task string) (instancewire.TaskResult, error)
}

func (w storageTaskWire) Task(_ context.Context, _, _, action, key, task string) (instancewire.TaskResult, error) {
	if action != storageScanAction {
		return instancewire.TaskResult{}, status.Error(codes.InvalidArgument, "不是原磁盘扫描任务")
	}
	return w.task(key, task)
}

func TestStorageQuotaLostScanReplyUsesOriginalRequest(t *testing.T) {
	s, w, _, r, scope := storageFixture(t)
	ctx := t.Context()
	key := operationID()
	state := storageState{Available: true, Revision: 3, Scope: scope, ScanRequest: key, ScanRequestedAt: s.now()}
	var queries int
	s.wire = storageTaskWire{w, func(got, task string) (instancewire.TaskResult, error) {
		queries++
		if got != key || task != "" {
			t.Fatalf("只可按原提交号查证：%s %s", got, task)
		}
		if queries == 1 {
			return instancewire.TaskResult{}, status.Error(codes.Unavailable, "暂时断线")
		}
		return instancewire.TaskResult{State: "succeeded", Result: storageFixtureStatus(r, scope, 3, nil, 42, false, false)}, nil
	}}
	if err := s.pollStorageScan(ctx, r, &state); err == nil || state.ScanRequest != key {
		t.Fatal("断线不能清掉原号", state, err)
	}
	if err := s.pollStorageScan(ctx, r, &state); err != nil || state.ScanRequest != "" || state.LastFullScan == nil || state.UsedBytes != nil {
		t.Fatal("原任务终态只清理原号；不以旧回执覆盖节点实时用量", state, err)
	}
}

type storageScanCaps struct{ cloneCapsNode }

func (n storageScanCaps) ListCapabilities(ctx context.Context, req *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	c, err := n.cloneCapsNode.ListCapabilities(ctx, req, opts...)
	if err == nil {
		c.Plugins[1].Actions = append(c.Plugins[1].Actions, &pb.Action{Name: storageCapabilitiesAction})
	}
	return c, err
}

type storageScanWire struct {
	*instancewire.Service
	records map[string]Record
	receipt func(context.Context, string, string, string) (instancewire.TaskResult, error)
	submit  func(string, string, map[string]any) (string, error)
}

func (w storageScanWire) Get(_ context.Context, _, _, remote string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: remote, State: "stopped", Config: map[string]any{"cwd": w.records[remote].WorkDir}}, nil
}

func (w storageScanWire) Call(_ context.Context, node, _, action, _ string, in map[string]any) (map[string]any, error) {
	switch action {
	case storageCapabilitiesAction:
		return map[string]any{"nodeId": node, "version": float64(1), "generation": cloneGeneration, "storageQuotaEnabled": true, "runningScanIntervalMinutes": float64(60)}, nil
	case "instance.controlCapabilities":
		return map[string]any{"storageQuotaVersion": float64(1)}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": cloneHostBinding(str(in, "path"))}, nil
	case storageStatusAction:
		r := w.records[str(in, "instanceId")]
		v := storageFixtureStatus(r, cloneHostBinding(r.WorkDir), 1, nil, 0, false, false)
		v["scanStatus"] = "unknown"
		delete(v, "usedBytes")
		return v, nil
	default:
		return nil, status.Error(codes.Unimplemented, "不是扫描测试动作")
	}
}

func (w storageScanWire) Task(ctx context.Context, node, _, _ string, key, id string) (instancewire.TaskResult, error) {
	return w.receipt(ctx, node, key, id)
}

func (w storageScanWire) Submit(_ context.Context, node, _, _ string, key string, in map[string]any) (string, error) {
	return w.submit(node, key, in)
}

func TestStorageQuotaContinuesConfirmedSlicesOnIndependentNodes(t *testing.T) {
	s, _, _, first, _ := storageFixture(t)
	ctx := t.Context()
	second := first
	second.ID, second.RemoteID, second.NodeID = operationID(), operationID(), operationID()
	if err := s.db.AddNode(ctx, store.Node{ID: second.NodeID, Name: "第二节点"}, s.now()); err != nil {
		t.Fatal(err)
	}
	waiting := first
	waiting.ID, waiting.RemoteID, waiting.WorkDir = operationID(), operationID(), "/games/waiting"
	for _, r := range []Record{second, waiting} {
		if err := s.put(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	byNode := map[string]Record{first.NodeID: first, second.NodeID: second}
	original := map[string]string{first.NodeID: operationID(), second.NodeID: operationID()}
	for _, r := range []Record{first, second, waiting} {
		st := storageState{Available: true, WorkDir: r.WorkDir, Scope: cloneHostBinding(r.WorkDir), Revision: 1}
		if r.ID != waiting.ID {
			st.ScanRequest, st.ScanTask, st.ScanRequestedAt, st.ScanDirtySequence = original[r.NodeID], r.ID, s.now(), 4
		}
		if err := s.saveStorage(ctx, r.ID, st); err != nil {
			t.Fatal(err)
		}
	}
	arrivals := make(chan string, 2)
	release := make(chan struct{})
	var done sync.Once
	t.Cleanup(func() { done.Do(func() { close(release) }) })
	s.wire = storageScanWire{
		Service: instancewire.New(func(_ context.Context, node string, fn func(store.Node, *agentclient.Client) error) error {
			return fn(store.Node{ID: node}, &agentclient.Client{Node: storageScanCaps{}, Plugins: cloneCapsInventory{}, Invoke: cloneProbes(t)})
		}),
		records: map[string]Record{first.RemoteID: first, second.RemoteID: second, waiting.RemoteID: waiting},
		receipt: func(call context.Context, node, key, task string) (instancewire.TaskResult, error) {
			r := byNode[node]
			if key != original[node] || task != r.ID {
				return instancewire.TaskResult{}, errors.New("原分片派到了错误的节点")
			}
			arrivals <- node
			select {
			case <-call.Done():
				return instancewire.TaskResult{}, call.Err()
			case <-release:
			}
			return instancewire.TaskResult{State: "succeeded", Result: storageFixtureStatus(r, cloneHostBinding(r.WorkDir), 1, nil, 42, false, true)}, nil
		},
		submit: func(node, key string, in map[string]any) (string, error) {
			r := byNode[node]
			st, err := s.loadStorage(ctx, r.ID)
			if err != nil || st.ScanRequest != key || key == original[node] || in["instanceId"] != r.RemoteID || in["revision"] != "1" {
				t.Errorf("仅可对原节点原实例持久化新号后续片：%+v %+v %v", st, in, err)
				return "", errors.New("续片核对失败")
			}
			return key, nil
		},
	}
	finished := make(chan error, 1)
	go func() {
		fast, err := s.reconcileStorage(ctx)
		if err == nil && !fast {
			err = errors.New("已受理续片应启用快速查证")
		}
		finished <- err
	}()
	seen := map[string]bool{}
	timeout := time.NewTimer(3 * time.Second)
	defer timeout.Stop()
	for range 2 {
		select {
		case node := <-arrivals:
			seen[node] = true
		case <-timeout.C:
			done.Do(func() { close(release) })
			<-finished
			t.Fatal("两个节点未并行查证原扫描任务", seen)
		}
	}
	done.Do(func() { close(release) })
	if err := <-finished; err != nil || len(seen) != 2 {
		t.Fatal(seen, err)
	}
	for _, r := range []Record{first, second, waiting} {
		st, err := s.loadStorage(ctx, r.ID)
		if err != nil || st.UsedBytes != nil || st.LastFullScan != nil {
			t.Fatal("分片回执不能成为实时用量", st, err)
		}
		if r.ID == waiting.ID {
			if st.ScanRequest != "" || st.ScanStatus != "pending" {
				t.Fatal("同节点不能同时开始另一个实例的扫描", st)
			}
		} else if st.ScanRequest == "" || st.ScanRequest == original[r.NodeID] || st.ScanTask != st.ScanRequest || st.ScanDirtySequence != 4 || st.NextCheck.Sub(s.now()) != storageScanInterval {
			t.Fatal("同一轮应提交并保留已受理续片", st)
		}
	}
}

func TestStorageQuotaDoesNotContinueChangedScopeOrUnknownReceipt(t *testing.T) {
	for _, stage := range []string{"配额变化", "目录代次变化", "原任务断线"} {
		t.Run(stage, func(t *testing.T) {
			s, w, _, r, scope := storageFixture(t)
			cap := storageNodeCapability{Enabled: true, Generation: "g", Interval: time.Hour}
			old := operationID()
			st := storageState{Available: true, WorkDir: r.WorkDir, Scope: scope, Revision: 1, ScanRequest: old, ScanTask: r.ID, ScanPending: true}
			if err := s.saveStorage(t.Context(), r.ID, st); err != nil {
				t.Fatal(err)
			}
			if stage == "配额变化" {
				r.StorageQuotaMB = new(int64(1))
				if err := s.update(t.Context(), r); err != nil {
					t.Fatal(err)
				}
			} else if stage == "目录代次变化" {
				cap.Generation = "new"
			}
			s.wire = storageTaskWire{w, func(key, task string) (instancewire.TaskResult, error) {
				if key != old || task != r.ID {
					t.Fatal("原编号错误", key, task)
				}
				if stage == "原任务断线" {
					return instancewire.TaskResult{}, status.Error(codes.Unavailable, "节点连接中断")
				}
				return instancewire.TaskResult{State: "succeeded", Result: storageFixtureStatus(r, scope, 1, nil, 42, false, true)}, nil
			}}
			active, err := s.reconcileStorageInstance(t.Context(), r.ID, "linux", cap, true, false)
			next, loadErr := s.loadStorage(t.Context(), r.ID)
			if stage == "原任务断线" {
				if !active || err == nil || loadErr != nil || next.ScanRequest != old || next.NextCheck.Sub(s.now()) != storageIdleInterval {
					t.Fatal("断线需保留原号，按普通间隔查证", next, err, loadErr)
				}
			} else if active || err != nil || loadErr != nil || next.ScanRequest != "" {
				t.Fatal("策略或授权变化后不能沿旧游标续片", next, err, loadErr)
			}
		})
	}
}

func TestStorageQuotaRemovalIsNotAnExplicitDisable(t *testing.T) {
	s, _, _, r, scope := storageFixture(t)
	r.StorageQuotaMB = new(int64(1))
	ctx := t.Context()
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	st := storageState{Known: true, Available: true, CanEnforce: true, WorkDir: r.WorkDir, QuotaMB: r.StorageQuotaMB, Scope: scope,
		Revision: 2, Synced: true, Locked: true, OverQuota: true}
	if err := s.saveStorage(ctx, r.ID, st); err != nil {
		t.Fatal(err)
	}
	if _, err := s.reconcileStorageInstance(ctx, r.ID, "linux", storageNodeCapability{}, false, false); err != nil {
		t.Fatal(err)
	}
	if err := s.checkStorageWrite(ctx, r); !errors.Is(err, ErrConflict) {
		t.Fatalf("组件消失并未解除节点门禁：%v", err)
	}
	if _, err := s.reconcileStorageInstance(ctx, r.ID, "linux", storageNodeCapability{DisabledVerified: true}, false, false); err != nil {
		t.Fatal(err)
	}
	st, err := s.loadStorage(ctx, r.ID)
	if err != nil || st.view(r, true, false) != nil || s.checkStorageWrite(ctx, r) != nil {
		t.Fatal("明确关闭后隐藏磁盘配额并释放派生限制", st, err)
	}
}

type quotaLifecycleWire struct{ *lifecycleWire }

func (quotaLifecycleWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"docker": {GracefulStop: true, StopInput: true}}}, nil
}

func TestStorageQuotaDockerOnlyDispatchesGracefulStop(t *testing.T) {
	for _, stopInput := range []string{"", "stop"} {
		t.Run("退出命令="+stopInput, func(t *testing.T) {
			s, w, r, _ := newLifecycle(t)
			ctx := t.Context()
			r.ID, r.RemoteID, r.Provider, r.Mode, r.StopInput = operationID(), operationID(), instancewire.Docker, "docker", stopInput
			r.StorageQuotaMB = new(int64(1))
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			p := instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: r.Mode, State: "running", RunID: operationID(), RunMode: r.Mode, Revision: r.Revision}
			w.snap = p
			s.wire = quotaLifecycleWire{w}
			scope := map[string]any{"generation": "g"}
			st := storageState{Available: true, Known: true, WorkDir: r.WorkDir, QuotaMB: r.StorageQuotaMB, Synced: true, Locked: true,
				OverQuota: true, TrustSample: true, Revision: 1, LockEpoch: 1, Scope: scope}
			if err := s.saveStorage(ctx, r.ID, st); err != nil {
				t.Fatal(err)
			}
			w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
				if action != storageStatusAction {
					t.Fatal("不应调用其它节点动作", action)
				}
				return storageFixtureStatus(r, scope, 1, "1000000", 1000001, true, false), nil
			}
			var calls int
			w.submit = func(action, _ string, in map[string]any) (string, error) {
				calls++
				if stopInput == "" || action != directStopAction || in["gracefulOnly"] != true || in["stopInput"] != "stop\r" || in["runId"] != p.RunID {
					t.Fatalf("不允许强杀，且只停止原代次：%s %+v", action, in)
				}
				return operationID(), nil
			}
			if err := s.syncStorageStop(ctx, r, p, &st); err != nil || st.StopOperationID == "" {
				t.Fatal(st, err)
			}
			original := st.StopOperationID
			if err := s.advanceOperation(ctx, original, r.ID); err != nil {
				t.Fatal(err)
			}
			if err := s.syncStorageStop(ctx, r, p, &st); err != nil || st.StopOperationID != original {
				t.Fatal("原代次超额停机必须去重", st, err)
			}
			if stopInput == "" && (calls != 0 || st.StopStatus != "failed") || stopInput != "" && (calls != 1 || st.StopStatus != "stopping") {
				t.Fatal(calls, st.StopStatus)
			}
		})
	}
}
