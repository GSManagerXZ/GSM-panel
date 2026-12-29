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
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type backupMCPNode struct{ pb.NodeServiceClient }

func (backupMCPNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Files, Actions: []*pb.Action{
		{Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true}, {Name: "file.instanceSaveCapabilities"},
	}}}}, nil
}

type backupMCPWire struct {
	instances.Gateway
	t    *testing.T
	rows map[string]instances.Record
	caps instancewire.Caps
}

func (w *backupMCPWire) Capabilities(_ context.Context, node string) (instancewire.Caps, error) {
	if _, ok := w.rows[node]; !ok {
		w.t.Fatalf("备份不可改投其他节点：%s", node)
	}
	return w.caps, nil
}

func (w *backupMCPWire) Get(_ context.Context, node, provider, remote string) (instancewire.Snapshot, error) {
	r := w.rows[node]
	if r.RemoteID != remote || r.Provider != provider || r.NodeID != node {
		w.t.Fatalf("实例远端身份错误：%s %s %s", node, provider, remote)
	}
	return instancewire.Snapshot{ID: remote, Mode: "native", Name: r.Name, State: "stopped", Revision: 1, Config: map[string]any{"cwd": r.WorkDir}}, nil
}

func (w *backupMCPWire) Call(_ context.Context, node, _, action, _ string, params map[string]any) (map[string]any, error) {
	r := w.rows[node]
	switch action {
	case "file.instanceCapabilities":
		return map[string]any{"version": float64(1), "nodeId": node, "generation": "root-gen", "os": "linux"}, nil
	case "file.resolveDirectory":
		if params["path"] != r.WorkDir {
			w.t.Fatalf("解析到非实例目录：%s %v", node, params)
		}
		return map[string]any{"nodeId": node, "canonicalHostPath": r.WorkDir, "binding": map[string]any{"hostPath": r.WorkDir, "filePath": "/games/sample", "generation": "root-gen", "canRemove": true, "proof": map[string]any{"identity": node, "birth": "fixture"}}}, nil
	case instancewire.SaveAction:
		if params["instanceId"] != r.ID || params["operation"] != "inspect" || params["edition"] != "directories" {
			w.t.Fatalf("查询未使用节点与实例的原绑定：%s %v", node, params)
		}
		return map[string]any{"library": map[string]any{"exists": false}}, nil
	default:
		w.t.Fatalf("意外节点调用：%s", action)
		return nil, nil
	}
}

func TestDirectoryBackupMCPByInstanceAndOriginalRequest(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, nodes := range []int{1, 2} {
		t.Run(map[int]string{1: "单节点", 2: "双节点同名实例"}[nodes], func(t *testing.T) {
			ctx := t.Context()
			db, err := store.Open(filepath.Join(t.TempDir(), "backup.sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			defer history.Close()
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			capWire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
				return run(store.Node{}, &agentclient.Client{Node: backupMCPNode{}, Invoke: backupMCPInvoke{}})
			})
			caps, err := capWire.Capabilities(ctx, "fixture")
			if err != nil || caps.DirectoryBackupsProblem() != "" {
				t.Fatal(caps.DirectoryBackupsProblem(), err)
			}
			wire := &backupMCPWire{t: t, caps: caps, rows: map[string]instances.Record{}}
			app := &server.Server{Store: db, Logger: logger, Audit: history, GamePresets: gamepresets.New(db)}
			app.Instances = instances.New(db, wire, history, logger)
			router, err := newPanelRouter(app, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			identity := func(name, role string) (store.User, string) {
				t.Helper()
				const pw = "isolated-fixture-password"
				if _, err := db.CreateUser(name, pw, role); err != nil {
					t.Fatal(err)
				}
				u, token, err := db.Login(name, pw, time.Hour)
				if err != nil {
					t.Fatal(err)
				}
				key, err := db.CreateAPIKey(u.ID, token, name)
				if err != nil {
					t.Fatal(err)
				}
				return u, key.Key
			}
			adminUser, admin := identity("备份管理员", "admin")
			owner, ordinary := identity("受配用户", "user")
			call := func(key, name string, args any, want int) map[string]any {
				t.Helper()
				if args == nil {
					args = map[string]any{}
				}
				b, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": name, "arguments": args}})
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(b))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Accept", "application/json, text/event-stream")
				res := httptest.NewRecorder()
				router.ServeHTTP(res, req)
				if res.Code != http.StatusOK {
					t.Fatalf("%s: %d %s", name, res.Code, res.Body.String())
				}
				if name == mcpGuideTool {
					if !strings.Contains(res.Body.String(), "getInstanceBackupOptions") || !strings.Contains(res.Body.String(), "blockingInstanceId") {
						t.Fatal("同一面板的指南未开放这组工具")
					}
					return nil
				}
				var out struct {
					Result struct {
						Structured struct {
							Status int            `json:"httpStatus"`
							Body   map[string]any `json:"body"`
						} `json:"structuredContent"`
					} `json:"result"`
				}
				if err := json.Unmarshal(res.Body.Bytes(), &out); err != nil || out.Result.Structured.Status != want {
					t.Fatalf("%s 想要 %d: %s %v", name, want, res.Body.String(), err)
				}
				return out.Result.Structured.Body
			}
			call(admin, mcpGuideTool, nil, 0)
			call(ordinary, mcpGuideTool, nil, 0)
			// 直接执行在线指南中的双组示例，避免示例与工具契约各自演进。
			_, section, _ := strings.Cut(mcpGuide, "### 一次定义配置文件和备份目录")
			_, block, _ := strings.Cut(section, "```json")
			example, _, closed := strings.Cut(block, "```")
			var argsExample map[string]any
			if !closed || json.Unmarshal([]byte(strings.Replace(example, "<UUID v4>", uuid.NewString(), 1)), &argsExample) != nil {
				t.Fatal("预设指南必须提供可解析的创建示例")
			}
			call(ordinary, "createLocalGamePreset", argsExample, 403)
			created := call(admin, "createLocalGamePreset", argsExample, 201)
			if !strings.HasPrefix(created["id"].(string), "local:") {
				t.Fatal("创建示例应直接返回本地预设编号", created)
			}
			p := call(admin, "createLocalGamePreset", map[string]any{"body": map[string]any{"requestId": uuid.NewString(), "typeName": "Terraria", "displayName": "目录备份", "version": "1", "backupDirectories": []string{"worlds", "players"}}}, 201)
			preset := p["id"].(string)
			targets := []instances.Record{}
			for i := range nodes {
				node := uuid.NewString()
				if err := db.AddNode(ctx, store.Node{ID: node, Name: node}, time.Now()); err != nil {
					t.Fatal(err)
				}
				r := instances.Record{ID: uuid.NewString(), NodeID: node, RemoteID: uuid.NewString(), Provider: instancewire.Native, Mode: "native", Name: "同名实例", WorkDir: "/srv/games/instance", Version: 1}
				if i == 0 {
					r.MemberIDs = []int64{owner.ID}
				}
				b, _ := json.Marshal(r)
				if err := db.SaveInstance(ctx, r.ID, node, r.Provider, r.RemoteID, b); err != nil {
					t.Fatal(err)
				}
				wire.rows[node] = r
				targets = append(targets, r)
				call(admin, "setInstanceGamePreset", map[string]any{"pathParams": map[string]any{"id": r.ID}, "body": map[string]any{"version": 1, "gamePresetId": preset}}, 200)
			}
			path := map[string]any{"id": targets[0].ID}
			options := call(ordinary, "getInstanceBackupOptions", map[string]any{"pathParams": path}, 200)
			if options["supported"] != true {
				t.Fatalf("节点能力未确认：%v", options)
			}
			request := uuid.NewString()
			body := map[string]any{"requestId": request, "presetId": preset, "presetRevision": options["presetRevision"], "scopeVersion": options["scopeVersion"]}
			args := map[string]any{"body": body, "pathParams": path}
			first := call(ordinary, "createInstanceBackup", args, 202)
			lookup := map[string]any{"pathParams": path, "query": map[string]any{"requestId": request}}
			if hits := call(ordinary, "listInstanceBackupOperations", lookup, 200)["operations"].([]any); len(hits) != 1 || hits[0].(map[string]any)["id"] != first["id"] {
				t.Fatal("丢失 202 后应按原请求 ID 恢复操作号", hits)
			}
			if call(ordinary, "createInstanceBackup", args, 202)["id"] != first["id"] {
				t.Fatal("相同 UUID 创建了第二个备份操作")
			}
			body["name"] = "不同参数"
			call(ordinary, "createInstanceBackup", args, 409)
			if len(targets) == 2 {
				other := map[string]any{"id": targets[1].ID}
				call(ordinary, "getInstanceBackupOptions", map[string]any{"pathParams": other}, 404)
				otherOptions := call(admin, "getInstanceBackupOptions", map[string]any{"pathParams": other}, 200)
				if otherOptions["scopeVersion"] == options["scopeVersion"] {
					t.Fatal("跨节点实例不得复用目录作用域")
				}
				call(admin, "getInstanceBackupOperation", map[string]any{"pathParams": map[string]any{"id": targets[1].ID, "operationId": first["id"]}}, 404)
			}
			cancel := map[string]any{"pathParams": map[string]any{"id": targets[0].ID, "operationId": first["id"]}}
			if call(ordinary, "cancelInstanceBackupOperation", cancel, 202)["status"] != "canceled" {
				t.Fatal("取消必须核对原操作状态")
			}
			call(ordinary, "getInstanceBackupOperation", cancel, 200)
			events, err := history.List(ctx, owner.ID, 0, 10)
			if err != nil || len(events) != 2 || events[0].Operation != "cancelInstanceBackupOperation" || events[1].Operation != "createInstanceBackup" || events[0].Transport != "mcp" || events[1].Transport != "mcp" {
				t.Fatal("仅记录有真实副作用的 MCP 操作", events, err)
			}

			// 双节点时只让第二个实例持有备份，防止只检查首个或当前默认节点。
			target := targets[len(targets)-1].ID
			targetPath := map[string]any{"pathParams": map[string]any{"id": target}}
			options = call(admin, "getInstanceBackupOptions", targetPath, 200)
			request = uuid.NewString()
			call(admin, "createInstanceBackup", map[string]any{"pathParams": targetPath["pathParams"], "body": map[string]any{
				"requestId": request, "presetId": preset, "presetRevision": options["presetRevision"], "scopeVersion": options["scopeVersion"],
			}}, 202)
			edit := func(key, tool string, body map[string]any, want int) map[string]any {
				t.Helper()
				return call(key, tool, map[string]any{"pathParams": map[string]any{"id": preset}, "body": body}, want)
			}
			dirs := map[string]any{"expectedVersion": 1, "backupDirectories": []string{"new-world"}}
			edit(ordinary, "patchLocalGamePreset", dirs, 403)
			if blocked := edit(admin, "patchLocalGamePreset", dirs, 409); blocked["blockingInstanceId"] != target || blocked["currentVersion"] != float64(1) {
				t.Fatal("未结案操作必须返回阻塞实例和当前修订", blocked)
			}
			op, err := db.SaveOperationByRequest(ctx, target, request)
			if err != nil {
				t.Fatal(err)
			}
			op.Status = "succeeded"
			// 用可控存储夹具模拟原节点确认 ZIP 入库，不访问真实节点文件。
			if err = db.CommitSave(ctx, op, &store.MCSave{ID: op.SaveID, Name: op.Name, Source: "manual", SHA: strings.Repeat("a", 64), Size: 10}, "", false); err != nil {
				t.Fatal(err)
			}
			files := []map[string]any{{"id": "settings", "path": "settings.json", "parser": "json"}}
			if edited := edit(admin, "patchLocalGamePreset", map[string]any{"expectedVersion": 1, "files": files}, 200); edited["revision"] != float64(2) {
				t.Fatal("备份存在时应能修改文件定义", edited)
			}
			// 整份更新省略目录等同清空；整个请求失败，不能部分更新配置文件。
			whole := map[string]any{"expectedVersion": 2, "typeName": "Terraria", "displayName": "新名称", "version": "2", "files": files}
			if blocked := edit(admin, "updateLocalGamePreset", whole, 409); blocked["blockingInstanceId"] != target || blocked["currentVersion"] != float64(2) {
				t.Fatal("整份更新不能绕过目录保护", blocked)
			}
			call(admin, "setInstanceGamePreset", map[string]any{"pathParams": targetPath["pathParams"], "body": map[string]any{"version": 2, "gamePresetId": ""}}, 200)
			dirs["expectedVersion"] = 2
			if blocked := edit(admin, "patchLocalGamePreset", dirs, 409); blocked["blockingInstanceId"] != target {
				t.Fatal("解绑不能绕过原备份保护", blocked)
			}
			presetPath := map[string]any{"pathParams": map[string]any{"id": preset}}
			if current := call(admin, "getGamePreset", presetPath, 200); current["revision"] != float64(2) || current["displayName"] != "目录备份" {
				t.Fatal("拒绝不应改动定义或修订", current)
			}
			backups := call(admin, "listInstanceBackups", targetPath, 200)["backups"].([]any)
			if len(backups) != 1 || backups[0].(map[string]any)["id"] != op.SaveID {
				t.Fatal("拒绝应保留原备份", backups)
			}
			deletion := uuid.NewString()
			removed := call(admin, "deleteInstanceBackup", map[string]any{"pathParams": map[string]any{"id": target, "backupId": op.SaveID},
				"body": map[string]any{"requestId": deletion, "version": backups[0].(map[string]any)["version"]}}, 202)
			deleteOp, err := db.SaveOperationByRequest(ctx, target, deletion)
			if err != nil {
				t.Fatal(err)
			}
			deleteOp.Status = "succeeded"
			if err = db.CommitSave(ctx, deleteOp, nil, op.SaveID, false); err != nil {
				t.Fatal(err)
			}
			if receipt := call(admin, "getInstanceBackupOperation", map[string]any{"pathParams": map[string]any{"id": target, "operationId": removed["id"]}}, 200); receipt["status"] != "succeeded" {
				t.Fatal("必须按原删除编号确认已清空", receipt)
			}
			if edited := edit(admin, "patchLocalGamePreset", dirs, 200); edited["revision"] != float64(3) || edited["backupDirectories"].([]any)[0] != "new-world" {
				t.Fatal("确认清理后应允许修改", edited)
			}
			events, err = history.List(ctx, adminUser.ID, 0, 20)
			edits := 0
			for _, event := range events {
				if event.Operation == "patchLocalGamePreset" || event.Operation == "updateLocalGamePreset" {
					edits++
					detail, detailErr := history.Get(ctx, event.ID, adminUser.ID)
					if detailErr != nil || event.Operation != "patchLocalGamePreset" || event.Transport != "mcp" || detail.TargetID != preset {
						t.Fatal("只有提交成功的预设修改才记入业务审计", detail, detailErr)
					}
				}
			}
			if err != nil || edits != 2 {
				t.Fatal(edits, err)
			}

			// 已知预设编号时只读一次完整定义，再一次提交；不需要重新列出或绑定预设。
			examplePath := map[string]any{"id": created["id"]}
			current := call(admin, "getGamePreset", map[string]any{"pathParams": examplePath}, 200)
			directories := append(current["backupDirectories"].([]any), "players")
			updated := call(admin, "patchLocalGamePreset", map[string]any{"pathParams": examplePath,
				"body": map[string]any{"expectedVersion": current["revision"], "backupDirectories": directories}}, 200)
			if !reflect.DeepEqual(updated["backupDirectories"], []any{"worlds", "players"}) || updated["revision"] != float64(2) ||
				!reflect.DeepEqual(updated["files"], argsExample["body"].(map[string]any)["files"]) {
				t.Fatal("添加目录后应直接返回新修订，并保留完整配置字段", updated)
			}
		})
	}
}

type backupMCPInvoke struct{ pb.PluginServiceClient }

func (backupMCPInvoke) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	out, err := structpb.NewStruct(map[string]any{"version": 1, "directoryBackupVersion": 1})
	return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, err
}
