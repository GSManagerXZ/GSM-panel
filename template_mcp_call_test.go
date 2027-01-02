package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type templateMCPResponse struct {
	Result struct {
		IsError    bool            `json:"isError"`
		Structured json.RawMessage `json:"structuredContent"`
		Content    []struct {
			Text string `json:"text"`
		} `json:"content"`
	} `json:"result"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

type mcpInstanceOptionsWire struct {
	instances.Gateway
	images map[string][]string
}

func (w mcpInstanceOptionsWire) Capabilities(_ context.Context, node string) (instancewire.Caps, error) {
	return instancewire.Caps{OS: "linux", Modes: []string{"docker"}, Images: w.images[node]}, nil
}

// 隔离的真实 MCP 入口：临时数据库、模拟节点只读选项、不启动服务，验证工具经同一 API Key
// 认证与 REST 路由到达同一业务 handler；多节点空库按缺失对象返回 404，单节点模式按业务限制返回 409，
// 普通用户在任何模式先被超级管理角色门拒绝。不替负责人做真实节点集成验收。
func TestTemplateMCPCallsReachSameHandlersAndEnforceAdminAndMode(t *testing.T) {
	gin.SetMode(gin.TestMode)
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = data.Close() })
	const password = "correct horse battery staple"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	admin, session, err := data.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminKey, err := data.CreateAPIKey(admin.ID, session, "template-admin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateUser("ordinary", password, "user"); err != nil {
		t.Fatal(err)
	}
	ordinary, ordinarySession, err := data.Login("ordinary", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ordinaryKey, err := data.CreateAPIKey(ordinary.ID, ordinarySession, "template-user")
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	// 仅给节点选项提供夹具，不连接节点或执行其后台步骤。
	wire := mcpInstanceOptionsWire{images: map[string][]string{"node-a": {"docker.io/library/ubuntu:22.04"}, "node-b": {"ghcr.io/example/game:latest"}}}
	app := &server.Server{Store: data, Instances: instances.New(data, wire, nil, logger), Version: "template-mcp-test", WebReady: true, Logger: logger}
	router, err := newPanelRouter(app, fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mcpServer, tools, err := newMCPServer(app, router)
	if err != nil {
		t.Fatal(err)
	}
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return mcpServer }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	protected := apiKeyHandler(app, handler)
	for _, name := range []string{"listInstanceTemplates", "getInstanceTemplate", "createInstanceFromTemplate", "previewInstanceTemplateMaintenance", "maintainInstanceTemplate", "deleteInstanceTemplate", "listInstanceTemplateFiles", "readInstanceTemplateFileText", "submitInstanceTemplateFileOperation", "getInstanceTemplateFileOperation", "getInstanceTemplateFileTransfer"} {
		if !slices.Contains(tools, name) {
			t.Fatalf("模板工具未注册：%s", name)
		}
	}
	for _, name := range []string{"downloadInstanceTemplateFileViaPanel", "uploadInstanceTemplateFileViaPanel"} {
		if slices.Contains(tools, name) {
			t.Fatalf("文件字节代理不应注册为 MCP 工具：%s", name)
		}
	}

	call := func(t *testing.T, key, tool string, args any) (templateMCPResponse, mcpAPIResult) {
		t.Helper()
		payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": tool, "arguments": args}})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(payload))
		request.Header.Set("Authorization", "Bearer "+key)
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		request.Header.Set("MCP-Protocol-Version", "2025-06-18")
		recorder := httptest.NewRecorder()
		protected.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("MCP HTTP %d：%s", recorder.Code, recorder.Body.String())
		}
		var response templateMCPResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			t.Fatalf("MCP 响应不是 JSON：%v，%s", err, recorder.Body.String())
		}
		if response.Error != nil {
			t.Fatalf("MCP 协议错误：%s", response.Error.Message)
		}
		var out mcpAPIResult
		if len(response.Result.Structured) > 0 && string(response.Result.Structured) != "null" {
			if err := json.Unmarshal(response.Result.Structured, &out); err != nil {
				t.Fatalf("structuredContent 不是预期结构：%v，%s", err, response.Result.Structured)
			}
		}
		return response, out
	}
	status := func(t *testing.T, response templateMCPResponse, out mcpAPIResult, want int) {
		t.Helper()
		if out.HTTPStatus != want {
			t.Fatalf("httpStatus=%d，期望 %d；MCP 结果=%+v", out.HTTPStatus, want, response)
		}
	}
	checkImageOptions := func(node string) {
		t.Helper()
		args := map[string]any{"pathParams": map[string]any{"nodeId": node}}
		response, out := call(t, adminKey.Key, "getNodeInstanceOptions", args)
		status(t, response, out, http.StatusOK)
		var options instances.OptionsView
		if err := json.Unmarshal(out.Body, &options); err != nil || options.NodeID != node || !slices.Equal(options.Images, wire.images[node]) {
			t.Fatalf("镜像选项必须来自请求节点：%+v %v", options, err)
		}
		response, out = call(t, ordinaryKey.Key, "getNodeInstanceOptions", args)
		status(t, response, out, http.StatusForbidden)
	}

	const opID = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const templateID = "11111111-2222-4333-8444-555555555555"
	const node = "node-a"

	// 多节点空库（0 节点仍属正式多节点）：超级管理到达 handler + 业务服务，缺失节点按 404 返回。
	response, out := call(t, adminKey.Key, "listInstanceTemplates", map[string]any{"pathParams": map[string]any{"nodeId": node}})
	status(t, response, out, http.StatusNotFound)
	// 普通用户同一工具、同一节点先被角色门拒绝。
	response, out = call(t, ordinaryKey.Key, "listInstanceTemplates", map[string]any{"pathParams": map[string]any{"nodeId": node}})
	status(t, response, out, http.StatusForbidden)
	if response.Result.IsError != true {
		t.Fatal("普通用户被拒绝应标记 IsError")
	}
	// 缺失路径参数在 MCP 分发阶段拒绝，不进入 handler。
	response, _ = call(t, adminKey.Key, "listInstanceTemplates", map[string]any{})
	if !response.Result.IsError || len(response.Result.Content) == 0 || !bytes.Contains([]byte(response.Result.Content[0].Text), []byte("缺少有效路径参数")) {
		t.Fatalf("缺少 pathParams 应由 MCP 分发拒绝：%+v", response)
	}
	// 从模板创建实例：DTO 字段完整，多节点空库按模板不存在返回 404（未派发任何任务）。
	response, out = call(t, adminKey.Key, "createInstanceFromTemplate", map[string]any{
		"pathParams": map[string]any{"nodeId": node, "templateId": templateID},
		"body": map[string]any{"requestId": opID, "nodeId": node, "name": "新实例", "mode": "native", "workDir": "/srv/new-instance",
			"createDirectory": true, "config": map[string]any{"mode": "native"}, "assignment": map[string]any{"memberIds": []any{}}, "templateVersion": 1},
	})
	status(t, response, out, http.StatusNotFound)
	response, out = call(t, ordinaryKey.Key, "createInstanceFromTemplate", map[string]any{
		"pathParams": map[string]any{"nodeId": node, "templateId": templateID},
		"body": map[string]any{"requestId": opID, "nodeId": node, "name": "新实例", "mode": "native", "workDir": "/srv/new-instance",
			"createDirectory": true, "config": map[string]any{"mode": "native"}, "assignment": map[string]any{"memberIds": []any{}}, "templateVersion": 1},
	})
	status(t, response, out, http.StatusForbidden)
	// 原号查证沿用既有 getInstanceOperation：未知/无权编号只返回不存在，不换成新操作、不泄露步骤。
	response, out = call(t, adminKey.Key, "getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": opID}})
	status(t, response, out, http.StatusNotFound)
	response, out = call(t, ordinaryKey.Key, "getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": opID}})
	status(t, response, out, http.StatusNotFound)

	// 登记一台节点即正式单节点（未显式固定多节点）：模板业务必须在服务端拒绝。
	if err := data.AddNode(t.Context(), store.Node{ID: node, Name: "节点 A"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	checkImageOptions(node)
	response, out = call(t, adminKey.Key, "listInstanceTemplates", map[string]any{"pathParams": map[string]any{"nodeId": node}})
	status(t, response, out, http.StatusConflict)
	if len(out.Body) == 0 {
		t.Fatal("单节点模式拒绝应返回可见原因")
	}
	const steamOpID = "990d06fd-9245-45fd-980f-84d2668bcf13"
	const steamTemplateID = "22001100-2222-4333-8444-555555555555"
	steamArgs := map[string]any{"pathParams": map[string]any{"nodeId": node, "templateId": steamTemplateID}, "body": map[string]any{"requestId": steamOpID, "version": 1}}
	response, out = call(t, adminKey.Key, "updateInstanceTemplateSteam", steamArgs)
	status(t, response, out, http.StatusConflict)
	response, out = call(t, ordinaryKey.Key, "updateInstanceTemplateSteam", steamArgs)
	status(t, response, out, http.StatusForbidden)
	response, out = call(t, adminKey.Key, "createEmptyInstanceTemplate", map[string]any{
		"pathParams": map[string]any{"nodeId": node}, "body": map[string]any{"requestId": opID, "name": "空模板"},
	})
	status(t, response, out, http.StatusConflict)
	response, out = call(t, adminKey.Key, "previewDeleteInstanceTemplate", map[string]any{
		"pathParams": map[string]any{"nodeId": node, "templateId": templateID}, "body": map[string]any{"version": 1},
	})
	status(t, response, out, http.StatusConflict)
	// 单节点下普通用户仍在角色门被拒，不进入业务服务。
	response, out = call(t, ordinaryKey.Key, "listInstanceTemplates", map[string]any{"pathParams": map[string]any{"nodeId": node}})
	status(t, response, out, http.StatusForbidden)
	// 实际经 MCP 受理更新预览与无预览重装；不运行后台节点步骤。
	ctx := t.Context()
	if _, _, err := data.SetPanelNodeMode(ctx, store.MultiNode); err != nil {
		t.Fatal(err)
	}
	if err := data.AddNode(ctx, store.Node{ID: "node-b", Name: "节点 B"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	checkImageOptions(node)
	checkImageOptions("node-b")
	n, err := data.Node(ctx, node)
	if err != nil {
		t.Fatal(err)
	}
	steamDir := instances.Directory{Path: "/srv/steam-template", Binding: map[string]any{"generation": "root", "proof": map[string]any{"identity": "directory", "birth": "birth"}}}
	steamData, err := json.Marshal(map[string]any{"Directory": steamDir, "Source": map[string]any{"kind": "steam"}})
	if err != nil {
		t.Fatal(err)
	}
	steamDeploy, err := json.Marshal(map[string]any{"operationId": steamTemplateID, "phase": "succeeded", "action": "install", "nodeId": node,
		"SteamRegistration": n.Registration, "Provider": instancewire.Native, "Platform": "linux", "Directory": steamDir.Path, "AppID": "258550", "MarketID": "steam:Rust",
		"Template": map[string]any{"ID": steamTemplateID, "Directory": steamDir}})
	if err != nil {
		t.Fatal(err)
	}
	steamRow := store.SteamRow{ID: steamTemplateID, NodeID: node, OwnerID: admin.ID, Status: "pending", Revision: 1, Registration: n.Registration, Data: steamDeploy}
	if err := data.InsertSteamOperation(ctx, steamRow, nil, store.MultiNode); err != nil {
		t.Fatal(err)
	}
	steamTemplate := store.InstanceTemplateRow{ID: steamTemplateID, NodeID: node, Registration: n.Registration, Name: "Steam 模板", WorkDir: steamDir.Path,
		Status: "ready", Version: 1, UpdatedAt: time.Now(), Data: steamData}
	if err := data.FinishTemplateDeployment(ctx, steamRow, steamTemplate); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		response, out = call(t, adminKey.Key, "updateInstanceTemplateSteam", steamArgs)
		status(t, response, out, http.StatusAccepted)
		var got instances.OperationView
		if err := json.Unmarshal(out.Body, &got); err != nil || got.ID != steamOpID || got.TemplateID != steamTemplateID || got.InstanceID != "" || got.Status != "pending" {
			t.Fatalf("Steam 模板更新保留原操作号和模板 ID：%+v %v", got, err)
		}
	}
	response, out = call(t, adminKey.Key, "getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": steamOpID}})
	status(t, response, out, http.StatusOK)
	const instance = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	const seed = "11001100-2222-4333-8444-555555555555"
	const reinstall = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	registration := store.InstanceTemplateOperationRow{ID: seed, NodeID: node, InstanceID: instance, Registration: n.Registration, TemplateID: templateID}
	if err := data.ReserveInstanceTemplateOperation(ctx, registration, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), nil, nil }); err != nil {
		t.Fatal(err)
	}
	row := store.InstanceTemplateRow{ID: templateID, NodeID: node, Registration: n.Registration, Name: "模板", WorkDir: "/srv/template", Status: "ready", Version: 2, UpdatedAt: time.Now(), Data: []byte(`{}`)}
	r := instances.Record{ID: instance, NodeID: node, RemoteID: instance, Name: "实例", Provider: "process.native", Version: 3}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: registration, Status: "completed", Data: []byte(`{}`),
		Publish: &row, Instance: store.PortTarget{ID: instance, Node: node, Remote: r.RemoteID, Provider: r.Provider}, InstanceData: raw}); err != nil {
		t.Fatal(err)
	}
	path := map[string]any{"id": instance}
	preview := map[string]any{"requestId": opID, "mode": "update"}
	for range 2 {
		response, out = call(t, adminKey.Key, "previewInstanceTemplateMaintenance", map[string]any{"pathParams": path, "body": preview})
		status(t, response, out, http.StatusAccepted)
		var got instances.OperationView
		if err := json.Unmarshal(out.Body, &got); err != nil || got.ID != opID || got.Status != "pending" || got.TemplatePreview != nil {
			t.Fatalf("必须回同一个原预览任务，不虚报预览已完成：%+v %v", got, err)
		}
	}
	response, out = call(t, adminKey.Key, "getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": opID}})
	status(t, response, out, http.StatusOK)
	preview["mode"] = "reinstall"
	response, _ = call(t, adminKey.Key, "previewInstanceTemplateMaintenance", map[string]any{"pathParams": path, "body": preview})
	if !response.Result.IsError {
		t.Fatal("重装不提供影响预览")
	}
	body := map[string]any{"requestId": reinstall, "mode": "reinstall", "instanceVersion": 3, "templateVersion": 2}
	response, out = call(t, adminKey.Key, "maintainInstanceTemplate", map[string]any{"pathParams": path, "body": body})
	status(t, response, out, http.StatusBadRequest)
	body["confirmed"] = true
	response, out = call(t, adminKey.Key, "maintainInstanceTemplate", map[string]any{"pathParams": path, "body": body})
	status(t, response, out, http.StatusAccepted)
}
