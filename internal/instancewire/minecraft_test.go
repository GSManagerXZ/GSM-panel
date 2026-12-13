package instancewire

import (
	"context"
	"errors"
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
