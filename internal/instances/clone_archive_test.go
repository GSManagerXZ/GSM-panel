package instances

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type peerCloneInventory struct {
	pb.PluginManagementServiceClient
	os string
}

func (n peerCloneInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: n.os, Arch: "amd64"}}, nil
}

type peerCloneWire struct {
	Gateway
	testing        *testing.T
	caps           *instancewire.Service
	source, target string
	paths          map[string]string
	trace          []string
	probeWrong     bool
	probeErr       error
	ticketURL      string
	probeBarrier   func()
	transferBreak  bool
	lostImport     bool
}

func (w *peerCloneWire) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	return w.caps.Capabilities(ctx, node)
}

func (w *peerCloneWire) CloneDownloadTicket(_ context.Context, node, registration, path string) (string, string, error) {
	if node != w.source || registration == "" || (!strings.HasPrefix(path, "gsm-clone-probe:") && !strings.HasPrefix(path, "gsm-clone-export:")) {
		w.testing.Fatal("源节点签票参数不符", node, registration, path)
	}
	if w.ticketURL != "" {
		return w.ticketURL, strings.Repeat("1", 64), nil
	}
	return "https://peer.test/gsm/file-transfer/secret-only-on-wire", strings.Repeat("1", 64), nil
}

func peerCloneBinding(node, path string) map[string]any {
	return map[string]any{"hostPath": path, "filePath": path, "generation": "gen-" + node, "canRemove": true,
		"proof": map[string]any{"identity": "inode-" + path, "birth": "birth-" + path}}
}

func (w *peerCloneWire) Call(ctx context.Context, node, plugin, action, request string, in map[string]any) (map[string]any, error) {
	switch action {
	case instancewire.CloneDirectoryProbe:
		w.trace = append(w.trace, "probe:"+node)
		if w.probeBarrier != nil {
			w.probeBarrier()
		}
		if node != w.target || in["sourceNodeId"] != w.source || in["nodeId"] != w.target || !cloneHex(str(in, "nonce"), 32) {
			w.testing.Fatal("应从目标节点探测源节点", node, in)
		}
		if w.probeErr != nil {
			return nil, w.probeErr
		}
		if w.probeWrong {
			return map[string]any{"nodeId": node, "sourceNodeId": "another-node", "reachable": true}, nil
		}
		return map[string]any{"nodeId": node, "sourceNodeId": w.source, "reachable": true}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": peerCloneBinding(node, str(in, "path"))}, nil
	case cloneSaveAction:
		w.trace = append(w.trace, "save:"+node)
		if node != w.target {
			w.testing.Fatal("实例配置必须写入目标节点", node)
		}
	}
	return w.Gateway.Call(ctx, node, plugin, action, request, in)
}

func (w *peerCloneWire) Submit(_ context.Context, node, plugin, action, request string, in map[string]any) (string, error) {
	w.trace = append(w.trace, action+":"+node)
	switch action {
	case instancewire.CloneExportSubmit:
		if node != w.source || in["generation"] != "gen-"+node || in["target"] != nil || in["expectedSourceProof"] == nil {
			w.testing.Fatal("必须在源节点按原目录证据打包", node, in)
		}
	case instancewire.CloneImportSubmit:
		if node != w.target || in["generation"] != "gen-"+node || in["target"] != w.paths[node] || in["sourceNodeId"] != w.source || in["size"] != int64(2048) || !cloneHex(str(in, "sha256"), 64) {
			w.testing.Fatal("必须由目标节点校验并解包", node, in)
		}
		if w.lostImport {
			return "", status.Error(codes.DeadlineExceeded, "目标节点回执丢失")
		}
	default:
		w.testing.Fatal("跨节点不得调用同节点克隆", action)
	}
	return request, nil
}

func (w *peerCloneWire) Task(_ context.Context, node, plugin, action, request, id string) (instancewire.TaskResult, error) {
	result := instancewire.TaskResult{State: "succeeded", TaskID: request}
	if action == instancewire.CloneExportSubmit && node == w.source {
		result.Result = map[string]any{"nodeId": node, "source": peerCloneBinding(node, w.paths[node]), "transferPath": "gsm-clone-export:" + strings.Repeat("a", 32), "size": float64(2048), "sha256": strings.Repeat("b", 64)}
	} else if action == instancewire.CloneImportSubmit && node == w.target {
		if w.transferBreak {
			return instancewire.TaskResult{State: "failed", TaskID: request, Message: "网络中断，临时 TAR 已清理"}, nil
		}
		result.Result = map[string]any{"nodeId": node, "sourceNodeId": w.source, "target": peerCloneBinding(node, w.paths[node]), "canonicalHostPath": w.paths[node]}
	} else {
		w.testing.Fatal("查询任务节点或动作不正确", node, action)
	}
	return result, nil
}

func peerCloneFixture(t *testing.T, sourceOS string) (cloneFixture, *peerCloneWire, CloneInput) {
	t.Helper()
	f := newCloneFixture(t, false)
	const source, target = "node", "second-node"
	ctx := t.Context()
	if err := f.s.db.AddNode(ctx, store.Node{ID: target, Name: "目标节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	systems := map[string]string{source: sourceOS, target: "windows"}
	paths := map[string]string{source: cloneSourceDir, target: `D:/clone/server`}
	if sourceOS == "windows" {
		systems[target], paths[source], paths[target] = "linux", `C:/games/server`, cloneTargetDir
	}
	f.source.WorkDir = paths[source]
	f.source.Directories = []Directory{{Path: paths[source], Binding: peerCloneBinding(source, paths[source])}}
	f.wire.snap.Config["cwd"] = f.source.WorkDir
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := f.s.db.SetPortPool(ctx, target, ports.Pool{TCP: []ports.Range{{Start: 40100, End: 40100}}}); err != nil {
		t.Fatal(err)
	}
	caps := instancewire.New(func(ctx context.Context, node string, fn func(store.Node, *agentclient.Client) error) error {
		probes := cloneProbes(t)
		return fn(store.Node{ID: node}, &agentclient.Client{Node: cloneCapsNode{cross: true}, Plugins: peerCloneInventory{os: systems[node]}, Invoke: cloneCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			if req.GetAction() != "file.directoryCapabilities" {
				return probes(req)
			}
			out, _ := structpb.NewStruct(map[string]any{"nodeId": node, "generation": "gen-" + node, "bindingVersion": float64(1), "cloneVersion": float64(1)})
			return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: out}, nil
		})})
	})
	w := &peerCloneWire{Gateway: f.wire, testing: t, caps: caps, source: source, target: target, paths: paths}
	f.s.wire = w
	return f, w, CloneInput{RequestID: operationID(), NodeID: target, Name: "跨节点克隆", WorkDir: paths[target], Mode: "pty",
		Config: map[string]any{"mode": "pty", "startCommand": "game --port {gsm_port1_tcp}"}, StopInput: new("stop")}
}

func TestCloneArchiveRoutesBothPlatforms(t *testing.T) {
	for _, platform := range []string{"linux", "windows"} {
		t.Run(platform, func(t *testing.T) {
			f, w, in := peerCloneFixture(t, platform)
			ctx := t.Context()
			w.probeWrong = true
			if _, err := f.s.CheckCloneConnectivity(ctx, f.admin, f.source.ID, CloneConnectivityInput{NodeID: in.NodeID}); !errors.Is(err, ErrCloneConnectivity) || !strings.Contains(err.Error(), "匹配的连通性回执") {
				t.Fatal("仅端口可达，源身份不符时必须拒绝", err)
			}
			if _, err := f.s.Clone(ctx, f.admin, f.source.ID, in); !errors.Is(err, ErrCloneConnectivity) {
				t.Fatal("跳过网页预检也不能受理", err)
			}
			w.probeWrong = false
			if got, err := f.s.CheckCloneConnectivity(ctx, f.admin, f.source.ID, CloneConnectivityInput{NodeID: in.NodeID}); err != nil || !got.Reachable || got.SourceNodeID != w.source || got.TargetNodeID != w.target {
				t.Fatalf("探测须返回已核实的双端节点身份：%+v %v", got, err)
			}
			w.trace = nil
			expires := f.now.Add(time.Hour)
			in.Assignment = &AssignmentInput{ExpiresAt: &expires, AutoDelete: true, DeleteAfterDays: 5}
			v, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
			if err != nil {
				t.Fatal(err)
			}
			final := f.drive(t, ctx, v.ID, 5)
			want := []string{"probe:" + w.target, instancewire.CloneExportSubmit + ":" + w.source, instancewire.CloneImportSubmit + ":" + w.target, "save:" + w.target}
			if final.Status != opCompleted || !slices.Equal(w.trace, want) {
				t.Fatalf("未按先探测、打包、传输、发布顺序执行：%+v %v", final, w.trace)
			}
			r, err := f.s.load(ctx, final.ClonedInstanceID)
			if err != nil || r.NodeID != w.target || r.WorkDir != in.WorkDir || r.State != "stopped" || r.DeleteAfterDays != 5 || r.StopInput != "stop" || r.Ports == nil || r.Ports.Assignments[0].Port != 40100 {
				t.Fatalf("未正确应用目标节点配置、策略和端口：%+v %v", r, err)
			}
			if raw, err := f.s.db.InstanceOperation(ctx, v.ID); err != nil || strings.Contains(string(raw), "secret-only-on-wire") {
				t.Fatal("不能保存短时传输 URL", err)
			}
		})
	}
}

func TestCloneConnectivityReportsSafeFailureStage(t *testing.T) {
	f, w, in := peerCloneFixture(t, "windows")
	for _, tc := range []struct{ origin, agentMessage, want string }{
		{"http://127.0.0.1:4941", "连接源节点失败，请核对对外主机和端口后重试：", "探测使用了回环地址"},
		{"https://[::1]:4941", "从目标连接源节点超时，请检查对外地址、端口和防火墙后重试", "探测使用了回环地址"},
		{"https://source.test:4941", "连接源节点失败，请核对对外主机和端口后重试：", "实际监听地址和防火墙"},
		{"https://source.test:4941", "源节点 TLS 握手失败，请核对登记证书指纹或系统信任证书后重试", "证书校验失败"},
		{"https://source.test:4941", "预检响应不是指定源节点，请核对对外地址和端口", "节点身份不符"},
		{"https://source.test:4941", "文件执行器不支持跨节点克隆，请同批更新文件插件和执行器后重试", "目标节点文件执行器不支持"},
		{"https://source.test:4941", "源节点传输返回 HTTP 404，不跟随重定向", "返回 HTTP 404"},
		{"https://source.test:4941", "worker call failed", "未取得目标节点的有效检测结果"},
	} {
		const secret = "test-secret-not-for-browser-or-mcp"
		w.ticketURL = tc.origin + "/gsm/file-transfer/" + secret
		w.probeErr = status.Error(codes.Unavailable, tc.agentMessage+" "+w.ticketURL)
		out, err := f.s.CheckCloneConnectivity(t.Context(), f.admin, f.source.ID, CloneConnectivityInput{NodeID: in.NodeID})
		if out.Reachable || !errors.Is(err, ErrCloneConnectivity) || !strings.Contains(err.Error(), tc.want) ||
			!strings.Contains(err.Error(), tc.origin) || strings.Contains(err.Error(), secret) {
			t.Errorf("应返回不含票据的具体失败阶段：%+v %v", out, err)
		}
	}
}

func TestCloneArchiveInterruptedReleasesReservationAndCanRetry(t *testing.T) {
	f, w, in := peerCloneFixture(t, "linux")
	ctx := t.Context()
	w.transferBreak, w.lostImport = true, true
	v, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if got := f.drive(t, ctx, v.ID, 3); got.Status != opReview {
		t.Fatal("提交回执未知时不应重发或释放预占", got)
	}
	if p, err := f.s.db.PortSnapshot(ctx, w.target); err != nil || len(p.Claims[40100]) != 1 {
		t.Fatal("未核实前应保留预占", p.Claims, err)
	}
	if got := f.drive(t, ctx, v.ID, 2); got.Status != opFailed {
		t.Fatal("节点确认断开且清理后才能转失败", got)
	}
	if p, err := f.s.db.PortSnapshot(ctx, w.target); err != nil || len(p.Claims[40100]) != 0 {
		t.Fatal("确定失败应释放目标端口", p.Claims, err)
	}
	if _, err := f.s.load(ctx, v.ClonedInstanceID); !errors.Is(err, ErrNotFound) {
		t.Fatal("中断不应创建实例", err)
	}
	w.transferBreak, w.lostImport = false, false
	duplicate, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil || duplicate.Status != opFailed {
		t.Fatal("原号只能读回失败，不能重发", duplicate, err)
	}
	in.RequestID = operationID()
	retry, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil || f.drive(t, ctx, retry.ID, 5).Status != opCompleted {
		t.Fatal("网络恢复后应允许使用同一目标路径重新克隆", err)
	}
}

func TestCloneArchiveDetachedNodeKeepsUnknownReservation(t *testing.T) {
	for _, removed := range []string{"source", "target"} {
		t.Run(removed, func(t *testing.T) {
			f, w, in := peerCloneFixture(t, "linux")
			ctx := t.Context()
			w.lostImport = true
			v, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
			if err != nil {
				t.Fatal(err)
			}
			if got := f.drive(t, ctx, v.ID, 3); got.Status != opReview {
				t.Fatal("目标提交未知时不能释放", got)
			}
			node := w.source
			if removed == "target" {
				node = w.target
			}
			if err := f.s.db.RemoveNode(ctx, node); err != nil {
				t.Fatal(err)
			}
			if op, err := f.s.readOperation(ctx, v.ID); err != nil || op.Status != opReview || !op.Frozen {
				t.Fatalf("解除登记不是确认失败，必须保留原号且不重发：%+v %v", op.OperationView, err)
			}
			if removed == "target" {
				if err = f.s.db.AddNode(ctx, store.Node{ID: node, Name: "目标节点"}, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			if p, err := f.s.db.PortSnapshot(ctx, w.target); err != nil || len(p.Claims[40100]) != 1 || p.Claims[40100][0].Status != ports.NeedsReview {
				t.Fatal("丢失了仍不能释放的目标端口", p.Claims, err)
			}
		})
	}
}

func TestCloneArchiveReservesDirectoryAgainstConcurrentCreate(t *testing.T) {
	f, w, in := peerCloneFixture(t, "linux")
	ctx := t.Context()
	probing, resume := make(chan struct{}), make(chan struct{})
	w.probeBarrier = func() { close(probing); <-resume }
	cloneDone, createDone, createStarting := make(chan error, 1), make(chan error, 1), make(chan struct{})
	go func() {
		_, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
		cloneDone <- err
	}()
	<-probing
	go func() {
		close(createStarting)
		_, err := f.s.Create(ctx, f.admin, CreateInput{RequestID: operationID(), NodeID: in.NodeID, Name: "并发创建",
			Mode: in.Mode, WorkDir: in.WorkDir, CreateDirectory: true, Config: map[string]any{"mode": "pty", "startCommand": "game"}})
		createDone <- err
	}()
	<-createStarting
	close(resume)
	if err := <-cloneDone; err != nil {
		t.Fatal(err)
	}
	if err := <-createDone; !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "在途克隆目标") {
		t.Fatal("克隆登记和并发创建不能都获得同一目标目录", err)
	}
}
