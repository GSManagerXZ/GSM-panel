package instances

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

type directStopCapsNode struct{ pb.NodeServiceClient }

func (directStopCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Native, Actions: []*pb.Action{
		{Name: directStopAction, Asynchronous: true},
	}}}}, nil
}

func TestLifecyclePTYStopUsesCommandOnlyWhenConfigured(t *testing.T) {
	for _, tc := range []struct{ name, input, step, sent string }{
		{"空命令", "", directStopAction, ""},
		{"命令自动提交", "stop", nativeStopAction, "stop\r"},
		{"表单换行转成回车", "stop\n", nativeStopAction, "stop\r"},
		{"CRLF不重复提交", "stop\r\n", nativeStopAction, "stop\r"},
		{"已有回车不重复", "stop\r", nativeStopAction, "stop\r"},
		{"各行按终端回车提交", "say closing\nstop", nativeStopAction, "say closing\rstop\r"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, r, _ := newLifecycle(t)
			a, _ := lifecycleAdmin(t, s)
			ctx := t.Context()
			r.StopInput = tc.input
			if err := s.put(ctx, r); err != nil {
				t.Fatal(err)
			}
			if tc.step == directStopAction {
				s.wire = cleanupGateway{lifecycleWire: w, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
					return fn(store.Node{ID: r.NodeID}, &agentclient.Client{Node: directStopCapsNode{}})
				})}
			}
			run := operationID()
			w.snap.State, w.snap.RunID, w.snap.RunMode = "running", run, "pty"
			v, err := s.Power(ctx, a, r.ID, "stop")
			if err != nil || len(v.Steps) != 1 || v.Steps[0].Action != tc.step {
				t.Fatal(v, err)
			}
			w.submit = func(action, key string, in map[string]any) (string, error) {
				_, hasInput := in["stopInput"]
				if action != tc.step || key != v.Steps[0].RequestID || str(in, "instanceId") != r.RemoteID || str(in, "runId") != run || str(in, "stopInput") != tc.sent || hasInput != (tc.sent != "") {
					t.Fatal(action, key, in)
				}
				return "original-stop", nil
			}
			if err := s.advanceOperation(ctx, v.ID, r.ID); err != nil {
				t.Fatal(err)
			}
			w.snap.State = "stopping"
			if tc.step == directStopAction {
				if _, err := s.Power(ctx, a, r.ID, "forceStop"); !errors.Is(err, ErrConflict) {
					t.Fatal("强制停止已在途，不应再次终止", err)
				}
			}
			w.task = func(action, key, id string) (instancewire.TaskResult, error) {
				if action != tc.step || key != v.Steps[0].RequestID || id != "original-stop" {
					t.Fatal(action, key, id)
				}
				result := stopReply(r, run, "exited")
				if tc.step == directStopAction {
					delete(result, "stopMode")
				}
				return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: result}, nil
			}
			for range 2 {
				if err := s.advanceOperation(ctx, v.ID, r.ID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := s.Operation(ctx, a, v.ID)
			if err != nil || got.Status != opCompleted {
				t.Fatal(got, err)
			}
		})
	}
}

func TestLifecyclePTYStopRejectsOversizeAfterAddingEnter(t *testing.T) {
	s, w, r, _ := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	ctx := t.Context()
	// 模拟旧版本已经保存了 4096 字节、但没有行尾的命令。
	r.StopInput = strings.Repeat("x", maxPTYStopInput)
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	w.snap.State, w.snap.RunID, w.snap.RunMode = "running", operationID(), "pty"
	v, err := s.Power(ctx, a, r.ID, "stop")
	if err != nil {
		t.Fatal(err)
	}
	w.submit = func(string, string, map[string]any) (string, error) {
		t.Fatal("超限命令不应派发")
		return "", nil
	}
	if err := s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	got, err := s.Operation(ctx, a, v.ID)
	if err != nil || got.Status != opFailed || !strings.Contains(got.Message, "加回车后超过 4096 字节") {
		t.Fatal(got, err)
	}
}

func TestLifecycleResolveOldStopOnlyWithVerifiedOriginalExit(t *testing.T) {
	for _, tc := range []struct{ provider, mode, step, action string }{
		{instancewire.Native, "pty", nativeStopAction, "stop"},
		{instancewire.Native, "pty", nativeStopAction, "restart"},
		{instancewire.Docker, "docker", directStopAction, "stop"},
		{instancewire.Docker, "docker", directStopAction, "restart"},
	} {
		t.Run(tc.provider+"/"+tc.action, func(t *testing.T) {
			s, w, r, _ := newLifecycle(t)
			ctx := t.Context()
			a, _ := lifecycleAdmin(t, s)
			if tc.provider == instancewire.Docker {
				r.ID, r.Provider, r.Mode = operationID(), tc.provider, tc.mode
				if err := s.put(ctx, r); err != nil {
					t.Fatal(err)
				}
			}
			run := operationID()
			w.snap.State, w.snap.RunID, w.snap.RunMode, w.snap.Mode = "running", run, tc.mode, tc.mode
			op := s.newOperation(a, r, tc.action, false)
			bindPower(&op, r, w.snap)
			i := addStep(&op, tc.step, "")
			op.Status, op.Steps[i].Status = opReview, opReview
			key := op.Steps[i].RequestID
			if tc.action == "restart" {
				addStep(&op, startAction, "")
			}
			if err := s.enqueueOperation(ctx, &op); err != nil {
				t.Fatal(err)
			}
			w.task = func(action, got, id string) (instancewire.TaskResult, error) {
				if action != tc.step || got != key || id != "" {
					t.Fatal(action, got, id)
				}
				return instancewire.TaskResult{}, status.Error(codes.NotFound, "原回执不可用")
			}
			advance := func() {
				t.Helper()
				if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
					t.Fatal(err)
				}
			}
			for _, state := range []string{"running", "stopping", "unknown"} {
				w.snap.State = state
				advance()
				if err := s.ensureInstanceIdle(ctx, r.ID); !errors.Is(err, ErrConflict) {
					t.Fatal("未确认原代次退出，不得解除占用", state, err)
				}
			}
			w.snap.State, w.snap.RunID = "exited", operationID()
			advance()
			if err := s.ensureInstanceIdle(ctx, r.ID); !errors.Is(err, ErrConflict) {
				t.Fatal("另一代次退出，不得解除占用", err)
			}
			w.snap.RunID = run
			advance()
			want := opCompleted
			if tc.action == "restart" {
				want = opFailed
			}
			got, err := s.readOperation(ctx, op.ID)
			if err != nil || got.Status != want || got.Steps[i].RequestID != key || !strings.Contains(got.Message, "原停止任务回执未确认") {
				t.Fatal(got, err)
			}
			advance() // 不得重放停止，也不得续跑原重启的启动步骤。
			if _, err := s.Power(ctx, a, r.ID, "start"); err != nil {
				t.Fatal("同代次已退出，应允许手动开启", err)
			}
		})
	}
}
