package instancewire

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestMinecraftPersistentWireAndRegistration(t *testing.T) {
	const requestID = "44444444-4444-4444-8444-444444444444"
	const taskID = "55555555-5555-4555-8555-555555555555"
	ctx := t.Context()
	cap := &pb.Action{Name: MinecraftDeploy, Asynchronous: true, InputSchema: fields(t, `{"properties":{"core":{"enum":["vanilla","paper","fabric","forge"]},"directory":{"type":"string"},"acceptEula":{"type":"boolean"},"memory":{"properties":{"minMb":{"type":"integer"}}}}}`)}
	declarations := &pb.Capability{PluginId: Minecraft, Actions: []*pb.Action{cap, {Name: "environment.get"}, {Name: "catalog.get"}}}
	current := "original"
	dispatches, lookups := 0, 0
	c := &agentclient.Client{
		Node: nodeStub{caps: []*pb.Capability{declarations}},
		Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			dispatches++
			if req.GetPluginId() != Minecraft || req.GetAction() != MinecraftDeploy || req.GetRequestId() != requestID || !req.GetInput().GetFields()["acceptEula"].GetBoolValue() || req.GetInput().GetFields()["memory"].GetStructValue().GetFields()["minMb"].GetNumberValue() != 1024 {
				t.Fatal(req)
			}
			return &pb.InvokeReply{RequestId: requestID, Output: fields(t, `{}`), Task: &pb.TaskStatus{TaskId: taskID, PluginId: Minecraft, Action: MinecraftDeploy, RequestId: requestID}}, nil
		}),
		Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			lookups++
			key := req.GetSubmissionKey()
			if key.GetPluginId() != Minecraft || key.GetAction() != MinecraftDeploy || key.GetRequestId() != requestID {
				t.Fatal(key)
			}
			return &pb.TaskStatus{TaskId: taskID, PluginId: Minecraft, Action: MinecraftDeploy, RequestId: requestID, State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(t, `{"status":"deployed"}`)}, nil
		}},
	}
	w := New(func(_ context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: id, Registration: current}, c)
	}).ForRegistration("original")
	ready, err := w.Capabilities(ctx, "one")
	if err != nil || ready.MinecraftProblem != "" {
		t.Fatal(ready.MinecraftProblem, err)
	}
	cap.Asynchronous = false
	blocked, err := w.Capabilities(ctx, "one")
	if err != nil || blocked.MinecraftProblem == "" {
		t.Fatal(blocked.MinecraftProblem, err)
	}
	cap.Asynchronous = true
	payload := map[string]any{"acceptEula": true, "memory": map[string]int{"minMb": 1024, "maxMb": 2048}}
	if id, err := w.Submit(ctx, "one", Minecraft, MinecraftDeploy, requestID, payload); err != nil || id != taskID {
		t.Fatal(id, err)
	}
	if result, err := w.Task(ctx, "one", Minecraft, MinecraftDeploy, requestID, ""); err != nil || result.State != "succeeded" || result.Result["status"] != "deployed" {
		t.Fatal(result, err)
	}
	current = "re-registered"
	if _, err := w.Task(ctx, "one", Minecraft, MinecraftDeploy, requestID, ""); !errors.Is(err, ErrRegistrationChanged) || lookups != 1 || dispatches != 1 {
		t.Fatal("旧登记不应与重新登记节点通信", err, lookups, dispatches)
	}
}

func TestMinecraftPresetModsProblemRequiresNewerPlugins(t *testing.T) {
	c := Caps{pluginVersions: map[string]string{Minecraft: "0.2.2", Docker: "0.2.19", Native: "0.3.12"}}
	if problem := c.MinecraftPresetModsProblem("native"); !strings.Contains(problem, "minecraft.deployment 0.2.3") {
		t.Fatal("按预设安装须要求 minecraft.deployment 0.2.3", problem)
	}
	c.pluginVersions[Minecraft] = "0.2.3"
	for _, mode := range []string{"native", "pty", "docker"} {
		if problem := c.MinecraftPresetModsProblem(mode); problem != "" {
			t.Fatal("配套版本满足后不应阻断", mode, problem)
		}
	}
	// 原生与 PTY 依赖 process.native 处理仅运行方式的维护检查；Docker 模式不依赖该版本。
	c.pluginVersions[Native] = "0.3.11"
	for _, mode := range []string{"native", "pty"} {
		if problem := c.MinecraftPresetModsProblem(mode); !strings.Contains(problem, "process.native 0.3.12") {
			t.Fatal("原生与 PTY 须要求 process.native 0.3.12", mode, problem)
		}
	}
	if problem := c.MinecraftPresetModsProblem("docker"); problem != "" {
		t.Fatal("Docker 模式不依赖 process.native 版本", problem)
	}
	for _, version := range []string{"", "unknown", "0.10.0-preview"} {
		c.pluginVersions[Native] = version
		if c.MinecraftPresetModsProblem("pty") == "" {
			t.Fatalf("无法核实的 process.native 版本 %q 不应放行", version)
		}
	}
	c.pluginVersions[Native] = "0.3.12+build.3"
	for _, mode := range []string{"native", "pty"} {
		if problem := c.MinecraftPresetModsProblem(mode); problem != "" {
			t.Fatal("构建元数据不应影响版本比较", mode, problem)
		}
	}
	c.pluginVersions[Docker] = "0.2.18"
	if problem := c.MinecraftPresetModsProblem("docker"); !strings.Contains(problem, "process.docker 0.2.19") {
		t.Fatal("Docker 须要求 process.docker 0.2.19", problem)
	}
	if c.MinecraftPresetModsProblem("pty") != "" {
		t.Fatal("原生方式不依赖 Docker 插件版本")
	}
	c.pluginVersions[Minecraft], c.pluginVersions[Native] = "0.2.3+build.7", "0.3.12"
	if c.MinecraftPresetModsProblem("native") != "" {
		t.Fatal("构建元数据不应影响版本比较")
	}
	for _, version := range []string{"", "0.10.0-preview", "unknown"} {
		c.pluginVersions[Minecraft] = version
		if c.MinecraftPresetModsProblem("native") == "" {
			t.Fatalf("无法核实的版本 %q 不应放行", version)
		}
	}
	// 原部署绑定路径沿用既有能力门：process.native 仍只要求 0.3.9，不因按预设安装的新要求收紧。
	c.pluginVersions[Minecraft], c.pluginVersions[Native] = "0.2.3", "0.3.9"
	if problem := c.MinecraftPresetModsProblem("native"); !strings.Contains(problem, "process.native 0.3.12") {
		t.Fatal("同一节点上按预设安装仍要求 process.native 0.3.12", problem)
	}
	c.pluginVersions[Minecraft] = "0.2.0"
	if problem := c.MinecraftModsProblem(); problem == "" || strings.Contains(problem, "0.3.12") {
		t.Fatal("原部署绑定路径的既有能力门检查保持不变", problem)
	}
}

func TestMinecraftSavesProblemRequiresFileManager022(t *testing.T) {
	savesCaps := func(version string) Caps {
		return Caps{
			SaveVersion: 1,
			actions: map[string]map[string]*pb.Action{Files: {
				"file.instanceSaveCapabilities": {Name: "file.instanceSaveCapabilities"},
				SaveAction:                      {Name: SaveAction},
				SaveAction + ".task":            {Name: SaveAction + ".task", Asynchronous: true},
			}},
			pluginVersions: map[string]string{Files: version},
		}
	}
	if problem := savesCaps("0.2.1").MinecraftSavesProblem(); !strings.Contains(problem, "0.2.2") {
		t.Fatal("file.manager 0.2.1 只承载上游批量文件能力，存档管理须要求 0.2.2", problem)
	}
	if problem := savesCaps("0.2.2").MinecraftSavesProblem(); problem != "" {
		t.Fatal("file.manager 0.2.2 应放行存档管理", problem)
	}
	if problem := savesCaps("0.2.2+build.1").MinecraftSavesProblem(); problem != "" {
		t.Fatal("构建元数据不应影响版本比较", problem)
	}
	withoutActions := savesCaps("0.2.2")
	withoutActions.actions = nil
	if withoutActions.MinecraftSavesProblem() == "" {
		t.Fatal("缺少存档动作声明不应放行")
	}
	wrongProtocol := savesCaps("0.2.2")
	wrongProtocol.SaveVersion = 2
	if wrongProtocol.MinecraftSavesProblem() == "" {
		t.Fatal("存档协议版本不匹配不应放行")
	}
}
