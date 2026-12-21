package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestEnvironmentRESTPermissionsAndWriteOnlyKey(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	wired := instancewire.New(func(ctx context.Context, id string, _ func(store.Node, *agentclient.Client) error) error {
		n, err := f.app.Store.Node(ctx, id)
		if err != nil {
			return err
		}
		if n.Maintenance {
			return store.ErrNodeMaintenance
		}
		return nodes.ErrOffline
	})
	f.app.Environments = environments.New(f.app.Store, wired, f.app.Audit, f.app.Logger, t.TempDir())
	for _, n := range []store.Node{{ID: "alpha", Name: "节点甲"}, {ID: "beta", Name: "节点乙", Maintenance: true}} {
		if err := f.app.Store.AddNode(ctx, n, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.app.Store.SetNodeMaintenance(ctx, "beta", true); err != nil {
		t.Fatal(err)
	}
	p := "/api/v1/settings/star-download-key"
	a := "/api/v1/nodes/alpha/environments"
	b := "/api/v1/nodes/beta/environments"
	const fixtureSecret = "unpublished-test-value"
	request := func(method, path, token, origin, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		if token != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		if w.Code != status || strings.Contains(w.Body.String(), fixtureSecret) || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s returned %d / %s", method, path, w.Code, w.Body)
		}
		return w
	}
	for _, path := range []string{p, a, b, a + "/java/catalog?provider=sponsor&major=21&channel=ga", a + "/operations/808a8e42-be10-439f-84e3-7d8d45e41a84"} {
		request(http.MethodGet, path, "", "", "", 401)
		request(http.MethodGet, path, f.userSession, "", "", 403)
	}
	request(http.MethodGet, a+"/operations/808a8e42-be10-439f-84e3-7d8d45e41a84", f.adminSession, "", "", 404)
	request(http.MethodGet, "/api/v1/nodes/absent/environments", f.adminSession, "", "", 404)
	const local = "http://example.com"
	body := `{"key":"` + fixtureSecret + `"}`
	request(http.MethodPut, p, f.adminSession, "http://other.example", body, 403)
	request(http.MethodPut, p, f.userSession, local, body, 403)
	request(http.MethodDelete, p, f.userSession, local, "", 403)
	request(http.MethodPost, a+"/java/install", f.userSession, local, `{}`, 403)
	dockerUpdate := `{"requestId":"808a8e42-be10-439f-84e3-7d8d45e41a84","imageId":"steam-games","update":true}`
	request(http.MethodPost, a+"/docker/install", f.userSession, local, dockerUpdate, 403)
	request(http.MethodPost, a+"/docker/install", f.adminSession, "http://other.example", dockerUpdate, 403)
	request(http.MethodPost, a+"/docker/install", f.adminSession, local, strings.Replace(dockerUpdate, `:true`, `:"true"`, 1), 400)
	for _, path := range []string{a + "/java/uninstall", a + "/docker/remove", a + "/steamcmd/install"} {
		request(http.MethodPost, path, "", local, `{}`, 401)
		request(http.MethodPost, path, f.userSession, local, `{}`, 403)
		request(http.MethodPost, path, f.adminSession, "http://other.example", `{}`, 403)
		request(http.MethodPost, path, f.adminSession, local, `{}`, 400)
	}
	request(http.MethodPost, a+"/steamcmd/install", f.adminSession, local, `{"requestId":"808a8e42-be10-439f-84e3-7d8d45e41a84","url":"https://example.com"}`, 400)
	request(http.MethodPut, p, f.adminSession, local, `{"key":"\u0000secret"}`, 400)
	if w := request(http.MethodGet, p, f.adminSession, "", "", 200); !strings.Contains(w.Body.String(), `"configured":false`) {
		t.Fatal(w.Body)
	}
	request(http.MethodPut, p, f.adminSession, local, body, 200)
	request(http.MethodPut, p, f.adminSession, local, body, 200)
	if w := request(http.MethodGet, a, f.adminSession, "", "", 200); !strings.Contains(w.Body.String(), `"nodeId":"alpha"`) || !strings.Contains(w.Body.String(), `"status":"offline"`) || !strings.Contains(w.Body.String(), `"starKeyConfigured":true`) {
		t.Fatal(w.Body)
	}
	if w := request(http.MethodGet, b, f.adminSession, "", "", 200); !strings.Contains(w.Body.String(), `"nodeId":"beta"`) || !strings.Contains(w.Body.String(), `"status":"maintenance"`) {
		t.Fatal(w.Body)
	}
	if w := request(http.MethodGet, p, f.adminSession, "", "", 200); strings.TrimSpace(w.Body.String()) != `{"configured":true}` {
		t.Fatal(w.Body)
	}
	request(http.MethodDelete, p, f.adminSession, local, "", 204)
	request(http.MethodDelete, p, f.adminSession, local, "", 204)
	request(http.MethodGet, p, f.adminSession, "", "", 200)
	logs, err := f.app.Audit.List(ctx, f.admin.ID, 0, 20)
	if err != nil || len(logs) != 2 || logs[0].Operation != "clearStarDownloadKey" || logs[1].Operation != "setStarDownloadKey" || strings.Contains(logs[0].OperationLabel+logs[1].OperationLabel, fixtureSecret) {
		t.Fatal(logs, err)
	}
}
