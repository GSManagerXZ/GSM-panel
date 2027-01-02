package server

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

// 模板业务只对正式多节点的超级管理开放：未登录、普通用户与缺失同源来源都在进入服务前被拒绝。
// admin 在空库（默认多节点）会到达服务并因对象不存在返回 4xx，证明路由已装配且角色门通过。
func TestTemplateBusinessRoutesRequireAdminOrigin(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	const password = "correct horse battery staple"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateUser("member", password, "user"); err != nil {
		t.Fatal(err)
	}
	_, adminToken, err := data.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	_, memberToken, err := data.Login("member", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, &Server{Store: data, Instances: instances.New(data, nil, nil, nil)})

	const uuid = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const tid = "11111111-2222-4333-8444-555555555555"
	const iid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	routes := []struct {
		name, method, path, body string
	}{
		{"列出模板", http.MethodGet, "/api/v1/nodes/node-a/instance-templates", ""},
		{"新建空模板", http.MethodPost, "/api/v1/nodes/node-a/instance-templates", `{"requestId":"` + uuid + `","name":"模板 A"}`},
		{"读取模板", http.MethodGet, "/api/v1/nodes/node-a/instance-templates/" + tid, ""},
		{"更新模板", http.MethodPatch, "/api/v1/nodes/node-a/instance-templates/" + tid, `{"version":1,"name":"模板 A"}`},
		{"预览删除模板", http.MethodPost, "/api/v1/nodes/node-a/instance-templates/" + tid + "/delete-preview", `{"version":1}`},
		{"删除模板", http.MethodDelete, "/api/v1/nodes/node-a/instance-templates/" + tid, `{"requestId":"` + uuid + `","confirmation":"preview-token"}`},
		{"从模板创建实例", http.MethodPost, "/api/v1/nodes/node-a/instance-templates/" + tid + "/instances",
			`{"requestId":"` + uuid + `","nodeId":"node-a","name":"实例","mode":"native","workDir":"/srv/instance","createDirectory":true,"config":{"mode":"native"},"assignment":{"memberIds":[]},"templateVersion":1}`},
		{"克隆为模板", http.MethodPost, "/api/v1/instances/" + iid + "/clone-to-template", `{"requestId":"` + uuid + `","name":"克隆模板"}`},
		{"预览模板维护", http.MethodPost, "/api/v1/instances/" + iid + "/template-maintenance/preview", `{"mode":"reinstall"}`},
		{"确认模板维护", http.MethodPost, "/api/v1/instances/" + iid + "/template-maintenance", `{"requestId":"` + uuid + `","mode":"reinstall","confirmation":"preview-token"}`},
	}
	type caller struct {
		name  string
		token string
	}
	for _, tc := range routes {
		for _, c := range []caller{{"anonymous", ""}, {"member", memberToken}, {"admin", adminToken}} {
			t.Run(tc.name+"/"+c.name, func(t *testing.T) {
				send := func(origin bool) int {
					var body *strings.Reader
					if tc.body == "" {
						body = strings.NewReader("")
					} else {
						body = strings.NewReader(tc.body)
					}
					request := httptest.NewRequest(tc.method, tc.path, body)
					request.Host = "panel.test"
					if tc.body != "" {
						request.Header.Set("Content-Type", "application/json")
					}
					if c.token != "" {
						request.AddCookie(&http.Cookie{Name: sessionCookie, Value: c.token})
					}
					if origin {
						request.Header.Set("Origin", "http://panel.test")
					}
					w := httptest.NewRecorder()
					router.ServeHTTP(w, request)
					return w.Code
				}
				read := tc.method == http.MethodGet || tc.method == http.MethodHead
				switch c.name {
				case "anonymous":
					if read {
						if got := send(false); got != http.StatusUnauthorized {
							t.Fatalf("未登录读取应返回 401，实际 %d", got)
						}
					} else {
						if got := send(false); got != http.StatusForbidden {
							t.Fatalf("缺少同源来源的写请求应返回 403，实际 %d", got)
						}
						if got := send(true); got != http.StatusUnauthorized {
							t.Fatalf("有同源来源但未登录应返回 401，实际 %d", got)
						}
					}
				case "member":
					if got := send(true); got != http.StatusForbidden {
						t.Fatalf("普通用户必须被角色门拒绝（403），实际 %d", got)
					}
				case "admin":
					got := send(!read)
					// 空库没有节点/模板/实例；只要求通过同源、会话和角色门并到达服务，不得到 401/403/5xx。
					if got == http.StatusUnauthorized || got == http.StatusForbidden || got >= http.StatusInternalServerError {
						t.Fatalf("超级管理正常请求不应被认证/角色门或服务故障挡住，实际 %d", got)
					}
					if got < 400 || got >= 500 {
						t.Fatalf("空库的不可核实对象应返回 4xx，实际 %d", got)
					}
				}
			})
		}
	}
}
