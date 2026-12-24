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
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/tunnels"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// tunnelMCPState 是假 Agent 的穿透状态。所有字段都在 mu 下读写，模拟节点侧的唯一权威。
type tunnelMCPState struct {
	mu           sync.Mutex
	targets      []map[string]any
	tunnels      map[string]map[string]any
	tasks        map[string]*environmentMCPTask
	submits      map[string]int
	lookupsByKey int
	client       map[string]any
	snapshots    map[string]map[string]any
	lost         map[string]bool
	targetSaves  map[string]struct {
		input, receipt map[string]any
	}
	// loseNextCreate 让下一次创建任务在节点已受理后丢回执；createSubmits 只统计真实派发。
	loseNextCreate bool
	loseNextVerify bool
	createSubmits  int
	createByTunnel map[string]int
}

// submitTask 登记节点已受理的任务。lost 只丢回执，任务仍留在节点，供按原提交键查证。
func (s *tunnelMCPState) submitTask(r *pb.InvokeRequest, out map[string]any, complete func()) (*pb.InvokeReply, error) {
	s.submits[r.Action+"|"+r.RequestId]++
	taskID := uuid.NewString()
	s.tasks[taskID] = &environmentMCPTask{req: r.RequestId, plugin: r.PluginId, action: r.Action, output: out, complete: complete}
	if s.lost[r.RequestId] {
		return nil, status.Error(codes.Unavailable, "节点在返回任务回执前断线")
	}
	return environmentMCPTaskReply(r, taskID), nil
}

type tunnelMCPFixture struct {
	t            *testing.T
	db           *store.Store
	audit        *audit.Store
	router       *gin.Engine
	admin        store.User
	ordinary     store.User
	adminKey     string
	ordinaryKey  string
	adminSession string
	nodeID       string
	instanceA    string
	instanceB    string
	tunnel       *tunnels.Service
	state        *tunnelMCPState
}

func newTunnelMCPFixture(t *testing.T) *tunnelMCPFixture {
	t.Helper()
	gin.SetMode(gin.TestMode)
	ctx := t.Context()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	auditStore, err := audit.Open(filepath.Join(dir, "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = auditStore.Close() })
	const password = "tunnel-mcp-password"
	if err := db.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	admin, session, err := db.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminKey, err := db.CreateAPIKey(admin.ID, session, "tunnel-mcp-admin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateUser("ordinary", password, "user"); err != nil {
		t.Fatal(err)
	}
	ordinary, ordinarySession, err := db.Login("ordinary", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ordinaryKey, err := db.CreateAPIKey(ordinary.ID, ordinarySession, "tunnel-mcp-ordinary")
	if err != nil {
		t.Fatal(err)
	}

	const nodeID = "63000000-0000-4000-8000-000000000001"
	if err := db.AddNode(ctx, store.Node{ID: nodeID, Name: "穿透测试节点", Endpoint: "https://192.0.2.10:8443"}, time.Now()); err != nil {
		t.Fatal(err)
	}

	state := &tunnelMCPState{
		// 真实 network.tunnel 插件返回脱敏的 serverAddress（首字符 + ***），这里保持同样形状。
		targets: []map[string]any{{
			"providerId": "frp", "targetId": "frps-main", "name": "测试 FRPS",
			"serverAddress": "2***", "serverPort": float64(7000), "tlsMode": "system",
			"revision": "rev-1", "state": "online",
		}},
		tunnels:        map[string]map[string]any{},
		tasks:          map[string]*environmentMCPTask{},
		submits:        map[string]int{},
		lost:           map[string]bool{},
		targetSaves:    make(map[string]struct{ input, receipt map[string]any }),
		createByTunnel: map[string]int{},
		client: map[string]any{
			"providerId": "frp", "installed": true, "available": true, "version": "0.61.0",
			"sha256": strings.Repeat("a", 64), "cleanupPending": false,
			"release": map[string]any{
				"tag": "v0.61.0", "version": "0.61.0", "releaseId": "rel-1", "assetId": "asset-1",
				"asset": "frp_0.61.0_linux_amd64.tar.gz", "archiveSha256": strings.Repeat("b", 64), "size": float64(123456),
			},
			"lastCheck": nil,
		},
		snapshots: map[string]map[string]any{},
	}
	ports := []any{
		map[string]any{"hostPort": float64(25565), "hostIp": "::", "protocol": "tcp"},
		map[string]any{"hostPort": float64(25566), "hostIp": "0.0.0.0", "protocol": "udp"},
		map[string]any{"hostPort": float64(8080), "hostIp": "192.0.2.10", "protocol": "tcp"},
	}
	remoteA, remoteB := uuid.NewString(), uuid.NewString()
	state.snapshots[remoteA] = map[string]any{
		"instanceId": remoteA, "name": "受配实例", "state": "stopped", "revision": float64(1),
		"config": map[string]any{"mode": "docker", "networkMode": "bridge", "ports": ports},
	}
	state.snapshots[remoteB] = map[string]any{
		"instanceId": remoteB, "name": "未分配实例", "state": "stopped", "revision": float64(1),
		"config": map[string]any{"mode": "docker", "networkMode": "bridge", "ports": ports},
	}
	instanceA, instanceB := uuid.NewString(), uuid.NewString()
	for _, rec := range []instances.Record{
		{ID: instanceA, NodeID: nodeID, NodeName: "穿透测试节点", Provider: instancewire.Docker, RemoteID: remoteA, Name: "受配实例", Mode: "docker", WorkDir: "/srv/a", MemberIDs: []int64{ordinary.ID}, Version: 1, Revision: 1, State: "stopped"},
		{ID: instanceB, NodeID: nodeID, NodeName: "穿透测试节点", Provider: instancewire.Docker, RemoteID: remoteB, Name: "未分配实例", Mode: "docker", WorkDir: "/srv/b", Version: 1, Revision: 1, State: "stopped"},
	} {
		encoded, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.SaveInstance(ctx, rec.ID, rec.NodeID, rec.Provider, rec.RemoteID, encoded); err != nil {
			t.Fatal(err)
		}
	}

	agent := &environmentMCPAgent{node: nodeID, boot: uuid.NewString(), os: "linux", actions: []*pb.Capability{{
		PluginId: "network.tunnel",
		Actions: []*pb.Action{
			environmentMCPAction("tunnel.providers.list", false, nil),
			environmentMCPAction("tunnel.client.get", false, nil),
			environmentMCPAction("tunnel.targets.list", false, nil),
			environmentMCPAction("tunnel.target.save", false, nil),
			environmentMCPAction("tunnel.client.install", true, nil),
			environmentMCPAction("tunnel.client.checkUpdate", true, nil),
			environmentMCPAction("tunnel.client.update", true, nil),
			environmentMCPAction("tunnel.client.uninstall", true, nil),
			environmentMCPAction("tunnel.target.verify", true, nil),
			environmentMCPAction("tunnel.create", true, nil),
			environmentMCPAction("tunnel.setEnabled", true, nil),
			environmentMCPAction("tunnel.delete", true, nil),
		},
	}}}
	agent.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		state.mu.Lock()
		defer state.mu.Unlock()
		in := r.Input.AsMap()
		if r.PluginId == instancewire.Docker && r.Action == "instance.get" {
			id, _ := in["instanceId"].(string)
			snapshot, ok := state.snapshots[id]
			if !ok {
				return nil, status.Error(codes.NotFound, "未找到原实例")
			}
			return environmentMCPSyncReply(r, snapshot), nil
		}
		if r.PluginId != "network.tunnel" {
			return nil, status.Error(codes.Unimplemented, "意外插件："+r.PluginId)
		}
		switch r.Action {
		case "tunnel.providers.list":
			return environmentMCPSyncReply(r, map[string]any{"providers": []any{map[string]any{
				"providerId": "frp", "protocols": []any{"tcp", "udp"},
				"requiresClient": true, "requiresTarget": true, "platforms": []any{"windows", "linux"},
			}}}), nil
		case "tunnel.client.get":
			return environmentMCPSyncReply(r, state.client), nil
		case "tunnel.targets.list":
			rows := make([]any, 0, len(state.targets))
			for _, target := range state.targets {
				rows = append(rows, target)
			}
			return environmentMCPSyncReply(r, map[string]any{"targets": rows}), nil
		case "tunnel.target.save":
			targetID, _ := in["targetId"].(string)
			if prior, ok := state.targetSaves[r.RequestId]; ok {
				if tunnelMCPJSON(t, prior.input) != tunnelMCPJSON(t, in) {
					return nil, status.Error(codes.InvalidArgument, "保存请求号已用于其他参数")
				}
				return environmentMCPSyncReply(r, prior.receipt), nil
			}
			index := -1
			var priorRevision any
			for i, target := range state.targets {
				if target["targetId"] == targetID {
					index, priorRevision = i, target["revision"]
					break
				}
			}
			if in["expectedRevision"] != priorRevision {
				return nil, status.Error(codes.InvalidArgument, "服务端修订冲突，请先刷新")
			}
			for _, tunnel := range state.tunnels {
				if tunnel["targetId"] == targetID {
					return nil, status.Error(codes.InvalidArgument, "服务端已被隧道引用")
				}
			}
			host := in["serverAddress"].(string)
			view := map[string]any{
				"providerId": "frp", "targetId": targetID, "name": in["name"],
				"serverAddress": host[:1] + "***", "serverPort": in["serverPort"], "tlsMode": in["tlsMode"],
				"revision": fmt.Sprintf("rev-%d", len(state.targetSaves)+2), "state": "unknown",
			}
			if index >= 0 {
				state.targets[index] = view
			} else {
				state.targets = append(state.targets, view)
			}
			state.targetSaves[r.RequestId] = struct{ input, receipt map[string]any }{in, view}
			if state.lost[r.RequestId] {
				return nil, status.Error(codes.Unavailable, "节点保存后断线")
			}
			return environmentMCPSyncReply(r, view), nil
		case "tunnel.list":
			rows := []any{}
			for id, tunnel := range state.tunnels {
				if want, _ := in["tunnelId"].(string); want != "" && want != id {
					continue
				}
				if want, _ := in["targetId"].(string); want != "" && want != tunnel["targetId"] {
					continue
				}
				rows = append(rows, tunnel)
			}
			return environmentMCPSyncReply(r, map[string]any{"tunnels": rows, "deleted": []any{}}), nil
		case "tunnel.target.verify":
			for _, target := range state.targets {
				if target["targetId"] != in["targetId"] || target["revision"] != in["targetRevision"] {
					continue
				}
				out := map[string]any{}
				for k, v := range target {
					out[k] = v
				}
				out["state"], out["reason"] = "online", ""
				out["observedAt"] = "2026-12-23T08:00:00Z"
				if state.loseNextVerify {
					state.loseNextVerify = false
					state.lost[r.RequestId] = true
				}
				return state.submitTask(r, out, nil)
			}
			return nil, status.Error(codes.InvalidArgument, "服务端修订已变化，请刷新")
		case "tunnel.create":
			tunnelID, _ := in["tunnelId"].(string)
			localPort, _ := in["localPort"].(float64)
			publicPort, _ := in["publicPort"].(float64)
			if state.loseNextCreate {
				state.loseNextCreate = false
				state.lost[r.RequestId] = true
			}
			state.createSubmits++
			state.createByTunnel[tunnelID]++
			out := map[string]any{
				"tunnelId": tunnelID, "providerId": "frp", "requestId": r.RequestId,
				"targetId": in["targetId"], "targetRevision": in["targetRevision"],
				"protocol": in["protocol"], "localAddress": in["localAddress"],
				"localPort": localPort, "publicPort": publicPort,
				"enabled": true, "deleting": false, "state": "online", "reason": "",
				"revision": "rev-2", "observedAt": "2026-12-23T08:00:00Z",
			}
			return state.submitTask(r, out, func() { state.tunnels[tunnelID] = out })
		case "tunnel.setEnabled":
			tunnelID, _ := in["tunnelId"].(string)
			enabled, _ := in["enabled"].(bool)
			out := map[string]any{}
			for k, v := range state.tunnels[tunnelID] {
				out[k] = v
			}
			out["enabled"] = enabled
			if enabled {
				out["state"] = "online"
			} else {
				out["state"] = "disabled"
			}
			out["revision"] = "rev-3"
			out["requestId"] = r.RequestId
			return state.submitTask(r, out, func() { state.tunnels[tunnelID] = out })
		case "tunnel.delete":
			tunnelID, _ := in["tunnelId"].(string)
			out := map[string]any{
				"tunnelId": tunnelID, "providerId": "frp", "requestId": r.RequestId, "revision": "rev-4",
				"observedAt": "2026-12-23T08:00:00Z", "generation": "g-1",
				"deleted": true, "localRevoked": true, "upstreamConfirmed": false,
			}
			return state.submitTask(r, out, func() { delete(state.tunnels, tunnelID) })
		case "tunnel.client.install", "tunnel.client.update":
			out := map[string]any{}
			for k, v := range state.client {
				out[k] = v
			}
			out["installed"], out["available"] = true, true
			return state.submitTask(r, out, func() { state.client = out })
		case "tunnel.client.uninstall":
			out := map[string]any{}
			for k, v := range state.client {
				out[k] = v
			}
			out["installed"], out["cleanupPending"] = false, false
			return state.submitTask(r, out, func() { state.client = out })
		case "tunnel.client.checkUpdate":
			out := map[string]any{}
			for k, v := range state.client {
				out[k] = v
			}
			out["lastCheck"] = map[string]any{
				"release": out["release"], "candidateId": "cand-1", "checkedAt": "2026-12-23T08:00:00Z",
				"currentVersion": "0.61.0", "updateAvailable": false,
			}
			return state.submitTask(r, out, func() { state.client = out })
		}
		return nil, status.Error(codes.Unimplemented, "意外的穿透动作："+r.Action)
	}
	agent.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		state.mu.Lock()
		defer state.mu.Unlock()
		var task *environmentMCPTask
		var taskID string
		if id := r.GetTaskId(); id != "" {
			task, taskID = state.tasks[id], id
		} else if key := r.GetSubmissionKey(); key != nil {
			state.lookupsByKey++
			for id, candidate := range state.tasks {
				if candidate.plugin == key.GetPluginId() && candidate.action == key.GetAction() && candidate.req == key.GetRequestId() {
					task, taskID = candidate, id
					break
				}
			}
		}
		if task == nil {
			return nil, status.Error(codes.NotFound, "未找到原任务")
		}
		if !task.completed {
			task.completed = true
			if task.complete != nil {
				task.complete()
			}
		}
		return &pb.TaskStatus{
			TaskId: taskID, RequestId: task.req, PluginId: task.plugin, Action: task.action,
			State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: environmentMCPFields(task.output),
		}, nil
	}

	client := &agentclient.Client{Node: agent, Plugins: agent, Invoke: agent, Tasks: agent}
	wire := instancewire.New(func(ctx context.Context, id string, f func(store.Node, *agentclient.Client) error) error {
		n, err := db.Node(ctx, id)
		if err != nil {
			return err
		}
		if id != nodeID {
			return fmt.Errorf("测试未配置节点 %s", id)
		}
		return f(n, client)
	})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	instanceService := instances.New(db, wire, auditStore, logger)
	tunnelService := tunnels.New(db, instanceService, wire, auditStore, logger)
	app := &server.Server{
		Store: db, Audit: auditStore, Instances: instanceService, Tunnels: tunnelService,
		Logger: logger, Version: "0.1.0", WebReady: true,
	}
	router, err := newPanelRouter(app, fstest.MapFS{
		"index.html":            {Data: []byte("host")},
		"remote/remoteEntry.js": {Data: []byte("remote")},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	runCtx, stop := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		tunnelService.Run(runCtx)
	}()
	t.Cleanup(func() {
		stop()
		<-runDone
	})

	return &tunnelMCPFixture{
		t: t, db: db, audit: auditStore, router: router, admin: admin, ordinary: ordinary,
		adminKey: adminKey.Key, ordinaryKey: ordinaryKey.Key, adminSession: session, nodeID: nodeID,
		instanceA: instanceA, instanceB: instanceB, tunnel: tunnelService, state: state,
	}
}

func (f *tunnelMCPFixture) rpc(key, method string, params map[string]any) map[string]any {
	f.t.Helper()
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	if err != nil {
		f.t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(payload))
	if key != "" {
		request.Header.Set("Authorization", "Bearer "+key)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json, text/event-stream")
	request.Header.Set("MCP-Protocol-Version", "2025-06-18")
	recorder := httptest.NewRecorder()
	f.router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		f.t.Fatalf("MCP %s 传输状态=%d 正文=%s", method, recorder.Code, recorder.Body.String())
	}
	var response map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		f.t.Fatalf("MCP %s 返回非 JSON：%v 正文=%s", method, err, recorder.Body.String())
	}
	return response
}

func (f *tunnelMCPFixture) call(key, tool string, args map[string]any) map[string]any {
	f.t.Helper()
	response := f.rpc(key, "tools/call", map[string]any{"name": tool, "arguments": args})
	result, _ := response["result"].(map[string]any)
	structured, _ := result["structuredContent"].(map[string]any)
	if structured == nil {
		f.t.Fatalf("MCP %s 未返回结构化回执：%v", tool, response)
	}
	return structured
}

func (f *tunnelMCPFixture) rest(key, tool string, args map[string]any) (int, map[string]any) {
	f.t.Helper()
	structured := f.call(key, tool, args)
	code, ok := structured["httpStatus"].(float64)
	if !ok {
		f.t.Fatalf("MCP %s 回执缺少 httpStatus：%v", tool, structured)
	}
	body, _ := structured["body"].(map[string]any)
	return int(code), body
}

func (f *tunnelMCPFixture) expectStatus(key, tool string, args map[string]any, want int) map[string]any {
	f.t.Helper()
	code, body := f.rest(key, tool, args)
	if code != want {
		f.t.Fatalf("MCP %s 状态=%d，期望 %d：%v", tool, code, want, body)
	}
	return body
}

// browser 以同源浏览器会话调用 REST，用于仅浏览器可提交的服务端凭据保存入口。
func (f *tunnelMCPFixture) browser(session, method, path string, body any) (int, map[string]any) {
	f.t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			f.t.Fatal(err)
		}
		reader = bytes.NewReader(encoded)
	}
	request := httptest.NewRequest(method, path, reader)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://"+request.Host)
	request.AddCookie(&http.Cookie{Name: "gsm_session", Value: session})
	recorder := httptest.NewRecorder()
	f.router.ServeHTTP(recorder, request)
	var response map[string]any
	if recorder.Body.Len() > 0 {
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			f.t.Fatalf("REST %s %s 返回非 JSON：%v 正文=%s", method, path, err, recorder.Body.String())
		}
	}
	return recorder.Code, response
}

func (f *tunnelMCPFixture) toolNames(key string) map[string]bool {
	f.t.Helper()
	response := f.rpc(key, "tools/list", map[string]any{})
	result, _ := response["result"].(map[string]any)
	list, _ := result["tools"].([]any)
	names := map[string]bool{}
	for _, raw := range list {
		item, _ := raw.(map[string]any)
		if name, _ := item["name"].(string); name != "" {
			names[name] = true
		}
	}
	if len(names) == 0 {
		f.t.Fatalf("tools/list 未返回工具：%v", response)
	}
	return names
}

func (f *tunnelMCPFixture) guideText(key string) string {
	f.t.Helper()
	response := f.rpc(key, "tools/call", map[string]any{"name": "readMCPGuide", "arguments": map[string]any{}})
	result, _ := response["result"].(map[string]any)
	content, _ := result["content"].([]any)
	for _, raw := range content {
		item, _ := raw.(map[string]any)
		if text, ok := item["text"].(string); ok && text != "" {
			return text
		}
	}
	f.t.Fatalf("readMCPGuide 未返回指南正文：%v", response)
	return ""
}

// waitSucceeded 只按原编号轮询；needsReview 会等待后台对账，failed 等终态直接报错。
func (f *tunnelMCPFixture) waitSucceeded(ids ...string) map[string]map[string]any {
	f.t.Helper()
	deadline := time.Now().Add(25 * time.Second)
	out := map[string]map[string]any{}
	for len(out) < len(ids) {
		for _, id := range ids {
			if _, done := out[id]; done {
				continue
			}
			body := f.expectStatus(f.adminKey, "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": id}}, http.StatusOK)
			phase, _ := body["phase"].(string)
			switch phase {
			case "succeeded":
				out[id] = body
			case "failed", "cancelled", "partial":
				f.t.Fatalf("原操作 %s 未按预期成功：%v", id, body)
			}
		}
		if len(out) == len(ids) {
			break
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("等待原操作终态超时：已成功 %d/%d", len(out), len(ids))
		}
		time.Sleep(100 * time.Millisecond)
	}
	return out
}

func tunnelMCPItems(t *testing.T, body map[string]any) []map[string]any {
	t.Helper()
	raw, ok := body["items"].([]any)
	if !ok {
		t.Fatalf("回执缺少 items：%v", body)
	}
	items := make([]map[string]any, 0, len(raw))
	for _, one := range raw {
		item, ok := one.(map[string]any)
		if !ok {
			t.Fatalf("items 项不是对象：%v", one)
		}
		items = append(items, item)
	}
	return items
}

func tunnelMCPFindTunnel(t *testing.T, body map[string]any, id string) map[string]any {
	t.Helper()
	rows, ok := body["tunnels"].([]any)
	if !ok {
		t.Fatalf("列表缺少 tunnels：%v", body)
	}
	for _, raw := range rows {
		row, _ := raw.(map[string]any)
		if row["id"] == id {
			return row
		}
	}
	t.Fatalf("隧道列表缺少 %s：%v", id, body)
	return nil
}

func tunnelMCPJSON(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestMCPTunnelsGuideToolsAndScope(t *testing.T) {
	f := newTunnelMCPFixture(t)

	guide := f.guideText(f.adminKey)
	for _, want := range []string{
		"## 8. 内网穿透（FRP）", "saveTunnelTarget", "不注册为 MCP 工具", "已保存的脱敏配置 ID",
		"getTunnelOperation", "needsReview",
	} {
		if !strings.Contains(guide, want) {
			t.Fatalf("MCP 必读指南缺少 %q", want)
		}
	}

	tools := f.toolNames(f.adminKey)
	for _, name := range []string{
		"get_panel_version", "readMCPGuide", "listTunnels", "listInstanceTunnels",
		"getNodeTunnelOptions", "getInstanceTunnelOptions", "manageTunnelClient",
		"verifyTunnelTarget", "createInstanceTunnels", "manageTunnel", "getTunnelOperation",
	} {
		if !tools[name] {
			t.Fatalf("MCP 缺少工具 %s", name)
		}
	}
	if tools["saveTunnelTarget"] {
		t.Fatal("saveTunnelTarget 只能走浏览器凭据入口，不得注册为 MCP 工具")
	}
	unknown := f.rpc(f.adminKey, "tools/call", map[string]any{"name": "saveTunnelTarget", "arguments": map[string]any{}})
	if !strings.Contains(strings.ToLower(tunnelMCPJSON(t, unknown)), "unknown tool") {
		t.Fatalf("未登记的工具应被 MCP 拒绝：%v", unknown)
	}

	nodeArgs := map[string]any{"pathParams": map[string]any{"nodeId": f.nodeID}}
	options := f.expectStatus(f.adminKey, "getNodeTunnelOptions", nodeArgs, http.StatusOK)
	if options["nodeId"] != f.nodeID {
		t.Fatalf("节点选项未绑定目标节点：%v", options)
	}
	providers, _ := options["providers"].([]any)
	if len(providers) != 1 {
		t.Fatalf("节点选项应返回已注册驱动：%v", options)
	}
	provider, _ := providers[0].(map[string]any)
	if provider["providerId"] != "frp" || provider["requiresClient"] != true || provider["requiresTarget"] != true ||
		fmt.Sprint(provider["protocols"]) != "[tcp udp]" || fmt.Sprint(provider["platforms"]) != "[windows linux]" {
		t.Fatalf("驱动能力回执不正确：%v", provider)
	}
	client, _ := options["client"].(map[string]any)
	if client["installed"] != true || client["available"] != true || client["version"] != "0.61.0" || client["cleanupPending"] != false {
		t.Fatalf("管理员应读取完整的客户端状态：%v", client)
	}
	targets, _ := options["targets"].([]any)
	if len(targets) != 1 {
		t.Fatalf("节点选项应返回已保存服务端配置：%v", options)
	}
	target, _ := targets[0].(map[string]any)
	if target["targetId"] != "frps-main" || target["revision"] != "rev-1" || target["state"] != "online" {
		t.Fatalf("服务端配置回执不正确：%v", target)
	}
	for _, secret := range []string{"token", "caPem", "serverName"} {
		if strings.Contains(tunnelMCPJSON(t, options), `"`+secret+`"`) {
			t.Fatalf("节点选项泄露凭据字段 %s：%v", secret, options)
		}
	}

	instanceArgs := map[string]any{"pathParams": map[string]any{"id": f.instanceA}}
	instanceOptions := f.expectStatus(f.ordinaryKey, "getInstanceTunnelOptions", instanceArgs, http.StatusOK)
	if instanceOptions["nodeId"] != f.nodeID || instanceOptions["nodeAddress"] != "192.0.2.10" ||
		instanceOptions["localAddress"] != "::1" || instanceOptions["canUseCustomPort"] != false {
		t.Fatalf("实例选项应绑定所属节点并给出已核实的本机目标：%v", instanceOptions)
	}
	ports, _ := instanceOptions["ports"].([]any)
	if len(ports) != 3 {
		t.Fatalf("实例选项应带出 Docker 桥接的宿主端口：%v", instanceOptions)
	}
	for i, want := range []struct {
		protocol string
		port     int
	}{{"tcp", 25565}, {"udp", 25566}, {"tcp", 8080}} {
		port, _ := ports[i].(map[string]any)
		if port["protocol"] != want.protocol || port["localPort"] != float64(want.port) || port["verified"] != true {
			t.Fatalf("第 %d 个端口选项不正确：%v", i, port)
		}
		if _, has := port["address"]; has {
			t.Fatalf("端口选项不应暴露内部地址字段：%v", port)
		}
	}
	instanceClient, _ := instanceOptions["client"].(map[string]any)
	if instanceClient["sha256"] != "" || instanceClient["release"] != nil || instanceClient["lastCheck"] != nil {
		t.Fatalf("普通用户的实例选项不应返回客户端发行信息：%v", instanceClient)
	}

	empty := f.expectStatus(f.ordinaryKey, "listInstanceTunnels", instanceArgs, http.StatusOK)
	if rows, ok := empty["tunnels"].([]any); !ok || len(rows) != 0 {
		t.Fatalf("未创建时实例隧道列表应为空数组：%v", empty)
	}

	for _, tc := range []struct {
		name string
		tool string
		args map[string]any
		want int
	}{
		{"全局隧道列表", "listTunnels", map[string]any{}, http.StatusForbidden},
		{"节点选项", "getNodeTunnelOptions", nodeArgs, http.StatusForbidden},
		{"节点客户端维护", "manageTunnelClient", map[string]any{
			"pathParams": map[string]any{"nodeId": f.nodeID},
			"body":       map[string]any{"requestId": uuid.NewString(), "providerId": "frp", "action": "install"},
		}, http.StatusForbidden},
		{"验证服务端", "verifyTunnelTarget", map[string]any{
			"pathParams": map[string]any{"nodeId": f.nodeID, "targetId": "frps-main"},
			"body":       map[string]any{"requestId": uuid.NewString(), "providerId": "frp", "targetRevision": "rev-1"},
		}, http.StatusForbidden},
		{"未分配实例列表", "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceB}}, http.StatusNotFound},
		{"未分配实例选项", "getInstanceTunnelOptions", map[string]any{"pathParams": map[string]any{"id": f.instanceB}}, http.StatusNotFound},
		{"未分配实例创建", "createInstanceTunnels", map[string]any{
			"pathParams": map[string]any{"id": f.instanceB},
			"body": map[string]any{
				"requestId": uuid.NewString(), "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
				"rows": []any{map[string]any{"protocol": "tcp", "localPort": 25565, "publicPort": 15565}},
			},
		}, http.StatusNotFound},
		{"不存在的原操作", "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": uuid.NewString()}}, http.StatusNotFound},
	} {
		if got, body := f.rest(f.ordinaryKey, tc.tool, tc.args); got != tc.want {
			t.Fatalf("普通用户%s应返回 %d，实际 %d：%v", tc.name, tc.want, got, body)
		}
	}

	badRequestID := uuid.NewString()
	code, body := f.rest(f.ordinaryKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceA},
		"body": map[string]any{
			"requestId": badRequestID, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
			"rows": []any{map[string]any{"protocol": "tcp", "localPort": 9999, "publicPort": 19999}},
		},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("普通用户发布未核实端口应返回 400，实际 %d：%v", code, body)
	}
	f.state.mu.Lock()
	submitted := f.state.submits["tunnel.create|"+badRequestID]
	f.state.mu.Unlock()
	if submitted != 0 {
		t.Fatalf("未核实端口不应向节点提交任务：%d", submitted)
	}
}

func TestMCPTunnelsCreateReceiptsAndIPv6Endpoint(t *testing.T) {
	f := newTunnelMCPFixture(t)
	ctx := t.Context()

	verifyReq := uuid.NewString()
	verifyResp := f.expectStatus(f.adminKey, "verifyTunnelTarget", map[string]any{
		"pathParams": map[string]any{"nodeId": f.nodeID, "targetId": "frps-main"},
		"body":       map[string]any{"requestId": verifyReq, "providerId": "frp", "targetRevision": "rev-1"},
	}, http.StatusAccepted)
	if verifyResp["id"] != verifyReq || verifyResp["phase"] != "running" {
		t.Fatalf("验证服务端应返回原编号的受理回执：%v", verifyResp)
	}

	adminCreateReq := uuid.NewString()
	adminCreateBody := map[string]any{
		"requestId": adminCreateReq, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
		"rows": []any{map[string]any{"protocol": "tcp", "localPort": 25565, "publicPort": 25565}},
	}
	adminCreateResp := f.expectStatus(f.adminKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceB}, "body": adminCreateBody,
	}, http.StatusAccepted)
	if adminCreateResp["id"] != adminCreateReq || adminCreateResp["phase"] != "running" {
		t.Fatalf("管理员创建应返回原编号的受理回执：%v", adminCreateResp)
	}
	adminItems := tunnelMCPItems(t, adminCreateResp)
	if len(adminItems) != 1 || adminItems[0]["taskId"] == nil || adminItems[0]["taskId"] == "" {
		t.Fatalf("创建回执应逐条带出节点任务编号：%v", adminItems)
	}
	tunnelB, _ := adminItems[0]["tunnelId"].(string)
	if _, err := uuid.Parse(tunnelB); err != nil {
		t.Fatalf("隧道编号应为面板预分配的 UUID：%q", tunnelB)
	}

	userCreateReq := uuid.NewString()
	userCreateBody := map[string]any{
		"requestId": userCreateReq, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
		"rows": []any{map[string]any{"protocol": "tcp", "localPort": 25565, "publicPort": 15565}},
	}
	userCreateResp := f.expectStatus(f.ordinaryKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceA}, "body": userCreateBody,
	}, http.StatusAccepted)
	if userCreateResp["id"] != userCreateReq || userCreateResp["phase"] != "running" {
		t.Fatalf("受配普通用户在自己实例创建应返回原编号的受理回执：%v", userCreateResp)
	}
	tunnelA, _ := tunnelMCPItems(t, userCreateResp)[0]["tunnelId"].(string)

	lostReq := uuid.NewString()
	f.state.mu.Lock()
	f.state.loseNextCreate = true
	f.state.mu.Unlock()
	lostBody := map[string]any{
		"requestId": lostReq, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
		"rows": []any{map[string]any{"protocol": "udp", "localPort": 25566, "publicPort": 35566}},
	}
	lostResp := f.expectStatus(f.adminKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceB}, "body": lostBody,
	}, http.StatusAccepted)
	if lostResp["id"] != lostReq || lostResp["phase"] != "needsReview" {
		t.Fatalf("节点已受理但回执丢失时应保留待核对：%v", lostResp)
	}
	lostItems := tunnelMCPItems(t, lostResp)
	if lostItems[0]["phase"] != "needsReview" || lostItems[0]["taskId"] != nil || lostResp["error"] == nil {
		t.Fatalf("丢回执的条目不应伪造任务编号或成功：%v", lostResp)
	}
	lostTunnel, _ := lostItems[0]["tunnelId"].(string)
	if _, err := uuid.Parse(lostTunnel); err != nil {
		t.Fatalf("丢回执的创建仍应留下稳定的隧道编号：%q", lostTunnel)
	}

	done := f.waitSucceeded(verifyReq, adminCreateReq, userCreateReq, lostReq)
	if got := tunnelMCPItems(t, done[verifyReq])[0]; got["phase"] != "succeeded" || got["output"] == nil {
		t.Fatalf("服务端验证终态应保留 Agent 结果：%v", done[verifyReq])
	}
	lostItem := tunnelMCPItems(t, done[lostReq])[0]
	if lostItem["phase"] != "succeeded" || lostItem["taskId"] == nil || lostItem["taskId"] == "" {
		t.Fatalf("丢回执后应按原提交键恢复节点任务并收敛：%v", lostItem)
	}
	lostOutput, _ := lostItem["output"].(map[string]any)
	if lostOutput["state"] != "online" || lostOutput["tunnelId"] != lostTunnel || lostOutput["providerId"] != "frp" {
		t.Fatalf("终态应保留 Agent 脱敏任务结果：%v", lostItem)
	}

	f.state.mu.Lock()
	lostSubmits := f.state.createByTunnel[lostTunnel]
	createSubmits := f.state.createSubmits
	lookups := f.state.lookupsByKey
	f.state.mu.Unlock()
	if lostSubmits != 1 || createSubmits != 3 {
		t.Fatalf("丢回执后不得重发创建：原请求=%d 总创建派发=%d", lostSubmits, createSubmits)
	}
	if lookups == 0 {
		t.Fatal("丢回执的恢复应按原提交键查询节点任务")
	}

	replay := f.expectStatus(f.adminKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceB}, "body": lostBody,
	}, http.StatusAccepted)
	if replay["id"] != lostReq || replay["phase"] != "succeeded" {
		t.Fatalf("相同请求号重放应返回原终态：%v", replay)
	}
	conflictBody := map[string]any{
		"requestId": lostReq, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-1",
		"rows": []any{map[string]any{"protocol": "udp", "localPort": 25566, "publicPort": 35567}},
	}
	if code, body := f.rest(f.adminKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceB}, "body": conflictBody,
	}); code != http.StatusConflict {
		t.Fatalf("相同请求号但参数不同应返回 409，实际 %d：%v", code, body)
	}
	f.state.mu.Lock()
	lostSubmits = f.state.createByTunnel[lostTunnel]
	f.state.mu.Unlock()
	if lostSubmits != 1 {
		t.Fatalf("重放或冲突核对不得再次向节点提交创建：%d", lostSubmits)
	}

	if code, body := f.rest(f.ordinaryKey, "manageTunnel", map[string]any{
		"pathParams": map[string]any{"tunnelId": tunnelB},
		"body":       map[string]any{"requestId": uuid.NewString(), "action": "disable", "expectedRevision": "rev-2"},
	}); code != http.StatusNotFound {
		t.Fatalf("普通用户不能管理未分配实例的隧道：%d %v", code, body)
	}
	if code, body := f.rest(f.ordinaryKey, "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": adminCreateReq}}); code != http.StatusNotFound {
		t.Fatalf("普通用户不能查看未分配实例的原操作：%d %v", code, body)
	}
	if got := f.expectStatus(f.ordinaryKey, "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": userCreateReq}}, http.StatusOK); got["phase"] != "succeeded" {
		t.Fatalf("普通用户应能查看自己发起的原操作：%v", got)
	}
	if got := f.expectStatus(f.adminKey, "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": userCreateReq}}, http.StatusOK); got["phase"] != "succeeded" {
		t.Fatalf("管理员应能核对全部原操作：%v", got)
	}

	userList := f.expectStatus(f.ordinaryKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceA}}, http.StatusOK)
	rowA := tunnelMCPFindTunnel(t, userList, tunnelA)
	if rowA["state"] != "online" || rowA["enabled"] != true || rowA["revision"] != "rev-2" || rowA["observedAt"] == nil ||
		rowA["localAddress"] != "::1" || rowA["protocol"] != "tcp" || rowA["publicPort"] != float64(15565) ||
		rowA["instanceName"] != "受配实例" || rowA["targetName"] != "测试 FRPS" || rowA["providerId"] != "frp" {
		t.Fatalf("实例隧道列表应反映节点观测和绑定关系：%v", rowA)
	}
	if _, has := rowA["endpoint"]; has {
		t.Fatalf("目标地址仍为真实插件的脱敏值时不应拼出假端点：%v", rowA)
	}

	// 既有外部配置没有经面板保存核实的公网主机；即使节点列表后来给出完整地址，也不猜测进服地址。
	f.state.mu.Lock()
	f.state.targets[0]["serverAddress"] = "2001:db8::10"
	f.state.mu.Unlock()
	userList = f.expectStatus(f.ordinaryKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceA}}, http.StatusOK)
	rowA = tunnelMCPFindTunnel(t, userList, tunnelA)
	if _, has := rowA["endpoint"]; has {
		t.Fatalf("未经面板保存核实的公网主机不应生成端点：%v", rowA)
	}
	if _, has := rowA["publicHost"]; has {
		t.Fatalf("未核实公网主机时不应回填 publicHost：%v", rowA)
	}
	all := f.expectStatus(f.adminKey, "listTunnels", map[string]any{}, http.StatusOK)
	rowB := tunnelMCPFindTunnel(t, all, tunnelB)
	if _, has := rowB["endpoint"]; has {
		t.Fatalf("未保存公网主机的目标不应生成端点：%v", rowB)
	}
	rowLost := tunnelMCPFindTunnel(t, all, lostTunnel)
	if rowLost["protocol"] != "udp" {
		t.Fatalf("恢复后的隧道应保留协议：%v", rowLost)
	}
	if _, has := rowLost["endpoint"]; has {
		t.Fatalf("未保存公网主机的恢复隧道不应生成端点：%v", rowLost)
	}

	disableReq := uuid.NewString()
	disableResp := f.expectStatus(f.adminKey, "manageTunnel", map[string]any{
		"pathParams": map[string]any{"tunnelId": tunnelB},
		"body":       map[string]any{"requestId": disableReq, "action": "disable", "expectedRevision": "rev-2"},
	}, http.StatusAccepted)
	if disableResp["id"] != disableReq || disableResp["phase"] != "running" {
		t.Fatalf("关闭隧道应返回原编号的受理回执：%v", disableResp)
	}
	f.waitSucceeded(disableReq)
	disabled := f.expectStatus(f.adminKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceB}}, http.StatusOK)
	rowB = tunnelMCPFindTunnel(t, disabled, tunnelB)
	if rowB["state"] != "disabled" || rowB["enabled"] != false {
		t.Fatalf("关闭后应保留配置并反映 disabled：%v", rowB)
	}
	if _, has := rowB["endpoint"]; has {
		t.Fatalf("已关闭的隧道不应再给出公网端点：%v", rowB)
	}

	adminEntries, err := f.audit.List(ctx, f.admin.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range adminEntries {
		if entry.Transport != "mcp" {
			t.Fatalf("管理员穿透审计来源应为 mcp：%+v", entry)
		}
		if entry.Outcome == "succeeded" {
			counts[entry.Operation]++
		}
	}
	if counts["tunnel.create"] != 2 || counts["tunnel.disable"] != 1 || counts["tunnel.target.verify"] != 0 {
		t.Fatalf("管理员终态审计计数不正确：%v", counts)
	}
	userEntries, err := f.audit.List(ctx, f.ordinary.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	userSucceeded := 0
	for _, entry := range userEntries {
		if entry.Transport != "mcp" {
			t.Fatalf("普通用户穿透审计来源应为 mcp：%+v", entry)
		}
		if entry.Operation == "tunnel.create" && entry.Outcome == "succeeded" {
			userSucceeded++
		}
	}
	if userSucceeded != 1 {
		t.Fatalf("普通用户创建终态应记一条审计：%d entries=%+v", userSucceeded, userEntries)
	}

	before := len(adminEntries)
	for i := 0; i < 3; i++ {
		f.expectStatus(f.adminKey, "listTunnels", map[string]any{}, http.StatusOK)
		f.expectStatus(f.adminKey, "getNodeTunnelOptions", map[string]any{"pathParams": map[string]any{"nodeId": f.nodeID}}, http.StatusOK)
		f.expectStatus(f.adminKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceB}}, http.StatusOK)
		f.expectStatus(f.adminKey, "getTunnelOperation", map[string]any{"pathParams": map[string]any{"id": adminCreateReq}}, http.StatusOK)
	}
	after, err := f.audit.List(ctx, f.admin.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != before {
		t.Fatalf("只读穿透查询不应产生审计：before=%d after=%d", before, len(after))
	}
}

func TestMCPTunnelsSavedPublicHostIPv6Endpoint(t *testing.T) {
	f := newTunnelMCPFixture(t)

	// 管理员在同源网页保存服务端配置：输入完整 IPv6 公网主机，节点回执仍只给脱敏地址。
	saveReq := uuid.NewString()
	saveBody := map[string]any{
		"requestId": saveReq, "providerId": "frp", "targetId": "frps-main", "expectedRevision": "rev-1",
		"name": "测试 FRPS", "serverAddress": "2001:db8::10", "serverPort": 7000, "tlsMode": "system",
	}
	code, saved := f.browser(f.adminSession, http.MethodPost, "/api/v1/nodes/"+f.nodeID+"/tunnels/targets", saveBody)
	if code != http.StatusOK {
		t.Fatalf("同源浏览器保存服务端配置应返回 200，实际 %d：%v", code, saved)
	}
	if saved["providerId"] != "frp" || saved["targetId"] != "frps-main" || saved["revision"] != "rev-2" {
		t.Fatalf("保存回执应带出目标身份与新修订：%v", saved)
	}
	if saved["serverAddress"] != "2***" {
		t.Fatalf("节点保存回执应保持地址脱敏：%v", saved)
	}

	options := f.expectStatus(f.adminKey, "getNodeTunnelOptions", map[string]any{"pathParams": map[string]any{"nodeId": f.nodeID}}, http.StatusOK)
	targets, _ := options["targets"].([]any)
	if len(targets) != 1 {
		t.Fatalf("保存后应能读到服务端配置：%v", options)
	}
	target, _ := targets[0].(map[string]any)
	if target["revision"] != "rev-2" || target["serverAddress"] != "2***" {
		t.Fatalf("MCP 读取仍应只看到脱敏地址与新修订：%v", target)
	}

	createReq := uuid.NewString()
	createBody := map[string]any{
		"requestId": createReq, "providerId": "frp", "targetId": "frps-main", "targetRevision": "rev-2",
		"rows": []any{map[string]any{"protocol": "tcp", "localPort": 25565, "publicPort": 16665}},
	}
	createResp := f.expectStatus(f.adminKey, "createInstanceTunnels", map[string]any{
		"pathParams": map[string]any{"id": f.instanceA}, "body": createBody,
	}, http.StatusAccepted)
	tunnelID, _ := tunnelMCPItems(t, createResp)[0]["tunnelId"].(string)
	f.waitSucceeded(createReq)

	list := f.expectStatus(f.adminKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceA}}, http.StatusOK)
	row := tunnelMCPFindTunnel(t, list, tunnelID)
	if row["state"] != "online" || row["publicHost"] != "2001:db8::10" || row["endpoint"] != "[2001:db8::10]:16665" {
		t.Fatalf("管理员保存的可信 IPv6 主机应生成带方括号的公网端点：%v", row)
	}

	ordinaryList := f.expectStatus(f.ordinaryKey, "listInstanceTunnels", map[string]any{"pathParams": map[string]any{"id": f.instanceA}}, http.StatusOK)
	row = tunnelMCPFindTunnel(t, ordinaryList, tunnelID)
	if row["endpoint"] != "[2001:db8::10]:16665" || row["publicHost"] != "2001:db8::10" {
		t.Fatalf("受配用户应看到管理员保存并已核实的 IPv6 端点：%v", row)
	}
	for _, secret := range []string{"token", "caPem", "serverName"} {
		if strings.Contains(tunnelMCPJSON(t, ordinaryList), `"`+secret+`"`) {
			t.Fatalf("隧道列表泄露凭据字段 %s：%v", secret, ordinaryList)
		}
	}
}

func TestMCPTunnelsBrowserEditTarget(t *testing.T) {
	f := newTunnelMCPFixture(t)
	ctx := t.Context()
	base := "/api/v1/nodes/" + f.nodeID + "/tunnels/"
	optionsArgs := map[string]any{"pathParams": map[string]any{"nodeId": f.nodeID}}
	f.state.mu.Lock()
	f.state.targets[0]["verifiedServerAddress"] = "incorrect.example.org"
	f.state.mu.Unlock()
	node, err := f.db.Node(ctx, f.nodeID)
	if err != nil {
		t.Fatal(err)
	}
	otherNode := store.Node{ID: uuid.NewString(), Name: "另一测试节点", Endpoint: "https://192.0.2.11:8443"}
	if err := f.db.AddNode(ctx, otherNode, time.Now()); err != nil {
		t.Fatal(err)
	}
	otherNode, err = f.db.Node(ctx, otherNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []struct {
		node     store.Node
		revision string
	}{
		{otherNode, "rev-1"}, {node, "rev-old"},
	} {
		if err := f.db.RememberTunnelHost(ctx, scope.node, "frp", "frps-main", scope.revision, "203.0.113.8"); err != nil {
			t.Fatal(err)
		}
	}
	readBrowser := func() map[string]any {
		code, res := f.browser(f.adminSession, http.MethodGet, base+"options", nil)
		if code != http.StatusOK {
			t.Fatalf("浏览器读取节点选项：%d %v", code, res)
		}
		return res["targets"].([]any)[0].(map[string]any)
	}
	if got := readBrowser(); got["verifiedServerAddress"] != nil || got["serverAddress"] != "2***" {
		t.Fatalf("不能用其他节点、旧修订或 Agent 附带的主机预填：%v", got)
	}
	const token = "test-fixture-tunnel-token"
	const serverName = "tls.example.org"
	body := func(name string) map[string]any {
		return map[string]any{
			"requestId": uuid.NewString(), "providerId": "frp", "targetId": "frps-main", "expectedRevision": "rev-1",
			"name": name, "serverAddress": "203.0.113.27", "serverPort": 7100, "tlsMode": "system", "token": token, "serverName": serverName,
		}
	}
	missing := body("缺修订")
	delete(missing, "expectedRevision")
	if code, res := f.browser(f.adminSession, http.MethodPost, base+"targets", missing); code != http.StatusBadRequest {
		t.Fatalf("缺少编辑修订应拒绝：%d %v", code, res)
	}
	// 两个管理员页面用同一旧修订并发编辑，节点只能接受其中一份。
	type response struct {
		code int
		data map[string]any
	}
	start := make(chan struct{})
	results := make(chan response, 2)
	for _, name := range []string{"入口 A", "入口 B"} {
		edit := body(name)
		go func() {
			var result response
			defer func() { results <- result }()
			<-start
			result.code, result.data = f.browser(f.adminSession, http.MethodPost, base+"targets", edit)
		}()
	}
	close(start)
	first, second := <-results, <-results
	if first.code != http.StatusOK {
		first, second = second, first
	}
	if first.code != http.StatusOK || second.code != http.StatusConflict || first.data["targetId"] != "frps-main" || first.data["revision"] != "rev-2" {
		t.Fatalf("并发保存应仅有一份成功且不创建新配置：%+v %+v", first, second)
	}
	if got := readBrowser(); got["name"] != first.data["name"] || got["serverPort"] != float64(7100) || got["verifiedServerAddress"] != "203.0.113.27" {
		t.Fatalf("应仅预填胜出的编辑数据：%v", got)
	}
	edit := body("丢回执的更新")
	edit["expectedRevision"], edit["serverAddress"] = "rev-2", "203.0.113.28"
	requestID := edit["requestId"].(string)
	f.state.mu.Lock()
	f.state.lost[requestID] = true
	f.state.mu.Unlock()
	if code, res := f.browser(f.adminSession, http.MethodPost, base+"targets", edit); code != http.StatusServiceUnavailable {
		t.Fatalf("已写入但丢回执不能当成明确拒绝：%d %v", code, res)
	}
	if got := readBrowser(); got["revision"] != "rev-3" || got["verifiedServerAddress"] != nil {
		t.Fatalf("丢回执后应能查询新修订，但不能提前预填未核实地址：%v", got)
	}
	if code, res := f.browser(f.adminSession, http.MethodPost, base+"targets", edit); code != http.StatusOK || res["revision"] != "rev-3" {
		t.Fatalf("原请求号应返回原保存回执：%d %v", code, res)
	}
	if got := readBrowser(); got["verifiedServerAddress"] != "203.0.113.28" {
		t.Fatalf("恢复回执后应能预填核实地址：%v", got)
	}
	adminOptions := f.expectStatus(f.adminKey, "getNodeTunnelOptions", optionsArgs, http.StatusOK)
	verifyID := uuid.NewString()
	f.state.mu.Lock()
	f.state.loseNextVerify = true
	f.state.mu.Unlock()
	vs := f.expectStatus(f.adminKey, "verifyTunnelTarget", map[string]any{
		"pathParams": map[string]any{"nodeId": f.nodeID, "targetId": "frps-main"},
		"body":       map[string]any{"requestId": verifyID, "providerId": "frp", "targetRevision": "rev-3"},
	}, http.StatusAccepted)
	if vs["id"] != verifyID {
		t.Fatalf("编辑后的验证应保留原任务编号：%v", vs)
	}
	verified := f.waitSucceeded(verifyID)
	f.state.mu.Lock()
	verifySubmissions := 0
	for key, count := range f.state.submits {
		if strings.HasPrefix(key, "tunnel.target.verify|") {
			verifySubmissions += count
		}
	}
	lookupCount := f.state.lookupsByKey
	f.state.tunnels["disabled"] = map[string]any{"targetId": "frps-main", "enabled": false}
	f.state.mu.Unlock()
	out, _ := tunnelMCPItems(t, verified[verifyID])[0]["output"].(map[string]any)
	if out["revision"] != "rev-3" || verifySubmissions != 1 || lookupCount == 0 {
		t.Fatalf("应按原号查证新修订的验证结果，不应重复提交：%v，提交次数 %d，按键查询 %d", out, verifySubmissions, lookupCount)
	}
	blocked := body("不能覆盖被引用的配置")
	blocked["expectedRevision"] = "rev-3"
	if code, res := f.browser(f.adminSession, http.MethodPost, base+"targets", blocked); code != http.StatusConflict || !strings.Contains(fmt.Sprint(res["error"]), "已关闭") {
		t.Fatalf("关闭的隧道引用也应阻止修改：%d %v", code, res)
	}
	entries, err := f.audit.List(ctx, f.admin.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	auditOutcomes := map[string]int{}
	for _, entry := range entries {
		if entry.Operation == "tunnel.target.save" && entry.Transport == "rest" {
			auditOutcomes[entry.Outcome]++
		}
	}
	if auditOutcomes["success"] != 2 || auditOutcomes["unknown"] != 1 {
		t.Fatalf("编辑成功与未知应有保存审计，读取不增加保存审计：%v", auditOutcomes)
	}
	if exposed := tunnelMCPJSON(t, []any{first.data, readBrowser(), adminOptions, vs, entries}); strings.Contains(exposed, token) || strings.Contains(exposed, serverName) || strings.Contains(tunnelMCPJSON(t, adminOptions), "verifiedServerAddress") {
		t.Fatal("回复或审计泄露凭据，或 MCP 收到仅供浏览器预填的主机")
	}
	added := body("新增另一份配置")
	delete(added, "targetId")
	delete(added, "expectedRevision")
	if code, res := f.browser(f.adminSession, http.MethodPost, base+"targets", added); code != http.StatusOK || res["targetId"] == "frps-main" || res["targetId"] == "" {
		t.Fatalf("新增应继续生成独立的配置编号：%d %v", code, res)
	}
}
