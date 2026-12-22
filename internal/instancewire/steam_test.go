package instancewire

import (
	"context"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type steamPolicyStub struct {
	pb.PackageServiceClient
	managed bool
	err     error
}

func (p steamPolicyStub) GetPolicy(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PackagePolicy, error) {
	return &pb.PackagePolicy{ContainerManaged: p.managed}, p.err
}

func TestSteamNativeDefaultRequiresVerifiedContainerPolicy(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		advertised, verified bool
		rpcError             error
	}{
		{"容器节点", true, true, nil},
		{"旧宿主节点", true, false, nil},
		{"无法核实策略", true, true, status.Error(codes.Unavailable, "暂时失联")},
		{"旧 Steam 插件", false, true, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			action := &pb.Action{Name: "environment.get"}
			if tc.advertised {
				action.InputSchema = fields(t, `{"properties":{"runtime":{"type":"string","enum":["native"]}}}`)
			}
			client := &agentclient.Client{
				Node:     nodeStub{caps: []*pb.Capability{{PluginId: Steam, Actions: []*pb.Action{action}}}},
				Plugins:  inventoryStub{inventory: &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: "linux", Arch: "x86_64"}}},
				Packages: steamPolicyStub{managed: tc.verified, err: tc.rpcError},
			}
			got, err := local(client).Capabilities(t.Context(), "n")
			if err != nil || got.SteamNativeDefault != (tc.advertised && tc.verified && tc.rpcError == nil) {
				t.Fatal(got, err)
			}
		})
	}
}

func TestSteamHostSubmissionKey(t *testing.T) {
	for action, host := range map[string]string{
		"auth.begin":               "auth.run",
		"environment.probe.submit": "environment.probe",
		"accounts.delete.submit":   "accounts.delete",
		"deployment.submit":        "deployment.run",
		"branches.submit":          "branches.list",
	} {
		valid := true
		c := &agentclient.Client{Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			if req.GetPluginId() != Steam || req.GetAction() != action || req.GetRequestId() != instanceID {
				t.Fatal("错误的请求关联")
			}
			original := instanceID
			if !valid {
				original = runID
			}
			body, err := structpb.NewStruct(map[string]any{"task": map[string]any{"pluginId": Steam, "action": host, "requestId": original, "taskId": runID}})
			if err != nil {
				t.Fatal(err)
			}
			return &pb.InvokeReply{RequestId: instanceID, Output: body}, nil
		}), Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			key := req.GetSubmissionKey()
			if key.GetRequestId() != instanceID || key.GetPluginId() != Steam || key.GetAction() != host {
				t.Fatal("错误的原任务提交键")
			}
			return &pb.TaskStatus{TaskId: runID, PluginId: Steam, RequestId: instanceID, Action: host, State: pb.TaskState_TASK_STATE_RUNNING}, nil
		}}}
		w := local(c)
		if id, e := w.SubmitSteam(t.Context(), "node", action, instanceID, nil); e != nil || id != runID {
			t.Fatal(id, e)
		}
		valid = false
		if _, e := w.SubmitSteam(t.Context(), "node", action, instanceID, nil); e == nil {
			t.Fatal("不能接受其他操作的回执")
		}
		if task, e := w.Task(t.Context(), "node", Steam, action, instanceID, ""); e != nil || task.TaskID != runID || task.State != "running" {
			t.Fatal(task, e)
		}
	}
}

func TestSteamTaskQueuedFlag(t *testing.T) {
	for _, tc := range []struct {
		state  pb.TaskState
		want   string
		queued bool
	}{
		{pb.TaskState_TASK_STATE_QUEUED, "running", true},
		{pb.TaskState_TASK_STATE_RUNNING, "running", false},
		{pb.TaskState_TASK_STATE_SUCCEEDED, "succeeded", false},
		{pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, "unknown", false},
	} {
		c := &agentclient.Client{Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			if req.GetTaskId() != runID {
				t.Fatal("没有查询原任务")
			}
			return &pb.TaskStatus{TaskId: runID, PluginId: Steam, RequestId: instanceID, Action: "deployment.run", State: tc.state}, nil
		}}}
		got, err := local(c).Task(t.Context(), "node", Steam, "deployment.submit", instanceID, runID)
		if err != nil || got.State != tc.want || got.Queued != tc.queued {
			t.Fatalf("任务状态 %v：%+v，%v", tc.state, got, err)
		}
	}
}

func TestSteamOptionalBranchCapabilities(t *testing.T) {
	baseActions := func(withBranchSchema, withBranchQuery bool) []*pb.Action {
		gameProps := `{"action":{"type":"string","enum":["install","update","validate","reinstall"]},"appId":{"type":"string"},"confirmReinstall":{"type":"boolean"}}`
		if withBranchSchema {
			gameProps = `{"action":{"type":"string","enum":["install","update","validate","reinstall"]},"appId":{"type":"string"},"confirmReinstall":{"type":"boolean"},"branch":{"type":"string"}}`
		}
		actions := []*pb.Action{
			{Name: "environment.get"},
			{Name: "environment.probe.submit"},
			{Name: "accounts.list"},
			{Name: "accounts.active.set"},
			{Name: "accounts.delete.submit"},
			{Name: "auth.begin"},
			{Name: "auth.status"},
			{Name: "auth.respond", InputSchema: fields(t, `{"properties":{"value":{"type":"string","writeOnly":true},"challengeId":{"type":"string","format":"uuid"},"taskId":{"type":"string","format":"uuid"},"accountId":{"type":"string","format":"uuid"}}}`)},
			{Name: "deployment.submit", InputSchema: fields(t, `{"properties":{"game":{"type":"object","properties":`+gameProps+`}}}`)},
			{Name: "auth.run", Asynchronous: true},
			{Name: "environment.probe", Asynchronous: true},
			{Name: "accounts.delete", Asynchronous: true},
			{Name: "deployment.run", Asynchronous: true},
		}
		if withBranchQuery {
			actions = append(actions,
				&pb.Action{Name: "branches.submit", Asynchronous: false},
				&pb.Action{Name: "branches.list", Asynchronous: true},
			)
		}
		return actions
	}

	probe := func(actions []*pb.Action) Caps {
		t.Helper()
		c := &agentclient.Client{
			Node: nodeStub{caps: []*pb.Capability{{PluginId: Steam, Actions: actions}}},
			Plugins: inventoryStub{inventory: &pb.PluginInventory{
				NodeTarget: &pb.PluginTarget{Os: "linux", Arch: "x86_64"},
			}},
		}
		got, err := local(c).Capabilities(t.Context(), "node")
		if err != nil {
			t.Fatal(err)
		}
		return got
	}

	// 旧节点不声明分支能力：SteamProblem 必须保持为空，不能阻断旧部署流程。
	legacy := probe(baseActions(false, false))
	if legacy.SteamProblem != "" || legacy.SteamBranch || legacy.SteamBranchesQuery {
		t.Fatalf("旧节点能力探测异常：problem=%q branch=%v query=%v", legacy.SteamProblem, legacy.SteamBranch, legacy.SteamBranchesQuery)
	}

	// 仅支持分支部署、不支持公开分支查询。
	branchOnly := probe(baseActions(true, false))
	if branchOnly.SteamProblem != "" || !branchOnly.SteamBranch || branchOnly.SteamBranchesQuery {
		t.Fatalf("仅分支部署探测异常：problem=%q branch=%v query=%v", branchOnly.SteamProblem, branchOnly.SteamBranch, branchOnly.SteamBranchesQuery)
	}

	// 仅声明 branches.submit 缺少异步 branches.list 时，不应误判为支持查询。
	partialQuery := append(baseActions(true, false), &pb.Action{Name: "branches.submit", Asynchronous: false})
	partial := probe(partialQuery)
	if partial.SteamProblem != "" || !partial.SteamBranch || partial.SteamBranchesQuery {
		t.Fatalf("残缺分支查询动作探测异常：problem=%q branch=%v query=%v", partial.SteamProblem, partial.SteamBranch, partial.SteamBranchesQuery)
	}

	// 完整新节点：两个可选能力位均为 true。
	full := probe(baseActions(true, true))
	if full.SteamProblem != "" || !full.SteamBranch || !full.SteamBranchesQuery {
		t.Fatalf("完整新节点能力探测异常：problem=%q branch=%v query=%v", full.SteamProblem, full.SteamBranch, full.SteamBranchesQuery)
	}
}

func TestSteamCancelTask(t *testing.T) {
	for _, tc := range []struct {
		name      string
		state     pb.TaskState
		wantState string
		cancelled bool
	}{
		{name: "queuedCancelled", state: pb.TaskState_TASK_STATE_CANCELLED, wantState: "failed", cancelled: true},
		{name: "runningCooperative", state: pb.TaskState_TASK_STATE_RUNNING, wantState: "running", cancelled: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &agentclient.Client{Tasks: tasksStub{cancel: func(req *pb.CancelTaskRequest) (*pb.TaskStatus, error) {
				if req.GetTaskId() != runID {
					t.Fatalf("取消了错误任务：%q", req.GetTaskId())
				}
				return &pb.TaskStatus{TaskId: runID, PluginId: Steam, Action: "branches.list", RequestId: instanceID, State: tc.state}, nil
			}}}
			got, err := local(c).CancelTask(t.Context(), "node", Steam, "branches.submit", instanceID, runID)
			if err != nil || got.State != tc.wantState || got.Cancelled != tc.cancelled {
				t.Fatalf("CancelTask 结果异常：%+v err=%v", got, err)
			}
		})
	}

	// 取消回执身份不符必须拒绝，不误判为原任务已取消。
	mismatch := &agentclient.Client{Tasks: tasksStub{cancel: func(*pb.CancelTaskRequest) (*pb.TaskStatus, error) {
		return &pb.TaskStatus{TaskId: runID, PluginId: Steam, Action: "deployment.run", RequestId: instanceID, State: pb.TaskState_TASK_STATE_CANCELLED}, nil
	}}}
	if _, err := local(mismatch).CancelTask(t.Context(), "node", Steam, "branches.list", instanceID, runID); err == nil {
		t.Fatal("取消回执动作不符必须报错")
	}
	if _, err := local(mismatch).CancelTask(t.Context(), "node", Steam, "branches.list", instanceID, "not-a-uuid"); err == nil {
		t.Fatal("非法任务编号必须拒绝")
	}
}
