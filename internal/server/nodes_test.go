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
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, f.app.Nodes.Access, nil, f.app.Deployment)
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
	legacy := send("POST", nodesPath+"/node-a/plugins/demo.echo/actions", f.adminSession, origin, `{"action":"install"}`, 409)
	if !strings.Contains(legacy.Body.String(), "升级/安装插件") {
		t.Fatal("旧安装入口必须给出新入口提示")
	}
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

	ctx := t.Context()
	if err := f.app.Store.SaveInstance(ctx, "local", n.ID, "process.native", "remote", []byte(`{"id":"local"}`)); err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.WriteInstanceOperation(ctx, "original", n.ID, "local", "needsReview", []byte(`{"status":"needsReview","steps":[{"taskId":"original-task"}]}`), true); err != nil {
		t.Fatal(err)
	}
	batch := store.NodeUpgradeBatch{ID: "original-batch", OwnerID: f.admin.ID, Size: 1, CreatedAt: now}
	if err := f.app.Store.SetNodeMaintenance(ctx, n.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.InsertNodeUpgrade(ctx, batch, []string{n.ID}, nil, nil, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.SetNodeMaintenance(ctx, n.ID, true); err != nil {
		t.Fatal(err)
	}
	path := nodesPath + "/" + n.ID
	send("DELETE", path, f.userSession, origin, "", 403)
	send("DELETE", path, f.adminSession, "http://other.test", "", 403)
	send("DELETE", path, f.adminSession, origin, "", 204)
	send("GET", path, f.adminSession, "", "", 404)
	send("DELETE", path, f.adminSession, origin, "", 404)
	entries, err = f.app.Audit.List(ctx, 0, 0, 20)
	if err != nil || len(entries) != 2 || entries[0].Operation != "removeNode" || entries[0].UserID != f.admin.ID || !strings.Contains(entries[0].OperationLabel, n.Name) || strings.Contains(entries[0].OperationLabel, n.Token) {
		t.Fatalf("移除审计异常: %+v %v", entries, err)
	}
	detail, err = f.app.Audit.Get(ctx, entries[0].ID, f.admin.ID)
	if err != nil || detail.TargetID != n.ID {
		t.Fatalf("移除审计详情缺少节点 ID: %+v %v", detail, err)
	}
}
