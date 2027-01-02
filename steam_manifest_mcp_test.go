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

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type steamManifestMCPWire struct {
	instances.Gateway
	supportedNode string
	submitted     []map[string]any
}

func (w *steamManifestMCPWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{OS: "linux", Architecture: "x86_64", SteamCreate: true, Images: []string{instancewire.SteamImage},
		ByMode: map[string]instancewire.ModeCaps{"docker": {WorkingDir: true}}}, nil
}

func (w *steamManifestMCPWire) Call(_ context.Context, node, _, action, _ string, _ map[string]any) (map[string]any, error) {
	if action != "environment.get" {
		return nil, status.Error(codes.Unimplemented, "夹具未实现该动作")
	}
	result := map[string]any{"platform": "linux", "ready": true, "imageId": "sha256:local", "rootLayout": true}
	if node == w.supportedNode {
		result["deleteAppManifest"] = true
	}
	return result, nil
}

func (w *steamManifestMCPWire) Get(_ context.Context, _, _, id string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: id, State: "stopped", Mode: "docker", Revision: 1}, nil
}

func (w *steamManifestMCPWire) SubmitSteam(_ context.Context, node, action, id string, input map[string]any) (string, error) {
	w.submitted = append(w.submitted, map[string]any{"node": node, "action": action, "request": id, "game": input["game"]})
	return uuid.NewString(), nil
}

func TestMCPSteamManifestMaintenanceUsesRegisteredRoute(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const password = "mcp-steam-test-password"
	if err := db.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	u, session, err := db.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := db.CreateAPIKey(u.ID, session, "steam-manifest-mcp")
	if err != nil {
		t.Fatal(err)
	}
	addInstance := func() instances.Record {
		t.Helper()
		node := uuid.NewString()
		if err := db.AddNode(ctx, store.Node{ID: node, Name: "夹具节点"}, time.Now()); err != nil {
			t.Fatal(err)
		}
		r := instances.Record{ID: uuid.NewString(), NodeID: node, RemoteID: uuid.NewString(), Provider: instancewire.Docker,
			Name: "幻兽帕鲁", Mode: "docker", Version: 1, Revision: 1, State: "stopped", WorkDir: "/data/game",
			SteamDirectory: "/data/game", SteamDirectoryLayout: "root", SteamAppID: "2394010", MarketGameID: "steam:Palworld"}
		b, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, b); err != nil {
			t.Fatal(err)
		}
		return r
	}
	current, legacy := addInstance(), addInstance()
	w := &steamManifestMCPWire{supportedNode: current.NodeID}
	l := slog.New(slog.NewTextHandler(io.Discard, nil))
	app := &server.Server{Store: db, Instances: instances.New(db, w, nil, l), Logger: l, WebReady: true}
	router, err := newPanelRouter(app, fstest.MapFS{"index.html": {Data: []byte("host")}, "remote/remoteEntry.js": {Data: []byte("remote")}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	call := func(tool string, args map[string]any, want int) mcpAPIResult {
		t.Helper()
		body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args}})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/mcp", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key.Key)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-06-18")
		resp := httptest.NewRecorder()
		router.ServeHTTP(resp, req)
		var envelope templateMCPResponse
		if err := json.Unmarshal(resp.Body.Bytes(), &envelope); err != nil || resp.Code != http.StatusOK || envelope.Error != nil {
			t.Fatalf("%s: %d %s（%v）", tool, resp.Code, resp.Body, err)
		}
		if tool == "readMCPGuide" {
			if len(envelope.Result.Content) != 1 || !strings.Contains(envelope.Result.Content[0].Text, "deleteAppManifest: true") {
				t.Fatal("缺少在线指南说明")
			}
			return mcpAPIResult{}
		}
		var result mcpAPIResult
		if err := json.Unmarshal(envelope.Result.Structured, &result); err != nil || result.HTTPStatus != want {
			t.Fatalf("%s: %s（%v）", tool, resp.Body, err)
		}
		return result
	}
	call("readMCPGuide", nil, 0)
	catalog := call("getSteamDeploymentCatalog", map[string]any{"query": map[string]any{"nodeId": current.NodeID, "search": current.SteamAppID}}, http.StatusOK)
	var c instances.SteamCatalog
	if err := json.Unmarshal(catalog.Body, &c); err != nil || !c.SupportsDeleteAppManifest || c.NodeID != current.NodeID {
		t.Fatal(c, err)
	}
	in := map[string]any{"requestId": uuid.NewString(), "action": "validate", "deleteAppManifest": true}
	args := map[string]any{"pathParams": map[string]any{"id": current.ID}, "body": in}
	call("maintainSteamGame", args, http.StatusAccepted)
	call("maintainSteamGame", args, http.StatusAccepted)
	statusResult := call("getSteamDeploymentOperation", map[string]any{"pathParams": map[string]any{"operationId": in["requestId"]}}, http.StatusOK)
	var receipt instances.SteamView
	if err := json.Unmarshal(statusResult.Body, &receipt); err != nil || receipt.OperationID != in["requestId"] || receipt.TaskID == "" || receipt.InstanceID != current.ID || len(w.submitted) != 1 {
		t.Fatal(receipt, w.submitted, err)
	}
	first := w.submitted[0]
	if first["node"] != current.NodeID || first["action"] != "deployment.submit" || first["game"].(map[string]any)["deleteAppManifest"] != true {
		t.Fatal(first)
	}
	args["pathParams"] = map[string]any{"id": legacy.ID}
	in["requestId"] = uuid.NewString()
	call("maintainSteamGame", args, http.StatusBadRequest)
	delete(in, "deleteAppManifest")
	call("maintainSteamGame", args, http.StatusAccepted)
	if len(w.submitted) != 2 || w.submitted[1]["node"] != legacy.NodeID || w.submitted[1]["game"].(map[string]any)["deleteAppManifest"] != nil {
		t.Fatal(w.submitted)
	}
}
