package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func TestAdminAccountAPI(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	data, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	history, err := audit.Open(filepath.Join(dir, "audit.sqlite"), 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	const oldPassword = "fixture-password-old-5244"
	const newPassword = "fixture-password-new-6780"
	const latestPassword = "fixture-password-final-9330"
	if err := data.CreateAdmin("admin", oldPassword); err != nil {
		t.Fatal(err)
	}
	router, err := newPanelRouter(&server.Server{Store: data, Audit: history, Logger: slog.New(slog.DiscardHandler)}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body, cookie, key, origin string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		if cookie != "" {
			r.AddCookie(&http.Cookie{Name: "gsm_session", Value: cookie})
		}
		if key != "" {
			r.Header.Set("Authorization", "Bearer "+key)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s 响应状态=%d，期望=%d，正文=%s", method, path, w.Code, status, w.Body)
		}
		return w
	}
	const origin = "http://example.com"
	login := func(username, password string, status int) string {
		t.Helper()
		w := call("POST", "/api/v1/auth/login", fmt.Sprintf(`{"username":%q,"password":%q}`, username, password), "", "", origin, status)
		if status == http.StatusOK {
			return w.Result().Cookies()[0].Value
		}
		return ""
	}
	admin := login("admin", oldPassword, 200)
	const users = "/api/v1/users"
	body := fmt.Sprintf(`{"username":"  sample  ","password":%q,"role":"user"}`, oldPassword)
	call("POST", users, body, admin, "", "http://foreign.test", 403)
	w := call("POST", users, body, admin, "", origin, 201)
	var created api.UserSummary
	decodeAuditTest(t, w, &created)
	if created.Id <= 1 || created.Username != "sample" || created.Role != "user" || created.Banned || created.PrimaryAdmin || created.CreatedAt.IsZero() || strings.Contains(w.Body.String(), "password") {
		t.Fatalf("普通账号回执不正确：%+v", created)
	}
	call("POST", users, body, admin, "", origin, 409)
	call("POST", users, `{"username":"badrole","password":"fixture-password-new-6780","role":"operator"}`, admin, "", origin, 400)
	call("POST", users, `{"username":"missingrole","password":"fixture-password-new-6780"}`, admin, "", origin, 400)
	adminCreatedResponse := call("POST", users, fmt.Sprintf(`{"username":"newadmin","password":%q,"role":"admin"}`, oldPassword), admin, "", origin, 201)
	var createdAdmin api.UserSummary
	decodeAuditTest(t, adminCreatedResponse, &createdAdmin)
	if createdAdmin.Role != "admin" || createdAdmin.Username != "newadmin" || createdAdmin.PrimaryAdmin {
		t.Fatalf("超级管理账号回执不正确：%+v", createdAdmin)
	}
	newAdmin := login("newadmin", oldPassword, 200)
	auditBeforeRead, err := history.List(context.Background(), 0, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	call("GET", users, "", admin, "", "", 200)
	call("GET", "/api/v1/me/audit", "", admin, "", "", 200)
	auditAfterRead, err := history.List(context.Background(), 0, 0, 100)
	if err != nil || len(auditAfterRead) != len(auditBeforeRead) {
		t.Fatalf("用户与审计只读请求不应新增操作记录：前=%d 后=%d err=%v", len(auditBeforeRead), len(auditAfterRead), err)
	}
	var page api.UserPage
	decodeAuditTest(t, call("GET", users+"?limit=1", "", admin, "", "", 200), &page)
	if len(page.Items) != 1 || page.Items[0].Id != createdAdmin.Id || page.NextBefore == nil || *page.NextBefore != createdAdmin.Id {
		t.Fatalf("账号分页错误：%+v", page)
	}
	decodeAuditTest(t, call("GET", fmt.Sprintf("%s?role=admin&before=%d", users, *page.NextBefore), "", admin, "", "", 200), &page)
	if len(page.Items) != 1 || page.Items[0].Role != "admin" || !page.Items[0].PrimaryAdmin {
		t.Fatalf("固定用户组过滤错误：%+v", page)
	}
	call("GET", users+"?role=operator", "", admin, "", "", 400)
	call("PUT", users+"/1/ban", "", admin, "", origin, 403)
	call("DELETE", users+"/1/ban", "", admin, "", origin, 403)
	call("PUT", users+"/1/password", `{"password":"valid-test-password"}`, admin, "", origin, 403)
	call("PUT", users+"/1/ban", "", newAdmin, "", origin, 403)
	call("DELETE", users+"/1/ban", "", newAdmin, "", origin, 403)
	call("PUT", users+"/1/password", fmt.Sprintf(`{"password":%q}`, newPassword), newAdmin, "", origin, 403)
	call("PUT", users+"/999999/ban", "", admin, "", origin, 404)

	// 后续管理员可以管理普通用户和其他后续管理员，但不能管理首位管理员。
	call("PUT", fmt.Sprintf("%s/%d/ban", users, created.Id), "", newAdmin, "", origin, 204)
	call("DELETE", fmt.Sprintf("%s/%d/ban", users, created.Id), "", newAdmin, "", origin, 204)
	thirdResponse := call("POST", users, fmt.Sprintf(`{"username":"thirdadmin","password":%q,"role":"admin"}`, oldPassword), admin, "", origin, 201)
	var thirdAdmin api.UserSummary
	decodeAuditTest(t, thirdResponse, &thirdAdmin)
	if thirdAdmin.Role != "admin" || thirdAdmin.PrimaryAdmin {
		t.Fatalf("后续超级管理账号回执不正确：%+v", thirdAdmin)
	}
	thirdTarget := fmt.Sprintf("%s/%d", users, thirdAdmin.Id)
	call("PUT", thirdTarget+"/password", fmt.Sprintf(`{"password":%q}`, newPassword), newAdmin, "", origin, 204)
	login("thirdadmin", oldPassword, 401)
	thirdSession := login("thirdadmin", newPassword, 200)
	call("PUT", thirdTarget+"/ban", "", newAdmin, "", origin, 204)
	call("GET", "/api/v1/auth/session", "", thirdSession, "", "", 401)
	login("thirdadmin", newPassword, 401)
	call("DELETE", thirdTarget+"/ban", "", newAdmin, "", origin, 204)
	login("thirdadmin", newPassword, 200)

	// 首位管理员可以管理它之后创建的超级管理。
	call("PUT", thirdTarget+"/password", fmt.Sprintf(`{"password":%q}`, latestPassword), admin, "", origin, 204)
	login("thirdadmin", newPassword, 401)
	login("thirdadmin", latestPassword, 200)
	call("PUT", thirdTarget+"/ban", "", admin, "", origin, 204)
	login("thirdadmin", latestPassword, 401)
	call("DELETE", thirdTarget+"/ban", "", admin, "", origin, 204)
	login("thirdadmin", latestPassword, 200)

	u := login("sample", oldPassword, 200)
	call("GET", users, "", u, "", "", 403)
	call("POST", users, body, u, "", origin, 403)
	const keys = "/api/v1/keys"
	var key api.APIKeyResponse
	decodeAuditTest(t, call("POST", keys, `{"name":"own"}`, u, "", origin, 201), &key)
	call("GET", users, "", "", key.Key, "", 401)
	call("PUT", fmt.Sprintf("%s/%d/ban", users, created.Id), "", "", key.Key, origin, 401)
	call("DELETE", keys+"/"+key.Id, "", admin, "", origin, 404)
	var keyPage api.APIKeyPage
	decodeAuditTest(t, call("GET", keys, "", admin, "", "", 200), &keyPage)
	if len(keyPage.Items) != 0 {
		t.Fatal("管理员列表返回了他人的 Key")
	}
	w = call("GET", keys, "", u, "", "", 200)
	decodeAuditTest(t, w, &keyPage)
	if len(keyPage.Items) != 1 || keyPage.Items[0].Id != key.Id || keyPage.Items[0].Revoked || keyPage.Items[0].CreatedAt.IsZero() || strings.Contains(w.Body.String(), key.Key) || strings.Contains(w.Body.String(), `"key"`) {
		t.Fatal("Key 列表元数据错误，或返回了凭据")
	}

	target := fmt.Sprintf("%s/%d", users, created.Id)
	call("PUT", target+"/password", fmt.Sprintf(`{"password":%q}`, newPassword), admin, "", origin, 204)
	call("GET", "/api/v1/status", "", u, "", "", 401)
	call("GET", "/api/v1/version", "", "", key.Key, "", 200)
	login("sample", oldPassword, 401)
	u = login("sample", newPassword, 200)
	call("PUT", target+"/ban", "", u, "", origin, 403)
	call("PUT", target+"/ban", "", admin, "", origin, 204)
	call("GET", "/api/v1/auth/session", "", u, "", "", 401)
	call("GET", "/api/v1/openapi.json", "", u, "", "", 401)
	call("POST", keys, `{"name":"blocked"}`, u, "", origin, 401)
	call("GET", "/api/v1/version", "", "", key.Key, "", 401)
	call("POST", "/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_panel_version","arguments":{}}}`, "", key.Key, "", 401)
	call("PUT", target+"/password", fmt.Sprintf(`{"password":%q}`, latestPassword), admin, "", origin, 204)
	login("sample", latestPassword, 401)
	decodeAuditTest(t, call("GET", users+"?role=user", "", admin, "", "", 200), &page)
	if len(page.Items) != 1 || !page.Items[0].Banned {
		t.Fatal("封禁期间重置密码后，封禁状态未保留")
	}
	call("DELETE", target+"/ban", "", admin, "", origin, 204)
	login("sample", newPassword, 401)
	login("sample", latestPassword, 200)
	call("GET", keys, "", u, "", "", 401)
	call("GET", "/api/v1/version", "", "", key.Key, "", 401)

	var auditPage api.AuditPage
	decodeAuditTest(t, call("GET", "/api/v1/me/audit", "", admin, "", "", 200), &auditPage)
	found, createdAdminAudited, createdUserAudited, thirdAdminResetAudited := false, false, false, false
	for _, record := range auditPage.Items {
		if record.OperationCode == "createUser" && record.Outcome == "success" {
			var expectedID int64
			switch record.Operation {
			case "创建超级管理：「newadmin」":
				expectedID = createdAdmin.Id
				createdAdminAudited = true
			case "创建普通用户：「sample」":
				expectedID = created.Id
				createdUserAudited = true
			}
			if expectedID != 0 {
				w = call("GET", fmt.Sprintf("/api/v1/me/audit/%d", record.Id), "", admin, "", "", 200)
				var detail api.AuditDetail
				decodeAuditTest(t, w, &detail)
				if detail.TargetId == nil || *detail.TargetId != fmt.Sprint(expectedID) {
					t.Fatalf("创建用户审计目标编号错误：%s", record.Operation)
				}
			}
		}
		if record.OperationCode == "resetUserPassword" && record.Outcome == "success" {
			w = call("GET", fmt.Sprintf("/api/v1/me/audit/%d", record.Id), "", admin, "", "", 200)
			var detail api.AuditDetail
			decodeAuditTest(t, w, &detail)
			var expectedID int64
			switch detail.Request.Operation {
			case "重置密码：「sample」":
				expectedID = created.Id
				found = true
			case "重置密码：「thirdadmin」":
				expectedID = thirdAdmin.Id
				thirdAdminResetAudited = true
			default:
				t.Fatalf("意外出现未覆盖的重置密码审计：%s", detail.Request.Operation)
			}
			if detail.TargetId == nil || *detail.TargetId != fmt.Sprint(expectedID) || strings.Contains(w.Body.String(), latestPassword) {
				t.Fatal("重置密码审计对象错误，或意外记录了密码")
			}
		}
	}
	if !found {
		t.Fatal("缺少重置密码审计")
	}
	if !createdAdminAudited || !createdUserAudited || !thirdAdminResetAudited {
		t.Fatalf("审计缺少目标账号：admin=%t user=%t thirdAdminReset=%t", createdAdminAudited, createdUserAudited, thirdAdminResetAudited)
	}
}
