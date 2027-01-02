package assistant

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
)

const PowerTool = "actOnInstancePower"

func PowerToolSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object","required":["pathParams","body"],"additionalProperties":false,"properties":{"pathParams":{"type":"object","required":["id"],"additionalProperties":false,"properties":{"id":{"type":"string","description":"getInstance 核实的面板实例编号"}}},"body":{"type":"object","required":["action"],"additionalProperties":false,"properties":{"action":{"type":"string","enum":["start","stop","restart","forceStop"]}}}}}`)
}

type Binding struct {
	Owner       Owner
	Generation  int64
	Key         string
	RequesterIP string
	Approved    *ToolApproval
}

type ToolApproval struct {
	Name      string
	Arguments json.RawMessage
}

type PowerApproval struct {
	InstanceID string
	NodeID     string
	Version    int64
	Revision   int64
	RunID      string
	Action     string
}

type PanelResult struct {
	HTTPStatus int             `json:"httpStatus"`
	Body       json.RawMessage `json:"body,omitempty"`
	Text       string          `json:"text,omitempty"`
	Truncated  bool            `json:"truncated,omitempty"`
}

type PanelMCP func(context.Context, Binding, string, json.RawMessage, *PowerApproval) PanelResult

type powerInput struct {
	PathParams struct {
		ID string `json:"id"`
	} `json:"pathParams"`
	Body struct {
		Action string `json:"action"`
	} `json:"body"`
}

func ParsePower(raw json.RawMessage) (id, action string, ok bool) {
	var input powerInput
	if !decodeArgs(raw, &input) || !validPanelID(input.PathParams.ID) {
		return "", "", false
	}
	switch input.Body.Action {
	case "start", "stop", "restart", "forceStop":
		return input.PathParams.ID, input.Body.Action, true
	}
	return "", "", false
}

func validPanelID(id string) bool {
	return id != "" && len(id) <= 128 && !strings.ContainsAny(id, "/\\.{}% \t\n\r?#")
}

func decodeArgs(raw json.RawMessage, value any) bool {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || len(raw) > 16<<10 || raw[0] != '{' || !json.Valid(raw) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	dec.UseNumber()
	return dec.Decode(value) == nil
}

type instanceSummary struct {
	ID               string                   `json:"id"`
	NodeID           string                   `json:"nodeId"`
	NodeName         string                   `json:"nodeName"`
	Name             string                   `json:"name"`
	Status           string                   `json:"status"`
	State            string                   `json:"state"`
	Mode             string                   `json:"mode,omitempty"`
	RunID            string                   `json:"runId,omitempty"`
	RunMode          string                   `json:"runMode,omitempty"`
	Version          int64                    `json:"version"`
	GracefulStop     bool                     `json:"gracefulStop"`
	ForceStop        bool                     `json:"forceStop"`
	Terminal         bool                     `json:"terminal"`
	GamePresetID     string                   `json:"gamePresetId,omitempty"`
	MinecraftCore    string                   `json:"minecraftCore,omitempty"`
	SteamAppID       string                   `json:"steamAppId,omitempty"`
	OperationID      string                   `json:"operationId,omitempty"`
	OperationStatus  string                   `json:"operationStatus,omitempty"`
	Storage          *instanceStorageSummary  `json:"storage,omitempty"`
	InstanceTemplate *instanceTemplateSummary `json:"instanceTemplate,omitempty"`
}

type instanceTemplateSummary struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Version int64  `json:"version"`
}

type instanceStorageSummary struct {
	QuotaMB         *int64 `json:"quotaMb"`
	UsedBytes       string `json:"usedBytes,omitempty"`
	ScanStatus      string `json:"scanStatus"`
	SampledAt       string `json:"sampledAt,omitempty"`
	Locked          bool   `json:"locked"`
	Reason          string `json:"reason,omitempty"`
	StopStatus      string `json:"stopStatus,omitempty"`
	StopOperationID string `json:"stopOperationId,omitempty"`
	CanSetQuota     bool   `json:"canSetQuota"`
	SyncStatus      string `json:"syncStatus"`
}

func (v *instanceSummary) clean(redact func(string) string) {
	v.ID, v.NodeID = redact(v.ID), redact(v.NodeID)
	v.RunID, v.Status, v.State = redact(v.RunID), redact(v.Status), redact(v.State)
	v.Mode, v.RunMode = redact(v.Mode), redact(v.RunMode)
	v.GamePresetID, v.MinecraftCore, v.SteamAppID = redact(v.GamePresetID), redact(v.MinecraftCore), redact(v.SteamAppID)
	v.OperationID, v.OperationStatus = redact(v.OperationID), redact(v.OperationStatus)
	v.Name, v.NodeName = panelLabel(redact(v.Name)), panelLabel(redact(v.NodeName))
	if tpl := v.InstanceTemplate; tpl != nil {
		tpl.ID, tpl.Name = redact(tpl.ID), panelLabel(redact(tpl.Name))
	}
	if st := v.Storage; st != nil {
		st.UsedBytes, st.SampledAt, st.ScanStatus = redact(st.UsedBytes), redact(st.SampledAt), redact(st.ScanStatus)
		st.Reason, st.StopStatus, st.StopOperationID = redact(st.Reason), redact(st.StopStatus), redact(st.StopOperationID)
		st.SyncStatus = redact(st.SyncStatus)
	}
}

func panelLabel(s string) string {
	return boundedText(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, s), 160)
}

func (s *Service) preparePower(ctx context.Context, binding Binding, c *conversation, call ToolCall, redact func(string) string) (*pendingInteraction, string, []PanelLink) {
	id, action, ok := ParsePower(call.Arguments)
	if !ok {
		return nil, toolError("请按契约提供实例和电源动作"), nil
	}
	if c.decisions[decisionKey(call)] {
		return nil, toolError("此请求已经处理过，不能自动再次申请同一动作，请核对原回执"), nil
	}
	v, ok := s.instanceTarget(ctx, binding, id)
	if !ok {
		return nil, toolError("无法核实该实例和节点，未申请确认；请核对编号、节点状态和当前账号的实例权限"), nil
	}
	if v.Status != "normal" || (action == "start" && v.State != "stopped" && v.State != "exited") ||
		((action == "stop" || action == "restart") && (v.State != "running" || v.RunID == "")) ||
		(action == "forceStop" && (v.State != "stopping" || v.RunID == "" || !v.ForceStop)) {
		return nil, toolError("实例当前状态不适用该电源动作，未申请确认；请先核对实例状态"), nil
	}
	if (action == "start" || action == "restart") && v.Storage != nil && v.Storage.Locked {
		return nil, toolError("实例有磁盘配额限制，未申请开启或重启；请先核对用量与锁定原因"), nil
	}
	operation, consequence := "开服", "将在该节点启动已配置的实例，并占用端口、内存等资源。"
	if action == "stop" {
		operation, consequence = "停服", "将停止当前运行代次，已连接的玩家会断开。没有有效正常停机方式时，可能丢失未保存的进度。"
	} else if action == "restart" {
		operation, consequence = "重启", "将停止当前运行代次并在其退出后重新启动，已连接的玩家会断开。"
	} else if action == "forceStop" {
		operation, consequence = "立即终止", "将立即终止正在等待正常停止的原运行代次，玩家会断开，未保存进度可能丢失。"
	}
	power := &PowerApproval{InstanceID: v.ID, NodeID: v.NodeID, Version: v.Version, Revision: v.Revision, RunID: v.RunID, Action: action}
	v.clean(redact)
	target := fmt.Sprintf("%s（实例 %s），节点 %s（%s）", v.Name, v.ID, v.NodeName, v.NodeID)
	return &pendingInteraction{interaction: Interaction{ID: uuid.NewString(), Kind: "risk", Prompt: "请核对目标和影响后再决定是否执行。",
		Target: target, Operation: operation, Consequence: consequence}, power: power, targetID: v.ID,
		approval: &ToolApproval{Name: call.Name, Arguments: call.Arguments}, expiresAt: time.Now().Add(approvalTTL)}, "", singleLink(v.instanceSummary, redact)
}

type targetInstance struct {
	instanceSummary
	Revision int64  `json:"revision"`
	WorkDir  string `json:"workDir"`
}

func (s *Service) instanceTarget(ctx context.Context, binding Binding, id string) (targetInstance, bool) {
	var v targetInstance
	if !validPanelID(id) {
		return v, false
	}
	out := s.mcp(ctx, binding, "getInstance", json.RawMessage(toolOutput(map[string]any{"pathParams": map[string]string{"id": id}})), nil)
	ok := !out.Truncated && out.HTTPStatus == http.StatusOK && json.Unmarshal(out.Body, &v) == nil && v.ID == id && v.NodeID != ""
	return v, ok
}

type PanelLink struct {
	Kind       string `json:"kind"`
	InstanceID string `json:"instanceId"`
	Label      string `json:"label"`
	NodeName   string `json:"nodeName,omitempty"`
}

func singleLink(v instanceSummary, redact func(string) string) []PanelLink {
	if !validPanelID(v.ID) || redact(v.ID) != v.ID || v.NodeID == "" {
		return nil
	}
	v.clean(redact)
	label := v.Name
	if label == "" {
		label = v.ID
	}
	return []PanelLink{{Kind: "instance", InstanceID: v.ID, Label: label, NodeName: v.NodeName}}
}

func instanceLinks(name string, out PanelResult, redact func(string) string) []PanelLink {
	if out.Truncated || out.HTTPStatus != http.StatusOK {
		return nil
	}
	switch name {
	case "getInstance", "setInstanceStorageQuota":
		var v instanceSummary
		if json.Unmarshal(out.Body, &v) == nil {
			return singleLink(v, redact)
		}
	case "listInstances":
		var list struct{ Instances []instanceSummary }
		if json.Unmarshal(out.Body, &list) == nil {
			var links []PanelLink
			for _, v := range list.Instances {
				links = append(links, singleLink(v, redact)...)
			}
			return links
		}
	}
	return nil
}

type operationReceipt struct {
	ID         string `json:"id"`
	InstanceID string `json:"instanceId"`
	Action     string `json:"action"`
	Status     string `json:"status"`
}

// 只投影助手所需状态，不向模型发送配置、环境变量、路径、节点下层回执或控制台输出。
func modelPanelResult(name string, out PanelResult, redact func(string) string) (string, operationReceipt) {
	var empty operationReceipt
	if out.Truncated || out.HTTPStatus < 200 || out.HTTPStatus >= 300 {
		return toolOutput(map[string]any{"httpStatus": out.HTTPStatus, "error": "未取得所请求的正常回执，请核对参数、权限或实例状态；写操作不要自动重发"}), empty
	}
	var body any
	var receipt operationReceipt
	switch name {
	case "listInstances":
		var list struct {
			Instances  []instanceSummary `json:"instances"`
			Page       int               `json:"page"`
			Total      int               `json:"total"`
			TotalPages int               `json:"totalPages"`
		}
		if json.Unmarshal(out.Body, &list) == nil {
			for i := range list.Instances {
				list.Instances[i].clean(redact)
			}
			body = list
		}
	case "getInstance", "setInstanceStorageQuota":
		var v instanceSummary
		if json.Unmarshal(out.Body, &v) == nil && v.ID != "" {
			v.clean(redact)
			body = v
		}
	case PowerTool:
		if json.Unmarshal(out.Body, &receipt) == nil && validPanelID(receipt.ID) {
			switch receipt.Action {
			case "start", "stop", "restart", "forceStop":
			default:
				return toolError("回执不是单实例电源动作"), empty
			}
			receipt.ID, receipt.InstanceID, receipt.Action, receipt.Status = redact(receipt.ID), redact(receipt.InstanceID), redact(receipt.Action), redact(receipt.Status)
			body = receipt
		} else {
			receipt = empty
		}
	}
	if body == nil {
		return toolError("面板回执结构未能核实，不代表已执行完成或可安全重试"), empty
	}
	return toolOutput(map[string]any{"httpStatus": out.HTTPStatus, "body": body}), receipt
}
