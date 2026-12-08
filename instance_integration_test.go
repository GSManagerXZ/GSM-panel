package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// 只替换节点传输；使用正式路由、真实 Cookie、SQLite 分配关系和审计库。
type fixtureInstanceReads struct {
	instances.Gateway
	snapshot instancewire.Snapshot
	gets     int
}

func (f *fixtureInstanceReads) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{}, nil
}
func (f *fixtureInstanceReads) Get(_ context.Context, node, plugin, id string) (instancewire.Snapshot, error) {
	f.gets++
	if node != "node-a" || plugin != "process.native" || id != f.snapshot.ID {
		return instancewire.Snapshot{}, fmt.Errorf("访问目标不匹配")
	}
	return f.snapshot, nil
}

func TestInstanceHTTPAssignmentBoundary(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	history, err := audit.Open(filepath.Join(dir, "audit"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	ctx := t.Context()
	const pw = "test-instance-password-1"
	type login struct {
		actor  store.User
		cookie string
	}
	users := map[string]login{}
	for _, name := range []string{"admin", "assigned", "other"} {
		role := "user"
		if name == "admin" {
			role = "admin"
		}
		if _, err = db.CreateUser(name, pw, role); err != nil {
			t.Fatal(err)
		}
		u, c, e := db.Login(name, pw, time.Hour)
		if e != nil {
			t.Fatal(e)
		}
		users[name] = login{u, c}
	}
	if err = db.AddNode(ctx, store.Node{ID: "node-a", Name: "测试节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	const remote = "4687e482-2b32-48ef-9dbc-ff66c7cce306"
	const secret = "private-admin-only"
	r := instances.Record{ID: "panel-id", NodeID: "node-a", NodeName: "测试节点", RemoteID: remote, Provider: "process.native", Name: "对照实例", Mode: "native", Version: 1, Revision: 1, WorkDir: "/private/path", MemberIDs: []int64{users["assigned"].actor.ID}}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, b); err != nil {
		t.Fatal(err)
	}
	w := &fixtureInstanceReads{snapshot: instancewire.Snapshot{ID: remote, Name: r.Name, Mode: r.Mode, Revision: 1, State: "stopped", Config: map[string]any{"mode": "native", "program": secret, "cwd": r.WorkDir}}}
	svc := instances.New(db, w, history, slog.Default())
	router, err := newPanelRouter(&server.Server{Store: db, Instances: svc, Audit: history, Logger: slog.New(slog.DiscardHandler)}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	do := func(method, path, name, body, origin string, want int) string {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		if name != "" {
			req.AddCookie(&http.Cookie{Name: "gsm_session", Value: users[name].cookie})
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s %s：实际 %d，期望 %d：%s", name, method, path, rec.Code, want, rec.Body.String())
		}
		return rec.Body.String()
	}
	const detail = "/api/v1/instances/panel-id"
	const origin = "http://example.com"
	got := do("GET", detail, "assigned", "", "", 200)
	if strings.Contains(got, secret) || strings.Contains(got, "private/path") || strings.Contains(got, "memberIds") || !strings.Contains(got, r.Name) {
		t.Fatal("普通用户详情未正确裁剪：", got)
	}
	before := w.gets
	do("GET", detail, "other", "", "", 404)
	do("GET", detail, "", "", "", 401)
	if w.gets != before {
		t.Fatal("无权请求不能访问节点")
	}
	var adminView instances.View
	if err := json.Unmarshal([]byte(do("GET", detail, "admin", "", "", 200)), &adminView); err != nil || adminView.Config["startCommand"] != secret || adminView.Config["program"] != nil {
		t.Fatal("管理员详情未将已有原生程序回显为启动命令", adminView.Config, err)
	}
	entries, err := history.List(ctx, 0, 0, 100)
	if err != nil || len(entries) != 0 {
		t.Fatal("读取实例不应产生审计", err, len(entries))
	}
	body := `{"version":1,"memberIds":[],"autoDelete":false}`
	do("PUT", detail+"/assignment", "assigned", body, origin, 403)
	do("PUT", detail+"/assignment", "admin", body, "http://foreign.test", 403)
	do("PUT", detail+"/assignment", "admin", body, origin, 200)
	do("GET", detail, "assigned", "", "", 404)
	entries, err = history.List(ctx, 0, 0, 100)
	if err != nil || len(entries) != 1 || entries[0].Operation != "setInstanceMembers" || entries[0].UserID != users["admin"].actor.ID {
		t.Fatalf("实际分配变更没有且仅有一条管理员审计：%+v %v", entries, err)
	}
}
