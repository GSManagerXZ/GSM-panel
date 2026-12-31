package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func TestLoginReportsBannedAccount(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	const password = "correct horse battery staple"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	u, err := data.CreateUser("blocked", password, "user")
	if err != nil {
		t.Fatal(err)
	}
	if err := data.BanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	app := &Server{Store: data, Version: "0.1.0", WebReady: true}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)
	login := func(password string) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(map[string]string{"username": "blocked", "password": password})
		if err != nil {
			t.Fatal(err)
		}
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(string(body)))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Origin", "http://panel.test")
		request.Host = "panel.test"
		router.ServeHTTP(recorder, request)
		return recorder
	}
	for _, tc := range []struct{ name, password, want string }{
		{"封禁账号正确密码", password, "账号已被封禁，请联系管理员"},
		{"封禁账号错误密码", "wrong password value", "用户名或密码不正确"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := login(tc.password)
			if recorder.Code != http.StatusUnauthorized {
				t.Fatalf("状态=%d，期望=%d，正文=%s", recorder.Code, http.StatusUnauthorized, recorder.Body.String())
			}
			var response api.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
				t.Fatalf("解析错误响应失败：%v，正文=%s", err, recorder.Body.String())
			}
			if response.Error != tc.want {
				t.Fatalf("错误提示=%q，期望=%q", response.Error, tc.want)
			}
			if len(recorder.Result().Cookies()) != 0 {
				t.Fatal("登录失败不应设置会话 Cookie")
			}
		})
	}
}
