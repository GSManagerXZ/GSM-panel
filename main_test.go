package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

func TestManagedStartConsumesReadyMarker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "start-test.ack")
	if err := os.WriteFile(path, []byte("ready\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GSM_PANEL_LAUNCH_ACK", path)
	if err := waitForManagedStart(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("确认标记没有消耗：%v", err)
	}
}

type steamNativeTransportWire struct {
	instances.Gateway
	node, request string
	submits       int
}

func (w *steamNativeTransportWire) Capabilities(_ context.Context, node string) (instancewire.Caps, error) {
	if node != w.node {
		return instancewire.Caps{}, fmt.Errorf("访问了未选节点 %s", node)
	}
	return instancewire.Caps{OS: "linux", Architecture: "amd64", NativeCreate: true, SteamNative: true,
		Modes: []string{"pty"}, ByMode: map[string]instancewire.ModeCaps{"pty": {Terminal: true}}}, nil
}

func (w *steamNativeTransportWire) Call(_ context.Context, node, plugin, action, _ string, in map[string]any) (map[string]any, error) {
	if node != w.node || plugin != instancewire.Steam || action != "environment.get" || in["runtime"] != "native" {
		return nil, fmt.Errorf("不应访问原生以外的节点能力：%s %s %s", node, plugin, action)
	}
	return map[string]any{"platform": "linux", "ready": true, "steamcmdDirectory": "/opt/steamcmd"}, nil
}

func (w *steamNativeTransportWire) SubmitSteam(_ context.Context, node, action, request string, in map[string]any) (string, error) {
	env, _ := in["environment"].(map[string]any)
	game, _ := in["game"].(map[string]any)
	if node != w.node || action != "deployment.submit" || request != w.request || env["runtime"] != "native" || game["directoryLayout"] != nil {
		return "", fmt.Errorf("派发未绑定原节点、请求号与原生模式")
	}
	w.submits++
	return "50000000-0000-4000-8000-000000000009", nil
}

func TestMCPUsesOpenAPIAndDispatchesAsAPIKeyPrincipal(t *testing.T) {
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
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	admin, session, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminKey, err := data.CreateAPIKey(admin.ID, session, "mcp-admin")
	if err != nil {
		t.Fatal(err)
	}
	_, err = data.CreateUser("ordinary", "correct horse battery staple", "user")
	if err != nil {
		t.Fatal(err)
	}
	ordinaryUser, ordinarySession, err := data.Login("ordinary", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ordinaryKey, err := data.CreateAPIKey(ordinaryUser.ID, ordinarySession, "mcp-user")
	if err != nil {
		t.Fatal(err)
	}
	app := &server.Server{
		Store: data, Audit: auditStore, Version: "0.1.0", WebReady: true,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	app.Instances = instances.New(data, nil, auditStore, app.Logger)
	app.Environments = environments.New(data, nil, auditStore, app.Logger, t.TempDir())
	app.GamePresets = gamepresets.New(data)
	app.SystemUpgrade, err = systemupgrade.OpenManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	app.Nodes = nodes.New(data)
	app.NodeUpgrade = nodeupgrade.New(data, auditStore, app.Nodes.Access, nil, nil)
	inspection, previewFile, err := app.SystemUpgrade.NewArchive()
	if err != nil {
		t.Fatal(err)
	}
	if err := previewFile.Close(); err != nil {
		t.Fatal(err)
	}
	if err := app.SystemUpgrade.Create(inspection, admin.ID); err != nil {
		t.Fatal(err)
	}
	if err := app.SystemUpgrade.Finish(inspection, "succeeded", "", "", &systemupgrade.Result{
		Panel: &systemupgrade.Panel{Version: "0.1.9"}, Distribution: &systemupgrade.Distribution{Main: systemupgrade.ArchiveSlice{Offset: 40, Size: 42, SHA256: strings.Repeat("f", 64)}},
		TargetOS: "linux", TargetArch: "x86_64", NodeComponents: []systemupgrade.Component{{ID: "gsm-agent", Kind: "agent"}},
	}); err != nil {
		t.Fatal(err)
	}
	const releaseID = "1df3112b73554d489b461bc06a137cdb"
	rowID, err := data.InstanceSessionID(t.Context(), session, admin.ID)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := json.Marshal(map[string]string{"InspectionID": inspection, "ArchiveSHA256": strings.Repeat("0", 64)})
	if err != nil {
		t.Fatal(err)
	}
	if err := data.InsertReleaseUpgrade(t.Context(), store.ReleaseUpgrade{ID: releaseID, OwnerID: admin.ID, Username: admin.Username, Session: rowID,
		Phase: "succeeded", Payload: plan, Message: "原回执", CreatedAtNS: time.Now().UnixNano()}, nil, nil, time.Time{}); err != nil {
		t.Fatal(err)
	}
	static := fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
	}
	router, err := newPanelRouter(app, static, nil)
	if err != nil {
		t.Fatal(err)
	}
	mcpServer, tools, err := newMCPServer(app, router)
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) < 40 || tools[0] != "get_panel_version" || !slices.Contains(tools, "listUsers") ||
		!slices.Contains(tools, "actOnInstancePower") || !slices.Contains(tools, "getSteamBranches") {
		t.Fatalf("MCP 注册工具=%v", tools)
	}
	handler := mcp.NewStreamableHTTPHandler(func(_ *http.Request) *mcp.Server { return mcpServer }, &mcp.StreamableHTTPOptions{
		Stateless: true, JSONResponse: true,
	})
	protected := apiKeyHandler(app, handler)

	unauthorized := httptest.NewRecorder()
	protected.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, "/mcp", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("未认证 MCP 状态=%d", unauthorized.Code)
	}

	call := func(key string, id int, tool string, arguments map[string]any) (int, map[string]any) {
		t.Helper()
		payload := map[string]any{
			"jsonrpc": "2.0", "id": id, "method": "tools/call",
			"params": map[string]any{
				"name":      tool,
				"arguments": arguments,
			},
		}
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+key)
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		request.Header.Set("MCP-Protocol-Version", "2025-06-18")
		recorder := httptest.NewRecorder()
		protected.ServeHTTP(recorder, request)
		var response map[string]any
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			t.Fatalf("MCP 响应 JSON 无效：%v，正文=%s", err, recorder.Body.String())
		}
		return recorder.Code, response
	}
	status, adminResponse := call(adminKey.Key, 1, "listUsers", map[string]any{})
	if status != http.StatusOK {
		t.Fatalf("管理员 MCP 调用状态=%d，响应=%v", status, adminResponse)
	}
	adminText, _ := json.Marshal(adminResponse)
	if !strings.Contains(string(adminText), `"httpStatus":200`) || !strings.Contains(string(adminText), `"username":"admin"`) {
		t.Fatalf("MCP 没有以 API Key 用户身份返回账号列表：%s", adminText)
	}
	status, userResponse := call(ordinaryKey.Key, 2, "listUsers", map[string]any{})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(userResponse), "httpStatus:403") {
		t.Fatalf("普通用户未沿用 REST 角色授权：status=%d response=%v", status, userResponse)
	}
	status, versionResponse := call(ordinaryKey.Key, 3, "getPanelVersion", map[string]any{})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(versionResponse), "httpStatus:200") {
		t.Fatalf("普通用户无法经 MCP 调用只读 REST：status=%d response=%v", status, versionResponse)
	}
	if _, guide := call(adminKey.Key, 201, "readMCPGuide", map[string]any{}); !strings.Contains(fmt.Sprint(guide), "getReleaseUpgrade") || !strings.Contains(fmt.Sprint(guide), "updateNotice") {
		t.Fatal("MCP 必读指南没有完整包只读查证流程或容器提示")
	}
	optionsArgs := map[string]any{"pathParams": map[string]any{"inspectionID": inspection}}
	ambiguousTargetArgs := map[string]any{"pathParams": optionsArgs["pathParams"],
		"query": map[string]any{"componentId": "gsm-agent", "componentIds": "file.manager,demo.echo"}}
	readArgs := map[string]any{"pathParams": map[string]any{"confirmationID": releaseID}}
	for _, check := range []struct {
		name, key, expect string
		args              map[string]any
	}{
		{"getReleaseUpgradeOptions", adminKey.Key, "httpStatus:200", optionsArgs},
		{"getReleaseUpgradeOptions", ordinaryKey.Key, "httpStatus:403", optionsArgs},
		{"listNodeUpgradeTargets", adminKey.Key, "httpStatus:200", optionsArgs},
		{"listNodeUpgradeTargets", ordinaryKey.Key, "httpStatus:403", optionsArgs},
		{"listNodeUpgradeTargets", adminKey.Key, "httpStatus:400", ambiguousTargetArgs},
		{"getReleaseUpgrade", adminKey.Key, "status:succeeded", readArgs},
		{"getReleaseUpgrade", ordinaryKey.Key, "httpStatus:403", readArgs},
	} {
		if status, got := call(check.key, 202, check.name, check.args); status != 200 || !strings.Contains(fmt.Sprint(got), check.expect) || strings.Contains(fmt.Sprint(got), rowID) {
			t.Fatalf("MCP 升级查证不正确：%s %d %v", check.name, status, got)
		}
	}
	for _, name := range []string{"submitReleaseUpgrade", "submitNodeUpgrade", "issueNodeUpgradeTicket", "applyPanelUpgrade"} {
		if slices.Contains(tools, name) {
			t.Fatalf("MCP 不应开放浏览器专属写操作：%s", name)
		}
		if _, got := call(adminKey.Key, 203, name, map[string]any{}); !strings.Contains(strings.ToLower(fmt.Sprint(got)), "unknown tool") {
			t.Fatalf("MCP 必须拒绝未登记的升级写操作 %s：%v", name, got)
		}
	}
	const batchID = "c2f77e11-637d-47a0-92e3-ace09839236a"
	status, batch := call(ordinaryKey.Key, 5, "actOnInstancePowerBatch", map[string]any{
		"body": map[string]any{"requestId": batchID, "action": "stop", "instanceIds": []string{"d2f77e11-637d-47a0-92e3-ace09839236a"}},
	})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(batch), "httpStatus:404") {
		t.Fatalf("MCP 批量操作须复用实例归属检查：status=%d response=%v", status, batch)
	}
	status, batch = call(adminKey.Key, 6, "getInstancePowerBatch", map[string]any{"pathParams": map[string]any{"id": batchID}})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(batch), "httpStatus:404") {
		t.Fatalf("MCP 须按原编号查询批次：status=%d response=%v", status, batch)
	}
	editArgs := map[string]any{"pathParams": map[string]any{"op": batchID}}
	if status, got := call(ordinaryKey.Key, 601, "reconcileInstanceEdit", editArgs); status != http.StatusOK || !strings.Contains(fmt.Sprint(got), "httpStatus:403") {
		t.Fatalf("MCP 原保存核对必须仅限超级管理：%d %v", status, got)
	}
	if status, got := call(adminKey.Key, 602, "reconcileInstanceEdit", editArgs); status != http.StatusOK || !strings.Contains(fmt.Sprint(got), "httpStatus:404") {
		t.Fatalf("MCP 原保存核对不得新建未知操作：%d %v", status, got)
	}
	const nodeID = "b2f77e11-637d-47a0-92e3-ace09839236a"
	if err := data.AddNode(t.Context(), store.Node{ID: nodeID, Name: "Steam 节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	const disconnectedSteam = "50000000-0000-4000-8000-000000000019"
	steamLookup := map[string]any{"pathParams": map[string]any{"operationId": disconnectedSteam}}
	receipt, err := json.Marshal(instances.SteamView{OperationID: disconnectedSteam, NodeID: nodeID, Action: "install", Phase: "running", NodeUnresponsive: true})
	if err != nil {
		t.Fatal(err)
	}
	steamRow := store.SteamRow{ID: disconnectedSteam, NodeID: nodeID, OwnerID: admin.ID, Status: "running", Revision: 1, Data: receipt}
	if err := data.InsertSteamOperation(t.Context(), steamRow, nil, ""); err != nil {
		t.Fatal(err)
	}
	if err := data.SyncSteamTask(t.Context(), steamRow, store.ExternalTaskUpdate{ExternalKey: "steam:" + disconnectedSteam, OwnerID: admin.ID,
		TaskType: "steam.install", Title: "查证原 Steam 部署", Status: "running", Message: disconnectedSteam}); err != nil {
		t.Fatal(err)
	}
	for i, check := range []struct {
		tool, key, want string
		args            map[string]any
	}{
		{"getSteamDeploymentOperation", adminKey.Key, "nodeUnresponsive:true", steamLookup},
		{"getSteamDeploymentOperation", ordinaryKey.Key, "httpStatus:403", steamLookup},
		{"listTasks", adminKey.Key, "nodeUnresponsive:true", nil},
		{"listTasks", ordinaryKey.Key, "items:[]", nil},
	} {
		if status, got := call(check.key, 300+i, check.tool, check.args); status != http.StatusOK || !strings.Contains(fmt.Sprint(got), check.want) {
			t.Fatalf("%s 未按 MCP 身份返回原回执：%d %v", check.tool, status, got)
		}
	}
	status, branches := call(ordinaryKey.Key, 7, "getSteamBranches", map[string]any{
		"query": map[string]any{"nodeId": nodeID, "appId": "1026340"},
	})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(branches), "httpStatus:403") {
		t.Fatalf("MCP 应拒绝普通用户查询 Steam 分支：status=%d response=%v", status, branches)
	}
	status, branches = call(adminKey.Key, 8, "getSteamBranches", map[string]any{
		"query": map[string]any{"nodeId": nodeID},
	})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(branches), "httpStatus:400") {
		t.Fatalf("管理员经 MCP 查询 Steam 分支时应校验游戏参数：status=%d response=%v", status, branches)
	}
	const jdkOp = "50000000-0000-4000-8000-000000000001"
	const mcOp = "50000000-0000-4000-8000-000000000002"
	node, err := data.Node(t.Context(), nodeID)
	if err != nil {
		t.Fatal(err)
	}
	jdkReceipt, err := json.Marshal(environments.Operation{ID: jdkOp, NodeID: nodeID, Kind: "java", Target: "adoptium:21:ga", Phase: "needsReview"})
	if err != nil {
		t.Fatal(err)
	}
	if err := data.ClaimEnvironment(t.Context(), store.EnvironmentOperation{ID: jdkOp, NodeID: nodeID, Registration: node.Registration, OwnerID: admin.ID, Target: "java:adoptium:21:ga", Data: jdkReceipt}, time.Now()); err != nil {
		t.Fatal(err)
	}
	jdkArgs := map[string]any{"pathParams": map[string]any{"nodeId": nodeID, "operationId": jdkOp}}
	jdkSubmit := map[string]any{"pathParams": map[string]any{"nodeId": nodeID}, "body": map[string]any{"requestId": jdkOp, "target": map[string]any{"provider": "adoptium", "major": 21, "channel": "ga"}}}
	mcSubmit := map[string]any{"body": map[string]any{
		"requestId": mcOp, "nodeId": nodeID, "core": "vanilla", "minecraftVersion": "1.21.4", "instanceName": "Minecraft", "directory": "/srv/mc", "acceptEula": false,
		"memory": map[string]any{"minMb": 1024, "maxMb": 2048}, "runtime": map[string]any{"kind": "managedJdk", "environmentId": jdkOp}, "instance": map[string]any{"mode": "native"},
	}}
	const modInstance = "50000000-0000-4000-8000-000000000003"
	const modOp = "50000000-0000-4000-8000-000000000004"
	record := instances.Record{ID: modInstance, Name: "模组查证夹具", NodeID: nodeID, Provider: "process.native", RemoteID: "remote-minecraft", Version: 1}
	modRecord, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.SaveInstance(t.Context(), record.ID, nodeID, record.Provider, record.RemoteID, modRecord); err != nil {
		t.Fatal(err)
	}
	// 按预设安装的原操作随请求保存目标 Minecraft 版本；同键同输入（含版本）才返回原操作。
	modReceipt, err := json.Marshal(map[string]any{"operationId": modOp, "requestId": modOp, "instanceId": modInstance,
		"nodeId": nodeID, "source": "modrinth", "projectId": "project", "versionId": "version", "fileId": "file", "status": "needsReview",
		"minecraftVersion": "1.21.1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := data.ClaimMinecraftMod(t.Context(), store.MinecraftModRow{ID: modOp, NodeID: nodeID, Registration: node.Registration, InstanceID: modInstance,
		OwnerID: admin.ID, Status: "needsReview", Data: modReceipt}, record.Provider, record.RemoteID, 1); err != nil {
		t.Fatal(err)
	}
	modTarget := map[string]any{"id": modInstance}
	modArgs := map[string]any{"pathParams": map[string]any{"id": modInstance, "operationId": modOp}}
	modSubmit := map[string]any{"pathParams": modTarget, "body": map[string]any{
		"requestId": modOp, "source": "modrinth", "projectId": "project", "versionId": "version", "fileId": "file", "minecraftVersion": "1.21.1",
	}}
	modVersion := map[string]any{"minecraftVersion": "1.21.1"}
	for i, tc := range []struct {
		tool, key, want string
		args            map[string]any
	}{
		{"getMinecraftEnvironment", ordinaryKey.Key, "httpStatus:403", map[string]any{"query": map[string]any{"nodeId": nodeID}}},
		{"getMinecraftCatalog", adminKey.Key, "httpStatus:404", map[string]any{"query": map[string]any{"nodeId": "missing", "core": "vanilla"}}},
		{"deployMinecraftGame", ordinaryKey.Key, "httpStatus:403", mcSubmit},
		{"deployMinecraftGame", adminKey.Key, "请先阅读并明确同意 Minecraft EULA", mcSubmit},
		{"getMinecraftOperation", adminKey.Key, "httpStatus:404", map[string]any{"pathParams": map[string]any{"operationId": mcOp}}},
		{"getMinecraftMaintenance", ordinaryKey.Key, "httpStatus:404", map[string]any{"pathParams": modTarget}},
		{"getMinecraftMaintenance", adminKey.Key, "eligible:false", map[string]any{"pathParams": modTarget}},
		{"searchMinecraftMods", ordinaryKey.Key, "httpStatus:404", map[string]any{"pathParams": modTarget, "query": modVersion}},
		{"getMinecraftModVersions", ordinaryKey.Key, "httpStatus:404", map[string]any{"pathParams": modTarget, "query": map[string]any{"projectId": "project", "minecraftVersion": "1.21.1"}}},
		{"installMinecraftMod", ordinaryKey.Key, "httpStatus:404", modSubmit},
		{"installMinecraftMod", adminKey.Key, "httpStatus:202", modSubmit},
		{"getMinecraftMaintenanceOperation", ordinaryKey.Key, "httpStatus:404", modArgs},
		{"getMinecraftMaintenanceOperation", adminKey.Key, "minecraftVersion:1.21.1", modArgs},
		{"getMinecraftMaintenanceOperation", adminKey.Key, "httpStatus:404", map[string]any{"pathParams": map[string]any{"id": "wrong", "operationId": modOp}}},
		{"cancelMinecraftMaintenanceOperation", ordinaryKey.Key, "httpStatus:404", modArgs},
		{"cancelMinecraftMaintenanceOperation", adminKey.Key, "httpStatus:400", modArgs},
		{"getNodeEnvironments", ordinaryKey.Key, "httpStatus:403", map[string]any{"pathParams": map[string]any{"nodeId": nodeID}}},
		{"resolveNodeJavaCatalog", ordinaryKey.Key, "httpStatus:403", map[string]any{"pathParams": map[string]any{"nodeId": nodeID}, "query": map[string]any{"provider": "adoptium", "major": 21, "channel": "ga"}}},
		{"installNodeJava", ordinaryKey.Key, "httpStatus:403", jdkSubmit},
		{"installNodeJava", adminKey.Key, "httpStatus:202", jdkSubmit},
		{"getNodeJavaInstallOperation", ordinaryKey.Key, "httpStatus:403", jdkArgs},
		{"getNodeJavaInstallOperation", adminKey.Key, "phase:needsReview", jdkArgs},
		{"getNodeJavaInstallOperation", adminKey.Key, "httpStatus:404", map[string]any{"pathParams": map[string]any{"nodeId": "other-node", "operationId": jdkOp}}},
	} {
		status, response := call(tc.key, 50+i, tc.tool, tc.args)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(response), tc.want) {
			t.Errorf("%s 应复用原业务权限、校验和回执：want=%s status=%d response=%v", tc.tool, tc.want, status, response)
		}
	}
	record.MemberIDs = []int64{ordinaryUser.ID}
	record.Version++
	modRecord, err = json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.UpdateInstance(t.Context(), record.ID, nodeID, record.Provider, record.RemoteID, modRecord); err != nil {
		t.Fatal(err)
	}
	for i, tc := range []struct {
		tool, want string
		args       map[string]any
	}{
		{"getMinecraftMaintenance", "httpStatus:200", map[string]any{"pathParams": modTarget}},
		{"searchMinecraftMods", "httpStatus:400", map[string]any{"pathParams": modTarget, "query": modVersion}},
		{"getMinecraftModVersions", "httpStatus:400", map[string]any{"pathParams": modTarget, "query": map[string]any{"projectId": "project", "minecraftVersion": "1.21.1"}}},
		{"installMinecraftMod", "httpStatus:409", modSubmit},
		{"getMinecraftMaintenanceOperation", "status:needsReview", modArgs},
		{"cancelMinecraftMaintenanceOperation", "httpStatus:403", modArgs},
	} {
		status, response := call(ordinaryKey.Key, 90+i, tc.tool, tc.args)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(response), tc.want) {
			t.Errorf("受配用户调用 %s：want=%s status=%d response=%v", tc.tool, tc.want, status, response)
		}
	}
	entries, err := auditStore.List(context.Background(), admin.ID, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("MCP 只读调用不应产生业务审计：entries=%+v err=%v", entries, err)
	}
	t.Run("Bedrock REST 与 MCP 按原号核查", func(t *testing.T) {
		const op = "50000000-0000-4000-8000-000000000005"
		const deployment = "/api/v1/game-deployments/minecraft/bedrock"
		wire := &bedrockTransportWire{node: nodeID, request: op, settings: instances.DefaultMinecraftBedrockSettings()}
		wire.settings.OnlineMode = false
		original := app.Instances
		app.Instances = instances.New(data, wire, auditStore, app.Logger)
		defer func() { app.Instances = original }()
		settings := map[string]any{}
		rawSettings, err := json.Marshal(wire.settings)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(rawSettings, &settings); err != nil {
			t.Fatal(err)
		}
		body := map[string]any{"requestId": op, "nodeId": nodeID, "instanceName": "基岩版测试", "directory": "/srv/bedrock", "serverVersion": "1.21.93.1", "acceptEula": true, "settings": settings}
		rest := func(method, path, origin string) *httptest.ResponseRecorder {
			t.Helper()
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest(method, "http://panel.example"+path, bytes.NewReader(raw))
			r.AddCookie(&http.Cookie{Name: "gsm_session", Value: session})
			r.Header.Set("Origin", origin)
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			return w
		}
		if w := rest(http.MethodPost, deployment, "http://other.example"); w.Code != http.StatusForbidden {
			t.Fatalf("跨源提交应拒绝：%d %s", w.Code, w.Body.String())
		}
		delete(settings, "onlineMode")
		if w := rest(http.MethodPost, deployment, "http://panel.example"); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "设置不完整") {
			t.Fatalf("缺少在线验证设置不应静默关闭：%d %s", w.Code, w.Body.String())
		}
		settings["onlineMode"] = false
		body["acceptEula"] = false
		if w := rest(http.MethodPost, deployment, "http://panel.example"); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "明确同意 Minecraft EULA") {
			t.Fatalf("未同意 EULA 不得提交：%d %s", w.Code, w.Body.String())
		}
		body["acceptEula"] = true
		body["mode"] = "docker"
		if w := rest(http.MethodPost, deployment, "http://panel.example"); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "已核验") {
			t.Fatalf("Docker 不得猜选镜像：%d %s", w.Code, w.Body.String())
		}
		body["imageId"], body["expectedImageId"] = "minecraft-bedrock", "sha256:"+strings.Repeat("a", 64)
		if w := rest(http.MethodGet, "/api/v1/game-deployments/types", ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"minecraft-bedrock"`) {
			t.Fatalf("部署类型没有基岩版：%d %s", w.Code, w.Body.String())
		}
		query := map[string]any{"query": map[string]any{"nodeId": nodeID}}
		submit := map[string]any{"body": body}
		lookup := map[string]any{"pathParams": map[string]any{"operationId": op}}
		for i, tc := range []struct {
			tool, key, want string
			args            map[string]any
		}{
			{"getMinecraftBedrockEnvironment", ordinaryKey.Key, "httpStatus:403", query},
			{"getMinecraftBedrockCatalog", ordinaryKey.Key, "httpStatus:403", query},
			{"deployMinecraftBedrockServer", ordinaryKey.Key, "httpStatus:403", submit},
			{"getMinecraftBedrockEnvironment", adminKey.Key, "imageId:sha256:" + strings.Repeat("a", 64), query},
			{"getMinecraftBedrockCatalog", adminKey.Key, "serverVersion:1.21.93.1", query},
			{"deployMinecraftBedrockServer", adminKey.Key, "phase:pending", submit},
			{"getMinecraftOperation", adminKey.Key, "phase:pending", lookup},
		} {
			status, result := call(tc.key, 220+i, tc.tool, tc.args)
			if status != http.StatusOK || !strings.Contains(fmt.Sprint(result), tc.want) {
				t.Errorf("%s：需要 %s，得到 %d %v", tc.tool, tc.want, status, result)
			}
		}
		if wire.submits != 1 {
			t.Fatalf("丢失受理回执后只能查原号，节点派发次数=%d", wire.submits)
		}
	})
	t.Run("Linux Steam 原生 REST 与 MCP", func(t *testing.T) {
		const op = "50000000-0000-4000-8000-000000000008"
		wire := &steamNativeTransportWire{node: nodeID, request: op}
		original := app.Instances
		app.Instances = instances.New(data, wire, auditStore, app.Logger)
		defer func() { app.Instances = original }()
		rest := httptest.NewRequest(http.MethodGet, "http://panel.example/api/v1/game-deployments/steam/catalog?nodeId="+nodeID, nil)
		rest.AddCookie(&http.Cookie{Name: "gsm_session", Value: session})
		res := httptest.NewRecorder()
		router.ServeHTTP(res, rest)
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"nativeConfirmationRequired":true`) || !strings.Contains(res.Body.String(), `"blockers":[]`) {
			t.Fatalf("缺 Docker 只能警告：%d %s", res.Code, res.Body.String())
		}
		query := map[string]any{"query": map[string]any{"nodeId": nodeID, "search": "Rust", "runtime": "native"}}
		submit := map[string]any{"body": map[string]any{"requestId": op, "nodeId": nodeID, "runtime": "native", "marketGameId": "steam:Rust", "name": "原生测试", "directory": "/srv/native-steam"}}
		lookup := map[string]any{"pathParams": map[string]any{"operationId": op}}
		for i, tc := range []struct {
			tool, key, want string
			args            map[string]any
		}{
			{"getSteamDeploymentCatalog", ordinaryKey.Key, "httpStatus:403", query},
			{"getSteamDeploymentCatalog", adminKey.Key, "runtime:native", query},
			{"deploySteamGame", ordinaryKey.Key, "httpStatus:403", submit},
			{"deploySteamGame", adminKey.Key, "phase:pending", submit},
			{"getSteamDeploymentOperation", adminKey.Key, "phase:pending", lookup},
			{"deploySteamGame", adminKey.Key, "phase:pending", submit},
		} {
			status, got := call(tc.key, 250+i, tc.tool, tc.args)
			if status != http.StatusOK || !strings.Contains(fmt.Sprint(got), tc.want) {
				t.Fatalf("%s：需要 %s，得到 %d %v", tc.tool, tc.want, status, got)
			}
		}
		if wire.submits != 1 {
			t.Fatalf("只能派发一次，实际 %d", wire.submits)
		}
	})
	status, created := call(adminKey.Key, 4, "createUser", map[string]any{
		"body": map[string]any{"username": "created-by-mcp", "password": "correct horse battery staple", "role": "user"},
	})
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(created), "httpStatus:201") {
		t.Fatalf("MCP 未透传已授权 REST 写操作：status=%d response=%v", status, created)
	}
	entries, err = auditStore.List(context.Background(), admin.ID, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "createUser" || entries[0].Transport != "mcp" {
		t.Fatalf("MCP 写操作审计归属不正确：entries=%+v err=%v", entries, err)
	}

	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operation := spec.Paths.Find("/api/v1/version").Get
	if got := operation.Extensions["x-mcp-tool"]; got != "get_panel_version" {
		t.Fatalf("OpenAPI MCP 工具名=%v", got)
	}
	registered := mcpOperations(spec)
	for path, item := range spec.Paths.Map() {
		for method, routeOperation := range item.Operations() {
			if routeOperation == nil || routeOperation.OperationID == "" {
				continue
			}
			want := mcpOperationAllowed(path, routeOperation)
			_, got := registered[routeOperation.OperationID]
			if want != got || (want && !slices.Contains(tools, routeOperation.OperationID)) {
				t.Errorf("OpenAPI MCP operation 映射不一致：%s %s (%s)，allowed=%t registered=%t", method, path, routeOperation.OperationID, want, got)
			}
		}
	}
	if len(tools) != len(registered)+2 || tools[0] != "get_panel_version" || tools[1] != mcpGuideTool {
		t.Fatalf("MCP 运行状态工具表未包含全部 REST 操作：tools=%d operations=%d names=%v", len(tools), len(registered), tools)
	}
	for _, tool := range []string{"listInstanceSchedules", "createInstanceSchedule", "getInstanceSchedule", "updateInstanceSchedule", "deleteInstanceSchedule", "listInstanceScheduleRuns"} {
		if !slices.Contains(tools, tool) {
			t.Fatalf("定时任务工具缺失：%s", tool)
		}
	}
	for _, tool := range []string{
		"listGameDeploymentTypes", "getSteamDeploymentCatalog", "probeSteamDeployment", "deploySteamGame", "maintainSteamGame",
		"getSteamDeploymentCatalogStatus", "updateSteamDeploymentCatalog",
		"getSteamDeploymentOperation", "listSteamAccounts", "addSteamAccount", "switchSteamAccount", "deleteSteamAccount",
		"getSteamAuthOperation", "respondSteamAuth", "cancelSteamAuth", "getInstanceLogs", "getInstanceTerminalOutput", "sendInstanceConsoleCommand",
		"getMinecraftEnvironment", "getMinecraftCatalog", "deployMinecraftGame", "getMinecraftOperation",
		"getMinecraftBedrockEnvironment", "getMinecraftBedrockCatalog", "deployMinecraftBedrockServer",
		"getMinecraftMaintenance", "searchMinecraftMods", "getMinecraftModVersions", "installMinecraftMod", "getMinecraftMaintenanceOperation", "cancelMinecraftMaintenanceOperation",
		"getNodeEnvironments", "resolveNodeJavaCatalog", "installNodeJava", "getNodeJavaInstallOperation",
		"getInstanceEvents", "saveInstanceEvents", "uninstallNodeJava", "installNodeSteamcmd", "installNodeDockerImage", "removeNodeDockerImage", "getNodeEnvironmentOperation",
	} {
		if !slices.Contains(tools, tool) {
			t.Fatalf("必需的 MCP 工具缺失：%s", tool)
		}
	}
	for _, tool := range []string{
		"login", "logout", "listAPIKeys", "createAPIKey", "revokeAPIKey", "getInstanceTerminal", "getInstanceResources", "streamTasks", "submitSystemUpgradeInspection",
		"downloadInstanceFileViaPanel", "uploadInstanceFileViaPanel",
		"getStarDownloadKeyStatus", "setStarDownloadKey", "clearStarDownloadKey",
		"getPanelNodeMode", "setPanelNodeMode", "getNodeResources", "getNodeResourceHistory",
	} {
		if slices.Contains(tools, tool) {
			t.Fatalf("保留在原入口的操作不应注册为 MCP 工具：%s", tool)
		}
	}
	instance := instances.Record{ID: "d2f77e11-637d-47a0-92e3-ace09839236a", NodeID: "schedule-node", Provider: "process.native", RemoteID: "remote", Name: "调度实例", Mode: "native", Version: 1, MemberIDs: []int64{ordinaryUser.ID}}
	if err := data.AddNode(t.Context(), store.Node{ID: instance.NodeID, Name: "调度节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(instance)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.SaveInstance(t.Context(), instance.ID, instance.NodeID, instance.Provider, instance.RemoteID, encoded); err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/instances/" + instance.ID + "/schedules"
	args := map[string]any{"pathParams": map[string]any{"id": instance.ID}}
	for _, scheme := range []string{"http", "https"} {
		app.HTTPS = scheme == "https"
		origin := scheme + "://example.com"
		request := httptest.NewRequest(http.MethodGet, origin+path, nil)
		request.AddCookie(&http.Cookie{Name: "gsm_session", Value: ordinarySession})
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"schedules":[]`) {
			t.Fatalf("%s 已分配用户读定时任务：%d %s", scheme, response.Code, response.Body)
		}
		request = httptest.NewRequest(http.MethodPost, origin+path, strings.NewReader(`{}`))
		request.AddCookie(&http.Cookie{Name: "gsm_session", Value: ordinarySession})
		request.Header.Set("Origin", "https://different.test")
		response = httptest.NewRecorder()
		router.ServeHTTP(response, request)
		if response.Code != http.StatusForbidden {
			t.Fatalf("%s 跨源创建未拒绝：%d", scheme, response.Code)
		}
		status, listed := call(ordinaryKey.Key, 7, "listInstanceSchedules", args)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(listed), "httpStatus:200") {
			t.Fatalf("%s MCP 读取失败：%d %+v", scheme, status, listed)
		}
	}
	args["body"] = map[string]any{"requestId": batchID, "name": "定时等待", "remainingRuns": nil,
		"rule": map[string]any{"type": "interval", "intervalSeconds": 3}, "actions": []map[string]any{{"type": "delay", "delayMs": 0}}}
	for _, id := range []int{8, 9} {
		status, created := call(ordinaryKey.Key, id, "createInstanceSchedule", args)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(created), "httpStatus:201") || !strings.Contains(fmt.Sprint(created), "delayMs:0") {
			t.Fatalf("MCP 新建及幂等结果：%d %+v", status, created)
		}
	}
	entries, err = auditStore.List(t.Context(), ordinaryUser.ID, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "createInstanceSchedule" || entries[0].Transport != "mcp" {
		t.Fatalf("使用同一请求号只能留下单次业务审计：%+v %v", entries, err)
	}
	portArgs := map[string]any{"pathParams": map[string]any{"nodeId": instance.NodeID}}
	for _, tool := range []string{"getNodePortPool", "setNodePortPool", "listNodePorts", "previewNodePorts"} {
		if !slices.Contains(tools, tool) {
			t.Fatalf("节点端口工具缺失：%s", tool)
		}
		status, denied := call(ordinaryKey.Key, 10, tool, portArgs)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(denied), "httpStatus:403") {
			t.Fatalf("MCP 节点端口工具未限制超级管理：%s %d %+v", tool, status, denied)
		}
	}
	status, pool := call(adminKey.Key, 11, "getNodePortPool", portArgs)
	if status != http.StatusOK || !strings.Contains(fmt.Sprint(pool), "httpStatus:200") {
		t.Fatalf("超级管理无法经 MCP 读取节点端口池：%d %+v", status, pool)
	}
	// Steam 部署仅超级管理可用；普通用户在建立操作前即被拒绝，不留业务审计。
	steamNode := map[string]any{"nodeId": "steam-node"}
	for tool, arguments := range map[string]map[string]any{
		"getSteamDeploymentCatalog": {"query": steamNode},
		"listSteamAccounts":         {"pathParams": steamNode},
		"deploySteamGame":           {"body": map[string]any{"nodeId": "steam-node"}},
		"probeSteamDeployment":      {"body": map[string]any{"nodeId": "steam-node"}},
		"maintainSteamGame":         {"pathParams": map[string]any{"id": instance.ID}},
	} {
		status, denied := call(ordinaryKey.Key, 12, tool, arguments)
		if status != http.StatusOK || !strings.Contains(fmt.Sprint(denied), "httpStatus:403") {
			t.Fatalf("MCP Steam 工具未限制超级管理：%s %d %+v", tool, status, denied)
		}
	}
	// 游戏类型仍复用最新 REST 清单，返回 Minecraft 不代表为它注册部署工具。
	status, reply := call(adminKey.Key, 13, "listGameDeploymentTypes", nil)
	result, _ := reply["result"].(map[string]any)
	structured, _ := result["structuredContent"].(map[string]any)
	deploymentBody, _ := structured["body"].(map[string]any)
	deploymentTypes, _ := deploymentBody["types"].([]any)
	if status != http.StatusOK || structured["httpStatus"] != float64(http.StatusOK) || !slices.ContainsFunc(deploymentTypes, func(value any) bool {
		typ, _ := value.(map[string]any)
		return typ["id"] == "minecraft"
	}) {
		t.Fatalf("MCP 游戏类型应保留最新 REST 清单：%d %+v", status, reply)
	}
	if status, catalog := call(adminKey.Key, 13, "getSteamDeploymentCatalog", map[string]any{"query": map[string]any{"nodeId": "steam-node"}}); status != http.StatusOK ||
		!strings.Contains(fmt.Sprint(catalog), "httpStatus:40") {
		t.Fatalf("超级管理读取不存在节点的 Steam 清单应得到业务拒绝：%d %+v", status, catalog)
	}
	// 普通原生实例在未接节点时返回日志不可用，说明工具按实例归属分派到了日志读取。
	logArgs := map[string]any{"pathParams": map[string]any{"id": instance.ID}}
	if status, logs := call(ordinaryKey.Key, 14, "getInstanceLogs", logArgs); status != http.StatusOK || !strings.Contains(fmt.Sprint(logs), "httpStatus:503") {
		t.Fatalf("已分配用户经 MCP 读取原生实例日志：%d %+v", status, logs)
	}
	for _, tool := range []string{"listGamePresets", "getGamePreset", "createLocalGamePreset", "updateLocalGamePreset", "patchLocalGamePreset", "archiveLocalGamePreset",
		"setInstanceGamePreset", "getInstanceGameConfigs", "saveInstanceGameConfig"} {
		if !slices.Contains(tools, tool) {
			t.Fatal("MCP 游戏预设工具缺失", tool)
		}
	}
	toolCall := func(key, tool string, args map[string]any, want int) map[string]any {
		t.Helper()
		code, out := call(key, 25, tool, args)
		result, _ := out["result"].(map[string]any)
		structured, _ := result["structuredContent"].(map[string]any)
		if code != http.StatusOK || structured["httpStatus"] != float64(want) {
			t.Fatalf("%s: HTTP %d，MCP 回执 %v", tool, code, out)
		}
		body, _ := structured["body"].(map[string]any)
		return body
	}
	if err := app.Instances.ConfigureSteamCatalog(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	toolCall(ordinaryKey.Key, "getSteamDeploymentCatalogStatus", nil, 403)
	steamCatalog := toolCall(adminKey.Key, "getSteamDeploymentCatalogStatus", nil, 200)
	if sha, _ := steamCatalog["sha256"].(string); len(sha) != 64 || steamCatalog["gameCount"] != float64(74) {
		t.Fatal("MCP 清单源状态未返回有效摘要和条数", steamCatalog)
	}
	steamUpdate := map[string]any{"body": map[string]any{"expectedSha256": strings.Repeat("0", 64)}}
	toolCall(ordinaryKey.Key, "updateSteamDeploymentCatalog", steamUpdate, 403)
	toolCall(adminKey.Key, "updateSteamDeploymentCatalog", steamUpdate, 409)
	if after := toolCall(adminKey.Key, "getSteamDeploymentCatalogStatus", nil, 200); after["sha256"] != steamCatalog["sha256"] {
		t.Fatal("清单回执不能在更新失败后改变", after)
	}
	toolCall(ordinaryKey.Key, "listGamePresets", map[string]any{}, 200)
	presetBody := map[string]any{"requestId": batchID, "typeName": "测试游戏", "displayName": "局部测试", "version": "1", "files": []map[string]any{{"id": "settings", "path": "settings.json", "parser": "json", "description": "不进入审计的正文样本"}}}
	presetArgs := map[string]any{"body": presetBody}
	toolCall(ordinaryKey.Key, "createLocalGamePreset", presetArgs, 403)
	preset := toolCall(adminKey.Key, "createLocalGamePreset", presetArgs, 201)
	presetID, _ := preset["id"].(string)
	if !strings.HasPrefix(presetID, "local:") || toolCall(adminKey.Key, "createLocalGamePreset", presetArgs, 201)["id"] != presetID {
		t.Fatal("本地预设未按原请求幂等")
	}
	pathParams := map[string]any{"id": presetID}
	read := map[string]any{"pathParams": pathParams}
	toolCall(ordinaryKey.Key, "getGamePreset", read, 200)
	delete(presetBody, "requestId")
	presetBody["expectedVersion"] = 1
	presetBody["version"] = "2"
	edit := map[string]any{"pathParams": pathParams, "body": presetBody}
	toolCall(ordinaryKey.Key, "updateLocalGamePreset", edit, 403)
	toolCall(adminKey.Key, "updateLocalGamePreset", edit, 200)
	if got := toolCall(adminKey.Key, "updateLocalGamePreset", edit, 409); got["currentVersion"] != float64(2) {
		t.Fatal(got)
	}
	patch := map[string]any{"pathParams": pathParams, "body": map[string]any{"expectedVersion": 2, "backupDirectories": []string{"world", "saves"}}}
	toolCall(ordinaryKey.Key, "patchLocalGamePreset", patch, 403)
	patched := toolCall(adminKey.Key, "patchLocalGamePreset", patch, 200)
	directories, _ := patched["backupDirectories"].([]any)
	files, _ := patched["files"].([]any)
	if patched["revision"] != float64(3) || len(files) != 1 || len(directories) != 2 || directories[0] != "world" {
		t.Fatalf("PATCH 应只补备份目录并保留原配置文件：%v", patched)
	}
	if got := toolCall(adminKey.Key, "patchLocalGamePreset", patch, 409); got["currentVersion"] != float64(3) {
		t.Fatal("旧版本 PATCH 应返回当前版本：", got)
	}
	bind := map[string]any{"pathParams": logArgs["pathParams"], "body": map[string]any{"version": instance.Version, "gamePresetId": presetID}}
	toolCall(ordinaryKey.Key, "setInstanceGamePreset", bind, 403)
	if got := toolCall(adminKey.Key, "setInstanceGamePreset", bind, 200); got["gamePresetId"] != presetID || got["version"] != float64(instance.Version+1) {
		t.Fatal("绑定须只保存面板预设并推进实例版本：", got)
	}
	toolCall(adminKey.Key, "setInstanceGamePreset", bind, 409)
	if got := toolCall(ordinaryKey.Key, "getInstance", logArgs, 200); got["gamePresetId"] != presetID {
		t.Fatal("受配用户未读到已绑定预设：", got)
	}
	other := toolCall(adminKey.Key, "getInstance", map[string]any{"pathParams": modTarget}, 200)
	if got, _ := other["gamePresetId"].(string); got != record.GamePresetID || other["version"] != float64(record.Version) {
		t.Fatal("更新预设影响了另一节点的实例：", other)
	}
	writeConfig := map[string]any{"pathParams": map[string]any{"id": instance.ID, "fileId": "settings"}, "body": map[string]any{
		"requestId": batchID, "presetId": presetID, "presetRevision": 2, "scopeVersion": strings.Repeat("0", 64), "revision": "v1",
		"changes": []map[string]any{{"id": "1", "value": "42"}},
	}}
	// 受配用户到达原文件服务的目录校验，而不是被 MCP 另行限制角色。
	toolCall(ordinaryKey.Key, "getInstanceGameConfigs", logArgs, 409)
	toolCall(ordinaryKey.Key, "saveInstanceGameConfig", writeConfig, 409)
	archive := map[string]any{"pathParams": pathParams, "body": map[string]any{"expectedVersion": 3}}
	toolCall(ordinaryKey.Key, "archiveLocalGamePreset", archive, 403)
	if got := toolCall(adminKey.Key, "archiveLocalGamePreset", archive, 200); got["archived"] != true {
		t.Fatal(got)
	}
	if got := toolCall(ordinaryKey.Key, "getGamePreset", read, 200); got["archived"] != true {
		t.Fatal(got)
	}
	entries, err = auditStore.List(t.Context(), admin.ID, 0, 10)
	if err != nil || len(entries) != 6 {
		t.Fatal(entries, err)
	}
	for i, action := range []string{"archiveLocalGamePreset", "editInstance", "patchLocalGamePreset", "updateLocalGamePreset", "createLocalGamePreset"} {
		entry, err := auditStore.Get(t.Context(), entries[i].ID, admin.ID)
		wantTarget := presetID
		if action == "editInstance" {
			wantTarget = instance.ID
		}
		if err != nil || entry.Operation != action || entry.Transport != "mcp" || entry.TargetID != wantTarget || strings.Contains(fmt.Sprint(entry), "不进入审计的正文样本") {
			t.Fatal(entry, err)
		}
	}
	// 无节点的受配实例仍能通过 MCP 鉴权。撤销分配后读写均不可见。
	for _, test := range []struct {
		body, origin string
		want         int
	}{
		{`{"text":"test"}`, "", 403},
		{`{"text":"test","runId":null}`, "https://example.com", 400},
		{`{"text":"test","unexpected":true}`, "https://example.com", 400},
		{"{\"text\":\"\xff\"}", "https://example.com", 400},
		{`{"text":"test"}`, "https://example.com", 503},
	} {
		req := httptest.NewRequest(http.MethodPost, "https://example.com/api/v1/instances/"+instance.ID+"/console-input", strings.NewReader(test.body))
		req.AddCookie(&http.Cookie{Name: "gsm_session", Value: ordinarySession})
		req.Header.Set("Origin", test.origin)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != test.want {
			t.Fatalf("console-input: %d %s", response.Code, response.Body)
		}
	}
	commandArgs := map[string]any{"pathParams": logArgs["pathParams"], "body": map[string]any{"text": "say test"}}
	toolCall(ordinaryKey.Key, "getInstanceTerminalOutput", logArgs, 400)
	toolCall(ordinaryKey.Key, "sendInstanceConsoleCommand", commandArgs, 503)
	instance.MemberIDs, instance.GamePresetID = nil, presetID
	instance.Version += 2
	encoded, err = json.Marshal(instance)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.SaveInstance(t.Context(), instance.ID, instance.NodeID, instance.Provider, instance.RemoteID, encoded); err != nil {
		t.Fatal(err)
	}
	toolCall(ordinaryKey.Key, "getInstanceTerminalOutput", logArgs, 404)
	toolCall(ordinaryKey.Key, "sendInstanceConsoleCommand", commandArgs, 404)
	toolCall(ordinaryKey.Key, "getInstanceGameConfigs", logArgs, 404)
	toolCall(ordinaryKey.Key, "saveInstanceGameConfig", writeConfig, 404)
	verifyInstanceFileBatchMCP(t, app, ordinaryUser.ID, ordinaryKey.Key, nodeID, toolCall)
	verifySteamCMDConfigMCP(t, app, admin.ID, adminKey.Key, ordinaryKey.Key, toolCall)
	card, err := data.CreateTask(t.Context(), admin.ID, "fixture.task", "待确认的 Bug 任务")
	if err != nil {
		t.Fatal(err)
	}
	cardID := fmt.Sprint(card.ID)
	forceCancel := map[string]any{"pathParams": map[string]string{"taskId": cardID}, "body": map[string]bool{"confirmedBug": false}}
	listTarget := map[string]any{"query": map[string]any{"before": card.ID + 1, "limit": 1}}
	if page := toolCall(adminKey.Key, "listTasks", listTarget, 200); len(page["items"].([]any)) != 1 || page["items"].([]any)[0].(map[string]any)["id"] != float64(card.ID) {
		t.Fatal("移除前无法按原编号核对：", page)
	}
	toolCall(adminKey.Key, "forceCancelTask", forceCancel, 400)
	forceCancel["body"] = map[string]bool{"confirmedBug": true}
	toolCall(ordinaryKey.Key, "forceCancelTask", forceCancel, 404)
	toolCall(adminKey.Key, "forceCancelTask", forceCancel, 204)
	toolCall(adminKey.Key, "forceCancelTask", forceCancel, 404)
	if page := toolCall(adminKey.Key, "listTasks", listTarget, 200); len(page["items"].([]any)) != 0 && page["items"].([]any)[0].(map[string]any)["id"] == float64(card.ID) {
		t.Fatal("移除的任务仍出现在原编号的查询结果中：", page)
	}
	if page := toolCall(adminKey.Key, "listMyAudit", map[string]any{"query": map[string]int{"limit": 1}}, 200); !strings.Contains(fmt.Sprint(page), "强制取消面板任务：「"+card.Title+"」") {
		t.Fatal("MCP 未返回已移除任务的操作审计：", page)
	}
	operationID := "release-fixture"
	if err := data.WriteInstanceOperation(t.Context(), operationID, instance.NodeID, instance.ID, "needsReview", []byte(`{"status":"needsReview","action":"restart","steps":[{"taskId":"原节点任务"}]}`), true); err != nil {
		t.Fatal(err)
	}
	rack, err := data.SyncExternalTask(t.Context(), store.ExternalTaskUpdate{ExternalKey: "instance-op:" + operationID, OwnerID: ordinaryUser.ID, TaskType: "instance.restart", Title: "离线重启回执", Status: "interrupted"})
	if err != nil {
		t.Fatal(err)
	}
	releaseArgs := map[string]any{"pathParams": map[string]string{"taskId": fmt.Sprint(rack.ID)}}
	toolCall(ordinaryKey.Key, "releaseTask", releaseArgs, 403)
	lookup := map[string]any{"query": map[string]any{"scope": "all", "limit": 1, "before": rack.ID + 1}}
	if page := toolCall(adminKey.Key, "listTasks", lookup, 200); page["items"].([]any)[0].(map[string]any)["releaseSupported"] != true {
		t.Fatal("原任务应可解除：", page)
	}
	if got := toolCall(adminKey.Key, "releaseTask", releaseArgs, 200); got["id"] != float64(rack.ID) || got["status"] != "interrupted" || got["releaseSupported"] == true || !strings.Contains(fmt.Sprint(got["error"]), "结果未确认") {
		t.Fatal("没有按原号确认解除：", got)
	}
	fallback := map[string]any{"body": map[string]any{"kind": "instance-op", "operationId": operationID}}
	toolCall(ordinaryKey.Key, "releaseTaskOperation", fallback, 403)
	toolCall(adminKey.Key, "releaseTaskOperation", fallback, 204)
	if active, err := data.InstanceOperations(t.Context(), instance.ID, true); err != nil || len(active) != 0 {
		t.Fatal("MCP 成功后原占用仍存在：", active, err)
	}
	if page := toolCall(adminKey.Key, "listMyAudit", map[string]any{"query": map[string]int{"limit": 2}}, 200); strings.Count(fmt.Sprint(page), "operationCode:releaseTask") != 1 {
		t.Fatal("解除、查询或重复请求的审计不正确：", page)
	}
	entries, err = auditStore.List(t.Context(), admin.ID, 0, 1)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	if entry, err := auditStore.Get(t.Context(), entries[0].ID, admin.ID); err != nil || entry.TargetID != "instance-op:"+operationID || entry.Transport != "mcp" {
		t.Fatal("未审计原业务目标：", entry, err)
	}
	verifyInstanceEventsMCP(t, app, ordinaryUser.ID, ordinaryKey.Key, adminKey.Key, instance.NodeID, toolCall)
	if _, err := data.RevokeAPIKey(ordinaryUser.ID, ordinaryKey.ID); err != nil {
		t.Fatal(err)
	}
	revoked := httptest.NewRecorder()
	revokedRequest := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	revokedRequest.Header.Set("Authorization", "Bearer "+ordinaryKey.Key)
	protected.ServeHTTP(revoked, revokedRequest)
	if revoked.Code != http.StatusUnauthorized {
		t.Fatalf("撤销 API Key 后 MCP 仍可访问：状态=%d 正文=%s", revoked.Code, revoked.Body.String())
	}
}

type eventMCPWire struct {
	instances.Gateway
	node, remote string
	policy       any
	saves        int
}

func (w *eventMCPWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"native": {Events: true}}}, nil
}

func (w *eventMCPWire) Call(_ context.Context, node, provider, action, _ string, body map[string]any) (map[string]any, error) {
	if node != w.node || provider != instancewire.Native || body["instanceId"] != w.remote {
		return nil, fmt.Errorf("事件操作发到了错误的节点或实例")
	}
	switch action {
	case "instance.events.get":
	case "instance.events.save":
		w.saves++
		w.policy = body["events"]
	default:
		return nil, fmt.Errorf("意外的事件操作：%s", action)
	}
	return map[string]any{"instanceId": w.remote, "events": w.policy, "eventState": map[string]any{"circuitOpen": false}}, nil
}

func verifyInstanceEventsMCP(t *testing.T, app *server.Server, userID int64, key, adminKey, otherNode string, call func(string, string, map[string]any, int) map[string]any) {
	t.Helper()
	const node, id, remote = "events-node", "events-instance", "events-remote"
	if node == otherNode {
		t.Fatal("事件用例须使用另一个登记节点")
	}
	if err := app.Store.AddNode(t.Context(), store.Node{ID: node, Name: "事件节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: id, NodeID: node, Provider: instancewire.Native, RemoteID: remote, Name: "事件实例", Mode: "native", Version: 1, MemberIDs: []int64{userID}}
	write := func() {
		t.Helper()
		encoded, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		if err := app.Store.SaveInstance(t.Context(), r.ID, r.NodeID, r.Provider, r.RemoteID, encoded); err != nil {
			t.Fatal(err)
		}
	}
	write()
	old := app.Instances
	w := &eventMCPWire{node: node, remote: remote, policy: instances.EventPolicy{}}
	app.Instances = instances.New(app.Store, w, app.Audit, app.Logger)
	defer func() { app.Instances = old }()
	path := map[string]string{"id": id}
	read := map[string]any{"pathParams": path}
	if got := call(key, "getInstanceEvents", read, 200); got["supported"] != true || got["version"] != float64(1) {
		t.Fatal(got)
	}
	policy := instances.EventPolicy{CrashRestart: instances.CrashRestartPolicy{Enabled: true, Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}}
	save := map[string]any{"pathParams": path, "body": instances.EventsInput{Version: 1, Events: policy}}
	if got := call(key, "saveInstanceEvents", save, 200); got["version"] != float64(2) {
		t.Fatal(got)
	}
	call(key, "saveInstanceEvents", save, 409)
	if got := call(adminKey, "getInstanceEvents", read, 200); got["version"] != float64(2) ||
		got["events"].(map[string]any)["crashRestart"].(map[string]any)["enabled"] != true {
		t.Fatal(got)
	}
	r.Version, r.MemberIDs = 2, nil
	write()
	call(key, "getInstanceEvents", read, 404)
	save["body"] = instances.EventsInput{Version: 2, Events: policy}
	call(key, "saveInstanceEvents", save, 404)
	entries, err := app.Audit.List(t.Context(), userID, 0, 30)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range entries {
		if entry.Operation == "updateInstanceEvents" {
			count++
			if entry.Transport != "mcp" || entry.Outcome != "succeeded" {
				t.Fatal(entry)
			}
		}
	}
	if count != 1 || w.saves != 1 {
		t.Fatalf("事件只应有一次实际写入和一次审计：写入=%d 审计=%d", w.saves, count)
	}
}

type steamConfigTestNode struct {
	pb.UnimplementedNodeServiceServer
	pb.UnimplementedPluginManagementServiceServer
	id       string
	mu       sync.Mutex
	revision string
	jsonText string
}

func (n *steamConfigTestNode) GetNodeInfo(context.Context, *emptypb.Empty) (*pb.NodeInfo, error) {
	return &pb.NodeInfo{NodeId: n.id, BootId: "test-boot", ApiMajor: 1}, nil
}

func (n *steamConfigTestNode) ListPlugins(context.Context, *emptypb.Empty) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{BootId: "test-boot", SupportsConfigEdit: true, Installed: []*pb.InstalledPlugin{{
		Metadata: &pb.PluginMetadata{PluginId: instancewire.Steam, Name: "Steam 游戏部署"}, HasEditableConfig: true,
	}}}, nil
}

func (n *steamConfigTestNode) GetPluginConfig(_ context.Context, in *pb.GetPluginConfigRequest) (*pb.GetPluginConfigReply, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return &pb.GetPluginConfigReply{PluginId: in.PluginId, Revision: n.revision, JsonText: new(n.jsonText)}, nil
}

func (n *steamConfigTestNode) SavePluginConfig(_ context.Context, in *pb.SavePluginConfigRequest) (*pb.SavePluginConfigReply, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if in.ExpectedRevision != n.revision {
		return nil, status.Error(codes.FailedPrecondition, "配置版本已变化")
	}
	n.revision, n.jsonText = "reloaded-revision", in.GetJsonText()
	return &pb.SavePluginConfigReply{RequestId: in.RequestId, Revision: new(n.revision), Outcome: pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_RELOADED}, nil
}

func verifySteamCMDConfigMCP(t *testing.T, app *server.Server, user int64, admin, ordinary string, call func(string, string, map[string]any, int) map[string]any) {
	t.Helper()
	const prior = `{"disableSteamcmdSelfUpdate":true}`
	const desired = `{"disableSteamcmdSelfUpdate":false,"steamcmdDirectory":"C:\\private-mcp-test"}`
	register := func(node string) map[string]any {
		t.Helper()
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		fixture := &steamConfigTestNode{id: node, revision: "original-revision", jsonText: prior}
		grpcServer := grpc.NewServer()
		pb.RegisterNodeServiceServer(grpcServer, fixture)
		pb.RegisterPluginManagementServiceServer(grpcServer, fixture)
		go grpcServer.Serve(ln)
		t.Cleanup(grpcServer.Stop)
		if err := app.Store.AddNode(t.Context(), store.Node{ID: node, Name: node, Endpoint: "http://" + ln.Addr().String(), Token: "fixture-token"}, time.Now()); err != nil {
			t.Fatal(err)
		}
		return map[string]any{"pathParams": map[string]any{"nodeId": node, "pluginId": instancewire.Steam}}
	}
	first, other := register("steam-config-a"), register("steam-config-b")
	before, err := app.Audit.List(t.Context(), user, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	call(ordinary, "getNodePluginConfig", first, 403)
	read := call(admin, "getNodePluginConfig", first, 200)
	if read["jsonText"] != prior || read["revision"] != "original-revision" {
		t.Fatal(read)
	}
	write := maps.Clone(first)
	write["body"] = map[string]any{"expectedRevision": read["revision"], "jsonText": desired}
	call(ordinary, "saveNodePluginConfig", write, 403)
	if saved := call(admin, "saveNodePluginConfig", write, 200); saved["outcome"] != "reloaded" || saved["revision"] != "reloaded-revision" {
		t.Fatal(saved)
	}
	if got := call(admin, "getNodePluginConfig", first, 200); got["jsonText"] != desired || got["revision"] != "reloaded-revision" {
		t.Fatal(got)
	}
	if got := call(admin, "getNodePluginConfig", other, 200); got["jsonText"] != prior {
		t.Fatal("配置写入另一节点", got)
	}
	call(admin, "saveNodePluginConfig", write, 409)
	if got := call(admin, "getNodePluginConfig", first, 200); got["jsonText"] != desired {
		t.Fatal("过期版本覆盖了配置", got)
	}
	entries, err := app.Audit.List(t.Context(), user, 0, 20)
	if err != nil || len(entries) != len(before)+2 || entries[0].Operation != "saveNodePluginConfig" || entries[1].Operation != "saveNodePluginConfig" {
		t.Fatal(entries, err)
	}
	for _, e := range entries[:2] {
		entry, err := app.Audit.Get(t.Context(), e.ID, user)
		if err != nil || entry.Transport != "mcp" || !strings.Contains(entry.TargetID, "steam-config-a") || strings.Contains(fmt.Sprint(entry), "private-mcp-test") {
			t.Fatal(entry, err)
		}
	}
}

func verifyInstanceFileBatchMCP(t *testing.T, app *server.Server, member int64, key, node string, call func(string, string, map[string]any, int) map[string]any) {
	t.Helper()
	const instance, preview, execute = "50000000-0000-4000-8000-000000000011", "50000000-0000-4000-8000-000000000012", "50000000-0000-4000-8000-000000000013"
	const directory = "/srv/file-batch-mcp"
	wire := &fileBatchMCPWire{t: t, node: node, directory: directory, preview: preview, execute: execute}
	app.Instances = instances.New(app.Store, wire, app.Audit, app.Logger)
	record := instances.Record{ID: instance, NodeID: node, NodeName: "文件测试节点", Name: "文件测试实例", Provider: instancewire.Native, RemoteID: "remote-files", WorkDir: directory, Version: 1}
	save := func() {
		encoded, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		if err := app.Store.SaveInstance(t.Context(), instance, node, record.Provider, record.RemoteID, encoded); err != nil {
			t.Fatal(err)
		}
	}
	save()
	path := map[string]any{"id": instance}
	call(key, "listInstanceFiles", map[string]any{"pathParams": path}, 404)
	record.MemberIDs = []int64{member}
	save()
	baseline, err := app.Audit.List(t.Context(), member, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	page := call(key, "listInstanceFiles", map[string]any{"pathParams": path}, 200)
	if page["batchVersion"] != float64(1) {
		t.Fatal(page)
	}
	items := []map[string]any{{"path": "a", "target": "dest/a"}, {"path": "b", "target": "dest/b"}}
	input := map[string]any{"requestId": preview, "scopeVersion": page["scopeVersion"], "action": "move", "items": items, "preview": true}
	args := map[string]any{"pathParams": path, "body": input}
	bad := maps.Clone(input)
	bad["items"] = []map[string]any{{"path": "../outside", "target": "dest/a"}}
	call(key, "submitInstanceFileOperation", map[string]any{"pathParams": path, "body": bad}, 400)
	if r := call(key, "submitInstanceFileOperation", args, 202); r["id"] != preview {
		t.Fatal(r)
	}
	statusArgs := func(id string) map[string]any {
		return map[string]any{"pathParams": map[string]any{"id": instance, "op": id}}
	}
	if r := call(key, "getInstanceFileOperation", statusArgs(preview), 200); r["status"] != "completed" || !strings.Contains(fmt.Sprint(r["conflicts"]), "original") {
		t.Fatal(r)
	}
	entries, err := app.Audit.List(t.Context(), member, 0, 20)
	if err != nil || len(entries) != len(baseline) {
		t.Fatal("预检和查询不记业务审计", entries, err)
	}
	delete(input, "preview")
	input["requestId"], input["decisions"] = execute, []map[string]any{{"index": 0, "path": "dest/a", "revision": "original", "action": "replace"}}
	if r := call(key, "submitInstanceFileOperation", args, 200); r["id"] != execute || r["status"] != "needsReview" {
		t.Fatal(r)
	}
	if r := call(key, "getInstanceFileOperation", statusArgs(execute), 200); r["status"] != "failed" || !strings.Contains(fmt.Sprint(r["results"]), "目标版本已变化") || strings.Contains(fmt.Sprint(r), "/private") {
		t.Fatal(r)
	}
	if r := call(key, "getInstanceFileOperation", statusArgs(execute), 200); r["status"] != "failed" || wire.executions != 1 || wire.lookups != 1 {
		t.Fatal(r, wire.executions, wire.lookups)
	}
	entries, err = app.Audit.List(t.Context(), member, 0, 20)
	if err != nil || len(entries) != len(baseline)+2 || entries[0].Operation != "moveInstanceFile" || entries[1].Operation != "moveInstanceFile" || entries[0].Outcome != "结果：failed" || entries[1].Transport != "mcp" {
		t.Fatal(entries, err)
	}
	const upload = "50000000-0000-4000-8000-000000000014"
	uploadArgs := map[string]any{"pathParams": path, "body": map[string]any{"requestId": upload, "scopeVersion": page["scopeVersion"], "paths": []string{"incoming/a", "incoming/b"}}}
	if r := call(key, "createInstanceFileUploadBatch", uploadArgs, 200); r["id"] != upload || r["status"] != "pending" {
		t.Fatal(r)
	}
	if r := call(key, "getInstanceFileOperation", statusArgs(upload), 200); r["id"] != upload || r["batchClosed"] != false {
		t.Fatal(r)
	}
	if r := call(key, "finishInstanceFileUploadBatch", statusArgs(upload), 200); r["status"] != "failed" || r["batchClosed"] != true || !strings.Contains(fmt.Sprint(r["uploads"]), "notSubmitted") {
		t.Fatal(r)
	}
	call(key, "finishInstanceFileUploadBatch", statusArgs(upload), 200)
	entries, err = app.Audit.List(t.Context(), member, 0, 20)
	if err != nil || len(entries) != len(baseline)+4 || entries[0].Operation != "finishInstanceFileUploadBatch" || entries[1].Operation != "createInstanceFileUploadBatch" {
		t.Fatal(entries, err)
	}
	record.MemberIDs = nil
	save()
	call(key, "getInstanceFileOperation", statusArgs(execute), 404)
	call(key, "getInstanceFileOperation", statusArgs(upload), 404)
}

func TestCheckWebFS(t *testing.T) {
	hash := strings.Repeat("a", 64)
	metadata := func(version int, sha string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(fmt.Sprintf(`{"uiContractVersion":%d,"srcSha256":%q}`, version, sha))}
	}
	files := fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
		"build-meta.json":       metadata(requiredUIContractVersion, hash),
	}
	if _, err := checkWebFS(files); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, path string
		file       *fstest.MapFile
		want       string
	}{
		{"missing host", "index.html", nil, "index.html"},
		{"missing remote", "remote/remoteEntry.js", nil, "remoteEntry.js"},
		{"missing meta", "build-meta.json", nil, "build-meta.json"},
		{"invalid JSON", "build-meta.json", &fstest.MapFile{Data: []byte("{")}, "解析"},
		{"short hash", "build-meta.json", metadata(requiredUIContractVersion, hash[:63]), "srcSha256"},
		{"uppercase hash", "build-meta.json", metadata(requiredUIContractVersion, strings.ToUpper(hash)), "srcSha256"},
		{"old contract", "build-meta.json", metadata(requiredUIContractVersion-1, hash), "uiContractVersion"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := maps.Clone(files)
			if tc.file == nil {
				delete(bad, tc.path)
			} else {
				bad[tc.path] = tc.file
			}
			if _, err := checkWebFS(bad); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("期望错误包含 %q，实际为 %v", tc.want, err)
			}
		})
	}
}

func TestEmbeddedWebDistMatchesSource(t *testing.T) {
	for _, name := range []string{"src", "index.html", "package.json"} {
		if _, err := os.Lstat(filepath.Join("web", name)); os.IsNotExist(err) {
			t.Skipf("缺少 web/%s，跳过前端源码比对", name)
		} else if err != nil {
			t.Fatal(err)
		}
	}
	_, meta, err := embeddedWeb()
	if err != nil {
		t.Fatal(err)
	}
	got, err := hashWebSourceTree("web")
	if err != nil {
		t.Fatal(err)
	}
	if got != meta.SrcSHA256 {
		t.Fatalf("嵌入的 web/dist 落后于 web/src，请先运行 cd web && npm run build（嵌入 %s，源码 %s）", meta.SrcSHA256, got)
	}
}

// 与 web/scripts/write-build-meta.mjs 共用同一套路径排序和字节长度编码。
func hashWebSourceTree(root string) (string, error) {
	files := []string{"index.html", "package.json"}
	for _, name := range files {
		info, err := os.Lstat(filepath.Join(root, name))
		if err != nil {
			return "", err
		}
		if !info.Mode().IsRegular() {
			return "", fmt.Errorf("不是普通文件: %s", name)
		}
	}
	src, err := os.Lstat(filepath.Join(root, "src"))
	if err != nil {
		return "", err
	}
	if !src.IsDir() {
		return "", fmt.Errorf("不是目录: src")
	}
	web := os.DirFS(root)
	err = fs.WalkDir(web, "src", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("不是普通文件: %s", name)
		}
		if entry.Name() != ".DS_Store" {
			files = append(files, name)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	slices.Sort(files)
	hash := sha256.New()
	for _, name := range files {
		data, err := fs.ReadFile(web, name)
		if err != nil {
			return "", err
		}
		if utf8.Valid(data) && bytes.IndexByte(data, 0) < 0 {
			data = bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
		}
		fmt.Fprintf(hash, "%d:%s%d:", len(name), name, len(data))
		hash.Write(data)
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

func TestEmbeddedWebSourceHash(t *testing.T) {
	script, err := os.ReadFile("web/scripts/write-build-meta.mjs")
	if err != nil {
		t.Fatal(err)
	}
	fixture := func(t *testing.T) string {
		t.Helper()
		root := t.TempDir()
		for _, dir := range []string{"src", "scripts", "dist"} {
			if err := os.Mkdir(filepath.Join(root, dir), 0700); err != nil {
				t.Fatal(err)
			}
		}
		for name, data := range map[string][]byte{
			"scripts/write-build-meta.mjs": script,
			"index.html":                   []byte("首页"),
			"package.json":                 []byte("{}"),
		} {
			if err := os.WriteFile(filepath.Join(root, name), data, 0600); err != nil {
				t.Fatal(err)
			}
		}
		return root
	}
	runNode := func(t *testing.T, root string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, "node", filepath.Join(root, "scripts/write-build-meta.mjs")).CombinedOutput()
	}

	for _, tc := range []struct {
		name, crlf, lf string
		equal          bool
	}{
		{"binary", "\x00\r\n\xff", "\x00\n\xff", false},
		{"nul", "\x00\r\n", "\x00\n", false},
		{"invalidUTF8", "\r\n\xff", "\n\xff", false},
		{"text", "文本\r\n", "文本\n", true},
		{"bom", "\ufeff文本\r\n", "\ufeff文本\n", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := fixture(t)
			hash := func(data string) string {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, "src/sample"), []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
				got, err := hashWebSourceTree(root)
				if err != nil {
					t.Fatal(err)
				}
				if out, err := runNode(t, root); err != nil {
					t.Fatalf("node: %v\n%s", err, out)
				}
				raw, err := os.ReadFile(filepath.Join(root, "dist/build-meta.json"))
				if err != nil {
					t.Fatal(err)
				}
				var meta embeddedWebBuildMeta
				if err := json.Unmarshal(raw, &meta); err != nil {
					t.Fatal(err)
				}
				if got != meta.SrcSHA256 {
					t.Fatalf("Go=%s Node=%s", got, meta.SrcSHA256)
				}
				return got
			}
			if (hash(tc.crlf) == hash(tc.lf)) != tc.equal {
				t.Fatalf("CRLF 与 LF 指纹相同的预期为 %t", tc.equal)
			}
		})
	}
	for _, name := range []string{"src/link", "src/.DS_Store", "index.html", "package.json"} {
		t.Run("symlink/"+name, func(t *testing.T) {
			root := fixture(t)
			path := filepath.Join(root, name)
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			target := filepath.Join(root, "target")
			if err := os.WriteFile(target, []byte("{}"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, path); err != nil {
				t.Skipf("无法创建符号链接: %v", err)
			}
			want := "不是普通文件: " + name
			if _, err := hashWebSourceTree(root); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("Go 未明确拒绝 %s: %v", name, err)
			}
			if out, err := runNode(t, root); err == nil || !strings.Contains(string(out), want) {
				t.Errorf("Node 未明确拒绝 %s: %v\n%s", name, err, out)
			}
		})
	}
}

func TestEmbeddedWebIncludesBuiltAssets(t *testing.T) {
	files, _, err := embeddedWeb()
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"assets", "remote/assets"} {
		err := fs.WalkDir(os.DirFS("web/dist"), dir, func(name string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() {
				return nil
			}
			if _, err := fs.Stat(files, name); err != nil {
				t.Errorf("构建产物未嵌入 %s：%v", name, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestStaticRoutesServeMFAssetsAndSPA(t *testing.T) {
	gin.SetMode(gin.TestMode)
	files := fstest.MapFS{
		"index.html":                  {Data: []byte("host")},
		"assets/main.js":              {Data: []byte("main")},
		"assets/chunk.mjs":            {Data: []byte("mjs")},
		"remote/remoteEntry.js":       {Data: []byte("remote")},
		"remote/assets/chunk.wasm":    {Data: []byte("wasm")},
		"remote/assets/remote.css":    {Data: []byte("css")},
		"remote/assets/icon.woff2":    {Data: []byte("font2")},
		"remote/assets/icon.woff":     {Data: []byte("font")},
		"remote/assets/icon.ttf":      {Data: []byte("ttf")},
		"assets/main.js.map":          {Data: []byte("map")},
		"remote/assets/remote.js.map": {Data: []byte("map")},
		"remote/remote.html":          {Data: []byte("placeholder")},
		"remote/@mf-types.d.ts":       {Data: []byte("types")},
		"remote/@mf-types.zip":        {Data: []byte("types")},
	}
	for _, test := range []struct {
		path         string
		status       int
		contentType  string
		cacheControl string
		body         string
	}{
		{path: "/", status: http.StatusOK, contentType: "text/html; charset=utf-8", cacheControl: "no-cache", body: "host"},
		{path: "/assets/main.js", status: http.StatusOK, contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "main"},
		{path: "/assets/chunk.mjs", status: http.StatusOK, contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "mjs"},
		{path: "/remote/assets/chunk.wasm", status: http.StatusOK, contentType: "application/wasm", body: "wasm"},
		{path: "/remote/assets/remote.css", status: http.StatusOK, contentType: "text/css; charset=utf-8", body: "css"},
		{path: "/remote/assets/icon.woff2", status: http.StatusOK, contentType: "font/woff2", cacheControl: "public, max-age=31536000, immutable", body: "font2"},
		{path: "/remote/assets/icon.woff", status: http.StatusOK, contentType: "font/woff", cacheControl: "public, max-age=31536000, immutable", body: "font"},
		{path: "/remote/assets/icon.ttf", status: http.StatusOK, contentType: "font/ttf", cacheControl: "public, max-age=31536000, immutable", body: "ttf"},
		{path: "/assets/main.js.map", status: http.StatusOK, contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "map"},
		{path: "/remote/assets/remote.js.map", status: http.StatusOK, contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "map"},
		{path: "/remote/remoteEntry.js", status: http.StatusOK, contentType: "text/javascript; charset=utf-8", cacheControl: "no-cache", body: "remote"},
		{path: "/dashboard", status: http.StatusOK, contentType: "text/html; charset=utf-8", cacheControl: "no-cache", body: "host"},
		{path: "/remote/remote.html", status: http.StatusNotFound},
		{path: "/remote/@mf-types.d.ts", status: http.StatusNotFound},
		{path: "/remote/@mf-types.zip", status: http.StatusNotFound},
		{path: "/remote/missing.js", status: http.StatusNotFound},
		{path: "/api/v1/missing", status: http.StatusNotFound},
	} {
		t.Run(test.path, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			context.Request = httptest.NewRequest(http.MethodGet, test.path, nil)
			serveWeb(context, files)
			if recorder.Code != test.status {
				t.Fatalf("状态=%d，期望=%d，正文=%s", recorder.Code, test.status, recorder.Body.String())
			}
			if test.contentType != "" && recorder.Header().Get("Content-Type") != test.contentType {
				t.Fatalf("Content-Type=%q，期望=%q", recorder.Header().Get("Content-Type"), test.contentType)
			}
			if test.cacheControl != "" && recorder.Header().Get("Cache-Control") != test.cacheControl {
				t.Fatalf("Cache-Control=%q，期望=%q", recorder.Header().Get("Cache-Control"), test.cacheControl)
			}
			if test.body != "" && recorder.Body.String() != test.body {
				t.Fatalf("正文=%q，期望=%q", recorder.Body.String(), test.body)
			}
		})
	}
}
