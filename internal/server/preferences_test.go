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

func TestPageBackgroundPreferenceRoute(t *testing.T) {
	f := newDownloadFixture(t)
	const path = "/api/v1/me/page-background"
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

	if got := readSession(f.userSession); got.PageBackgroundUrl != "" {
		t.Fatalf("新账号页面背景默认应为空：%q", got.PageBackgroundUrl)
	}
	if got := rows(); len(got) != 0 {
		t.Fatalf("读取会话不应产生审计：%+v", got)
	}
	for _, tc := range []struct {
		name, session, origin, body string
		want                        int
	}{
		{"未登录", "", "http://example.test", `{"url":"https://t.alcy.cc/ycy"}`, http.StatusUnauthorized},
		{"跨源", f.userSession, "http://elsewhere.test", `{"url":"https://t.alcy.cc/ycy"}`, http.StatusForbidden},
		{"缺少字段", f.userSession, "http://example.test", `{}`, http.StatusBadRequest},
		{"字段为空值", f.userSession, "http://example.test", `{"url":null}`, http.StatusBadRequest},
		{"字段类型错误", f.userSession, "http://example.test", `{"url":123}`, http.StatusBadRequest},
		{"非法协议javascript", f.userSession, "http://example.test", `{"url":"javascript:alert(1)"}`, http.StatusBadRequest},
		{"非法协议data", f.userSession, "http://example.test", `{"url":"data:image/png;base64,AAAA"}`, http.StatusBadRequest},
		{"含内嵌凭据", f.userSession, "http://example.test", `{"url":"https://user:pass@example.com/bg.jpg"}`, http.StatusBadRequest},
		{"相对路径", f.userSession, "http://example.test", `{"url":"/bg.jpg"}`, http.StatusBadRequest},
		{"含内部空格", f.userSession, "http://example.test", `{"url":"https://example.com/my bg.jpg"}`, http.StatusBadRequest},
	} {
		w := call(http.MethodPut, path, tc.session, tc.origin, tc.body)
		if w.Code != tc.want {
			t.Fatalf("%s：状态=%d，期望=%d，正文=%s", tc.name, w.Code, tc.want, w.Body.String())
		}
	}
	if got := readSession(f.userSession); got.PageBackgroundUrl != "" {
		t.Fatalf("无效或未授权请求不应改变页面背景：%q", got.PageBackgroundUrl)
	}

	// MCP 身份调用应被拒绝
	mcpReq := httptest.NewRequest(http.MethodPut, "http://example.test"+path, strings.NewReader(`{"url":"https://t.alcy.cc/ycy"}`))
	mcpReq.Host = "example.test"
	mcpReq.Header.Set("Origin", "http://example.test")
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq = mcpReq.WithContext(WithMCPPrincipal(mcpReq.Context(), f.user))
	mcpRec := httptest.NewRecorder()
	f.router.ServeHTTP(mcpRec, mcpReq)
	if mcpRec.Code != http.StatusForbidden {
		t.Fatalf("MCP 身份应禁止设置页面背景：状态=%d 正文=%s", mcpRec.Code, mcpRec.Body.String())
	}

	// 合法设置（含首尾空白自动裁剪）
	w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"url":"  https://t.alcy.cc/ycy  "}`)
	if w.Code != http.StatusOK || w.Body.String() != `{"url":"https://t.alcy.cc/ycy"}` {
		t.Fatalf("保存页面背景失败：状态=%d body=%s", w.Code, w.Body.String())
	}
	if got := readSession(f.userSession); got.PageBackgroundUrl != "https://t.alcy.cc/ycy" {
		t.Fatalf("重新读取会话未返回最新页面背景：%q", got.PageBackgroundUrl)
	}
	if got := readSession(f.adminSession); got.PageBackgroundUrl != "" {
		t.Fatalf("修改本人页面背景不应影响其他账号：%q", got.PageBackgroundUrl)
	}

	// 幂等重复保存不新增审计
	if w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"url":"https://t.alcy.cc/ycy"}`); w.Code != http.StatusOK {
		t.Fatalf("幂等保存失败：%d %s", w.Code, w.Body.String())
	}

	// 允许局域网 HTTP 自定义图片地址
	if w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"url":"http://192.168.10.20:8080/bg.png?v=1"}`); w.Code != http.StatusOK || w.Body.String() != `{"url":"http://192.168.10.20:8080/bg.png?v=1"}` {
		t.Fatalf("保存自定义 HTTP 背景失败：%d %s", w.Code, w.Body.String())
	}

	// 传空字符串恢复默认背景
	if w := call(http.MethodPut, path, f.userSession, "http://example.test", `{"url":""}`); w.Code != http.StatusOK || w.Body.String() != `{"url":""}` {
		t.Fatalf("恢复默认背景失败：%d %s", w.Code, w.Body.String())
	}
	if got := readSession(f.userSession); got.PageBackgroundUrl != "" {
		t.Fatalf("恢复默认后会话未清空页面背景：%q", got.PageBackgroundUrl)
	}

	got := rows()
	if len(got) != 3 {
		t.Fatalf("应只在三次实际变化时记录审计：%+v", got)
	}
	if got[0].Operation != "setPageBackground" || got[0].OperationLabel != "恢复默认页面背景" ||
		got[1].Operation != "setPageBackground" || got[1].OperationLabel != "设置自定义页面背景" ||
		got[2].Operation != "setPageBackground" || got[2].OperationLabel != "设置自定义页面背景" {
		t.Fatalf("页面背景审计摘要错误：%+v", got)
	}
	for _, entry := range got {
		if strings.Contains(entry.OperationLabel, "http") || strings.Contains(entry.OperationLabel, "alcy") {
			t.Fatalf("审计摘要不得包含原始 URL：%+v", entry)
		}
		detail, err := f.app.Audit.Get(ctx, entry.ID, f.user.ID)
		if err != nil || detail.TargetID != strconv.FormatInt(f.user.ID, 10) {
			t.Fatalf("页面背景审计目标编号错误：%+v err=%v", detail, err)
		}
	}
}
