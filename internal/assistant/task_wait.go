package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

type TaskWait struct {
	Title       string `json:"title"`
	RequestID   string `json:"requestId"`
	Phase       string `json:"phase"`
	Progress    string `json:"progress,omitempty"`
	PollAfterMS int64  `json:"pollAfterMs"`
}

type taskAwait struct {
	view                  TaskWait
	read, node, instance  string
	template              string
	action                string
	args                  json.RawMessage
	activity              ToolActivity
	resultIndex, failures int
	next                  time.Time
}

type taskReceipt struct {
	ID, OperationID, NodeID, InstanceID, TemplateID, Destination, Action, Status, Phase, Message string
	Bytes, TotalBytes                                                                            string
	Progress                                                                                     *struct{ Phase, Bytes, TotalBytes string }
	TemplatePreview                                                                              *struct{ Confirmation string }
}

func (r taskReceipt) stage() string {
	if r.Status != "" {
		return r.Status
	}
	return r.Phase
}

func taskInProgress(stage string) bool {
	switch stage {
	case "pending", "queued", "running", "savingInstance":
		return true
	}
	return false
}

func (w *taskAwait) matches(r taskReceipt) bool {
	id := r.OperationID
	if id == "" {
		id = r.ID
	}
	return id == w.view.RequestID && (w.node == "" || w.node == r.NodeID) &&
		(w.instance == "" || w.instance == r.InstanceID) && (w.template == "" || w.template == r.TemplateID) && (w.action == "" || w.action == r.Action)
}

func (w *taskAwait) update(r taskReceipt, redact func(string) string) {
	w.view.Phase, w.view.Progress = r.stage(), ""
	bytes, total := r.Bytes, r.TotalBytes
	if r.Progress != nil {
		bytes, total = r.Progress.Bytes, r.Progress.TotalBytes
		switch r.Progress.Phase {
		case "checking":
			w.view.Progress = "正在检查"
		case "resolving":
			w.view.Progress = "正在解析"
		case "downloading":
			w.view.Progress = "正在下载"
		case "verifying":
			w.view.Progress = "正在校验"
		case "installing":
			w.view.Progress = "正在安装"
		}
	}
	if w.view.Progress == "" {
		w.view.Progress = panelLabel(redact(r.Message))
	}
	if count, err := strconv.ParseUint(bytes, 10, 64); err == nil {
		progress := fmt.Sprintf("%d 字节", count)
		if size, err := strconv.ParseUint(total, 10, 64); err == nil && size >= count && size != 0 {
			progress = fmt.Sprintf("%d / %d 字节", count, size)
		}
		if w.view.Progress != "" {
			w.view.Progress += " · "
		}
		w.view.Progress += progress
	}
	w.next = time.Now().Add(retryDelay)
}

func (w *taskAwait) show(reply *TurnReply) {
	v := w.view
	v.PollAfterMS = max(1, (time.Until(w.next) + time.Millisecond - 1).Milliseconds())
	reply.TaskWait, reply.Continue = &v, true
}

// 只绑定现有带原号查证契约的异步写入，查询参数取自已批准请求及本次面板回执，不取模型或浏览器的跟踪指令。
func (s *Service) awaitAcceptedTask(p *pendingInteraction, args json.RawMessage, out PanelResult, redact func(string) string) *taskAwait {
	var r taskReceipt
	if out.HTTPStatus != http.StatusAccepted || out.Truncated || json.Unmarshal(out.Body, &r) != nil || !taskInProgress(r.stage()) {
		return nil
	}
	in, _ := parsePanelArguments(args)
	requestID, _ := in.Body["requestId"].(string)
	node, _ := in.Body["nodeId"].(string)
	w := &taskAwait{view: TaskWait{Title: s.toolTitle(p.calls[0].Name), RequestID: requestID}}
	path := map[string]string{}
	switch p.calls[0].Name {
	case "deployMinecraftGame", "deployMinecraftBedrockServer", "deploySteamGame", "probeSteamDeployment", "maintainSteamGame":
		w.read = "getSteamDeploymentOperation"
		if p.calls[0].Name == "deployMinecraftGame" || p.calls[0].Name == "deployMinecraftBedrockServer" {
			w.read = "getMinecraftOperation"
		}
		if p.calls[0].Name == "maintainSteamGame" {
			w.instance = p.targetID
			node = r.NodeID
		}
		if !validPanelID(node) || redact(node) != node {
			return nil
		}
		w.node = node
		path["operationId"] = requestID
	case "installNodeJava", "uninstallNodeJava", "installNodeSteamcmd", "installNodeDockerImage", "removeNodeDockerImage":
		w.read, w.node = "getNodeEnvironmentOperation", in.PathParams["nodeId"]
		if !validPanelID(w.node) || redact(w.node) != w.node {
			return nil
		}
		path["nodeId"], path["operationId"] = w.node, requestID
	case "submitInstanceFileOperation", "saveInstanceGameConfig":
		w.read = "getInstanceFileOperation"
		path["id"], path["op"] = p.targetID, requestID
	case "submitInstanceTemplateFileOperation":
		w.read = "getInstanceTemplateFileOperation"
		node, template := in.PathParams["nodeId"], in.PathParams["templateId"]
		if !validPanelID(node) || !validPanelID(template) || redact(node) != node || redact(template) != template {
			return nil
		}
		path["nodeId"], path["templateId"], path["op"] = node, template, requestID
	case "createEmptyInstanceTemplate", "createInstanceFromTemplate", "cloneInstanceToTemplate", "deleteInstanceTemplate", "maintainInstanceTemplate":
		// 模板业务统一按原 requestId 查 getInstanceOperation；模板结果可能没有 instanceId，不据此过滤。
		w.read = "getInstanceOperation"
		path["op"] = w.view.RequestID
	case "previewInstanceTemplateMaintenance":
		w.read, w.instance, w.action = "getInstanceOperation", p.targetID, "previewInstanceTemplateMaintenance"
		path["op"] = w.view.RequestID
	case "updateInstanceTemplateSteam":
		w.read, w.action = "getInstanceOperation", "updateInstanceTemplateSteam"
		w.template = in.PathParams["templateId"]
		if !validPanelID(w.template) || redact(w.template) != w.template {
			return nil
		}
		path["op"] = w.view.RequestID
	case "installMinecraftMod", "cancelMinecraftMaintenanceOperation":
		w.read, w.instance = "getMinecraftMaintenanceOperation", p.targetID
		if p.calls[0].Name == "cancelMinecraftMaintenanceOperation" {
			w.view.RequestID = in.PathParams["operationId"]
		}
		path["id"], path["operationId"] = w.instance, w.view.RequestID
	case PowerTool:
		if p.power == nil {
			return nil
		}
		w.read, w.instance, w.action = "getInstanceOperation", p.power.InstanceID, p.power.Action
		w.view.RequestID = r.ID
		path["op"] = w.view.RequestID
	case "createInstance", "editInstance", "deleteInstance":
		w.read, w.action = "getInstanceOperation", map[string]string{
			"createInstance": "create", "editInstance": "edit", "deleteInstance": "delete",
		}[p.calls[0].Name]
		// 除创建外，实例保存及删除的编号由面板生成。
		if p.calls[0].Name != "createInstance" {
			w.view.RequestID, w.instance = r.ID, p.targetID
		}
		path["op"] = w.view.RequestID
	default:
		return nil
	}
	tool := s.catalog[w.read]
	if tool.Method != http.MethodGet || tool.Approval || tool.BrowserOnly || !validPanelID(w.view.RequestID) ||
		redact(w.view.RequestID) != w.view.RequestID || !w.matches(r) {
		return nil
	}
	for _, value := range path {
		if !validPanelID(value) || redact(value) != value {
			return nil
		}
	}
	w.args = json.RawMessage(toolOutput(map[string]any{"pathParams": path}))
	w.update(r, redact)
	return w
}

func (s *Service) pollTask(ctx context.Context, binding Binding, c *conversation, reply *TurnReply, redact func(string) string) {
	w := c.task
	if time.Now().Before(w.next) {
		w.show(reply)
		return
	}
	queryCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	out := s.mcp(queryCtx, binding, w.read, w.args, nil)
	cancel()
	if ctx.Err() != nil {
		// 本次查询中断不推进会话，也不取消原任务；若发新消息，可放弃后续跟踪。
		w.show(reply)
		return
	}
	var r taskReceipt
	verified := out.HTTPStatus == http.StatusOK && !out.Truncated && json.Unmarshal(out.Body, &r) == nil && w.matches(r)
	if verified && taskInProgress(r.stage()) {
		w.failures = 0
		w.update(r, redact)
		w.show(reply)
		return
	}
	if !verified {
		switch out.HTTPStatus {
		case 0, 408, 429, 500, 502, 503, 504:
			w.failures++
			if w.failures < 3 {
				w.view.Progress = "暂未取得原回执，稍后重新核对"
				w.next = time.Now().Add(retryDelay)
				w.show(reply)
				return
			}
		}
	}
	var result string
	w.activity.Status = "error"
	if verified {
		result = c.resultForCall(ToolCall{Name: w.read, Arguments: w.args}, out, redact)
		expected := "succeeded"
		switch w.read {
		case "getInstanceOperation", "getInstanceFileOperation", "getInstanceTemplateFileOperation":
			expected = "completed"
		case "getMinecraftMaintenanceOperation":
			expected = "installed"
		}
		switch r.stage() {
		case expected:
			// 部署回执按目的地分别核对：模板部署只有 templateId，不要求 instanceId，也不建立实例入口。
			targetUnverified := false
			if w.read == "getMinecraftOperation" || w.read == "getSteamDeploymentOperation" && w.activity.Name == "deploySteamGame" {
				if r.Destination == "template" || r.TemplateID != "" {
					if r.Destination != "template" || r.InstanceID != "" || !validPanelID(r.TemplateID) {
						targetUnverified = true
						result = toolError("原回执没有可信的模板编号，不能确认模板部署已完成；请到任务中心核对，不要重发")
						reply.Notice = "原回执未能核实已登记实例模板，请按原编号核对。"
					}
				} else if !validPanelID(r.InstanceID) {
					targetUnverified = true
					result = toolError("原回执没有可信的实例编号，不能确认部署已完成；请到任务中心核对，不要重发")
					reply.Notice = "原回执未能核实已登记实例，请按原编号核对。"
				}
			} else if w.activity.Name == "createInstanceFromTemplate" && !validPanelID(r.InstanceID) {
				targetUnverified = true
				result = toolError("原回执没有可信的实例编号，不能确认从模板创建实例已完成；请到任务中心核对，不要重发")
				reply.Notice = "原回执未能核实新实例，请按原编号核对。"
			} else if w.activity.Name == "previewInstanceTemplateMaintenance" && (r.TemplatePreview == nil || r.TemplatePreview.Confirmation == "") {
				targetUnverified = true
				result = toolError("原回执没有可用的更新影响预览，请核对原编号；未执行更新")
			}
			if !targetUnverified {
				w.activity.Status = toolStatus(result)
				switch w.activity.Name {
				case "probeSteamDeployment", "installNodeSteamcmd", "installNodeDockerImage", "removeNodeDockerImage":
					clear(c.steamCatalogChecks)
				}
			}
		case "failed", "cancelled", "notPublished":
			reply.Notice = "原任务已结束但未完成，请查看原回执。"
		default:
			reply.Notice = "原任务需要进一步核对或人工处理，已停止自动等待；请勿重复提交。"
		}
		if w.activity.Status == "success" && validPanelID(r.InstanceID) && w.activity.Name != "previewInstanceTemplateMaintenance" {
			linkCtx, linkCancel := context.WithTimeout(ctx, 8*time.Second)
			if target, ok := s.instanceTarget(linkCtx, binding, r.InstanceID); ok && (w.node == "" || target.NodeID == w.node) {
				reply.Links = singleLink(target.instanceSummary, redact)
			}
			linkCancel()
		}
	} else {
		result = toolOutput(map[string]any{"httpStatus": out.HTTPStatus, "error": "未取得匹配的原任务回执；实际结果未知，请到任务中心按原号核对，不要重发"})
		reply.Notice = "自动等待未能核实原任务状态。请到任务中心按原编号核对，不要重复提交。"
	}
	if ctx.Err() != nil {
		w.activity.Status = "waiting"
		reply.HistoryEntry = HistoryEntry{}
		w.show(reply)
		return
	}
	if reply.Notice != "" {
		reply.Notice += " 原编号：" + w.view.RequestID + "。"
	}
	// 回执作为原工具结果的一部分返回模型，保持 OpenAI／Anthropic 一次调用对应一条工具回复。
	original := &c.history[w.resultIndex]
	original.Text = toolOutput(map[string]any{"submission": json.RawMessage(original.Text), "taskResult": json.RawMessage(result)})
	reply.Tools, reply.Continue = []ToolActivity{w.activity}, true
	c.task = nil
}
