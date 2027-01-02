package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	_ "modernc.org/sqlite"
)

type powerRaceTarget struct {
	ID, Node, Name, Remote, Workdir, RunID string
	Assigned                               bool
}

type powerRaceLogin struct {
	user   store.User
	cookie string
}

type powerRaceSubmission struct {
	Node, Remote, Plugin, Action, RequestID string
}

type powerRaceState struct {
	state, runID, runMode string
}

type powerRaceGateway struct {
	probe       *instancewire.Service
	targets     map[string]powerRaceTarget // remoteId -> 目标
	states      map[string]powerRaceState  // remoteId -> 假节点当前运行态
	mu          sync.Mutex
	getGate     func(node, remote string)
	submitGate  func(node, remote, requestID string)
	submissions []powerRaceSubmission
	submitted   map[string]powerRaceTarget // taskId -> 目标
	polls       int
}

func (g *powerRaceGateway) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	return g.probe.Capabilities(ctx, node)
}

func (g *powerRaceGateway) List(context.Context, string, string) ([]instancewire.Snapshot, error) {
	return nil, nil
}

func (g *powerRaceGateway) Get(_ context.Context, node, _, remote string) (instancewire.Snapshot, error) {
	g.mu.Lock()
	gate := g.getGate
	target, ok := g.targets[remote]
	state := g.states[remote]
	g.mu.Unlock()
	if gate != nil {
		gate(node, remote)
	}
	if !ok || target.Node != node {
		return instancewire.Snapshot{}, fmt.Errorf("夹具未登记目标 %s/%s", node, remote)
	}
	return instancewire.Snapshot{ID: remote, Name: target.Name, Mode: "native", State: state.state, RunID: state.runID, RunMode: state.runMode, Revision: 1,
		Config: map[string]any{"mode": "native", "program": "java", "cwd": target.Workdir}}, nil
}

func (g *powerRaceGateway) Call(context.Context, string, string, string, string, map[string]any) (map[string]any, error) {
	return nil, fmt.Errorf("电源夹具未实现直接 Call")
}

func (g *powerRaceGateway) Submit(_ context.Context, node, plugin, action, requestID string, input map[string]any) (string, error) {
	remote, _ := input["instanceId"].(string)
	g.mu.Lock()
	target, ok := g.targets[remote]
	if !ok || target.Node != node {
		g.mu.Unlock()
		return "", fmt.Errorf("提交串到未登记目标 %s/%s", node, remote)
	}
	g.submissions = append(g.submissions, powerRaceSubmission{Node: node, Remote: remote, Plugin: plugin, Action: action, RequestID: requestID})
	taskID := "task-" + requestID
	if g.submitted == nil {
		g.submitted = map[string]powerRaceTarget{}
	}
	g.submitted[taskID] = target
	gate := g.submitGate
	g.mu.Unlock()
	if gate != nil {
		gate(node, remote, requestID)
	}
	return taskID, nil
}

func (g *powerRaceGateway) Task(_ context.Context, node, plugin, action, requestID, taskID string) (instancewire.TaskResult, error) {
	g.mu.Lock()
	target, ok := g.submitted[taskID]
	g.polls++
	g.mu.Unlock()
	if !ok || target.Node != node || action != "instance.start" || plugin != instancewire.Native {
		return instancewire.TaskResult{}, fmt.Errorf("任务回执与原提交不符 %s/%s/%s/%s", node, plugin, action, taskID)
	}
	g.mu.Lock()
	g.states[target.Remote] = powerRaceState{state: "running", runID: target.RunID, runMode: "native"}
	g.mu.Unlock()
	return instancewire.TaskResult{State: "succeeded", TaskID: taskID, Result: map[string]any{
		"instanceId": target.Remote, "name": target.Name, "state": "running", "revision": float64(1),
		"config": map[string]any{"mode": "native", "program": "java", "cwd": target.Workdir},
		"run":    map[string]any{"runId": target.RunID, "mode": "native", "state": "running", "terminalCapable": false},
	}}, nil
}

func (g *powerRaceGateway) CancelTask(_ context.Context, _, _, _, _, taskID string) (instancewire.TaskResult, error) {
	return instancewire.TaskResult{State: "failed", Cancelled: true, TaskID: taskID}, nil
}

func (g *powerRaceGateway) Directories(context.Context, string, string, string) (any, error) {
	return nil, nil
}

type powerRaceFixture struct {
	t       *testing.T
	dbPath  string
	db      *store.Store
	history *audit.Store
	app     *server.Server
	router  *gin.Engine
	gateway *powerRaceGateway
	logins  map[string]powerRaceLogin
	targets map[string]powerRaceTarget // instanceId -> 目标
	reader  *sql.DB
}

func newPowerRaceFixture(t *testing.T, targets []powerRaceTarget) *powerRaceFixture {
	t.Helper()
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	f := &powerRaceFixture{t: t, dbPath: filepath.Join(dir, "panel.sqlite"), logins: map[string]powerRaceLogin{}, targets: map[string]powerRaceTarget{}}
	var err error
	f.db, err = store.Open(f.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.db.Close() })
	f.history, err = audit.Open(filepath.Join(dir, "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.history.Close() })
	vault, err := assistant.OpenVault(filepath.Join(dir, "assistant-seal.key"))
	if err != nil {
		t.Fatal(err)
	}
	const password = "assistant-race-pass-1"
	for _, name := range []string{"admin", "member", "other"} {
		role := "user"
		if name == "admin" {
			role = "admin"
		}
		if _, err := f.db.CreateUser(name, password, role); err != nil {
			t.Fatal(err)
		}
		u, token, err := f.db.Login(name, password, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		f.logins[name] = powerRaceLogin{user: u, cookie: token}
	}
	ctx := t.Context()
	seenNodes := map[string]bool{}
	for _, target := range targets {
		f.targets[target.ID] = target
		if !seenNodes[target.Node] {
			seenNodes[target.Node] = true
			if err := f.db.AddNode(ctx, store.Node{ID: target.Node, Name: "测试节点 " + target.Node}, time.Now()); err != nil {
				t.Fatal(err)
			}
		}
		record := instances.Record{ID: target.ID, NodeID: target.Node, NodeName: "测试节点 " + target.Node, Name: target.Name, Mode: "native",
			Provider: instancewire.Native, Version: 1, Revision: 1, RemoteID: target.Remote, WorkDir: target.Workdir}
		if target.Assigned {
			record.MemberIDs = []int64{f.logins["member"].user.ID}
		}
		data, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.db.SaveInstance(ctx, record.ID, record.NodeID, record.Provider, record.RemoteID, data); err != nil {
			t.Fatal(err)
		}
	}
	f.gateway = &powerRaceGateway{targets: map[string]powerRaceTarget{}, submitted: map[string]powerRaceTarget{}, states: map[string]powerRaceState{}}
	for _, target := range targets {
		f.gateway.targets[target.Remote] = target
		f.gateway.states[target.Remote] = powerRaceState{state: "stopped"}
	}
	f.gateway.probe = instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: "probe"}, &agentclient.Client{Node: cloneBatchCapsNode{}, Plugins: cloneBatchInventory{}, Invoke: cloneBatchProbes("mcp-node")})
	})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	f.app = &server.Server{Store: f.db, Instances: instances.New(f.db, f.gateway, f.history, logger), Audit: f.history, Logger: logger}
	model := fixtureAssistantModel(func(_ assistant.Settings, _ string, messages []assistant.Message, _ []assistant.Tool) assistant.Message {
		last := messages[len(messages)-1]
		if last.Role == "tool" {
			return assistant.Message{Role: "assistant", Text: last.Text}
		}
		name, args, _ := strings.Cut(last.Text, " ")
		return assistant.Message{Role: "assistant", Calls: []assistant.ToolCall{{ID: fmt.Sprintf("call_%d", len(messages)), Name: name, Arguments: json.RawMessage(args)}}}
	})
	f.router, err = newPanelRouterWithAssistant(f.app, nil, nil, vault, model)
	if err != nil {
		t.Fatal(err)
	}
	config := map[string]string{"protocol": "openai", "requestUrl": "https://gateway.example.com/v1/chat/completions", "model": "fixture", "apiKey": assistantFixtureKey}
	if body := f.do(http.MethodPut, "/api/v1/assistant/settings", "member", config, 200); !strings.Contains(body, `"mcpReady":true`) {
		t.Fatalf("助手设置未保存：%s", body)
	}
	dsn := "file:" + (&url.URL{Path: f.dbPath}).EscapedPath() + "?mode=ro&_pragma=query_only(ON)"
	f.reader, err = sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.reader.Close() })
	return f
}

func (f *powerRaceFixture) startBackground() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); f.app.Instances.Run(ctx) }()
	f.t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			f.t.Error("实例后台循环未在期限内退出")
		}
	})
}

func (f *powerRaceFixture) request(method, path, user, origin string, in any) *httptest.ResponseRecorder {
	var raw []byte
	if in != nil {
		raw, _ = json.Marshal(in)
	}
	req := httptest.NewRequest(method, "http://example.com"+path, strings.NewReader(string(raw)))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	if user != "" {
		req.AddCookie(&http.Cookie{Name: "gsm_session", Value: f.logins[user].cookie})
	}
	out := httptest.NewRecorder()
	f.router.ServeHTTP(out, req)
	return out
}

func (f *powerRaceFixture) do(method, path, user string, in any, want int) string {
	f.t.Helper()
	out := f.request(method, path, user, "http://example.com", in)
	if out.Code != want {
		f.t.Fatalf("%s %s %s 得到 %d，期望 %d：%s", user, method, path, out.Code, want, out.Body.String())
	}
	return out.Body.String()
}

func (f *powerRaceFixture) propose(user, instanceID, action string) (string, string) {
	f.t.Helper()
	message := `actOnInstancePower {"pathParams":{"id":"` + instanceID + `"},"body":{"action":"` + action + `"}}`
	var reply assistant.TurnReply
	if err := json.Unmarshal([]byte(f.do(http.MethodPost, "/api/v1/assistant/turn", user, assistant.TurnInput{Message: message}, 200)), &reply); err != nil {
		f.t.Fatal(err)
	}
	if reply.Interaction == nil || reply.Interaction.Kind != "risk" || !strings.Contains(reply.Interaction.Target, instanceID) || !strings.Contains(reply.Interaction.Target, f.targets[instanceID].Node) {
		f.t.Fatalf("助手未为原目标生成人工确认：%+v", reply)
	}
	if ops := f.operations(instanceID); len(ops) != 0 {
		f.t.Fatalf("审批前不应存在电源操作：%+v", ops)
	}
	return reply.ConversationID, reply.Interaction.ID
}

func (f *powerRaceFixture) approve(user, conv, interaction string) *httptest.ResponseRecorder {
	return f.request(http.MethodPost, "/api/v1/assistant/turn", user, "http://example.com",
		assistant.TurnInput{ConversationID: conv, InteractionID: interaction, Action: "approve"})
}

func (f *powerRaceFixture) manualPower(user, instanceID, action string) *httptest.ResponseRecorder {
	return f.request(http.MethodPost, "/api/v1/instances/"+instanceID+"/power", user, "http://example.com", map[string]string{"action": action})
}

func powerRaceParseAccepted(t *testing.T, out *httptest.ResponseRecorder, instanceID, action string) (string, string) {
	t.Helper()
	if out.Code != http.StatusAccepted {
		t.Fatalf("受理请求应返回 202，实际 %d：%s", out.Code, out.Body.String())
	}
	var accepted struct {
		ID, InstanceID, Action, Status string
	}
	if err := json.Unmarshal(out.Body.Bytes(), &accepted); err != nil || accepted.ID == "" || accepted.InstanceID != instanceID || accepted.Action != action || accepted.Status == "" {
		t.Fatalf("受理回执缺少原编号/目标/动作：%+v %v %s", accepted, err, out.Body.String())
	}
	return accepted.ID, accepted.Status
}

type powerRaceOperation struct {
	ID, InstanceID, Action, Status, NodeID, RemoteID string
	Steps                                            []struct {
		RequestID string `json:"requestId"`
	}
}

func (f *powerRaceFixture) operations(instanceID string) []powerRaceOperation {
	f.t.Helper()
	rows, err := f.db.InstanceOperations(f.t.Context(), instanceID, false)
	if err != nil {
		f.t.Fatal(err)
	}
	out := make([]powerRaceOperation, 0, len(rows))
	for _, row := range rows {
		var op powerRaceOperation
		if err := json.Unmarshal(row, &op); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, op)
	}
	return out
}

type powerRaceCard struct {
	ID            int64
	OwnerID       int64
	Title, Status string
}

func (f *powerRaceFixture) card(externalKey string) (powerRaceCard, bool) {
	f.t.Helper()
	var card powerRaceCard
	err := f.reader.QueryRow(`SELECT t.id,t.owner_id,t.title,t.status FROM panel_task_links l JOIN panel_tasks t ON t.id=l.task_id WHERE l.external_key=?`, externalKey).
		Scan(&card.ID, &card.OwnerID, &card.Title, &card.Status)
	if err == sql.ErrNoRows {
		return card, false
	}
	if err != nil {
		f.t.Fatal(err)
	}
	return card, true
}

func (f *powerRaceFixture) waitCard(externalKey, wantStatus string) powerRaceCard {
	f.t.Helper()
	deadline := time.Now().Add(12 * time.Second)
	for {
		card, ok := f.card(externalKey)
		if ok && card.Status == wantStatus {
			return card
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("任务卡 %s 未在期限内到达 %s：%+v ok=%v", externalKey, wantStatus, card, ok)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func (f *powerRaceFixture) assertSingleDispatch(instanceID, opID string) {
	f.t.Helper()
	target := f.targets[instanceID]
	var stepRequestID string
	for _, op := range f.operations(instanceID) {
		if op.ID == opID && len(op.Steps) == 1 {
			stepRequestID = op.Steps[0].RequestID
		}
	}
	f.gateway.mu.Lock()
	defer f.gateway.mu.Unlock()
	var found []powerRaceSubmission
	for _, sub := range f.gateway.submissions {
		if sub.Remote == target.Remote {
			found = append(found, sub)
		}
	}
	if stepRequestID == "" || len(found) != 1 || found[0].RequestID != stepRequestID || found[0].Node != target.Node || found[0].Action != "instance.start" || found[0].Plugin != instancewire.Native {
		f.t.Fatalf("目标 %s 应恰好按原步骤提交号派发一次（步骤号 %q），实际：%+v", instanceID, stepRequestID, found)
	}
}

func TestAssistantRESTAndBackgroundPowerInterleaveSingleNode(t *testing.T) {
	const (
		remote = "4687e482-2b32-48ef-9dbc-ff66c7cce301"
		runID  = "77777777-7c4d-4585-9100-81f18f6dd301"
	)
	f := newPowerRaceFixture(t, []powerRaceTarget{{ID: "panel-1", Node: "node-a", Name: "同名实例", Remote: remote, Workdir: "/private/workdir-node-a", RunID: runID, Assigned: true}})
	mode, err := f.db.PanelNodeMode(t.Context())
	if err != nil || mode.Mode != store.SingleNode || mode.SingleNodeID != "node-a" {
		t.Fatalf("单节点夹具模式错误：%+v %v", mode, err)
	}
	f.startBackground()
	conv, interaction := f.propose("member", "panel-1", "start")

	entered, release := make(chan struct{}), make(chan struct{})
	var armed atomic.Bool
	armed.Store(true)
	f.gateway.mu.Lock()
	f.gateway.getGate = func(node, remoteID string) {
		if remoteID == remote && armed.CompareAndSwap(true, false) {
			close(entered)
			<-release
		}
	}
	f.gateway.mu.Unlock()
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseGate()

	manualCh := make(chan *httptest.ResponseRecorder, 1)
	go func() { manualCh <- f.manualPower("admin", "panel-1", "start") }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("手工 REST 未进入可受控的节点预检窗口")
	}
	// 手工 REST 持有原实例锁停在节点预检内时，助手审批只能等待同一目标。
	approveCh := make(chan *httptest.ResponseRecorder, 1)
	go func() { approveCh <- f.approve("member", conv, interaction) }()
	select {
	case out := <-approveCh:
		t.Fatalf("手工 REST 持锁期间助手审批不应完成：%d %s", out.Code, out.Body.String())
	case <-time.After(80 * time.Millisecond):
	}
	releaseGate()
	manualOut := <-manualCh
	opID, _ := powerRaceParseAccepted(t, manualOut, "panel-1", "start")
	approveOut := <-approveCh
	if approveOut.Code != http.StatusOK || strings.Contains(approveOut.Body.String(), `"taskWait"`) || !strings.Contains(approveOut.Body.String(), "409") {
		t.Fatalf("同目标被手工 REST 受理后，助手确认应按原权限/状态冲突拒绝而非重复派发：%d %s", approveOut.Code, approveOut.Body.String())
	}
	card := f.waitCard("instance-op:"+opID, "succeeded")
	if card.OwnerID != f.logins["admin"].user.ID || card.Title != "启动实例：同名实例" {
		t.Fatalf("手工受理的任务卡归属或标题错误：%+v", card)
	}
	f.assertSingleDispatch("panel-1", opID)
	ops := f.operations("panel-1")
	if len(ops) != 1 || ops[0].ID != opID || ops[0].InstanceID != "panel-1" || ops[0].Action != "start" || ops[0].Status != "completed" {
		t.Fatalf("同一目标不得留下重复或串目标的电源操作：%+v", ops)
	}
	got := f.do(http.MethodGet, "/api/v1/instance-operations/"+opID, "admin", nil, 200)
	if !strings.Contains(got, `"id":"`+opID+`"`) || !strings.Contains(got, `"instanceId":"panel-1"`) || !strings.Contains(got, `"status":"completed"`) {
		t.Fatalf("按原编号读取不到原回执：%s", got)
	}
}

func TestAssistantRESTAndBackgroundPowerInterleaveMultiNode(t *testing.T) {
	const (
		remote1 = "4687e482-2b32-48ef-9dbc-ff66c7cce301"
		remote2 = "4687e482-2b32-48ef-9dbc-ff66c7cce302"
		runID1  = "77777777-7c4d-4585-9100-81f18f6dd301"
		runID2  = "77777777-7c4d-4585-9100-81f18f6dd302"
	)
	f := newPowerRaceFixture(t, []powerRaceTarget{
		{ID: "panel-1", Node: "node-a", Name: "同名实例", Remote: remote1, Workdir: "/private/workdir-node-a", RunID: runID1, Assigned: true},
		{ID: "panel-2", Node: "node-b", Name: "同名实例", Remote: remote2, Workdir: "/private/workdir-node-b", RunID: runID2, Assigned: true},
	})
	mode, err := f.db.PanelNodeMode(t.Context())
	if err != nil || mode.Mode != store.MultiNode || mode.NodeCount != 2 {
		t.Fatalf("多节点夹具模式错误：%+v %v", mode, err)
	}
	f.startBackground()
	conv, interaction := f.propose("member", "panel-1", "start")

	entered, release := make(chan struct{}), make(chan struct{})
	var armed atomic.Bool
	armed.Store(true)
	f.gateway.mu.Lock()
	f.gateway.submitGate = func(node, remoteID, requestID string) {
		if remoteID == remote1 && armed.CompareAndSwap(true, false) {
			close(entered)
			<-release
		}
	}
	f.gateway.mu.Unlock()
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseGate()

	approveCh := make(chan *httptest.ResponseRecorder, 1)
	go func() { approveCh <- f.approve("member", conv, interaction) }()
	select {
	case <-entered:
	case <-time.After(6 * time.Second):
		t.Fatal("助手受理后的后台派发未进入受控提交窗口")
	}
	// 面板一的后台派发持锁停在节点提交窗口：另一节点的独立手工 REST 必须不受影响。
	otherOut := f.manualPower("admin", "panel-2", "start")
	op2, _ := powerRaceParseAccepted(t, otherOut, "panel-2", "start")
	sameCh := make(chan *httptest.ResponseRecorder, 1)
	go func() { sameCh <- f.manualPower("admin", "panel-1", "start") }()
	select {
	case out := <-sameCh:
		t.Fatalf("同一目标在后台派发持锁期间不应并发受理：%d %s", out.Code, out.Body.String())
	case <-time.After(80 * time.Millisecond):
	}
	releaseGate()
	approveOut := <-approveCh
	if approveOut.Code != http.StatusOK {
		t.Fatalf("助手审批失败：%d %s", approveOut.Code, approveOut.Body.String())
	}
	var approved assistant.TurnReply
	if err := json.Unmarshal(approveOut.Body.Bytes(), &approved); err != nil {
		t.Fatal(err)
	}
	if approved.TaskWait == nil || approved.TaskWait.RequestID == "" || !strings.Contains(approveOut.Body.String(), `"continue":true`) {
		t.Fatalf("真正通过 MCP 受理的助手回执应启动同原号等待：%s", approveOut.Body.String())
	}
	op1 := approved.TaskWait.RequestID
	if op1 == op2 {
		t.Fatal("不同目标的手工与助手请求不应共享操作编号")
	}
	sameOut := <-sameCh
	if sameOut.Code != http.StatusConflict {
		t.Fatalf("同目标重复手工请求应在后台原操作持锁结束后被拒绝，实际 %d：%s", sameOut.Code, sameOut.Body.String())
	}
	card1 := f.waitCard("instance-op:"+op1, "succeeded")
	card2 := f.waitCard("instance-op:"+op2, "succeeded")
	if card1.ID == card2.ID || card1.OwnerID != f.logins["member"].user.ID || card2.OwnerID != f.logins["admin"].user.ID ||
		card1.Title != "启动实例：同名实例" || card2.Title != "启动实例：同名实例" {
		t.Fatalf("两个目标应各自绑定唯一的原回执任务卡：%+v %+v", card1, card2)
	}
	f.assertSingleDispatch("panel-1", op1)
	f.assertSingleDispatch("panel-2", op2)
	ops1 := f.operations("panel-1")
	ops2 := f.operations("panel-2")
	if len(ops1) != 1 || ops1[0].ID != op1 || ops1[0].InstanceID != "panel-1" || ops1[0].Status != "completed" {
		t.Fatalf("node-a 目标操作串入其他请求或重复派发：%+v", ops1)
	}
	if len(ops2) != 1 || ops2[0].ID != op2 || ops2[0].InstanceID != "panel-2" || ops2[0].Status != "completed" {
		t.Fatalf("node-b 目标操作串入其他请求或重复派发：%+v", ops2)
	}
	if got := f.do(http.MethodGet, "/api/v1/instance-operations/"+op1, "member", nil, 200); !strings.Contains(got, `"instanceId":"panel-1"`) || !strings.Contains(got, `"id":"`+op1+`"`) {
		t.Fatalf("助手回执原编号查询目标不符：%s", got)
	}
}
