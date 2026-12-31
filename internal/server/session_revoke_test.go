package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
)

func TestRevokeOwnSessionsRoute(t *testing.T) {
	f := newDownloadFixture(t)
	const path = "/api/v1/me/sessions"
	const origin = "http://example.test"
	const password = "fixture-test-password"
	call := func(method, target, session, requestOrigin string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://example.test"+target, nil)
		req.Host = "example.test"
		if requestOrigin != "" {
			req.Header.Set("Origin", requestOrigin)
		}
		if session != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		}
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	login := func(username string) *http.Cookie {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "http://example.test/api/v1/auth/login",
			strings.NewReader(fmt.Sprintf(`{"username":%q,"password":%q}`, username, password)))
		req.Host = "example.test"
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("登录 %s 状态=%d，正文=%s", username, w.Code, w.Body.String())
		}
		return w.Result().Cookies()[0]
	}
	secondUser := login("user")
	secondAdmin := login("admin")
	key, err := f.app.Store.CreateAPIKey(f.user.ID, f.userSession, "保留")
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, session, requestOrigin string
		want                         int
	}{
		{"未登录", "", origin, http.StatusUnauthorized},
		{"跨源", f.userSession, "http://elsewhere.test", http.StatusForbidden},
	} {
		w := call(http.MethodDelete, path, tc.session, tc.requestOrigin)
		if w.Code != tc.want {
			t.Fatalf("%s：状态=%d，期望=%d，正文=%s", tc.name, w.Code, tc.want, w.Body.String())
		}
	}
	f.get(t, "/api/v1/auth/session", f.userSession, http.StatusOK)
	f.get(t, "/api/v1/auth/session", secondUser.Value, http.StatusOK)

	w := call(http.MethodDelete, path, f.userSession, origin)
	if w.Code != http.StatusNoContent || w.Body.Len() != 0 {
		t.Fatalf("撤销本人全部会话失败：状态=%d 正文=%s", w.Code, w.Body.String())
	}
	cleared := false
	for _, cookie := range w.Result().Cookies() {
		if cookie.Name == sessionCookie && cookie.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatal("撤销成功响应未清除当前浏览器会话 Cookie")
	}
	f.get(t, "/api/v1/auth/session", f.userSession, http.StatusUnauthorized)
	f.get(t, "/api/v1/auth/session", secondUser.Value, http.StatusUnauthorized)
	f.get(t, "/api/v1/auth/session", f.adminSession, http.StatusOK)
	f.get(t, "/api/v1/auth/session", secondAdmin.Value, http.StatusOK)
	if kept, err := f.app.Store.APIKey(key.Key); err != nil || kept.ID != f.user.ID {
		t.Fatalf("撤销设备会话影响了 API Key：%v", err)
	}
	if call(http.MethodDelete, path, f.userSession, origin).Code != http.StatusUnauthorized {
		t.Fatal("已撤销的会话仍可再次调用撤销接口")
	}
	if login("user") == nil {
		t.Fatal("撤销后无法重新登录")
	}

	if w := call(http.MethodDelete, path, f.adminSession, origin); w.Code != http.StatusNoContent {
		t.Fatalf("超级管理撤销本人全部会话失败：状态=%d 正文=%s", w.Code, w.Body.String())
	}
	f.get(t, "/api/v1/auth/session", f.adminSession, http.StatusUnauthorized)
	f.get(t, "/api/v1/auth/session", secondAdmin.Value, http.StatusUnauthorized)

	for _, tc := range []struct {
		userID   int64
		username string
	}{
		{f.user.ID, "user"},
		{f.admin.ID, "admin"},
	} {
		rows, err := f.app.Audit.ListFiltered(context.Background(), audit.Filter{UserID: tc.userID}, 0, 50)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, row := range rows {
			if row.Operation != "revokeOwnSessions" {
				continue
			}
			count++
			if row.Outcome != "success" || row.OperationLabel != "撤销所有设备会话：「"+tc.username+"」" {
				t.Fatalf("撤销设备会话审计错误：%+v", row)
			}
			detail, err := f.app.Audit.Get(context.Background(), row.ID, tc.userID)
			if err != nil || detail.TargetID != fmt.Sprint(tc.userID) {
				t.Fatalf("撤销设备会话审计目标错误：%+v err=%v", detail, err)
			}
			raw, err := json.Marshal(detail)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), password) {
				t.Fatal("撤销设备会话审计意外记录了密码")
			}
		}
		if count != 1 {
			t.Fatalf("%s 的撤销设备会话审计应为 1 条，实际 %d 条", tc.username, count)
		}
	}
}
