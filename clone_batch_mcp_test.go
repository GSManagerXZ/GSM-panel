package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

const (
	cloneBatchGeneration = "mcp-gen-1"
	cloneBatchSource     = "/srv/instances/source"
	cloneBatchTarget     = "/srv/instances/clone-target"
	cloneBatchTarget2    = "/srv/instances/clone-target-2"
	cloneBatchTarget3    = "/srv/instances/clone-target-3"
	cloneBatchNewRemote  = "3f0f2c3a-0000-4000-8000-000000000003"
	cloneBatchSourceID   = "1f0f2c3a-0000-4000-8000-000000000001"
)

type cloneBatchCapsNode struct{ pb.NodeServiceClient }

func (cloneBatchCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	schema, err := structpb.NewStruct(map[string]any{"properties": map[string]any{
		"config": map[string]any{"properties": map[string]any{"mode": map[string]any{"enum": []any{"pty"}}}},
	}})
	if err != nil {
		return nil, err
	}
	return &pb.CapabilityList{Plugins: []*pb.Capability{
		{PluginId: instancewire.Native, PluginVersion: "0.3.12", StreamingMethods: []string{"/gsm.agent.v1.TerminalService/Attach"}, Actions: []*pb.Action{
			{Name: "instance.list"}, {Name: "instance.get"}, {Name: "instance.save", InputSchema: schema},
			{Name: "instance.start", Asynchronous: true}, {Name: "instance.stopGracefully", Asynchronous: true},
			{Name: "instance.controlCapabilities"}, {Name: "instance.events.get"}, {Name: "instance.events.save"},
			{Name: "instance.delete"}, {Name: "instance.purgeLocalData", Asynchronous: true},
		}},
		{PluginId: instancewire.Files, PluginVersion: "0.2.4", Actions: []*pb.Action{
			{Name: "file.list"}, {Name: "file.directoryCapabilities"}, {Name: "file.resolveDirectory"}, {Name: "file.createBoundDirectory"},
			{Name: "file.removeBoundDirectory.submit"}, {Name: "file.removeBoundDirectory", Asynchronous: true},
			{Name: instancewire.CloneDirectorySubmit}, {Name: instancewire.CloneDirectoryTask, Asynchronous: true},
			{Name: instancewire.CloneDirectoryProbe}, {Name: instancewire.CloneExportSubmit}, {Name: instancewire.CloneExportTask, Asynchronous: true},
			{Name: instancewire.CloneImportSubmit}, {Name: instancewire.CloneImportTask, Asynchronous: true},
		}},
	}}, nil
}

type cloneBatchInventory struct {
	pb.PluginManagementServiceClient
}

func (cloneBatchInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: "linux", Arch: "amd64"}}, nil
}

type cloneBatchInvoke func(*pb.InvokeRequest) (*pb.InvokeReply, error)

func (f cloneBatchInvoke) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return f(req)
}

func cloneBatchProbes(node string) cloneBatchInvoke {
	return func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		out := map[string]any{}
		switch req.GetAction() {
		case "file.directoryCapabilities":
			out = map[string]any{"nodeId": node, "generation": cloneBatchGeneration, "bindingVersion": float64(1), "cloneVersion": float64(1)}
		case "instance.list":
			out = map[string]any{"instances": []any{}}
		case "instance.controlCapabilities":
			out = map[string]any{"gracefulStop": true, "eventPolicy": true, "forceStop": true, "kill": true, "managedStdin": true, "stopOnStdinEof": true, "cpuCores": true}
		}
		data, err := structpb.NewStruct(out)
		if err != nil {
			return nil, err
		}
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: data}, nil
	}
}

func cloneBatchBinding(host string) map[string]any {
	return map[string]any{
		"hostPath": host, "filePath": "/srv/file" + host,
		"generation": cloneBatchGeneration, "canRemove": true,
		"proof": map[string]any{"identity": "inode:" + host, "birth": "birth:" + host},
	}
}

func cloneBatchFileBinding(file string) map[string]any {
	binding := cloneBatchBinding(strings.TrimPrefix(file, "/srv/file"))
	binding["filePath"], binding["hostPath"] = file, strings.TrimPrefix(file, "/srv/file")
	return binding
}

func cloneBatchReceipt(target string) map[string]any {
	return map[string]any{
		"nodeId":            "mcp-node",
		"source":            cloneBatchBinding(cloneBatchSource),
		"target":            cloneBatchBinding(target),
		"canonicalHostPath": target,
		"entries":           float64(3),
		"bytes":             float64(456),
		"excludedTopLevel":  []any{".gsm-mc-saves"},
	}
}

func cloneBatchBody(action string, input map[string]any) (map[string]any, error) {
	switch action {
	case "instance.events.get":
		return map[string]any{"instanceId": wireString(input, "instanceId"), "events": map[string]any{
			"crashRestart": map[string]any{"enabled": true, "condition": "on_failure", "delaySeconds": float64(5), "maxRetries": float64(3), "stableWindowSeconds": float64(60)},
			"autoStart":    map[string]any{"enabled": false, "delaySeconds": float64(0)}}}, nil
	case "instance.events.save":
		return map[string]any{"instanceId": wireString(input, "instanceId"), "events": input["events"], "eventState": map[string]any{}}, nil
	case "file.resolveDirectory":
		binding := cloneBatchBinding(wireString(input, "path"))
		if wireString(input, "view") == "file" {
			binding = cloneBatchFileBinding(wireString(input, "path"))
		}
		return map[string]any{"nodeId": "mcp-node", "binding": binding}, nil
	case "instance.delete":
		return map[string]any{"instanceId": wireString(input, "instanceId"), "deleted": true}, nil
	}
	return nil, errors.New("MCP 克隆测试未实现动作 " + action)
}

// cloneBatchGateway 以函数字段承载克隆链路；Capabilities 走真实节点探测。
type cloneBatchGateway struct {
	probe         *instancewire.Service
	onGet         func(id string) (instancewire.Snapshot, error)
	lostTarget    string            // 提交后断线、只按原号查证的克隆目标
	cancelTarget  string            // 需要保持复制中以便协作取消的克隆目标
	cloneTargets  map[string]string // 已实际受理的克隆提交：提交键 → 目标目录
	runningClones map[string]bool   // 提交键 → 保持复制中，供协作取消
	removals      map[string]any    // removeBound 提交输入的原目录绑定
	purgeTarget   map[string]string // purge 提交的原实例编号
}

func (g *cloneBatchGateway) Submit(_ context.Context, _, _, action, key string, input map[string]any) (string, error) {
	if action == instancewire.CloneDirectorySubmit {
		target := wireString(input, "target")
		if g.lostTarget != "" && target == g.lostTarget {
			return "", status.Error(codes.Unavailable, "transport lost")
		}
		g.cloneTargets[key] = target
		if g.cancelTarget != "" && target == g.cancelTarget {
			g.runningClones[key] = true
		}
	}
	if action == "file.removeBoundDirectory.submit" {
		g.removals[key] = input["expected"]
	}
	if action == "instance.purgeLocalData" {
		g.purgeTarget[key] = wireString(input, "instanceId")
	}
	return "task-" + key[:8], nil
}

func (g *cloneBatchGateway) Task(_ context.Context, _, _, action, key, id string) (instancewire.TaskResult, error) {
	switch action {
	case instancewire.CloneDirectorySubmit:
		// 从未受理的提交键没有原任务；按错误返回让调用方保持待核查，绝不重发。
		if _, submitted := g.cloneTargets[key]; !submitted {
			return instancewire.TaskResult{}, errors.New("节点未确认原任务")
		}
		if g.runningClones[key] {
			return instancewire.TaskResult{State: "running", TaskID: id}, nil
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: cloneBatchReceipt(g.cloneTargets[key])}, nil
	case "file.removeBoundDirectory.submit":
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: map[string]any{"nodeId": "mcp-node", "expected": g.removals[key], "removed": float64(1)}}, nil
	case "instance.purgeLocalData":
		return instancewire.TaskResult{State: "succeeded", TaskID: id, Result: map[string]any{"instanceId": g.purgeTarget[key], "logFilesRemoved": float64(2), "journalDirectoriesRemoved": float64(1)}}, nil
	}
	return instancewire.TaskResult{State: "running", TaskID: id}, nil
}

func (g *cloneBatchGateway) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	return g.probe.Capabilities(ctx, node)
}

func (g *cloneBatchGateway) List(context.Context, string, string) ([]instancewire.Snapshot, error) {
	return nil, nil
}

func (g *cloneBatchGateway) Get(_ context.Context, _, _, id string) (instancewire.Snapshot, error) {
	return g.onGet(id)
}

func (g *cloneBatchGateway) CloneDownloadTicket(context.Context, string, string, string) (string, string, error) {
	return "http://127.0.0.1:4941/gsm/file-transfer/private-test-ticket", "", nil
}

func (g *cloneBatchGateway) Call(ctx context.Context, node, _, action, key string, input map[string]any) (map[string]any, error) {
	if action == instancewire.CloneDirectoryProbe {
		return nil, status.Errorf(codes.Unavailable, "连接源节点失败，请核对对外主机和端口后重试：%v", input["url"])
	}
	if action == "instance.save" {
		return map[string]any{"instanceId": cloneBatchNewRemote, "name": wireString(input, "name"), "config": input["config"], "revision": float64(1), "state": "stopped"}, nil
	}
	return cloneBatchBody(action, input)
}

func (g *cloneBatchGateway) CancelTask(_ context.Context, _, _, _, _, id string) (instancewire.TaskResult, error) {
	return instancewire.TaskResult{State: "failed", Cancelled: true, TaskID: id}, nil
}

func (g *cloneBatchGateway) Directories(context.Context, string, string, string) (any, error) {
	return nil, nil
}

func wireString(data map[string]any, field string) string {
	value, _ := data[field].(string)
	return value
}

type cloneBatchFixture struct {
	app     *server.Server
	router  *gin.Engine
	gateway *cloneBatchGateway
	session *mcpSession
	cancel  func()
}

type mcpSession struct {
	t    *testing.T
	call func(keyName string, id int, tool string, arguments map[string]any) (int, map[string]any)
	next int
}

func (s *mcpSession) invoke(keyName, tool string, arguments map[string]any) (int, map[string]any) {
	s.next++
	return s.call(keyName, s.next, tool, arguments)
}

// admin 调用工具并要求外层 MCP 成功；返回结构化回执。
func (s *mcpSession) admin(tool string, arguments map[string]any) map[string]any {
	status, out := s.invoke("admin", tool, arguments)
	if status != http.StatusOK {
		s.t.Fatalf("%s 调用失败：%d %v", tool, status, out)
	}
	return out
}

func mcpStructured(t *testing.T, out map[string]any) map[string]any {
	t.Helper()
	if result, ok := out["result"].(map[string]any); ok {
		if structured, ok := result["structuredContent"].(map[string]any); ok {
			return structured
		}
	}
	if structured, ok := out["structuredContent"].(map[string]any); ok {
		return structured
	}
	t.Fatalf("缺少 structuredContent：%v", out)
	return nil
}

func mcpHTTPStatus(t *testing.T, out map[string]any) int {
	t.Helper()
	structured := mcpStructured(t, out)
	status, _ := structured["httpStatus"].(float64)
	return int(status)
}

func mcpBody(t *testing.T, out map[string]any) map[string]any {
	t.Helper()
	inner, _ := mcpStructured(t, out)["body"].(map[string]any)
	if inner == nil {
		t.Fatalf("回执缺少 JSON 正文：%v", out)
	}
	return inner
}

func newCloneBatchFixture(t *testing.T) *cloneBatchFixture {
	t.Helper()
	gin.SetMode(gin.TestMode)
	db, err := store.Open(filepath.Join(t.TempDir(), "mcp.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.AddNode(t.Context(), store.Node{ID: "mcp-node", Name: "MCP节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	source := instances.Record{ID: cloneBatchSourceID, NodeID: "mcp-node", NodeName: "MCP节点",
		Provider: instancewire.Native, RemoteID: "2f0f2c3a-0000-4000-8000-000000000002", Name: "源实例", Mode: "pty",
		Version: 1, Revision: 1, WorkDir: cloneBatchSource, GamePresetID: "builtin:vanilla", StopInput: "stop"}
	encoded, err := json.Marshal(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.SaveInstance(t.Context(), source.ID, source.NodeID, source.Provider, source.RemoteID, encoded); err != nil {
		t.Fatal(err)
	}
	gateway := &cloneBatchGateway{probe: instancewire.New(func(_ context.Context, node string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: node}, &agentclient.Client{Node: cloneBatchCapsNode{}, Plugins: cloneBatchInventory{}, Invoke: cloneBatchProbes(node)})
	}), cloneTargets: map[string]string{}, runningClones: map[string]bool{}, removals: map[string]any{}, purgeTarget: map[string]string{}}
	gateway.onGet = func(id string) (instancewire.Snapshot, error) {
		remote := map[string]string{source.RemoteID: cloneBatchSource, cloneBatchNewRemote: cloneBatchTarget}
		cwd, known := remote[id]
		if !known {
			return instancewire.Snapshot{}, errors.New("未知实例")
		}
		return instancewire.Snapshot{ID: id, Name: source.Name, Mode: "pty", Revision: 1, State: "stopped",
			Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": cwd, "recordLogs": true}}, nil
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	app := &server.Server{Store: db, Version: "test", Logger: logger}
	app.Instances = instances.New(db, gateway, nil, logger)
	router, err := newPanelRouter(app, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	go app.Instances.Run(ctx)
	f := &cloneBatchFixture{app: app, router: router, gateway: gateway, cancel: cancel}
	t.Cleanup(cancel)

	mcpServer, _, err := newMCPServer(app, router)
	if err != nil {
		t.Fatal(err)
	}
	handler := mcp.NewStreamableHTTPHandler(func(_ *http.Request) *mcp.Server { return mcpServer }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	protected := apiKeyHandler(app, handler)
	keys := map[string]string{}
	if _, err := db.CreateUser("ordinary", "correct horse battery staple", "user"); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"admin", "ordinary"} {
		u, session, err := db.Login(role, "correct horse battery staple", time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		key, err := db.CreateAPIKey(u.ID, session, "clone-batch")
		if err != nil {
			t.Fatal(err)
		}
		keys[role] = key.Key
	}
	f.session = &mcpSession{t: t, call: func(keyName string, id int, tool string, arguments map[string]any) (int, map[string]any) {
		payload := map[string]any{"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": arguments}}
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+keys[keyName])
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Accept", "application/json, text/event-stream")
		request.Header.Set("MCP-Protocol-Version", "2025-06-18")
		recorder := httptest.NewRecorder()
		protected.ServeHTTP(recorder, request)
		var response map[string]any
		_ = json.Unmarshal(recorder.Body.Bytes(), &response)
		return recorder.Code, response
	}}
	return f
}

func (f *cloneBatchFixture) pollOperation(t *testing.T, opID, want string, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		out := f.session.admin("getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": opID}})
		if mcpHTTPStatus(t, out) == http.StatusOK {
			body := mcpBody(t, out)
			if status, _ := body["status"].(string); status == want {
				return body
			}
		}
		if time.Now().After(deadline) {
			out := f.session.admin("getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": opID}})
			t.Fatalf("原操作未在期限内到达 %s：%v", want, mcpStructured(t, out))
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func TestCloneBatchMCPContract(t *testing.T) {
	f := newCloneBatchFixture(t)
	s := f.session

	// readMCPGuide 必须索引克隆与批量删除流程。
	guide := s.admin("readMCPGuide", map[string]any{})
	text := fmt.Sprint(guide)
	if !strings.Contains(text, "checkInstanceCloneConnectivity") || !strings.Contains(text, "cloneInstance") || !strings.Contains(text, "previewInstanceDeletionBatch") || !strings.Contains(text, "deleteInstanceBatch") {
		t.Fatal("使用指南缺少克隆或批量删除工具索引")
	}

	// 普通用户 API Key 一律 403（带齐合法参数，命中实例服务的超管校验）。
	ordinaryArgs := map[string]map[string]any{
		"checkInstanceCloneConnectivity": {"pathParams": map[string]any{"id": cloneBatchSourceID}, "body": map[string]any{"nodeId": "mcp-node"}},
		"cloneInstance":                  {"pathParams": map[string]any{"id": cloneBatchSourceID}, "body": map[string]any{"requestId": "0f0f2c3a-0000-4000-8000-000000000009", "name": "x", "workDir": cloneBatchTarget}},
		"cancelInstanceOperation":        {"pathParams": map[string]any{"op": "0f0f2c3a-0000-4000-8000-00000000000a"}},
		"previewInstanceDeletionBatch":   {"body": map[string]any{"instanceIds": []string{cloneBatchSourceID}, "thorough": false}},
		"deleteInstanceBatch":            {"body": map[string]any{"requestId": "0f0f2c3a-0000-4000-8000-00000000000b", "token": "x"}},
		"getInstanceDeleteBatch":         {"pathParams": map[string]any{"requestId": "0f0f2c3a-0000-4000-8000-00000000000c"}},
	}
	for tool, arguments := range ordinaryArgs {
		status, out := s.invoke("ordinary", tool, arguments)
		if status != http.StatusOK || mcpHTTPStatus(t, out) != http.StatusForbidden {
			t.Fatalf("%s 普通用户应 403：%d %v", tool, status, out)
		}
	}
	for _, tc := range []struct {
		node string
		want int
	}{{"mcp-node", http.StatusOK}, {"not-registered", http.StatusNotFound}} {
		checked := s.admin("checkInstanceCloneConnectivity", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID}, "body": map[string]any{"nodeId": tc.node}})
		if mcpHTTPStatus(t, checked) != tc.want {
			t.Fatalf("克隆预检应返回预期状态：%+v", checked)
		}
		if tc.want == http.StatusOK {
			body := mcpBody(t, checked)
			if body["reachable"] != true || body["sourceNodeId"] != "mcp-node" || body["targetNodeId"] != tc.node {
				t.Fatalf("连通性回执应返回源节点和目标节点编号，而不是源实例编号：%+v", body)
			}
		}
	}

	if err := f.app.Store.AddNode(t.Context(), store.Node{ID: "mcp-peer", Name: "Linux"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	probeFailed := s.admin("checkInstanceCloneConnectivity", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID}, "body": map[string]any{"nodeId": "mcp-peer"}})
	message := wireString(mcpBody(t, probeFailed), "error")
	if mcpHTTPStatus(t, probeFailed) != http.StatusConflict || !strings.Contains(message, "探测使用了回环地址") ||
		strings.Contains(message, "实例状态已变化") || strings.Contains(fmt.Sprint(probeFailed), "private-test-ticket") {
		t.Fatalf("跨节点检测应保留可操作的 409 提示且不返回票据：%+v", probeFailed)
	}

	// 管理员参数校验：空名称 400。
	bad := s.admin("cloneInstance", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID},
		"body": map[string]any{"requestId": "4f0f2c3a-0000-4000-8000-000000000004", "name": "", "workDir": cloneBatchTarget}})
	if mcpHTTPStatus(t, bad) != http.StatusBadRequest {
		t.Fatal("空名称应 400", bad)
	}

	// 正常克隆：202 受理，轮询原操作直到完成，并核对 clonedInstanceId。
	cloneID := "5f0f2c3a-0000-4000-8000-000000000005"
	accepted := s.admin("cloneInstance", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID},
		"body": map[string]any{"requestId": cloneID, "name": "克隆实例", "workDir": cloneBatchTarget}})
	if mcpHTTPStatus(t, accepted) != http.StatusAccepted {
		t.Fatal("克隆应 202 受理", accepted)
	}
	final := f.pollOperation(t, cloneID, "completed", 20*time.Second)
	cloned := wireString(final, "clonedInstanceId")
	if cloned == "" {
		t.Fatal("克隆完成回执应包含新实例编号", final)
	}

	// 断线按原号查证：提交回执丢失后原号幂等返回，绝不重发。
	f.gateway.onGet = func(id string) (instancewire.Snapshot, error) {
		cwd := cloneBatchSource
		if id == cloneBatchNewRemote {
			cwd = cloneBatchTarget
		}
		return instancewire.Snapshot{ID: id, Name: "源实例", Mode: "pty", Revision: 1, State: "stopped",
			Config: map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": cwd, "recordLogs": true}}, nil
	}
	const lostID = "6f0f2c3a-0000-4000-8000-000000000006"
	// 必须在提交前就登记断线目标：调度循环会在受理返回后立即尝试派发。
	f.gateway.lostTarget = cloneBatchTarget2
	lost := s.admin("cloneInstance", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID},
		"body": map[string]any{"requestId": lostID, "name": "断线克隆", "workDir": cloneBatchTarget2}})
	if mcpHTTPStatus(t, lost) != http.StatusAccepted {
		t.Fatal(lost)
	}
	replay := s.admin("cloneInstance", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID},
		"body": map[string]any{"requestId": lostID, "name": "断线克隆", "workDir": cloneBatchTarget2}})
	if mcpHTTPStatus(t, replay) != http.StatusAccepted || !strings.Contains(fmt.Sprint(replay), lostID) {
		t.Fatal("同请求号应幂等返回原操作", replay)
	}
	reviewed := f.pollOperation(t, lostID, "needsReview", 15*time.Second)
	if !strings.Contains(fmt.Sprint(reviewed), "不会重发") {
		t.Fatal("断线后应保持待核查并说明不重发", reviewed)
	}
	// 按管理员恢复路径解除面板占用，使源实例恢复空闲供后续批量删除。
	released := s.admin("releaseTaskOperation", map[string]any{"body": map[string]any{"kind": "instance-op", "operationId": lostID}})
	if mcpHTTPStatus(t, released) != http.StatusNoContent {
		t.Fatal("应可解除断线克隆的面板占用", released)
	}

	// 复制阶段的协作取消：预置该原任务保持复制中，等待 canCancel 后取消并按原号核对收尾。
	cancelID := "7f0f2c3a-0000-4000-8000-000000000007"
	f.gateway.cancelTarget = cloneBatchTarget3
	cancelAccepted := s.admin("cloneInstance", map[string]any{"pathParams": map[string]any{"id": cloneBatchSourceID},
		"body": map[string]any{"requestId": cancelID, "name": "取消克隆", "workDir": cloneBatchTarget3}})
	if mcpHTTPStatus(t, cancelAccepted) != http.StatusAccepted {
		t.Fatal(cancelAccepted)
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		out := s.admin("getInstanceOperation", map[string]any{"pathParams": map[string]any{"op": cancelID}})
		if mcpHTTPStatus(t, out) == http.StatusOK && mcpBody(t, out)["canCancel"] == true {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("复制阶段应可协作取消：%v", mcpStructured(t, out))
		}
		time.Sleep(300 * time.Millisecond)
	}
	delete(f.gateway.runningClones, cancelID)
	confirm := s.admin("cancelInstanceOperation", map[string]any{"pathParams": map[string]any{"op": cancelID}})
	if mcpHTTPStatus(t, confirm) != http.StatusAccepted {
		t.Fatal("协作取消应受理", confirm)
	}
	failed := f.pollOperation(t, cancelID, "failed", 15*time.Second)
	if !strings.Contains(fmt.Sprint(failed), "取消") {
		t.Fatal("取消后应明确收尾", failed)
	}

	// 批量删除闭环：预览 → 冷静期 → 确认 → 原号查询。
	preview := s.admin("previewInstanceDeletionBatch", map[string]any{"body": map[string]any{
		"instanceIds": []string{cloneBatchSourceID, cloned}, "thorough": true}})
	body := mcpBody(t, preview)
	token, _ := body["token"].(string)
	if canConfirm, _ := body["canConfirm"].(bool); !canConfirm || token == "" {
		t.Fatal("预览应签发令牌", preview)
	}
	notBeforeText, _ := body["notBefore"].(string)
	notBefore, err := time.Parse(time.RFC3339, notBeforeText)
	if err != nil {
		t.Fatal("notBefore 应为 RFC3339", body)
	}
	confirmInput := func() map[string]any {
		return map[string]any{"body": map[string]any{"requestId": "8f0f2c3a-0000-4000-8000-000000000008", "token": token}}
	}
	tooEarly := s.admin("deleteInstanceBatch", confirmInput())
	if mcpHTTPStatus(t, tooEarly) != http.StatusConflict {
		t.Fatal("冷静期未到应 409", tooEarly)
	}
	if rest := time.Until(notBefore) + 400*time.Millisecond; rest > 0 {
		time.Sleep(rest)
	}
	batch := s.admin("deleteInstanceBatch", confirmInput())
	if mcpHTTPStatus(t, batch) != http.StatusAccepted {
		t.Fatal("冷静期后应受理", batch)
	}
	const batchID = "8f0f2c3a-0000-4000-8000-000000000008"
	deadline = time.Now().Add(30 * time.Second)
	for {
		out := s.admin("getInstanceDeleteBatch", map[string]any{"pathParams": map[string]any{"requestId": batchID}})
		if mcpHTTPStatus(t, out) == http.StatusOK && wireString(mcpBody(t, out), "status") == "completed" {
			items, _ := mcpBody(t, out)["items"].([]any)
			if len(items) == 2 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("批量删除未在期限内完成：%v", mcpStructured(t, out))
		}
		time.Sleep(300 * time.Millisecond)
	}
}
