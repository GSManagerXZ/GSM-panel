package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
)

func TestInstanceFilesRESTRequiresSessionAndOrigin(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	root := "/api/v1/instances/not-assigned/files"
	for _, tc := range []struct {
		method, path, token, origin, body string
		code                              int
	}{
		{"GET", root + "/access", "", "", "", 401},
		{"GET", root + "/access", f.userSession, "", "", 404},
		{"GET", root, f.userSession, "", "", 404},
		{"GET", root + "/text?path=a&scopeVersion=b", f.userSession, "", "", 404},
		{"GET", root + "/operations/id", f.userSession, "", "", 404},
		{"GET", root + "/transfers/id", f.userSession, "", "", 404},
		{"POST", root + "/transfers", f.userSession, "http://unrelated.test", `{}`, 403},
		{"POST", root + "/operations", f.userSession, "", `{}`, 403},
		{"POST", root + "/operations", f.userSession, "http://example.com", `{"nodeId":"override"}`, 400},
		{"POST", root + "/operations", f.userSession, "http://example.com", `{"action":"writeText","requestId":"8dc77144-5ecf-4312-910e-8b4bfc4a183f","path":"a.txt","revision":"1","scopeVersion":"v1","text":"` + strings.Repeat("a", 20<<10) + `"}`, 404},
		{"POST", root + "/operations", f.userSession, "http://example.com", `{"text":"` + strings.Repeat("x", 1600<<10) + `"}`, 413},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.token != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.token})
		}
		r.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		if w.Code != tc.code || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s 状态=%d，期望=%d；响应=%s", tc.method, tc.path, w.Code, tc.code, w.Body)
		}
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}
