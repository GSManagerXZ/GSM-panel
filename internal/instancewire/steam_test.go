package instancewire

import (
	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"google.golang.org/protobuf/types/known/structpb"
	"testing"
)

func TestSteamHostSubmissionKey(t *testing.T) {
	for action, host := range map[string]string{"auth.begin": "auth.run", "environment.probe.submit": "environment.probe", "accounts.delete.submit": "accounts.delete", "deployment.submit": "deployment.run"} {
		valid := true
		c := &agentclient.Client{Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
			if req.GetPluginId() != Steam || req.GetAction() != action || req.GetRequestId() != instanceID {
				t.Fatal("错误的请求关联")
			}
			original := instanceID
			if !valid {
				original = runID
			}
			body, err := structpb.NewStruct(map[string]any{"task": map[string]any{"pluginId": Steam, "action": host, "requestId": original, "taskId": runID}})
			if err != nil {
				t.Fatal(err)
			}
			return &pb.InvokeReply{RequestId: instanceID, Output: body}, nil
		}), Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			key := req.GetSubmissionKey()
			if key.GetRequestId() != instanceID || key.GetPluginId() != Steam || key.GetAction() != host {
				t.Fatal("错误的原任务提交键")
			}
			return &pb.TaskStatus{TaskId: runID, PluginId: Steam, RequestId: instanceID, Action: host, State: pb.TaskState_TASK_STATE_RUNNING}, nil
		}}}
		w := local(c)
		if id, e := w.SubmitSteam(t.Context(), "node", action, instanceID, nil); e != nil || id != runID {
			t.Fatal(id, e)
		}
		valid = false
		if _, e := w.SubmitSteam(t.Context(), "node", action, instanceID, nil); e == nil {
			t.Fatal("不能接受其他操作的回执")
		}
		if task, e := w.Task(t.Context(), "node", Steam, action, instanceID, ""); e != nil || task.TaskID != runID || task.State != "running" {
			t.Fatal(task, e)
		}
	}
}

func TestSteamTaskQueuedFlag(t *testing.T) {
	for _, tc := range []struct {
		state  pb.TaskState
		want   string
		queued bool
	}{
		{pb.TaskState_TASK_STATE_QUEUED, "running", true},
		{pb.TaskState_TASK_STATE_RUNNING, "running", false},
		{pb.TaskState_TASK_STATE_SUCCEEDED, "succeeded", false},
		{pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, "unknown", false},
	} {
		c := &agentclient.Client{Tasks: tasksStub{get: func(req *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			if req.GetTaskId() != runID {
				t.Fatal("没有查询原任务")
			}
			return &pb.TaskStatus{TaskId: runID, PluginId: Steam, RequestId: instanceID, Action: "deployment.run", State: tc.state}, nil
		}}}
		got, err := local(c).Task(t.Context(), "node", Steam, "deployment.submit", instanceID, runID)
		if err != nil || got.State != tc.want || got.Queued != tc.queued {
			t.Fatalf("任务状态 %v：%+v，%v", tc.state, got, err)
		}
	}
}
