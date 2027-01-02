package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type fileBatchMCPWire struct {
	instances.Gateway
	t                                 *testing.T
	node, directory, preview, execute string
	executions, lookups               int
}

func (w *fileBatchMCPWire) Get(_ context.Context, node, _, remote string) (instancewire.Snapshot, error) {
	if node != w.node {
		w.t.Fatal("串到其他节点", node)
	}
	return instancewire.Snapshot{ID: remote, Config: map[string]any{"cwd": w.directory}}, nil
}

func (w *fileBatchMCPWire) Call(_ context.Context, node, _, action, key string, in map[string]any) (map[string]any, error) {
	if node != w.node {
		w.t.Fatal("串到其他节点", node)
	}
	switch action {
	case "file.instanceCapabilities":
		return map[string]any{"version": float64(1), "batchVersion": float64(1), "os": "linux", "nodeId": node, "generation": "batch"}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": map[string]any{"hostPath": w.directory, "filePath": "/sandbox", "generation": "batch", "canRemove": false, "proof": map[string]any{"identity": "sandbox-dir", "birth": "known"}}}, nil
	case "file.instance":
		if in["operation"] == "list" {
			return map[string]any{"entries": []any{}}, nil
		}
		if in["operation"] != "batch" || in["action"] != "move" || len(in["items"].([]any)) != 2 {
			w.t.Fatal(in)
		}
		if key == w.preview && in["preview"] == true && in["decisions"] == nil {
			return map[string]any{"taskId": "preview-task"}, nil
		}
		if key == w.execute && in["preview"] == nil && len(in["decisions"].([]any)) == 1 {
			w.executions++
			return nil, status.Error(codes.Unavailable, "模拟受理后丢失回执")
		}
	}
	w.t.Fatal(action, key, in)
	return nil, nil
}

func (w *fileBatchMCPWire) Task(_ context.Context, node, plugin, action, request, task string) (instancewire.TaskResult, error) {
	if node != w.node || plugin != instancewire.Files || action != "file.instance.task" {
		w.t.Fatal(node, plugin, action)
	}
	if request == w.preview && task == "preview-task" {
		return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: map[string]any{
			"conflicts": []any{map[string]any{"index": float64(0), "path": "dest/a", "revision": "original", "canReplace": true}}, "results": []any{},
		}}, nil
	}
	if request != w.execute || task != "" {
		w.t.Fatal(request, task)
	}
	w.lookups++
	return instancewire.TaskResult{State: "succeeded", TaskID: "execute-task", Result: map[string]any{
		"results": []any{
			map[string]any{"index": float64(0), "status": "failed", "message": "目标已变化：/private"},
			map[string]any{"index": float64(1), "status": "completed"},
		},
	}}, nil
}

func TestMCPToolSchemasDescribeTheirOwnInputs(t *testing.T) {
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operations := mcpOperations(spec)
	for _, id := range []string{"changeOwnPassword", "revokeOwnSessions", "setPageBackground"} {
		if _, ok := operations[id]; ok {
			t.Errorf("%s 属于本人浏览器会话或界面偏好操作，不应注册为 MCP 工具", id)
		}
	}
	schemaOf := func(t *testing.T, id string) map[string]any {
		t.Helper()
		raw, err := mcpToolSchema(spec, operations[id])
		if err != nil {
			t.Fatalf("%s：%v", id, err)
		}
		var schema map[string]any
		if err := json.Unmarshal(raw, &schema); err != nil {
			t.Fatalf("%s：入参结构不是合法 JSON：%v", id, err)
		}
		return schema
	}
	property := func(t *testing.T, node map[string]any, key string) map[string]any {
		t.Helper()
		value, ok := node[key].(map[string]any)
		if !ok {
			t.Fatalf("结构缺少对象字段 %s：%v", key, node[key])
		}
		return value
	}
	// member 判断 JSON 数组里是否有某个字符串成员。
	member := func(values any, want string) bool {
		items, _ := values.([]any)
		return slices.ContainsFunc(items, func(value any) bool { return value == want })
	}

	total := 0
	for id, operation := range operations {
		raw, err := mcpToolSchema(spec, operation)
		if err != nil {
			t.Fatalf("%s：%v", id, err)
		}
		total += len(raw)
		if strings.Contains(string(raw), `"$ref"`) {
			t.Errorf("%s 的入参结构仍有未展开的引用", id)
		}
		var schema any
		if err := json.Unmarshal(raw, &schema); err != nil {
			t.Fatalf("%s：%v", id, err)
		}
		if keyword, found := readOnlyKeyword(schema); found {
			t.Errorf("%s 的入参结构把只读字段 %q 当作了入参", id, keyword)
		}
	}
	t.Logf("%d 个工具的入参结构合计 %d 字节", len(operations), total)
	// 176 KiB：HEAD 60f899f 的 169 个既有工具（含全部实例文件/部署参数说明）已约 138 KiB，原 128 KiB 门限不足；
	// 实例模板新增 19 个工具后约 161 KiB（不含操作说明正文）。保留明确上限，不用删减有效参数说明来压体积。
	if total > 176<<10 {
		t.Fatalf("入参结构合计 %d 字节，超过给调用方保留上下文的上限（176 KiB）", total)
	}

	for _, name := range []string{"getInstanceLogs", "getInstanceTerminalOutput"} {
		logs := schemaOf(t, name)
		path := property(t, property(t, logs, "properties"), "pathParams")
		if fmt.Sprint(path["required"]) != "[id]" || fmt.Sprint(logs["required"]) != "[pathParams]" {
			t.Fatalf("输出工具的路径参数应只有必填的 id：%v", logs)
		}
		query := property(t, property(t, logs, "properties"), "query")
		for _, name := range []string{"runId", "afterSeq"} {
			if _, ok := property(t, query, "properties")[name]; !ok {
				t.Fatalf("输出工具缺少已声明的查询参数 %s：%v", name, query)
			}
		}
		if _, ok := property(t, logs, "properties")["body"]; ok {
			t.Fatal("没有请求体的操作不应列出 body")
		}
		if _, ok := query["required"]; ok {
			t.Fatalf("没有必填查询参数的操作不应把 query 标为必填：%v", query)
		}

	}
	reconcile := schemaOf(t, "reconcileInstanceEdit")
	reconcileFields := property(t, reconcile, "properties")
	if fmt.Sprint(property(t, reconcileFields, "pathParams")["required"]) != "[op]" || reconcileFields["body"] != nil {
		t.Fatal("保存核对只能接受原操作编号", reconcile)
	}
	for _, tc := range []struct{ tool, path, body string }{
		{"setInstanceGamePreset", "[id]", "[version gamePresetId]"},
		{"getInstanceGameConfigs", "[id]", ""},
		{"saveInstanceGameConfig", "[id fileId]", "[requestId presetId presetRevision scopeVersion revision]"},
	} {
		fields := property(t, schemaOf(t, tc.tool), "properties")
		if fmt.Sprint(property(t, fields, "pathParams")["required"]) != tc.path ||
			(tc.body == "" && fields["body"] != nil) || (tc.body != "" && fmt.Sprint(property(t, fields, "body")["required"]) != tc.body) {
			t.Fatal(tc.tool, fields)
		}
	}
	command := schemaOf(t, "sendInstanceConsoleCommand")
	fields := property(t, command, "properties")
	input := property(t, fields, "body")
	if fmt.Sprint(property(t, fields, "pathParams")["required"]) != "[id]" || !member(command["required"], "body") || fmt.Sprint(input["required"]) != "[text]" || input["additionalProperties"] != false {
		t.Fatal(command)
	}
	for _, key := range []string{"text", "runId", "requestId"} {
		if property(t, property(t, input, "properties"), key)["type"] != "string" {
			t.Fatal(input)
		}
	}
	catalog := schemaOf(t, "getSteamDeploymentCatalog")
	if fmt.Sprint(catalog["required"]) != "[query]" {
		t.Fatalf("getSteamDeploymentCatalog 存在必填查询参数时顶层 required 应只含 query：%v", catalog["required"])
	}
	catalogQuery := property(t, property(t, catalog, "properties"), "query")
	if !member(catalogQuery["required"], "nodeId") {
		t.Fatalf("getSteamDeploymentCatalog 的 query.required 应包含 nodeId：%v", catalogQuery["required"])
	}
	if search := property(t, property(t, catalogQuery, "properties"), "search"); search["type"] != "string" || search["maxLength"] != float64(100) || member(catalogQuery["required"], "search") {
		t.Fatal("公共 MCP 的游戏关键词必须可选并有长度上限", search)
	}
	maintenance := property(t, property(t, schemaOf(t, "maintainSteamGame"), "properties"), "body")
	if reset := property(t, property(t, maintenance, "properties"), "deleteAppManifest"); reset["type"] != "boolean" || member(maintenance["required"], "deleteAppManifest") {
		t.Fatal("删除游戏安装清单只能是默认关闭的可选布尔值", reset)
	}
	for tool, container := range map[string]string{"getSteamDeploymentCatalog": "query", "getSteamBranches": "query", "probeSteamDeployment": "body", "deploySteamGame": "body", "addSteamAccount": "body"} {
		group := property(t, property(t, schemaOf(t, tool), "properties"), container)
		runtime := property(t, property(t, group, "properties"), "runtime")
		if runtime["type"] != "string" || fmt.Sprint(runtime["enum"]) != "[native]" || member(group["required"], "runtime") {
			t.Fatal(tool, "仅可显式选择 Linux 原生，不改变旧调用", runtime)
		}
	}

	deleteAccount := schemaOf(t, "deleteSteamAccount")
	if fmt.Sprint(deleteAccount["required"]) != "[pathParams query]" {
		t.Fatalf("deleteSteamAccount 的顶层 required 应包含 pathParams 与 query：%v", deleteAccount["required"])
	}
	deleteQuery := property(t, property(t, deleteAccount, "properties"), "query")
	if !member(deleteQuery["required"], "requestId") {
		t.Fatalf("deleteSteamAccount 的 query.required 应包含 requestId：%v", deleteQuery["required"])
	}

	readFile := schemaOf(t, "readInstanceFileText")
	if fmt.Sprint(readFile["required"]) != "[pathParams query]" {
		t.Fatalf("readInstanceFileText 的顶层 required 应包含 pathParams 与 query：%v", readFile["required"])
	}
	readQuery := property(t, property(t, readFile, "properties"), "query")
	for _, name := range []string{"path", "scopeVersion"} {
		if !member(readQuery["required"], name) {
			t.Fatalf("readInstanceFileText 的 query.required 应包含 %s：%v", name, readQuery["required"])
		}
	}

	deploy := schemaOf(t, "deploySteamGame")
	body := property(t, property(t, deploy, "properties"), "body")
	for _, name := range []string{"requestId", "nodeId", "marketGameId", "name"} {
		if !member(body["required"], name) {
			t.Fatalf("deploySteamGame 的 body 应要求 %s：%v", name, body["required"])
		}
	}
	if member(body["required"], "directory") {
		t.Fatalf("deploySteamGame 的目录仅实例目的地必填，不应恒为必填：%v", body["required"])
	}
	if !member(deploy["required"], "body") {
		t.Fatalf("请求体必填的操作应在顶层要求 body：%v", deploy["required"])
	}
	steamFields := property(t, body, "properties")
	if destination := property(t, steamFields, "destination"); fmt.Sprint(destination["enum"]) != "[instance template]" || member(body["required"], "destination") {
		t.Fatalf("deploySteamGame 应支持可选目的地 instance|template：%v", destination)
	}
	if directory := property(t, steamFields, "directory"); directory["type"] != "string" || member(body["required"], "directory") {
		t.Fatalf("deploySteamGame 的 directory 应在实例目的地时由调用方提交，模板目的地不传：%v", directory)
	}
	launch := property(t, steamFields, "startCommand")
	if member(body["required"], "startCommand") || !strings.Contains(fmt.Sprint(launch["description"]), "交互命令行") {
		t.Fatalf("Steam 启动命令应保持可选，且说明命令行回退：%v", launch)
	}
	login := property(t, steamFields, "login")
	if fmt.Sprint(property(t, property(t, login, "properties"), "mode")["enum"]) != "[anonymous account]" {
		t.Fatalf("deploySteamGame 的 login.mode 应保留枚举：%v", login)
	}
	network := property(t, steamFields, "networkMode")
	if fmt.Sprint(network["enum"]) != "[bridge host]" || member(body["required"], "networkMode") || network["default"] != nil {
		t.Fatalf("Steam 网络模式应保留显式选择，省略时由后端按节点模式决定：%v", network)
	}
	for _, key := range []string{"directoryView", "directoryGeneration"} {
		if field := property(t, steamFields, key); field["type"] != "string" || member(body["required"], key) {
			t.Fatalf("%s 应为可选字符串，宿主绝对路径仍可省略：%v", key, field)
		}
	}
	if _, ok := property(t, deploy, "properties")["pathParams"]; ok {
		t.Fatal("路径里没有模板参数的操作不应列出 pathParams")
	}
	mods := schemaOf(t, "installMinecraftMod")
	fieldsMod := property(t, mods, "properties")
	modBody := property(t, fieldsMod, "body")
	if !member(mods["required"], "body") || !member(property(t, fieldsMod, "pathParams")["required"], "id") || modBody["additionalProperties"] != false {
		t.Fatal(mods)
	}
	modFields := property(t, modBody, "properties")
	if len(modFields) != 6 {
		t.Fatal("安装只应接收原号、来源、发行标识和可选目标版本，不能有下载 URL 或节点参数", modFields)
	}
	for _, name := range []string{"requestId", "source", "projectId", "versionId", "fileId"} {
		if !member(modBody["required"], name) || property(t, modFields, name)["type"] != "string" {
			t.Fatal(name, modFields)
		}
	}
	if member(modBody["required"], "minecraftVersion") {
		t.Fatal("目标 Minecraft 版本应为可选：有原部署或已记住版本时可省略", modBody["required"])
	}
	if version := property(t, modFields, "minecraftVersion"); version["type"] != "string" || version["pattern"] == nil {
		t.Fatal("目标 Minecraft 版本须按版本记号契约校验", version)
	}
	for _, tool := range []string{"searchMinecraftMods", "getMinecraftModVersions"} {
		query := property(t, property(t, schemaOf(t, tool), "properties"), "query")
		version := property(t, property(t, query, "properties"), "minecraftVersion")
		if member(query["required"], "minecraftVersion") || version["type"] != "string" || version["pattern"] == nil {
			t.Fatalf("%s 应提供可选的 query.minecraftVersion，不能设为必填：%v", tool, query)
		}
	}

	power := schemaOf(t, "actOnInstancePower")
	action := property(t, property(t, property(t, property(t, power, "properties"), "body"), "properties"), "action")
	if !member(action["enum"], "start") || !member(action["enum"], "stop") {
		t.Fatalf("actOnInstancePower 的 action 应保留枚举：%v", action)
	}

	for _, tool := range []string{"createInstance", "editInstance"} {
		schema := schemaOf(t, tool)
		config := property(t, property(t, property(t, property(t, schema, "properties"), "body"), "properties"), "config")
		fields := property(t, config, "properties")
		for _, name := range []string{"image", "mounts", "startCommand", "ports"} {
			if _, ok := fields[name]; !ok {
				t.Fatalf("%s 的 config 应展开 %s：%v", tool, name, config)
			}
		}
		environment := property(t, fields, "environmentId")
		if !member(environment["type"], "string") || !member(environment["type"], "null") || member(config["required"], "environmentId") {
			t.Fatalf("%s 必须保留受管 JDK 的可选 UUID 与显式 null：%v", tool, environment)
		}
		for name := range fields {
			if slices.Contains([]string{"id", "runId", "state", "revision"}, name) {
				t.Fatalf("%s 的 config 不应把只读字段 %s 当作入参", tool, name)
			}
		}
	}

	// 没有任何参数的操作只保留可传的 query 层。
	types := schemaOf(t, "listGameDeploymentTypes")
	properties := property(t, types, "properties")
	query, onlyQuery := properties["query"].(map[string]any)
	if len(properties) != 1 || !onlyQuery {
		t.Fatalf("没有参数的操作不应列出 pathParams 或 body：%v", types)
	}
	if _, ok := types["required"]; ok {
		t.Fatalf("没有必填输入的操作不应要求任何一层：%v", types)
	}
	if len(property(t, query, "properties")) != 0 || query["additionalProperties"] != true {
		t.Fatalf("没有已声明的查询参数时 query 应保持可传：%v", query)
	}
}

func TestMCPServerReturnsInstructionsAndGuide(t *testing.T) {
	gin.SetMode(gin.TestMode)
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	auditStore, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer auditStore.Close()
	app := &server.Server{
		Store: data, Audit: auditStore, Version: "0.1.0", WebReady: true,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	app.Instances = instances.New(data, nil, auditStore, app.Logger)
	app.GamePresets = gamepresets.New(data)
	router, err := newPanelRouter(app, fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mcpServer, names, err := newMCPServer(app, router)
	if err != nil {
		t.Fatal(err)
	}
	clientTransport, serverTransport := mcp.NewInMemoryTransports()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- mcpServer.Run(ctx, serverTransport) }()
	client := mcp.NewClient(&mcp.Implementation{Name: "guide-test", Version: "0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()

	if got := session.InitializeResult().Instructions; got != mcpInstructions {
		t.Fatalf("握手说明与必读不一致：%q", got)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.Tools) != len(names) {
		t.Fatalf("tools/list 与登记的工具数不一致：%d %d", len(listed.Tools), len(names))
	}
	var guide *mcp.Tool
	var indexed []string
	for _, line := range strings.Split(mcpGuide, "\n") {
		columns := strings.Split(line, "|")
		if len(columns) != 5 {
			continue
		}
		spans := strings.Split(columns[2], "`")
		for i := 1; i+1 < len(spans); i += 2 {
			indexed = append(indexed, spans[i])
		}
	}
	if want := slices.Sorted(slices.Values(names)); !slices.Equal(slices.Sorted(slices.Values(indexed)), want) {
		t.Fatalf("必读指南的索引必须列出且只列出每个已登记工具一次：索引=%v，登记=%v", indexed, want)
	}
	for _, tool := range listed.Tools {
		if tool.Name == "getInstanceTerminalOutput" || tool.Name == "sendInstanceConsoleCommand" {
			if tool.Annotations == nil || tool.Annotations.ReadOnlyHint != (tool.Name == "getInstanceTerminalOutput") {
				t.Fatalf("错误的读写声明 %s", tool.Name)
			}
		}
		if tool.Name == mcpGuideTool {
			guide = tool
			continue
		}
		if !strings.Contains(tool.Description, mcpGuideTool) {
			t.Fatalf("%s 的描述应指向使用必读", tool.Name)
		}
	}
	if guide == nil || guide.Annotations == nil || !guide.Annotations.ReadOnlyHint {
		t.Fatal("缺少只读的使用指南工具")
	}
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: mcpGuideTool})
	if err != nil || result.IsError || len(result.Content) != 1 {
		t.Fatalf("读取使用指南失败：%v %+v", err, result)
	}
	if text, ok := result.Content[0].(*mcp.TextContent); !ok || text.Text != mcpGuide {
		t.Fatal("使用指南工具应原样返回嵌入的指南")
	}
	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MCP 服务结束异常：%v", err)
	}
}

func TestDecodeInstanceLogPageMakesLogsReadable(t *testing.T) {
	line := "服务端已启动\n"
	chunk := func(stream string, data []byte) map[string]any {
		return map[string]any{"sequence": "1", "stream": stream, "dataBase64": base64.StdEncoding.EncodeToString(data)}
	}
	page := map[string]any{
		"runId": "run", "enabled": true, "complete": false, "nextAfterSequence": "5", "gap": false, "hasMore": true, "unavailable": false, "droppedChunks": "0",
		"chunks": []any{
			// 一个多字节字符被切在相邻两块之间。
			chunk("stdout", []byte(line[:4])),
			chunk("stdout", []byte(line[4:])),
			map[string]any{"sequence": "3", "stream": "stderr", "dataBase64": "not base64"},
			chunk("stderr", []byte{0xff}),
		},
	}
	encoded, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	result := mcpAPIResult{HTTPStatus: http.StatusOK, ContentType: "application/json", Body: encoded}
	decodeInstanceLogPage(&result)
	if result.Text != "[stdout]\n服务端已启动\n[stderr]\n[存在无法解码的日志块]\n\uFFFD" {
		t.Fatalf("解码后的日志文本不正确：%q", result.Text)
	}
	var body map[string]any
	if err := json.Unmarshal(result.Body, &body); err != nil {
		t.Fatal(err)
	}
	if _, ok := body["chunks"]; ok {
		t.Fatal("解码后正文不应再带 Base64 块")
	}
	if body["nextAfterSequence"] != "5" || body["hasMore"] != true {
		t.Fatalf("解码后应保留分页信息：%v", body)
	}

	for _, sample := range []mcpAPIResult{
		{HTTPStatus: http.StatusBadRequest, Body: json.RawMessage(`{"error":"日志分页只适用于普通原生进程"}`)},
		{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"error":"x"}`)},
	} {
		before := string(sample.Body)
		decodeInstanceLogPage(&sample)
		if string(sample.Body) != before || sample.Text != "" {
			t.Fatalf("非日志页或失败回执不应被改写：%+v", sample)
		}
	}
	empty := mcpAPIResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"chunks":[]}`)}
	decodeInstanceLogPage(&empty)
	if empty.Text != "" || string(empty.Body) != "{}" {
		t.Fatalf("空日志页应得到空文本：%+v", empty)
	}

	cases := []struct {
		name   string
		chunks []any
		want   string
	}{
		{
			name: "交错流拆分多字节字符",
			chunks: []any{
				chunk("stdout", []byte{0xe6}),
				chunk("stderr", []byte("warning\n")),
				chunk("stdout", []byte{0x9c, 0x8d}),
			},
			want: "[stderr]\nwarning\n[stdout]\n服",
		},
		{
			name: "带前缀文本的交错流拆分",
			chunks: []any{
				chunk("stdout", []byte{'a', 0xe6}),
				chunk("stderr", []byte("warning\n")),
				chunk("stdout", []byte{0x9c, 0x8d}),
			},
			want: "[stdout]\na[stderr]\nwarning\n[stdout]\n服",
		},
		{
			name: "页尾残留交错流孤立半字节冲刷",
			chunks: []any{
				chunk("stdout", []byte{0xe6, 0x9c}),
				chunk("stderr", []byte("warn\n")),
			},
			want: "[stderr]\nwarn\n[stdout]\n\uFFFD",
		},
		{
			name: "页尾残留当前流孤立半字节不重复流标记",
			chunks: []any{
				chunk("stdout", []byte{'o', 'k', 0xe6}),
			},
			want: "[stdout]\nok\uFFFD",
		},
		{
			name: "同流非法 Base64 先冲刷本流残片且不影响另一流",
			chunks: []any{
				chunk("stdout", []byte{0xe6}),
				chunk("stderr", []byte{0xe9}),
				map[string]any{"sequence": "3", "stream": "stdout", "dataBase64": "not base64"},
				chunk("stderr", []byte{0x94, 0x99}),
			},
			want: "[stdout]\n\uFFFD[存在无法解码的日志块]\n[stderr]\n错",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"chunks": tc.chunks})
			if err != nil {
				t.Fatal(err)
			}
			got := mcpAPIResult{HTTPStatus: http.StatusOK, ContentType: "application/json", Body: raw}
			decodeInstanceLogPage(&got)
			if got.Text != tc.want {
				t.Fatalf("got %q, want %q", got.Text, tc.want)
			}
			if string(got.Body) != "{}" {
				t.Fatalf("解码后应移除 chunks，保留其余字段：%s", got.Body)
			}
		})
	}
}

// readOnlyKeyword 在入参结构里查找作为关键字的 readOnly；properties 下的同名条目是普通入参字段。
func readOnlyKeyword(node any) (string, bool) {
	switch value := node.(type) {
	case map[string]any:
		for keyword, child := range value {
			if keyword == "readOnly" {
				return keyword, true
			}
			if properties, ok := child.(map[string]any); keyword == "properties" && ok {
				for _, property := range properties {
					if found, ok := readOnlyKeyword(property); ok {
						return found, true
					}
				}
				continue
			}
			if found, ok := readOnlyKeyword(child); ok {
				return found, true
			}
		}
	case []any:
		for _, child := range value {
			if found, ok := readOnlyKeyword(child); ok {
				return found, true
			}
		}
	}
	return "", false
}

func TestMCPTerminalOutputDecodesAcrossChunks(t *testing.T) {
	raw := json.RawMessage(`{"runId":"r","mode":"pty","complete":true,"gap":false,"hasMore":false,"nextAfterSequence":"2","exitCode":0,"chunks":[{"sequence":"1","dataBase64":"5A=="},{"sequence":"2","dataBase64":"vaA="}]}`)
	result := mcpAPIResult{HTTPStatus: 200, Body: raw}
	decodeInstanceLogPage(&result)
	var fields map[string]any
	if err := json.Unmarshal(result.Body, &fields); err != nil || result.Text != "你" || len(fields) != 7 || fields["chunks"] != nil || fields["exitCode"] != float64(0) {
		t.Fatal(result.Text, string(result.Body), err)
	}
	failed := mcpAPIResult{HTTPStatus: 409, Body: raw}
	decodeInstanceLogPage(&failed)
	if failed.Text != "" || string(failed.Body) != string(raw) {
		t.Fatal(failed)
	}
}

func TestMCPConsoleCommandOutput(t *testing.T) {
	result := mcpAPIResult{HTTPStatus: 200, Body: json.RawMessage(`{"delivery":"accepted","nextAfterSequence":"3","outputTruncated":true,"exited":true,"exitCode":0,"chunks":[{"sequence":"2","dataBase64":"5A=="},{"sequence":"3","dataBase64":"vaA="}]}`)}
	decodeInstanceLogPage(&result)
	var body map[string]any
	if err := json.Unmarshal(result.Body, &body); err != nil || result.Text != "你" || len(body) != 5 || body["nextAfterSequence"] != "3" || body["outputTruncated"] != true || body["exited"] != true || body["exitCode"] != float64(0) || body["delivery"] != "accepted" {
		t.Fatal(result, err)
	}
	const silent = `{"delivery":"accepted","mode":"native"}`
	result = mcpAPIResult{HTTPStatus: 200, Body: json.RawMessage(silent)}
	decodeInstanceLogPage(&result)
	if string(result.Body) != silent || result.Text != "" {
		t.Fatal(result)
	}
}
