package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

func TestSteamSessionBoundary(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	const root = "/api/v1/game-deployments"
	f.get(t, root+"/types", f.userSession, 403)
	f.get(t, root+"/types", "", 401)
	f.get(t, root+"/types", f.adminSession, 200)
	f.get(t, root+"/steam/catalog?nodeId=missing", f.adminSession, 404)
	f.get(t, root+"/steam/branches?nodeId=missing&appId=258550", f.userSession, 403)
	f.get(t, root+"/steam/branches?nodeId=missing&appId=258550", "", 401)
	f.get(t, root+"/steam/branches?nodeId=missing&appId=258550", f.adminSession, 404)
	f.get(t, "/api/v1/nodes/example/steam-auth", f.userSession, 403)
	for _, tc := range []struct {
		session, origin, body string
		want                  int
	}{
		{f.userSession, "http://example.com", `{}`, 403},
		{f.adminSession, "http://wrong.example", `{}`, 403},
		{f.adminSession, "http://example.com", `{"appId":"123","args":["extra"]}`, 400},
	} {
		req := httptest.NewRequest(http.MethodPost, root, strings.NewReader(tc.body))
		req.Header.Set("Origin", tc.origin)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.session})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Fatal(w.Code, w.Body)
		}
	}
	if rows, err := f.app.Audit.List(t.Context(), 0, 0, 10); err != nil || len(rows) != 0 {
		t.Fatal("读取或未受理的请求不应生成业务审计", rows, err)
	}
}

func TestSteamCatalogUpdateSessionAndOfflinePolicy(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	if err := f.app.Instances.ConfigureSteamCatalog(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	const catalog = "/api/v1/game-deployments/steam/catalog"
	f.get(t, catalog+"/status", f.userSession, 403)
	f.get(t, catalog+"/status", "", 401)
	mode := systemupgrade.DeploymentStandard
	f.app.Deployment = func() systemupgrade.DeploymentMode { return mode }
	status := f.get(t, catalog+"/status", f.adminSession, 200)
	var v instances.SteamCatalogStatus
	if err := json.Unmarshal(status.Body.Bytes(), &v); err != nil || v.OnlineAllowed || v.OnlineBlockedReason == "" || v.GameCount != 74 {
		t.Fatal("离线模式仍应能读取内置清单", status.Body.String(), err)
	}
	post := func(session, origin, body string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, catalog+"/update", strings.NewReader(body))
		req.Header.Set("Origin", origin)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatal(w.Code, w.Body)
		}
	}
	body := `{"expectedSha256":"` + v.SHA256 + `"}`
	post(f.adminSession, "http://example.com", body, 403)
	mode = systemupgrade.DeploymentPlugins
	post(f.userSession, "http://example.com", body, 403)
	post(f.adminSession, "http://wrong.example", body, 403)
	post(f.adminSession, "http://example.com", `{"expectedSha256":"`+strings.Repeat("0", 64)+`","url":"https://other.test"}`, 400)
	post(f.adminSession, "http://example.com", `{"expectedSha256":"`+strings.Repeat("0", 64)+`"}`, 409)
	if rows, err := f.app.Audit.List(t.Context(), 0, 0, 10); err != nil || len(rows) != 0 {
		t.Fatal("读取、拒绝或过期请求不应产生已执行审计", rows, err)
	}
}
