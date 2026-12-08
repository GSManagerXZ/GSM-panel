package server

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

func TestNodeRESTAuthorizationAndAudit(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Nodes = nodes.New(f.app.Store)
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, f.app.Nodes.Access)
	m, err := systemupgrade.OpenManager(filepath.Join(t.TempDir(), "inspection"))
	if err != nil {
		t.Fatal(err)
	}
	f.app.SystemUpgrade = m
	now := time.Now().UTC()
	n := store.Node{ID: "node-a", Name: "已核实节点", Endpoint: "http://node.test:4242", Token: "never-return-private-token"}
	if err := f.app.Store.AddNode(t.Context(), n, now); err != nil {
		t.Fatal(err)
	}
	send := func(method, path, cookie, origin, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if cookie != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: cookie})
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		f.router.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: %d != %d: %s", method, path, w.Code, want, w.Body)
		}
		return w
	}
	const origin = "http://example.com"
	const nodesPath = "/api/v1/nodes"
	const upgrades = "/api/v1/system-upgrade/node-applications"
	send("GET", nodesPath, "", "", "", 401)
	send("GET", nodesPath, f.userSession, "", "", 403)
	send("GET", upgrades, f.userSession, "", "", 403)
	send("POST", upgrades+"/batch-example/nodes/node-a/ticket", f.userSession, origin, "", 403)
	send("PUT", nodesPath+"/node-a/connection", f.adminSession, "http://other.test", `{"maintenance":true}`, 403)
	dry := send("GET", nodesPath, f.adminSession, "", "", 200)
	if strings.Contains(dry.Body.String(), n.Token) || !strings.Contains(dry.Body.String(), n.Name) {
		t.Fatal("名册未正确脱敏")
	}
	send("GET", upgrades, f.adminSession, "", "", 200)
	send("PUT", nodesPath+"/node-a/connection", f.adminSession, origin, `{"maintenance":true}`, 200)
	got := send("GET", nodesPath+"/node-a", f.adminSession, "", "", 200)
	if !strings.Contains(got.Body.String(), `"status":"maintenance"`) {
		t.Fatal("维护状态未返回")
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Operation != "disconnectNode" || entries[0].UserID != f.admin.ID || !strings.Contains(entries[0].OperationLabel, n.Name) || strings.Contains(entries[0].OperationLabel, n.Token) {
		t.Fatalf("审计异常: %+v", entries)
	}
	detail, err := f.app.Audit.Get(t.Context(), entries[0].ID, f.admin.ID)
	if err != nil || detail.TargetID != n.ID {
		t.Fatalf("审计详情缺少节点 ID: %+v %v", detail, err)
	}
}
