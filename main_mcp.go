package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const maxMCPAPIBody = 1 << 20
const maxMCPAPIResponse = 4 << 20

type mcpRouteKey struct{}
type mcpIPKey struct{}

type mcpAPIOperation struct {
	id          string
	path        string
	method      string
	title       string
	description string
}

type mcpAPICall struct {
	PathParams map[string]string          `json:"pathParams,omitempty"`
	Query      map[string]json.RawMessage `json:"query,omitempty"`
	Body       json.RawMessage            `json:"body,omitempty"`
}

type mcpAPIResult struct {
	HTTPStatus  int             `json:"httpStatus"`
	ContentType string          `json:"contentType,omitempty"`
	Body        json.RawMessage `json:"body,omitempty"`
	Text        string          `json:"text,omitempty"`
	Truncated   bool            `json:"truncated,omitempty"`
}

func newMCPServer(app *server.Server, router *gin.Engine) (*mcp.Server, []string, error) {
	spec, err := api.GetSpec()
	if err != nil {
		return nil, nil, fmt.Errorf("读取嵌入的 OpenAPI 契约失败：%w", err)
	}
	versionOperation := spec.Paths.Find("/api/v1/version")
	if versionOperation == nil || versionOperation.Get == nil {
		return nil, nil, fmt.Errorf("OpenAPI 契约缺少 MCP 版本查询操作")
	}
	versionTool, ok := versionOperation.Get.Extensions["x-mcp-tool"].(string)
	if !ok || versionTool == "" {
		return nil, nil, fmt.Errorf("OpenAPI 版本查询操作缺少有效的 x-mcp-tool")
	}
	operations := mcpOperations(spec)
	if len(operations) == 0 {
		return nil, nil, fmt.Errorf("OpenAPI 契约没有可供 MCP 调用的 JSON REST 操作")
	}

	mcpServer := mcp.NewServer(&mcp.Implementation{Name: "gsm-panel", Title: "GSManager 面板", Version: app.Version}, nil)
	mcp.AddTool[struct{}, api.VersionResponse](mcpServer, &mcp.Tool{
		Name:        versionTool,
		Title:       versionOperation.Get.Summary,
		Description: versionOperation.Get.Description,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: boolPointer(false)},
	}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, api.VersionResponse, error) {
		return nil, api.VersionResponse{Version: app.Version}, nil
	})

	schema, err := json.Marshal(map[string]any{
		"type": "object",
		"properties": map[string]any{
			"pathParams": map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}, "description": "路径模板中的参数名和值。"},
			"query":      map[string]any{"type": "object", "additionalProperties": true, "description": "REST query 参数；数组按重复 query key 发送。"},
			"body":       map[string]any{"type": "object", "additionalProperties": true, "description": "REST JSON 请求对象；无请求体时省略。"},
		},
		"additionalProperties": false,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("生成 MCP REST 工具参数契约失败：%w", err)
	}
	toolNames := []string{versionTool}
	ids := make([]string, 0, len(operations))
	for id := range operations {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		operation := operations[id]
		readOnly := operation.method == http.MethodGet && id != "exportAudit" && id != "downloadPanelLog"
		mcpServer.AddTool(&mcp.Tool{
			Name:        operation.id,
			Title:       operation.title,
			Description: fmt.Sprintf("%s %s。%s。沿用面板原有权限、审计和回执语义。写操作会实际执行；结果不明时查原编号，不要重复提交。", operation.method, operation.path, operation.description),
			InputSchema: json.RawMessage(schema),
			Annotations: &mcp.ToolAnnotations{ReadOnlyHint: readOnly, DestructiveHint: boolPointer(operation.method != http.MethodGet)},
		}, mcpAPIHandler(app, router, operation))
		toolNames = append(toolNames, id)
	}
	return mcpServer, toolNames, nil
}

func mcpAPIHandler(app *server.Server, router *gin.Engine, operation mcpAPIOperation) mcp.ToolHandler {
	return func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var input mcpAPICall
		if len(request.Params.Arguments) > maxMCPAPIBody {
			return mcpToolError("MCP REST 参数超过 1 MiB 上限"), nil
		}
		if len(request.Params.Arguments) > 0 {
			decoder := json.NewDecoder(bytes.NewReader(request.Params.Arguments))
			decoder.DisallowUnknownFields()
			if !json.Valid(request.Params.Arguments) || decoder.Decode(&input) != nil {
				return mcpToolError("MCP 参数不符合工具契约，请检查参数名称和类型"), nil
			}
		}
		extra := request.GetExtra()
		if extra == nil || extra.Header == nil {
			return mcpToolError("无法读取当前 MCP 请求的认证信息，请重新连接后重试"), nil
		}
		authorization := extra.Header.Get("Authorization")
		principal, err := server.AuthenticateAPIKeyHeader(authorization, app.Store)
		if errors.Is(err, store.ErrKeyNotFound) {
			return mcpToolError("API Key 无效、已撤销或所属账号不可用"), nil
		}
		if err != nil {
			return mcpToolError("校验 API Key 所属用户失败，可重试"), nil
		}
		result, err := dispatchMCPAPI(ctx, router, operation, input, principal, authorization)
		if err != nil {
			return mcpToolError(err.Error()), nil
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			return mcpToolError("编码面板 REST 响应失败，请检查原操作编号后重试"), nil
		}
		return &mcp.CallToolResult{
			Content:           []mcp.Content{&mcp.TextContent{Text: string(encoded)}},
			StructuredContent: result,
			IsError:           result.HTTPStatus >= 300 || result.Truncated,
		}, nil
	}
}

func mcpOperations(spec *openapi3.T) map[string]mcpAPIOperation {
	operations := make(map[string]mcpAPIOperation)
	for path, item := range spec.Paths.Map() {
		if item == nil {
			continue
		}
		for method, operation := range item.Operations() {
			if operation == nil || !mcpOperationAllowed(path, operation) {
				continue
			}
			operations[operation.OperationID] = mcpAPIOperation{
				id: operation.OperationID, path: path, method: strings.ToUpper(method), title: operation.Summary, description: operation.Description,
			}
		}
	}
	return operations
}

func mcpOperationAllowed(path string, operation *openapi3.Operation) bool {
	if !strings.HasPrefix(path, "/api/v1/") {
		return false
	}
	// 新 REST 路由不会自动扩大既有 API Key 的权限面。
	switch operation.OperationID {
	case "listGamePresets", "getGamePreset", "createLocalGamePreset", "updateLocalGamePreset", "archiveLocalGamePreset":
		name, ok := operation.Extensions["x-mcp-tool"].(string)
		return ok && name == operation.OperationID
	case "getHealth", "getSession", "getStatus", "getOpenAPIDocument", "getPanelVersion",
		"listUsers", "createUser", "resetUserPassword", "banUser", "unbanUser",
		"listInstances", "getInstance", "createInstance", "editInstance", "setInstanceAssignment",
		"listInstanceSchedules", "createInstanceSchedule", "getInstanceSchedule", "updateInstanceSchedule", "deleteInstanceSchedule", "listInstanceScheduleRuns",
		"actOnInstancePower", "actOnInstancePowerBatch", "getInstancePowerBatch",
		"previewInstanceDeletion", "deleteInstance", "getInstanceOperation",
		"getNodeInstanceOptions", "setNodeInstanceOptions", "listNodeInstanceDirectories",
		"checkInstanceFileAccess", "listInstanceFiles", "readInstanceFileText", "submitInstanceFileOperation",
		"getInstanceFileOperation", "issueInstanceFileTransfer", "getInstanceFileTransfer",
		"listNodes", "getNode", "addNode", "updateNode", "removeNode", "setNodeConnection",
		"getNodePortPool", "setNodePortPool", "listNodePorts", "previewNodePorts",
		"listNodePlugins", "actOnNodePlugin", "getNodePluginConfig", "saveNodePluginConfig",
		"listNodeUpgradeTargets", "submitNodeUpgrade", "listNodeUpgrades", "getNodeUpgrade",
		"issueNodeUpgradeTicket", "checkNodeUpgradeUpload", "getSystemUpgradeInspection",
		"applyPanelUpgrade", "getPanelUpgradeApplication", "listTasks", "listAudit", "getAudit",
		"listMyAudit", "getMyAudit", "exportAudit", "listPanelLogs", "downloadPanelLog":
		return true
	default:
		return false
	}
}

func dispatchMCPAPI(ctx context.Context, router *gin.Engine, operation mcpAPIOperation, input mcpAPICall, principal store.User, authorization string) (mcpAPIResult, error) {
	path := operation.path
	for strings.Contains(path, "{") {
		start := strings.IndexByte(path, '{')
		endOffset := strings.IndexByte(path[start:], '}')
		if endOffset < 0 {
			return mcpAPIResult{}, fmt.Errorf("OpenAPI 路径模板无效，请检查 operationId")
		}
		end := start + endOffset
		name := path[start+1 : end]
		value, ok := input.PathParams[name]
		if !ok || value == "" || value == "." || value == ".." || strings.ContainsAny(value, "/\\") {
			return mcpAPIResult{}, fmt.Errorf("缺少有效路径参数 %q", name)
		}
		path = path[:start] + url.PathEscape(value) + path[end+1:]
	}
	if len(input.PathParams) > 0 {
		for key := range input.PathParams {
			if !strings.Contains(operation.path, "{"+key+"}") {
				return mcpAPIResult{}, fmt.Errorf("路径参数 %q 不属于该 operationId", key)
			}
		}
	}
	values := make(url.Values)
	for key, raw := range input.Query {
		if key == "" || len(raw) == 0 {
			return mcpAPIResult{}, fmt.Errorf("query 参数名或值无效")
		}
		var scalar any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decoder.Decode(&scalar); err == nil {
			if list, ok := scalar.([]any); ok {
				for _, value := range list {
					text, err := queryScalar(value)
					if err != nil {
						return mcpAPIResult{}, fmt.Errorf("query 参数 %q：%w", key, err)
					}
					values.Add(key, text)
				}
			} else {
				text, err := queryScalar(scalar)
				if err != nil {
					return mcpAPIResult{}, fmt.Errorf("query 参数 %q：%w", key, err)
				}
				values.Set(key, text)
			}
		} else {
			return mcpAPIResult{}, fmt.Errorf("query 参数 %q 必须是字符串、数字、布尔值或数组", key)
		}
	}
	var body io.Reader
	if raw := bytes.TrimSpace(input.Body); len(raw) > 0 {
		if raw[0] != '{' || len(raw) > maxMCPAPIBody {
			return mcpAPIResult{}, fmt.Errorf("REST 正文须为 JSON 对象且不超过 1 MiB")
		}
		body = bytes.NewReader(raw)
	}
	ctx = context.WithValue(ctx, mcpRouteKey{}, mcpGinPath(operation.path))
	req, err := http.NewRequestWithContext(ctx, operation.method, path+querySuffix(values), body)
	if err != nil {
		return mcpAPIResult{}, fmt.Errorf("构建面板 REST 请求失败：%w", err)
	}
	if ip, ok := ctx.Value(mcpIPKey{}).(string); ok && ip != "" {
		req.RemoteAddr = net.JoinHostPort(ip, "0")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", authorization)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req = req.WithContext(server.WithMCPPrincipal(req.Context(), principal))
	writer := newMCPResponseWriter(maxMCPAPIResponse)
	router.ServeHTTP(writer, req)
	result := mcpAPIResult{HTTPStatus: writer.status, ContentType: writer.header.Get("Content-Type"), Truncated: writer.truncated}
	data := writer.body.Bytes()
	if len(data) > 0 {
		if json.Valid(data) && strings.Contains(result.ContentType, "json") {
			result.Body = append(json.RawMessage(nil), data...)
		} else {
			result.Text = string(data)
		}
	}
	return result, nil
}

func mcpGinPath(path string) string {
	return strings.NewReplacer("{", ":", "}", "").Replace(path)
}

func querySuffix(values url.Values) string {
	if len(values) == 0 {
		return ""
	}
	return "?" + values.Encode()
}

func queryScalar(value any) (string, error) {
	switch v := value.(type) {
	case string:
		return v, nil
	case json.Number:
		return v.String(), nil
	case bool:
		return fmt.Sprint(v), nil
	case nil:
		return "", fmt.Errorf("不接受 null")
	default:
		return "", fmt.Errorf("不接受嵌套对象")
	}
}

func mcpToolError(message string) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: message}}, IsError: true}
}

func boolPointer(value bool) *bool { return &value }

type mcpResponseWriter struct {
	header    http.Header
	body      bytes.Buffer
	status    int
	limit     int
	truncated bool
}

func newMCPResponseWriter(limit int) *mcpResponseWriter {
	return &mcpResponseWriter{header: make(http.Header), limit: limit}
}

func (w *mcpResponseWriter) Header() http.Header { return w.header }

func (w *mcpResponseWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}

func (w *mcpResponseWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	remaining := w.limit - w.body.Len()
	if len(data) > remaining {
		w.truncated = true
		n, _ := w.body.Write(data[:remaining])
		return n, io.ErrShortWrite
	}
	return w.body.Write(data)
}

func (w *mcpResponseWriter) Flush() {
	if w.status == 0 {
		w.status = http.StatusOK
	}
}

var _ http.ResponseWriter = (*mcpResponseWriter)(nil)
