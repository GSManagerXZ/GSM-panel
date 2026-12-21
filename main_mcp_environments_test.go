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
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type environmentMCPAgent struct {
	pb.NodeServiceClient
	pb.PluginManagementServiceClient
	pb.PluginServiceClient
	pb.TaskServiceClient
	node, boot string
	os         string
	actions    []*pb.Capability
	onInvoke   func(*pb.InvokeRequest) (*pb.InvokeReply, error)
	onTask     func(*pb.GetTaskRequest) (*pb.TaskStatus, error)
}

func (e *environmentMCPAgent) GetNodeInfo(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.NodeInfo, error) {
	return &pb.NodeInfo{NodeId: e.node, BootId: e.boot, ApiMajor: 1}, nil
}
func (e *environmentMCPAgent) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: e.actions}, nil
}
func (e *environmentMCPAgent) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	os := e.os
	if os == "" {
		os = "linux"
	}
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: os, Arch: "x86_64"}}, nil
}
func (e *environmentMCPAgent) Invoke(_ context.Context, r *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return e.onInvoke(r)
}
func (e *environmentMCPAgent) GetTask(_ context.Context, r *pb.GetTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return e.onTask(r)
}

func environmentMCPFields(m map[string]any) *structpb.Struct {
	s, err := structpb.NewStruct(m)
	if err != nil {
		panic(err)
	}
	return s
}
func environmentMCPProps(m map[string]any) map[string]any { return map[string]any{"properties": m} }
func environmentMCPAction(name string, async bool, schema map[string]any) *pb.Action {
	return &pb.Action{Name: name, Asynchronous: async, InputSchema: environmentMCPFields(schema)}
}
func environmentMCPCaps() []*pb.Capability {
	probe := environmentMCPAction("java.uninstallProbe", false, nil)
	probe.OutputSchema = environmentMCPFields(environmentMCPProps(map[string]any{"ready": map[string]any{"type": "boolean"}}))
	return []*pb.Capability{
		{PluginId: instancewire.Java, Actions: []*pb.Action{
			environmentMCPAction("java.catalog", false, nil), environmentMCPAction("java.list", false, nil), environmentMCPAction("java.challenge", false, nil),
			environmentMCPAction("java.respond", false, environmentMCPProps(map[string]any{"value": map[string]any{"writeOnly": true}})),
			environmentMCPAction("java.install", true, environmentMCPProps(map[string]any{
				"target":  environmentMCPProps(map[string]any{"major": map[string]any{"type": "integer"}}),
				"keyMode": map[string]any{"enum": []any{"challenge", "plaintext", "public"}},
			})),
			probe,
			environmentMCPAction("java.uninstall", true, environmentMCPProps(map[string]any{"environmentId": map[string]any{"type": "string", "format": "uuid"}})),
		}},
		{PluginId: instancewire.Docker, Actions: []*pb.Action{
			environmentMCPAction("engine.probe", false, nil), environmentMCPAction("image.list", false, nil),
			environmentMCPAction("image.pull", true, environmentMCPProps(map[string]any{"reference": map[string]any{"type": "string"}})),
			environmentMCPAction("image.remove", true, environmentMCPProps(map[string]any{
				"reference": map[string]any{"type": "string"}, "engineId": map[string]any{"type": "string"}, "expectedImageId": map[string]any{"type": "string"},
			})),
		}},
	}
}

func environmentMCPTaskReply(r *pb.InvokeRequest, id string) *pb.InvokeReply {
	return &pb.InvokeReply{RequestId: r.RequestId, Output: environmentMCPFields(nil), Task: &pb.TaskStatus{TaskId: id, RequestId: r.RequestId, PluginId: r.PluginId, Action: r.Action}}
}
func environmentMCPSyncReply(r *pb.InvokeRequest, out map[string]any) *pb.InvokeReply {
	return &pb.InvokeReply{RequestId: r.RequestId, Output: environmentMCPFields(out)}
}

type environmentMCPTask struct {
	req, plugin, action string
	output              map[string]any
	complete            func()
	completed           bool
}

func TestMCPEnvironmentsSubmitReadbackAndTerminalAudit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := t.Context()
	dir := t.TempDir()
	data, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	auditStore, err := audit.Open(filepath.Join(dir, "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer auditStore.Close()
	const password = "correct horse battery staple"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	admin, session, err := data.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminKey, err := data.CreateAPIKey(admin.ID, session, "mcp-env-admin")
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
	ordinaryKey, err := data.CreateAPIKey(ordinary.ID, ordinarySession, "mcp-env-user")
	if err != nil {
		t.Fatal(err)
	}
	const nodeID, otherNodeID = "60000000-0000-4000-8000-000000000001", "60000000-0000-4000-8000-000000000002"
	for _, n := range []store.Node{{ID: nodeID, Name: "Linux 环境节点"}, {ID: otherNodeID, Name: "Windows 环境节点"}} {
		if err := data.AddNode(ctx, n, time.Now()); err != nil {
			t.Fatal(err)
		}
	}

	var mu sync.Mutex
	jdkID := uuid.NewString()
	expectedRemoveID := "sha256:" + strings.Repeat("b", 64)
	javaItem := map[string]any{"environmentId": jdkID, "version": "21.0.7+6", "major": 21, "provider": "sponsor", "channel": "ga", "arch": "x86_64", "os": "linux", "state": "ready"}
	javaReady := true
	dockerTags := map[string]string{strings.TrimPrefix(instancewire.MinecraftImage, "docker.io/"): expectedRemoveID}
	submits := map[string]int{}
	tasks := map[string]*environmentMCPTask{}
	a := &environmentMCPAgent{node: nodeID, boot: uuid.NewString(), actions: environmentMCPCaps()}
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Action {
		case "java.uninstallProbe":
			return environmentMCPSyncReply(r, map[string]any{"ready": true}), nil
		case "java.list":
			rows := []any{}
			if javaReady {
				rows = append(rows, javaItem)
			}
			return environmentMCPSyncReply(r, map[string]any{"installations": rows}), nil
		case "java.uninstall":
			submits[r.Action]++
			environmentID := r.Input.AsMap()["environmentId"]
			taskID := uuid.NewString()
			tasks[taskID] = &environmentMCPTask{req: r.RequestId, plugin: instancewire.Java, action: r.Action,
				output: map[string]any{"environmentId": environmentID, "removed": true},
				complete: func() {
					javaReady = false
				}}
			return environmentMCPTaskReply(r, taskID), nil
		case "engine.probe":
			return environmentMCPSyncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": "engine-1"}), nil
		case "image.list":
			rows := []any{}
			for reference, id := range dockerTags {
				rows = append(rows, map[string]any{"id": id, "tags": []any{reference}})
			}
			return environmentMCPSyncReply(r, map[string]any{"images": rows}), nil
		case "image.pull":
			submits[r.Action]++
			reference, _ := r.Input.AsMap()["reference"].(string)
			imageID := "sha256:" + strings.Repeat("a", 64)
			taskID := uuid.NewString()
			tasks[taskID] = &environmentMCPTask{req: r.RequestId, plugin: instancewire.Docker, action: r.Action,
				output: map[string]any{"reference": reference, "id": imageID, "platform": "linux/amd64", "alreadyInstalled": false, "digests": []any{}},
				complete: func() {
					dockerTags[reference] = imageID
				}}
			return environmentMCPTaskReply(r, taskID), nil
		case "image.remove":
			submits[r.Action]++
			in := r.Input.AsMap()
			reference, _ := in["reference"].(string)
			imageID, _ := in["expectedImageId"].(string)
			engine, _ := in["engineId"].(string)
			taskID := uuid.NewString()
			tasks[taskID] = &environmentMCPTask{req: r.RequestId, plugin: instancewire.Docker, action: r.Action,
				output: map[string]any{"reference": reference, "engineId": engine, "id": imageID, "removed": true},
				complete: func() {
					delete(dockerTags, reference)
				}}
			return environmentMCPTaskReply(r, taskID), nil
		}
		t.Errorf("意外的节点动作：%s", r.Action)
		return nil, status.Error(codes.Unimplemented, "unexpected action")
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		mu.Lock()
		defer mu.Unlock()
		task := tasks[r.GetTaskId()]
		if task == nil {
			return nil, status.Error(codes.NotFound, "未找到原任务")
		}
		if !task.completed {
			task.completed = true
			if task.complete != nil {
				task.complete()
			}
		}
		return &pb.TaskStatus{TaskId: r.GetTaskId(), RequestId: task.req, PluginId: task.plugin, Action: task.action, State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: environmentMCPFields(task.output)}, nil
	}
	client := &agentclient.Client{Node: a, Plugins: a, Invoke: a, Tasks: a}
	const steamcmdDirectory = `C:\GSM\SteamCMD`
	steamToken := strings.Repeat("c", 64)
	steamInstalled := false
	windows := &environmentMCPAgent{node: otherNodeID, boot: uuid.NewString(), os: "windows", onTask: a.onTask,
		actions: []*pb.Capability{{PluginId: instancewire.Steam, Actions: []*pb.Action{
			environmentMCPAction("environment.get", false, nil), environmentMCPAction(instancewire.SteamcmdInstallSubmit, false, nil), environmentMCPAction("environment.install", true, nil),
		}}}}
	windows.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Action {
		case "environment.get":
			out := map[string]any{"platform": "windows", "steamcmdConfigToken": steamToken}
			if steamInstalled {
				out["steamcmdDirectory"], out["steamcmdManaged"], out["ready"] = steamcmdDirectory, true, true
			} else {
				out["steamcmdProblem"] = "directoryMissing"
			}
			return environmentMCPSyncReply(r, out), nil
		case instancewire.SteamcmdInstallSubmit:
			if r.Input.AsMap()["expectedSteamcmdConfigToken"] != steamToken {
				return nil, status.Error(codes.FailedPrecondition, "SteamCMD 配置版本错误")
			}
			submits[r.Action]++
			taskID := uuid.NewString()
			tasks[taskID] = &environmentMCPTask{req: r.RequestId, plugin: instancewire.Steam, action: "environment.install",
				output:   map[string]any{"installed": true, "steamcmdDirectory": steamcmdDirectory},
				complete: func() { steamInstalled = true }}
			return environmentMCPSyncReply(r, map[string]any{"task": map[string]any{"taskId": taskID, "requestId": r.RequestId, "pluginId": instancewire.Steam, "action": "environment.install"}}), nil
		}
		return nil, status.Error(codes.Unimplemented, r.Action)
	}
	windowsClient := &agentclient.Client{Node: windows, Plugins: windows, Invoke: windows, Tasks: windows}
	wire := instancewire.New(func(ctx context.Context, id string, f func(store.Node, *agentclient.Client) error) error {
		n, err := data.Node(ctx, id)
		if err != nil {
			return err
		}
		if id == otherNodeID {
			return f(n, windowsClient)
		}
		return f(n, client)
	})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := environments.New(data, wire, auditStore, logger, t.TempDir())
	app := &server.Server{Store: data, Audit: auditStore, Environments: svc, Version: "0.1.0", WebReady: true, Logger: logger}
	router, err := newPanelRouter(app, fstest.MapFS{
		"index.html": {Data: []byte("host")}, "remote/remoteEntry.js": {Data: []byte("remote")},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	runCtx, stop := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		svc.Run(runCtx)
	}()
	defer func() {
		stop()
		<-runDone
	}()

	callTool := func(key, tool string, args map[string]any) map[string]any {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": tool, "arguments": args},
		})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(payload))
		if key != "" {
			request.Header.Set("Authorization", "Bearer "+key)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		request.Header.Set("MCP-Protocol-Version", "2025-06-18")
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("MCP %s 传输状态=%d 正文=%s", tool, recorder.Code, recorder.Body.String())
		}
		var response struct {
			Result struct {
				StructuredContent map[string]any `json:"structuredContent"`
				IsError           bool           `json:"isError"`
			} `json:"result"`
			Error any `json:"error"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil || response.Result.StructuredContent == nil {
			t.Fatalf("MCP %s 未返回结构化回执：err=%v 正文=%s", tool, err, recorder.Body.String())
		}
		return response.Result.StructuredContent
	}
	statusOf := func(result map[string]any) int {
		t.Helper()
		code, ok := result["httpStatus"].(float64)
		if !ok {
			t.Fatalf("MCP 回执缺少 httpStatus：%v", result)
		}
		return int(code)
	}
	bodyOf := func(result map[string]any, wantStatus int) map[string]any {
		t.Helper()
		if got := statusOf(result); got != wantStatus {
			t.Fatalf("REST 回执状态=%d，期望 %d：%v", got, wantStatus, result)
		}
		body, ok := result["body"].(map[string]any)
		if !ok {
			t.Fatalf("REST 回执正文不是 JSON 对象：%v", result)
		}
		return body
	}

	unauthorized := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	unauthorized.Header.Set("Content-Type", "application/json")
	unauthorized.Header.Set("Accept", "application/json, text/event-stream")
	unauthorizedRecorder := httptest.NewRecorder()
	router.ServeHTTP(unauthorizedRecorder, unauthorized)
	if unauthorizedRecorder.Code != http.StatusUnauthorized {
		t.Fatalf("未认证 MCP 应返回 401：%d %s", unauthorizedRecorder.Code, unauthorizedRecorder.Body.String())
	}

	path := func(n, op string) map[string]any {
		return map[string]any{"pathParams": map[string]string{"nodeId": n, "operationId": op}}
	}
	javaReq, installReq, removeReq := uuid.NewString(), uuid.NewString(), uuid.NewString()
	javaBody := map[string]any{"requestId": javaReq, "environmentId": jdkID}
	installBody := map[string]any{"requestId": installReq, "imageId": "steam-games"}
	removeBody := map[string]any{"requestId": removeReq, "imageId": "minecraft-java", "expectedImageId": expectedRemoveID}
	steamReq := uuid.NewString()
	steamArgs := map[string]any{"pathParams": map[string]string{"nodeId": otherNodeID}, "body": map[string]any{"requestId": steamReq}}
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"uninstallNodeJava", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": javaBody}},
		{"installNodeDockerImage", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": installBody}},
		{"removeNodeDockerImage", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": removeBody}},
		{"installNodeSteamcmd", steamArgs},
		{"getNodeEnvironmentOperation", path(nodeID, javaReq)},
	} {
		if code := statusOf(callTool(ordinaryKey.Key, tc.tool, tc.args)); code != http.StatusForbidden {
			t.Fatalf("普通用户经 MCP 调用 %s 应返回 403，得到 %d", tc.tool, code)
		}
	}

	javaSubmit := callTool(adminKey.Key, "uninstallNodeJava", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": javaBody})
	javaOp := bodyOf(javaSubmit, http.StatusAccepted)
	if javaOp["operationId"] != javaReq || javaOp["kind"] != "java" || javaOp["action"] != "remove" || javaOp["taskId"] == "" {
		t.Fatalf("MCP 卸载 JDK 受理回执不正确：%v", javaOp)
	}
	installSubmit := callTool(adminKey.Key, "installNodeDockerImage", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": installBody})
	installOp := bodyOf(installSubmit, http.StatusAccepted)
	if installOp["operationId"] != installReq || installOp["kind"] != "docker" || installOp["target"] != "steam-games" || installOp["taskId"] == "" {
		t.Fatalf("MCP 安装镜像受理回执不正确：%v", installOp)
	}
	removeSubmit := callTool(adminKey.Key, "removeNodeDockerImage", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": removeBody})
	removeOp := bodyOf(removeSubmit, http.StatusAccepted)
	if removeOp["operationId"] != removeReq || removeOp["kind"] != "docker" || removeOp["action"] != "remove" || removeOp["taskId"] == "" {
		t.Fatalf("MCP 卸载镜像受理回执不正确：%v", removeOp)
	}
	readSteam := func(n string) map[string]any {
		return bodyOf(callTool(adminKey.Key, "getNodeEnvironments", map[string]any{"pathParams": map[string]string{"nodeId": n}}), http.StatusOK)
	}
	if got, ok := readSteam(otherNodeID)["steamcmd"].(map[string]any); !ok || got["state"] != "missing" {
		t.Fatalf("安装前应读取所选 Windows 节点的缺失态：%v", got)
	}
	if code := statusOf(callTool(adminKey.Key, "installNodeSteamcmd", map[string]any{
		"pathParams": map[string]string{"nodeId": otherNodeID}, "body": map[string]any{"requestId": "bad-uuid"},
	})); code != http.StatusBadRequest {
		t.Fatalf("MCP SteamCMD 安装应拒绝无效的请求号：%d", code)
	}
	steamOp := bodyOf(callTool(adminKey.Key, "installNodeSteamcmd", steamArgs), http.StatusAccepted)
	if steamOp["operationId"] != steamReq || steamOp["kind"] != "steamcmd" || steamOp["nodeId"] != otherNodeID || steamOp["taskId"] == nil {
		t.Fatalf("SteamCMD 安装受理必须绑定所选 Windows 节点：%v", steamOp)
	}

	readOp := func(n, id string) map[string]any {
		t.Helper()
		return bodyOf(callTool(adminKey.Key, "getNodeEnvironmentOperation", path(n, id)), http.StatusOK)
	}
	for req, want := range map[string]map[string]any{
		javaReq:    {"operationId": javaReq, "kind": "java", "action": "remove", "target": jdkID, "targetLabel": "Java 21.0.7+6"},
		installReq: {"operationId": installReq, "kind": "docker", "target": "steam-games"},
		removeReq:  {"operationId": removeReq, "kind": "docker", "action": "remove", "target": "minecraft-java"},
	} {
		got := readOp(nodeID, req)
		for key, value := range want {
			if got[key] != value {
				t.Fatalf("同号回读 %s 字段 %s=%v，期望 %v：%v", req, key, got[key], value, got)
			}
		}
	}
	replay := bodyOf(callTool(adminKey.Key, "uninstallNodeJava", map[string]any{"pathParams": map[string]string{"nodeId": nodeID}, "body": javaBody}), http.StatusAccepted)
	if replay["operationId"] != javaReq {
		t.Fatalf("相同请求号应返回原操作：%v", replay)
	}
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{{"getNodeEnvironmentOperation", path(otherNodeID, javaReq)}, {"getNodeEnvironmentOperation", path(nodeID, steamReq)}, {"getNodeJavaInstallOperation", path(nodeID, installReq)}} {
		if code := statusOf(callTool(adminKey.Key, tc.tool, tc.args)); code != http.StatusNotFound {
			t.Fatalf("跨节点或旧专查错配应返回 404：%s => %d", tc.tool, code)
		}
	}

	phases := map[string]string{}
	origins := map[string]string{javaReq: nodeID, installReq: nodeID, removeReq: nodeID, steamReq: otherNodeID}
	deadline := time.Now().Add(15 * time.Second)
	for len(phases) < len(origins) {
		for req, node := range origins {
			if _, done := phases[req]; done {
				continue
			}
			got := readOp(node, req)
			phase, _ := got["phase"].(string)
			if phase == "succeeded" {
				phases[req] = phase
			} else if phase == "failed" || phase == "cancelled" || phase == "needsReview" {
				t.Fatalf("原操作未按预期成功：%v", got)
			}
		}
		if len(phases) == len(origins) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待原任务终态超时：已完成=%v", phases)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if got, ok := readSteam(otherNodeID)["steamcmd"].(map[string]any); !ok || got["state"] != "installed" || got["directory"] != steamcmdDirectory {
		t.Fatalf("原安装完成后应重新读取同一节点并核实目录：%v", got)
	}
	mu.Lock()
	counts := map[string]int{"java.uninstall": submits["java.uninstall"], "image.pull": submits["image.pull"], "image.remove": submits["image.remove"], instancewire.SteamcmdInstallSubmit: submits[instancewire.SteamcmdInstallSubmit]}
	mu.Unlock()
	for action, count := range counts {
		if count != 1 {
			t.Fatalf("原节点动作 %s 只应派发一次，实际 %d", action, count)
		}
	}
	entries, err := auditStore.List(ctx, admin.ID, 0, 20)
	// 终态先写回执，再镜像任务卡和审计；读到终态不等于审计事务已提交。
	for err == nil && len(entries) < len(origins) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		entries, err = auditStore.List(ctx, admin.ID, 0, 20)
	}
	if err != nil {
		t.Fatal(err)
	}
	operations := map[string]int{}
	for _, entry := range entries {
		operations[entry.Operation]++
		if entry.Transport != "mcp" {
			t.Fatalf("环境终态审计来源应为 mcp：%+v", entry)
		}
		if entry.Outcome != "success" {
			t.Fatalf("环境终态审计结果应为 success：%+v", entry)
		}
	}
	for _, code := range []string{"uninstallJavaJdk", "installDockerImage", "removeDockerImage", "installNodeSteamcmd"} {
		if operations[code] != 1 {
			t.Fatalf("每种环境操作只应记录一次终态审计，%s=%d entries=%+v", code, operations[code], entries)
		}
	}
	if len(entries) != len(origins) {
		t.Fatalf("每项实际操作应有一条终态审计：%+v", entries)
	}
	if again := readOp(nodeID, javaReq); again["phase"] != "succeeded" {
		t.Fatalf("终态后按原号回读应保持成功：%v", again)
	}
	entries, err = auditStore.List(ctx, admin.ID, 0, 20)
	if err != nil || len(entries) != len(origins) {
		t.Fatalf("只读回执不得增加业务审计：%v %v", entries, err)
	}
	if ordinaryEntries, err := auditStore.List(ctx, ordinary.ID, 0, 10); err != nil || len(ordinaryEntries) != 0 {
		t.Fatalf("被拒绝的 MCP 调用不应产生业务审计：%v %v", ordinaryEntries, err)
	}
}
