package instances

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

func TestCatalogEditUnknownReconcilesOnlyExactDefinition(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	original := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: "旧名称", Mode: "native", Version: 7, Revision: 4, WorkDir: "/games/old", StopInput: "old\n", Directories: []Directory{{Path: "/games/old", Owned: true}}}
	if err := s.put(t.Context(), original); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: original.Name, State: "stopped", Mode: "native", Revision: 4,
		Config: map[string]any{"mode": "native", "cpuCores": []any{float64(0)}, "managedStdin": true}}
	edit := EditInput{Version: 7, Name: "新名称", WorkDir: "/games/new", StopInput: new("quit\n"), Restart: true, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--new"}}}
	calls := 0
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		calls++
		if action != "instance.save" || input["instanceId"] != original.RemoteID {
			t.Fatal("不应派发其他动作", action, input)
		}
		op, err := s.readOperation(t.Context(), key)
		if err != nil || op.PayloadDigest == "" || op.RemoteRevision != 4 || op.Status != opRunning {
			t.Fatal(op, err)
		}
		raw, err := s.db.InstanceOperation(t.Context(), key)
		if err != nil || strings.Contains(string(raw), "new-program") || strings.Contains(string(raw), "--new") {
			t.Fatal("日志不能保存原配置", err)
		}
		return nil, status.Error(codes.Unavailable, "回执丢失")
	}
	started, err := s.Edit(t.Context(), a, original.ID, edit)
	if err != nil || started.Status != opReview {
		t.Fatal(started, err)
	}
	if _, err = s.Edit(t.Context(), a, original.ID, edit); !errors.Is(err, ErrConflict) {
		t.Fatal("未知期间不能再次编辑", err)
	}
	newer := original
	newer.Version = 10
	newer.Revision = 5 // 模拟其他观察已保存同版本快照，但没有完成原编辑的面板字段。
	newer.Name = edit.Name
	newer.MemberIDs = []int64{77}
	expiry := s.now().Add(time.Hour)
	newer.ExpiresAt = &expiry
	if err := s.put(t.Context(), newer); err != nil {
		t.Fatal(err)
	}
	matching := instancewire.Snapshot{ID: original.RemoteID, Name: edit.Name, Mode: "pty", State: "stopped", Revision: 5, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--new"}, "cwd": "/games/new", "recordLogs": true}}
	for name, other := range map[string]instancewire.Snapshot{
		"远端编号":    {ID: uuid.NewString(), Name: matching.Name, Mode: matching.Mode, Revision: 5, Config: matching.Config},
		"同名不同参数":  {ID: matching.ID, Name: matching.Name, Mode: matching.Mode, Revision: 5, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--different"}, "cwd": "/games/new", "recordLogs": true}},
		"超出预期版本":  {ID: matching.ID, Name: matching.Name, Mode: matching.Mode, Revision: 6, Config: matching.Config},
		"同配置不同名称": {ID: matching.ID, Name: "另外的名称", Mode: matching.Mode, Revision: 5, Config: matching.Config},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := s.catalogListObservation(t.Context(), a, newer, catalogObservation{snapshot: other, version: newer.Version}, w.c); err != nil {
				t.Fatal(err)
			}
			op, err := s.readOperation(t.Context(), started.ID)
			if err != nil || op.Status != opReview {
				t.Fatal(op, err)
			}
		})
	}
	result, err := s.catalogListObservation(t.Context(), a, newer, catalogObservation{snapshot: matching, version: newer.Version}, w.c)
	if err != nil || result.Version != 11 || result.Mode != "pty" || result.StopInput != *edit.StopInput || result.WorkDir != edit.WorkDir || len(result.Directories) != 2 || !result.Directories[0].Owned || result.Directories[1].Owned || !result.ExpiresAt.Equal(expiry) || len(result.MemberIDs) != 1 || result.MemberIDs[0] != 77 {
		t.Fatal(result, err)
	}
	op, err := s.readOperation(t.Context(), started.ID)
	if err != nil || op.Status != opCompleted || calls != 1 || !strings.Contains(op.Message, "未自动重启") {
		t.Fatal(op, err, calls)
	}
}

func TestCatalogEditUncertainDirectoryDoesNotBlockFollowingEdit(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name, Version: 1, Revision: 1}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "native", State: "stopped", Revision: 1}
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root"
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "file.createBoundDirectory" {
			t.Fatal("保存尚未派发", action)
		}
		return nil, status.Error(codes.Unavailable, "未知是否建目录")
	}
	result, err := s.Edit(t.Context(), a, r.ID, EditInput{Version: 1, Name: r.Name, WorkDir: in.WorkDir, CreateDirectory: true, Config: in.Config})
	if err != nil || result.Status != opFailed || len(result.Steps) != 2 || result.Steps[0].Status != opReview || result.Steps[1].Status != opFailed || !strings.Contains(result.Message, "未派发实例保存") {
		t.Fatal(result, err)
	}
	w.c.DirectoryBinding = false
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			t.Fatal(action)
		}
		return catalogReply(r.RemoteID, 2, input), nil
	}
	next, err := s.Edit(t.Context(), a, r.ID, EditInput{Version: 1, Name: r.Name, WorkDir: "/other", Config: in.Config})
	if err != nil || next.Status != opCompleted {
		t.Fatal(next, err)
	}
}

func TestCatalogRecoverDirectoryOnlyUnknownDoesNotDispatch(t *testing.T) {
	s, _, actor, in := catalogFixture(t)
	rec := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: uuid.NewString()}
	op := s.newOperation(actor, rec, "edit", false)
	op.Status = opReview
	op.Steps = []OperationStepView{{Action: "file.createBoundDirectory", Status: opReview, Target: in.WorkDir, RequestID: uuid.NewString()}, {Action: "instance.save", Status: opPending, RequestID: op.ID}}
	if err := s.writeOperation(t.Context(), &op, true); err != nil {
		t.Fatal(err)
	}
	restarted := New(s.db, nil, nil, nil)
	if err := restarted.catalogRecover(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	got, err := restarted.readOperation(t.Context(), op.ID)
	if err != nil || got.Status != opFailed || got.Steps[0].Status != opReview || got.Steps[0].RequestID != op.Steps[0].RequestID || got.Steps[0].Target != in.WorkDir || got.Steps[1].Status != opFailed {
		t.Fatal(got, err)
	}
}

type editRecoveryNode struct {
	pb.NodeServiceClient
	supported bool
}

func (n editRecoveryNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	var actions []*pb.Action
	if n.supported {
		actions = append(actions, &pb.Action{Name: instancewire.NativeResolveSave})
	}
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Native, Actions: actions}}}, nil
}

func editRecoveryFixture(t *testing.T) (*Service, Actor, Record, OperationView) {
	t.Helper()
	s, w, a, in := catalogFixture(t)
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: "原实例", Mode: "pty", WorkDir: "/games/old", Version: 5, Revision: 5, State: "stopped"}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: r.Mode, State: r.State, Revision: r.Revision}
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			t.Fatal(action)
		}
		return nil, status.Error(codes.Aborted, "原保存已派发，回执不明")
	}
	op, err := s.Edit(t.Context(), a, r.ID, EditInput{Version: r.Version, Name: "修改后的实例", WorkDir: r.WorkDir, Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}}})
	if err != nil || op.Status != opReview {
		t.Fatal(op, err)
	}
	return s, a, r, op
}

func editRecoveryWire(t *testing.T, r Record, op OperationView, supported bool, snap map[string]any, reply func() (map[string]any, error)) *instancewire.Service {
	t.Helper()
	client := &agentclient.Client{Node: editRecoveryNode{supported: supported}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		in := req.GetInput().AsMap()
		if req.GetPluginId() != instancewire.Native || in["instanceId"] != r.RemoteID {
			t.Error("串到其他实例或提供方", req)
			return nil, errors.New("目标不符")
		}
		out := snap
		switch req.GetAction() {
		case "instance.get":
		case instancewire.NativeResolveSave:
			if in["saveRequestId"] != op.ID || in["revision"] != float64(r.Revision) || req.GetRequestId() == op.ID {
				t.Error("没有绑定独立调用号、原保存号及版本", req)
				return nil, errors.New("请求绑定不符")
			}
			var err error
			if out, err = reply(); err != nil {
				return nil, err
			}
		default:
			t.Error("不能重发保存或启动实例", req)
			return nil, errors.New("不应派发")
		}
		body, err := structpb.NewStruct(out)
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: body}, err
	})}
	return instancewire.New(func(_ context.Context, node string, run func(store.Node, *agentclient.Client) error) error {
		if node != r.NodeID {
			t.Error("核对发往其他节点", node)
			return nodes.ErrIdentity
		}
		return run(store.Node{ID: node}, client)
	})
}

func TestExplicitEditRecoveryRequiresOriginalBindingAndTrustedProof(t *testing.T) {
	for _, tc := range []struct {
		name, invalid string
		want          error
		calls         int
	}{
		{"旧节点无核对能力", "old", ErrConflict, 0},
		{"节点版本已前进", "advanced", ErrConflict, 0},
		{"原节点读回错实例", "snapshot", nodes.ErrUnverified, 0},
		{"原回执节点绑定不符", "node", ErrConflict, 0},
		{"原核对回执断连", "timeout", nodes.ErrUnverified, 1},
		{"回执绑定其他保存号", "request", nodes.ErrUnverified, 1},
		{"回执绑定其他实例", "instance", nodes.ErrUnverified, 1},
		{"回执不确认原版本", "revision", nodes.ErrUnverified, 1},
		{"回执没有确认封存", "unsealed", nodes.ErrUnverified, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, a, r, op := editRecoveryFixture(t)
			snap := catalogReply(r.RemoteID, r.Revision, map[string]any{"name": r.Name, "config": map[string]any{"mode": r.Mode}})
			switch tc.invalid {
			case "node":
				stored, err := s.readOperation(t.Context(), op.ID)
				if err != nil {
					t.Fatal(err)
				}
				stored.CatalogRecord.NodeID = uuid.NewString()
				if err := s.writeOperation(t.Context(), &stored, false); err != nil {
					t.Fatal(err)
				}
			case "advanced":
				snap["revision"] = float64(r.Revision + 2)
			case "snapshot":
				snap["instanceId"] = uuid.NewString()
			}
			calls := 0
			s.wire = editRecoveryWire(t, r, op, tc.invalid != "old", snap, func() (map[string]any, error) {
				calls++
				out := map[string]any{"instanceId": r.RemoteID, "saveRequestId": op.ID, "revision": float64(r.Revision), "unchanged": true}
				switch tc.invalid {
				case "timeout":
					return nil, context.DeadlineExceeded
				case "request":
					out["saveRequestId"] = uuid.NewString()
				case "instance":
					out["instanceId"] = uuid.NewString()
				case "revision":
					out["revision"] = float64(r.Revision + 1)
				case "unsealed":
					delete(out, "unchanged")
				}
				return out, nil
			})
			if _, err := s.ReconcileEdit(t.Context(), a, op.ID); !errors.Is(err, tc.want) || calls != tc.calls {
				t.Fatalf("核对结果 %v，节点结单调用 %d 次", err, calls)
			}
			row, err := s.Operation(t.Context(), a, op.ID)
			if err != nil || row.Status != opReview || !row.CanReconcileEdit || !errors.Is(s.ensureInstanceIdle(t.Context(), r.ID), ErrConflict) {
				t.Fatal("不能释放未确认的保存", row, err)
			}
		})
	}
}

func TestExplicitEditRecoveryConfirmsMatchingAppliedDefinitionWithoutSealing(t *testing.T) {
	s, a, r, op := editRecoveryFixture(t)
	snap := catalogReply(r.RemoteID, r.Revision+1, map[string]any{
		"name": "修改后的实例", "config": map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": r.WorkDir},
	})
	s.wire = editRecoveryWire(t, r, op, true, snap, func() (map[string]any, error) {
		t.Fatal("已能通过原完整配置确认保存，不应封存")
		return nil, nil
	})
	v, err := s.ReconcileEdit(t.Context(), a, op.ID)
	if err != nil || v.Status != opCompleted || v.EditReconcileResult != "" || v.CanReconcileEdit {
		t.Fatal(v, err)
	}
	row, err := s.load(t.Context(), r.ID)
	if err != nil || row.Name != "修改后的实例" || row.Revision != r.Revision+1 || row.State != "stopped" {
		t.Fatal(row, err)
	}
}

func TestExplicitEditRecoverySerializesAndUnlocksOnlyTheOriginalEdit(t *testing.T) {
	s, a, r, op := editRecoveryFixture(t)
	ctx := t.Context()
	other := store.Node{ID: uuid.NewString(), Name: "另一节点"}
	if err := s.db.AddNode(ctx, other, s.now()); err != nil {
		t.Fatal(err)
	}
	ordinary := a
	ordinary.User.Role = "user"
	if _, err := s.ReconcileEdit(ctx, ordinary, op.ID); !errors.Is(err, ErrForbidden) {
		t.Fatal("普通用户不能解除待核查", err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	snap := catalogReply(r.RemoteID, r.Revision, map[string]any{"name": r.Name, "config": map[string]any{"mode": r.Mode}})
	s.wire = editRecoveryWire(t, r, op, true, snap, func() (map[string]any, error) {
		if calls.Add(1) == 1 {
			close(entered)
		}
		<-release
		return map[string]any{"instanceId": r.RemoteID, "saveRequestId": op.ID, "revision": float64(r.Revision), "unchanged": true}, nil
	})
	type result struct {
		view OperationView
		err  error
	}
	results := make(chan result, 2)
	reconcile := func(actor Actor) {
		v, err := s.ReconcileEdit(ctx, actor, op.ID)
		results <- result{v, err}
	}
	go reconcile(a)
	select {
	case <-entered:
	case got := <-results:
		t.Fatal("未派发核对", got)
	case <-time.After(3 * time.Second):
		t.Fatal("等待核对超时")
	}
	second := a
	secondEntered := make(chan struct{})
	var checks atomic.Int32
	second.Recheck = func() error {
		if checks.Add(1) == 1 {
			close(secondEntered)
		}
		return nil
	}
	go reconcile(second)
	<-secondEntered
	idleDuring := s.ensureInstanceIdle(ctx, r.ID)
	close(release)
	for range 2 {
		got := <-results
		if got.err != nil || got.view.ID != op.ID || got.view.Status != opFailed || got.view.CanReconcileEdit || got.view.EditReconcileResult != "notApplied" || !strings.Contains(got.view.Message, "未生效") {
			t.Fatal(got)
		}
	}
	after, err := s.load(ctx, r.ID)
	if !errors.Is(idleDuring, ErrConflict) || calls.Load() != 1 || s.ensureInstanceIdle(ctx, r.ID) != nil || err != nil || after.Name != r.Name || after.WorkDir != r.WorkDir || after.Revision != r.Revision {
		t.Fatal("未可信前必须占用，可信后只结原单，不修改定义", idleDuring, calls.Load(), after, err)
	}
}

func TestCatalogConfigDigestNormalizesWireDefaultsNotEnvironment(t *testing.T) {
	before := map[string]any{"mode": "docker", "image": "local:1", "env": map[string]any{"SECRET": "prior"}, "mounts": []any{map[string]any{"source": "/host", "target": "/data"}}, "ports": []any{map[string]any{"hostPort": float64(53), "containerPort": float64(53), "protocol": "tcp"}}}
	after := map[string]any{"mode": "docker", "image": "local:1", "args": []any{}, "networkMode": "bridge", "cpuCores": []any{}, "env": map[string]any{"SECRET": "prior"}, "mounts": []any{map[string]any{"source": "/host", "target": "/data", "readOnly": false}}, "ports": []any{map[string]any{"hostPort": float64(53), "containerPort": float64(53)}}}
	a, err := catalogConfigDigest("docker", before)
	b, err2 := catalogConfigDigest("docker", after)
	if err != nil || err2 != nil || a != b {
		t.Fatal("Agent 默认值不应导致冲突", err, err2)
	}
	after["env"].(map[string]any)["SECRET"] = "changed"
	changed, err := catalogConfigDigest("docker", after)
	if err != nil || changed == a || strings.Contains(changed, "changed") {
		t.Fatal("摘要必须纳入环境值变化且不能包含明文", err)
	}
}
