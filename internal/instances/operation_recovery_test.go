package instances

import (
	"context"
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
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type cleanupCapsNode struct{ pb.NodeServiceClient }

func (cleanupCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Files, Actions: []*pb.Action{
		{Name: "file.directoryCapabilities"}, {Name: "file.resolveDirectory"}, {Name: "file.createBoundDirectory"},
		{Name: removeBound}, {Name: "file.removeBoundDirectory", Asynchronous: true},
	}}}}, nil
}

type cleanupCapsInventory struct {
	pb.PluginManagementServiceClient
}

func (cleanupCapsInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{}, nil
}

type cleanupCapsInvoke func(*pb.InvokeRequest) (*pb.InvokeReply, error)

func (f cleanupCapsInvoke) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return f(req)
}

type cleanupGateway struct {
	*lifecycleWire
	caps   *instancewire.Service
	cancel func(action, key, id string) (instancewire.TaskResult, error)
	get    func(ctx context.Context, node, provider, id string) (instancewire.Snapshot, error)
}

func (w cleanupGateway) CancelTask(_ context.Context, _, _, action, key, id string) (instancewire.TaskResult, error) {
	if w.cancel != nil {
		return w.cancel(action, key, id)
	}
	return instancewire.TaskResult{}, errors.New("本测试不支持取消任务")
}

func (w cleanupGateway) Get(ctx context.Context, node, provider, id string) (instancewire.Snapshot, error) {
	if w.get != nil {
		return w.get(ctx, node, provider, id)
	}
	return w.lifecycleWire.Get(ctx, node, provider, id)
}

func (w cleanupGateway) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	return w.caps.Capabilities(ctx, node)
}

func sinceDefinitionDeletion(t *testing.T, s *Service, a Actor, r Record) (operationRecord, map[string]any) {
	t.Helper()
	r.Deleting = true
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	binding := map[string]any{"hostPath": r.WorkDir, "filePath": "/target", "generation": "original-root", "canRemove": true, "proof": map[string]any{"identity": "original-inode", "birth": "original-birth"}}
	op := s.newOperation(a, r, "delete", false)
	op.Thorough = true
	i := addStep(&op, deleteNative, "")
	op.Steps[i].Status = opCompleted
	i = addStep(&op, removeBound, r.WorkDir)
	op.Bindings = map[int]map[string]any{i: binding}
	if err := s.enqueueOperation(t.Context(), &op); err != nil {
		t.Fatal(err)
	}
	return op, binding
}

func TestLifecycleCleanupRechecksOriginalScopeAndAuditsOnce(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	op, binding := sinceDefinitionDeletion(t, s, a, r)
	generation := "replacement-root"
	probes := 0
	client := &agentclient.Client{Node: cleanupCapsNode{}, Plugins: cleanupCapsInventory{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		probes++
		if req.GetAction() != "file.directoryCapabilities" {
			t.Fatal(req)
		}
		out, e := structpb.NewStruct(map[string]any{"nodeId": r.NodeID, "generation": generation, "bindingVersion": float64(1)})
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: out}, e
	})}
	s.wire = cleanupGateway{lifecycleWire: w, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: r.NodeID}, client)
	})}
	observed := binding
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action != "file.resolveDirectory" || str(input, "path") != r.WorkDir {
			t.Fatal(action, input)
		}
		return map[string]any{"nodeId": r.NodeID, "binding": observed}, nil
	}
	submissions := 0
	w.submit = func(action, key string, input map[string]any) (string, error) {
		submissions++
		if action != removeBound || key != op.Steps[1].RequestID || str(input, "nodeId") != r.NodeID || !reflect.DeepEqual(input["expected"], binding) {
			t.Fatal(action, key, input)
		}
		if submissions == 1 {
			return "", status.Error(codes.Unavailable, "plugin is not ready; call not dispatched")
		}
		return "cleanup-task", nil
	}
	advance := func() {
		t.Helper()
		if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
			t.Fatal(err)
		}
	}
	assertWaiting := func(want string, count int) {
		t.Helper()
		recovered, e := s.readOperation(ctx, op.ID)
		if e != nil || recovered.Frozen || recovered.Status != opReview || recovered.Steps[1].Status != opPending || recovered.Steps[1].TaskID != "" || submissions != count || !strings.Contains(recovered.Message, want) {
			t.Fatal(recovered, submissions, e)
		}
	}
	advance()
	assertWaiting("授权代次", 0)
	// 重启保留等待状态、原请求编号和复核限频。
	restarted := New(s.db, s.wire, history, nil)
	restarted.now = s.now
	s = restarted
	advance()
	if probes != 1 {
		t.Fatalf("冷却期间不应重复探测，实际 %d", probes)
	}
	generation = str(binding, "generation")
	neighbor := Record{ID: "neighbor", NodeID: r.NodeID, Provider: r.Provider, RemoteID: operationID(), WorkDir: r.WorkDir + "/shared"}
	if err = s.put(ctx, neighbor); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(cleanupRetryInterval)
	advance()
	assertWaiting("共享", 0)
	neighbor.WorkDir = ""
	if err = s.put(ctx, neighbor); err != nil {
		t.Fatal(err)
	}
	observed = map[string]any{"hostPath": r.WorkDir, "filePath": "/target", "generation": generation, "canRemove": true, "proof": map[string]any{"identity": "new-inode", "birth": "new-birth"}}
	*now = now.Add(cleanupRetryInterval)
	advance()
	assertWaiting("原对象", 0)
	observed = binding
	*now = now.Add(cleanupRetryInterval)
	advance()
	assertWaiting("节点确认未受理", 1)
	*now = now.Add(cleanupRetryInterval)
	advance()
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != removeBound || key != op.Steps[1].RequestID || id != "cleanup-task" {
			t.Fatal(action, key, id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: map[string]any{"nodeId": r.NodeID, "expected": binding, "removed": float64(1)}}, nil
	}
	before, e := history.List(ctx, 0, 0, 20)
	if e != nil || len(before) != 2 || before[0].Operation != "deleteInstance" || before[0].Outcome != opReview || before[1].Operation != "deleteInstance" {
		t.Fatal(before, e)
	}
	advance()
	advance()
	advance()
	if _, err = s.load(ctx, r.ID); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	entries, e := history.List(ctx, 0, 0, 20)
	if e != nil || len(entries) != 3 || entries[0].Operation != "finishInstanceDeletion" || entries[0].Outcome != opCompleted {
		t.Fatal(entries, e)
	}
}

func TestLifecycleCleanupUncertainDispatchNeverReturnsToPending(t *testing.T) {
	s, w, r, now := newLifecycle(t)
	ctx := t.Context()
	op, _ := sinceDefinitionDeletion(t, s, Actor{}, r)
	calls := 0
	w.submit = func(action, key string, input map[string]any) (string, error) {
		calls++
		return "", status.Error(codes.Unavailable, "connection dropped after write")
	}
	if err := s.dispatchStep(ctx, &op, 1); err != nil {
		t.Fatal(err)
	}
	polls := 0
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		polls++
		if action != removeBound || key != op.Steps[1].RequestID || polls == 1 && id != "" || polls > 1 && id != "original-cleanup" {
			t.Fatal(action, key, id)
		}
		state := "unknown"
		message := ""
		if polls == 2 {
			state = "failed"
			message = "系统或文件执行器拒绝访问：links and child mounts are not accessible"
		}
		return instancewire.TaskResult{State: state, TaskID: "original-cleanup", Message: message}, nil
	}
	s = New(s.db, w, nil, nil)
	s.now = func() time.Time { return *now }
	for range 3 {
		*now = now.Add(cleanupRetryInterval)
		if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.readOperation(ctx, op.ID)
	if err != nil || !got.Frozen || got.Status != opReview || got.Steps[1].TaskID != "original-cleanup" || calls != 1 || polls != 2 || !strings.Contains(got.Message, "符号链接或子挂载") {
		t.Fatal(got, calls, polls, err)
	}
	if _, err = s.load(ctx, r.ID); err != nil {
		t.Fatal("可能部分执行，必须保持实例关联", err)
	}
}

func TestLifecycleTemporaryTaskReadTimeoutKeepsOriginalOperationRunning(t *testing.T) {
	s, w, r, _ := newLifecycle(t)
	ctx := t.Context()
	op, binding := sinceDefinitionDeletion(t, s, Actor{}, r)
	w.submit = func(action, key string, input map[string]any) (string, error) {
		return "original-cleanup", nil
	}
	if err := s.dispatchStep(ctx, &op, 1); err != nil {
		t.Fatal(err)
	}
	w.submit = func(string, string, map[string]any) (string, error) {
		t.Fatal("读取超时不能重新派发")
		return "", nil
	}
	polls := 0
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		polls++
		if action != removeBound || key != op.Steps[1].RequestID || id != "original-cleanup" {
			t.Fatal(action, key, id)
		}
		if polls == 1 {
			return instancewire.TaskResult{}, status.Error(codes.DeadlineExceeded, "查询超时")
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: map[string]any{"nodeId": r.NodeID, "expected": binding, "removed": float64(1)}}, nil
	}
	if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	waiting, err := s.readOperation(ctx, op.ID)
	if taskState, _ := instanceOperationProgress(waiting); err != nil || taskState != "running" || !strings.Contains(waiting.Message, "节点暂不可达") {
		t.Fatal(waiting, err)
	}
	for range 2 {
		if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.readOperation(ctx, op.ID)
	if err != nil || got.Status != opCompleted || polls != 2 {
		t.Fatal(got, polls, err)
	}
}

func TestNativeDeletionOnlyRetriesKnownPreWriteLogDrain(t *testing.T) {
	for _, message := range []string{nativeLogsDraining, "日志有未清项；已清理部分不回退，按原实例核对"} {
		t.Run(message, func(t *testing.T) {
			s, w, r, _ := newLifecycle(t)
			ctx := t.Context()
			r.Provider, r.Deleting = instancewire.Native, true
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			op := s.newOperation(Actor{}, r, "delete", false)
			op.Thorough = true
			i := addStep(&op, deleteNative, "")
			op.Steps[i].Status = opCompleted
			i = addStep(&op, purgeNative, "")
			addStep(&op, removeBound, r.WorkDir)
			if err := s.enqueueOperation(ctx, &op); err != nil {
				t.Fatal(err)
			}
			w.submit = func(action, key string, input map[string]any) (string, error) { return "original-log-task", nil }
			if err := s.dispatchStep(ctx, &op, i); err != nil {
				t.Fatal(err)
			}
			w.task = func(action, key, id string) (instancewire.TaskResult, error) {
				return instancewire.TaskResult{State: "failed", TaskID: id, Message: message}, nil
			}
			if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
				t.Fatal(err)
			}
			out, err := s.readOperation(ctx, op.ID)
			if err != nil || out.Steps[0] != op.Steps[0] || out.Steps[2] != op.Steps[2] {
				t.Fatal(out, err)
			}
			if message != nativeLogsDraining {
				if !out.Frozen || out.Status != opReview || out.Steps[i].RequestID != op.Steps[i].RequestID || len(out.LogPurgeDeferrals) != 0 {
					t.Fatal(out)
				}
				return
			}
			if out.Frozen || out.Status != opRunning || out.CleanupRetryAt == nil || nextStep(out) != i || out.Steps[i].Status != opPending ||
				out.Steps[i].TaskID != "" || out.Steps[i].RequestID == op.Steps[i].RequestID || len(out.LogPurgeDeferrals) != 1 ||
				out.LogPurgeDeferrals[0].TaskID != "original-log-task" || out.LogPurgeDeferrals[0].RequestID != op.Steps[i].RequestID {
				t.Fatal(out)
			}
		})
	}
}

type dockerDeleteCapsNode struct {
	pb.NodeServiceClient
	actions []*pb.Action
}

func (n dockerDeleteCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Docker, Actions: n.actions}}}, nil
}

func TestLifecycleDockerDeleteRequiresSelectedCapability(t *testing.T) {
	for _, tc := range []struct {
		name, state string
		action      *pb.Action
		wantSubmit  bool
	}{
		{"旧删除不是保留数据删除", "exited", &pb.Action{Name: "instance.delete", Asynchronous: true}, false},
		{"仅支持彻底删除不会先停机", "running", &pb.Action{Name: deleteDockerOwned, Asynchronous: true}, false},
		{"同步声明不兼容", "exited", &pb.Action{Name: deleteDockerKeep}, false},
		{"支持所选动作才派发", "exited", &pb.Action{Name: deleteDockerKeep, Asynchronous: true}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, r, _ := newLifecycle(t)
			a, _ := lifecycleAdmin(t, s)
			ctx := t.Context()
			r.ID, r.Provider, r.Mode = operationID(), instancewire.Docker, "docker"
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			w.snap.Mode, w.snap.RunMode, w.snap.RunID, w.snap.State = "docker", "docker", operationID(), tc.state
			w.snap.Config = map[string]any{"mode": "docker", "image": "test"}
			s.wire = cleanupGateway{lifecycleWire: w, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
				node := dockerDeleteCapsNode{actions: []*pb.Action{tc.action, {Name: directStopAction, Asynchronous: true}}}
				return fn(store.Node{ID: r.NodeID}, &agentclient.Client{Node: node})
			})}
			op, err := s.deletionPlan(a, r, w.snap, false, false, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.enqueueOperation(ctx, &op); err != nil {
				t.Fatal(err)
			}
			submitted := false
			w.submit = func(action, _ string, in map[string]any) (string, error) {
				if !tc.wantSubmit || action != deleteDockerKeep || str(in, "instanceId") != r.RemoteID {
					t.Fatal("派发了错误动作", action, in)
				}
				submitted = true
				return "delete-task", nil
			}
			if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
				t.Fatal(err)
			}
			got, err := s.readOperation(ctx, op.ID)
			if err != nil || submitted != tc.wantSubmit {
				t.Fatal(got, submitted, err)
			}
			if tc.wantSubmit {
				if got.Status != opRunning || got.Steps[0].TaskID != "delete-task" {
					t.Fatal(got)
				}
				return
			}
			if got.Status != opFailed || !strings.Contains(got.Message, deleteDockerKeep) || !strings.Contains(got.Message, "未派发") {
				t.Fatal(got)
			}
			if kept, err := s.load(ctx, r.ID); err != nil || kept.Deleting {
				t.Fatal("缺能力时保留实例并解除删除占用", kept, err)
			}
		})
	}
}

func TestLifecycleCleanupMustNotResumeAfterOriginalSessionRevoked(t *testing.T) {
	s, _, r, now := newLifecycle(t)
	ctx := t.Context()
	a, token := lifecycleAdmin(t, s)
	op, _ := sinceDefinitionDeletion(t, s, a, r)
	if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.db.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(cleanupRetryInterval)
	if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	blocked, err := s.readOperation(ctx, op.ID)
	if err != nil || !blocked.Frozen || blocked.Status != opReview || !strings.Contains(blocked.Message, "原会话") {
		t.Fatal(blocked, err)
	}
	if kept, err := s.load(ctx, r.ID); err != nil || !kept.Deleting {
		t.Fatal(kept, err)
	}
}
