package instancewire

import (
	"context"
	"encoding/json"
	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"testing"
)

func TestBedrockSyncSubmitUsesPersistentDeployKey(t *testing.T) {
	const requestID = "44444444-4444-4444-8444-444444444444"
	const taskID = "55555555-5555-4555-8555-555555555555"
	identity := map[string]any{"taskId": taskID, "pluginId": Minecraft, "action": MinecraftBedrockDeploy, "requestId": requestID}
	dispatches, lookups := 0, 0
	c := &agentclient.Client{Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		dispatches++
		if req.GetPluginId() != Minecraft || req.GetAction() != MinecraftBedrockSubmit || req.GetRequestId() != requestID {
			t.Fatal(req)
		}
		data, _ := json.Marshal(map[string]any{"task": identity})
		return &pb.InvokeReply{RequestId: requestID, Output: fields(t, string(data))}, nil
	}), Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		lookups++
		key := req.GetSubmissionKey()
		if key.GetPluginId() != Minecraft || key.GetAction() != MinecraftBedrockDeploy || key.GetRequestId() != requestID {
			t.Fatal(key)
		}
		return &pb.TaskStatus{TaskId: taskID, PluginId: Minecraft, Action: MinecraftBedrockDeploy, RequestId: requestID, State: pb.TaskState_TASK_STATE_SUCCEEDED}, nil
	}}}
	w := New(func(_ context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: id}, c)
	})
	if id, err := w.Submit(t.Context(), "node", Minecraft, MinecraftBedrockSubmit, requestID, map[string]any{}); err != nil || id != taskID {
		t.Fatal(id, err)
	}
	// 即使调用者传同步 submit，也只能按框架 deploy 动作查原号，查询不能重新 Invoke。
	for _, action := range []string{MinecraftBedrockSubmit, MinecraftBedrockDeploy} {
		if result, err := w.Task(t.Context(), "node", Minecraft, action, requestID, ""); err != nil || result.TaskID != taskID {
			t.Fatal(result, err)
		}
	}
	if dispatches != 1 || lookups != 2 {
		t.Fatal(dispatches, lookups)
	}
	for key, bad := range map[string]any{"taskId": "bad", "pluginId": "other", "action": MinecraftBedrockSubmit, "requestId": "other"} {
		old := identity[key]
		identity[key] = bad
		if id, err := w.Submit(t.Context(), "node", Minecraft, MinecraftBedrockSubmit, requestID, map[string]any{}); err == nil || id != "" {
			t.Fatal(key, id, err)
		}
		identity[key] = old
	}
}

func TestBedrockCapabilitiesAreIndependentFromJavaAndRequireCompleteSchema(t *testing.T) {
	properties := map[string]any{}
	for _, key := range []string{"serverName", "levelName"} {
		properties[key] = map[string]any{"type": "string"}
	}
	for _, key := range []string{"maxPlayers", "serverPort", "serverPortV6"} {
		properties[key] = map[string]any{"type": "integer"}
	}
	for _, key := range []string{"onlineMode", "allowCheats", "allowList", "enableLanVisibility"} {
		properties[key] = map[string]any{"type": "boolean"}
	}
	for key, values := range map[string][]string{"gamemode": {"survival", "creative", "adventure"}, "difficulty": {"peaceful", "easy", "normal", "hard"}, "transport": {"raknet", "nethernet"}} {
		properties[key] = map[string]any{"enum": values}
	}
	schema := map[string]any{"properties": map[string]any{"serverVersion": map[string]any{"type": "string"}, "directory": map[string]any{"type": "string"}, "acceptEula": map[string]any{"type": "boolean"}, "settings": map[string]any{"properties": properties}}}
	data, _ := json.Marshal(schema)
	input := fields(t, string(data))
	c := Caps{actions: map[string]map[string]*pb.Action{Minecraft: {"environment.get": {}, MinecraftBedrockCatalog: {}, MinecraftBedrockSubmit: {InputSchema: input}, MinecraftBedrockDeploy: {Asynchronous: true, InputSchema: input}}}}
	if problem := c.minecraftBedrockProblem(); problem != "" {
		t.Fatal(problem)
	}
	if c.minecraftProblem() == "" {
		t.Fatal("不应冒充 Java 能力")
	}
	for _, key := range []string{MinecraftBedrockCatalog, MinecraftBedrockSubmit, MinecraftBedrockDeploy} {
		old := c.actions[Minecraft][key]
		delete(c.actions[Minecraft], key)
		if c.minecraftBedrockProblem() == "" {
			t.Fatal("缺动作应阻止", key)
		}
		c.actions[Minecraft][key] = old
	}
	c.actions[Minecraft][MinecraftBedrockSubmit].Asynchronous = true
	if c.minecraftBedrockProblem() == "" {
		t.Fatal("submit 必须同步")
	}
	c.actions[Minecraft][MinecraftBedrockSubmit].Asynchronous = false
	delete(properties, "serverPortV6")
	data, _ = json.Marshal(schema)
	c.actions[Minecraft][MinecraftBedrockSubmit].InputSchema = fields(t, string(data))
	if c.minecraftBedrockProblem() == "" {
		t.Fatal("缺 IPv6 端口不应通过")
	}
}
