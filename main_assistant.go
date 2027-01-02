package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/getkin/kin-openapi/openapi3"
)

//go:embed skills/gsm-manager-mcp/SKILL.md
var assistantMCPSkill string

type assistantMCPContextKey struct{}

type assistantMCPContext struct {
	binding assistant.Binding
	power   *assistant.PowerApproval
}

// 以下读取会把文件/配置/日志原文或审计导出交给外部模型，需人工确认后才读取。
var assistantApprovalReadTools = map[string]bool{
	"downloadPanelLog":             true,
	"exportAudit":                  true,
	"getInstanceGameConfigs":       true,
	"getInstanceLogs":              true,
	"getInstanceTerminalOutput":    true,
	"getNodePluginConfig":          true,
	"readInstanceFileText":         true,
	"readInstanceTemplateFileText": true,
}

// 这些操作必须直接提交密码、验证码、预览确认值或领取原始传输票据 URL；助手只列名并引导到网页。
var assistantBrowserOnlyTools = map[string]bool{
	"addNode":                           true,
	"createUser":                        true,
	"issueInstanceFileTransfer":         true,
	"issueInstanceTemplateFileTransfer": true,
	"issueMinecraftSaveTransfer":        true,
	"resetUserPassword":                 true,
	"respondSteamAuth":                  true,
}

// 目录与分发共用同一分类：非 GET 一律审批，敏感 GET 单独要求审批，凭据类操作仅网页可用。
func assistantToolPolicyFor(id, method string) (approval, browserOnly bool) {
	browserOnly = assistantBrowserOnlyTools[id]
	return browserOnly || method != http.MethodGet || assistantApprovalReadTools[id], browserOnly
}

func assistantVersionAlias(spec *openapi3.T) (string, error) {
	versionOperation := spec.Paths.Find("/api/v1/version")
	if versionOperation == nil || versionOperation.Get == nil {
		return "", fmt.Errorf("OpenAPI 契约缺少 MCP 版本查询操作")
	}
	alias, ok := versionOperation.Get.Extensions["x-mcp-tool"].(string)
	if !ok || alias == "" {
		return "", fmt.Errorf("OpenAPI 版本查询操作缺少有效的 x-mcp-tool")
	}
	return alias, nil
}

func assistantPanelToolPolicy(operations map[string]mcpAPIOperation, versionAlias, name string) (approval, browserOnly, known bool) {
	if name == mcpGuideTool || name == versionAlias {
		return false, false, true
	}
	operation, ok := operations[name]
	if !ok {
		return false, false, false
	}
	approval, browserOnly = assistantToolPolicyFor(name, operation.method)
	return approval, browserOnly, true
}

func assistantToolDefinitions() ([]assistant.Tool, error) {
	spec, err := api.GetSpec()
	if err != nil {
		return nil, err
	}
	versionAlias, err := assistantVersionAlias(spec)
	if err != nil {
		return nil, err
	}
	operations := mcpOperations(spec)
	if len(operations) == 0 {
		return nil, fmt.Errorf("OpenAPI 契约没有可供内置助手使用的面板 MCP 工具")
	}
	tools := make([]assistant.Tool, 0, len(operations)+2)
	tools = append(tools, assistant.Tool{
		Name:        mcpGuideTool,
		Title:       "MCP 使用必读",
		Description: "返回当前 GSManager 面板完整 MCP 使用指南，覆盖所有工具、权限、回执与游戏部署。每个新会话或切换面板后，调用任何业务工具前必须先调用并阅读。",
		Schema:      json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Method:      http.MethodGet,
		Path:        "/mcp",
	})
	for id, op := range operations {
		schema, err := mcpToolSchema(spec, op)
		if err != nil {
			return nil, fmt.Errorf("生成工具 %s 的入参结构失败：%w", id, err)
		}
		description := op.title + "。" + op.description
		if id == "getSteamDeploymentCatalog" {
			description += " 内置助手必须传 query.search，优先使用用户说的游戏名或 AppID，不读取整份清单。"
		}
		if id == assistant.PowerTool {
			schema = assistant.PowerToolSchema()
			description = "对已核实实例提出 start、stop、restart 或 forceStop 的人工确认，只有用户批准后才提交电源操作。"
		}
		approval, browserOnly := assistantToolPolicyFor(id, op.method)
		if op.title == "" || op.method == "" || op.path == "" {
			return nil, fmt.Errorf("工具 %s 缺少标题、方法或路由元数据", id)
		}
		tools = append(tools, assistant.Tool{
			Name: id, Title: op.title, Description: description, Schema: schema,
			Method: op.method, Path: op.path, Approval: approval, BrowserOnly: browserOnly,
		})
	}
	versionOperation := spec.Paths.Find("/api/v1/version")
	source, ok := operations[versionOperation.Get.OperationID]
	if !ok {
		return nil, fmt.Errorf("OpenAPI 契约缺少 MCP 版本查询操作")
	}
	versionSchema, err := mcpToolSchema(spec, source)
	if err != nil {
		return nil, fmt.Errorf("生成工具 %s 的入参结构失败：%w", versionAlias, err)
	}
	aliasApproval, aliasBrowserOnly := assistantToolPolicyFor(versionAlias, source.method)
	tools = append(tools, assistant.Tool{
		Name: versionAlias, Title: source.title,
		Description: source.title + "。" + source.description + "（原有 MCP 兼容别名，与 " + source.id + " 等价。）",
		Schema:      versionSchema, Method: source.method, Path: source.path,
		Approval: aliasApproval, BrowserOnly: aliasBrowserOnly,
	})
	slices.SortFunc(tools, func(a, b assistant.Tool) int { return strings.Compare(a.Name, b.Name) })
	for i := 1; i < len(tools); i++ {
		if tools[i].Name == tools[i-1].Name {
			return nil, fmt.Errorf("内置助手工具名重复：%s", tools[i].Name)
		}
	}
	return tools, nil
}

func assistantApprovalMatches(approved *assistant.ToolApproval, name string, args json.RawMessage) bool {
	if approved == nil || approved.Name != name {
		return false
	}
	approvedWire, ok := assistantWireArguments(approved.Arguments)
	if !ok {
		return false
	}
	wire, ok := assistantWireArguments(args)
	return ok && bytes.Equal(approvedWire, wire)
}

// JSON-RPC 会经 json.Marshal 压缩空白并转义 HTML/行分隔符；按同一传输字节比较，仍绑定原值与原顺序。
func assistantWireArguments(args json.RawMessage) ([]byte, bool) {
	if len(args) == 0 || !json.Valid(args) {
		return nil, false
	}
	wire, err := json.Marshal(args)
	return wire, err == nil
}

// 复用 /mcp 的同一 SDK 服务，不经公网或请求 Host 回连，也不把专用凭据交给模型。
func assistantMCPBridge(data *store.Store, handler http.Handler) assistant.PanelMCP {
	spec, specErr := api.GetSpec()
	var versionAlias string
	var aliasErr error
	var operations map[string]mcpAPIOperation
	if specErr == nil {
		versionAlias, aliasErr = assistantVersionAlias(spec)
		operations = mcpOperations(spec)
	}
	return func(ctx context.Context, binding assistant.Binding, name string, args json.RawMessage, power *assistant.PowerApproval) assistant.PanelResult {
		if specErr != nil || aliasErr != nil {
			return assistant.PanelResult{HTTPStatus: http.StatusInternalServerError}
		}
		if _, browserOnly, known := assistantPanelToolPolicy(operations, versionAlias, name); !known || browserOnly {
			return assistant.PanelResult{HTTPStatus: http.StatusForbidden}
		}
		if _, err := data.AssistantMCPUser(ctx, binding.Key, binding.Owner.UserID, binding.Owner.SessionID, binding.Generation); err != nil {
			return assistant.PanelResult{HTTPStatus: http.StatusUnauthorized}
		}
		if len(args) > 16<<10 || !json.Valid(args) {
			return assistant.PanelResult{HTTPStatus: http.StatusBadRequest}
		}
		ctx = context.WithValue(ctx, assistantMCPContextKey{}, assistantMCPContext{binding, power})
		ctx = context.WithValue(ctx, mcpIPKey{}, binding.RequesterIP)
		payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": name, "arguments": args}})
		if err != nil {
			return assistant.PanelResult{HTTPStatus: http.StatusBadRequest}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/mcp", bytes.NewReader(payload))
		if err != nil {
			return assistant.PanelResult{HTTPStatus: http.StatusInternalServerError}
		}
		req.Header.Set("Authorization", "Bearer "+binding.Key)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		writer := newMCPResponseWriter(maxMCPAPIResponse)
		handler.ServeHTTP(writer, req)
		var response struct {
			Result struct {
				Structured json.RawMessage `json:"structuredContent"`
				Content    []struct {
					Text string `json:"text"`
				} `json:"content"`
				IsError bool `json:"isError"`
			} `json:"result"`
			Error json.RawMessage `json:"error"`
		}
		if writer.status != http.StatusOK || writer.truncated || json.Unmarshal(writer.body.Bytes(), &response) != nil || len(response.Error) != 0 {
			return assistant.PanelResult{HTTPStatus: http.StatusBadGateway}
		}
		if name == mcpGuideTool {
			if response.Result.IsError || len(response.Result.Content) != 1 {
				return assistant.PanelResult{HTTPStatus: http.StatusBadGateway}
			}
			return assistant.PanelResult{HTTPStatus: http.StatusOK, Text: response.Result.Content[0].Text}
		}
		if name == versionAlias {
			if response.Result.IsError || len(response.Result.Structured) == 0 || string(response.Result.Structured) == "null" {
				return assistant.PanelResult{HTTPStatus: http.StatusBadGateway}
			}
			return assistant.PanelResult{HTTPStatus: http.StatusOK, Body: append(json.RawMessage(nil), response.Result.Structured...)}
		}
		var out assistant.PanelResult
		if json.Unmarshal(response.Result.Structured, &out) != nil || out.HTTPStatus == 0 {
			return assistant.PanelResult{HTTPStatus: http.StatusBadGateway}
		}
		return out
	}
}
