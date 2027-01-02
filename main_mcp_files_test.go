package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// mcpFilesWire 模拟节点文件权限及传输接口，面板端仍走真实 MCP 和 HTTP 路由。
type mcpFilesWire struct {
	instances.Gateway
	db                 *store.Store
	node               string
	workDir            string
	token              string
	mu                 sync.Mutex
	transfers          map[string]*pb.TransferStatus
	createSeen         int
	permissionRequests []string
}

func (w *mcpFilesWire) Get(_ context.Context, node, _, remote string) (instancewire.Snapshot, error) {
	if node != w.node {
		return instancewire.Snapshot{}, fmt.Errorf("意外访问其他节点 %s", node)
	}
	return instancewire.Snapshot{ID: remote, Config: map[string]any{"cwd": w.workDir}}, nil
}

func (w *mcpFilesWire) Call(_ context.Context, node, _, action, request string, in map[string]any) (map[string]any, error) {
	if node != w.node {
		return nil, fmt.Errorf("意外访问其他节点 %s", node)
	}
	switch action {
	case "file.instanceCapabilities":
		return map[string]any{"version": float64(1), "batchVersion": float64(1), "permissionsVersion": float64(1), "os": "linux", "nodeId": node, "generation": "mcp-files"}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": map[string]any{
			"hostPath": w.workDir, "filePath": "/sandbox", "generation": "mcp-files", "canRemove": false,
			"proof": map[string]any{"identity": "mcp-files-sandbox", "birth": "known"},
		}}, nil
	case "file.instance":
		switch in["operation"] {
		case "list":
			return map[string]any{"entries": []any{map[string]any{"name": "scripts", "kind": "directory", "size": "0", "mode": "750", "revision": "dir-v1"}}}, nil
		case "setPermissions":
			if in["path"] == "scripts" && in["kind"] == "directory" && in["revision"] == "dir-v1" && in["fileMode"] == "750" && in["recursive"] == true && in["directoryMode"] == nil {
				w.mu.Lock()
				w.permissionRequests = append(w.permissionRequests, request)
				w.mu.Unlock()
				return map[string]any{"taskId": "permissions-task"}, nil
			}
		}
	}
	return nil, fmt.Errorf("意外节点调用 %s：%v", action, in)
}

func (w *mcpFilesWire) Task(_ context.Context, node, plugin, action, request, task string) (instancewire.TaskResult, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if node != w.node || plugin != instancewire.Files || action != "file.instance.task" || task != "permissions-task" || len(w.permissionRequests) != 1 || request != w.permissionRequests[0] {
		return instancewire.TaskResult{}, fmt.Errorf("非原权限任务：%s / %s", request, task)
	}
	return instancewire.TaskResult{State: "succeeded", TaskID: task}, nil
}

func (w *mcpFilesWire) CreateFileTransfer(ctx context.Context, node, _ string, _ map[string]any, _, _ bool, now, until time.Time, _ uint64, _ string) (instancewire.FileTicket, error) {
	if node != w.node {
		return instancewire.FileTicket{}, fmt.Errorf("意外访问其他节点 %s", node)
	}
	n, err := w.db.Node(ctx, node)
	if err != nil {
		return instancewire.FileTicket{}, err
	}
	id := strings.ReplaceAll(uuid.NewString(), "-", "")
	expires := now.Add(time.Minute)
	if until.Before(expires) {
		expires = until
	}
	w.mu.Lock()
	w.createSeen++
	w.transfers[id] = &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_READY}
	w.mu.Unlock()
	return instancewire.FileTicket{
		ID: id, URL: n.Endpoint + "/gsm/file-transfer/" + id + "/" + w.token, ExpiresAt: expires,
		Proxy: &instancewire.FileProxyTarget{Registration: n.Registration, Endpoint: n.Endpoint, Fingerprint: n.Fingerprint, PanelDownloadLimitKiBps: n.PanelDownloadLimitKiBps},
	}, nil
}

func (w *mcpFilesWire) FileTransferStatus(_ context.Context, node, id string) (*pb.TransferStatus, error) {
	if node != w.node {
		return nil, fmt.Errorf("意外访问其他节点 %s", node)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	state, ok := w.transfers[id]
	if !ok {
		return nil, status.Error(codes.NotFound, "节点没有该传输")
	}
	return &pb.TransferStatus{TransferId: state.TransferId, State: state.State, BytesTransferred: state.BytesTransferred, TotalSize: state.TotalSize}, nil
}

func (w *mcpFilesWire) complete(id string, size uint64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if state, ok := w.transfers[id]; ok {
		state.State = pb.TransferState_TRANSFER_STATE_COMPLETE
		state.BytesTransferred = size
		state.TotalSize = &size
	}
}

type mcpFilesNode struct {
	wire     *mcpFilesWire
	download []byte
	mu       sync.Mutex
	gets     int
	puts     int
	uploaded []byte
	badPath  string
}

func (n *mcpFilesNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" {
		http.Error(w, "面板不应把客户端凭据或来源转发给节点", http.StatusBadRequest)
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if len(parts) != 4 || parts[0] != "gsm" || parts[1] != "file-transfer" || parts[3] != n.wire.token {
		http.Error(w, "票据地址无效", http.StatusNotFound)
		return
	}
	id := parts[2]
	switch r.Method {
	case http.MethodGet:
		n.mu.Lock()
		n.gets++
		n.mu.Unlock()
		n.wire.complete(id, uint64(len(n.download)))
		w.Header().Set("Content-Disposition", `attachment; filename="world.dat"`)
		w.Header().Set("Content-Length", strconv.Itoa(len(n.download)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(n.download)
	case http.MethodPut:
		data, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n.mu.Lock()
		n.puts++
		n.uploaded = append([]byte(nil), data...)
		n.mu.Unlock()
		n.wire.complete(id, uint64(len(data)))
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (n *mcpFilesNode) counts() (int, int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.gets, n.puts
}

func TestMCPFilesPermissionsAndTransfersOverHTTP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	data, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = data.Close() })
	history, err := audit.Open(filepath.Join(dir, "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	const password = "fixture-mcp-files-password"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateUser("user", password, "user"); err != nil {
		t.Fatal(err)
	}
	user, userSession, err := data.Login("user", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := data.CreateAPIKey(user.ID, userSession, "mcp-files")
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := data.CreateAPIKey(user.ID, userSession, "mcp-files-other")
	if err != nil {
		t.Fatal(err)
	}
	const nodeID = "mcp-files-node"
	const workDir = "/srv/mcp-files"
	downloadData := make([]byte, 5<<20+777)
	for i := range downloadData {
		downloadData[i] = byte(i*29 + (i>>9)*13 + 5)
	}
	uploadData := make([]byte, 5<<20+999)
	for i := range uploadData {
		uploadData[i] = byte(i*157 + (i>>7)*31 + 11)
	}
	wire := &mcpFilesWire{db: data, node: nodeID, workDir: workDir, token: strings.Repeat("b", 32), transfers: map[string]*pb.TransferStatus{}}
	node := &mcpFilesNode{wire: wire, download: downloadData}
	agent := httptest.NewServer(node)
	t.Cleanup(agent.Close)
	if err := data.AddNode(t.Context(), store.Node{ID: nodeID, Name: "MCP 文件节点", Endpoint: agent.URL}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := data.SetNodeFileTransferSettings(t.Context(), nodeID, true, 0); err != nil {
		t.Fatal(err)
	}
	record := instances.Record{ID: uuid.NewString(), NodeID: nodeID, NodeName: "MCP 文件节点", Name: "MCP 文件实例", Provider: instancewire.Native, RemoteID: uuid.NewString(), WorkDir: workDir, MemberIDs: []int64{user.ID}, Version: 1}
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.SaveInstance(t.Context(), record.ID, nodeID, record.Provider, record.RemoteID, encoded); err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	app := &server.Server{Store: data, Audit: history, Logger: logger, Version: "0.1.0", WebReady: true}
	app.Instances = instances.New(data, wire, history, logger)
	static := fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
	}
	router, err := newPanelRouter(app, static, nil)
	if err != nil {
		t.Fatal(err)
	}
	panel := httptest.NewServer(router)
	t.Cleanup(panel.Close)
	for _, tool := range []string{"listInstanceFiles", "submitInstanceFileOperation", "getInstanceFileOperation", "issueInstanceFileTransfer", "getInstanceFileTransfer"} {
		found := false
		for _, name := range app.MCPTools {
			if name == tool {
				found = true
			}
		}
		if !found {
			t.Fatalf("MCP 缺少工具 %s", tool)
		}
	}
	for _, tool := range []string{"downloadInstanceFileViaPanel", "uploadInstanceFileViaPanel"} {
		for _, name := range app.MCPTools {
			if name == tool {
				t.Fatalf("正文端点不应注册为 MCP 工具：%s", tool)
			}
		}
	}

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	call := func(key string, id int, tool string, args map[string]any) (int, map[string]any) {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": id, "method": "tools/call",
			"params": map[string]any{"name": tool, "arguments": args},
		})
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, panel.URL+"/mcp", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-06-18")
		resp, err := panel.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		var reply map[string]any
		if err := json.Unmarshal(body, &reply); err != nil {
			t.Fatalf("MCP %s 返回非 JSON：%v 正文=%s", tool, err, body)
		}
		return resp.StatusCode, reply
	}
	structured := func(tool string, reply map[string]any) map[string]any {
		t.Helper()
		result, _ := reply["result"].(map[string]any)
		out, _ := result["structuredContent"].(map[string]any)
		if out == nil || out["httpStatus"] == nil {
			t.Fatalf("MCP %s 缺少结构化回执：%v", tool, reply)
		}
		return out
	}
	bodyOf := func(tool string, out map[string]any, want int) map[string]any {
		t.Helper()
		if out["httpStatus"] != float64(want) {
			t.Fatalf("MCP %s httpStatus=%v，期望 %d：%v", tool, out["httpStatus"], want, out)
		}
		body, _ := out["body"].(map[string]any)
		return body
	}

	if code, guide := call(key.Key, 10, "readMCPGuide", map[string]any{}); code != http.StatusOK || !strings.Contains(fmt.Sprint(guide), "setPermissions") {
		t.Fatal("在线指南须说明如何调用权限编辑", code)
	}
	// 1. 真实 MCP JSON-RPC 读取权限能力和 scopeVersion。
	code, reply := call(key.Key, 1, "listInstanceFiles", map[string]any{"pathParams": map[string]any{"id": record.ID}})
	if code != http.StatusOK {
		t.Fatalf("MCP listInstanceFiles HTTP %d：%v", code, reply)
	}
	page := bodyOf("listInstanceFiles", structured("listInstanceFiles", reply), 200)
	scopeVersion, _ := page["scopeVersion"].(string)
	if scopeVersion == "" {
		t.Fatalf("MCP listInstanceFiles 未返回 scopeVersion：%v", page)
	}
	entries, _ := page["entries"].([]any)
	if page["permissionsVersion"] != float64(1) || len(entries) != 1 {
		t.Fatalf("MCP 未返回 Linux 权限能力或条目：%v", page)
	}
	entry := entries[0].(map[string]any)
	if entry["mode"] != "750" || entry["revision"] != "dir-v1" {
		t.Fatal(entry)
	}
	requestID := uuid.NewString()
	perm := map[string]any{"requestId": requestID, "scopeVersion": scopeVersion, "path": entry["name"], "kind": entry["kind"], "revision": entry["revision"], "action": "setPermissions", "fileMode": "750", "recursive": true}
	permissionsArgs := map[string]any{"pathParams": map[string]any{"id": record.ID}, "body": perm}
	_, reply = call(key.Key, 11, "submitInstanceFileOperation", permissionsArgs)
	if receipt := bodyOf("submitInstanceFileOperation", structured("submitInstanceFileOperation", reply), 202); receipt["status"] != "pending" || receipt["id"] != requestID {
		t.Fatal(receipt)
	}
	_, reply = call(key.Key, 12, "getInstanceFileOperation", map[string]any{"pathParams": map[string]any{"id": record.ID, "op": requestID}})
	if receipt := bodyOf("getInstanceFileOperation", structured("getInstanceFileOperation", reply), 200); receipt["status"] != "completed" || receipt["id"] != requestID {
		t.Fatal(receipt)
	}
	perm["requestId"], perm["kind"] = uuid.NewString(), "file"
	_, reply = call(key.Key, 13, "submitInstanceFileOperation", permissionsArgs)
	bodyOf("submitInstanceFileOperation", structured("submitInstanceFileOperation", reply), 400)
	wire.mu.Lock()
	permissionCount := len(wire.permissionRequests)
	wire.mu.Unlock()
	if permissionCount != 1 {
		t.Fatal("误把文件作为递归根时不得派发", permissionCount)
	}

	// 分别签发下载、上传代理票。
	issue := func(id int, direction string) (string, string) {
		t.Helper()
		code, reply := call(key.Key, id, "issueInstanceFileTransfer", map[string]any{
			"pathParams": map[string]any{"id": record.ID},
			"body":       map[string]any{"direction": direction, "path": "world.dat", "scopeVersion": scopeVersion},
		})
		if code != http.StatusOK {
			t.Fatalf("MCP issueInstanceFileTransfer HTTP %d：%v", code, reply)
		}
		ticket := bodyOf("issueInstanceFileTransfer", structured("issueInstanceFileTransfer", reply), 201)
		url, _ := ticket["url"].(string)
		ticketID, _ := ticket["id"].(string)
		want := "/api/v1/instances/" + record.ID + "/files/transfers/" + ticketID + "/content"
		if ticketID == "" || url != want {
			t.Fatalf("MCP 签发的%s代理票地址异常：id=%q url=%q 期望=%q", direction, ticketID, url, want)
		}
		return ticketID, url
	}
	downloadID, downloadURL := issue(2, "download")
	uploadID, uploadURL := issue(3, "upload")
	wire.mu.Lock()
	createSeen := wire.createSeen
	wire.mu.Unlock()
	if createSeen != 2 {
		t.Fatalf("节点签票调用次数=%d，期望 2", createSeen)
	}

	// 2. MCP 签发的下载票只能用同一 API Key 通过原 HTTP GET 消费；另一把同账号 Key 和浏览器 Cookie 均被拒绝。
	direct := func(method, target, authorization, session string, body io.Reader) (*http.Response, error) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, panel.URL+target, body)
		if err != nil {
			t.Fatal(err)
		}
		if authorization != "" {
			req.Header.Set("Authorization", authorization)
		}
		if session != "" {
			req.AddCookie(&http.Cookie{Name: "gsm_session", Value: session})
		}
		return panel.Client().Do(req)
	}
	read := func(resp *http.Response, err error, want int) []byte {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		body, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			t.Fatal(readErr)
		}
		if resp.StatusCode != want {
			t.Fatalf("HTTP %d，期望 %d，正文=%s", resp.StatusCode, want, body)
		}
		return body
	}
	send := func(method, target, authorization, session string, body io.Reader, want int) []byte {
		t.Helper()
		resp, err := direct(method, target, authorization, session, body)
		return read(resp, err, want)
	}
	if gets, _ := node.counts(); gets != 0 {
		t.Fatalf("签票阶段不应向节点下载正文，实际 %d 次", gets)
	}
	send(http.MethodGet, downloadURL, "Bearer "+otherKey.Key, "", nil, 404)
	send(http.MethodGet, downloadURL, "", userSession, nil, 404)
	if gets, _ := node.counts(); gets != 0 {
		t.Fatalf("被拒绝的下载请求到达节点 %d 次", gets)
	}
	resp, err := direct(http.MethodGet, downloadURL, "Bearer "+key.Key, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Length") != strconv.Itoa(len(downloadData)) ||
		resp.Header.Get("Content-Type") != "application/octet-stream" || resp.Header.Get("Content-Disposition") != `attachment; filename="world.dat"` {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("代理下载响应异常：HTTP %d headers=%v body=%s", resp.StatusCode, resp.Header, body)
	}
	downloaded, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil || !bytes.Equal(downloaded, downloadData) {
		t.Fatalf("代理下载正文与节点不一致：长度=%d 错误=%v", len(downloaded), err)
	}
	send(http.MethodGet, downloadURL, "Bearer "+key.Key, "", nil, 409)
	code, reply = call(key.Key, 4, "getInstanceFileTransfer", map[string]any{"pathParams": map[string]any{"id": record.ID, "op": downloadID}})
	if code != http.StatusOK {
		t.Fatalf("MCP getInstanceFileTransfer HTTP %d：%v", code, reply)
	}
	downStatus := bodyOf("getInstanceFileTransfer", structured("getInstanceFileTransfer", reply), 200)
	if downStatus["status"] != "completed" || downStatus["bytesTransferred"] != strconv.Itoa(len(downloadData)) {
		t.Fatalf("MCP 在原编号上核对的下载回执异常：%v", downStatus)
	}

	// 3. 同一 API Key 通过原 HTTP PUT 流式写入超过 5 MiB 的上传正文，再由 MCP 按原编号核对。
	resp, err = direct(http.MethodPut, uploadURL, "Bearer "+key.Key, "", bytes.NewReader(uploadData))
	read(resp, err, 204)
	node.mu.Lock()
	uploaded := append([]byte(nil), node.uploaded...)
	gets, puts := node.gets, node.puts
	node.mu.Unlock()
	if gets != 1 || puts != 1 || !bytes.Equal(uploaded, uploadData) {
		t.Fatalf("节点上传正文不一致：GET=%d PUT=%d 长度=%d 期望=%d", gets, puts, len(uploaded), len(uploadData))
	}
	send(http.MethodPut, uploadURL, "Bearer "+key.Key, "", bytes.NewReader([]byte("duplicate")), 409)
	code, reply = call(key.Key, 5, "getInstanceFileTransfer", map[string]any{"pathParams": map[string]any{"id": record.ID, "op": uploadID}})
	if code != http.StatusOK {
		t.Fatalf("MCP getInstanceFileTransfer HTTP %d：%v", code, reply)
	}
	upStatus := bodyOf("getInstanceFileTransfer", structured("getInstanceFileTransfer", reply), 200)
	if upStatus["status"] != "completed" || upStatus["bytesTransferred"] != strconv.Itoa(len(uploadData)) {
		t.Fatalf("MCP 在原编号上核对的上传回执异常：%v", upStatus)
	}
}
