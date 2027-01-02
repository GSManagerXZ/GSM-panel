package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

// cloneCapsNode 提供通过真实 probeCapabilities 探测所需的最小清单：
// 原生 PTY（含事件策略）、可选 Docker，以及支持目录克隆的 file.manager 0.2.4。
type cloneCapsNode struct {
	pb.NodeServiceClient
	docker bool
	cross  bool
}

func (n cloneCapsNode) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	schema, err := structpb.NewStruct(map[string]any{"properties": map[string]any{
		"config": map[string]any{"properties": map[string]any{"mode": map[string]any{"enum": []any{"pty"}}}},
	}})
	if err != nil {
		return nil, err
	}
	plugins := []*pb.Capability{
		{PluginId: instancewire.Native, PluginVersion: "0.3.12", StreamingMethods: []string{"/gsm.agent.v1.TerminalService/Attach"}, Actions: []*pb.Action{
			{Name: "instance.list"}, {Name: "instance.get"}, {Name: "instance.save", InputSchema: schema},
			{Name: startAction, Asynchronous: true}, {Name: nativeStopAction, Asynchronous: true},
			{Name: forceAction}, {Name: "instance.kill", Asynchronous: true}, {Name: "instance.sendCommand", Asynchronous: true},
			{Name: "instance.controlCapabilities"}, {Name: "instance.events.get"}, {Name: "instance.events.save"},
		}},
		{PluginId: instancewire.Files, PluginVersion: "0.2.4", Actions: []*pb.Action{
			{Name: "file.list"}, {Name: "file.directoryCapabilities"}, {Name: "file.resolveDirectory"}, {Name: "file.createBoundDirectory"},
			{Name: "file.removeBoundDirectory.submit"}, {Name: "file.removeBoundDirectory", Asynchronous: true},
			{Name: "file.instanceSaveCapabilities"}, {Name: instancewire.SaveAction}, {Name: instancewire.SaveAction + ".task", Asynchronous: true},
			{Name: instancewire.CloneDirectorySubmit}, {Name: instancewire.CloneDirectoryTask, Asynchronous: true},
		}},
	}
	if n.cross {
		plugins[1].Actions = append(plugins[1].Actions, &pb.Action{Name: instancewire.CloneDirectoryProbe},
			&pb.Action{Name: instancewire.CloneExportSubmit}, &pb.Action{Name: instancewire.CloneExportTask, Asynchronous: true},
			&pb.Action{Name: instancewire.CloneImportSubmit}, &pb.Action{Name: instancewire.CloneImportTask, Asynchronous: true})
	}
	if n.docker {
		dockerSchema, err := structpb.NewStruct(map[string]any{"properties": map[string]any{
			"config": map[string]any{"properties": map[string]any{"mode": map[string]any{"enum": []any{"docker"}}}},
		}})
		if err != nil {
			return nil, err
		}
		plugins = append(plugins, &pb.Capability{PluginId: instancewire.Docker, PluginVersion: "0.2.20", Actions: []*pb.Action{
			{Name: "instance.list"}, {Name: "instance.get"}, {Name: "instance.save", InputSchema: dockerSchema},
			{Name: startAction, Asynchronous: true}, {Name: directStopAction, Asynchronous: true},
			{Name: "image.list"}, {Name: "instance.events.get"}, {Name: "instance.events.save"},
		}})
	}
	return &pb.CapabilityList{Plugins: plugins}, nil
}

type cloneCapsInventory struct {
	pb.PluginManagementServiceClient
}

func (cloneCapsInventory) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: "linux", Arch: "amd64"}}, nil
}

const (
	cloneGeneration = "clone-gen-1"
	cloneSourceDir  = "/srv/instances/target"
	cloneTargetDir  = "/srv/instances/clone-target"
)

// cloneHostBinding 以宿主路径为同一物理对象给出确定的目录绑定；克隆回执的 target 必须与之完全一致。
func cloneHostBinding(host string) map[string]any {
	return map[string]any{
		"hostPath": host, "filePath": "/srv/file" + host,
		"generation": cloneGeneration, "canRemove": true,
		"proof": map[string]any{"identity": "inode:" + host, "birth": "birth:" + host},
	}
}

// cloneFileBinding 是文件视图路径上的同一物理对象；与 cloneHostBinding 互为视图映射。
func cloneFileBinding(file string) map[string]any {
	binding := cloneHostBinding(strings.TrimPrefix(file, "/srv/file"))
	binding["filePath"], binding["hostPath"] = file, strings.TrimPrefix(file, "/srv/file")
	return binding
}

func cloneBinding(path string) map[string]any { return cloneHostBinding(path) }

type cloneCapsInvoke func(*pb.InvokeRequest) (*pb.InvokeReply, error)

func (f cloneCapsInvoke) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return f(req)
}

func cloneProbes(t *testing.T) cloneCapsInvoke {
	return func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		var out map[string]any
		switch req.GetAction() {
		case "file.instanceSaveCapabilities":
			out = map[string]any{"version": 1}
		case "file.directoryCapabilities":
			out = map[string]any{"nodeId": "node", "generation": cloneGeneration, "bindingVersion": float64(1), "cloneVersion": float64(1)}
		case "file.resolveDirectory":
			path := str(req.GetInput().AsMap(), "path")
			binding := cloneHostBinding(path)
			if str(req.GetInput().AsMap(), "view") == "file" {
				binding = cloneFileBinding(path)
			}
			out = map[string]any{"nodeId": "node", "binding": binding}
		case "instance.list":
			out = map[string]any{"instances": []any{}}
		case "image.list":
			out = map[string]any{"images": []any{map[string]any{"id": "game:1", "tags": []any{"game:1"}}}}
		case "instance.controlCapabilities":
			out = map[string]any{"gracefulStop": true, "eventPolicy": true, "forceStop": true, "kill": true, "managedStdin": true, "stopOnStdinEof": true, "cpuCores": true}
		default:
			t.Fatalf("能力探测意外调用 %s", req.GetAction())
		}
		data, err := structpb.NewStruct(out)
		if err != nil {
			t.Fatal(err)
		}
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: data}, nil
	}
}

// cloneKnobs 记录节点调用次数并控制克隆任务回执，供状态机测试驱动与断言。
type cloneKnobs struct {
	saved       map[string]any
	events      map[string]any // nil 表示源实例为默认事件策略
	submits     int
	submitExtra func(action, key string, input map[string]any) (string, error)
	taskStates  []instancewire.TaskResult
	cancel      func(action, key, id string) (instancewire.TaskResult, error)
}

type cloneFixture struct {
	s       *Service
	wire    *lifecycleWire
	knobs   *cloneKnobs
	gateway Gateway
	source  Record
	admin   Actor
	history *audit.Store
	now     *time.Time
}

func (f *cloneFixture) installCaps(t *testing.T, docker bool) {
	t.Helper()
	f.gateway = cleanupGateway{lifecycleWire: f.wire, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: "node"}, &agentclient.Client{Node: cloneCapsNode{docker: docker}, Plugins: cloneCapsInventory{}, Invoke: cloneProbes(t)})
	}), cancel: func(action, key, id string) (instancewire.TaskResult, error) {
		if f.knobs.cancel != nil {
			return f.knobs.cancel(action, key, id)
		}
		return instancewire.TaskResult{}, errors.New("本测试不支持取消任务")
	}}
	f.s.wire = f.gateway
}

// drive 反复推进原操作直到终态或轮次用尽。
func (f *cloneFixture) drive(t *testing.T, ctx context.Context, opID string, rounds int) OperationView {
	t.Helper()
	view := OperationView{}
	for range rounds {
		if err := f.s.advanceOperation(ctx, opID, f.source.ID); err != nil {
			t.Fatal(err)
		}
		op, err := f.s.readOperation(ctx, opID)
		if err != nil {
			t.Fatal(err)
		}
		view = op.view(f.admin)
		if !opLive(op.Status) {
			break
		}
	}
	return view
}

func newCloneFixture(t *testing.T, docker bool) cloneFixture {
	t.Helper()
	s, w, r, now := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	history, err := audit.Open(filepath.Join(t.TempDir(), "clone-audit.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	s.history = history
	knobs := &cloneKnobs{saved: map[string]any{}}
	w.snap.Config = map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "cwd": cloneSourceDir, "recordLogs": true}
	f := cloneFixture{s: s, wire: w, knobs: knobs, source: r, admin: a, history: history, now: now}
	// 源实例带已登记的工作目录绑定；默认无端口池分配。
	r.Directories = []Directory{{Path: cloneSourceDir, Binding: cloneBinding(cloneSourceDir), Owned: true}}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		switch action {
		case "instance.events.get":
			policy := knobs.events
			if policy == nil {
				policy = defaultTestEventPolicy()
			}
			return map[string]any{"instanceId": str(input, "instanceId"), "events": policy}, nil
		case "instance.events.save":
			return map[string]any{"instanceId": str(input, "instanceId"), "events": input["events"], "eventState": map[string]any{}}, nil
		case "instance.save":
			id := operationID()
			knobs.saved[id] = input
			return map[string]any{"instanceId": id, "name": str(input, "name"), "config": input["config"], "revision": float64(1), "state": "stopped"}, nil
		case "file.resolveDirectory":
			binding := cloneHostBinding(str(input, "path"))
			if str(input, "view") == "file" {
				binding = cloneFileBinding(str(input, "path"))
			}
			return map[string]any{"nodeId": "node", "binding": binding}, nil
		}
		return nil, errors.New("克隆测试未实现节点动作 " + action)
	}
	w.submit = func(action, key string, input map[string]any) (string, error) {
		knobs.submits++
		if action != instancewire.CloneDirectorySubmit {
			t.Fatal("克隆测试只应提交目录克隆", action)
		}
		if knobs.submitExtra != nil {
			return knobs.submitExtra(action, key, input)
		}
		return "clone-task-1", nil
	}
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != instancewire.CloneDirectorySubmit && action != instancewire.CloneDirectoryTask {
			t.Fatal("克隆测试只应查询目录克隆任务", action)
		}
		if len(knobs.taskStates) == 0 {
			return instancewire.TaskResult{State: "running"}, nil
		}
		next := knobs.taskStates[0]
		if len(knobs.taskStates) > 1 {
			knobs.taskStates = knobs.taskStates[1:]
		}
		return next, nil
	}
	f.installCaps(t, docker)
	return f
}

func defaultTestEventPolicy() map[string]any {
	return map[string]any{"crashRestart": map[string]any{"enabled": false, "condition": "on_failure", "delaySeconds": float64(0), "maxRetries": float64(0), "stableWindowSeconds": float64(0)}, "autoStart": map[string]any{"enabled": false, "delaySeconds": float64(0)}}
}

// seedSourcePortClaim 为源实例登记真实的端口占用，供端口池快照阻塞新分配。
func seedSourcePortClaim(t *testing.T, f cloneFixture) {
	t.Helper()
	if err := f.s.db.InsertPortClaimForTest("node", 30000, f.source.ID, "实例", f.source.RemoteID, "process.docker", 1); err != nil {
		t.Fatal(err)
	}
}

func customTestEventPolicy() map[string]any {
	return map[string]any{"crashRestart": map[string]any{"enabled": true, "condition": "on_failure", "delaySeconds": float64(5), "maxRetries": float64(3), "stableWindowSeconds": float64(60)}, "autoStart": map[string]any{"enabled": true, "delaySeconds": float64(10)}}
}

func cloneReceipt(path string) map[string]any {
	return map[string]any{
		"nodeId":            "node",
		"source":            cloneBinding(cloneSourceDir),
		"target":            cloneBinding(path),
		"canonicalHostPath": path,
		"entries":           float64(12),
		"bytes":             float64(3456),
		"excludedTopLevel":  []any{directoryBackupRoot, cloneExcludeTopLevel},
	}
}

func dockerSourceSnapshot(remote string) instancewire.Snapshot {
	return instancewire.Snapshot{ID: remote, Name: "实例", Mode: "docker", Revision: 1, State: "stopped",
		Config: map[string]any{"mode": "docker", "image": "game:1", "networkMode": "bridge",
			"mounts": []any{
				map[string]any{"source": cloneSourceDir, "target": "/data"},
				map[string]any{"source": cloneSourceDir + "/sub", "target": "/sub"},
				map[string]any{"source": "/srv/external", "target": "/ext", "readOnly": true},
			},
			"ports": []any{map[string]any{"hostPort": float64(30000), "containerPort": float64(25565)}}}}
}

// attachSourcePortsDigest 按当前节点快照补写源实例端口摘要并重新落库，
// 对应面板端口快照与节点配置一致的正常登记状态；克隆重排前置校验依赖它。
func attachSourcePortsDigest(t *testing.T, f cloneFixture, snap instancewire.Snapshot) {
	t.Helper()
	digest, err := catalogConfigDigest(f.source.Mode, snap.Config)
	if err != nil {
		t.Fatal(err)
	}
	f.source.Ports.Digest = digest
	if err := f.s.put(t.Context(), f.source); err != nil {
		t.Fatal(err)
	}
}

func savedConfigOf(knobs *cloneKnobs) map[string]any {
	for _, in := range knobs.saved {
		saved, _ := in.(map[string]any)
		config, _ := saved["config"].(map[string]any)
		return config
	}
	return nil
}

func assertClonePortsReleased(t *testing.T, f cloneFixture) {
	t.Helper()
	snapshot, err := f.s.db.PortSnapshot(t.Context(), "node")
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Claims) != 1 || snapshot.Claims[30000][0].ID != f.source.ID {
		t.Fatal("只允许保留源实例原端口占用", snapshot.Claims)
	}
}

func TestCloneNativeHappyPathCopiesConfigAndEvents(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	f.source.GamePresetID = "builtin:paper"
	f.source.MinecraftModVersion = "1.21.4"
	f.source.StopInput = "stop"
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	f.knobs.events = customTestEventPolicy()
	f.knobs.taskStates = []instancewire.TaskResult{{State: "running"}, {State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	in := CloneInput{RequestID: operationID(), Name: "克隆实例", WorkDir: cloneTargetDir, DirectoryView: "host"}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != opPending || view.Action != "clone" || view.InstanceID != f.source.ID {
		t.Fatal(view)
	}
	if len(view.Steps) != 3 || view.Steps[0].Action != instancewire.CloneDirectorySubmit || view.Steps[1].Action != "instance.save" || view.Steps[2].Action != "instance.events.save" {
		t.Fatal("事件策略启用时应包含三个步骤", view.Steps)
	}
	final := f.drive(t, ctx, view.ID, 12)
	if final.Status != opCompleted || final.ClonedInstanceID == "" {
		t.Fatal(final)
	}
	if f.knobs.submits != 1 {
		t.Fatal("克隆提交次数", f.knobs.submits)
	}
	config := savedConfigOf(f.knobs)
	if str(config, "cwd") != cloneTargetDir || str(config, "mode") != "pty" || str(config, "program") != "java" {
		t.Fatal("克隆配置未改写工作目录或未保留程序", config)
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil {
		t.Fatal(err)
	}
	if nr.RemoteID == "" || nr.Version != 2 || nr.State != "stopped" || nr.WorkDir != cloneTargetDir || nr.StopInput != "stop" || nr.GamePresetID != "builtin:paper" || nr.MinecraftModVersion != "1.21.4" {
		t.Fatal("新实例记录不完整", nr)
	}
	if nr.MemberIDs != nil || nr.ExpiresAt != nil || nr.AutoDelete || nr.DeleteAfterDays != 0 {
		t.Fatal("不得复制成员分配或到期策略", nr)
	}
	if len(nr.Directories) != 1 || !nr.Directories[0].Owned || !reflect.DeepEqual(nr.Directories[0].Binding, cloneBinding(cloneTargetDir)) {
		t.Fatal("新实例目录归属应来自克隆回执", nr.Directories)
	}
	if !reflect.DeepEqual(nr.FileWorkProof, cloneBinding(cloneTargetDir)["proof"]) {
		t.Fatal("新实例工作目录身份证明缺失", nr.FileWorkProof)
	}
	sr, err := f.s.load(ctx, f.source.ID)
	if err != nil || sr.Version != f.source.Version || sr.Deleting {
		t.Fatal(sr, err)
	}
	if err := f.s.ensureInstanceIdle(ctx, f.source.ID); err != nil {
		t.Fatal("克隆完成后源实例应恢复空闲", err)
	}
	entries, err := f.history.List(ctx, 0, 0, 20)
	if err != nil || len(entries) != 2 {
		t.Fatal("克隆应记录受理与收尾审计", entries, err)
	}
	for _, entry := range entries {
		if entry.Operation != "cloneInstance" {
			t.Fatal("审计动作应为 cloneInstance", entry)
		}
	}
	if !slices.ContainsFunc(entries, func(e audit.Entry) bool {
		return strings.Contains(e.OperationLabel, cloneTargetDir) && strings.Contains(e.OperationLabel, final.ClonedInstanceID)
	}) {
		t.Fatal("收尾审计应含目标目录与新实例编号", entries)
	}
}

func TestCloneExcludeFalseAndDefaultPolicySkipsEvents(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	exclude := false
	in := CloneInput{RequestID: operationID(), Name: "完整克隆", WorkDir: cloneTargetDir, ExcludeMinecraftSaves: &exclude}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Steps) != 2 {
		t.Fatal("默认事件策略不应同步事件", view.Steps)
	}
	final := f.drive(t, ctx, view.ID, 8)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil || nr.Version != 1 {
		t.Fatal("未同步事件时版本不应增加", nr, err)
	}
}

func TestCloneDockerRewritesMountsAndReallocatesPoolPorts(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	in := CloneInput{RequestID: operationID(), Name: "Docker 克隆", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	config := savedConfigOf(f.knobs)
	mounts, _ := config["mounts"].([]any)
	sources := []string{}
	for _, raw := range mounts {
		m, _ := raw.(map[string]any)
		sources = append(sources, str(m, "source"))
	}
	want := []string{cloneTargetDir, cloneTargetDir + "/sub", "/srv/external"}
	if !reflect.DeepEqual(sources, want) {
		t.Fatal("挂载改写错误", sources)
	}
	rows, _ := config["ports"].([]any)
	if len(rows) != 1 {
		t.Fatal(config)
	}
	port, _ := rows[0].(map[string]any)
	if n := portNumberAny(port["hostPort"]); n == 30000 || n < 30001 || n > 30005 {
		t.Fatal("端口池应重新分配新宿主端口", port)
	}
	if portNumberAny(port["containerPort"]) != 25565 {
		t.Fatal("容器端口必须保持一致", port)
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil || nr.Ports == nil || len(nr.Ports.Assignments) != 1 || nr.Ports.Assignments[0].Port == 30000 {
		t.Fatal("新实例端口分配缺失或复用了源端口", nr, err)
	}
	snapshot, err := f.s.db.PortSnapshot(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	// 同一端口可能同时有面板占用与 Docker 绑定记录；必须有归属新实例的已发布占用，且无其他实例。
	claims := snapshot.Claims[nr.Ports.Assignments[0].Port]
	if !slices.ContainsFunc(claims, func(c store.PortClaim) bool { return c.ID == nr.ID && c.Status == "assigned" }) ||
		slices.ContainsFunc(claims, func(c store.PortClaim) bool { return c.ID != nr.ID }) {
		t.Fatal("新端口应发布给新实例", claims)
	}
	if claims := snapshot.Claims[30000]; len(claims) != 1 || claims[0].ID != f.source.ID {
		t.Fatal("源实例端口不得被克隆占用或释放", snapshot.Claims[30000])
	}
}

func TestCloneDockerExplicitConfigSyncsHostMountsToNewWorkDir(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}

	var inputConfig map[string]any
	in := CloneInput{
		RequestID: operationID(), Name: "显式 Docker 克隆", WorkDir: cloneTargetDir,
		Mode: "docker", Config: map[string]any{
			"mode": "docker", "image": "game:1",
			"mounts": []any{
				map[string]any{"source": cloneSourceDir, "target": "/data"},
				map[string]any{"source": cloneSourceDir + "/sub", "target": "/sub"},
				map[string]any{"source": "/srv/external", "target": "/ext", "readOnly": true},
			},
		},
	}
	originalCall := f.wire.call
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action == "instance.save" {
			inputConfig, _ = input["config"].(map[string]any)
		}
		return originalCall(action, key, input)
	}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	mounts, _ := inputConfig["mounts"].([]any)
	var sources []string
	for _, raw := range mounts {
		m, _ := raw.(map[string]any)
		sources = append(sources, str(m, "source"))
	}
	if want := []string{cloneTargetDir, cloneTargetDir + "/sub", "/srv/external"}; !reflect.DeepEqual(sources, want) {
		t.Fatal("显式 Docker 克隆未同步工作目录下的宿主挂载", sources)
	}
}

func TestCloneRejections(t *testing.T) {
	ctx := t.Context()
	base := func() CloneInput {
		return CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: cloneTargetDir}
	}
	t.Run("运行中的源实例", func(t *testing.T) {
		f := newCloneFixture(t, false)
		f.wire.snap.State, f.wire.snap.RunID, f.wire.snap.RunMode = "running", operationID(), "pty"
		_, err := f.s.Clone(ctx, f.admin, f.source.ID, base())
		if !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "停止原实例") {
			t.Fatal("运行中的源实例必须拒绝", err)
		}
	})
	t.Run("非空闲源实例", func(t *testing.T) {
		f := newCloneFixture(t, false)
		op := f.s.newOperation(f.admin, f.source, "stop", false)
		if err := f.s.enqueueOperation(ctx, &op); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.Clone(ctx, f.admin, f.source.ID, base()); !errors.Is(err, ErrConflict) {
			t.Fatal("非空闲源实例必须拒绝", err)
		}
	})
	t.Run("参数校验", func(t *testing.T) {
		cases := []struct {
			name string
			in   CloneInput
			want error
		}{
			{"空名称", CloneInput{RequestID: operationID(), WorkDir: cloneTargetDir}, ErrInvalid},
			{"目标等于源", CloneInput{RequestID: operationID(), Name: "x", WorkDir: cloneSourceDir}, ErrInvalid},
			{"目标在源内", CloneInput{RequestID: operationID(), Name: "x", WorkDir: cloneSourceDir + "/inside"}, ErrInvalid},
			{"file 视图缺代次", CloneInput{RequestID: operationID(), Name: "x", WorkDir: cloneTargetDir, DirectoryView: "file"}, ErrInvalid},
			{"非 UUID 请求", CloneInput{RequestID: "not-a-uuid", Name: "x", WorkDir: cloneTargetDir}, ErrInvalid},
		}
		for _, tc := range cases {
			f := newCloneFixture(t, false)
			if _, err := f.s.Clone(ctx, f.admin, f.source.ID, tc.in); !errors.Is(err, tc.want) {
				t.Fatalf("%s：期望 %v 得到 %v", tc.name, tc.want, err)
			}
		}
	})
	t.Run("旧插件或旧执行器拒绝", func(t *testing.T) {
		for _, tc := range []struct {
			name, pluginVersion string
			cloneVersion        float64
			dropActions         bool
			want                string
		}{
			{"file.manager 过旧", "0.2.3", 1, false, "0.2.4"},
			{"执行器未升级", "0.2.4", 0, false, "cloneVersion"},
			{"缺少克隆动作", "0.2.4", 1, true, "目录克隆"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				f := newCloneFixture(t, false)
				var node pb.NodeServiceClient = cloneCapsNode{}
				if tc.dropActions {
					node = missingCloneActionNode{}
				}
				f.gateway = cleanupGateway{lifecycleWire: f.wire, caps: instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
					probes := cloneProbes(t)
					invoke := cloneCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
						if req.GetAction() == "file.directoryCapabilities" {
							data, _ := structpb.NewStruct(map[string]any{"nodeId": "node", "generation": cloneGeneration, "bindingVersion": float64(1), "cloneVersion": float64(tc.cloneVersion)})
							return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: data}, nil
						}
						return probes(req)
					})
					client := &agentclient.Client{Node: node, Plugins: cloneCapsInventory{}, Invoke: invoke}
					if !tc.dropActions {
						client.Node = versionedCloneNode{cloneCapsNode{}, tc.pluginVersion}
					}
					return fn(store.Node{ID: "node"}, client)
				})}
				f.s.wire = f.gateway
				_, err := f.s.Clone(ctx, f.admin, f.source.ID, base())
				if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("能力门应拒绝并说明原因：%v（want %s）", err, tc.want)
				}
			})
		}
	})
	t.Run("普通用户拒绝", func(t *testing.T) {
		f := newCloneFixture(t, false)
		const userName, password = "clone-user", "test-password-123"
		if _, err := f.s.db.CreateUser(userName, password, "user"); err != nil {
			t.Fatal(err)
		}
		u, token, err := f.s.db.Login(userName, password, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		sid, err := f.s.db.InstanceSessionID(ctx, token, u.ID)
		if err != nil {
			t.Fatal(err)
		}
		a := Actor{User: u, SessionID: sid, Recheck: func() error { return f.s.db.CheckInstanceSession(ctx, sid, u.ID) }}
		if _, err := f.s.Clone(ctx, a, f.source.ID, base()); !errors.Is(err, ErrForbidden) {
			t.Fatal("非超管必须拒绝", err)
		}
	})
}

type versionedCloneNode struct {
	cloneCapsNode
	version string
}

func (n versionedCloneNode) ListCapabilities(ctx context.Context, e *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	list, err := n.cloneCapsNode.ListCapabilities(ctx, e, opts...)
	if err != nil {
		return nil, err
	}
	for _, plugin := range list.GetPlugins() {
		if plugin.GetPluginId() == instancewire.Files {
			plugin.PluginVersion = n.version
		}
	}
	return list, nil
}

type missingCloneActionNode struct{ pb.NodeServiceClient }

func (missingCloneActionNode) ListCapabilities(ctx context.Context, e *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	list, err := cloneCapsNode{}.ListCapabilities(ctx, e, opts...)
	if err != nil {
		return nil, err
	}
	for _, plugin := range list.GetPlugins() {
		if plugin.GetPluginId() != instancewire.Files {
			continue
		}
		kept := []*pb.Action{}
		for _, action := range plugin.GetActions() {
			if action.GetName() == instancewire.CloneDirectorySubmit || action.GetName() == instancewire.CloneDirectoryTask {
				continue
			}
			kept = append(kept, action)
		}
		plugin.Actions = kept
	}
	return list, nil
}

func TestCloneIdempotentReplayAndDigestConflict(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	in := CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: cloneTargetDir}
	first, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil || replay.ID != first.ID || replay.Status != first.Status {
		t.Fatal("同请求号同载荷应返回原回执", replay, err)
	}
	changed := in
	changed.Name = "改名"
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, changed); !errors.Is(err, ErrConflict) {
		t.Fatal("同请求号不同载荷应冲突", err)
	}
}

func TestCloneCancelDuringCopyReleasesPorts(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "running"}}
	in := CloneInput{RequestID: operationID(), Name: "取消克隆", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	view = f.drive(t, ctx, view.ID, 4)
	if !view.CanCancel {
		t.Fatal("复制进行中应可协作取消", view)
	}
	cancelled := false
	f.knobs.cancel = func(action, key, id string) (instancewire.TaskResult, error) {
		cancelled = true
		if id != "clone-task-1" {
			t.Fatal("必须按原任务编号取消", id)
		}
		return instancewire.TaskResult{State: "failed", Cancelled: true, TaskID: id}, nil
	}
	out, err := f.s.CancelCloneOperation(ctx, f.admin, view.ID)
	if err != nil || !cancelled {
		t.Fatal(out, err, cancelled)
	}
	if out.Status != opFailed || !strings.Contains(out.Message, "取消") {
		t.Fatal(out)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil || op.Steps[0].TaskID != "clone-task-1" {
		t.Fatal(op, err)
	}
	assertClonePortsReleased(t, f)
	if _, err := f.s.load(ctx, view.ClonedInstanceID); !errors.Is(err, ErrNotFound) {
		t.Fatal("取消后不得创建新实例", err)
	}
	if _, err := f.s.CancelCloneOperation(ctx, f.admin, view.ID); !errors.Is(err, ErrConflict) {
		t.Fatal("已结束后再次取消应冲突", err)
	}
}

func TestCloneSaveFailureKeepsDirectoryAndReleasesPorts(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	call := f.wire.call
	removed := false
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action == "file.removeBoundDirectory" || action == "file.removeBoundDirectory.submit" {
			removed = true
		}
		if action == "instance.save" {
			return nil, status.Error(codes.AlreadyExists, "实例已存在")
		}
		return call(action, key, input)
	}
	in := CloneInput{RequestID: operationID(), Name: "保存失败", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opFailed || !strings.Contains(final.Message, "目录") {
		t.Fatal(final)
	}
	if removed {
		t.Fatal("保存失败后绝不清理克隆目录")
	}
	assertClonePortsReleased(t, f)
	if _, err := f.s.load(ctx, view.ClonedInstanceID); !errors.Is(err, ErrNotFound) {
		t.Fatal("保存失败不得入库新实例", err)
	}
}

func TestCloneLostReceiptNeverResubmits(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	var submitKey string
	f.knobs.submitExtra = func(action, key string, input map[string]any) (string, error) {
		submitKey = key
		// 源实例登记了授权根绑定，按契约走文件视图与绑定路径；目标仍为宿主视角。
		if str(input, "target") != cloneTargetDir || str(input, "sourceView") != "file" || str(input, "targetView") != "host" {
			t.Fatal("克隆入参视角或路径错误", input)
		}
		if str(input, "source") != "/srv/file"+cloneSourceDir || str(input, "nodeId") != "node" || str(input, "generation") != cloneGeneration {
			t.Fatal("克隆入参源路径或节点错误", input)
		}
		proof, _ := input["expectedSourceProof"].(map[string]any)
		if str(proof, "identity") != "inode:"+cloneSourceDir || str(proof, "birth") != "birth:"+cloneSourceDir {
			t.Fatal("必须携带源目录身份证明", input)
		}
		if exclude, ok := input["excludeTopLevel"].([]any); !ok || len(exclude) != 2 || exclude[0] != directoryBackupRoot || exclude[1] != cloneExcludeTopLevel {
			t.Fatal("默认必须排除两类受管存档库", input)
		}
		return "", status.Error(codes.Unavailable, "transport disconnected")
	}
	in := CloneInput{RequestID: operationID(), Name: "断线克隆", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil || op.Status != opReview || op.Steps[0].RequestID != submitKey {
		t.Fatal("回执未知必须进入待核查且保留原编号", op, err)
	}
	// 面板重启后按原编号继续查证；不得重发克隆。
	fresh := New(f.s.db, f.gateway, f.history, nil)
	clock := *f.now
	fresh.now = func() time.Time { return clock }
	if err := fresh.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	if f.knobs.submits != 1 {
		t.Fatal("不得重发克隆提交", f.knobs.submits)
	}
	f.wire.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if key != submitKey || id != "" {
			t.Fatal("只按原提交编号查询", key, id)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}, nil
	}
	final := cloneFixture{s: fresh, wire: f.wire, knobs: f.knobs, gateway: f.gateway, source: f.source, admin: f.admin, history: f.history, now: f.now}
	out := final.drive(t, ctx, view.ID, 10)
	if out.Status != opCompleted || out.ClonedInstanceID == "" {
		t.Fatal(out)
	}
	if f.knobs.submits != 1 {
		t.Fatal("恢复后依然不得重发", f.knobs.submits)
	}
}

// ---------- B1：授权根换代与目标重叠 ----------

func TestCloneRejectsSourceDirectoryAfterAuthorizationRootChanged(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	// 节点当前把源宿主目录解析成另一个物理对象：授权根已更换，旧 filePath 不再可信。
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action == "file.resolveDirectory" {
			binding := cloneHostBinding(str(input, "path"))
			binding["proof"] = map[string]any{"identity": "inode:" + str(input, "path") + "-rebuilt", "birth": "birth:rebuilt"}
			return map[string]any{"nodeId": "node", "binding": binding}, nil
		}
		return nil, errors.New("本测试不派发克隆")
	}
	in := CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: cloneTargetDir, DirectoryView: "host"}
	_, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "源目录对象身份") {
		t.Fatal("授权根换代后源目录身份不符必须拒绝", err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("拒绝时不得提交克隆", f.knobs.submits)
	}
}

func TestCloneRejectsFileViewTargetNestedInHostSource(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	in := CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: "/srv/file" + cloneSourceDir + "/inside",
		DirectoryView: "file", DirectoryGeneration: cloneGeneration}
	_, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "源目录内部") {
		t.Fatal("file 视图目标解析出的宿主路径嵌在源内必须拒绝", err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("拒绝时不得提交克隆", f.knobs.submits)
	}
}

func TestCloneHostSourceWithFileTargetCarriesGeneration(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	// 宿主视角源实例：登记无文件绑定，目标走文件视图。
	f.source.Directories = nil
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	var input map[string]any
	f.knobs.submitExtra = func(action, key string, in map[string]any) (string, error) {
		input = in
		return "clone-task-1", nil
	}
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt("/srv/clone-target")}}
	in := CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: "/srv/file/srv/clone-target",
		DirectoryView: "file", DirectoryGeneration: cloneGeneration}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	if str(input, "sourceView") != "host" || str(input, "source") != cloneSourceDir {
		t.Fatal("宿主源不得改走文件视图", input)
	}
	if str(input, "targetView") != "file" || str(input, "generation") != cloneGeneration {
		t.Fatal("file 视图目标必须携带核实后的授权代次", input)
	}
}

// ---------- B1：源目录证明优先取 FileWorkProof，旧记录逆序回退 ----------

// 同路径目录 A 重建为 B 并由管理员重新保存后，目录清单仍保留两次绑定：
// FileWorkProof 已更新为 B；克隆必须以它为准，绝不被清单里的历史第一条 A 抢先。
func TestCloneSourceProofPrefersFileWorkProofOverHistoricalBinding(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	rebuilt := func(identity string) map[string]any {
		binding := cloneHostBinding(cloneSourceDir)
		binding["proof"] = map[string]any{"identity": identity, "birth": "birth:" + identity}
		return binding
	}
	bindingA, bindingB := rebuilt("inode:dir-a"), rebuilt("inode:dir-b")
	// 先含旧绑定 A、后含新绑定 B；管理员重新保存后 FileWorkProof == B。
	f.source.Directories = []Directory{
		{Path: cloneSourceDir, Binding: bindingA, Owned: true},
		{Path: cloneSourceDir, Binding: bindingB, Owned: true},
	}
	f.source.FileWorkProof = bindingB["proof"].(map[string]any)
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	base := f.wire.call
	current := bindingB
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		// 只改写源目录的解析结果；目标目录仍按默认回执绑定核对。
		if action == "file.resolveDirectory" && str(input, "path") == cloneSourceDir {
			return map[string]any{"nodeId": "node", "binding": current}, nil
		}
		return base(action, key, input)
	}
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	in := CloneInput{RequestID: operationID(), Name: "按新证明克隆", WorkDir: cloneTargetDir, DirectoryView: "host"}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal("FileWorkProof 指向的新对象 B 应当允许克隆", err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted || final.ClonedInstanceID == "" {
		t.Fatal(final)
	}
	if f.knobs.submits != 1 {
		t.Fatal("合法的 B 源必须完成克隆", f.knobs.submits)
	}
	// 管理员把目录换回旧对象 A：FileWorkProof 仍是 B，必须明确拒绝而不是反过来放行。
	current = bindingA
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "换回旧对象", WorkDir: cloneTargetDir, DirectoryView: "host"}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "源目录对象身份") {
		t.Fatal("FileWorkProof 与当前对象不符必须拒绝", err)
	}
	if f.knobs.submits != 1 {
		t.Fatal("拒绝时不得提交克隆", f.knobs.submits)
	}
}

// 旧记录没有 FileWorkProof：逆序取目录清单里最后一条匹配当前宿主 WorkDir 的绑定，
// 绝不取历史第一条；当前对象与最后一条不符同样拒绝。
func TestCloneSourceProofFallsBackToLastMatchingBinding(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	rebuilt := func(identity string) map[string]any {
		binding := cloneHostBinding(cloneSourceDir)
		binding["proof"] = map[string]any{"identity": identity, "birth": "birth:" + identity}
		return binding
	}
	bindingA, bindingB := rebuilt("inode:dir-a"), rebuilt("inode:dir-b")
	f.source.Directories = []Directory{
		{Path: cloneSourceDir, Binding: bindingA, Owned: true},
		{Path: cloneSourceDir, Binding: bindingB, Owned: true},
	}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	base := f.wire.call
	current := bindingB
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		// 只改写源目录的解析结果；目标目录仍按默认回执绑定核对。
		if action == "file.resolveDirectory" && str(input, "path") == cloneSourceDir {
			return map[string]any{"nodeId": "node", "binding": current}, nil
		}
		return base(action, key, input)
	}
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "旧记录回退", WorkDir: cloneTargetDir, DirectoryView: "host"})
	if err != nil {
		t.Fatal("无 FileWorkProof 的旧记录应按最后一条绑定 B 放行", err)
	}
	if final := f.drive(t, ctx, view.ID, 10); final.Status != opCompleted {
		t.Fatal(final)
	}
	current = bindingA
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "旧对象不符", WorkDir: cloneTargetDir, DirectoryView: "host"}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "源目录对象身份") {
		t.Fatal("当前对象与最后一条登记不符必须拒绝", err)
	}
}

// ---------- B2：回执校验失败停步、canRemove=false 与 birth=null ----------

func TestCloneBadReceiptStopsBeforeSaveKeepsPorts(t *testing.T) {
	for _, tc := range []struct {
		name    string
		view    string
		receipt func() map[string]any
	}{
		{"目标不符", "host", func() map[string]any { return cloneReceipt("/srv/other-target") }},
		{"缺少目标", "host", func() map[string]any {
			return map[string]any{"nodeId": "node", "canonicalHostPath": cloneTargetDir, "entries": float64(1)}
		}},
		// host 目标缺 filePath：双绝对路径校验必须拦下，绝不放进步骤 2 走 failClone。
		{"host 目标缺 filePath", "host", func() map[string]any {
			receipt := cloneReceipt(cloneTargetDir)
			target := receipt["target"].(map[string]any)
			delete(target, "filePath")
			return receipt
		}},
		// file 目标的 hostPath 与 canonicalHostPath 同为相对路径：旧校验会放行并在步骤 2 释放端口。
		{"file 目标相对宿主路径", "file", func() map[string]any {
			receipt := cloneReceipt("/srv/file" + cloneTargetDir)
			target := receipt["target"].(map[string]any)
			target["hostPath"] = "srv/relative-clone-target"
			receipt["canonicalHostPath"] = "srv/relative-clone-target"
			return receipt
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newCloneFixture(t, true)
			ctx := t.Context()
			f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
			f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
			if err := f.s.put(ctx, f.source); err != nil {
				t.Fatal(err)
			}
			seedSourcePortClaim(t, f)
			if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
				t.Fatal(err)
			}
			f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
			attachSourcePortsDigest(t, f, f.wire.snap)
			in := CloneInput{RequestID: operationID(), Name: "坏回执", WorkDir: cloneTargetDir, DirectoryView: tc.view}
			if tc.view == "file" {
				in.WorkDir = "/srv/file" + cloneTargetDir
				in.DirectoryGeneration = cloneGeneration
			}
			f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: tc.receipt()}}
			view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
			if err != nil {
				t.Fatal(err)
			}
			// 第一轮派发克隆提交，第二轮轮询到 succeeded 并核对失败。
			if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
				t.Fatal(err)
			}
			if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
				t.Fatal(err)
			}
			op, err := f.s.readOperation(ctx, view.ID)
			if err != nil || op.Status != opReview || op.Steps[0].Status != opReview {
				t.Fatal("回执不符必须停在待核查", op, err)
			}
			if len(f.knobs.saved) != 0 {
				t.Fatal("回执不符时不得推进实例保存", f.knobs.saved)
			}
			snapshot, err := f.s.db.PortSnapshot(ctx, "node")
			if err != nil || len(snapshot.Claims) != 2 {
				t.Fatal("回执不符时预占端口必须保留", snapshot.Claims, err)
			}
			if _, err := f.s.load(ctx, view.ClonedInstanceID); !errors.Is(err, ErrNotFound) {
				t.Fatal("回执不符时不得发布新实例", err)
			}
		})
	}
}

func TestCloneAcceptsCanRemoveFalseAndNullBirthProof(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	// 无出生信息的文件系统：身份只有 identity，canRemove 合法返回 false。
	noBirth := func(host string) map[string]any {
		return map[string]any{
			"hostPath": host, "filePath": "/srv/file" + host,
			"generation": cloneGeneration, "canRemove": false,
			"proof": map[string]any{"identity": "inode:" + host},
		}
	}
	f.source.Directories = []Directory{{Path: cloneSourceDir, Binding: noBirth(cloneSourceDir), Owned: true}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	var payload []byte
	f.knobs.submitExtra = func(action, key string, input map[string]any) (string, error) {
		payload, _ = json.Marshal(input)
		return "clone-task-1", nil
	}
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		switch action {
		case "file.resolveDirectory":
			return map[string]any{"nodeId": "node", "binding": noBirth(str(input, "path"))}, nil
		case "instance.events.get":
			return map[string]any{"instanceId": str(input, "instanceId"), "events": defaultTestEventPolicy()}, nil
		case "instance.save":
			id := operationID()
			f.knobs.saved[id] = input
			return map[string]any{"instanceId": id, "name": str(input, "name"), "config": input["config"], "revision": float64(1), "state": "stopped"}, nil
		}
		return nil, errors.New("本测试未实现节点动作 " + action)
	}
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: map[string]any{
		"nodeId": "node", "source": noBirth(cloneSourceDir), "target": noBirth(cloneTargetDir),
		"canonicalHostPath": cloneTargetDir, "entries": float64(3),
	}}}
	in := CloneInput{RequestID: operationID(), Name: "无出生信息", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted || final.ClonedInstanceID == "" {
		t.Fatal("canRemove=false 的回执应克隆成功", final)
	}
	if !strings.Contains(string(payload), `"birth":null`) {
		t.Fatal("发往节点的源身份证明必须显式携带 birth:null", string(payload))
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil || nr.Directories[0].Binding["canRemove"] != false {
		t.Fatal("canRemove=false 的目录绑定应原样落库", nr.Directories, err)
	}
}

// ---------- B3：同步步骤与收尾前崩溃恢复 ----------

func TestCloneRecoveryAfterCrash(t *testing.T) {
	ctx := t.Context()
	newIntentOp := func(t *testing.T, f cloneFixture, viewID string) operationRecord {
		t.Helper()
		op, err := f.s.readOperation(ctx, viewID)
		if err != nil {
			t.Fatal(err)
		}
		op.Steps[0].Status = opCompleted
		op.Steps[0].Message = "已核实目录克隆回执与新目录绑定"
		op.Steps[1].Status = opReview
		op.Steps[1].Message = "已写入原派发意图，尚未确认回执"
		op.Status = opRunning
		op.Message = "正在核对原操作回执"
		return op
	}
	t.Run("保存意图已落库未取得回执", func(t *testing.T) {
		f := newCloneFixture(t, false)
		in := CloneInput{RequestID: operationID(), Name: "意图中断", WorkDir: cloneTargetDir}
		view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
		if err != nil {
			t.Fatal(err)
		}
		op := newIntentOp(t, f, view.ID)
		if err := f.s.writeOperation(ctx, &op, false); err != nil {
			t.Fatal(err)
		}
		if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
			t.Fatal(err)
		}
		op, err = f.s.readOperation(ctx, view.ID)
		if err != nil || op.Status != opReview || op.Steps[1].Status != opReview {
			t.Fatal("未取得可信回执必须转待核查", op, err)
		}
		if !strings.Contains(op.Message, "不会重发") {
			t.Fatal(op.Message)
		}
		if len(f.knobs.saved) != 0 || f.knobs.submits != 0 {
			t.Fatal("恢复绝不重发节点动作", f.knobs.saved, f.knobs.submits)
		}
	})
	t.Run("已有保存回执补本地发布", func(t *testing.T) {
		f := newCloneFixture(t, false)
		in := CloneInput{RequestID: operationID(), Name: "发布中断", WorkDir: cloneTargetDir}
		view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
		if err != nil {
			t.Fatal(err)
		}
		op := newIntentOp(t, f, view.ID)
		nr := *op.CatalogRecord
		nr.RemoteID, nr.Revision, nr.WorkDir, nr.State = "remote-clone-1", 1, cloneTargetDir, "stopped"
		nr.Directories = []Directory{{Path: cloneTargetDir, Binding: cloneBinding(cloneTargetDir), Owned: true}}
		op.CatalogRecord = &nr
		op.RemoteID = "remote-clone-1"
		if err := f.s.writeOperation(ctx, &op, false); err != nil {
			t.Fatal(err)
		}
		if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
			t.Fatal(err)
		}
		op, err = f.s.readOperation(ctx, view.ID)
		if err != nil || op.Status != opCompleted {
			t.Fatal("补发布后应收尾完成", op, err)
		}
		if len(f.knobs.saved) != 0 || f.knobs.submits != 0 {
			t.Fatal("补发布不得重发 instance.save 或克隆", f.knobs.saved, f.knobs.submits)
		}
		published, err := f.s.load(ctx, view.ClonedInstanceID)
		if err != nil || published.RemoteID != "remote-clone-1" || published.WorkDir != cloneTargetDir {
			t.Fatal("新实例必须补发布", published, err)
		}
	})
	t.Run("全部确认后收尾前崩溃自动终态", func(t *testing.T) {
		f := newCloneFixture(t, false)
		in := CloneInput{RequestID: operationID(), Name: "收尾中断", WorkDir: cloneTargetDir}
		view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
		if err != nil {
			t.Fatal(err)
		}
		op, err := f.s.readOperation(ctx, view.ID)
		if err != nil {
			t.Fatal(err)
		}
		op.Steps[0].Status = opCompleted
		op.Steps[1].Status = opCompleted
		op.Status = opRunning
		op.Message = "正在核对原操作回执"
		if err := f.s.writeOperation(ctx, &op, false); err != nil {
			t.Fatal(err)
		}
		if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
			t.Fatal(err)
		}
		op, err = f.s.readOperation(ctx, view.ID)
		if err != nil || op.Status != opCompleted || !strings.Contains(op.Message, "实例克隆完成") {
			t.Fatal("收尾前崩溃必须自动补终态", op, err)
		}
		if err := f.s.ensureInstanceIdle(ctx, f.source.ID); err != nil {
			t.Fatal("源实例必须解锁", err)
		}
	})
}

// 发布提交后、confirmStep 前崩溃：重启恢复的补发布绝不能用版本 1 快照
// 覆写管理员并发保存的成员分配与到期配置；步骤 2 补确认，步骤 3 按版本比对识别修改。
func TestCloneRecoveryRepublishNeverOverwritesAdminChanges(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	f.knobs.events = customTestEventPolicy()
	eventsSaved := 0
	base := f.wire.call
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action == "instance.events.save" {
			eventsSaved++
		}
		return base(action, key, input)
	}
	in := CloneInput{RequestID: operationID(), Name: "发布中断恢复", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	// 构造崩溃现场：节点已确认保存且回执已落库，步骤 2 尚未确认。
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil {
		t.Fatal(err)
	}
	op.Steps[0].Status = opCompleted
	op.Steps[0].Message = "已核实目录克隆回执与新目录绑定"
	op.Steps[1].Status = opReview
	op.Steps[1].Message = "已写入原派发意图，尚未确认回执"
	op.Status = opRunning
	op.Message = "正在核对原操作回执"
	nr := *op.CatalogRecord
	nr.RemoteID, nr.Revision, nr.WorkDir, nr.State = "remote-clone-9", 1, cloneTargetDir, "stopped"
	nr.Directories = []Directory{{Path: cloneTargetDir, Binding: cloneBinding(cloneTargetDir), Owned: true}}
	op.CatalogRecord = &nr
	op.RemoteID = "remote-clone-9"
	if err := f.s.writeOperation(ctx, &op, false); err != nil {
		t.Fatal(err)
	}
	// 第一次发布已提交（版本 1 已落库），随后进程在 confirmStep 前崩溃。
	if err := f.s.clonePublish(ctx, &op, nr); err != nil {
		t.Fatal(err)
	}
	clonedID := op.ClonedInstanceID
	published, err := f.s.load(ctx, clonedID)
	if err != nil || published.Version != 1 || published.RemoteID != "remote-clone-9" {
		t.Fatal("首次发布应落库版本 1", published, err)
	}
	// 管理员并发保存：添加成员并设置到期，版本推进到 2。
	expiry := f.now.Add(72 * time.Hour).UTC()
	published.MemberIDs = []int64{7, 9}
	published.ExpiresAt = &expiry
	published.AutoDelete = true
	published.DeleteAfterDays = 30
	published.Version++
	if err := f.s.update(ctx, published); err != nil {
		t.Fatal(err)
	}
	// 重启恢复：补发布不得抹掉成员与到期，只补操作步骤确认。
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	kept, err := f.s.load(ctx, clonedID)
	if err != nil {
		t.Fatal(err)
	}
	if kept.Version != 2 || !slices.Equal(kept.MemberIDs, []int64{7, 9}) || kept.ExpiresAt == nil || *kept.ExpiresAt != expiry || !kept.AutoDelete || kept.DeleteAfterDays != 30 {
		t.Fatal("版本 1 快照不得覆写管理员的并发保存", kept)
	}
	op, err = f.s.readOperation(ctx, view.ID)
	if err != nil || op.Steps[1].Status != opCompleted {
		t.Fatal("恢复必须补确认步骤 2", op, err)
	}
	if len(f.knobs.saved) != 0 || f.knobs.submits != 0 {
		t.Fatal("补发布不得重发任何节点动作", f.knobs.saved, f.knobs.submits)
	}
	// 步骤 3 识别新实例已被修改：不派发事件同步，也不回写并发修改。
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err = f.s.readOperation(ctx, view.ID)
	if err != nil || op.Status != opCompleted || !strings.Contains(op.Message, "未自动同步事件策略") {
		t.Fatal("步骤 3 必须按版本比对识别修改并停止同步", op, err)
	}
	if eventsSaved != 0 {
		t.Fatal("新实例已被修改时不得派发事件同步")
	}
	kept, err = f.s.load(ctx, clonedID)
	if err != nil || kept.Version != 2 || !slices.Equal(kept.MemberIDs, []int64{7, 9}) {
		t.Fatal("事件同步收尾不得覆写并发修改", kept, err)
	}
}

// ---------- B4：保存与发布期间阻止外部发现抢注 ----------

type cloneDiscoveryGateway struct {
	Gateway
	mu     sync.Mutex
	listed []instancewire.Snapshot
}

func (g *cloneDiscoveryGateway) List(_ context.Context, _ string, _ string) ([]instancewire.Snapshot, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.listed), nil
}

func (g *cloneDiscoveryGateway) add(snap instancewire.Snapshot) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.listed = append(g.listed, snap)
}

func TestCloneSavePublishBlocksExternalDiscovery(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	discovery := &cloneDiscoveryGateway{Gateway: f.gateway}
	f.s.wire = discovery
	var remoteID string
	var discoveryDone chan struct{}
	base := f.wire.call
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		out, err := base(action, key, input)
		if action == "instance.save" && err == nil {
			remoteID = str(out, "instanceId")
			discovery.add(instancewire.Snapshot{ID: remoteID, Name: str(out, "name"), State: "stopped", Mode: "docker", Revision: 1,
				Config: map[string]any{"mode": "docker", "image": "game:1",
					"mounts": []any{map[string]any{"source": cloneTargetDir, "target": "/data"}}}})
			// 在保存成功到本地发布的窗口内并发刷新列表：修复后这次发现会等目录锁。
			done := make(chan struct{})
			discoveryDone = done
			go func() {
				defer close(done)
				_, _ = f.s.List(ctx, f.admin, ListQuery{})
			}()
			select {
			case <-done:
			case <-time.After(600 * time.Millisecond):
			}
		}
		return out, err
	}
	in := CloneInput{RequestID: operationID(), Name: "并发发现", WorkDir: cloneTargetDir}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	select {
	case <-discoveryDone:
	case <-time.After(3 * time.Second):
		t.Fatal("并发发现未按序完成")
	}
	records, err := f.s.all(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range records {
		if r.External {
			t.Fatal("新远端编号不得被抢注为外部实例", records)
		}
	}
	owned, err := f.s.lookup(ctx, "node", instancewire.Docker, remoteID)
	if err != nil || owned.ID != final.ClonedInstanceID {
		t.Fatal("远端编号应归属克隆的新实例", owned, err)
	}
}

// ---------- B5：事件同步前复核新实例 ----------

func TestCloneEventsSyncGuardsConcurrentMutation(t *testing.T) {
	ctx := t.Context()
	runToStep1 := func(t *testing.T, f cloneFixture, viewID string) {
		t.Helper()
		for range 12 {
			if err := f.s.advanceOperation(ctx, viewID, f.source.ID); err != nil {
				t.Fatal(err)
			}
			op, err := f.s.readOperation(ctx, viewID)
			if err != nil {
				t.Fatal(err)
			}
			if len(op.Steps) > 1 && op.Steps[1].Status == opCompleted {
				return
			}
		}
		t.Fatal("未能推进到实例保存完成")
	}
	t.Run("新实例已修改", func(t *testing.T) {
		f := newCloneFixture(t, false)
		f.knobs.events = customTestEventPolicy()
		eventsSaved := 0
		base := f.wire.call
		f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
			if action == "instance.events.save" {
				eventsSaved++
			}
			return base(action, key, input)
		}
		f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
		view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "并发修改", WorkDir: cloneTargetDir})
		if err != nil {
			t.Fatal(err)
		}
		runToStep1(t, f, view.ID)
		// 步骤 3 派发前用户保存了新实例：版本漂移必须停止同步。
		published, err := f.s.load(ctx, view.ClonedInstanceID)
		if err != nil {
			t.Fatal(err)
		}
		published.Version++
		if err := f.s.update(ctx, published); err != nil {
			t.Fatal(err)
		}
		final := f.drive(t, ctx, view.ID, 8)
		if final.Status != opCompleted || !strings.Contains(final.Message, "未自动同步事件策略") {
			t.Fatal(final)
		}
		if eventsSaved != 0 {
			t.Fatal("版本已变化时不得派发事件同步")
		}
		kept, err := f.s.load(ctx, view.ClonedInstanceID)
		if err != nil || kept.Version != published.Version {
			t.Fatal("并发修改不得被克隆覆盖", kept, err)
		}
	})
	t.Run("原操作账号权限已变化", func(t *testing.T) {
		f := newCloneFixture(t, false)
		f.knobs.events = customTestEventPolicy()
		eventsSaved := 0
		base := f.wire.call
		f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
			if action == "instance.events.save" {
				eventsSaved++
			}
			return base(action, key, input)
		}
		f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
		view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "会话失效", WorkDir: cloneTargetDir})
		if err != nil {
			t.Fatal(err)
		}
		runToStep1(t, f, view.ID)
		// 模拟原会话/账号已不可用：派发复核必须失败且不动新实例。
		op, err := f.s.readOperation(ctx, view.ID)
		if err != nil {
			t.Fatal(err)
		}
		op.ActorRole = "user"
		if err := f.s.writeOperation(ctx, &op, false); err != nil {
			t.Fatal(err)
		}
		final := f.drive(t, ctx, view.ID, 8)
		if final.Status != opCompleted || !strings.Contains(final.Message, "未自动同步事件策略") {
			t.Fatal(final)
		}
		if eventsSaved != 0 {
			t.Fatal("原会话失效时不得派发事件同步")
		}
		kept, err := f.s.load(ctx, view.ClonedInstanceID)
		if err != nil || kept.Version != 1 {
			t.Fatal("新实例必须保持完整", kept, err)
		}
	})
}

// ---------- B5：步骤 3 双锁升序，消除与批删预览的 AB-BA 死锁 ----------

// 新实例编号字典序小于源实例时的并发场景：克隆步骤 3 与同时包含源/新两实例的
// 批删预览交叉运行。旧实现持源锁再锁新实例，预览按升序先锁新实例，会形成 AB-BA 死锁；
// 修复后两者都按编号升序加锁，必须零死锁、零竞态、安全完成（-race 下执行）。
const (
	cloneSmallInstanceID = "00000000-1111-4111-8111-111111111111"
	cloneLargeInstanceID = "ffffffff-1111-4111-8111-111111111111"
)

// cloneAtEventsStep 把克隆推进到「事件同步待派发」并强制新实例使用小编号。
func cloneAtEventsStep(t *testing.T, f cloneFixture, ctx context.Context) string {
	t.Helper()
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "并发克隆", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil {
		t.Fatal(err)
	}
	nr := *op.CatalogRecord
	nr.ID = cloneSmallInstanceID
	op.CatalogRecord = &nr
	op.ClonedInstanceID = cloneSmallInstanceID
	if err := f.s.writeOperation(ctx, &op, false); err != nil {
		t.Fatal(err)
	}
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	if final := f.drive(t, ctx, view.ID, 2); final.Status == opCompleted || final.Status == opFailed {
		t.Fatal("克隆不应提前终态", final)
	}
	op, err = f.s.readOperation(ctx, view.ID)
	if err != nil || len(op.Steps) != 3 || op.Steps[1].Status != opCompleted || op.Steps[2].Status != opPending {
		t.Fatal("应推进到事件同步待派发", op, err)
	}
	if _, err := f.s.load(ctx, cloneSmallInstanceID); err != nil {
		t.Fatal("新实例应已发布", err)
	}
	return view.ID
}

// waitForLockContended 等待指定键的实例锁出现第二个等待者（调用方 + 被测 goroutine）。
func waitForLockContended(t *testing.T, s *Service, key string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s.lockMu.Lock()
		refs := 0
		if l := s.locks[key]; l != nil {
			refs = l.refs
		}
		s.lockMu.Unlock()
		if refs >= 2 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("被测路径未停到 %s 的实例锁上", key)
}

// 双锁到手后重新核对：操作在锁窗口内被并发收尾时，步骤 3 绝不再派发事件同步或覆写终态。
func TestCloneEventsStepRechecksOperationAfterLocks(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	// 源实例换成大字典序编号（连远端编号一起换，避免唯一索引冲突）。
	f.source.ID, f.source.RemoteID = cloneLargeInstanceID, operationID()
	f.wire.snap.ID = f.source.RemoteID
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	f.knobs.events = customTestEventPolicy()
	eventsSaved := 0
	base := f.wire.call
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action == "instance.events.save" {
			eventsSaved++
		}
		return base(action, key, input)
	}
	viewID := cloneAtEventsStep(t, f, ctx)
	// 占住小编号的新实例锁：步骤 3 按升序会先停在这里，且此时已释放源锁。
	unlockCloned := f.s.lock(cloneSmallInstanceID)
	advanceDone := make(chan error, 1)
	go func() { advanceDone <- f.s.advanceOperation(ctx, viewID, f.source.ID) }()
	waitForLockContended(t, f.s, cloneSmallInstanceID)
	// 并发收尾抢先把操作推到终态（模拟另一调度路径在锁窗口内完成收尾）。
	op, err := f.s.readOperation(ctx, viewID)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.endClone(ctx, &op, opCompleted, "并发收尾抢先完成"); err != nil {
		t.Fatal(err)
	}
	unlockCloned()
	if err := <-advanceDone; err != nil {
		t.Fatal("被并发收尾的步骤 3 应安全返回", err)
	}
	op, err = f.s.readOperation(ctx, viewID)
	if err != nil || op.Status != opCompleted || op.Message != "并发收尾抢先完成" {
		t.Fatal("并发收尾的终态不得被步骤 3 覆盖", op, err)
	}
	if eventsSaved != 0 {
		t.Fatal("被并发收尾的克隆绝不再派发事件同步")
	}
}

func TestCloneEventsStepAndBatchPreviewLockInAscendingOrder(t *testing.T) {
	for _, round := range []struct {
		name       string
		previews   int
		cloneFirst bool
	}{
		{"预览与克隆同时抢锁", 2, false},
		{"克隆先持双锁预览排队", 2, true},
	} {
		t.Run(round.name, func(t *testing.T) {
			f := newCloneFixture(t, false)
			ctx := t.Context()
			// 源实例换成大字典序编号（连远端编号一起换，避免唯一索引冲突）。
			f.source.ID, f.source.RemoteID = cloneLargeInstanceID, operationID()
			f.wire.snap.ID = f.source.RemoteID
			if err := f.s.put(ctx, f.source); err != nil {
				t.Fatal(err)
			}
			f.knobs.events = customTestEventPolicy()
			viewID := cloneAtEventsStep(t, f, ctx)
			eventsSaved := 0
			base := f.wire.call
			eventsEntered := make(chan struct{})
			releaseEvents := make(chan struct{})
			f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
				if action == "instance.events.save" {
					eventsSaved++
					select {
					case <-eventsEntered:
					default:
						close(eventsEntered)
					}
					<-releaseEvents
				}
				return base(action, key, input)
			}
			previewErrs := make(chan error, round.previews)
			var previews sync.WaitGroup
			launchPreviews := func(start <-chan struct{}) {
				for range round.previews {
					previews.Go(func() {
						if start != nil {
							<-start
						}
						_, err := f.s.PreviewDeleteBatch(ctx, f.admin, DeleteBatchPreviewInput{
							InstanceIDs: []string{cloneLargeInstanceID, cloneSmallInstanceID},
							Thorough:    ptrBool(false),
						})
						previewErrs <- err
					})
				}
			}
			advanceDone := make(chan error, 1)
			launchAdvance := func(start <-chan struct{}) {
				go func() {
					if start != nil {
						<-start
					}
					advanceDone <- f.s.advanceOperation(ctx, viewID, f.source.ID)
				}()
			}
			var start chan struct{}
			if round.cloneFirst {
				launchAdvance(nil)
			} else {
				start = make(chan struct{})
				launchAdvance(start)
				launchPreviews(start)
				close(start)
			}
			// 克隆步骤 3 进入事件同步（已持双锁或正在抢锁）后再放行预览。
			select {
			case <-eventsEntered:
			case <-time.After(5 * time.Second):
				t.Fatal("克隆步骤 3 未进入事件同步")
			}
			if round.cloneFirst {
				launchPreviews(nil)
			}
			time.Sleep(100 * time.Millisecond)
			close(releaseEvents)
			var advanceFailure error
			done := make(chan struct{})
			go func() {
				defer close(done)
				previews.Wait()
				if err := <-advanceDone; err != nil {
					advanceFailure = err
				}
			}()
			select {
			case <-done:
			case <-time.After(30 * time.Second):
				t.Fatal("克隆步骤 3 与批删预览并发执行疑似死锁")
			}
			if advanceFailure != nil {
				t.Fatal(advanceFailure)
			}
			for range round.previews {
				if err := <-previewErrs; err != nil {
					t.Fatal("批删预览应安全返回（源实例含在途克隆只会阻塞该项）", err)
				}
			}
			op, err := f.s.readOperation(ctx, viewID)
			if err != nil || op.Status != opCompleted || !strings.Contains(op.Message, "事件策略已同步") {
				t.Fatal("并发交叉后克隆应安全完成", op, err)
			}
			if eventsSaved != 1 {
				t.Fatal("事件同步应恰好派发一次", eventsSaved)
			}
		})
	}
}

// ---------- B6：端口池模板变量与 Ports.Digest ----------

func TestCloneNativeReplansCommandVariablesAndDigest(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	template := "java -jar server.jar --port {gsm_port25565_tcp}"
	f.source.Ports = &ports.Saved{
		Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}, Variables: []string{"{gsm_port25565_tcp}"}}},
		Template:    &template,
	}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	// 源节点快照是已展开的旧命令。
	f.wire.snap.Config = map[string]any{"mode": "pty", "program": "java",
		"args": []any{"-jar", "server.jar", "--port", "30000"}, "cwd": cloneSourceDir}
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "变量克隆", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	config := savedConfigOf(f.knobs)
	args, _ := config["args"].([]any)
	if len(args) != 4 || args[3] == "30000" {
		t.Fatal("新实例启动参数必须换成新分配端口", args)
	}
	newPort, err := strconv.Atoi(args[3].(string))
	if err != nil || newPort < 30001 || newPort > 30005 {
		t.Fatal("新端口必须来自端口池", args)
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil || nr.Ports == nil || len(nr.Ports.Assignments) != 1 || nr.Ports.Assignments[0].Port != newPort {
		t.Fatal("新实例端口分配缺失", nr, err)
	}
	if !slices.Contains(nr.Ports.Assignments[0].Variables, "{gsm_port25565_tcp}") || nr.Ports.Digest == "" {
		t.Fatal("新实例必须保留模板变量且写入摘要", nr.Ports)
	}
	if digest, e := catalogConfigDigest(nr.Mode, config); e != nil || digest != nr.Ports.Digest {
		t.Fatal("Ports.Digest 必须与最终配置一致", nr.Ports.Digest, e)
	}
	if viewConfig := portConfigView(nr, config); str(viewConfig, "startCommand") != template {
		t.Fatal("详情读回应还原模板变量", viewConfig)
	}
	snapshot, err := f.s.db.PortSnapshot(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	if claims := snapshot.Claims[30000]; len(claims) != 1 || claims[0].ID != f.source.ID {
		t.Fatal("源端口不得被克隆占用", snapshot.Claims[30000])
	}
	if claims := snapshot.Claims[newPort]; !slices.ContainsFunc(claims, func(c store.PortClaim) bool { return c.ID == nr.ID && c.Status == "assigned" }) {
		t.Fatal("新端口应发布给新实例", claims)
	}
}

func TestCloneDockerCommandOnlyVariableReplans(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	template := "--port {gsm_port25565_tcp}"
	f.source.Ports = &ports.Saved{
		Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}, Variables: []string{"{gsm_port25565_tcp}"}}},
		Template:    &template,
	}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	// 仅启动命令含变量、没有 Docker 端口映射的源实例。
	f.wire.snap = instancewire.Snapshot{ID: f.source.RemoteID, Name: "实例", Mode: "docker", Revision: 1, State: "stopped",
		Config: map[string]any{"mode": "docker", "image": "game:1", "networkMode": "bridge",
			"args":   []any{"--port", "30000"},
			"mounts": []any{map[string]any{"source": cloneSourceDir, "target": "/data"}}}}
	attachSourcePortsDigest(t, f, f.wire.snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "命令变量克隆", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	final := f.drive(t, ctx, view.ID, 10)
	if final.Status != opCompleted {
		t.Fatal(final)
	}
	config := savedConfigOf(f.knobs)
	args, _ := config["args"].([]any)
	if len(args) != 2 || args[1] == "30000" {
		t.Fatal("仅命令变量的新实例参数也必须重排", args)
	}
	newPort, err := strconv.Atoi(args[1].(string))
	if err != nil || newPort < 30001 || newPort > 30005 {
		t.Fatal("命令变量端口必须重新分配", args)
	}
	nr, err := f.s.load(ctx, final.ClonedInstanceID)
	if err != nil || nr.Ports == nil || nr.Ports.Digest == "" || len(nr.Ports.Assignments) != 1 || nr.Ports.Assignments[0].Port != newPort {
		t.Fatal("新实例必须预占命令变量端口并写入摘要", nr, err)
	}
	if claims := snapshotClaimsOf(t, f, 30000); len(claims) != 1 || claims[0].ID != f.source.ID {
		t.Fatal("源端口不得被克隆占用", claims)
	}
}

func snapshotClaimsOf(t *testing.T, f cloneFixture, port int) []store.PortClaim {
	t.Helper()
	snapshot, err := f.s.db.PortSnapshot(t.Context(), "node")
	if err != nil {
		t.Fatal(err)
	}
	return snapshot.Claims[port]
}

// ---------- B7：幂等重放绑定源实例 ----------

func TestCloneReplayRejectsCrossSourceSameRequest(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	other := f.source
	other.ID, other.RemoteID = operationID(), operationID()
	if err := f.s.put(ctx, other); err != nil {
		t.Fatal(err)
	}
	in := CloneInput{RequestID: operationID(), Name: "克隆", WorkDir: cloneTargetDir}
	first, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Clone(ctx, f.admin, other.ID, in); !errors.Is(err, ErrConflict) {
		t.Fatal("同请求号换源实例必须返回冲突", err)
	}
	if ops, err := f.s.operations(ctx, other.ID, true); err != nil || len(ops) != 0 {
		t.Fatal("冲突的源实例不得留下操作", ops, err)
	}
	replay, err := f.s.Clone(ctx, f.admin, f.source.ID, in)
	if err != nil || replay.ID != first.ID || replay.Status != first.Status {
		t.Fatal("同源重放仍应返回原回执", replay, err)
	}
}

// ---------- B8：提交回执丢失后恢复任务编号并支持取消 ----------

func TestCloneRecoveredTaskIDEnablesCancel(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	f.wire.snap = dockerSourceSnapshot(f.source.RemoteID)
	attachSourcePortsDigest(t, f, f.wire.snap)
	var submitKey string
	f.knobs.submitExtra = func(action, key string, input map[string]any) (string, error) {
		submitKey = key
		return "", status.Error(codes.Unavailable, "connection lost before receipt")
	}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "恢复取消", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil || op.Steps[0].TaskID != "" || op.view(f.admin).CanCancel {
		t.Fatal("回执丢失时没有任务编号也不可取消", op, err)
	}
	// 重启恢复：按原提交编号查到运行中的原任务。
	f.knobs.submitExtra = nil
	f.wire.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if key != submitKey || id != "" {
			t.Fatal("只按原提交编号查询", key, id)
		}
		return instancewire.TaskResult{State: "running", TaskID: "clone-task-9"}, nil
	}
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err = f.s.readOperation(ctx, view.ID)
	if err != nil || op.Steps[0].TaskID != "clone-task-9" {
		t.Fatal("恢复到的任务编号必须持久化", op.Steps[0], err)
	}
	if !op.view(f.admin).CanCancel {
		t.Fatal("恢复任务编号后应可协作取消")
	}
	f.knobs.cancel = func(action, key, id string) (instancewire.TaskResult, error) {
		if id != "clone-task-9" {
			t.Fatal("必须按恢复的任务编号取消", id)
		}
		return instancewire.TaskResult{State: "failed", Cancelled: true, TaskID: id}, nil
	}
	out, err := f.s.CancelCloneOperation(ctx, f.admin, view.ID)
	if err != nil || out.Status != opFailed || !strings.Contains(out.Message, "取消") {
		t.Fatal(out, err)
	}
	assertClonePortsReleased(t, f)
}

// ---------- B10：源工作目录漂移与端口摘要复核 ----------

func TestCloneRejectsDriftedSourceMount(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.WorkDir = "/srv/instances/old"
	f.source.Directories = []Directory{{Path: f.source.WorkDir, Binding: cloneBinding(f.source.WorkDir), Owned: true}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	// 节点已把 Docker 主挂载改到新目录、面板尚未刷新：旧目录不得被当作克隆源，
	// 否则克隆复制旧目录而新实例把新目录当外部挂载保留，克隆与源实例共写同一目录。
	f.wire.snap = instancewire.Snapshot{ID: f.source.RemoteID, Name: "实例", Mode: "docker", Revision: 6, State: "stopped",
		Config: map[string]any{"mode": "docker", "image": "game:1", "networkMode": "bridge",
			"mounts": []any{map[string]any{"source": "/srv/instances/new", "target": "/data"}}}}
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "漂移克隆", WorkDir: cloneTargetDir, DirectoryView: "host"}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "不一致") {
		t.Fatal("节点侧主挂载漂移必须拒绝克隆", err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("拒绝时不得派发任何克隆", f.knobs.submits)
	}
}

func TestCloneDispatchAbortsOnSourceConfigDrift(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	f.source.Ports = &ports.Saved{Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}}}}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	seedSourcePortClaim(t, f)
	if _, _, _, err := f.s.db.SetPortPool(ctx, "node", ports.Pool{TCP: []ports.Range{{Start: 30000, End: 30005}}}); err != nil {
		t.Fatal(err)
	}
	snap := dockerSourceSnapshot(f.source.RemoteID)
	f.wire.snap = snap
	attachSourcePortsDigest(t, f, snap)
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "派发漂移", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	// 派发前节点把主挂载改走（Revision 同步变化）：必须放弃未派发的克隆并释放预占端口。
	drifted := snap
	drifted.Revision = 8
	drifted.Config = map[string]any{"mode": "docker", "image": "game:1", "networkMode": "bridge",
		"mounts": []any{map[string]any{"source": "/srv/instances/new", "target": "/data"}}}
	f.wire.snap = drifted
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil || op.Status != opFailed || !strings.Contains(op.Message, "不再克隆") {
		t.Fatal("派发前源配置漂移必须收口失败", op, err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("漂移后不得提交目录克隆", f.knobs.submits)
	}
	assertClonePortsReleased(t, f)
}

func TestCloneDispatchAbortsOnSourceRevisionBump(t *testing.T) {
	f := newCloneFixture(t, true)
	ctx := t.Context()
	f.source.ID, f.source.Provider, f.source.Mode = operationID(), instancewire.Docker, "docker"
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	snap := dockerSourceSnapshot(f.source.RemoteID)
	f.wire.snap = snap
	f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
	view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "修订漂移", WorkDir: cloneTargetDir})
	if err != nil {
		t.Fatal(err)
	}
	// 挂载未变但节点配置修订已前进：规划与派发之间源配置被改过，同样放弃克隆。
	f.wire.snap = snap
	f.wire.snap.Revision = 9
	if err := f.s.advanceOperation(ctx, view.ID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, view.ID)
	if err != nil || op.Status != opFailed || !strings.Contains(op.Message, "不再克隆") {
		t.Fatal("派发前 Revision 前进必须放弃克隆", op, err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("漂移后不得提交目录克隆", f.knobs.submits)
	}
}

// ---------- B11：端口摘要不符时拒绝套用旧模板 ----------

func TestCloneRejectsStalePortsDigestBeforeReplan(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	template := "java -jar server.jar --port {gsm_port25565_tcp}"
	// 面板登记的摘要对应旧启动参数；节点已把参数改为 30001 而面板尚未刷新。
	f.wire.snap.Config = map[string]any{"mode": "pty", "program": "java",
		"args": []any{"-jar", "server.jar", "--port", "30001"}, "cwd": cloneSourceDir}
	staleConfig := map[string]any{"mode": "pty", "program": "java",
		"args": []any{"-jar", "server.jar", "--port", "30000"}, "cwd": cloneSourceDir}
	staleDigest, err := catalogConfigDigest("pty", staleConfig)
	if err != nil {
		t.Fatal(err)
	}
	f.source.Ports = &ports.Saved{
		Assignments: []ports.Assignment{{Port: 30000, Protocols: []string{"tcp"}, Variables: []string{"{gsm_port25565_tcp}"}}},
		Template:    &template, Digest: staleDigest,
	}
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "旧摘要克隆", WorkDir: cloneTargetDir}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "重新保存源实例配置") {
		t.Fatal("端口摘要与节点当前配置不符必须拒绝重排", err)
	}
	// 摘要缺失（旧记录无法核实）同样拒绝，绝不用旧模板覆盖当前启动参数。
	f.source.Ports.Digest = ""
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "缺摘要克隆", WorkDir: cloneTargetDir}); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "重新保存源实例配置") {
		t.Fatal("缺少端口摘要时不得套用旧模板", err)
	}
	if f.knobs.submits != 0 {
		t.Fatal("拒绝时不得派发任何克隆", f.knobs.submits)
	}
}

// ---------- B12：已归档游戏预设禁止克隆出新绑定 ----------

func TestCloneRejectsArchivedGamePreset(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	presets := gamepresets.New(f.s.db)
	preset, _, err := presets.Create(ctx, f.admin.User.ID, gamepresets.CreateInput{
		RequestID: operationID(),
		Definition: gamepresets.Definition{TypeName: "游戏", DisplayName: "本地预设", Version: "1",
			Files: []gamepresets.FileDefinition{{ID: "file", Path: "server.properties", Parser: gamepresets.ParserProperties}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	f.source.GamePresetID = preset.ID
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	// 规划仍可用时先取得派发意图；随后归档预设。
	op, caps, err := f.s.planClone(ctx, f.admin, f.source, CloneInput{RequestID: operationID(), Name: "预设克隆", WorkDir: cloneTargetDir}, "digest-preset", f.source.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := presets.Archive(ctx, preset.ID, gamepresets.ArchiveInput{ExpectedRevision: 1}); err != nil {
		t.Fatal(err)
	}
	// 受理前绑定校验：已归档预设不得再克隆出新引用。
	if _, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "预设克隆二", WorkDir: cloneTargetDir}); !errors.Is(err, gamepresets.ErrArchived) {
		t.Fatal("已归档预设必须在受理前拒绝克隆", err)
	}
	// 规划与受理之间归档：预留事务内的活动预设复核同样拦截。
	if _, err := f.s.acceptClone(ctx, f.admin, &op, caps); !errors.Is(err, store.ErrGamePresetConflict) {
		t.Fatal("受理事务必须复核预设仍活动", err)
	}
	if ops, err := f.s.operations(ctx, f.source.ID, true); err != nil || len(ops) != 0 {
		t.Fatal("被拒的克隆不得留下操作", ops, err)
	}
}

// ---------- B13：原号查证与规划中的克隆共用请求锁 ----------

func TestCloneOperationQueryWaitsForPlanningClone(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	requestID := operationID()
	planning := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	call := f.wire.call
	f.wire.call = func(action, key string, input map[string]any) (map[string]any, error) {
		// 事件策略读取发生在规划收尾：在这里挂起即代表克隆正在预检且持有请求号锁。
		if action == "instance.events.get" {
			once.Do(func() { close(planning) })
			<-release
		}
		return call(action, key, input)
	}
	cloneDone := make(chan error, 1)
	go func() {
		_, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: requestID, Name: "交错克隆", WorkDir: cloneTargetDir})
		cloneDone <- err
	}()
	<-planning
	verified := make(chan error, 1)
	viewCh := make(chan OperationView, 1)
	go func() {
		view, err := f.s.Operation(ctx, f.admin, requestID)
		verified <- err
		viewCh <- view
	}()
	// 操作尚未入库：查证绝不能在规划结束前返回，否则这里只会得到 404，
	// 跨标签同步会把共享待查记录误清空。
	select {
	case err := <-verified:
		t.Fatal("规划中的克隆必须挡住原号查证", err)
	case <-time.After(300 * time.Millisecond):
	}
	close(release)
	if err := <-cloneDone; err != nil {
		t.Fatal(err)
	}
	// 查证与克隆受理并发返回：先收查证错误，再核对回执内容。
	if err := <-verified; err != nil {
		t.Fatal("入库后查证不应失败", err)
	}
	select {
	case view := <-viewCh:
		if view.ID != requestID || view.Action != "clone" || view.InstanceID != f.source.ID {
			t.Fatal("入库后查证应返回原克隆操作", view)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("查证未在克隆受理后返回")
	}
}

// ---------- B3：源实例编号与请求锁键同形绝不自锁 ----------

// 源实例 ID 恰好等于「clone:+本次请求号」时，旧实现先取请求锁再取同键实例锁，
// 同一 goroutine 会在第二把锁上永久自锁并阻塞同号 GET。请求锁已迁入与实例锁表
// 完全隔离的 cloneReqLock：这里用带超时的整链路克隆证明任何源 ID 字符串都不会死锁。
func TestCloneSourceIDCollidingWithRequestLockKeyDoesNotDeadlock(t *testing.T) {
	f := newCloneFixture(t, false)
	ctx := t.Context()
	requestID := operationID()
	// 源实例编号与请求锁键同形；连远端编号一起换，避免唯一索引冲突。
	f.source.ID = "clone:" + requestID
	f.source.RemoteID = operationID()
	f.wire.snap.ID = f.source.RemoteID
	if err := f.s.put(ctx, f.source); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: requestID, Name: "同形编号克隆", WorkDir: cloneTargetDir})
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal("同形编号的克隆不应失败", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("源实例编号等于 clone:+请求号 时 Clone 自锁死锁")
	}
	// 同号原号查证也不得被残留锁阻塞：请求锁已随 Clone 受理释放。
	viewCh := make(chan OperationView, 1)
	go func() {
		view, err := f.s.Operation(ctx, f.admin, requestID)
		if err != nil {
			t.Error("受理后的原号查证不应失败", err)
		}
		viewCh <- view
	}()
	select {
	case view := <-viewCh:
		if view.ID != requestID || view.Action != "clone" {
			t.Fatal("原号查证应返回原克隆操作", view)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("同形编号下原号查证被阻塞")
	}
	// 实例锁表可正常获取同键实例锁：锁未泄漏在请求锁键上。
	unlock := f.s.lock(f.source.ID)
	unlock()
}

func TestCloneMinecraftSaveCatalog(t *testing.T) {
	for _, scenario := range []string{"include", "exclude", "noLibrary", "noManifest"} {
		t.Run(scenario, func(t *testing.T) {
			exclude := scenario == "exclude"
			ctx := t.Context()
			f := newCloneFixture(t, false)
			f.source.GamePresetID = "builtin:minecraft-java"
			f.source.Directories = []Directory{{Path: cloneSourceDir, Binding: cloneBinding(cloneSourceDir), Owned: true}}
			if err := f.s.update(ctx, f.source); err != nil {
				t.Fatal(err)
			}
			lib := operationID()
			save := store.SaveOp{
				SaveView:   store.SaveView{ID: operationID(), RequestID: operationID(), SaveID: operationID(), Kind: "backup", Status: "queued", Revision: 1},
				InstanceID: f.source.ID, Library: lib, Edition: "java",
				Scope: fileScope{binding: cloneBinding(cloneSourceDir)}.version(f.source.ID),
			}
			if scenario != "noLibrary" {
				if err := f.s.db.AddSaveOp(ctx, save); err != nil {
					t.Fatal(err)
				}
				save.Status = "succeeded"
				item := &store.MCSave{ID: save.SaveID, Source: "manual", Name: "原备份", Level: "world", Layout: "single"}
				if scenario == "noManifest" {
					item = nil
					save.Status = "failed"
				}
				if err := f.s.db.CommitSave(ctx, save, item, "", false); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "noLibrary" || scenario == "noManifest" {
				lib = ""
			}
			call := f.wire.call
			targetLib := lib
			f.wire.call = func(action, key string, in map[string]any) (map[string]any, error) {
				switch action {
				case "file.instanceCapabilities":
					return map[string]any{"version": float64(1), "os": "linux", "generation": cloneGeneration, "nodeId": "node"}, nil
				case instancewire.SaveAction:
					if in["operation"] != "inspect" {
						t.Fatal(in)
					}
					id := lib
					if in["scope"].(map[string]any)["hostPath"] == cloneTargetDir {
						id = targetLib
						if exclude {
							id = ""
						}
					}
					return map[string]any{"library": map[string]any{"exists": id != "", "libraryId": id, "edition": "java"}}, nil
				}
				return call(action, key, in)
			}
			g := f.gateway.(cleanupGateway)
			g.get = func(_ context.Context, _, _, id string) (instancewire.Snapshot, error) {
				if saved := f.knobs.saved[id]; saved != nil {
					return instancewire.Snapshot{ID: id, Config: saved.(map[string]any)["config"].(map[string]any)}, nil
				}
				return f.wire.snap, nil
			}
			f.s.wire = g
			f.knobs.taskStates = []instancewire.TaskResult{{State: "succeeded", TaskID: "clone-task-1", Result: cloneReceipt(cloneTargetDir)}}
			view, err := f.s.Clone(ctx, f.admin, f.source.ID, CloneInput{RequestID: operationID(), Name: "副本", WorkDir: cloneTargetDir, ExcludeMinecraftSaves: &exclude})
			if err != nil {
				t.Fatal(err)
			}
			final := f.drive(t, ctx, view.ID, 8)
			if final.Status != opCompleted {
				t.Fatal(final)
			}
			id := final.ClonedInstanceID
			list := func(id string) []store.MCSave {
				t.Helper()
				out, err := f.s.SaveCatalog(ctx, f.admin, id, "", "", SaveInput{})
				if err != nil {
					t.Fatal(err)
				}
				return out.(map[string]any)["items"].([]store.MCSave)
			}
			items := list(id)
			if exclude || lib == "" {
				if len(items) != 0 {
					t.Fatal(items)
				}
				return
			}
			if len(items) != 1 || items[0].ID != save.SaveID {
				t.Fatal(items)
			}
			if _, err := f.s.SaveCatalog(ctx, f.admin, id, save.SaveID, "update", SaveInput{Name: "副本备份", Version: items[0].Version}); err != nil {
				t.Fatal(err)
			}
			// 重放发布不得覆盖副本已经修改的条目。
			op, err := f.s.readOperation(ctx, view.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := f.s.clonePublish(ctx, &op, *op.CatalogRecord); err != nil {
				t.Fatal(err)
			}
			if list(id)[0].Name != "副本备份" || list(f.source.ID)[0].Name != "原备份" {
				t.Fatal("副本修改影响源库")
			}
			targetLib = operationID()
			if _, err := f.s.SaveCatalog(ctx, f.admin, id, "", "", SaveInput{}); !errors.Is(err, ErrConflict) {
				t.Fatal("篡改库编号后应冲突", err)
			}
		})
	}
}
