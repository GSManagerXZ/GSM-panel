package environments

import (
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestSteamcmdConcurrentSubmitAndLostReceipt(t *testing.T) {
	for _, platform := range []string{"windows", "linux"} {
		t.Run(platform, func(t *testing.T) { testSteamcmdConcurrentSubmitAndLostReceipt(t, platform) })
	}
}

func testSteamcmdConcurrentSubmitAndLostReceipt(t *testing.T, platform string) {
	t.Helper()
	s, a, _, actor := environmentFixture(t)
	ctx := t.Context()
	a.os = platform
	var schema map[string]any
	directory := `C:\GSM\SteamCMD`
	if platform == "linux" {
		schema = map[string]any{"type": "object", "properties": map[string]any{"runtime": map[string]any{"type": "string", "enum": []any{"native"}}}}
		directory = "/opt/gsm/steamcmd"
	}
	a.actions = []*pb.Capability{{PluginId: instancewire.Steam, Actions: []*pb.Action{
		ac("environment.get", false, schema), ac(instancewire.SteamcmdInstallSubmit, false, nil), ac("environment.install", true, nil),
	}}}
	first, second, taskID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	token := strings.Repeat("a", 64)
	n, err := s.db.Node(ctx, a.node)
	if err != nil {
		t.Fatal(err)
	}
	n.SteamCMDDirectory = `D:\Old SteamCMD`
	if err := s.db.UpdateNode(ctx, n); err != nil {
		t.Fatal(err)
	}
	var submitted atomic.Int32
	var installed atomic.Bool
	started, resume := make(chan struct{}), make(chan struct{})
	checkInput := func(in map[string]any) bool {
		if platform == "linux" {
			return in["runtime"] == "native" && in["steamcmdDirectory"] == nil
		}
		return in["runtime"] == nil && in["steamcmdDirectory"] == n.SteamCMDDirectory
	}
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "environment.get":
			if !checkInput(r.Input.AsMap()) {
				t.Error("预检未沿用目标节点的平台和配置")
			}
			if installed.Load() {
				return syncReply(r, map[string]any{"platform": platform, "steamcmdDirectory": directory, "steamcmdManaged": true, "probeRequired": true}), nil
			}
			return syncReply(r, map[string]any{"platform": platform, "steamcmdProblem": "directoryMissing", "steamcmdConfigToken": token}), nil
		case instancewire.SteamcmdInstallSubmit:
			if r.RequestId != first || r.Input.AsMap()["expectedSteamcmdConfigToken"] != token || !checkInput(r.Input.AsMap()) {
				t.Error("提交未绑定原编号、预检代次和原节点配置")
			}
			if submitted.Add(1) == 1 {
				close(started)
				<-resume
			}
			return nil, status.Error(codes.Unavailable, "原提交连接已断开")
		}
		return nil, status.Error(codes.Unimplemented, r.Action)
	}
	view, err := s.Read(ctx, a.node)
	if err != nil || view.Steamcmd == nil || view.Steamcmd.State != "missing" || !view.Steamcmd.Actions.Install.Enabled || (view.Docker != nil) != (platform == "linux") {
		t.Fatalf("%s 缺失态不正确：%+v %v", platform, view.Steamcmd, err)
	}
	done := make(chan error, 1)
	go func() {
		op, err := s.InstallSteamcmd(ctx, actor, "", a.node, first, false, approved)
		if err == nil && (op.ID != first || op.TaskID != "" || op.Phase != "pending") {
			err = errors.New("提交回执丢失时必须保留原请求号待核查")
		}
		done <- err
	}()
	func() {
		defer close(resume)
		select {
		case <-started:
		case err := <-done:
			t.Fatalf("原安装未派发：%v", err)
		case <-time.After(5 * time.Second):
			t.Fatal("等待首个请求派发超时")
		}
		if _, err := s.InstallSteamcmd(ctx, actor, "", a.node, second, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
			t.Fatalf("并发请求不能再次派发：%v", err)
		}
		if original, err := s.InstallSteamcmd(ctx, actor, "", a.node, first, false, approved); err != nil || original.ID != first {
			t.Fatalf("同号应只读取原操作：%+v %v", original, err)
		}
	}()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		key := r.GetSubmissionKey()
		if key.GetRequestId() != first || key.GetPluginId() != instancewire.Steam || key.GetAction() != "environment.install" {
			t.Fatal("必须按原安装提交键查询", r)
		}
		installed.Store(true)
		return &pb.TaskStatus{TaskId: taskID, RequestId: first, PluginId: instancewire.Steam, Action: key.GetAction(), State: pb.TaskState_TASK_STATE_SUCCEEDED,
			Output: fields(map[string]any{"installed": true, "steamcmdDirectory": directory})}, nil
	}
	row, err := s.db.EnvironmentOperation(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.reconcile(ctx, row); err != nil {
		t.Fatal(err)
	}
	op, err := s.OperationStatus(ctx, actor, a.node, first)
	if err != nil || op.Phase != "succeeded" || op.TaskID != taskID || submitted.Load() != 1 {
		t.Fatalf("原操作核对失败：%+v %v，派发 %d 次", op, err, submitted.Load())
	}
	cards, err := s.db.ListTasks(ctx, actor.ID, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Type != "environment.steamcmd" || cards[0].Status != "succeeded" {
		t.Fatalf("同一任务应只有一条成功卡片：%v %v", cards, err)
	}
}

func TestSteamcmdInstallGates(t *testing.T) {
	for _, tc := range []struct {
		name, os, problem, state string
		capable, existing        bool
	}{
		{"旧 Linux 插件不宣告原生 SteamCMD", "linux", "", "unavailable", true, false},
		{"旧 Windows 仍可使用手工 SteamCMD", "windows", "", "installed", false, true},
		{"目录不可读不是缺失", "windows", "directoryInvalid", "unavailable", true, false},
		{"安装存在但未初始化不是缺失", "windows", "notInitialized", "unavailable", true, false},
		{"缺少可信配置版本不能提交", "windows", "directoryMissing", "missing", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, a, _, actor := environmentFixture(t)
			a.os = tc.os
			actions := []*pb.Action{ac("environment.get", false, nil)}
			if tc.capable {
				actions = append(actions, ac(instancewire.SteamcmdInstallSubmit, false, nil), ac("environment.install", true, nil))
			}
			a.actions = []*pb.Capability{{PluginId: instancewire.Steam, Actions: actions}}
			a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
				if tc.os != "windows" || r.Action != "environment.get" {
					t.Fatalf("不应调用节点动作 %s", r.Action)
				}
				return syncReply(r, map[string]any{"platform": tc.os, "steamcmdDirectory": `D:\SteamCMD`, "steamcmdProblem": tc.problem, "probeRequired": tc.existing}), nil
			}
			view, err := s.Read(t.Context(), a.node)
			if err != nil || tc.state == "" && view.Steamcmd != nil || tc.state != "" && (view.Steamcmd == nil || view.Steamcmd.State != tc.state || view.Steamcmd.Actions.Install.Enabled) {
				t.Fatalf("无安装条件的节点状态不正确：%+v %v", view.Steamcmd, err)
			}
			if _, err := s.InstallSteamcmd(t.Context(), actor, "", a.node, uuid.NewString(), false, approved); !errors.Is(err, ErrUnavailable) {
				t.Fatalf("应拒绝不满足条件的安装：%v", err)
			}
		})
	}
}
