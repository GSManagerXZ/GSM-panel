package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestPanelNodeModeREST(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	if _, err := f.app.Store.RegisterNode(ctx, store.Node{ID: "local", Token: "fixture-local-secret"}, time.Now(), true); err != nil {
		t.Fatal(err)
	}
	const origin = "http://example.com"
	request := func(method, token, from, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/panel/node-mode", strings.NewReader(body))
		if token != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		if from != "" {
			req.Header.Set("Origin", from)
		}
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "fixture-local-secret") {
			t.Fatalf("%s：%d，%v，%s", method, w.Code, w.Header(), w.Body)
		}
		return w
	}
	check := func(w *httptest.ResponseRecorder, want store.PanelNodeMode) {
		t.Helper()
		var mode store.PanelNodeMode
		if err := json.Unmarshal(w.Body.Bytes(), &mode); err != nil || mode != want {
			t.Fatal(mode, err, w.Body.String())
		}
	}
	request("GET", "", "", "", 401)
	request("GET", f.userSession, "", "", 403)
	request("PUT", f.userSession, origin, `{"mode":"multi"}`, 403)
	request("PUT", f.adminSession, "http://other.example", `{"mode":"multi"}`, 403)
	request("PUT", f.adminSession, origin, `{"mode":"wrong"}`, 400)
	request("PUT", f.adminSession, origin, `{"mode":"single","localNodeId":"other"}`, 400)
	check(request("GET", f.adminSession, "", "", 200), store.PanelNodeMode{Mode: store.SingleNode, NodeCount: 1, SingleNodeID: "local", LocalNodeID: "local"})
	for range 2 {
		check(request("PUT", f.adminSession, origin, `{"mode":"multi"}`, 200), store.PanelNodeMode{Mode: store.MultiNode, NodeCount: 1, LocalNodeID: "local"})
	}
	if err := f.app.Store.AddNode(ctx, store.Node{ID: "remote"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	request("PUT", f.adminSession, origin, `{"mode":"single"}`, 409)
	entries, err := f.app.Audit.List(ctx, 0, 0, 20)
	if err != nil || len(entries) != 1 || entries[0].Operation != "setPanelNodeMode" || entries[0].UserID != f.admin.ID || entries[0].Outcome != "success" {
		t.Fatal(entries, err)
	}
	detail, err := f.app.Audit.Get(ctx, entries[0].ID, f.admin.ID)
	if err != nil || detail.TargetID != "panel" {
		t.Fatal(detail, err)
	}
}
