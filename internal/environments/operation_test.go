package environments

import (
	"encoding/json"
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

func TestEnvironmentUnifiedReceiptScopeAndLegacyJavaFilter(t *testing.T) {
	s, a, _, actor := environmentFixture(t)
	ctx := t.Context()
	var probes atomic.Int32
	a.onInvoke = func(*pb.InvokeRequest) (*pb.InvokeReply, error) {
		probes.Add(1)
		return nil, status.Error(codes.Unavailable, "只读回执不应访问节点")
	}
	a.onTask = func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
		probes.Add(1)
		return nil, status.Error(codes.Unavailable, "只读回执不应查询原任务")
	}
	n, err := s.db.Node(ctx, a.node)
	if err != nil {
		t.Fatal(err)
	}
	jdkID := uuid.NewString()
	ops := []operation{
		{Operation: Operation{ID: uuid.NewString(), NodeID: a.node, Kind: "java", Target: "adoptium:21:ga", Phase: "succeeded"}, NodeName: n.Name, Username: actor.Username},
		{Operation: Operation{ID: uuid.NewString(), NodeID: a.node, Kind: "java", Action: "remove", Target: jdkID, Phase: "succeeded", TargetLabel: "Java 21.0.7+6"}, NodeName: n.Name, Username: actor.Username},
		{Operation: Operation{ID: uuid.NewString(), NodeID: a.node, Kind: "docker", Target: images[0].ID, Phase: "running"}, NodeName: n.Name, Username: actor.Username},
		{Operation: Operation{ID: uuid.NewString(), NodeID: a.node, Kind: "docker", Action: "remove", Target: images[1].ID, Phase: "needsReview"}, NodeName: n.Name, Username: actor.Username},
	}
	for _, op := range ops {
		data, err := json.Marshal(op)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.db.ClaimEnvironment(ctx, store.EnvironmentOperation{ID: op.ID, NodeID: a.node, Registration: n.Registration, Target: op.Kind + ":" + op.Target + ":" + op.Action, OwnerID: actor.ID, Data: data}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	for _, want := range ops {
		got, err := s.OperationStatus(ctx, actor, a.node, want.ID)
		if err != nil || got != want.Operation {
			t.Fatalf("统一回执应原样返回持久结果：want=%#v got=%#v err=%v", want.Operation, got, err)
		}
		legacy, legacyErr := s.JavaInstallStatus(ctx, actor, a.node, want.ID)
		if want.Kind == "java" && want.Action == "" {
			if legacyErr != nil || legacy != want.Operation {
				t.Fatalf("旧 Java 安装回执应保持兼容：%#v %v", legacy, legacyErr)
			}
		} else if !errors.Is(legacyErr, ErrOperationNotFound) {
			t.Fatalf("旧 Java 专查不得返回其他环境操作：%s %v", want.ID, legacyErr)
		}
	}
	installID := ops[0].ID
	dockerID := ops[2].ID
	otherAdmin := actor
	otherAdmin.ID++
	if _, err := s.OperationStatus(ctx, otherAdmin, a.node, installID); !errors.Is(err, ErrEnvironmentOperationNotFound) {
		t.Fatalf("不能读取其他超级管理的回执：%v", err)
	}
	ordinary := actor
	ordinary.Role = "user"
	if _, err := s.OperationStatus(ctx, ordinary, a.node, installID); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("普通用户不能读取环境回执：%v", err)
	}
	for _, id := range []string{uuid.NewString(), "not-a-uuid", strings.ToUpper(installID)} {
		if _, err := s.OperationStatus(ctx, actor, a.node, id); !errors.Is(err, ErrEnvironmentOperationNotFound) {
			t.Fatalf("非原 UUID 不得命中回执：%s %v", id, err)
		}
	}
	otherNode := store.Node{ID: uuid.NewString(), Name: "节点二"}
	if err := s.db.AddNode(ctx, otherNode, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.OperationStatus(ctx, actor, otherNode.ID, dockerID); !errors.Is(err, ErrEnvironmentOperationNotFound) {
		t.Fatalf("跨节点查询不得命中回执：%v", err)
	}
	if _, err := s.OperationStatus(ctx, actor, "absent-node", dockerID); !errors.Is(err, ErrEnvironmentOperationNotFound) {
		t.Fatalf("未登记节点不得命中回执：%v", err)
	}
	if entries, err := s.audit.List(ctx, actor.ID, 0, 5); err != nil || len(entries) != 0 {
		t.Fatalf("只读回执查询不应产生业务审计：%v %v", entries, err)
	}
	if probes.Load() != 0 {
		t.Fatalf("只读回执查询不应探测节点，实际访问 %d 次", probes.Load())
	}
	if err := s.db.RemoveNode(ctx, a.node); err != nil {
		t.Fatal(err)
	}
	if err := s.db.AddNode(ctx, store.Node{ID: a.node, Name: "重新登记的节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{installID, dockerID} {
		if _, err := s.OperationStatus(ctx, actor, a.node, id); !errors.Is(err, ErrEnvironmentOperationNotFound) {
			t.Fatalf("旧登记的回执不能当作当前节点操作：%s %v", id, err)
		}
	}
}

func TestEnvironmentTerminalAuditUsesMCPTransportForAllOperationKinds(t *testing.T) {
	auditMCP := func(t *testing.T, s *Service, actor store.User, code string) {
		t.Helper()
		entries, err := s.audit.List(t.Context(), actor.ID, 0, 5)
		if err != nil || len(entries) != 1 || entries[0].Operation != code || entries[0].Transport != "mcp" || entries[0].Outcome != "success" {
			t.Fatalf("MCP 提交的终态审计来源应为 mcp：%v %v", entries, err)
		}
	}
	t.Run("卸载受管 JDK", func(t *testing.T) {
		s, a, _, actor := environmentFixture(t)
		ctx := t.Context()
		req, jdk, task := uuid.NewString(), uuid.NewString(), uuid.NewString()
		listed := true
		probe := ac("java.uninstallProbe", false, nil)
		probe.OutputSchema = fields(envProps(map[string]any{"ready": map[string]any{"type": "boolean"}}))
		a.actions[0].Actions = append(a.actions[0].Actions, probe, ac("java.uninstall", true, envProps(map[string]any{"environmentId": map[string]any{"type": "string", "format": "uuid"}})))
		a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
			switch r.Action {
			case "java.uninstallProbe":
				return syncReply(r, map[string]any{"ready": true}), nil
			case "java.list":
				rows := []any{}
				if listed {
					rows = append(rows, javaItem(jdk))
				}
				return syncReply(r, map[string]any{"installations": rows}), nil
			case "java.uninstall":
				return taskReply(r, task), nil
			}
			t.Fatalf("unexpected action %s", r.Action)
			return nil, nil
		}
		if _, err := s.UninstallJava(ctx, actor, "", a.node, req, jdk, true, approved); err != nil {
			t.Fatal(err)
		}
		a.onTask = func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
			return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Java, Action: "java.uninstall", State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(map[string]any{"environmentId": jdk, "removed": true})}, nil
		}
		listed = false
		row, err := s.db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		if op, err := s.OperationStatus(ctx, actor, a.node, req); err != nil || op.Phase != "succeeded" || op.Action != "remove" {
			t.Fatalf("卸载终态：%#v %v", op, err)
		}
		auditMCP(t, s, actor, "uninstallJavaJdk")
	})
	t.Run("安装 Docker 镜像", func(t *testing.T) {
		s, a, _, actor := environmentFixture(t)
		ctx := t.Context()
		image := images[0]
		req, task := uuid.NewString(), uuid.NewString()
		iid := "sha256:" + strings.Repeat("a", 64)
		local := false
		a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
			switch r.Action {
			case "engine.probe":
				return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": "engine-1"}), nil
			case "image.list":
				rows := []any{}
				if local {
					rows = append(rows, map[string]any{"id": iid, "tags": []any{image.Reference}})
				}
				return syncReply(r, map[string]any{"images": rows}), nil
			case "image.pull":
				return taskReply(r, task), nil
			}
			t.Fatalf("unexpected action %s", r.Action)
			return nil, nil
		}
		if _, err := s.InstallImage(ctx, actor, "", a.node, req, image.ID, false, true, approved); err != nil {
			t.Fatal(err)
		}
		a.onTask = func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
			return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Docker, Action: "image.pull", State: pb.TaskState_TASK_STATE_SUCCEEDED,
				Output: fields(map[string]any{"reference": image.Reference, "id": iid, "platform": "linux/amd64", "alreadyInstalled": false, "digests": []any{}})}, nil
		}
		local = true
		row, err := s.db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		if op, err := s.OperationStatus(ctx, actor, a.node, req); err != nil || op.Phase != "succeeded" || op.TaskID != task {
			t.Fatalf("安装终态：%#v %v", op, err)
		}
		auditMCP(t, s, actor, "installDockerImage")
	})
	t.Run("卸载 Docker 镜像", func(t *testing.T) {
		s, a, _, actor := environmentFixture(t)
		ctx := t.Context()
		image := images[0]
		engine := "engine-1"
		expected := "sha256:" + strings.Repeat("a", 64)
		req, task := uuid.NewString(), uuid.NewString()
		listed := []any{map[string]any{"id": expected, "tags": []any{image.Reference}}}
		a.actions[1].Actions = append(a.actions[1].Actions, ac("image.remove", true, envProps(map[string]any{
			"reference": map[string]any{"type": "string"}, "engineId": map[string]any{"type": "string"}, "expectedImageId": map[string]any{"type": "string"},
		})))
		a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
			switch r.Action {
			case "engine.probe":
				return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": engine}), nil
			case "image.list":
				return syncReply(r, map[string]any{"images": listed}), nil
			case "image.remove":
				return taskReply(r, task), nil
			}
			t.Fatalf("unexpected action %s", r.Action)
			return nil, nil
		}
		if _, err := s.RemoveImage(ctx, actor, "", a.node, req, image.ID, expected, true, approved); err != nil {
			t.Fatal(err)
		}
		a.onTask = func(*pb.GetTaskRequest) (*pb.TaskStatus, error) {
			return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Docker, Action: "image.remove", State: pb.TaskState_TASK_STATE_SUCCEEDED,
				Output: fields(map[string]any{"reference": image.Reference, "engineId": engine, "id": expected, "removed": true})}, nil
		}
		listed = []any{map[string]any{"id": expected, "tags": []any{"localhost/kept:latest"}}}
		row, err := s.db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		if op, err := s.OperationStatus(ctx, actor, a.node, req); err != nil || op.Phase != "succeeded" || op.Action != "remove" {
			t.Fatalf("卸载终态：%#v %v", op, err)
		}
		auditMCP(t, s, actor, "removeDockerImage")
	})
}
