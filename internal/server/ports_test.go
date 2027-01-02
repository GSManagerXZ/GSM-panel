package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestNodePortsRESTContract(t *testing.T) {
	for _, scheme := range []string{"http", "https"} {
		t.Run(scheme, func(t *testing.T) {
			f := newDownloadFixture(t)
			f.app.HTTPS = scheme == "https"
			f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
			ctx := t.Context()
			const token = "not-part-of-the-port-view"
			node := store.Node{ID: "port-node", Name: "端口测试节点", Endpoint: "http://node.test:7000", Token: token}
			if err := f.app.Store.AddNode(ctx, node, time.Now()); err != nil {
				t.Fatal(err)
			}
			key, err := f.app.Store.CreateAPIKey(f.admin.ID, f.adminSession, "ports-test")
			if err != nil {
				t.Fatal(err)
			}
			origin := scheme + "://example.com"
			request := func(method, suffix, session, source, body string, want int) []byte {
				t.Helper()
				r := httptest.NewRequest(method, origin+"/api/v1/nodes/"+node.ID+suffix, strings.NewReader(body))
				r.Header.Set("Authorization", "Bearer "+key.Key)
				if source != "" {
					r.Header.Set("Origin", source)
				}
				if session != "" {
					r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
				}
				w := httptest.NewRecorder()
				f.router.ServeHTTP(w, r)
				if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), token) {
					t.Fatalf("%s %s：状态=%d，期望=%d，响应头=%v 正文=%s", method, suffix, w.Code, want, w.Header(), w.Body)
				}
				return w.Body.Bytes()
			}
			request(http.MethodGet, "/port-pool", "", "", "", 401)
			request(http.MethodGet, "/port-pool", f.userSession, "", "", 403)
			request(http.MethodGet, "/ports", f.userSession, "", "", 403)
			request(http.MethodPut, "/port-pool", f.userSession, origin, `{}`, 403)
			request(http.MethodPost, "/port-preview", f.userSession, origin, `{}`, 403)
			request(http.MethodPut, "/port-pool", f.adminSession, "", `{}`, 403)
			request(http.MethodPost, "/port-preview", f.adminSession, "https://other.test", `{}`, 403)
			request(http.MethodPost, "/port-preview", f.adminSession, origin, `{}`, 400)
			request(http.MethodGet, "/ports?page=0", f.adminSession, "", "", 400)
			request(http.MethodGet, "/ports?pageSize=101", f.adminSession, "", "", 400)

			var pool ports.Pool
			initial := request(http.MethodGet, "/port-pool", f.adminSession, "", "", 200)
			if err := json.Unmarshal(initial, &pool); err != nil || pool.TCP == nil || pool.UDP == nil {
				t.Fatalf("初始池须返回协议空数组：%s %v", initial, err)
			}
			for _, body := range []string{
				`null`, `{"tcp":[],"udp":[],"displayHost":""}`,
				`{"version":0,"udp":[],"displayHost":""}`, `{"version":0,"tcp":[],"displayHost":""}`,
				`{"version":0,"tcp":null,"udp":[],"displayHost":""}`,
				`{"version":0,"tcp":[],"udp":[],"displayHost":null}`,
				fmt.Sprintf(`{"version":%d,"tcp":[{"start":22,"end":20}],"udp":[],"displayHost":""}`, pool.Version),
			} {
				request(http.MethodPut, "/port-pool", f.adminSession, origin, body, 400)
			}
			body := fmt.Sprintf(`{"version":%d,"tcp":[{"start":40000,"end":40101}],"udp":[],"displayHost":"games.example.com"}`, pool.Version)
			saved := request(http.MethodPut, "/port-pool", f.adminSession, origin, body, 200)
			var current ports.Pool
			if err := json.Unmarshal(saved, &current); err != nil || current.Version <= pool.Version || current.DisplayHost != "games.example.com" || len(current.TCP) != 1 || current.UDP == nil {
				t.Fatalf("保存回执不是新配置：%s %v", saved, err)
			}
			before, err := f.app.Audit.List(ctx, 0, 0, 20)
			if err != nil {
				t.Fatal(err)
			}
			writes := map[string]bool{}
			for _, entry := range before {
				if entry.UserID == f.admin.ID {
					writes[entry.Operation] = true
				}
			}
			if !writes["setNodePortPool"] || !writes["setNodeDisplayAddress"] {
				t.Fatalf("端口池和显示地址保存未分别记录管理员业务审计：%+v", before)
			}
			unchanged := fmt.Sprintf(`{"version":%d,"tcp":[{"start":40000,"end":40101}],"udp":[]}`, current.Version)
			if data := request(http.MethodPut, "/port-pool", f.adminSession, origin, unchanged, 200); !strings.Contains(string(data), `"displayHost":"games.example.com"`) {
				t.Fatalf("端口池省略地址时不能清除接入配置：%s", data)
			}
			var preview ports.Preview
			data := request(http.MethodPost, "/port-preview", f.adminSession, origin, `{"config":{"mode":"native","startCommand":"game --port {gsm_port1_tcp}"}}`, 200)
			if err := json.Unmarshal(data, &preview); err != nil || len(preview.Assignments) != 1 || preview.Assignments[0].Port != 40000 || preview.Warnings == nil {
				t.Fatalf("预览未返回候选分配与提示数组：%s %v", data, err)
			}
			validAuto := `{"config":{"mode":"docker","image":"games/example:local","ports":[{"containerPort":25565,"autoHostPort":true}]}}`
			request(http.MethodPost, "/port-preview", f.adminSession, origin, validAuto, 200)
			invalidAuto := strings.Replace(validAuto, `"containerPort":25565`, `"containerPort":25565,"hostPort":40000`, 1)
			request(http.MethodPost, "/port-preview", f.adminSession, origin, invalidAuto, 400)
			for _, test := range []struct {
				query             string
				page, size, first int
			}{{"", 1, 50, 40000}, {"?page=2&pageSize=1", 2, 1, 40001}} {
				var page ports.Page
				listed := request(http.MethodGet, "/ports"+test.query, f.adminSession, "", "", 200)
				if err := json.Unmarshal(listed, &page); err != nil || page.Page != test.page || page.PageSize != test.size || page.Total != 102 || len(page.Items) != test.size || page.Items[0].Port != test.first || page.Items[0].Status != ports.Available {
					t.Fatalf("端口分页不匹配或预览已意外占用端口：%s %v", listed, err)
				}
			}
			request(http.MethodGet, "/port-pool", f.adminSession, "", "", 200)
			after, err := f.app.Audit.List(ctx, 0, 0, 20)
			if err != nil || len(after) != len(before) {
				t.Fatalf("读取和预览不应产生业务审计：写入后=%+v，读取后=%+v，错误=%v", before, after, err)
			}
			stale := fmt.Sprintf(`{"version":%d,"tcp":[],"udp":[],"displayHost":""}`, pool.Version)
			request(http.MethodPut, "/port-pool", f.adminSession, origin, stale, 409)
		})
	}
}

func TestInstancePortRESTDetailVisibility(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, offlineInstanceGateway{}, f.app.Audit, f.app.Logger)
	ctx := t.Context()
	node := store.Node{ID: "port-node", Name: "端口测试节点", Endpoint: "https://127.9.0.1:7100", Token: "private-node-token"}
	if err := f.app.Store.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	instance := instances.Record{
		ID: "instance-a", NodeID: node.ID, Provider: "process.native", RemoteID: "remote-a", Name: "测试实例", Mode: "native", WorkDir: "/private/workdir", Version: 1,
		Ports: &ports.Saved{Assignments: []ports.Assignment{{Port: 40000, Protocols: []string{"tcp"}, Variables: []string{"{gsm_port1_tcp}"}, Purpose: "游戏连接"}}},
	}
	save := func() {
		t.Helper()
		data, err := json.Marshal(instance)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.app.Store.SaveInstance(ctx, instance.ID, node.ID, instance.Provider, instance.RemoteID, data); err != nil {
			t.Fatal(err)
		}
	}
	save()
	path := "/api/v1/instances/" + instance.ID
	f.get(t, path, f.userSession, 404)
	instance.MemberIDs = []int64{f.user.ID}
	save()
	for _, who := range []struct {
		admin   bool
		session string
	}{{true, f.adminSession}, {false, f.userSession}} {
		body := f.get(t, path, who.session, 200).Body.String()
		var detail struct {
			Connections []ports.Connection `json:"connections"`
			Assignments []ports.Assignment `json:"portAssignments"`
		}
		if err := json.Unmarshal([]byte(body), &detail); err != nil || len(detail.Connections) != 1 {
			t.Fatalf("未返回可见实例的连接地址：%s %v", body, err)
		}
		connection := detail.Connections[0]
		if connection.Port != 40000 || !connection.PanelHost || connection.Host != "" || connection.Purpose != "游戏连接" || strings.Contains(body, node.Token) || strings.Contains(body, node.Endpoint) {
			t.Fatalf("回环节点应仅显示面板主机回退及游戏端口：%s", body)
		}
		if who.admin {
			if len(detail.Assignments) != 1 || len(detail.Assignments[0].Variables) != 1 {
				t.Fatalf("管理员未取得端口分配及变量：%s", body)
			}
		} else if strings.Contains(body, `"portAssignments"`) || strings.Contains(body, "gsm_port") || strings.Contains(body, instance.WorkDir) {
			t.Fatalf("普通用户取得了管理信息：%s", body)
		}
	}
}
