package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestNodeFileDownloadSettingsREST(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	f.app.Nodes = nodes.New(f.app.Store)
	path := func(id string) string { return "/api/v1/nodes/" + id + "/file-download-settings" }
	const origin = "http://example.com"
	put := func(id, token, from, body string, code int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodPut, path(id), strings.NewReader(body))
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		r.Header.Set("Origin", from)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		if w.Code != code || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%d %v %s", w.Code, w.Header(), w.Body)
		}
		return w
	}
	check := func(w *httptest.ResponseRecorder, want int64) {
		t.Helper()
		var res api.NodeFileDownloadSettings
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || res.UserFileDownloadLimitKiBps != want {
			t.Fatal(res, err, w.Body.String())
		}
	}
	if err := f.app.Store.AddNode(ctx, store.Node{ID: "a", Name: "节点甲"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	f.get(t, path("a"), "", 401)
	f.get(t, path("a"), f.userSession, 403)
	f.get(t, path("absent"), f.adminSession, 404)
	check(f.get(t, path("a"), f.adminSession, 200), 0)
	put("a", f.userSession, origin, `{"userFileDownloadLimitKiBps":512}`, 403)
	put("a", f.adminSession, "http://other.example", `{"userFileDownloadLimitKiBps":512}`, 403)
	put("absent", f.adminSession, origin, `{"userFileDownloadLimitKiBps":512}`, 404)
	for _, body := range []string{`{}`, `null`, `{"userFileDownloadLimitKiBps":null}`, `{"userFileDownloadLimitKiBps":-1}`, `{"userFileDownloadLimitKiBps":2147483648}`, `{"userFileDownloadLimitKiBps":1.5}`, `{"userFileDownloadLimitKiBps":"1"}`, `{"userFileDownloadLimitKiBps":1,"other":1}`} {
		put("a", f.adminSession, origin, body, 400)
	}
	for range 2 {
		check(put("a", f.adminSession, origin, `{"userFileDownloadLimitKiBps":2147483647}`, 200), 2147483647)
	}
	if err := f.app.Store.AddNode(ctx, store.Node{ID: "b", Name: "节点乙"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := f.app.Store.SetNodeMaintenance(ctx, "b", true); err != nil {
		t.Fatal(err)
	}
	check(f.get(t, path("b"), f.adminSession, 200), 0)
	check(put("b", f.adminSession, origin, `{"userFileDownloadLimitKiBps":100}`, 200), 100)
	check(f.get(t, path("a"), f.adminSession, 200), 2147483647)
	check(put("a", f.adminSession, origin, `{"userFileDownloadLimitKiBps":0}`, 200), 0)
	check(f.get(t, path("b"), f.adminSession, 200), 100)
	entries, err := f.app.Audit.List(ctx, 0, 0, 20)
	if err != nil || len(entries) != 3 {
		t.Fatal(entries, err)
	}
	for i, id := range []string{"a", "b", "a"} {
		entry, err := f.app.Audit.Get(ctx, entries[i].ID, f.admin.ID)
		if err != nil || entry.Operation != "setUserFileDownloadLimit" || entry.UserID != f.admin.ID || entry.Outcome != "success" || entry.TargetID != id || !strings.Contains(entry.OperationLabel, map[string]string{"a": "节点甲", "b": "节点乙"}[id]) {
			t.Fatal(entry, err)
		}
	}
}

func TestNodeResourcesRESTDoesNotDiscloseHostDataOrAuditReads(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	f.app.Nodes = nodes.New(f.app.Store)
	const nodeID = "metrics"
	const path = "/api/v1/nodes/metrics/resources"
	const token = "fixture-secret-token"
	if err := f.app.Store.AddNode(ctx, store.Node{ID: nodeID, Token: token}, time.Now()); err != nil {
		t.Fatal(err)
	}
	n, err := f.app.Store.Node(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	point := store.NodeResourcePoint{At: time.Now().UTC().Add(-time.Minute).Truncate(time.Minute), ReceiveBytesPerSecond: new("9007199254740993")}
	if err := f.app.Store.SaveNodeResourceMinute(ctx, nodeID, n.Registration, point); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{path, path + "/history"} {
		f.get(t, p, "", 401)
		w := f.get(t, p, f.userSession, 403)
		if strings.Contains(w.Body.String(), "9007199254740993") {
			t.Fatal("普通用户取得宿主信息", w.Body)
		}
		w = f.get(t, p, f.adminSession, 200)
		if w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), n.Registration) {
			t.Fatal(w.Header(), w.Body)
		}
	}
	if w := f.get(t, path, f.adminSession, 200); !strings.Contains(w.Body.String(), `"state":"offline"`) || !strings.Contains(w.Body.String(), `"sample":null`) {
		t.Fatal(w.Body)
	}
	var history nodes.ResourceHistory
	w := f.get(t, path+"/history", f.adminSession, 200)
	if err := json.Unmarshal(w.Body.Bytes(), &history); err != nil || history.StepSeconds != 60 || len(history.Points) != 1 || history.Points[0].At != point.At || !strings.Contains(w.Body.String(), `"readBytesPerSecond":null`) {
		t.Fatal(history, err, w.Body)
	}
	f.get(t, "/api/v1/nodes/absent/resources", f.adminSession, 404)
	f.get(t, "/api/v1/nodes/absent/resources/history", f.adminSession, 404)
	if entries, err := f.app.Audit.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}
