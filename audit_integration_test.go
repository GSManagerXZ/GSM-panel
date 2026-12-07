package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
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

func TestPanelAuditRESTAndMCP(t *testing.T) {
	dir := t.TempDir()
	mainPath, auditPath := filepath.Join(dir, "panel.sqlite"), filepath.Join(dir, "audit.sqlite")
	data, err := store.Open(mainPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = data.Close() })
	history, err := audit.Open(auditPath, 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	const password = "Audit-test-password-67890"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	admin, _, err := data.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateUser("user", password, "user"); err != nil {
		t.Fatal(err)
	}
	user, session, err := data.Login("user", password, time.Hour)
	userID := user.ID
	if err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.TestMode)
	var logOutput bytes.Buffer
	app := &server.Server{Store: data, Audit: history, Logger: slog.New(slog.NewTextHandler(&logOutput, nil)), Version: "test"}
	router, err := newPanelRouter(app, nil, []string{"127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body, cookie, peer, bearer string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.RemoteAddr = peer
		r.Header.Set("X-Forwarded-For", "192.0.2.9, 198.51.100.17")
		r.Header.Set("Origin", "http://example.com")
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		if cookie != "" {
			r.AddCookie(&http.Cookie{Name: "gsm_session", Value: cookie})
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s: 状态 %d，期望 %d，响应 %s", method, path, w.Code, status, w.Body)
		}
		return w
	}
	const direct = "203.0.113.4:18500"
	const proxy = "127.0.0.1:18501"
	login := call("POST", "/api/v1/auth/login", fmt.Sprintf(`{"username":"admin","password":%q}`, password), "", direct, "", 200)
	adminSession := login.Result().Cookies()[0].Value
	const rejectedPassword = "Audit-rejected-password-123"
	call("POST", "/api/v1/auth/login", fmt.Sprintf(`{"username":"admin","password":%q}`, rejectedPassword), "", direct, "", 401)
	call("GET", "/api/v1/health", "", "", direct, "", 200)
	const keyName = "Test-secret-shaped-key-name"
	issued := call("POST", "/api/v1/keys", fmt.Sprintf(`{"name":%q}`, keyName), session, proxy, "", 201)
	var key api.APIKeyResponse
	decodeAuditTest(t, issued, &key)
	const forgedTarget = "Path-and-query-credential-must-not-persist"
	call("DELETE", "/api/v1/keys/"+forgedTarget+"?token="+forgedTarget, "", session, direct, "", 404)
	const documentPath = "/api/v1/openapi.json"
	call("GET", documentPath, "", "", direct, "", 401)
	call("GET", documentPath, "", "", direct, key.Key, 401)
	for _, cookie := range []string{adminSession, session} {
		w := call("GET", documentPath, "", cookie, direct, "", 200)
		if w.Header().Get("Content-Type") != "application/json; charset=utf-8" || w.Header().Get("Cache-Control") != "no-store" || w.Body.String() != api.OpenAPIJSON() {
			t.Fatal("文档响应没有返回当前构建的契约原文，或缓存设置不正确")
		}
	}
	call("GET", "/api/v1/version", "", "", direct, key.Key, 200)
	const versionToolCall = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_panel_version","arguments":{}}}`
	mcpVersion := call("POST", "/mcp", versionToolCall, "", direct, key.Key, 200)
	if !strings.Contains(mcpVersion.Body.String(), `"structuredContent":{"version":"test"}`) {
		t.Fatal("MCP 未返回版本工具的实际结果")
	}
	const forgedTool = "Unregistered-tool-secret-must-not-persist"
	call("POST", "/mcp", fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":%q,"arguments":{}}}`, forgedTool), "", direct, key.Key, 200)
	call("DELETE", "/api/v1/keys/"+key.Id, "", session, direct, "", 204)
	call("GET", "/api/v1/version", "", "", direct, key.Key, 401)
	call("POST", "/mcp", versionToolCall, "", direct, key.Key, 401)

	entries, err := history.List(context.Background(), 0, 0, 20)
	if err != nil || len(entries) != 4 {
		t.Fatalf("预期仅记录四个显式操作，得到 %+v，%v", entries, err)
	}
	if entries[0].Operation != "revokeAPIKey" || entries[0].OperationLabel != "撤销 API 令牌：「"+keyName+"」" || entries[0].UserID != userID {
		t.Fatalf("令牌撤销操作名称或对象错误：%+v，全部=%+v", entries[0], entries)
	}
	if entries[1].Operation != "createAPIKey" || entries[1].OperationLabel != "创建 API 令牌：「"+keyName+"」" || entries[1].UserID != userID || entries[1].RequesterIP != "198.51.100.17" {
		t.Fatalf("令牌创建操作名称或可信代理链错误：%+v，全部=%+v", entries[1], entries)
	}
	if entries[2].UserID != 0 || entries[2].Outcome != "failure" || entries[2].OperationLabel == "" || entries[3].UserID != admin.ID || entries[3].RequesterIP != "203.0.113.4" {
		t.Fatalf("登录动作身份或来源记录错误：%+v", entries[:2])
	}

	const list = "/api/v1/audit"
	call("GET", list, "", "", direct, key.Key, 401)
	call("GET", fmt.Sprintf("%s?userId=%d", list, admin.ID), "", session, direct, "", 403)
	call("GET", fmt.Sprintf("%s/%d", list, entries[3].ID), "", session, direct, "", 404)
	call("GET", list+"?limit=0", "", adminSession, direct, "", 400)
	call("GET", list+"/0", "", adminSession, direct, "", 400)
	var page api.AuditPage
	decodeAuditTest(t, call("GET", list+"?limit=1", "", session, direct, "", 200), &page)
	if len(page.Items) != 1 || page.Items[0].Id != entries[0].ID || page.NextBefore == nil || *page.NextBefore != entries[0].ID {
		t.Fatalf("本人的审计分页错误：%+v", page)
	}
	decodeAuditTest(t, call("GET", fmt.Sprintf("%s?userId=%d&before=%d", list, userID, *page.NextBefore), "", adminSession, direct, "", 200), &page)
	if len(page.Items) != 1 || page.Items[0].Id != entries[1].ID || page.Items[0].Operation != "创建 API 令牌：「"+keyName+"」" {
		t.Fatalf("管理员筛选和游标错误：%+v", page)
	}
	var detail api.AuditDetail
	decodeAuditTest(t, call("GET", fmt.Sprintf("%s/%d", list, entries[0].ID), "", session, direct, "", 200), &detail)
	if detail.TargetId == nil || *detail.TargetId != key.Id || detail.Request.Operation != "撤销 API 令牌：「"+keyName+"」" || detail.Method != "DELETE" || detail.Route != "/api/v1/keys/{keyID}" || detail.Status != 204 {
		t.Fatalf("详情缺少核对后的请求信息：%+v", detail)
	}
	entries, err = history.List(context.Background(), 0, 0, 20)
	if err != nil || len(entries) != 4 {
		t.Fatalf("审计查询、状态与 MCP 只读调用不应生成操作记录：%+v，%v", entries, err)
	}
	content, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	for i, secret := range []string{password, rejectedPassword, session, adminSession, key.Key, forgedTarget, forgedTool} {
		if bytes.Contains(content, []byte(secret)) {
			t.Fatalf("审计库文件写入了不应留存的信息，检查项 %d", i)
		}
	}
	if err := history.Close(); err != nil {
		t.Fatal(err)
	}
	issued = call("POST", "/api/v1/keys", `{"name":"audit-unavailable"}`, session, direct, "", 201)
	decodeAuditTest(t, issued, &key)
	if _, err := data.APIKey(key.Key); err != nil {
		t.Fatalf("审计库不可用时业务结果不正确：%v", err)
	}
	if !strings.Contains(logOutput.String(), "保存操作审计失败") || strings.Contains(logOutput.String(), key.Key) {
		t.Fatal("审计失败应留下不包含密钥的运行诊断")
	}
}

func decodeAuditTest(t *testing.T, response *httptest.ResponseRecorder, target any) {
	t.Helper()
	if err := json.Unmarshal(response.Body.Bytes(), target); err != nil {
		t.Fatal(err)
	}
}
