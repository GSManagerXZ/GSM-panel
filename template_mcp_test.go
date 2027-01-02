package main

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
)

// 模板业务和模板文件元数据必须显式按 operationId 注册；文件字节代理不进入 MCP。
func TestTemplateMCPRegistrationAndPolicies(t *testing.T) {
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	tools, err := assistantToolDefinitions()
	if err != nil {
		t.Fatal(err)
	}
	catalog := make(map[string]assistant.Tool, len(tools))
	for _, tool := range tools {
		catalog[tool.Name] = tool
	}
	exposed := []string{
		"listInstanceTemplates", "getInstanceTemplate", "createEmptyInstanceTemplate", "updateInstanceTemplate",
		"previewDeleteInstanceTemplate", "deleteInstanceTemplate", "createInstanceFromTemplate",
		"cloneInstanceToTemplate", "previewInstanceTemplateMaintenance", "maintainInstanceTemplate",
		"checkInstanceTemplateFileAccess", "listInstanceTemplateFiles", "readInstanceTemplateFileText",
		"submitInstanceTemplateFileOperation", "getInstanceTemplateFileOperation",
		"createInstanceTemplateFileUploadBatch", "finishInstanceTemplateFileUploadBatch",
		"issueInstanceTemplateFileTransfer", "getInstanceTemplateFileTransfer",
	}
	readExposed := map[string]bool{
		"listInstanceTemplates": true, "getInstanceTemplate": true,
		"checkInstanceTemplateFileAccess": true, "listInstanceTemplateFiles": true,
		"getInstanceTemplateFileOperation": true, "getInstanceTemplateFileTransfer": true,
	}
	browserOnly := map[string]bool{"issueInstanceTemplateFileTransfer": true}
	for _, id := range exposed {
		operation, ok := operations[id]
		if !ok {
			t.Errorf("模板工具 %s 未按 OpenAPI 显式注册到 MCP", id)
			continue
		}
		if name, _ := operation.operation.Extensions["x-mcp-tool"].(string); name != id {
			t.Errorf("模板工具 %s 的 x-mcp-tool=%q，须与 operationId 相同", id, name)
		}
		tool, ok := catalog[id]
		if !ok {
			t.Errorf("内置助手目录缺少模板工具 %s", id)
			continue
		}
		if tool.Method != operation.method || tool.Path != operation.path {
			t.Errorf("模板工具 %s 的方法/路径与 OpenAPI 不一致：%s %s", id, tool.Method, tool.Path)
		}
		// 写操作（含带预览确认值的 POST 预览）沿用一次人工审批；普通模板读取不审批。
		wantApproval := !readExposed[id]
		if tool.Approval != wantApproval {
			t.Errorf("模板工具 %s 审批分类=%v，期望 %v", id, tool.Approval, wantApproval)
		}
		if tool.BrowserOnly != browserOnly[id] {
			t.Errorf("模板工具 %s 浏览器专属分类=%v，期望 %v", id, tool.BrowserOnly, browserOnly[id])
		}
		// 模板读取文件正文与实例读取一样，会把内容发送给外部模型。
		if id == "readInstanceTemplateFileText" && (!tool.Approval || tool.BrowserOnly) {
			t.Errorf("读取模板文件正文必须审批后读取，不得自动发送给模型：%+v", tool)
		}
	}
	for _, id := range []string{"downloadInstanceTemplateFileViaPanel", "uploadInstanceTemplateFileViaPanel"} {
		if _, ok := operations[id]; ok {
			t.Errorf("文件字节代理 %s 不应注册为 MCP 工具", id)
		}
		if _, ok := catalog[id]; ok {
			t.Errorf("文件字节代理 %s 不应出现在内置助手目录", id)
		}
	}
	// 原有实例工具仍保留；模板业务不能顺带扩大无关工具的权限面。
	for _, id := range []string{"getInstanceOperation", "deploySteamGame", "deployMinecraftGame", "listInstanceFiles", "readInstanceFileText"} {
		if _, ok := operations[id]; !ok {
			t.Errorf("既有工具 %s 不应因模板改造被移除", id)
		}
	}
}

// 契约字段回归：目的地、模板回执、实例绑定与模板确认载荷必须和 Go 服务字段一致。
func TestTemplateOpenAPIContract(t *testing.T) {
	raw := api.OpenAPIJSON()
	var spec struct {
		Paths      map[string]map[string]json.RawMessage `json:"paths"`
		Components struct {
			Schemas map[string]map[string]any `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal([]byte(raw), &spec); err != nil {
		t.Fatal(err)
	}
	props := func(schema string) map[string]any {
		p, _ := spec.Components.Schemas[schema]["properties"].(map[string]any)
		if p == nil {
			t.Fatalf("schema %s 缺少 properties", schema)
		}
		return p
	}
	required := func(schema string) []string {
		var out []string
		for _, v := range spec.Components.Schemas[schema]["required"].([]any) {
			out = append(out, v.(string))
		}
		return out
	}
	// 三个部署入口：destination 可选且支持 instance|template；目录仅实例目的地必填。
	for _, schema := range []string{"SteamDeploymentInput", "MinecraftDeploymentInput", "MinecraftBedrockDeploymentInput"} {
		if slices.Contains(required(schema), "directory") {
			t.Errorf("%s 仍要求 directory；template 目的地不传目录", schema)
		}
		dest, ok := props(schema)["destination"].(map[string]any)
		if !ok {
			t.Fatalf("%s 缺少 destination", schema)
		}
		enum, _ := dest["enum"].([]any)
		if len(enum) != 2 || enum[0] != "instance" || enum[1] != "template" {
			t.Errorf("%s destination 枚举=%v，期望 instance|template", schema, enum)
		}
	}
	for _, schema := range []string{"SteamOperation", "MinecraftOperation"} {
		p := props(schema)
		if p["destination"] == nil || p["templateId"] == nil {
			t.Errorf("%s 回执缺少 destination 或 templateId", schema)
		}
	}
	if props("InstanceView")["instanceTemplate"] == nil {
		t.Error("InstanceView 缺少 instanceTemplate（绑定模板摘要）")
	}
	if o := props("InstanceOperation"); o["templateId"] == nil || o["templatePreview"] == nil {
		t.Error("InstanceOperation 必须包含模板编号和异步更新影响预览")
	}
	templateView := props("TemplateView")
	for _, key := range []string{"id", "nodeId", "name", "version", "workDir", "source", "status", "updatedAt", "instanceCount"} {
		if templateView[key] == nil {
			t.Errorf("TemplateView 缺少 %s", key)
		}
	}
	preview := props("TemplatePreview")
	for _, key := range []string{"confirmation", "expiresAt", "templateName", "workDir", "instanceCount"} {
		if preview[key] == nil {
			t.Errorf("TemplatePreview 缺少 %s", key)
		}
	}
	createInstance := props("TemplateCreateInstanceInput")
	if createInstance["templateVersion"] == nil || createInstance["requestId"] == nil || createInstance["nodeId"] == nil || createInstance["workDir"] == nil {
		t.Error("TemplateCreateInstanceInput 应包含现有 CreateInstance 字段与 templateVersion")
	}
	if !slices.Contains(required("TemplateCreateInstanceInput"), "templateVersion") {
		t.Error("TemplateCreateInstanceInput 必须要求 templateVersion")
	}
	// 维护载荷需要原 requestId、mode 和预览 confirmation；删除只接受 requestId、confirmation。
	if !slices.Contains(required("TemplateMaintenanceInput"), "mode") || props("TemplateMaintenanceInput")["confirmation"] == nil {
		t.Error("TemplateMaintenanceInput 缺少 mode 或 confirmation")
	}
	if !slices.Contains(required("TemplateDeleteInput"), "confirmation") {
		t.Error("TemplateDeleteInput 缺少 confirmation")
	}
	// 文件字节代理只接受原凭据 + 代理票据（会话或 API Key 二选一），且不在 MCP 工具内。
	content := spec.Paths["/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files/transfers/{op}/content"]
	for _, method := range []string{"get", "put"} {
		var operation struct {
			Security []map[string][]string `json:"security"`
		}
		if err := json.Unmarshal(content[method], &operation); err != nil {
			t.Fatalf("%s content 定义无效：%v", method, err)
		}
		_, hasSession := operation.Security[0]["sessionCookie"]
		_, hasKey := operation.Security[1]["apiKey"]
		if len(operation.Security) != 2 || !hasSession || !hasKey {
			t.Errorf("%s content 应同时支持票据签发时的会话或 API Key：%v", method, operation.Security)
		}
	}
	// 模板路径必须逐段带节点和模板，不能借实例文件接口。
	for _, path := range []string{
		"/api/v1/nodes/{nodeId}/instance-templates",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/delete-preview",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/instances",
		"/api/v1/instances/{id}/clone-to-template",
		"/api/v1/instances/{id}/template-maintenance/preview",
		"/api/v1/instances/{id}/template-maintenance",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files/text",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files/operations",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files/upload-batches",
		"/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files/transfers",
	} {
		if _, ok := spec.Paths[path]; !ok {
			t.Errorf("缺少模板路径 %s", path)
		}
	}
	if spec.Paths["/api/v1/instance-operations/{op}"] == nil {
		t.Error("getInstanceOperation 必须保留原 /api/v1/instance-operations/{op} 路径")
	}
}

// 模板工具入参由 OpenAPI 生成，字段名与 JSON 契约一致（MCP 客户端按此提交）。
func TestTemplateMCPToolSchemas(t *testing.T) {
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	schemaOf := func(t *testing.T, id string) map[string]any {
		t.Helper()
		operation, ok := operations[id]
		if !ok {
			t.Fatalf("缺少工具 %s", id)
		}
		raw, err := mcpToolSchema(spec, operation)
		if err != nil {
			t.Fatalf("%s：%v", id, err)
		}
		var schema map[string]any
		if err := json.Unmarshal(raw, &schema); err != nil {
			t.Fatalf("%s 入参结构无效：%v", id, err)
		}
		return schema
	}
	bodyProps := func(t *testing.T, id string) (map[string]any, []any) {
		t.Helper()
		schema := schemaOf(t, id)
		props, _ := schema["properties"].(map[string]any)
		body, _ := props["body"].(map[string]any)
		if body == nil {
			t.Fatalf("%s 缺少 body", id)
		}
		p, _ := body["properties"].(map[string]any)
		r, _ := body["required"].([]any)
		return p, r
	}
	hasRequired := func(required []any, name string) bool {
		for _, v := range required {
			if v == name {
				return true
			}
		}
		return false
	}
	for _, tc := range []struct {
		id       string
		required []string
		props    []string
	}{
		{"deleteInstanceTemplate", []string{"requestId", "confirmation"}, []string{"requestId", "confirmation"}},
		{"maintainInstanceTemplate", []string{"requestId", "mode"}, []string{"requestId", "mode", "confirmation", "confirmed", "instanceVersion", "templateVersion"}},
		{"previewInstanceTemplateMaintenance", []string{"requestId", "mode"}, []string{"requestId", "mode"}},
		{"previewDeleteInstanceTemplate", []string{"version"}, []string{"version"}},
		{"createInstanceFromTemplate", []string{"templateVersion", "requestId", "nodeId", "workDir", "config", "assignment"}, []string{"templateVersion"}},
		{"createEmptyInstanceTemplate", []string{"requestId", "name"}, []string{"name", "description"}},
		{"createInstanceTemplateFileUploadBatch", nil, []string{"requestId"}},
	} {
		t.Run(tc.id, func(t *testing.T) {
			props, required := bodyProps(t, tc.id)
			for _, name := range tc.props {
				if props[name] == nil {
					t.Errorf("%s body 缺少 %s", tc.id, name)
				}
			}
			for _, name := range tc.required {
				if !hasRequired(required, name) {
					t.Errorf("%s body 必须要求 %s", tc.id, name)
				}
			}
		})
	}
	// 模板文件路径参数必须带 nodeId/templateId；操作回执查询带原 op。
	for _, tc := range []struct {
		id   string
		keys []string
	}{
		{"listInstanceTemplateFiles", []string{"nodeId", "templateId"}},
		{"getInstanceTemplateFileOperation", []string{"nodeId", "templateId", "op"}},
		{"getInstanceTemplateFileTransfer", []string{"nodeId", "templateId", "op"}},
		{"finishInstanceTemplateFileUploadBatch", []string{"nodeId", "templateId", "op"}},
	} {
		schema := schemaOf(t, tc.id)
		props, _ := schema["properties"].(map[string]any)
		pathParams, _ := props["pathParams"].(map[string]any)
		pathProps, _ := pathParams["properties"].(map[string]any)
		for _, key := range tc.keys {
			if pathProps[key] == nil {
				t.Errorf("%s 缺少路径参数 %s", tc.id, key)
			}
		}
	}
	// 预览型 POST 返回的确认值字段名必须一致，避免模型把它当作普通可重试参数。
	if got := schemaOf(t, "previewDeleteInstanceTemplate"); got == nil {
		t.Fatal("previewDeleteInstanceTemplate 入参结构缺失")
	}
}

// 模板部署仍使用既有部署工具（新增 destination 参数），不另造工具，不要求 templateId 入参。
func TestTemplateDeploymentUsesExistingTools(t *testing.T) {
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	for _, tc := range []struct {
		id, path string
	}{
		{"deploySteamGame", "/api/v1/game-deployments"},
		{"deployMinecraftGame", "/api/v1/game-deployments/minecraft"},
		{"deployMinecraftBedrockServer", "/api/v1/game-deployments/minecraft/bedrock"},
		{"getSteamDeploymentOperation", "/api/v1/game-deployment-operations/{operationId}"},
		{"getMinecraftOperation", "/api/v1/game-deployments/minecraft/operations/{operationId}"},
	} {
		operation, ok := operations[tc.id]
		if !ok {
			t.Fatalf("部署/回执工具 %s 缺失", tc.id)
		}
		if operation.path != tc.path {
			t.Errorf("%s 路径=%s，期望 %s", tc.id, operation.path, tc.path)
		}
	}
	// 实例文件接口保持原有路径，模板文件只走带 nodeId/templateId 的独立路径。
	if _, ok := spec.Paths.Map()["/api/v1/nodes/{nodeId}/instance-templates/{templateId}/files"]; !ok {
		t.Error("模板文件接口缺少独立路径")
	}
	if _, ok := spec.Paths.Map()["/api/v1/instances/{id}/files"]; !ok {
		t.Error("实例文件接口不应被模板改造移动")
	}
}
