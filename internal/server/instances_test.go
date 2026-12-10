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
	if err := json.Unmarshal(w.Body.Bytes(), &ordinary); err != nil || ordinary["id"] != r.ID || ordinary["state"] != "unknown" {
		t.Fatalf("离线受配用户必须可读未知状态：%s %v", w.Body, err)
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
