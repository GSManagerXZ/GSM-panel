package server

import (
	"encoding/json"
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

func TestSessionRoutesUseSameCookieAuthorization(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	app := &Server{Store: data, Version: "0.1.0", WebReady: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)

	login := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"admin","password":"correct horse battery staple"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://example.test")
	request.Host = "example.test"
	router.ServeHTTP(login, request)
	if login.Code != http.StatusOK {
		t.Fatalf("登录状态=%d body=%s", login.Code, login.Body.String())
	}
	cookie := login.Result().Cookies()[0]
	if cookie.Name != sessionCookie || cookie.Value == "" || cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("HTTP 会话 Cookie 属性错误：%+v", cookie)
	}

	session := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/v1/auth/session", nil)
	request.AddCookie(cookie)
	router.ServeHTTP(session, request)
	if session.Code != http.StatusOK || !strings.Contains(session.Body.String(), `"role":"admin"`) {
		t.Fatalf("会话状态=%d body=%s", session.Code, session.Body.String())
	}

	status := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/v1/status", nil)
	request.AddCookie(cookie)
	router.ServeHTTP(status, request)
	if status.Code != http.StatusOK {
		t.Fatalf("状态状态=%d body=%s", status.Code, status.Body.String())
	}
	var payload api.StatusResponse
	if err := json.Unmarshal(status.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.Ready || payload.Transport.Https {
		t.Fatalf("初始化后或 HTTP 状态错误：%+v", payload)
	}
	if payload.Transport.Warning == nil || *payload.Transport.Warning == "" {
		t.Fatal("HTTP 明文风险提示缺失")
	}
}

func TestInstanceLogRouteRequiresSessionAndDoesNotCache(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	_, token, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, &Server{Store: data, Instances: instances.New(data, nil, nil, nil)})
	for _, tc := range []struct {
		session bool
		status  int
	}{{false, http.StatusUnauthorized}, {true, http.StatusNotFound}} {
		request := httptest.NewRequest(http.MethodGet, "/api/v1/instances/unknown/logs", nil)
		if tc.session {
			request.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, request)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("会话=%v，返回=%d，预期=%d，响应头=%v", tc.session, w.Code, tc.status, w.Header())
		}
	}
}

func TestAuthenticateAPIKeyHeaderSchemeIsCaseInsensitive(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	user, session, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := data.CreateAPIKey(user.ID, session, "auth-scheme")
	if err != nil {
		t.Fatal(err)
	}
	for i, header := range []string{
		"Bearer " + key.Key,
		"bearer " + key.Key,
		"BEARER " + key.Key,
		"  BeArEr   " + key.Key + "  ",
	} {
		got, err := AuthenticateAPIKeyHeader(header, data)
		if err != nil || got.ID != user.ID {
			t.Errorf("有效 Bearer 方案未识别，第 %d 种形式：user=%+v err=%v", i, got, err)
		}
	}
	for i, header := range []string{"", "Bearer", "Bearer ", "Basic " + key.Key} {
		if _, err := AuthenticateAPIKeyHeader(header, data); err != store.ErrKeyNotFound {
			t.Errorf("无效 Authorization 方案未拒绝，第 %d 种形式：err=%v", i, err)
		}
	}
}

func TestHTTPSLoginUsesSecureCookieAndOrigin(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	app := &Server{Store: data, Version: "0.1.0", WebReady: true, HTTPS: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"admin","password":"correct horse battery staple"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "https://panel.test")
	request.Host = "panel.test"
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("HTTPS 登录状态=%d body=%s", recorder.Code, recorder.Body.String())
	}
	cookie := recorder.Result().Cookies()[0]
	if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("HTTPS 会话 Cookie 属性错误：%+v", cookie)
	}
}

func TestLoginRejectsUnknownAndOversizedJSON(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	app := &Server{Store: data, Version: "0.1.0", WebReady: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)
	for _, test := range []struct {
		name   string
		body   string
		status int
	}{
		{name: "unknown_field", body: `{"username":"admin","password":"correct horse battery staple","extra":true}`, status: http.StatusBadRequest},
		{name: "oversized", body: `{"padding":"` + strings.Repeat("x", 17<<10) + `"}`, status: http.StatusRequestEntityTooLarge},
	} {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(test.body))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("Origin", "http://panel.test")
			request.Host = "panel.test"
			router.ServeHTTP(recorder, request)
			if recorder.Code != test.status {
				t.Fatalf("状态=%d，期望=%d，正文=%s", recorder.Code, test.status, recorder.Body.String())
			}
		})
	}
}

func TestLoginBoundsConcurrentPasswordChecks(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	for range maxConcurrentPasswordChecks {
		loginSlots <- struct{}{}
	}
	defer func() {
		for range maxConcurrentPasswordChecks {
			<-loginSlots
		}
	}()
	app := &Server{Store: data, Version: "0.1.0", WebReady: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"admin","password":"correct horse battery staple"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://panel.test")
	request.Host = "panel.test"
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusTooManyRequests || recorder.Header().Get("Retry-After") == "" {
		t.Fatalf("并发登录限流状态=%d，Retry-After=%q", recorder.Code, recorder.Header().Get("Retry-After"))
	}
}

func TestCookieWriteRejectsForeignOrigin(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	app := &Server{Store: data, Version: "0.1.0", WebReady: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"admin","password":"correct horse battery staple"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "https://foreign.test")
	request.Host = "panel.test"
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("跨来源写请求状态=%d body=%s", recorder.Code, recorder.Body.String())
	}

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"admin","password":"correct horse battery staple"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Host = "panel.test"
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("缺少来源头的写请求状态=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
