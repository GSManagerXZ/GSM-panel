package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestTemplateFileRoutesRequireSessionOriginAndAdmin(t *testing.T) {
	f := newDownloadFixture(t)
	offline := instancewire.New(func(context.Context, string, func(store.Node, *agentclient.Client) error) error {
		return errors.New("测试未连接节点")
	})
	f.app.Instances = instances.New(f.app.Store, offline, f.app.Audit, f.app.Logger)
	root := "/api/v1/nodes/" + uuid.NewString() + "/instance-templates/" + uuid.NewString() + "/files"
	body := `{"requestId":"8dc77144-5ecf-4312-910e-8b4bfc4a183f","scopeVersion":"v1","action":"create","path":"a.txt","kind":"file"}`
	transfer := `{"direction":"upload","path":"a.txt","scopeVersion":"v1"}`
	batch := `{"requestId":"7dc77144-5ecf-4312-910e-8b4bfc4a183f","scopeVersion":"v1","paths":["a.txt"]}`
	for _, tc := range []struct {
		method, path, token, origin, body string
		code                              int
	}{
		{"GET", root + "/access", "", "", "", 401},
		{"GET", root + "/access", f.userSession, "", "", 403},
		{"GET", root, f.userSession, "", "", 403},
		{"GET", root + "/text?path=a&scopeVersion=b", f.userSession, "", "", 403},
		{"GET", root + "/operations/" + uuid.NewString(), f.userSession, "", "", 403},
		{"GET", root + "/transfers/" + uuid.NewString(), f.userSession, "", "", 403},
		{"POST", root + "/operations", f.userSession, "http://example.com", body, 403},
		{"POST", root + "/transfers", f.userSession, "http://example.com", transfer, 403},
		{"POST", root + "/upload-batches", f.userSession, "http://example.com", batch, 403},
		{"POST", root + "/upload-batches/" + uuid.NewString() + "/finish", f.userSession, "http://example.com", ``, 403},
		{"POST", root + "/operations", f.adminSession, "http://unrelated.test", body, 403},
		{"POST", root + "/operations", f.adminSession, "", body, 403},
		{"POST", root + "/operations", f.adminSession, "http://example.com", body, 404},
		{"POST", root + "/transfers", f.adminSession, "http://example.com", transfer, 404},
		{"POST", root + "/upload-batches", f.adminSession, "http://example.com", batch, 404},
		{"POST", root + "/operations", f.adminSession, "http://example.com", `{"text":"` + strings.Repeat("x", 1600<<10) + `"}`, 413},
		{"GET", root + "/access", f.adminSession, "", "", 404},
		{"GET", root, f.adminSession, "", "", 404},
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
