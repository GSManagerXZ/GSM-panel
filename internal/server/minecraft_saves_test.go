package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type saveServerGateway struct {
	nodeID  string
	workDir string
	binding map[string]any
}

type saveServerCapsNode struct{ pb.NodeServiceClient }

func (saveServerCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: []*pb.Capability{{PluginId: instancewire.Files, PluginVersion: "0.2.3", Actions: []*pb.Action{{Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true}, {Name: "file.instanceSaveCapabilities"}}}}}, nil
}

type saveServerInvoke func(*pb.InvokeRequest) (*pb.InvokeReply, error)

func (f saveServerInvoke) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return f(req)
}

func (g *saveServerGateway) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	wire := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: node}, &agentclient.Client{Node: saveServerCapsNode{}, Invoke: saveServerInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			out, e := structpb.NewStruct(map[string]any{"version": float64(1)})
			return &pb.InvokeReply{RequestId: req.RequestId, Output: out}, e
		})})
	})
	caps, e := wire.Capabilities(ctx, node)
	caps.DirectoryBinding, caps.DirectoryGeneration = true, "files"
	return caps, e
}
func (g *saveServerGateway) List(context.Context, string, string) ([]instancewire.Snapshot, error) {
	return nil, nil
}
func (g *saveServerGateway) Get(context.Context, string, string, string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: "remote-save", Name: "实例", State: "stopped", Mode: "native", Config: map[string]any{"cwd": g.workDir}}, nil
}
func (g *saveServerGateway) Call(_ context.Context, node, _, action, _ string, in map[string]any) (map[string]any, error) {
	switch action {
	case "file.instanceCapabilities":
		return map[string]any{"version": float64(1), "nodeId": node, "generation": "files", "os": "linux"}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": g.binding}, nil
	case instancewire.SaveAction:
		if in["operation"] == "inspect" {
			out := map[string]any{
				"levelName": "world", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"},
				"library": map[string]any{"exists": false, "libraryId": "", "edition": "java", "conflict": false},
				"items":   []any{}, "pendingOps": []any{},
			}
			if in["includeItems"] == true {
				// 对账分页契约：全量扫描回执。
				out["itemsScanned"] = true
				out["nextItemsCursor"] = ""
			}
			return out, nil
		}
	}
	return map[string]any{}, nil
}
func (g *saveServerGateway) Submit(context.Context, string, string, string, string, map[string]any) (string, error) {
	return "task", nil
}
func (g *saveServerGateway) Task(context.Context, string, string, string, string, string) (instancewire.TaskResult, error) {
	return instancewire.TaskResult{State: "failed"}, nil
}

func (g *saveServerGateway) CancelTask(context.Context, string, string, string, string, string) (instancewire.TaskResult, error) {
	return instancewire.TaskResult{}, errors.New("本测试不支持取消任务")
}

func (g *saveServerGateway) Directories(context.Context, string, string, string) (any, error) {
	return nil, nil
}

func TestUpdateMinecraftSaveRequiresExplicitFields(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	const workDir = "/srv/test-instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "files", "canRemove": false, "proof": map[string]any{"identity": "inode", "birth": "known"}}
	g := &saveServerGateway{nodeID: "node-save", workDir: workDir, binding: binding}
	f.app.Instances = instances.New(f.app.Store, g, f.app.Audit, f.app.Logger)
	if err := f.app.Store.AddNode(ctx, store.Node{ID: g.nodeID, Name: "节点", Endpoint: "https://10.0.0.2", Registration: "reg"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: "save-instance", NodeID: g.nodeID, NodeName: "节点", Provider: instancewire.Native, RemoteID: "remote-save", Name: "实例", WorkDir: workDir, GamePresetID: "builtin:paper", MemberIDs: []int64{f.user.ID}}
	row, _ := json.Marshal(r)
	if err := f.app.Store.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, row); err != nil {
		t.Fatal(err)
	}
	scopeBody, _ := json.Marshal([]any{r.ID, binding})
	scopeHash := sha256.Sum256(scopeBody)
	scope := hex.EncodeToString(scopeHash[:])
	op := store.SaveOp{
		SaveView:   store.SaveView{ID: "seed-op", RequestID: "seed-request", Kind: "import", Status: "succeeded", Phase: "succeeded", Revision: 1, SaveID: "save-1"},
		InstanceID: r.ID, NodeID: r.NodeID, ActorID: f.user.ID, Role: "user", Username: f.user.Username,
		Library: "library", Edition: "java", Scope: scope, Name: "旧名", Note: "旧备注",
	}
	if err := f.app.Store.AddSaveOp(ctx, op); err != nil {
		t.Fatal(err)
	}
	op.Status, op.Phase = "succeeded", "succeeded"
	if err := f.app.Store.CommitSave(ctx, op, &store.MCSave{ID: "save-1", Source: "import", Name: "旧名", Note: "旧备注", Size: 10, Unpacked: 10, SHA: strings.Repeat("a", 64), Edition: "java", Layout: "split", Level: "world"}, "", false); err != nil {
		t.Fatal(err)
	}
	patch := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/instances/"+r.ID+"/minecraft/saves/save-1", strings.NewReader(body))
		req.Header.Set("Origin", "http://example.com")
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.userSession})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	w := patch(`{"version":1,"name":"新名"}`)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "note") {
		t.Fatalf("缺失 note 必须返回 400：%d %s", w.Code, w.Body)
	}
	saves, err := f.app.Store.Saves(ctx, r.ID)
	if err != nil || len(saves) != 1 || saves[0].Note != "旧备注" || saves[0].Name != "旧名" {
		t.Fatalf("缺失 note 的 PATCH 不得改动原名称或备注：%+v %v", saves, err)
	}
	if w = patch(`{"version":1,"name":"新名","note":null}`); w.Code != 400 {
		t.Fatalf("显式 null note 也必须视为缺失：%d %s", w.Code, w.Body)
	}
	if saves, err = f.app.Store.Saves(ctx, r.ID); err != nil || saves[0].Note != "旧备注" {
		t.Fatalf("null note 后原备注必须完好：%+v %v", saves, err)
	}
	if w = patch(`{"version":1,"name":"新名","note":""}`); w.Code != 200 {
		t.Fatalf("显式空备注才允许清空：%d %s", w.Code, w.Body)
	}
	if saves, err = f.app.Store.Saves(ctx, r.ID); err != nil || saves[0].Note != "" || saves[0].Name != "新名" || saves[0].Version != 2 {
		t.Fatalf("显式空备注应清空并更新版本：%+v %v", saves, err)
	}
}

// BLOCKER 6：无孤儿时对账响应的 orphanSaveIds 必须序列化为空数组（OpenAPI 非空 array
// 契约），普通查询响应则不得出现该键。
func TestMinecraftSaveReconcileOrphanIdsAlwaysArray(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := t.Context()
	const workDir = "/srv/test-instance"
	binding := map[string]any{"hostPath": workDir, "filePath": "/instance", "generation": "files", "canRemove": false, "proof": map[string]any{"identity": "inode", "birth": "known"}}
	g := &saveServerGateway{nodeID: "node-save", workDir: workDir, binding: binding}
	f.app.Instances = instances.New(f.app.Store, g, f.app.Audit, f.app.Logger)
	if err := f.app.Store.AddNode(ctx, store.Node{ID: g.nodeID, Name: "节点", Endpoint: "https://10.0.0.2", Registration: "reg"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: "save-instance", NodeID: g.nodeID, NodeName: "节点", Provider: instancewire.Native, RemoteID: "remote-save", Name: "实例", WorkDir: workDir, GamePresetID: "builtin:paper", MemberIDs: []int64{f.user.ID}}
	row, _ := json.Marshal(r)
	if err := f.app.Store.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, row); err != nil {
		t.Fatal(err)
	}
	call := func(method, path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("Origin", "http://example.com")
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.userSession})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	w := call(http.MethodPost, "/api/v1/instances/"+r.ID+"/minecraft/saves/reconcile")
	if w.Code != 200 {
		t.Fatalf("对账应成功：%d %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), `"orphanSaveIds":[]`) {
		t.Fatalf("无孤儿时 orphanSaveIds 必须序列化为空数组而不是 null：%s", w.Body)
	}
	w = call(http.MethodGet, "/api/v1/instances/"+r.ID+"/minecraft/saves")
	if w.Code != 200 {
		t.Fatalf("列表应成功：%d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), "orphanSaveIds") {
		t.Fatalf("普通查询响应不得包含 orphanSaveIds 键：%s", w.Body)
	}
}
