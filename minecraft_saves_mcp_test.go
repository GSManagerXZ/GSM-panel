package main

import (
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestMinecraftBackupSettingsMCP(t *testing.T) {
	db, e := store.Open(filepath.Join(t.TempDir(), "mc.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	app := &server.Server{Store: db, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	app.Instances = instances.New(db, nil, nil, app.Logger)
	router, e := newPanelRouter(app, nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	for _, role := range []string{"user", "admin"} {
		const pass = "fixture-password-1234"
		if _, e = db.CreateUser(role, pass, role); e != nil {
			t.Fatal(e)
		}
		u, session, e := db.Login(role, pass, time.Hour)
		if e != nil {
			t.Fatal(e)
		}
		key, e := db.CreateAPIKey(u.ID, session, "mc")
		if e != nil {
			t.Fatal(e)
		}
		call := func(tool, args string) string {
			req := httptest.NewRequest("POST", "/mcp", strings.NewReader(fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":%q,"arguments":%s}}`, tool, args)))
			req.Header.Set("Authorization", "Bearer "+key.Key)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			return w.Body.String()
		}
		out := call("setMinecraftBackupSettings", `{"body":{"version":1,"maxBackups":3}}`)
		if role == "user" {
			if !strings.Contains(out, `"httpStatus":403`) {
				t.Fatal(out)
			}
			continue
		}
		if !strings.Contains(out, `"httpStatus":200`) {
			t.Fatal(out)
		}
		if out = call("getMinecraftBackupSettings", "{}"); !strings.Contains(out, `"maxBackups":3`) {
			t.Fatal(out)
		}
		if out = call("setMinecraftBackupSettings", `{"body":{"version":1,"maxBackups":4}}`); !strings.Contains(out, `"httpStatus":409`) {
			t.Fatal(out)
		}
	}
}
