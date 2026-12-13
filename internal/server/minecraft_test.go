package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
)

func TestMinecraftSessionAndExplicitEULABoundary(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	const root = "/api/v1/game-deployments/minecraft"
	f.get(t, root+"/environment?nodeId=missing", f.userSession, 403)
	f.get(t, root+"/environment?nodeId=missing", f.adminSession, 404)
	f.get(t, root+"/catalog?nodeId=missing&core=forge", "", 401)
	f.get(t, root+"/operations/44444444-4444-4444-8444-444444444444", f.adminSession, 404)
	const eula = `{"requestId":"44444444-4444-4444-8444-444444444444","nodeId":"node","core":"vanilla","minecraftVersion":"1.21.4","memory":{"minMb":1024,"maxMb":2048},"instanceName":"Minecraft","directory":"/srv/mc","acceptEula":false}`
	for _, tc := range []struct {
		session, origin, body, fragment string
		want                            int
	}{
		{f.userSession, "http://example.com", eula, "", 403},
		{f.adminSession, "http://elsewhere.invalid", eula, "", 403},
		{f.adminSession, "http://example.com", eula, "EULA", 400},
		{f.adminSession, "http://example.com", `{"installerUrl":"https://example.invalid/jar"}`, "未声明字段", 400},
	} {
		req := httptest.NewRequest(http.MethodPost, root, strings.NewReader(tc.body))
		req.Header.Set("Origin", tc.origin)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.session})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != tc.want || !strings.Contains(w.Body.String(), tc.fragment) {
			t.Fatal(w.Code, w.Body)
		}
	}
	if rows, err := f.app.Audit.List(t.Context(), 0, 0, 10); err != nil || len(rows) != 0 {
		t.Fatal("只读或未受理的请求不记业务审计", rows, err)
	}
}
