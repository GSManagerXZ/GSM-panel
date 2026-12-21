package environments

import (
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestEnvironmentUninstallJavaRequiresGuardAndConfirmsAbsence(t *testing.T) {
	s, a, path, actor := environmentFixture(t)
	ctx := t.Context()
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	other := New(db, s.wire, s.audit, nil, filepath.Dir(path))
	req, jdk, task := uuid.NewString(), uuid.NewString(), uuid.NewString()
	target := Target{Provider: "sponsor", Major: 21, Channel: "ga"}
	ready, listed, malformed := false, true, false
	entered, released, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var submits atomic.Int32
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "java.uninstallProbe":
			return syncReply(r, map[string]any{"ready": ready}), nil
		case "java.list":
			rows := []any{}
			if listed {
				rows = append(rows, javaItem(jdk))
			}
			if malformed {
				rows = append(rows, map[string]any{"state": "unavailable"})
			}
			return syncReply(r, map[string]any{"installations": rows}), nil
		case "java.catalog":
			return catalogMatch(r), nil
		case "java.uninstall":
			if submits.Add(1) != 1 || r.RequestId != req || r.Input.AsMap()["environmentId"] != jdk {
				t.Errorf("重复或错误派发: %v", r)
				return nil, status.Error(codes.InvalidArgument, "unexpected action inputs")
			}
			close(entered)
			<-released
			return taskReply(r, task), nil
		default:
			t.Errorf("unexpected action %s", r.Action)
			return nil, status.Error(codes.Unimplemented, "unexpected action")
		}
	}
	if _, err := s.UninstallJava(ctx, actor, "", a.node, req, jdk, false, approved); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("旧插件不可提交: %v", err)
	}
	probe := ac("java.uninstallProbe", false, nil)
	probe.OutputSchema = fields(envProps(map[string]any{"ready": map[string]any{"type": "boolean"}}))
	a.actions[0].Actions = append(a.actions[0].Actions, probe, ac("java.uninstall", true, envProps(map[string]any{"environmentId": map[string]any{"type": "string", "format": "uuid"}})))
	if _, err := s.UninstallJava(ctx, actor, "", a.node, req, jdk, false, approved); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("保护探测失败不可提交: %v", err)
	}
	ready = true
	go func() {
		v, err := s.UninstallJava(ctx, actor, "", a.node, req, jdk, false, approved)
		if err == nil && (v.TaskID != task || v.TargetLabel != "Java 21.0.7+6") {
			err = errors.New("未保留 JDK 的原任务和名称")
		}
		done <- err
	}()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("提交前提前返回: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("未派发 Java 卸载")
	}
	if _, err := other.InstallJava(ctx, actor, "", a.node, uuid.NewString(), target, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Errorf("同一发行项安装和卸载应互斥: %v", err)
	}
	if _, err := other.UninstallJava(ctx, actor, "", a.node, req, uuid.NewString(), false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Errorf("同一请求号不能换 JDK: %v", err)
	}
	if v, err := other.UninstallJava(ctx, actor, "", a.node, req, jdk, false, approved); err != nil || v.Action != "remove" || v.Phase != "pending" {
		t.Errorf("相同请求号只读取原操作: %#v %v", v, err)
	}
	close(released)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: "java.runtime", Action: "java.uninstall", State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(map[string]any{"environmentId": jdk, "removed": true})}, nil
	}
	for _, tc := range []struct {
		listed, malformed bool
		phase             string
	}{{true, false, "running"}, {false, true, "running"}, {false, false, "succeeded"}} {
		listed, malformed = tc.listed, tc.malformed
		row, err := db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		v, err := other.UninstallJava(ctx, actor, "", a.node, req, jdk, false, approved)
		if err != nil || v.Phase != tc.phase {
			t.Fatalf("未按实际清单核对: %#v %v", v, err)
		}
	}
	entries, err := s.audit.List(ctx, actor.ID, 0, 5)
	if err != nil || len(entries) != 1 || entries[0].Operation != "uninstallJavaJdk" || entries[0].Outcome != "success" || entries[0].Transport != "rest" || submits.Load() != 1 {
		t.Fatalf("应只派发和审计一次: %v %v", entries, err)
	}
}

func TestEnvironmentRemoveImageBindsConfirmedIDAndRequiresCompleteList(t *testing.T) {
	s, a, _, actor := environmentFixture(t)
	ctx := t.Context()
	image := images[0]
	engine := "docker-engine"
	expected := "sha256:" + strings.Repeat("a", 64)
	different := "sha256:" + strings.Repeat("b", 64)
	req, task := uuid.NewString(), uuid.NewString()
	listed := []any{map[string]any{"id": expected, "tags": []any{image.Reference}}}
	var submits int
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "engine.probe":
			return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": engine}), nil
		case "image.list":
			return syncReply(r, map[string]any{"images": listed}), nil
		case "image.remove":
			submits++
			input := r.Input.AsMap()
			if input["reference"] != image.Reference || input["engineId"] != engine || input["expectedImageId"] != expected || len(input) != 3 {
				t.Fatal(input)
			}
			return taskReply(r, task), nil
		default:
			t.Fatalf("unexpected action %s", r.Action)
			return nil, status.Error(codes.Unimplemented, "unexpected action")
		}
	}
	remove := func(id string) (Operation, error) {
		return s.RemoveImage(ctx, actor, "", a.node, req, image.ID, id, false, approved)
	}
	if _, err := remove(expected); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("未声明卸载的旧节点不可提交: %v", err)
	}
	a.actions[1].Actions = append(a.actions[1].Actions, ac("image.remove", true, envProps(map[string]any{
		"reference": map[string]any{"type": "string"}, "engineId": map[string]any{"type": "string"}, "expectedImageId": map[string]any{"type": "string"},
	})))
	if _, err := remove(different); !errors.Is(err, ErrInvalid) {
		t.Fatalf("已变化的标签不可提交: %v", err)
	}
	if v, err := remove(expected); err != nil || v.TaskID != task || v.Action != "remove" {
		t.Fatalf("未提交删除: %#v %v", v, err)
	}
	if _, err := remove(different); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Fatalf("原请求不能换镜像 ID: %v", err)
	}
	if _, err := s.InstallImage(ctx, actor, "", a.node, uuid.NewString(), image.ID, false, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Fatalf("卸载和安装应锁定同一标签: %v", err)
	}
	out := map[string]any{"reference": image.Reference, "engineId": engine, "id": expected, "removed": true}
	var uncertain bool
	a.onTask = func(_ *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		r := &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: "process.docker", Action: "image.remove", State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(out)}
		if uncertain {
			reason := "[IMAGE_OUTCOME_UNKNOWN]"
			r.State, r.Error = pb.TaskState_TASK_STATE_OUTCOME_UNKNOWN, &reason
			r.Output = nil
		}
		return r, nil
	}
	otherTag := []any{map[string]any{"id": expected, "tags": []any{"localhost/kept:latest"}}}
	for _, tc := range []struct {
		images    []any
		uncertain bool
		phase     string
	}{
		{otherTag, true, "needsReview"},
		{listed, false, "running"},
		{[]any{map[string]any{"id": expected, "tags": []any{"index.docker.io/" + image.Reference}}}, false, "running"},
		{[]any{map[string]any{"id": expected}}, false, "running"},
		{otherTag, false, "succeeded"},
	} {
		listed, uncertain = tc.images, tc.uncertain
		row, err := s.db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		if v, err := remove(expected); err != nil || v.Phase != tc.phase {
			t.Fatalf("未核对实际标签: %#v %v", v, err)
		}
	}
	entries, err := s.audit.List(ctx, actor.ID, 0, 5)
	if err != nil || len(entries) != 1 || entries[0].Operation != "removeDockerImage" || entries[0].Outcome != "success" || entries[0].Transport != "rest" || submits != 1 {
		t.Fatalf("应只派发和审计一次: %v %v", entries, err)
	}
}

func TestEnvironmentRemoveErrorsUseFixedSafeText(t *testing.T) {
	for mark, visible := range map[string]string{
		"[JDK_BOUND]": "仍绑定", "[JDK_IN_USE]": "正在使用", "[JDK_USAGE_UNKNOWN]": "无法确认", "[JDK_NOT_MANAGED]": "受管 JDK",
		"[IMAGE_IN_USE]": "容器或实例引用", "[IMAGE_CHANGED]": "已变化", "[IMAGE_UNAVAILABLE]": "无法核实",
	} {
		got := removeFailure(mark + " https://private.test/token /node/private/path")
		if !strings.Contains(got, visible) || strings.Contains(got, "private") || strings.Contains(got, "token") {
			t.Errorf("%s: %q", mark, got)
		}
	}
}
