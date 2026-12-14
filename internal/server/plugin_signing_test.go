package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

const fixtureReleasePublic = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"

func TestPluginSigningRESTSessionOriginAndAudit(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.PluginSigning = systemupgrade.NewPluginSigning(f.app.Store, fixtureReleasePublic, "")
	const path = "/api/v1/system-upgrade/plugin-signing-policy"
	const origin = "http://example.com"
	call := func(method, path, token, source, body string, mcp bool, code int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Origin", source)
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		if mcp {
			r = r.WithContext(WithMCPPrincipal(r.Context(), f.admin))
		}
		out := httptest.NewRecorder()
		f.router.ServeHTTP(out, r)
		if out.Code != code {
			t.Fatalf("%s %s: %d != %d: %s", method, path, out.Code, code, out.Body)
		}
		return out
	}
	call("GET", path, "", "", "", false, 401)
	call("GET", path, f.userSession, "", "", false, 403)
	call("POST", path+"/enable-challenge", f.adminSession, origin, "", true, 403)
	call("POST", path+"/enable-challenge", f.adminSession, "http://other.test", "", false, 403)
	o := call("GET", path, f.adminSession, "", "", false, 200)
	if !strings.Contains(o.Body.String(), `"allowUnsigned":false`) || o.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(o.Body, o.Header())
	}
	c := call("POST", path+"/enable-challenge", f.adminSession, origin, "", false, 201)
	var challenge systemupgrade.PluginChallenge
	if err := json.Unmarshal(c.Body.Bytes(), &challenge); err != nil || challenge.WaitMS != 10000 || challenge.ID == "" {
		t.Fatal(c.Body, err)
	}
	body := `{"allowUnsigned":true,"challengeId":"` + challenge.ID + `"}`
	call("PUT", path, f.adminSession, origin, body, false, 409)
	call("DELETE", path+"/enable-challenge/"+challenge.ID, f.adminSession, origin, "", false, 204)
	call("PUT", path, f.adminSession, origin, `{"challengeId":"`+challenge.ID+`"}`, false, 400)
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 20)
	if err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
	if _, _, err := f.app.Store.SetPluginSigningPolicy(t.Context(), f.admin.ID, f.adminSession, true, 0, f.app.PluginSigning.TrustedKeyID()); err != nil {
		t.Fatal(err)
	}
	call("PUT", path, f.adminSession, origin, `{"allowUnsigned":false}`, false, 200)
	entries, err = f.app.Audit.List(t.Context(), 0, 0, 20)
	if err != nil || len(entries) != 1 || entries[0].Operation != "setUnsignedPluginPolicy" || entries[0].UserID != f.admin.ID {
		t.Fatal(entries, err)
	}
}
