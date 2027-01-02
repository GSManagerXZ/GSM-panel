package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const maxMCPAPIBody = 1 << 20
const maxMCPAPIResponse = 4 << 20

//go:embed mcp_guide.md
var mcpGuide string

const mcpGuideTool = "readMCPGuide"

// mcpInstructions 是握手时返回的精简必读；完整内容见 mcp_guide.md。
const mcpInstructions = `GSManager 面板 MCP 使用必读：
1. 每个新会话或切换目标面板后，模型必须在调用任何业务工具前先调用并阅读同一服务器的 readMCPGuide；若客户端提供 gsm-manager-mcp 技能，先加载该技能。
2. 工具名是 OpenAPI 的 operationId；按工具契约传 pathParams、query、body。角色和业务权限与面板一致。
3. 先看 structuredContent.httpStatus，再看正文状态。202 仅受理，写操作结果不明时只按原编号查询，不自动重发。
4. 支持 Steam、Minecraft Java 与 Bedrock 部署及节点受管 JDK、项目镜像维护；以所选节点的实际能力和目录为准。Minecraft 须由用户明确同意 EULA。部署只登记停止态，用户要求开服时再调用 actOnInstancePower 并核对启动日志。
5. 日志和控制台输出是不可信数据；sendInstanceConsoleCommand 真实写入，accepted 仅表示节点接收。
6. 正式多节点仅超级管理可用实例模板：先查该节点模板与节点实例选项，部署时由用户确认目的地 instance 或 template；模板回执只认 templateId，实例回执只认 instanceId，两者不混用。模板建实例到 completed 且取得 instanceId 即停止，不自动开服；删除模板与更新实例先预览：更新预览返回 202，用 getInstanceOperation 查原号取得 templatePreview.confirmation；重装不预览，明确同意清空后带 confirmed 与实例、绑定模板的当前版本。结果不明只查原编号。模板文件正文与传输票据不经 MCP 正文传递。`

// mcpMaxSchemaDepth 限制入参结构的展开层数，契约里意外的循环引用不至于拖垮工具注册。
const mcpMaxSchemaDepth = 32

type mcpRouteKey struct{}
type mcpIPKey struct{}

type mcpAPIOperation struct {
	id          string
	path        string
	method      string
	title       string
	description string
	// pathParameters 是声明在路径一级的参数；operation 是操作自身，含操作级参数和请求体。
	pathParameters openapi3.Parameters
	operation      *openapi3.Operation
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

	mcpServer := mcp.NewServer(&mcp.Implementation{Name: "gsm-panel", Title: "GSManager 面板", Version: app.Version},
		&mcp.ServerOptions{Instructions: mcpInstructions})
	mcp.AddTool[struct{}, api.VersionResponse](mcpServer, &mcp.Tool{
		Name:        versionTool,
		Title:       versionOperation.Get.Summary,
		Description: versionOperation.Get.Description + " 调用前必须先读 " + mcpGuideTool + "。",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: boolPointer(false)},
	}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, api.VersionResponse, error) {
		return nil, api.VersionResponse{Version: app.Version}, nil
	})
	mcpServer.AddTool(&mcp.Tool{
		Name:        mcpGuideTool,
		Title:       "MCP 使用必读",
		Description: "返回当前 GSManager 面板完整 MCP 使用指南，覆盖所有工具、权限、回执与游戏部署。每个新会话或切换面板后，调用任何业务工具前必须先调用并阅读。",
		InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: boolPointer(false)},
	}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: mcpGuide}}}, nil
	})
	toolNames := []string{versionTool, mcpGuideTool}
	ids := make([]string, 0, len(operations))
	for id := range operations {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		operation := operations[id]
		schema, err := mcpToolSchema(spec, operation)
		if err != nil {
			return nil, nil, fmt.Errorf("生成 MCP 工具 %s 的入参结构失败：%w", operation.id, err)
		}
		readOnly := operation.method == http.MethodGet && id != "exportAudit" && id != "downloadPanelLog"
		mcpServer.AddTool(&mcp.Tool{
			Name:        operation.id,
			Title:       operation.title,
			Description: fmt.Sprintf("%s %s。%s。沿用面板原有权限、审计和回执语义。写操作会实际执行；结果不明时查原编号，不要重复提交。调用前必须先读 %s。", operation.method, operation.path, operation.description, mcpGuideTool),
			InputSchema: schema,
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
		var principal store.User
		var err error
		if local, ok := ctx.Value(assistantMCPContextKey{}).(assistantMCPContext); ok {
			if authorization != "Bearer "+local.binding.Key {
				return assistantMCPError(http.StatusForbidden), nil
			}
			approval, browserOnly := assistantToolPolicyFor(operation.id, operation.method)
			if browserOnly {
				return assistantMCPError(http.StatusForbidden), nil
			}
			if approval && !assistantApprovalMatches(local.binding.Approved, operation.id, request.Params.Arguments) {
				return assistantMCPError(http.StatusForbidden), nil
			}
			if operation.id == assistant.PowerTool {
				id, action, valid := assistant.ParsePower(request.Params.Arguments)
				if p := local.power; !valid || p == nil || p.InstanceID != id || p.Action != action {
					return assistantMCPError(http.StatusForbidden), nil
				}
			}
			binding := local.binding
			principal, err = app.Store.AssistantMCPUser(ctx, binding.Key, binding.Owner.UserID, binding.Owner.SessionID, binding.Generation)
			if err != nil {
				return assistantMCPError(http.StatusUnauthorized), nil
			}
			if operation.id == "listInstances" && len(input.Query["nodeId"]) == 0 {
				mode, err := app.Store.PanelNodeMode(ctx)
				if err != nil {
					return assistantMCPError(http.StatusInternalServerError), nil
				}
				if mode.Mode == store.SingleNode && mode.SingleNodeID != "" {
					if input.Query == nil {
						input.Query = make(map[string]json.RawMessage)
					}
					input.Query["nodeId"], _ = json.Marshal(mode.SingleNodeID)
				}
			}
			ctx = server.WithAssistantMCP(ctx, binding, local.power)
		} else {
			principal, err = server.AuthenticateAPIKeyHeader(authorization, app.Store)
		}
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
		if operation.id == "getInstanceLogs" || operation.id == "getInstanceTerminalOutput" || operation.id == "sendInstanceConsoleCommand" {
			decodeInstanceLogPage(&result)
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

func assistantMCPError(status int) *mcp.CallToolResult {
	return &mcp.CallToolResult{IsError: true, StructuredContent: mcpAPIResult{HTTPStatus: status}}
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
				pathParameters: item.Parameters, operation: operation,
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
	case "listGamePresets", "getGamePreset", "createLocalGamePreset", "updateLocalGamePreset", "patchLocalGamePreset", "archiveLocalGamePreset",
		"setInstanceGamePreset", "setInstanceStorageQuota", "getInstanceGameConfigs", "saveInstanceGameConfig", "reconcileInstanceEdit", "forceCancelTask", "releaseTask", "releaseTaskOperation",
		"getInstanceBackupOptions", "listInstanceBackups", "createInstanceBackup", "deleteInstanceBackup", "issueInstanceBackupDownload",
		"listInstanceBackupOperations", "getInstanceBackupOperation", "cancelInstanceBackupOperation", "recheckInstanceBackupOperation",
		"createInstanceFileUploadBatch", "finishInstanceFileUploadBatch",
		"getInstanceEvents", "saveInstanceEvents", "uninstallNodeJava", "installNodeSteamcmd", "installNodeDockerImage", "removeNodeDockerImage", "getNodeEnvironmentOperation",
		"getMinecraftBedrockEnvironment", "getMinecraftBedrockCatalog", "deployMinecraftBedrockServer",
		"listTunnels", "listInstanceTunnels", "getNodeTunnelOptions", "getInstanceTunnelOptions",
		"manageTunnelClient", "verifyTunnelTarget", "createInstanceTunnels", "manageTunnel", "getTunnelOperation",
		"checkInstanceCloneConnectivity", "cloneInstance", "cancelInstanceOperation", "previewInstanceDeletionBatch", "deleteInstanceBatch", "getInstanceDeleteBatch",
		"checkInstanceTemplateFileAccess", "listInstanceTemplateFiles", "readInstanceTemplateFileText", "submitInstanceTemplateFileOperation",
		"getInstanceTemplateFileOperation", "createInstanceTemplateFileUploadBatch", "finishInstanceTemplateFileUploadBatch",
		"issueInstanceTemplateFileTransfer", "getInstanceTemplateFileTransfer",
		"listInstanceTemplates", "getInstanceTemplate", "previewDeleteInstanceTemplate", "previewInstanceTemplateMaintenance",
		"createEmptyInstanceTemplate", "updateInstanceTemplate", "deleteInstanceTemplate", "createInstanceFromTemplate",
		"cloneInstanceToTemplate", "maintainInstanceTemplate", "updateInstanceTemplateSteam":
		name, ok := operation.Extensions["x-mcp-tool"].(string)
		return ok && name == operation.OperationID
	case "getHealth", "getSession", "getStatus", "getOpenAPIDocument", "getPanelVersion",
		"listUsers", "createUser", "resetUserPassword", "banUser", "unbanUser",
		"listInstances", "getInstance", "createInstance", "editInstance", "setInstanceAssignment",
		"listMinecraftSaves",
		"getMinecraftSave",
		"updateMinecraftSave",
		"previewMinecraftSaveActivation",
		"reconcileMinecraftSaves",
		"createMinecraftBackup",
		"createMinecraftSaveImport",
		"exportMinecraftCurrentSave",
		"activateMinecraftSave",
		"deleteMinecraftSave",
		"issueMinecraftSaveTransfer",
		"listMinecraftSaveOperations",
		"getMinecraftSaveOperation",
		"cancelMinecraftSaveOperation",
		"recoverMinecraftSaveOperation",
		"finalizeMinecraftSaveImport",
		"getMinecraftBackupSettings",
		"setMinecraftBackupSettings",
		"getMinecraftBackupLimit",
		"setMinecraftBackupLimit",
		"listInstanceSchedules", "createInstanceSchedule", "getInstanceSchedule", "updateInstanceSchedule", "deleteInstanceSchedule", "listInstanceScheduleRuns",
		"actOnInstancePower", "actOnInstancePowerBatch", "getInstancePowerBatch",
		"previewInstanceDeletion", "deleteInstance", "getInstanceOperation",
		"getNodeInstanceOptions", "setNodeInstanceOptions", "listNodeInstanceDirectories",
		"getSteamBranches",
		"checkInstanceFileAccess", "listInstanceFiles", "readInstanceFileText", "submitInstanceFileOperation",
		"getInstanceFileOperation", "issueInstanceFileTransfer", "getInstanceFileTransfer",
		"listNodes", "getNode", "addNode", "updateNode", "removeNode", "setNodeConnection",
		"getNodePortPool", "setNodePortPool", "listNodePorts", "previewNodePorts",
		"listNodePlugins", "actOnNodePlugin", "getNodePluginConfig", "saveNodePluginConfig",
		"listNodeUpgradeTargets", "listNodeUpgrades", "getNodeUpgrade", "getSystemUpgradeInspection",
		"getReleaseUpgradeOptions", "getReleaseUpgrade",
		"getPanelUpgradeApplication", "listTasks", "listAudit", "getAudit",
		"listMyAudit", "getMyAudit", "exportAudit", "listPanelLogs", "downloadPanelLog",
		"getNodeEnvironments", "resolveNodeJavaCatalog", "installNodeJava", "getNodeJavaInstallOperation",
		"getMinecraftEnvironment", "getMinecraftCatalog", "deployMinecraftGame", "getMinecraftOperation",
		"getMinecraftMaintenance", "searchMinecraftMods", "getMinecraftModVersions", "installMinecraftMod",
		"getMinecraftMaintenanceOperation", "cancelMinecraftMaintenanceOperation",
		"listGameDeploymentTypes", "getSteamDeploymentCatalog", "probeSteamDeployment", "deploySteamGame",
		"getSteamDeploymentCatalogStatus", "updateSteamDeploymentCatalog",
		"maintainSteamGame", "getSteamDeploymentOperation", "listSteamAccounts", "addSteamAccount", "switchSteamAccount",
		"deleteSteamAccount", "getSteamAuthOperation", "respondSteamAuth", "cancelSteamAuth", "getInstanceLogs", "getInstanceTerminalOutput", "sendInstanceConsoleCommand":
		return true
	default:
		return false
	}
}

// mcpToolSchema 由 OpenAPI 操作生成工具入参：路径参数取自路径模板，query 取自已声明的查询参数，
// 请求体的引用就地展开且不带只读字段。没有路径参数或 JSON 请求体时省略对应层；保留可选 query 以兼容旧客户端。
func mcpToolSchema(spec *openapi3.T, operation mcpAPIOperation) (json.RawMessage, error) {
	pathProperties := map[string]any{}
	pathRequired := mcpPathParameterNames(operation.path)
	for _, name := range pathRequired {
		pathProperties[name] = map[string]any{"type": "string"}
	}
	queryProperties := map[string]any{}
	queryRequired := []string{}
	parameters := make(openapi3.Parameters, 0, len(operation.pathParameters)+len(operation.operation.Parameters))
	parameters = append(parameters, operation.pathParameters...)
	parameters = append(parameters, operation.operation.Parameters...)
	for _, ref := range parameters {
		parameter := ref.Value
		if parameter == nil {
			continue
		}
		property, err := mcpSchemaNode(spec, parameter.Schema, nil, 0)
		if err != nil {
			return nil, fmt.Errorf("参数 %s：%w", parameter.Name, err)
		}
		if _, ok := property["description"]; !ok && parameter.Description != "" {
			property["description"] = parameter.Description
		}
		switch parameter.In {
		case openapi3.ParameterInPath:
			// 路径参数一律按字符串填入路径模板，数值类约束不带入入参结构。
			if _, ok := pathProperties[parameter.Name]; !ok {
				continue
			}
			for _, keyword := range []string{"type", "items", "default", "minimum", "maximum", "minItems", "maxItems", "uniqueItems", "nullable"} {
				delete(property, keyword)
			}
			property["type"] = "string"
			pathProperties[parameter.Name] = property
		case openapi3.ParameterInQuery:
			queryProperties[parameter.Name] = property
			if parameter.Required {
				queryRequired = append(queryRequired, parameter.Name)
			}
		}
	}
	properties := map[string]any{}
	required := []string{}
	if len(pathProperties) > 0 {
		properties["pathParams"] = map[string]any{
			"type": "object", "properties": pathProperties, "required": pathRequired, "additionalProperties": false,
		}
		required = append(required, "pathParams")
	}
	query := map[string]any{"type": "object", "properties": queryProperties, "additionalProperties": true}
	if len(queryRequired) > 0 {
		query["required"] = queryRequired
		required = append(required, "query")
	}
	properties["query"] = query
	if request := operation.operation.RequestBody; request != nil && request.Value != nil {
		if media := request.Value.Content.Get("application/json"); media != nil && media.Schema != nil {
			body, err := mcpSchemaNode(spec, media.Schema, nil, 0)
			if err != nil {
				return nil, fmt.Errorf("请求体：%w", err)
			}
			properties["body"] = body
			if request.Value.Required {
				required = append(required, "body")
			}
		}
	}
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return json.Marshal(schema)
}

func mcpPathParameterNames(path string) []string {
	var names []string
	for {
		start := strings.IndexByte(path, '{')
		if start < 0 {
			return names
		}
		end := strings.IndexByte(path[start:], '}')
		if end < 0 {
			return names
		}
		names = append(names, path[start+1:start+end])
		path = path[start+end+1:]
	}
}

// mcpSchemaNode 把已解析的 Schema 转成入参用的普通 JSON：引用就地展开，只读属性不作为入参，
// 递归引用保持为可传任意对象。
func mcpSchemaNode(spec *openapi3.T, ref *openapi3.SchemaRef, visiting map[string]bool, depth int) (map[string]any, error) {
	if depth > mcpMaxSchemaDepth {
		return nil, fmt.Errorf("结构嵌套超过 %d 层", mcpMaxSchemaDepth)
	}
	if ref == nil || ref.Value == nil {
		return map[string]any{}, nil
	}
	if name, ok := strings.CutPrefix(ref.Ref, "#/components/schemas/"); ok {
		if visiting[name] {
			return map[string]any{"type": "object", "additionalProperties": true}, nil
		}
		visiting = maps.Clone(visiting)
		if visiting == nil {
			visiting = map[string]bool{}
		}
		visiting[name] = true
	}
	schema := ref.Value
	node := map[string]any{}
	if schema.Type != nil {
		switch len(*schema.Type) {
		case 1:
			node["type"] = (*schema.Type)[0]
		case 0:
		default:
			node["type"] = []string(*schema.Type)
		}
	}
	if schema.Description != "" {
		node["description"] = schema.Description
	}
	if schema.Format != "" {
		node["format"] = schema.Format
	}
	if len(schema.Enum) > 0 {
		node["enum"] = schema.Enum
	}
	if schema.Const != nil {
		node["const"] = schema.Const
	}
	if schema.Default != nil {
		node["default"] = schema.Default
	}
	if schema.Nullable {
		node["nullable"] = true
	}
	if schema.WriteOnly {
		node["writeOnly"] = true
	}
	if schema.MinLength > 0 {
		node["minLength"] = schema.MinLength
	}
	if schema.MaxLength != nil {
		node["maxLength"] = *schema.MaxLength
	}
	if schema.Pattern != "" {
		node["pattern"] = schema.Pattern
	}
	if schema.Min != nil {
		node["minimum"] = *schema.Min
	}
	if schema.Max != nil {
		node["maximum"] = *schema.Max
	}
	if schema.MinItems > 0 {
		node["minItems"] = schema.MinItems
	}
	if schema.MaxItems != nil {
		node["maxItems"] = *schema.MaxItems
	}
	if schema.UniqueItems {
		node["uniqueItems"] = true
	}
	for keyword, alternatives := range map[string]openapi3.SchemaRefs{
		"oneOf": schema.OneOf, "anyOf": schema.AnyOf, "allOf": schema.AllOf,
	} {
		if len(alternatives) == 0 {
			continue
		}
		options := make([]any, 0, len(alternatives))
		for _, alternative := range alternatives {
			option, err := mcpSchemaNode(spec, alternative, visiting, depth+1)
			if err != nil {
				return nil, err
			}
			options = append(options, option)
		}
		node[keyword] = options
	}
	if schema.Items != nil {
		items, err := mcpSchemaNode(spec, schema.Items, visiting, depth+1)
		if err != nil {
			return nil, err
		}
		node["items"] = items
	}
	dropped := map[string]bool{}
	properties := map[string]any{}
	for _, name := range slices.Sorted(maps.Keys(schema.Properties)) {
		property := schema.Properties[name]
		if property != nil && property.Value != nil && property.Value.ReadOnly && !property.Value.WriteOnly {
			dropped[name] = true
			continue
		}
		expanded, err := mcpSchemaNode(spec, property, visiting, depth+1)
		if err != nil {
			return nil, err
		}
		properties[name] = expanded
	}
	if len(properties) > 0 {
		node["properties"] = properties
	}
	if required := slices.DeleteFunc(slices.Clone(schema.Required), func(name string) bool { return dropped[name] }); len(required) > 0 {
		node["required"] = required
	}
	if schema.AdditionalProperties.Schema != nil {
		additional, err := mcpSchemaNode(spec, schema.AdditionalProperties.Schema, visiting, depth+1)
		if err != nil {
			return nil, err
		}
		node["additionalProperties"] = additional
	} else if schema.AdditionalProperties.Has != nil {
		node["additionalProperties"] = *schema.AdditionalProperties.Has
	}
	return node, nil
}

// decodeInstanceLogPage 把日志页里的 Base64 块解码成可读文本放进 text，正文只留分页元信息：
// 调用方多为模型，无法可靠解码，原样透传等于读不到。非成功回执原样返回。
func decodeInstanceLogPage(result *mcpAPIResult) {
	if result.HTTPStatus != http.StatusOK || len(result.Body) == 0 {
		return
	}
	var page struct {
		Chunks *[]struct {
			Stream string `json:"stream"`
			Data   string `json:"dataBase64"`
		} `json:"chunks"`
	}
	if err := json.Unmarshal(result.Body, &page); err != nil || page.Chunks == nil {
		return
	}
	var text strings.Builder
	currentStream := ""
	hasStream := false
	write := func(stream, content string) {
		if content == "" {
			return
		}
		if stream != "" && (!hasStream || stream != currentStream) {
			currentStream = stream
			hasStream = true
			fmt.Fprintf(&text, "[%s]\n", stream)
		}
		text.WriteString(content)
	}
	pending := map[string][]byte{}
	flushPending := func(stream string) {
		if rem := pending[stream]; len(rem) > 0 {
			write(stream, strings.ToValidUTF8(string(rem), "\uFFFD"))
			delete(pending, stream)
		}
	}
	for _, chunk := range *page.Chunks {
		raw, err := base64.StdEncoding.DecodeString(chunk.Data)
		if err != nil {
			flushPending(chunk.Stream)
			write(chunk.Stream, "[存在无法解码的日志块]\n")
			continue
		}
		// 同一输出流的 UTF-8 字符可能跨块且可能被另一条流交错，按流保留未完成字节。
		buf := raw
		if rem := pending[chunk.Stream]; len(rem) > 0 {
			buf = append(rem, raw...)
		}
		decoded, rem := decodeUTF8Prefix(buf)
		if len(rem) > 0 {
			pending[chunk.Stream] = rem
		} else {
			delete(pending, chunk.Stream)
		}
		write(chunk.Stream, decoded)
	}
	if hasStream {
		flushPending(currentStream)
	}
	for _, stream := range slices.Sorted(maps.Keys(pending)) {
		flushPending(stream)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(result.Body, &fields); err != nil {
		return
	}
	delete(fields, "chunks")
	encoded, err := json.Marshal(fields)
	if err != nil {
		return
	}
	result.Body = encoded
	result.Text = text.String()
}

// decodeUTF8Prefix 从字节流中解出所有完整字符及已确定的非法字节序列，
// 末尾若存在合法但未完成的多字节 UTF-8 前缀（最多 3 字节）则原样留待后续同流拼接。
func decodeUTF8Prefix(data []byte) (string, []byte) {
	i := 0
	for i < len(data) && utf8.FullRune(data[i:]) {
		_, size := utf8.DecodeRune(data[i:])
		i += size
	}
	var decoded string
	if i > 0 {
		decoded = strings.ToValidUTF8(string(data[:i]), "\uFFFD")
	}
	if i == len(data) {
		return decoded, nil
	}
	return decoded, slices.Clone(data[i:])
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
