package instancewire

import (
	"context"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// BLOCKER 4：节点/Agent 明确确认任务不存在（如重启后按键查询 codes.NotFound）时，
// 只有存档协议（file.instanceSave）的 Task 返回确定的终态未知回执；其余插件/动作
// 的 NotFound 保持错误返回（绝不吞掉，operation_scheduler 与 steam_branches 依赖），
// 节点离线等 Unavailable/超时仍按错误返回，未派发的节点访问失败（内部 NotFound）
// 也绝不能当作任务不存在。
func TestTaskNotFoundIsTerminalUnknownAndUnavailableStaysError(t *testing.T) {
	ctx := context.Background()
	newClient := func(get func(*pb.GetTaskRequest) (*pb.TaskStatus, error)) *agentclient.Client {
		return &agentclient.Client{
			Node: nodeStub{},
			Tasks: tasksStub{get: get, cancel: func(*pb.CancelTaskRequest) (*pb.TaskStatus, error) {
				return nil, status.Error(codes.Unimplemented, "unused")
			}},
		}
	}
	// Agent 明确确认按键任务不存在：仅存档协议映射为终态未知、无错误。
	missing := local(newClient(func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
		return nil, status.Error(codes.NotFound, "task not found")
	}))
	res, err := missing.Task(ctx, "n", Files, SaveAction, "req-1", "")
	if err != nil || !res.TerminalUnknown || res.State != "unknown" || res.TaskID != "" {
		t.Fatalf("存档按键 NotFound 必须映射为终态未知回执：%+v %v", res, err)
	}
	res, err = missing.Task(ctx, "n", Files, SaveAction, "req-1", "task-1")
	if err != nil || !res.TerminalUnknown || res.State != "unknown" {
		t.Fatalf("存档按任务编号 NotFound 必须映射为终态未知回执：%+v %v", res, err)
	}
	// 非存档动作（电源、Steam 等）的 NotFound 绝不被吞掉：必须保持非 nil 错误。
	for _, tc := range []struct {
		plugin, action string
	}{
		{Native, "instance.stop"},
		{Docker, "instance.start"},
		{Steam, "branches.list"},
		{Files, boundTask},
	} {
		res, err = missing.Task(ctx, "n", tc.plugin, tc.action, "req-1", "")
		if err == nil || res.TerminalUnknown || status.Code(err) != codes.NotFound {
			t.Fatalf("%s/%s 的按键 NotFound 必须保持错误返回：%+v %v", tc.plugin, tc.action, res, err)
		}
		res, err = missing.Task(ctx, "n", tc.plugin, tc.action, "req-1", "task-1")
		if err == nil || res.TerminalUnknown || status.Code(err) != codes.NotFound {
			t.Fatalf("%s/%s 的按任务编号 NotFound 必须保持错误返回：%+v %v", tc.plugin, tc.action, res, err)
		}
	}
	// 节点离线/网络故障：仍按错误返回，绝不伪装成任务回执。
	offline := local(newClient(func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
		return nil, status.Error(codes.Unavailable, "connection refused")
	}))
	if res, err = offline.Task(ctx, "n", Files, SaveAction, "req-1", ""); err == nil || res.TerminalUnknown {
		t.Fatalf("Unavailable 必须按错误返回：%+v %v", res, err)
	}
	// 未派发（节点访问自身失败，即使内部是 NotFound）：仍按错误返回。
	unreachable := New(func(_ context.Context, _ string, _ func(store.Node, *agentclient.Client) error) error {
		return status.Error(codes.NotFound, "node record gone")
	})
	if res, err = unreachable.Task(ctx, "n", Files, SaveAction, "req-1", ""); err == nil || res.TerminalUnknown {
		t.Fatalf("未派发的节点访问失败不得当作任务不存在：%+v %v", res, err)
	}
}
