package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type mcpQuotaWire struct {
	instances.Gateway
	compatibleNode string
	workDir        string
}

func (mcpQuotaWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{OS: "linux"}, nil
}

func (w mcpQuotaWire) Get(_ context.Context, _, _, remote string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: remote, Name: "配额实例", Mode: "native", State: "stopped", Revision: 1, Config: map[string]any{"cwd": w.workDir}}, nil
}

func (w mcpQuotaWire) Call(_ context.Context, node, _, action, _ string, _ map[string]any) (map[string]any, error) {
	if node == w.compatibleNode {
		switch action {
		case "file.storageQuota.capabilities":
			return map[string]any{"nodeId": node, "version": float64(1), "generation": "test", "storageQuotaEnabled": true, "runningScanIntervalMinutes": float64(60)}, nil
		case "instance.controlCapabilities":
			return map[string]any{"storageQuotaVersion": float64(1)}, nil
		}
	}
	return nil, status.Error(codes.Unimplemented, "节点未提供该能力")
}

func TestMCPInstanceStorageQuotaRespectsRoleAndNode(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	const password = "fixture-mcp-instance-quota"
	if err := db.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateUser("user", password, "user"); err != nil {
		t.Fatal(err)
	}
	newKey := func(name string) (int64, string) {
		t.Helper()
		u, session, err := db.Login(name, password, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		k, err := db.CreateAPIKey(u.ID, session, "mcp-quota-"+name)
		if err != nil {
			t.Fatal(err)
		}
		return u.ID, k.Key
	}
	_, admin := newKey("admin")
	userID, user := newKey("user")
	ctx := t.Context()
	w := mcpQuotaWire{compatibleNode: uuid.NewString(), workDir: "/srv/games/quota"}
	create := func(node string) instances.Record {
		t.Helper()
		if err := db.AddNode(ctx, store.Node{ID: node, Name: "测试节点"}, time.Now()); err != nil {
			t.Fatal(err)
		}
		r := instances.Record{ID: uuid.NewString(), NodeID: node, Provider: instancewire.Native, RemoteID: uuid.NewString(), Name: "配额实例", Mode: "native", Version: 1, Revision: 1, WorkDir: w.workDir, MemberIDs: []int64{userID}}
		b, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.SaveInstance(ctx, r.ID, node, r.Provider, r.RemoteID, b); err != nil {
			t.Fatal(err)
		}
		return r
	}
	active, legacy := create(w.compatibleNode), create(uuid.NewString())
	if err := db.SaveInstanceStorage(ctx, active.ID, []byte(`{"Known":true,"Available":true,"CanEnforce":true,"WorkDir":"/srv/games/quota","UsedBytes":0,"ScanStatus":"current","Synced":true}`)); err != nil {
		t.Fatal(err)
	}
	l := slog.New(slog.NewTextHandler(io.Discard, nil))
	app := &server.Server{Store: db, Audit: history, Instances: instances.New(db, w, history, l), Logger: l, Version: "test-quota", WebReady: true}
	router, err := newPanelRouter(app, fstest.MapFS{"index.html": {Data: []byte("host")}, "remote/remoteEntry.js": {Data: []byte("remote")}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	call := func(key, tool string, p map[string]any) map[string]any {
		t.Helper()
		payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": p}})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/mcp", bytes.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-06-18")
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		var data struct {
			Result struct {
				Structured map[string]any          `json:"structuredContent"`
				Content    []struct{ Text string } `json:"content"`
			} `json:"result"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &data); err != nil || response.Code != 200 {
			t.Fatalf("%s: %d %s (%v)", tool, response.Code, response.Body, err)
		}
		if tool == "readMCPGuide" && len(data.Result.Content) != 0 {
			return map[string]any{"text": data.Result.Content[0].Text}
		}
		if data.Result.Structured == nil {
			t.Fatalf("%s 缺少业务回执：%s", tool, response.Body)
		}
		return data.Result.Structured
	}
	query := func(key string, r instances.Record) map[string]any {
		t.Helper()
		out := call(key, "getInstance", map[string]any{"pathParams": map[string]any{"id": r.ID}})
		if out["httpStatus"] != float64(200) {
			t.Fatal(out)
		}
		return out["body"].(map[string]any)
	}
	if guide := call(admin, "readMCPGuide", nil); !strings.Contains(strings.TrimSpace(guide["text"].(string)), "setInstanceStorageQuota") {
		t.Fatal("在线指南未声明已注册的配额工具")
	}
	ordinary := query(user, active)["storage"].(map[string]any)
	if ordinary["usedBytes"] != "0" || ordinary["quotaMb"] != nil || ordinary["canSetQuota"] != false || query(admin, legacy)["storage"] != nil {
		t.Fatal("权限或节点能力串用", ordinary)
	}
	version := query(admin, active)["version"]
	set := func(key string, r instances.Record) map[string]any {
		return call(key, "setInstanceStorageQuota", map[string]any{"pathParams": map[string]any{"id": r.ID}, "body": map[string]any{"version": version, "storageQuotaMb": 10}})
	}
	if out := set(user, active); out["httpStatus"] != float64(403) {
		t.Fatal("普通用户不能调额", out)
	}
	if out := set(admin, legacy); out["httpStatus"] != float64(409) {
		t.Fatal("旧节点不能设有限额", out)
	}
	out := set(admin, active)
	if out["httpStatus"] != float64(200) {
		t.Fatal(out)
	}
	storage := out["body"].(map[string]any)["storage"].(map[string]any)
	if storage["quotaMb"] != float64(10) || storage["syncStatus"] != "pending" || storage["locked"] != true {
		t.Fatal("调额已保存，但不能冒称已同步或解锁", storage)
	}
	if out := set(admin, active); out["httpStatus"] != float64(409) {
		t.Fatal("旧版本不能重放调额", out)
	}
	var entries []audit.Entry
	err = history.VisitSnapshot(ctx, audit.Filter{}, func(entry audit.Entry) error {
		entries = append(entries, entry)
		return nil
	})
	if err != nil || len(entries) != 1 || entries[0].Operation != "setInstanceStorageQuota" || entries[0].TargetID != active.ID || entries[0].Transport != "mcp" {
		t.Fatal("只有实际调额产生对应操作审计，读操作和未批准写入不得伪造回执", entries, err)
	}
}
