package instancewire

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

const instanceID = "11111111-1111-4111-8111-111111111111"
const runID = "22222222-2222-4222-8222-222222222222"

func data(t *testing.T, text string) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatal(err)
	}
	return out
}
func fields(t *testing.T, text string) *structpb.Struct {
	t.Helper()
	out, err := structpb.NewStruct(data(t, text))
	if err != nil {
		t.Fatal(err)
	}
	return out
}

type pluginStub func(*pb.InvokeRequest) (*pb.InvokeReply, error)

func (stub pluginStub) Invoke(_ context.Context, req *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return stub(req)
}

type tasksStub struct {
	pb.TaskServiceClient
	get    func(*pb.GetTaskRequest) (*pb.TaskStatus, error)
	cancel func(*pb.CancelTaskRequest) (*pb.TaskStatus, error)
}

func (stub tasksStub) GetTask(_ context.Context, req *pb.GetTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return stub.get(req)
}

func (stub tasksStub) CancelTask(_ context.Context, req *pb.CancelTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return stub.cancel(req)
}

type nodeStub struct {
	pb.NodeServiceClient
	caps []*pb.Capability
}

func (stub nodeStub) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: stub.caps}, nil
}

type inventoryStub struct {
	pb.PluginManagementServiceClient
	inventory *pb.PluginInventory
}

func (stub inventoryStub) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return stub.inventory, nil
}

func local(c *agentclient.Client) *Service {
	return New(func(_ context.Context, node string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: node}, c)
	})
}

func TestTaskSubmissionAndRecovery(t *testing.T) {
	ctx := context.Background()
	client := &agentclient.Client{
		Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			if req.GetRequestId() != "original" {
				t.Fatal(req)
			}
			switch req.GetAction() {
			case boundSubmit:
				if req.GetPluginId() != Files || !req.GetInput().GetFields()["confirm"].GetBoolValue() {
					t.Fatal(req)
				}
				return &pb.InvokeReply{RequestId: "original", Output: fields(t, `{"taskId":"clean"}`)}, nil
			case "instance.start":
				return &pb.InvokeReply{RequestId: "original", Output: fields(t, `{"taskId":"fake"}`), Task: &pb.TaskStatus{TaskId: "start", PluginId: Docker, RequestId: "original", Action: "instance.start"}}, nil
			default:
				t.Fatal(req)
				return nil, nil
			}
		}),
		Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			if req.GetTaskId() == "wrong" {
				return &pb.TaskStatus{TaskId: "clean", Action: boundTask, PluginId: Files, RequestId: "original"}, nil
			}
			key := req.GetSubmissionKey()
			if key.GetAction() != boundTask || key.GetPluginId() != Files || key.GetRequestId() != "original" {
				t.Fatal(req)
			}
			return &pb.TaskStatus{TaskId: "clean", Action: boundTask, PluginId: Files, RequestId: "original", State: pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, Output: fields(t, `{"removed":2}`)}, nil
		}},
	}
	s := local(client)
	if id, err := s.Submit(ctx, "n", Files, boundSubmit, "original", map[string]any{"confirm": true}); id != "clean" || err != nil {
		t.Fatal(id, err)
	}
	if id, err := s.Submit(ctx, "n", Docker, "instance.start", "original", nil); id != "start" || err != nil {
		t.Fatal(id, err)
	}
	got, err := s.Task(ctx, "n", Files, boundSubmit, "original", "")
	if err != nil || got.TaskID != "clean" || got.State != "unknown" || got.Message == "" || got.Result["removed"] != float64(2) {
		t.Fatal(got, err)
	}
	if _, err := s.Task(ctx, "n", Files, boundTask, "original", "wrong"); err == nil || DefiniteRejection(err) {
		t.Fatal(err)
	}
	if _, err := s.Call(ctx, "n", Docker, "instance.start", "original", nil); err == nil || DefiniteRejection(err) {
		t.Fatal(err)
	}
}

func TestSlowReceiptDoesNotHoldSameNodeLock(t *testing.T) {
	var nodeLock sync.Mutex
	entered := make(chan struct{})
	release := make(chan struct{})
	var workers sync.WaitGroup
	defer func() { close(release); workers.Wait() }()
	client := &agentclient.Client{
		Tasks: tasksStub{get: func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
			close(entered)
			<-release
			return &pb.TaskStatus{TaskId: "original", PluginId: Native, Action: "instance.kill", RequestId: "slow"}, nil
		}},
		Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			return &pb.InvokeReply{RequestId: req.RequestId, Output: &structpb.Struct{}}, nil
		}),
	}
	wire := New(func(_ context.Context, node string, run func(store.Node, *agentclient.Client) error) error {
		nodeLock.Lock()
		defer nodeLock.Unlock()
		return run(store.Node{ID: node}, client)
	})
	workers.Go(func() { _, _ = wire.Task(t.Context(), "同节点", Native, "instance.kill", "slow", "original") })
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("原任务查询未开始")
	}
	other := make(chan error, 1)
	workers.Go(func() {
		_, err := wire.Call(t.Context(), "同节点", Native, "instance.get", "other-instance", map[string]any{"instanceId": instanceID})
		other <- err
	})
	select {
	case err := <-other:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("同节点另一实例被原任务查询阻塞")
	}
}

func TestDispatchErrorsAreNotReplayed(t *testing.T) {
	ctx := context.Background()
	s := New(func(context.Context, string, func(store.Node, *agentclient.Client) error) error {
		return store.ErrNodeMaintenance
	})
	_, err := s.Call(ctx, "node", Native, "instance.save", "id", nil)
	if !NotDispatched(err) || !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		err          error
		no, definite bool
	}{
		{status.Error(codes.Unavailable, "plugin is not ready; call not dispatched"), true, true},
		{status.Error(codes.ResourceExhausted, "worker call budget exhausted; call not dispatched"), true, true},
		{status.Error(codes.Unavailable, "节点连接关闭"), false, false},
		{status.Error(codes.InvalidArgument, "参数无效"), false, true},
		{status.Error(codes.NotFound, "没有原记录"), false, true},
		{status.Error(codes.Aborted, "已派发但未知"), false, false},
		{status.Error(codes.DeadlineExceeded, "超时"), false, false},
	} {
		count := 0
		s := local(&agentclient.Client{Invoke: pluginStub(func(*pb.InvokeRequest) (*pb.InvokeReply, error) { count++; return nil, tt.err })})
		_, err := s.Call(ctx, "n", Native, "instance.save", "id", nil)
		if count != 1 || err != tt.err || NotDispatched(err) != tt.no || DefiniteRejection(err) != tt.definite {
			t.Fatal(count, err)
		}
	}
}

func TestNativeSaveUnboundRunnerIsNotDispatched(t *testing.T) {
	const unbound = "原生 Runner 尚未确认绑定"
	for _, tc := range []struct {
		name, plugin, action, message string
		code                          codes.Code
		submit, notDispatched         bool
	}{
		{"原生同步保存", Native, "instance.save", unbound, codes.Unavailable, false, true},
		{"Docker 同步保存", Docker, "instance.save", unbound, codes.Unavailable, false, false},
		{"原生其他动作", Native, "instance.get", unbound, codes.Unavailable, false, false},
		{"原生任务入口", Native, "instance.save", unbound, codes.Unavailable, true, false},
		{"原生保存消息不同", Native, "instance.save", unbound + "：已派发", codes.Unavailable, false, false},
		{"原生保存状态不同", Native, "instance.save", unbound, codes.Aborted, false, false},
		{"原生保存未连到 Runner", Native, "instance.save", "无法连接原生 Runner：Connection refused (os error 111)", codes.Unavailable, false, true},
		{"派发后丢失回执", Native, "instance.save", "请求已派发但操作结果未确认：Connection reset", codes.Aborted, false, false},
		{"Docker 错误不能借用原生语义", Docker, "instance.save", "无法连接原生 Runner：Connection refused", codes.Unavailable, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := status.Error(tc.code, tc.message)
			count := 0
			s := local(&agentclient.Client{Invoke: pluginStub(func(*pb.InvokeRequest) (*pb.InvokeReply, error) {
				count++
				return nil, original
			})})
			var err error
			if tc.submit {
				_, err = s.Submit(context.Background(), "n", tc.plugin, tc.action, "id", nil)
			} else {
				_, err = s.Call(context.Background(), "n", tc.plugin, tc.action, "id", nil)
			}
			st := status.Convert(err)
			if count != 1 || !errors.Is(err, original) || st.Code() != tc.code || st.Message() != tc.message ||
				NotDispatched(err) != tc.notDispatched || DefiniteRejection(err) != tc.notDispatched {
				t.Fatalf("错误被误分类或改写：调用 %d 次，状态 %v，原始错误 %v", count, st, err)
			}
		})
	}
}

func TestSnapshotsAndDirectories(t *testing.T) {
	s := local(&agentclient.Client{Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		var out string
		if req.GetRequestId() == "" {
			t.Fatal("没有读取请求编号")
		}
		switch req.GetAction() {
		case "instance.list":
			out = `{"instances":[{"instanceId":"` + instanceID + `","name":"游戏","state":"running","revision":2,"config":{"mode":"native"},"run":{"runId":"` + runID + `","mode":"pty","state":"running","terminalCapable":true}}]}`
		case "instance.get":
			if req.GetInput().GetFields()["instanceId"].GetStringValue() != instanceID {
				t.Fatal(req)
			}
			out = `{"instanceId":"` + instanceID + `","name":"游戏","state":"unknown","revision":3,"config":{"mode":"docker"},"run":{"runId":"` + runID + `","mode":"docker","state":"unknown","containerId":"abc"}}`
		case "file.list":
			m := req.GetInput().AsMap()
			if m["path"] != `C:\games\a` || m["cursor"] != "cursor-a" {
				t.Fatal(m)
			}
			out = `{"generation":"g-a","nextCursor":"cursor-b","entries":[{"name":"save","path":"C:\\games\\a\\save","kind":"directory"},{"name":"file","kind":"file"}]}`
		default:
			t.Fatal(req)
		}
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: fields(t, out)}, nil
	})})
	ctx := context.Background()
	list, err := s.List(ctx, "n", Native)
	if err != nil || len(list) != 1 || list[0].RunMode != "pty" || list[0].Mode != "native" || !list[0].Terminal || list[0].Revision != 2 {
		t.Fatal(list, err)
	}
	got, err := s.Get(ctx, "n", Docker, instanceID)
	if err != nil || got.State != "unknown" || got.RunID != runID || got.Terminal {
		t.Fatal(got, err)
	}
	page, err := s.Directories(ctx, "n", `C:\games\a`, "cursor-a")
	if err != nil {
		t.Fatal(err)
	}
	p := page.(DirectoryPage)
	if p.Parent != `C:\games` || len(p.Entries) != 1 || p.NextCursor != "cursor-b" || p.Generation != "g-a" {
		t.Fatal(p)
	}
	for path, want := range map[string]string{`C:\`: "", `C:/games`: `C:/`, `\\node\share\games`: `\\node\share\`, `\\node\share\`: "", `/games/a/`: `/games`, `/games`: `/`, `/`: ""} {
		if got := DirectoryParent(path); got != want {
			t.Fatalf("%q：%q，预期 %q", path, got, want)
		}
	}
	bad := data(t, `{"instanceId":"`+instanceID+`","name":"游戏","state":"stopped","revision":9007199254740992,"config":{"mode":"native"}}`)
	if _, err := DecodeSnapshot(Native, bad); err == nil {
		t.Fatal("不应信任已舍入的 double 版本")
	}
	bad["revision"] = float64(1)
	bad["run"] = map[string]any{"runId": runID, "mode": "native", "state": "running"}
	if _, err := DecodeSnapshot(Native, bad); err == nil {
		t.Fatal("实例显示已停但原代次仍运行，不能据此认定已停")
	}
	delete(bad, "run")
	if _, err := decodeList(Native, map[string]any{"instances": []any{bad, bad}}); err == nil {
		t.Fatal("不可发布重复身份的列表")
	}
}

func TestCapabilitiesUseDeclaredAndProbedData(t *testing.T) {
	save := func(schema string) []*pb.Action {
		return []*pb.Action{{Name: "instance.list"}, {Name: "instance.get"}, {Name: "instance.save", InputSchema: fields(t, schema)}, {Name: "instance.start", Asynchronous: true}, {Name: resourceGet}, {Name: "instance.forceStop"}, {Name: "instance.events.get"}, {Name: "instance.events.save"}}
	}
	native := append(save(`{"properties":{"config":{"properties":{"mode":{"enum":["native","pty"]},"limits":{},"stopOnStdinEof":{},"cpuCores":{"type":"array","items":{"type":"integer"}}}}}}`), &pb.Action{Name: "instance.controlCapabilities"}, &pb.Action{Name: "instance.stopGracefully", Asynchronous: true})
	docker := append(save(`{"properties":{"config":{"properties":{"mode":{"enum":["docker"]},"limits":{},"env":{},"workingDir":{},"cpuCores":{"type":"array","items":{"type":"integer"}},"networkMode":{"type":"string","enum":["bridge","host"]},"ports":{"items":{"properties":{"protocol":{"enum":["tcp","udp"]}}}}}}}}`), &pb.Action{Name: "image.list"}, &pb.Action{Name: "instance.stop", Asynchronous: true})
	for _, legacy := range []bool{false, true} {
		client := &agentclient.Client{
			Node:    nodeStub{caps: []*pb.Capability{{PluginId: Native, Actions: native, StreamingMethods: []string{resourceMethod, terminalMethod}}, {PluginId: Docker, Actions: docker, StreamingMethods: []string{resourceMethod}}, {PluginId: Files, Actions: []*pb.Action{{Name: "file.list"}, {Name: "file.directoryCapabilities"}, {Name: "file.resolveDirectory"}, {Name: "file.createBoundDirectory"}, {Name: boundSubmit}, {Name: boundTask, Asynchronous: true}}}}},
			Plugins: inventoryStub{inventory: &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: "linux"}, Installed: []*pb.InstalledPlugin{{Metadata: &pb.PluginMetadata{PluginId: "demo.disabled"}}}}},
			Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
				var out string
				switch req.GetAction() {
				case "instance.list":
					out = `{"instances":[]}`
				case "instance.controlCapabilities":
					if legacy {
						out = `{"gracefulStop":false,"forceStop":false,"stopOnStdinEof":false,"eventPolicy":false}`
					} else {
						out = `{"gracefulStop":true,"forceStop":true,"stopOnStdinEof":false,"cpuCores":true,"eventPolicy":true}`
					}
				case resourceGet:
					if req.GetPluginId() != Native || !validID(req.GetInput().GetFields()["runId"].GetStringValue()) {
						t.Fatal(req)
					}
					if legacy {
						return nil, status.Error(codes.Unavailable, "旧 Runner")
					}
					return nil, status.Error(codes.NotFound, "实例不存在")
				case "image.list":
					if legacy {
						return nil, status.Error(codes.Unavailable, "容器插件正在核对另一项操作，请稍后查询")
					}
					out = `{"images":[{"id":"sha256:1","tags":["game:latest","game:latest"]},{"id":"sha256:2","tags":[]}]}`
				case "file.directoryCapabilities":
					if legacy {
						out = `{"nodeId":"00000000-0000-4000-8000-000000000002","generation":"a","bindingVersion":1}`
					} else {
						out = `{"nodeId":"00000000-0000-4000-8000-000000000001","generation":"a","bindingVersion":1}`
					}
				default:
					t.Fatal(req)
				}
				return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: fields(t, out)}, nil
			}),
		}
		c, err := local(client).Capabilities(context.Background(), "00000000000040008000000000000001")
		if err != nil || c.OS != "linux" || !c.InventoryKnown() || !c.HasProvider("demo.disabled") || c.SupportsAction("demo.disabled", "instance.list", false) {
			t.Fatal(c, err)
		}
		if !c.ByMode["pty"].Terminal || c.ByMode["pty"].Limits || c.ByMode["pty"].Resources || c.ByMode["native"].Terminal {
			t.Fatal(c)
		}
		if c.ByMode["docker"].Events != !legacy {
			t.Fatal("docker 事件能力应只看动作声明：", c)
		}
		if c.ByMode["native"].Events != !legacy || c.ByMode["pty"].Events != !legacy {
			t.Fatal("原生事件能力须 eventPolicy 与动作声明同时成立：", c)
		}
		if legacy {
			if !slices.Equal(c.Modes, []string{"native", "pty"}) || len(c.Limits) != 0 || c.GracefulStop || c.ForceStop || c.ByMode["native"].CPUCores || c.DirectoryBinding || c.DirectoryPreview || !c.CanForceStopRun("docker") || c.CanForceStopRun("pty") {
				t.Fatal(c)
			}
			continue
		}
		if !slices.Equal(c.Modes, []string{"native", "pty", "docker"}) || !slices.Equal(c.Limits, []string{"native", "docker"}) || !c.UDP || !c.Env || !c.WorkingDir || !c.ByMode["native"].CPUCores || !c.ByMode["docker"].CPUCores || !c.ByMode["docker"].NetworkMode || c.ByMode["docker"].Terminal || !c.ByMode["native"].Resources || !c.DirectoryBinding || c.DirectoryGeneration != "a" || !slices.Equal(c.Images, []string{"game:latest", "sha256:2"}) {
			t.Fatal(c)
		}
		raw, err := json.Marshal(c)
		if err != nil || strings.Contains(string(raw), "generation") || strings.Contains(string(raw), "instance.save") {
			t.Fatal(string(raw), err)
		}
	}
}

func TestDockerForceStopRequiresCompatibleActions(t *testing.T) {
	for name, actions := range map[string][]*pb.Action{
		"缺少强停":     {{Name: "instance.get"}, {Name: "instance.stop", Asynchronous: true}},
		"停止不是持久任务": {{Name: "instance.get"}, {Name: "instance.stop"}, {Name: "instance.forceStop"}},
		"强停不是短控制":  {{Name: "instance.get"}, {Name: "instance.stop", Asynchronous: true}, {Name: "instance.forceStop", Asynchronous: true}},
		"缺少状态查询":   {{Name: "instance.stop", Asynchronous: true}, {Name: "instance.forceStop"}},
	} {
		t.Run(name, func(t *testing.T) {
			c := &agentclient.Client{Node: nodeStub{caps: []*pb.Capability{{PluginId: Docker, Actions: actions}}}}
			caps, err := local(c).Capabilities(t.Context(), "node")
			if err != nil || caps.CanForceStopRun("docker") {
				t.Fatal(caps, err)
			}
		})
	}
}

func TestDockerStopInputRequiresDeclaredAsyncStopAndTerminal(t *testing.T) {
	for _, tc := range []struct {
		name, stopType        string
		async, terminal, want bool
	}{
		{"旧插件", "", true, true, false},
		{"错误参数类型", "boolean", true, true, false},
		{"没有终端", "string", true, false, false},
		{"同步停止", "string", false, true, false},
		{"持久终端停止", "string", true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stop := &pb.Action{Name: "instance.stop", Asynchronous: tc.async}
			if tc.stopType != "" {
				stop.InputSchema = fields(t, `{"properties":{"stopInput":{"type":"`+tc.stopType+`"}}}`)
			}
			plugin := &pb.Capability{PluginId: Docker, Actions: []*pb.Action{
				{Name: "instance.list"}, {Name: "instance.get"},
				{Name: "instance.save", InputSchema: fields(t, `{"properties":{"config":{"properties":{"mode":{"enum":["docker"]}}}}}`)},
				{Name: "instance.start", Asynchronous: true}, {Name: "image.list"}, stop,
			}}
			if tc.terminal {
				plugin.StreamingMethods = []string{terminalMethod}
			}
			client := &agentclient.Client{Node: nodeStub{caps: []*pb.Capability{plugin}}, Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
				if req.GetAction() != "image.list" {
					t.Fatal(req)
				}
				return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: fields(t, `{"images":[]}`)}, nil
			})}
			caps, err := local(client).Capabilities(t.Context(), "00000000000040008000000000000001")
			if got, ok := caps.ByMode["docker"]; err != nil || !ok || got.StopInput != tc.want || got.GracefulStop != tc.async {
				t.Fatal(caps, err)
			}
		})
	}
}

func TestValidateConfigAndOldTCP(t *testing.T) {
	c := Caps{Modes: []string{"native", "pty", "docker"}, ByMode: map[string]ModeCaps{"native": {Limits: true, CPUCores: true, ManagedStdin: true}, "docker": {Limits: true, CPUCores: true, NetworkMode: true}, "pty": {Terminal: true}}}
	for _, item := range []struct {
		mode, conf string
		valid      bool
	}{
		{"native", `{"mode":"native","program":"test","args":[],"limits":{"memoryBytes":"4096"}}`, true},
		{"native", `{"mode":"native","program":"test","args":[],"cpuCores":[0,2,4]}`, true},
		{"native", `{"mode":"native","program":"test","args":[],"cpuCores":[0,2,2]}`, false},
		{"native", `{"mode":"native","program":"test","args":[],"cpuCores":[1.5]}`, false},
		{"native", `{"mode":"native","program":"test","args":[],"cpuCores":[-1]}`, false},
		{"native", `{"mode":"native","program":"test","args":[],"cpuCores":[]}`, true},
		{"pty", `{"mode":"pty","program":"test","args":[],"cpuCores":[0]}`, false},
		{"native", `{"mode":"native","program":"test"}`, false},
		{"native", `{"mode":"native","program":"test","args":[],"stopOnStdinEof":true}`, false},
		{"native", `{"mode":"native","program":"test","args":[],"managedStdin":true}`, true},
		{"native", `{"mode":"native","program":"test","args":[],"managedStdin":"true"}`, false},
		{"pty", `{"mode":"pty","program":"test","args":[],"managedStdin":true}`, false},
		{"pty", `{"mode":"pty","program":"test","args":["&"]}`, true},
		{"pty", `{"mode":"pty","program":"test","args":["&"],"cols":500,"rows":300}`, true},
		{"pty", `{"mode":"pty","program":"test","args":[],"limits":{"taskLimit":2}}`, false},
		{"docker", `{"mode":"docker","image":"test","ports":[{"hostPort":4321,"containerPort":1234,"protocol":"tcp"}]}`, true},
		{"docker", `{"mode":"docker","image":"test","networkMode":"bridge","cpuCores":[0,2,4]}`, true},
		{"docker", `{"mode":"docker","image":"test","networkMode":"host","ports":[]}`, true},
		{"docker", `{"mode":"docker","image":"test","networkMode":"host","ports":[{"hostPort":1,"containerPort":2}]}`, false},
		{"docker", `{"mode":"docker","image":"test","networkMode":"none"}`, false},
		{"docker", `{"mode":"docker","image":"test","ports":[{"hostPort":4321,"containerPort":1234,"protocol":"udp"}]}`, false},
		{"docker", `{"mode":"docker","image":"test","env":{"TOKEN":" a b "}}`, false},
	} {
		if err := ValidateConfig(item.mode, data(t, item.conf), c); (err == nil) != item.valid {
			t.Fatal(item, err)
		}
	}
	c.ByMode["native"] = ModeCaps{}
	if err := ValidateConfig("native", data(t, `{"mode":"native","program":"test","args":[],"cpuCores":[0]}`), c); err == nil {
		t.Fatal("旧 Runner 未报告 CPU 核心支持，不能提交绑定")
	}
	if err := ValidateConfig("native", data(t, `{"mode":"native","program":"test","args":[],"managedStdin":false}`), c); err == nil {
		t.Fatal("旧 Runner 未声明受管 stdin 能力，不能发送字段")
	}
	c.ByMode["native"] = ModeCaps{CPUCores: true}
	c.ByMode["docker"] = ModeCaps{}
	if err := ValidateConfig("docker", data(t, `{"mode":"docker","image":"test","networkMode":"bridge"}`), c); err == nil {
		t.Fatal("旧 Docker schema 未声明网络模式，不能发送字段")
	}
	m := data(t, `{"config":{"ports":[{"protocol":"tcp","hostPort":1,"containerPort":2}]}}`)
	req, err := request(Docker, "instance.save", "key", m)
	if err != nil {
		t.Fatal(err)
	}
	protocol := func(m map[string]any) any {
		return m["config"].(map[string]any)["ports"].([]any)[0].(map[string]any)["protocol"]
	}
	if protocol(req.GetInput().AsMap()) != nil || protocol(m) != "tcp" {
		t.Fatal(req, m)
	}
	c.ByMode["docker"] = ModeCaps{UDP: true, Env: true, WorkingDir: true}
	if err := ValidateConfig("docker", data(t, `{"mode":"docker","image":"test","workingDir":"/app","env":{"TOKEN":" a b "},"mounts":[{"source":"/srv/g","target":"/data"}],"ports":[{"hostPort":4321,"containerPort":1234,"protocol":"udp"}]}`), c); err != nil {
		t.Fatal(err)
	}
}
