package server

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func TestAdminSessionWritesUseConfiguredTransport(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  config.Config
	}{
		{"HTTP", config.Config{}},
		{"原生 HTTPS", config.Config{TLSCert: "fixture.crt", TLSKey: "fixture.key"}},
		{"反代 HTTPS", config.Config{ExternalHTTPS: true}},
		{"CDN 改写 Host", config.Config{ExternalHTTPS: true, PublicOrigin: "https://public.example:8443"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			defer data.Close()
			const password = "fixture password 9162"
			if err := data.CreateAdmin("admin", password); err != nil {
				t.Fatal(err)
			}
			gin.SetMode(gin.TestMode)
			router := gin.New()
			api.RegisterHandlers(router, &Server{Store: data, HTTPS: tc.cfg.HTTPS(), PublicOrigin: tc.cfg.PublicOrigin})
			request := func(path, origin, body string, cookie *http.Cookie, extraOrigins ...string) *httptest.ResponseRecorder {
				t.Helper()
				r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
				r.Host = "panel.test:2080"
				if tc.cfg.NativeHTTPS() {
					r.TLS = &tls.ConnectionState{}
				}
				r.Header.Set("Origin", origin)
				for _, extra := range extraOrigins {
					r.Header.Add("Origin", extra)
				}
				r.Header.Set("X-Forwarded-Host", "foreign.test")
				r.Header.Set("X-Forwarded-Proto", "https")
				if cookie != nil {
					r.AddCookie(cookie)
				}
				w := httptest.NewRecorder()
				router.ServeHTTP(w, r)
				return w
			}
			origin, other := "http://panel.test:2080", "https://panel.test:2080"
			if tc.cfg.HTTPS() {
				origin, other = other, origin
			}
			loginOrigin := origin
			if tc.cfg.PublicOrigin != "" {
				loginOrigin = tc.cfg.PublicOrigin
			}
			login := request("/api/v1/auth/login", loginOrigin, `{"username":"admin","password":"`+password+`"}`, nil)
			cookies := login.Result().Cookies()
			if login.Code != http.StatusOK || len(cookies) != 1 || cookies[0].Secure != tc.cfg.HTTPS() || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode {
				t.Fatalf("登录或 Cookie 不符合传输模式：%d", login.Code)
			}
			const create = `{"username":"newuser","password":"` + password + `","role":"user"}`
			for _, rejected := range []string{"", other, "https://foreign.test", "https://public.example", "http://public.example:8443", "https://public.example.invalid:8443"} {
				if w := request("/api/v1/users", rejected, create, cookies[0]); w.Code != http.StatusForbidden {
					t.Fatalf("错误来源 %q 状态=%d", rejected, w.Code)
				}
			}
			if w := request("/api/v1/users", loginOrigin, create, cookies[0], "https://foreign.test"); w.Code != http.StatusForbidden {
				t.Fatalf("重复来源状态=%d", w.Code)
			}
			if tc.cfg.PublicOrigin != "" {
				if w := request("/api/v1/users", loginOrigin, strings.Replace(create, "newuser", "cdnuser", 1), cookies[0]); w.Code != http.StatusCreated {
					t.Fatalf("外部来源创建账号状态=%d", w.Code)
				}
			}
			if w := request("/api/v1/users", origin, create, cookies[0]); w.Code != http.StatusCreated {
				t.Fatalf("当前来源创建账号状态=%d", w.Code)
			}
		})
	}
}
