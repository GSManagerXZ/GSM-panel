package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
)

func TestAssistantDockPreferenceRoute(t *testing.T) {
	f := newDownloadFixture(t)
	const path = "/api/v1/me/assistant-dock"
	ctx := context.Background()
	call := func(method, target, session, origin, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://example.test"+target, strings.NewReader(body))
		req.Host = "example.test"
		if origin != "" {
			req.Header.Set("Origin", origin)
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
	readSession := func(session string) api.SessionResponse {
		t.Helper()
		w := f.get(t, "/api/v1/auth/session", session, http.StatusOK)
		var out api.SessionResponse
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	rows := func() []audit.Entry {
		t.Helper()
		out, err := f.app.Audit.ListFiltered(ctx, audit.Filter{UserID: f.user.ID}, 0, 20)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	if got := readSession(f.userSession); !got.AssistantDockVisible {
		t.Fatal("新账号的助手常驻入口应默认开启")
	}
	if got := rows(); len(got) != 0 {
		t.Fatalf("读取会话不应产生审计：%+v", got)
	}
	for _, tc := range []struct {
		name, session, origin, body string
		want                        int
	}{
		{"未登录", "", "http://example.test", `{"visible":false}`, http.StatusUnauthorized},
		{"跨源", f.userSession, "http://elsewhere.test", `{"visible":false}`, http.StatusForbidden},
		{"缺少状态", f.userSession, "http://example.test", `{}`, http.StatusBadRequest},
		{"状态为空", f.userSession, "http://example.test", `{"visible":null}`, http.StatusBadRequest},
		{"状态类型错误", f.userSession, "http://example.test", `{"visible":"false"}`, http.StatusBadRequest},
	} {
		w := call(http.MethodPut, path, tc.session, tc.origin, tc.body)
		if w.Code != tc.want {
			t.Fatalf("%s：状态=%d，期望=%d，正文=%s", tc.name, w.Code, tc.want, w.Body.String())
		}
	}
	if got := readSession(f.userSession); !got.AssistantDockVisible {
		t.Fatal("无效或未授权请求不应改变入口显示")
	}

	w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"visible":false}`)
	if w.Code != http.StatusOK || w.Body.String() != `{"visible":false}` {
		t.Fatalf("关闭入口失败：状态=%d body=%s", w.Code, w.Body.String())
	}
	if got := readSession(f.userSession); got.AssistantDockVisible {
		t.Fatal("重新读取会话仍显示入口已开启")
	}
	if got := readSession(f.adminSession); !got.AssistantDockVisible {
		t.Fatal("修改本人偏好不应影响其他账号")
	}
	if w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"visible":false}`); w.Code != http.StatusOK {
		t.Fatalf("幂等关闭失败：%d %s", w.Code, w.Body.String())
	}
	if w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"visible":true}`); w.Code != http.StatusOK || w.Body.String() != `{"visible":true}` {
		t.Fatalf("重新开启入口失败：%d %s", w.Code, w.Body.String())
	}
	if got := readSession(f.userSession); !got.AssistantDockVisible {
		t.Fatal("重新开启后会话没有读到最新状态")
	}

	got := rows()
	if len(got) != 2 {
		t.Fatalf("应只在两次实际变化时记录审计：%+v", got)
	}
	if got[0].Operation != "setAssistantDockVisibility" || got[0].OperationLabel != "开启 AI 助手右下角常驻入口" ||
		got[0].Outcome != "success" || got[1].OperationLabel != "关闭 AI 助手右下角常驻入口" {
		t.Fatalf("入口设置审计摘要错误：%+v", got)
	}
	closed, err := f.app.Audit.Get(ctx, got[1].ID, f.user.ID)
	if err != nil || closed.TargetID != strconv.FormatInt(f.user.ID, 10) {
		t.Fatalf("关闭入口审计目标编号错误：%+v err=%v", closed, err)
	}
}
