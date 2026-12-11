// Package instancewire 将实例相关操作适配到已核对身份的节点连接。
package instancewire

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

const (
	Native = "process.native"
	Docker = "process.docker"
	Files  = "file.manager"

	boundSubmit = "file.removeBoundDirectory.submit"
	boundTask   = "file.removeBoundDirectory"
	rpcTimeout  = 6 * time.Second
)

type Access = func(context.Context, string, func(store.Node, *agentclient.Client) error) error

type Service struct{ access Access }

func New(access Access) *Service { return &Service{access: access} }

type undispatched struct{ error }

func (e undispatched) Unwrap() error { return e.error }

func (e undispatched) GRPCStatus() *status.Status {
	s, ok := status.FromError(e.error)
	if !ok {
		return nil
	}
	return s
}

// NotDispatched 只在有证据表明调用未派发时返回 true。
func NotDispatched(err error) bool {
	var absent undispatched
	if errors.As(err, &absent) {
		return true
	}
	s := status.Convert(err)
	return s != nil && (s.Code() == codes.Unavailable && s.Message() == "plugin is not ready; call not dispatched" ||
		s.Code() == codes.ResourceExhausted && s.Message() == "worker call budget exhausted; call not dispatched")
}

// DefiniteRejection 不把断连、超时或格式有误的回执当成确定拒绝。
func DefiniteRejection(err error) bool {
	if NotDispatched(err) {
		return true
	}
	switch status.Code(err) {
	case codes.InvalidArgument, codes.NotFound, codes.AlreadyExists, codes.PermissionDenied, codes.Unauthenticated, codes.FailedPrecondition, codes.Unimplemented:
		return true
	default:
		return false
	}
}

func (s *Service) onNode(ctx context.Context, node string, run func(store.Node, *agentclient.Client) error) error {
	var verified store.Node
	var client *agentclient.Client
	err := s.access(ctx, node, func(n store.Node, c *agentclient.Client) error {
		verified, client = n, c
		return nil
	})
	if err != nil {
		return undispatched{err}
	}
	if client == nil {
		return undispatched{errors.New("未取得已核实的节点连接")}
	}
	// 节点移除和维护会关闭此连接；单个实例的 RPC 不占其他实例的节点锁。
	return run(verified, client)
}

func invoke(ctx context.Context, c *agentclient.Client, req *pb.InvokeRequest) (*pb.InvokeReply, error) {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, undispatched{err}
	}
	reply, err := c.Invoke.Invoke(ctx, req)
	if err != nil {
		return nil, err
	}
	if reply == nil || reply.GetRequestId() != req.GetRequestId() || reply.GetOutput() == nil {
		return nil, errors.New("Agent 动作回执不完整或请求编号不符，无法确认结果")
	}
	return reply, nil
}

func request(plugin, action, requestID string, input map[string]any) (*pb.InvokeRequest, error) {
	if plugin == "" || action == "" || requestID == "" {
		return nil, undispatched{errors.New("缺少 Agent 插件、动作或请求编号，未派发")}
	}
	fields, err := jsonObject(input)
	if err != nil {
		return nil, undispatched{fmt.Errorf("无法编码 Agent 动作参数，未派发：%w", err)}
	}
	if plugin == Docker && action == "instance.save" {
		// TCP 是新旧提供方的默认值；省略显式默认值，兼容旧 schema。
		config, _ := fields["config"].(map[string]any)
		ports, _ := config["ports"].([]any)
		for _, port := range ports {
			p, _ := port.(map[string]any)
			if p["protocol"] == "tcp" {
				delete(p, "protocol")
			}
		}
	}
	data, err := structpb.NewStruct(fields)
	if err != nil {
		return nil, undispatched{fmt.Errorf("无法编码 Agent 动作参数，未派发：%w", err)}
	}
	return &pb.InvokeRequest{PluginId: plugin, Action: action, RequestId: requestID, Input: data}, nil
}

func (s *Service) invoke(ctx context.Context, node, plugin, action, requestID string, input map[string]any) (*pb.InvokeReply, error) {
	req, err := request(plugin, action, requestID, input)
	if err != nil {
		return nil, err
	}
	var reply *pb.InvokeReply
	err = s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		var err error
		reply, err = invoke(ctx, c, req)
		return err
	})
	return reply, err
}

func (s *Service) Call(ctx context.Context, node, plugin, action, requestID string, input map[string]any) (map[string]any, error) {
	reply, err := s.invoke(ctx, node, plugin, action, requestID, input)
	if err != nil {
		// 原生 Worker 在进入同步保存前检查绑定；Agent 原样转发此状态和消息。
		if plugin == Native && action == "instance.save" {
			st := status.Convert(err)
			if st.Code() == codes.Unavailable && st.Message() == "原生 Runner 尚未确认绑定" && !NotDispatched(err) {
				err = undispatched{err}
			}
		}
		return nil, err
	}
	if reply.GetTask() != nil {
		return nil, errors.New("Agent 将预期的同步动作受理为任务，请按原请求编号核查")
	}
	return reply.GetOutput().AsMap(), nil
}

func (s *Service) Submit(ctx context.Context, node, plugin, action, requestID string, input map[string]any) (string, error) {
	reply, err := s.invoke(ctx, node, plugin, action, requestID, input)
	if err != nil {
		return "", err
	}
	if task := reply.GetTask(); task != nil {
		if task.GetTaskId() != "" && task.GetPluginId() == plugin && task.GetAction() == taskAction(plugin, action) && task.GetRequestId() == requestID {
			return task.GetTaskId(), nil
		}
	} else if plugin == Files && action == boundSubmit {
		if id := reply.GetOutput().GetFields()["taskId"].GetStringValue(); id != "" {
			return id, nil
		}
	}
	return "", errors.New("Agent 未返回可信任务编号，请按原提交键核查，不要重新提交")
}

func taskAction(plugin, action string) string {
	if plugin == Files && action == boundSubmit {
		return boundTask
	}
	return action
}

type TaskResult struct {
	TaskID          string
	State           string
	Result          map[string]any
	Message         string
	TerminalUnknown bool
}

func (s *Service) Task(ctx context.Context, node, plugin, action, requestID, taskID string) (TaskResult, error) {
	action = taskAction(plugin, action)
	req := &pb.GetTaskRequest{}
	if taskID == "" {
		if plugin == "" || action == "" || requestID == "" {
			return TaskResult{}, errors.New("查询任务需要原任务编号或完整提交键")
		}
		req.Lookup = &pb.GetTaskRequest_SubmissionKey{SubmissionKey: &pb.TaskSubmissionKey{PluginId: plugin, Action: action, RequestId: requestID}}
	} else {
		req.Lookup = &pb.GetTaskRequest_TaskId{TaskId: taskID}
	}
	var task *pb.TaskStatus
	err := s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		var err error
		task, err = c.Tasks.GetTask(ctx, req)
		return err
	})
	if err != nil {
		return TaskResult{}, err
	}
	if task.GetTaskId() == "" || taskID != "" && task.GetTaskId() != taskID ||
		plugin != "" && task.GetPluginId() != plugin || action != "" && task.GetAction() != action || requestID != "" && task.GetRequestId() != requestID {
		return TaskResult{}, errors.New("Agent 任务回执与原任务标识不符，无法确认结果")
	}
	out := TaskResult{TaskID: task.GetTaskId(), State: "unknown", Message: task.GetError()}
	if task.GetOutput() != nil {
		out.Result = task.GetOutput().AsMap()
	}
	switch task.GetState() {
	case pb.TaskState_TASK_STATE_QUEUED, pb.TaskState_TASK_STATE_RUNNING:
		out.State = "running"
	case pb.TaskState_TASK_STATE_SUCCEEDED:
		out.State = "succeeded"
	case pb.TaskState_TASK_STATE_FAILED, pb.TaskState_TASK_STATE_CANCELLED:
		out.State = "failed"
	case pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN:
		out.TerminalUnknown = true
	}
	if out.State == "unknown" && out.Message == "" {
		out.Message = "Agent 尚无确定任务结果，请核查原任务"
	}
	return out, nil
}

func newRequestID() string { return uuid.NewString() }
