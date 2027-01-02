// Package instancewire 将实例相关操作适配到已核对身份的节点连接。
package instancewire

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strings"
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
	Native            = "process.native"
	Docker            = "process.docker"
	Files             = "file.manager"
	NativeResolveSave = "instance.resolveSave"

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
		// 两个消息均来自 Worker 在发出 IPC 请求前的分支；派发后的传输错误另报结果未知。
		if plugin == Native && action == "instance.save" {
			st := status.Convert(err)
			if st.Code() == codes.Unavailable && (st.Message() == "原生 Runner 尚未确认绑定" || strings.HasPrefix(st.Message(), "无法连接原生 Runner：")) && !NotDispatched(err) {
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

// 可能含临时凭据的发行地址仅发给本次实际取得的 TLS 连接。
func (s *Service) PrepareMinecraftMod(ctx context.Context, node, requestID string, input map[string]any, private bool) (map[string]any, error) {
	if !private {
		return s.Call(ctx, node, Minecraft, MinecraftModsPrepare, requestID, input)
	}
	wire := New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		return s.access(ctx, id, func(n store.Node, c *agentclient.Client) error {
			if !strings.HasPrefix(n.Endpoint, "https://") {
				return errors.New("所选文件地址可能含临时凭据，不能发送到明文节点")
			}
			return run(n, c)
		})
	})
	return wire.Call(ctx, node, Minecraft, MinecraftModsPrepare, requestID, input)
}

var ErrTunnelSecretTransport = errors.New("不能通过非回环明文节点连接发送 FRP 令牌，请启用节点 TLS")

func (s *Service) SaveTunnelTarget(ctx context.Context, node, requestID string, input map[string]any) (map[string]any, error) {
	wire := s
	if input["token"] != nil {
		wire = New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
			return s.access(ctx, id, func(n store.Node, c *agentclient.Client) error {
				u, err := url.Parse(n.Endpoint)
				if err != nil {
					return ErrTunnelSecretTransport
				}
				ip, _ := netip.ParseAddr(u.Hostname())
				if u.Scheme != "https" && !ip.IsLoopback() {
					return ErrTunnelSecretTransport
				}
				return run(n, c)
			})
		})
	}
	return wire.Call(ctx, node, "network.tunnel", "tunnel.target.save", requestID, input)
}

func (s *Service) Submit(ctx context.Context, node, plugin, action, requestID string, input map[string]any) (string, error) {
	if plugin == Steam && action == SteamcmdInstallSubmit {
		return s.SubmitSteam(ctx, node, action, requestID, input)
	}
	reply, err := s.invoke(ctx, node, plugin, action, requestID, input)
	if err != nil {
		return "", err
	}
	if task := reply.GetTask(); task != nil {
		if task.GetTaskId() != "" && task.GetPluginId() == plugin && task.GetAction() == taskAction(plugin, action) && task.GetRequestId() == requestID {
			return task.GetTaskId(), nil
		}
	} else if plugin == Minecraft && action == MinecraftBedrockSubmit {
		out := reply.GetOutput().AsMap()
		task, _ := out["task"].(map[string]any)
		id := wireString(task, "taskId")
		if validID(id) && wireString(task, "pluginId") == plugin && wireString(task, "action") == MinecraftBedrockDeploy && wireString(task, "requestId") == requestID {
			return id, nil
		}
	} else if plugin == Files && (action == boundSubmit || action == SaveAction || action == CloneDirectorySubmit || action == CloneExportSubmit || action == CloneImportSubmit || action == "file.storageQuota.scan.submit" || action == "file.syncBoundDirectory.submit") {
		if id := reply.GetOutput().GetFields()["taskId"].GetStringValue(); id != "" {
			return id, nil
		}
	}
	return "", errors.New("Agent 未返回可信任务编号，请按原提交键核查，不要重新提交")
}

const (
	Steam                 = "steam.deployment"
	SteamcmdInstallSubmit = "environment.install.submit"
	steamcmdInstall       = "environment.install"
)

// Steam 的同步提交动作由插件通过 SDK 接入宿主持久任务，回执在 output.task 中。
func (s *Service) SubmitSteam(ctx context.Context, node, action, requestID string, input map[string]any) (string, error) {
	out, err := s.Call(ctx, node, Steam, action, requestID, input)
	if err != nil {
		return "", err
	}
	task, _ := out["task"].(map[string]any)
	id := wireString(task, "taskId")
	if !validID(id) || wireString(task, "pluginId") != Steam || wireString(task, "requestId") != requestID || wireString(task, "action") != taskAction(Steam, action) {
		return "", errors.New("Steam 提交回执身份不符，请按原提交键核查")
	}
	return id, nil
}

func (s *Service) CancelSteamAuth(ctx context.Context, node, taskID, requestID string) error {
	return s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		r, err := c.Tasks.CancelTask(call, &pb.CancelTaskRequest{TaskId: taskID})
		if err != nil {
			return err
		}
		if r.GetTaskId() != taskID || r.GetPluginId() != Steam || r.GetAction() != "auth.run" || r.GetRequestId() != requestID {
			return errors.New("Steam 取消回执身份不符，请查询原操作")
		}
		return nil
	})
}

func (s *Service) CancelTask(ctx context.Context, node, plugin, action, requestID, taskID string) (TaskResult, error) {
	action = taskAction(plugin, action)
	if !validID(taskID) {
		return TaskResult{}, errors.New("取消任务需要有效的原任务编号")
	}
	var task *pb.TaskStatus
	err := s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		var err error
		task, err = c.Tasks.CancelTask(call, &pb.CancelTaskRequest{TaskId: taskID})
		return err
	})
	if err != nil {
		return TaskResult{}, err
	}
	return decodeTaskStatus(task, plugin, action, requestID, taskID)
}

func taskAction(plugin, action string) string {
	if plugin == Minecraft && action == MinecraftBedrockSubmit {
		return MinecraftBedrockDeploy
	}
	if plugin == Files && action == SaveAction {
		return SaveAction + ".task"
	}
	if plugin == Files && action == CloneDirectorySubmit {
		return CloneDirectoryTask
	}
	if plugin == Files && action == CloneExportSubmit {
		return CloneExportTask
	}
	if plugin == Files && action == CloneImportSubmit {
		return CloneImportTask
	}
	if plugin == Files && action == "file.storageQuota.scan.submit" {
		return "file.storageQuota.scan"
	}
	if plugin == Files && action == "file.syncBoundDirectory.submit" {
		return "file.syncBoundDirectory"
	}
	if plugin == Steam {
		switch action {
		case "auth.begin":
			return "auth.run"
		case "accounts.delete.submit":
			return "accounts.delete"
		case "deployment.submit":
			return "deployment.run"
		case "environment.probe.submit":
			return "environment.probe"
		case SteamcmdInstallSubmit:
			return steamcmdInstall
		case "branches.submit":
			return "branches.list"
		}
	}
	if plugin == Files && action == boundSubmit {
		return boundTask
	}
	return action
}

type TaskResult struct {
	Progress        *pb.TaskProgress
	Cancelled       bool
	Queued          bool
	TaskID          string
	State           string
	Result          map[string]any
	Message         string
	TerminalUnknown bool
}

func (s *Service) Task(ctx context.Context, node, plugin, action, requestID, taskID string) (TaskResult, error) {
	// 只有存档协议（file.instanceSave）依赖按键核查私有事务日志，才允许把
	// 明确的 NotFound 归一为终态未知回执；其余插件/动作的 NotFound 保持错误
	// 返回，由 operation_scheduler、steam_branches 等调用方按原编号自行兜底。
	saveTask := plugin == Files && action == SaveAction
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
		// 节点/Agent 明确确认存档任务不存在（重启后任务记录已丢失）时返回确定的
		// 终态未知回执，供存档收尾按原提交键核查恢复；其余插件/动作的 NotFound
		// 绝不被吞掉，节点离线、超时或未派发也仍按错误返回，两者绝不混同。
		if saveTask && !NotDispatched(err) && status.Code(err) == codes.NotFound {
			return TaskResult{State: "unknown", TerminalUnknown: true, Message: "节点确认原任务不存在，请按原提交键重新核查或恢复"}, nil
		}
		return TaskResult{}, err
	}
	return decodeTaskStatus(task, plugin, action, requestID, taskID)
}

func decodeTaskStatus(task *pb.TaskStatus, plugin, action, requestID, taskID string) (TaskResult, error) {
	if task.GetTaskId() == "" || taskID != "" && task.GetTaskId() != taskID ||
		plugin != "" && task.GetPluginId() != plugin || action != "" && task.GetAction() != action || requestID != "" && task.GetRequestId() != requestID {
		return TaskResult{}, errors.New("Agent 任务回执与原任务标识不符，无法确认结果")
	}
	out := TaskResult{TaskID: task.GetTaskId(), State: "unknown", Message: task.GetError()}
	out.Progress = task.GetProgress()
	out.Cancelled = task.GetState() == pb.TaskState_TASK_STATE_CANCELLED
	out.Queued = task.GetState() == pb.TaskState_TASK_STATE_QUEUED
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
