package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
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
