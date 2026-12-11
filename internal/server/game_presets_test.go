package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/google/uuid"
)

func TestGamePresetRESTAuthorizationIdempotencyAndAudit(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.GamePresets = gamepresets.New(f.app.Store)
	call := func(method, path, token, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if token != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		req.Header.Set("Origin", "http://example.com")
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	if w := call("GET", "/api/v1/game-presets", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("GET", "/api/v1/game-presets", f.userSession, ""); w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body)
	}
	body := `{"requestId":"` + uuid.NewString() + `","typeName":"测试","displayName":"本地测试","version":"1","files":[{"id":"main","path":"server.properties","parser":"properties"}]}`
	if w := call("POST", "/api/v1/game-presets/local", f.userSession, body); w.Code != http.StatusForbidden {
		t.Fatal(w.Code, w.Body)
	}
	w := call("POST", "/api/v1/game-presets/local", f.adminSession, body)
	if w.Code != http.StatusCreated {
		t.Fatal(w.Code, w.Body)
	}
	var p gamepresets.Preset
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil || !strings.HasPrefix(p.ID, "local:") {
		t.Fatal(p, err)
	}
	w = call("POST", "/api/v1/game-presets/local", f.adminSession, body)
	var repeated gamepresets.Preset
	if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &repeated) != nil || repeated.ID != p.ID {
		t.Fatal(w.Code, w.Body)
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "createLocalGamePreset" {
		t.Fatal(entries, err)
	}
}
