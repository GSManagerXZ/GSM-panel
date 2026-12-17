package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestInstanceRESTSessionOriginAndBody(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	key, err := f.app.Store.CreateAPIKey(f.admin.ID, f.adminSession, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	const origin = "http://example.com"
	const root = "/api/v1/instances"
	for _, tc := range []struct {
		name, method, path, token, origin, body string
		status                                  int
	}{
		{"API Key 不能替代浏览器会话", "GET", root, "", "", "", 401},
		{"有效普通用户可读空名单", "GET", root, f.userSession, "", "", 200},
		{"普通用户不能创建", "POST", root, f.userSession, origin, "{}", 403},
		{"管理员缺少来源", "POST", root, f.adminSession, "", "{}", 403},
		{"普通用户的电源操作同样校验来源", "POST", root + "/target/power", f.userSession, "http://other.test", `{"action":"stop"}`, 403},
		{"原编辑核对仅限超管", "POST", "/api/v1/instance-operations/c2f77e11-637d-47a0-92e3-ace09839236a/reconcile-edit", f.userSession, origin, "", 403},
		{"原编辑核对拒绝跨源", "POST", "/api/v1/instance-operations/c2f77e11-637d-47a0-92e3-ace09839236a/reconcile-edit", f.adminSession, "http://other.test", "", 403},
		{"原编辑核对不新建未知操作", "POST", "/api/v1/instance-operations/c2f77e11-637d-47a0-92e3-ace09839236a/reconcile-edit", f.adminSession, origin, "", 404},
		{"批量电源同样校验来源", "POST", root + "/power", f.userSession, "http://other.test", `{"action":"stop"}`, 403},
		{"批量电源拒绝无效批次", "POST", root + "/power", f.userSession, origin, `{"action":"stop"}`, 400},
		{"批量电源拒绝无权目标", "POST", root + "/power", f.userSession, origin, `{"action":"stop","requestId":"c2f77e11-637d-47a0-92e3-ace09839236a","instanceIds":["d2f77e11-637d-47a0-92e3-ace09839236a"]}`, 404},
		{"拒绝未知批次的只读查询", "GET", "/api/v1/instance-power-batches/c2f77e11-637d-47a0-92e3-ace09839236a", f.userSession, "", "", 404},
		{"管理员不能通过创建请求选择 Agent 参数", "POST", root, f.adminSession, origin, `{"agentAction":"instance.start"}`, 400},
		{"创建正文过大", "POST", root, f.adminSession, origin, `{"name":"` + strings.Repeat("x", 16<<10) + `"}`, 413},
		{"删除预览须明确模式", "POST", root + "/target/delete-preview", f.adminSession, origin, `{}`, 400},
		{"分配未传成员不是撤销所有成员", "PUT", root + "/target/assignment", f.adminSession, origin, `{"version":1}`, 400},
		{"目录预览保留管理员权限", "GET", "/api/v1/nodes/node/instance-directories?path=%2F", f.userSession, "", "", 403},
		{"目录设置须提供字段", "PUT", "/api/v1/nodes/node/instance-options", f.adminSession, origin, `null`, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			r.Header.Set("Authorization", "Bearer "+key.Key)
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if tc.token != "" {
				r.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.token})
			}
			w := httptest.NewRecorder()
			f.router.ServeHTTP(w, r)
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("返回状态=%d，期望=%d；响应头=%v 正文=%s", w.Code, tc.status, w.Header(), w.Body)
			}
			if tc.status == 200 {
				var body struct {
					Instances []json.RawMessage `json:"instances"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Instances == nil || len(body.Instances) != 0 {
					t.Fatalf("空实例列表必须返回 JSON 空数组：%s，%v", w.Body, err)
				}
			}
		})
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("只读及传输层拒绝的请求不应产生实例业务审计：%+v %v", entries, err)
	}
}

type offlineInstanceGateway struct{ instances.Gateway }

func (offlineInstanceGateway) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{}, nodes.ErrOffline
}

func TestInstanceRESTAssignmentAndVisibility(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, offlineInstanceGateway{}, f.app.Audit, f.app.Logger)
	ctx := t.Context()
	n := store.Node{ID: "node-a", Name: "节点甲", Endpoint: "http://node.test", Token: "fixture-node-secret"}
	if err := f.app.Store.AddNode(ctx, n, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: "instance-a", NodeID: n.ID, NodeName: n.Name, Provider: "process.native", RemoteID: "remote-a", Name: "实例甲", Mode: "native", WorkDir: "/host/hidden", State: "running", RunID: "old-run", Version: 1}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, b); err != nil {
		t.Fatal(err)
	}
	const path = "/api/v1/instances/instance-a"
	f.get(t, path, f.userSession, 404)
	assign := func(version int, members string, want int) map[string]any {
		t.Helper()
		r := httptest.NewRequest("PUT", path+"/assignment", strings.NewReader(fmt.Sprintf(`{"version":%d,"memberIds":%s,"expiresAt":null,"autoDelete":false,"deleteAfterDays":0}`, version, members)))
		r.Header.Set("Origin", "http://example.com")
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.adminSession})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != want {
			t.Fatalf("分配版本 %d：状态=%d，期望=%d，返回 %s：%v", version, w.Code, want, w.Body, err)
		}
		return out
	}
	members := fmt.Sprintf("[%d]", f.user.ID)
	admin := assign(1, members, 200)
	if admin["id"] != r.ID || admin["workDir"] != r.WorkDir || admin["version"] != float64(2) {
		t.Fatalf("管理员分配响应不是最新详情：%+v", admin)
	}
	assign(1, "[]", 409)
	w := f.get(t, path, f.userSession, 200)
	var ordinary map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &ordinary); err != nil || ordinary["id"] != r.ID || ordinary["status"] != "nodeOffline" || ordinary["state"] != "unknown" {
		t.Fatalf("离线受配用户必须可读节点离线与未知运行状态：%s %v", w.Body, err)
	}
	if ordinary["gracefulStop"] != false || ordinary["forceStop"] != false {
		t.Fatalf("离线时停止能力必须显式返回 false：%s", w.Body)
	}
	for _, field := range []string{"workDir", "config", "memberIds", "stopInput", "autoDelete", "remoteId", "runId"} {
		if _, ok := ordinary[field]; ok {
			t.Errorf("普通用户收到不应暴露的字段 %s", field)
		}
	}
	const opID = "operation-a"
	op := []byte(fmt.Sprintf(`{"id":%q,"instanceId":%q,"ActorID":%d,"action":"stop","status":"completed","message":"/host/private","steps":[{"action":"instance.stop","target":"/host/private","requestId":"private-node-request"}]}`, opID, r.ID, f.user.ID))
	if err := f.app.Store.WriteInstanceOperation(ctx, opID, r.NodeID, r.ID, "completed", op, true); err != nil {
		t.Fatal(err)
	}
	const opPath = "/api/v1/instance-operations/" + opID
	result := f.get(t, opPath, f.userSession, 200).Body.String()
	if strings.Contains(result, "/host/private") || strings.Contains(result, "private-node-request") || !strings.Contains(result, `"steps":[]`) {
		t.Fatalf("普通用户操作回执包含节点内部信息：%s", result)
	}
	assign(2, "[]", 200)
	f.get(t, path, f.userSession, 404)
	f.get(t, opPath, f.userSession, 404)
	entries, err := f.app.Audit.List(ctx, 0, 0, 10)
	if err != nil || len(entries) != 2 {
		t.Fatalf("仅分配与撤销成功应记业务审计：%+v %v", entries, err)
	}
	for _, entry := range entries {
		if entry.Operation != "setInstanceMembers" || entry.UserID != f.admin.ID || !strings.Contains(entry.OperationLabel, r.Name) {
			t.Errorf("实例审计不完整：%+v", entry)
		}
	}
}

func TestInstanceRESTListPaginationAndSearch(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, offlineInstanceGateway{}, f.app.Audit, f.app.Logger)
	ctx := t.Context()
	n1 := store.Node{ID: "node-east", Name: "华东节点", Endpoint: "http://east.test", Token: "secret-1"}
	n2 := store.Node{ID: "node-west", Name: "华西节点", Endpoint: "http://west.test", Token: "secret-2"}
	for _, n := range []store.Node{n1, n2} {
		if err := f.app.Store.AddNode(ctx, n, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
	}
	for i := 1; i <= 23; i++ {
		node := n1
		if i > 18 {
			node = n2
		}
		name := fmt.Sprintf("游戏服-%02d", i)
		if i == 7 {
			name = "Palworld 主服"
		}
		rec := instances.Record{
			ID:       fmt.Sprintf("inst-%02d", i),
			NodeID:   node.ID,
			NodeName: node.Name,
			Provider: "process.native",
			RemoteID: fmt.Sprintf("remote-%02d", i),
			Name:     name,
			Mode:     "native",
			WorkDir:  "/hidden/admin-only-path",
			Version:  1,
		}
		if i <= 3 {
			rec.MemberIDs = []int64{f.user.ID}
		}
		b, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.app.Store.SaveInstance(ctx, rec.ID, rec.NodeID, rec.Provider, rec.RemoteID, b); err != nil {
			t.Fatal(err)
		}
	}

	type listResp struct {
		Instances  []map[string]any `json:"instances"`
		Page       int              `json:"page"`
		PageSize   int              `json:"pageSize"`
		Total      int              `json:"total"`
		TotalPages int              `json:"totalPages"`
		Query      string           `json:"query"`
		Status     string           `json:"status"`
		NodeID     string           `json:"nodeId"`
		Nodes      []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"nodes"`
		Summary struct {
			Total   int `json:"total"`
			Running int `json:"running"`
			Stopped int `json:"stopped"`
			Other   int `json:"other"`
		} `json:"summary"`
	}

	// 默认第 1 页每页 20 条
	w := f.get(t, "/api/v1/instances", f.adminSession, 200)
	var first listResp
	if err := json.Unmarshal(w.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if first.Page != 1 || first.PageSize != 20 || first.Total != 23 || first.TotalPages != 2 || len(first.Instances) != 20 || first.Summary.Total != 23 || first.Summary.Other != 23 {
		t.Fatalf("默认分页响应异常：%+v", first)
	}

	for _, instance := range first.Instances {
		if instance["status"] != "nodeOffline" || instance["state"] != "unknown" {
			t.Fatalf("列表没有报告节点离线与未知运行状态：%+v", instance)
		}
	}

	// 第 2 页返回剩余 3 条
	w = f.get(t, "/api/v1/instances?page=2&pageSize=20", f.adminSession, 200)
	var second listResp
	if err := json.Unmarshal(w.Body.Bytes(), &second); err != nil {
		t.Fatal(err)
	}
	if second.Page != 2 || second.PageSize != 20 || second.Total != 23 || second.TotalPages != 2 || len(second.Instances) != 3 {
		t.Fatalf("第 2 页响应异常：%+v", second)
	}

	// 按关键词与节点名搜索
	w = f.get(t, "/api/v1/instances?query=palworld", f.adminSession, 200)
	var searched listResp
	if err := json.Unmarshal(w.Body.Bytes(), &searched); err != nil {
		t.Fatal(err)
	}
	if searched.Total != 1 || searched.TotalPages != 1 || searched.Query != "palworld" || len(searched.Instances) != 1 || searched.Instances[0]["id"] != "inst-07" {
		t.Fatalf("关键词搜索响应异常：%+v", searched)
	}

	// 按节点搜索并自定义页大小
	w = f.get(t, "/api/v1/instances?query=%E5%8D%8E%E8%A5%BF&page=2&pageSize=2", f.adminSession, 200)
	var nodePaged listResp
	if err := json.Unmarshal(w.Body.Bytes(), &nodePaged); err != nil {
		t.Fatal(err)
	}
	if nodePaged.Total != 5 || nodePaged.TotalPages != 3 || len(nodePaged.Instances) != 2 {
		t.Fatalf("节点搜索分页响应异常：%+v", nodePaged)
	}

	// 普通用户只看到受配实例，且不能搜索隐藏路径
	w = f.get(t, "/api/v1/instances?page=1&pageSize=2", f.userSession, 200)
	var userResp listResp
	if err := json.Unmarshal(w.Body.Bytes(), &userResp); err != nil {
		t.Fatal(err)
	}
	if userResp.Total != 3 || userResp.TotalPages != 2 || len(userResp.Instances) != 2 {
		t.Fatalf("普通用户分页响应异常：%+v", userResp)
	}
	w = f.get(t, "/api/v1/instances?query=admin-only-path", f.userSession, 200)
	var userLeak listResp
	if err := json.Unmarshal(w.Body.Bytes(), &userLeak); err != nil {
		t.Fatal(err)
	}
	if userLeak.Total != 0 || len(userLeak.Instances) != 0 {
		t.Fatalf("普通用户搜索不得匹配管理路径：%+v", userLeak)
	}

	// 节点与状态筛选：结果和汇总只反映筛选后的集合，节点选项不随筛选变化
	if len(first.Nodes) != 2 || first.Nodes[0].ID != "node-east" || first.Nodes[1].ID != "node-west" || first.Nodes[0].Name != "华东节点" {
		t.Fatalf("响应缺少稳定排序的节点选项：%+v", first.Nodes)
	}
	w = f.get(t, "/api/v1/instances?nodeId=node-west&status=nodeOffline&pageSize=2", f.adminSession, 200)
	var filtered listResp
	if err := json.Unmarshal(w.Body.Bytes(), &filtered); err != nil {
		t.Fatal(err)
	}
	if filtered.Total != 5 || filtered.TotalPages != 3 || len(filtered.Instances) != 2 || filtered.NodeID != "node-west" || filtered.Status != "nodeOffline" ||
		filtered.Summary.Total != 5 || filtered.Summary.Other != 5 || len(filtered.Nodes) != 2 {
		t.Fatalf("节点与状态组合筛选响应异常：%+v", filtered)
	}
	for _, instance := range filtered.Instances {
		if instance["nodeId"] != "node-west" {
			t.Fatalf("节点筛选混入了其他节点实例：%+v", instance)
		}
	}
	w = f.get(t, "/api/v1/instances?status=running", f.adminSession, 200)
	var noRunning listResp
	if err := json.Unmarshal(w.Body.Bytes(), &noRunning); err != nil {
		t.Fatal(err)
	}
	if noRunning.Total != 0 || noRunning.TotalPages != 0 || len(noRunning.Instances) != 0 || noRunning.Summary.Total != 0 || len(noRunning.Nodes) != 2 {
		t.Fatalf("离线节点上没有运行中的实例：%+v", noRunning)
	}
	if !strings.Contains(w.Body.String(), `"instances":[]`) {
		t.Fatalf("筛选后无结果时 instances 应为空数组：%s", w.Body.String())
	}
	w = f.get(t, "/api/v1/instances?nodeId=node-west&status=nodeOffline", f.userSession, 200)
	var userWest listResp
	if err := json.Unmarshal(w.Body.Bytes(), &userWest); err != nil {
		t.Fatal(err)
	}
	if userWest.Total != 0 || len(userWest.Instances) != 0 || len(userWest.Nodes) != 1 || userWest.Nodes[0].ID != "node-east" {
		t.Fatalf("普通用户不应通过筛选看到未分配节点的实例或选项：%+v", userWest)
	}

	// 无效分页、过长关键词、未知状态与过长节点编号返回 400
	for _, bad := range []string{
		"/api/v1/instances?status=paused",
		"/api/v1/instances?status=Running",
		"/api/v1/instances?nodeId=" + strings.Repeat("n", 201),
		"/api/v1/instances?page=0",
		"/api/v1/instances?page=-2",
		"/api/v1/instances?page=abc",
		"/api/v1/instances?pageSize=0",
		"/api/v1/instances?pageSize=101",
		"/api/v1/instances?query=" + strings.Repeat("a", 201),
	} {
		f.get(t, bad, f.adminSession, 400)
	}

	entries, err := f.app.Audit.List(ctx, 0, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("实例列表查询、分页与搜索不应产生业务审计：%+v %v", entries, err)
	}
}

type consoleTestGateway struct {
	instances.Gateway
	sent []string
	wait time.Duration
}

func (*consoleTestGateway) Get(_ context.Context, _, _, remote string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: remote, State: "running", RunID: "run", RunMode: "docker", Terminal: true}, nil
}
func (*consoleTestGateway) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{"docker": {SendCommand: true}}}, nil
}
func (g *consoleTestGateway) SendTerminalCommandWithOutput(_ context.Context, _, _, _, _, text string, wait time.Duration) (instancewire.TerminalCommandCapture, error) {
	g.sent = append(g.sent, text)
	g.wait = wait
	code := int32(0)
	return instancewire.TerminalCommandCapture{AcceptedInputID: 1, Chunks: []instancewire.TerminalOutputChunk{{Sequence: "8", Data: []byte("private output")}}, NextAfterSequence: "8", Exited: true, ExitCode: &code}, nil
}
func (g *consoleTestGateway) ReadTerminalOutput(_ context.Context, _, _, _, _ string, _ uint64, wait time.Duration) (instancewire.TerminalOutputPage, error) {
	g.wait = wait
	return instancewire.TerminalOutputPage{}, nil
}
func TestConsoleUnicodeAndTerminalWait(t *testing.T) {
	f := newDownloadFixture(t)
	g := &consoleTestGateway{}
	f.app.Instances = instances.New(f.app.Store, g, f.app.Audit, f.app.Logger)
	n := store.Node{ID: "node-a", Name: "节点甲", Endpoint: "http://node.test"}
	if err := f.app.Store.AddNode(t.Context(), n, time.Now()); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: "instance-a", NodeID: n.ID, Provider: instancewire.Docker, RemoteID: "remote", Mode: "docker", Name: "游戏"}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.SaveInstance(t.Context(), r.ID, n.ID, r.Provider, r.RemoteID, raw); err != nil {
		t.Fatal(err)
	}
	const path = "/api/v1/instances/instance-a"
	for _, tc := range []struct{ body, want string }{
		{`{"text":"say \ud800"}`, ""},
		{`{"text":"say \udc00"}`, ""},
		{`{"text":"say \ud800\ud800"}`, ""},
		{`{"text":"say \ud83d\ude00"}`, "say 😀"},
		{`{"text":"say \ufffd"}`, "say �"},
		{`{"text":"say �"}`, "say �"},
		{`{"text":"say \\uD800 \"\uD83D\uDE00\""}`, "say \\uD800 \"😀\""},
	} {
		g.sent = nil
		req := httptest.NewRequest("POST", path+"/console-input", strings.NewReader(tc.body))
		req.Header.Set("Origin", "http://example.com")
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.adminSession})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if tc.want == "" {
			if w.Code != 400 || len(g.sent) != 0 {
				t.Fatal(tc.body, w.Code, g.sent)
			}
			continue
		}
		var out instances.ConsoleInputResult
		if w.Code != 200 || len(g.sent) != 1 || g.sent[0] != tc.want || g.wait != 600*time.Millisecond || json.Unmarshal(w.Body.Bytes(), &out) != nil || out.Delivery != "accepted" || out.NextAfterSequence != "8" || !out.Exited || out.ExitCode == nil || len(out.Chunks) != 1 || string(out.Chunks[0].Data) != "private output" {
			t.Fatal(tc.body, w.Code, g.sent, w.Body)
		}
	}
	for _, q := range []string{"", "0", "99", "4001", "abc", "100&waitMs=200", "-1", "100.5"} {
		f.get(t, path+"/terminal-output?waitMs="+q, f.adminSession, 400)
	}
	for _, ms := range []int{100, 2000, 4000} {
		f.get(t, fmt.Sprintf("%s/terminal-output?waitMs=%d", path, ms), f.adminSession, 200)
		if g.wait != time.Duration(ms)*time.Millisecond {
			t.Fatal(g.wait)
		}
	}
}
