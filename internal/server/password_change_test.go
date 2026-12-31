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

func TestChangeOwnPasswordRoute(t *testing.T) {
	f := newDownloadFixture(t)
	const path = "/api/v1/me/password"
	const origin = "http://example.test"
	const newUserPassword = "changed user password 123"
	const newAdminPassword = "changed admin password 456"
	call := func(method, target, session, requestOrigin, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://example.test"+target, strings.NewReader(body))
		req.Host = "example.test"
		if requestOrigin != "" {
			req.Header.Set("Origin", requestOrigin)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if session != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		}
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	body := func(current, next string) string {
		return fmt.Sprintf(`{"currentPassword":%q,"newPassword":%q}`, current, next)
	}
	login := func(username, password string, want int) *http.Cookie {
		t.Helper()
		w := call(http.MethodPost, "/api/v1/auth/login", "", origin,
			fmt.Sprintf(`{"username":%q,"password":%q}`, username, password))
		if w.Code != want {
			t.Fatalf("登录 %s 状态=%d，期望=%d，正文=%s", username, w.Code, want, w.Body.String())
		}
		if want != http.StatusOK {
			return nil
		}
		return w.Result().Cookies()[0]
	}
	const oldPassword = "fixture-test-password"
	key, err := f.app.Store.CreateAPIKey(f.user.ID, f.userSession, "保留")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, session, requestOrigin, body string
		want                               int
	}{
		{"未登录", "", origin, body(oldPassword, newUserPassword), http.StatusUnauthorized},
		{"跨源", f.userSession, "http://elsewhere.test", body(oldPassword, newUserPassword), http.StatusForbidden},
		{"缺少当前密码", f.userSession, origin, `{"newPassword":"` + newUserPassword + `"}`, http.StatusBadRequest},
		{"当前密码为空", f.userSession, origin, body("", newUserPassword), http.StatusBadRequest},
		{"当前密码错误", f.userSession, origin, body("wrong current password", newUserPassword), http.StatusBadRequest},
		{"新密码过短", f.userSession, origin, body(oldPassword, "too-short"), http.StatusBadRequest},
		{"新旧密码相同", f.userSession, origin, body(oldPassword, oldPassword), http.StatusBadRequest},
	} {
		w := call(http.MethodPut, path, tc.session, tc.requestOrigin, tc.body)
		if w.Code != tc.want {
			t.Fatalf("%s：状态=%d，期望=%d，正文=%s", tc.name, w.Code, tc.want, w.Body.String())
		}
	}
	f.get(t, "/api/v1/auth/session", f.userSession, http.StatusOK)
	if keyBefore, err := f.app.Store.APIKey(key.Key); err != nil || keyBefore.ID != f.user.ID {
		t.Fatalf("失败提交影响了会话或 API Key：%v", err)
	}

	w := call(http.MethodPut, path, f.userSession, origin, body(oldPassword, newUserPassword))
	if w.Code != http.StatusNoContent || w.Body.Len() != 0 {
		t.Fatalf("普通用户重置本人密码失败：状态=%d 正文=%s", w.Code, w.Body.String())
	}
	cleared := false
	for _, cookie := range w.Result().Cookies() {
		if cookie.Name == sessionCookie && cookie.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatal("改密成功响应未清除当前浏览器会话 Cookie")
	}
	f.get(t, "/api/v1/auth/session", f.userSession, http.StatusUnauthorized)
	login("user", oldPassword, http.StatusUnauthorized)
	newCookie := login("user", newUserPassword, http.StatusOK)
	if newCookie == nil {
		t.Fatal("普通用户无法用新密码登录")
	}
	if ownKey, err := f.app.Store.APIKey(key.Key); err != nil || ownKey.ID != f.user.ID {
		t.Fatalf("改密撤销了 API Key：%v", err)
	}

	w = call(http.MethodPut, path, f.adminSession, origin, body(oldPassword, newAdminPassword))
	if w.Code != http.StatusNoContent {
		t.Fatalf("超级管理重置本人密码失败：状态=%d 正文=%s", w.Code, w.Body.String())
	}
	f.get(t, "/api/v1/auth/session", f.adminSession, http.StatusUnauthorized)
	login("admin", oldPassword, http.StatusUnauthorized)
	if login("admin", newAdminPassword, http.StatusOK) == nil {
		t.Fatal("超级管理无法用新密码登录")
	}

	for _, tc := range []struct {
		userID   int64
		username string
		password string
	}{
		{f.user.ID, "user", newUserPassword},
		{f.admin.ID, "admin", newAdminPassword},
	} {
		rows, err := f.app.Audit.ListFiltered(context.Background(), audit.Filter{UserID: tc.userID}, 0, 50)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, row := range rows {
			if row.Operation != "changeOwnPassword" || row.Outcome != "success" {
				continue
			}
			if row.OperationLabel != "重置密码：「"+tc.username+"」" {
				t.Fatalf("改密审计动作错误：%+v", row)
			}
			detail, err := f.app.Audit.Get(context.Background(), row.ID, tc.userID)
			if err != nil || detail.TargetID != fmt.Sprint(tc.userID) {
				t.Fatalf("改密审计目标错误：%+v err=%v", detail, err)
			}
			raw, err := json.Marshal(detail)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), tc.password) {
				t.Fatal("改密审计意外记录了密码")
			}
			found = true
		}
		if !found {
			t.Fatalf("缺少 %s 的本人改密审计", tc.username)
		}
	}
}
