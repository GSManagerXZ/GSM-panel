package main

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestAssistantToolCatalogCoversRegisteredMCPTools(t *testing.T) {
	tools, err := assistantToolDefinitions()
	if err != nil {
		t.Fatal(err)
	}
	catalog := make(map[string]assistant.Tool, len(tools))
	for _, tool := range tools {
		if _, exists := catalog[tool.Name]; exists {
			t.Fatalf("助手工具目录重复：%s", tool.Name)
		}
		catalog[tool.Name] = tool
	}
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	alias, err := assistantVersionAlias(spec)
	if err != nil {
		t.Fatal(err)
	}
	_, registered, err := newMCPServer(&server.Server{Version: "catalog-test"}, gin.New())
	if err != nil {
		t.Fatal(err)
	}
	if len(registered) != len(operations)+2 {
		t.Fatalf("实际 MCP 注册数 %d 与预期 %d 不一致", len(registered), len(operations)+2)
	}
	registeredSet := make(map[string]bool, len(registered))
	for _, name := range registered {
		registeredSet[name] = true
	}
	if len(registeredSet) != len(registered) {
		t.Fatal("实际 MCP 工具名重复")
	}
	for name := range registeredSet {
		if _, ok := catalog[name]; !ok {
			t.Fatalf("助手目录缺少实际 MCP 工具 %s", name)
		}
	}
	for name := range catalog {
		if !registeredSet[name] {
			t.Fatalf("助手目录包含未实际注册的工具 %s", name)
		}
	}

	approvalReads := map[string]bool{
		"readInstanceFileText":         true,
		"readInstanceTemplateFileText": true,
		"getInstanceGameConfigs":       true,
		"getNodePluginConfig":          true,
		"getInstanceLogs":              true,
		"getInstanceTerminalOutput":    true,
		"downloadPanelLog":             true,
		"exportAudit":                  true,
	}
	browserOnly := map[string]bool{
		"createUser":                        true,
		"resetUserPassword":                 true,
		"addNode":                           true,
		"respondSteamAuth":                  true,
		"issueInstanceFileTransfer":         true,
		"issueInstanceTemplateFileTransfer": true,
		"issueMinecraftSaveTransfer":        true,
	}
	for _, name := range []string{"listInstanceFiles", "updateNode", "addSteamAccount", "getInstanceFileTransfer",
		"getInstanceFileOperation", "getMinecraftSaveOperation", "getSteamAuthOperation", "getPanelVersion", alias, mcpGuideTool} {
		if _, ok := catalog[name]; !ok {
			t.Fatalf("目录缺少分类核对工具 %s", name)
		}
	}
	for _, tool := range tools {
		if tool.Title == "" || tool.Description == "" || tool.Method == "" || tool.Path == "" {
			t.Fatalf("工具 %s 元数据不完整：%+v", tool.Name, tool)
		}
		if len(tool.Schema) == 0 || !json.Valid(tool.Schema) {
			t.Fatalf("工具 %s 的入参结构不是有效 JSON", tool.Name)
		}
		if tool.Name == mcpGuideTool {
			if tool.Method != http.MethodGet || tool.Path != "/mcp" {
				t.Fatalf("指南工具元数据错误：%+v", tool)
			}
		} else {
			operation, ok := operations[tool.Name]
			if tool.Name == alias {
				versionOperation := spec.Paths.Find("/api/v1/version")
				operation, ok = operations[versionOperation.Get.OperationID]
			}
			if !ok || tool.Method != operation.method || tool.Path != operation.path || tool.Title != operation.title {
				t.Fatalf("工具 %s 的方法、路由或标题与源操作不一致：%+v", tool.Name, tool)
			}
			approval, browser := assistantToolPolicyFor(tool.Name, tool.Method)
			if tool.Approval != approval || tool.BrowserOnly != browser {
				t.Fatalf("工具 %s 的分类与决策 helper 不一致：%+v", tool.Name, tool)
			}
		}
		wantApproval := tool.Method != http.MethodGet && tool.Name != mcpGuideTool || approvalReads[tool.Name]
		if tool.Approval != wantApproval {
			t.Fatalf("工具 %s 审批分类错误：得到 %v，期望 %v", tool.Name, tool.Approval, wantApproval)
		}
		if tool.BrowserOnly != browserOnly[tool.Name] {
			t.Fatalf("工具 %s 浏览器专属分类错误：得到 %v，期望 %v", tool.Name, tool.BrowserOnly, browserOnly[tool.Name])
		}
		if tool.BrowserOnly && (!tool.Approval || tool.Method == http.MethodGet) {
			t.Fatalf("浏览器专属工具 %s 必须是非 GET 的审批操作：%+v", tool.Name, tool)
		}
	}
	listFiles := catalog["listInstanceFiles"]
	if listFiles.Title != "列出实例工作目录下的文件" || listFiles.Method != http.MethodGet ||
		listFiles.Path != "/api/v1/instances/{id}/files" || listFiles.Approval || listFiles.BrowserOnly {
		t.Fatalf("普通文件目录列表不应误设审批：%+v", listFiles)
	}
	if catalog["updateNode"].BrowserOnly || catalog["addSteamAccount"].BrowserOnly {
		t.Fatal("可省略凭据的更新或仅提交登录名的认证操作不应被标为浏览器专属")
	}
}

func TestAssistantMCPHandlerExactApprovalAndBrowserGate(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := context.Background()
	const password = "catalog-test-pass-1"
	if _, err := db.CreateUser("catalog-admin", password, "admin"); err != nil {
		t.Fatal(err)
	}
	user, token, err := db.Login("catalog-admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := db.InstanceSessionID(ctx, token, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	var key string
	settings, _, err := db.SaveAssistantSettings(ctx, user.ID, sessionID, store.AssistantSettings{
		Protocol: "openai", RequestURL: "https://gateway.example.com/v1", Model: "fixture", ProviderSecret: []byte("sealed-provider"),
	}, func(secret string) []byte {
		key = secret
		return []byte("sealed-mcp")
	}, func([]byte) bool { return false })
	if err != nil || key == "" || settings.Generation == 0 {
		t.Fatalf("准备助手凭据失败：%v", err)
	}
	if err := db.AddNode(ctx, store.Node{ID: "node-a", Name: "节点 A"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	binding := assistant.Binding{
		Owner: assistant.Owner{UserID: user.ID, SessionID: sessionID}, Generation: settings.Generation, Key: key, RequesterIP: "127.0.0.1",
	}
	var readHits, writeHits, powerHits, browserHits, configHits atomic.Int32
	router := gin.New()
	router.GET("/api/v1/instances", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"nodeId": c.Query("nodeId")})
	})
	router.GET("/api/v1/instances/:id/files", func(c *gin.Context) {
		readHits.Add(1)
		c.JSON(http.StatusOK, gin.H{"items": []any{}, "instanceId": c.Param("id")})
	})
	router.GET("/api/v1/instances/:id/files/text", func(c *gin.Context) {
		readHits.Add(1)
		c.JSON(http.StatusOK, gin.H{"text": "server.properties 原文"})
	})
	router.POST("/api/v1/instances/power", func(c *gin.Context) {
		writeHits.Add(1)
		c.JSON(http.StatusAccepted, gin.H{"id": "batch-1"})
	})
	router.POST("/api/v1/instances/:id/power", func(c *gin.Context) {
		powerHits.Add(1)
		c.JSON(http.StatusAccepted, gin.H{"id": "op-1", "instanceId": c.Param("id"), "action": "forceStop", "status": "pending"})
	})
	router.POST("/api/v1/users", func(c *gin.Context) {
		browserHits.Add(1)
		c.JSON(http.StatusCreated, gin.H{"id": 1})
	})
	router.POST("/api/v1/instances/:id/game-configs/:fileId", func(c *gin.Context) {
		configHits.Add(1)
		c.JSON(http.StatusOK, gin.H{"status": "saved"})
	})
	app := &server.Server{Store: db}
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	call := func(id, args string, approved *assistant.ToolApproval, power *assistant.PowerApproval) *mcp.CallToolResult {
		t.Helper()
		operation, ok := operations[id]
		if !ok {
			t.Fatalf("缺少实际操作 %s", id)
		}
		request := &mcp.CallToolRequest{
			Params: &mcp.CallToolParamsRaw{Name: id, Arguments: json.RawMessage(args)},
			Extra: &mcp.RequestExtra{Header: http.Header{
				"Authorization": {"Bearer " + binding.Key},
			}},
		}
		local := binding
		local.Approved = approved
		callCtx := context.WithValue(ctx, assistantMCPContextKey{}, assistantMCPContext{binding: local, power: power})
		result, err := mcpAPIHandler(app, router, operation)(callCtx, request)
		if err != nil || result == nil {
			t.Fatalf("工具 %s 调用异常：%v", id, err)
		}
		return result
	}
	status := func(result *mcp.CallToolResult) mcpAPIResult {
		t.Helper()
		out, ok := result.StructuredContent.(mcpAPIResult)
		if !ok {
			t.Fatalf("未取得结构化回执：%#v", result.StructuredContent)
		}
		return out
	}
	rejected := func(result *mcp.CallToolResult) {
		t.Helper()
		if out := status(result); !result.IsError || out.HTTPStatus != http.StatusForbidden {
			t.Fatalf("应被助手审批门拒绝：%+v", result)
		}
	}

	const listArgs = `{"pathParams":{"id":"panel-1"}}`
	if result := call("listInstanceFiles", listArgs, nil, nil); result.IsError || status(result).HTTPStatus != http.StatusOK {
		t.Fatalf("普通文件列表不应需要审批：%+v", result)
	}
	if readHits.Load() != 1 {
		t.Fatal("普通文件列表未到达原路由")
	}

	const textArgs = `{"pathParams":{"id":"panel-1"},"query":{"path":"server.properties"}}`
	rejected(call("readInstanceFileText", textArgs, nil, nil))
	rejected(call("readInstanceFileText", textArgs, &assistant.ToolApproval{Name: "listInstanceFiles", Arguments: json.RawMessage(textArgs)}, nil))
	rejected(call("readInstanceFileText", textArgs, &assistant.ToolApproval{Name: "readInstanceFileText",
		Arguments: json.RawMessage(`{"pathParams":{"id":"panel-1"},"query":{"path":"other.properties"}}`)}, nil))
	if readHits.Load() != 1 {
		t.Fatal("敏感读取在审批通过前到达了原路由")
	}
	textApproval := &assistant.ToolApproval{Name: "readInstanceFileText",
		Arguments: json.RawMessage(`{ "pathParams": { "id": "panel-1" }, "query": { "path": "server.properties" } }`)}
	if result := call("readInstanceFileText", textArgs, textApproval, nil); result.IsError || status(result).HTTPStatus != http.StatusOK ||
		!strings.Contains(string(status(result).Body), "server.properties 原文") {
		t.Fatalf("精确批准后应读取原回执：%+v", result)
	}
	if readHits.Load() != 2 {
		t.Fatal("批准后的敏感读取未到达原路由")
	}

	const batchArgs = `{"body":{"items":[{"instanceId":"panel-1","action":"restart"}]}}`
	rejected(call("actOnInstancePowerBatch", batchArgs, nil, nil))
	rejected(call("actOnInstancePowerBatch", batchArgs, &assistant.ToolApproval{Name: "actOnInstancePowerBatch",
		Arguments: json.RawMessage(`{"body":{"items":[{"instanceId":"panel-1","action":"start"}]}}`)}, nil))
	if writeHits.Load() != 0 {
		t.Fatal("未审批的批量写入到达了原路由")
	}
	batchApproval := &assistant.ToolApproval{Name: "actOnInstancePowerBatch", Arguments: json.RawMessage(batchArgs)}
	if result := call("actOnInstancePowerBatch", batchArgs, batchApproval, nil); result.IsError || status(result).HTTPStatus != http.StatusAccepted {
		t.Fatalf("精确批准后应提交批量写入：%+v", result)
	}
	if writeHits.Load() != 1 {
		t.Fatal("批量写入未按精确审批提交一次")
	}

	const userArgs = `{"body":{"username":"new-user","password":"new-user-pass-123","role":"user"}}`
	userApproval := &assistant.ToolApproval{Name: "createUser", Arguments: json.RawMessage(userArgs)}
	rejected(call("createUser", userArgs, userApproval, nil))
	if browserHits.Load() != 0 {
		t.Fatal("浏览器专属的凭据操作即使带批准也到达了原路由")
	}
	const transferArgs = `{"pathParams":{"id":"panel-1"},"body":{"direction":"download","path":"world.zip"}}`
	rejected(call("issueInstanceFileTransfer", transferArgs, &assistant.ToolApproval{Name: "issueInstanceFileTransfer", Arguments: json.RawMessage(transferArgs)}, nil))

	const powerArgs = `{"pathParams":{"id":"panel-1"},"body":{"action":"forceStop"}}`
	powerApproval := &assistant.ToolApproval{Name: "actOnInstancePower", Arguments: json.RawMessage(powerArgs)}
	matchingPower := &assistant.PowerApproval{InstanceID: "panel-1", Action: "forceStop"}
	rejected(call("actOnInstancePower", powerArgs, powerApproval, nil))
	rejected(call("actOnInstancePower", powerArgs, powerApproval, &assistant.PowerApproval{InstanceID: "panel-1", Action: "stop"}))
	rejected(call("actOnInstancePower", powerArgs, nil, matchingPower))
	if powerHits.Load() != 0 {
		t.Fatal("未同时满足通用审批和电源实例/动作绑定的请求到达了原路由")
	}
	if result := call("actOnInstancePower", powerArgs, powerApproval, matchingPower); result.IsError || status(result).HTTPStatus != http.StatusAccepted {
		t.Fatalf("强停精确审批后应提交原电源操作：%+v", result)
	}
	if powerHits.Load() != 1 {
		t.Fatal("强停未按精确审批提交一次")
	}

	result := call("listInstances", `{"query":{}}`, nil, nil)
	if result.IsError || status(result).HTTPStatus != http.StatusOK || !strings.Contains(string(status(result).Body), `"nodeId":"node-a"`) {
		t.Fatalf("单节点 listInstances 应保留 nodeId 绑定：%+v", result)
	}

	var nestedHits atomic.Int32
	bridge := assistantMCPBridge(db, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nestedHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"指南正文"}]}}`))
	}))
	if out := bridge(ctx, binding, "createUser", json.RawMessage(userArgs), nil); out.HTTPStatus != http.StatusForbidden || nestedHits.Load() != 0 {
		t.Fatalf("桥未拒绝浏览器专属凭据操作：%+v，内层命中 %d", out, nestedHits.Load())
	}
	if out := bridge(ctx, binding, "unknownTool", json.RawMessage(`{}`), nil); out.HTTPStatus != http.StatusForbidden || nestedHits.Load() != 0 {
		t.Fatalf("桥未拒绝目录外工具：%+v，内层命中 %d", out, nestedHits.Load())
	}
	if out := bridge(ctx, binding, mcpGuideTool, json.RawMessage(`{}`), nil); out.HTTPStatus != http.StatusOK || out.Text != "指南正文" {
		t.Fatalf("桥未正确返回使用指南：%+v", out)
	}
	aliasBridge := assistantMCPBridge(db, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"version":"v-test"},"content":[{"type":"text","text":"{\"version\":\"v-test\"}"}]}}`))
	}))
	alias, err := assistantVersionAlias(spec)
	if err != nil {
		t.Fatal(err)
	}
	if out := aliasBridge(ctx, binding, alias, json.RawMessage(`{}`), nil); out.HTTPStatus != http.StatusOK || string(out.Body) != `{"version":"v-test"}` {
		t.Fatalf("桥未正确归一版本兼容别名：%+v", out)
	}

	const configArgs = `{ "pathParams": { "id": "panel-1", "fileId": "server.properties" }, "query": { "note": "<a&b>" }, "body": { "text": "say <hello> & 再见", "version": 1 } }`
	configApproval := &assistant.ToolApproval{Name: "saveInstanceGameConfig", Arguments: json.RawMessage(configArgs)}
	approvedBinding := binding
	approvedBinding.Approved = configApproval
	wireBridge := assistantMCPBridge(db, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.Method != "tools/call" {
			http.Error(w, "无效 JSON-RPC 请求", http.StatusBadRequest)
			return
		}
		operation, ok := operations[payload.Params.Name]
		if !ok {
			http.Error(w, "工具不存在", http.StatusBadRequest)
			return
		}
		result, err := mcpAPIHandler(app, router, operation)(r.Context(), &mcp.CallToolRequest{
			Params: &mcp.CallToolParamsRaw{Name: payload.Params.Name, Arguments: payload.Params.Arguments},
			Extra:  &mcp.RequestExtra{Header: r.Header.Clone()},
		})
		if err != nil {
			http.Error(w, "工具处理失败", http.StatusInternalServerError)
			return
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			t.Errorf("序列化夹具 MCP 回执失败：%v", err)
			http.Error(w, "回执编码失败", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		response := append([]byte(`{"jsonrpc":"2.0","id":`), payload.ID...)
		response = append(response, []byte(`,"result":`)...)
		response = append(response, encoded...)
		response = append(response, '}')
		_, _ = w.Write(response)
	}))
	if out := wireBridge(ctx, approvedBinding, "saveInstanceGameConfig", json.RawMessage(configArgs), nil); out.HTTPStatus != http.StatusOK || configHits.Load() != 1 {
		t.Fatalf("含空白及 HTML 转义字符的原参数经桥传输后应仍匹配批准：%+v，命中 %d", out, configHits.Load())
	}
}
