package environments

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type environmentAgent struct {
	pb.NodeServiceClient
	pb.PluginManagementServiceClient
	pb.PluginServiceClient
	pb.TaskServiceClient
	node, boot string
	os         string
	actions    []*pb.Capability
	onInvoke   func(*pb.InvokeRequest) (*pb.InvokeReply, error)
	onTask     func(*pb.GetTaskRequest) (*pb.TaskStatus, error)
}

func (e *environmentAgent) GetNodeInfo(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.NodeInfo, error) {
	return &pb.NodeInfo{NodeId: e.node, BootId: e.boot, ApiMajor: 1}, nil
}
func (e *environmentAgent) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: e.actions}, nil
}
func (e *environmentAgent) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	os := e.os
	if os == "" {
		os = "linux"
	}
	return &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: os, Arch: "x86_64"}}, nil
}
func (e *environmentAgent) Invoke(_ context.Context, r *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return e.onInvoke(r)
}
func (e *environmentAgent) GetTask(_ context.Context, r *pb.GetTaskRequest, _ ...grpc.CallOption) (*pb.TaskStatus, error) {
	return e.onTask(r)
}

func fields(m map[string]any) *structpb.Struct {
	s, err := structpb.NewStruct(m)
	if err != nil {
		panic(err)
	}
	return s
}
func ac(name string, async bool, schema map[string]any) *pb.Action {
	return &pb.Action{Name: name, Asynchronous: async, InputSchema: fields(schema)}
}
func envProps(m map[string]any) map[string]any { return map[string]any{"properties": m} }
func fixtureCaps() []*pb.Capability {
	return []*pb.Capability{
		{PluginId: instancewire.Java, Actions: []*pb.Action{ac("java.catalog", false, nil), ac("java.list", false, nil), ac("java.challenge", false, nil),
			ac("java.respond", false, envProps(map[string]any{"value": map[string]any{"writeOnly": true}})), ac("java.install", true, envProps(map[string]any{
				"target": envProps(map[string]any{"major": map[string]any{"type": "integer"}}), "keyMode": map[string]any{"enum": []any{"challenge", "plaintext", "public"}},
			}))}},
		{PluginId: instancewire.Docker, Actions: []*pb.Action{ac("engine.probe", false, nil), ac("image.list", false, nil), ac("image.pull", true, envProps(map[string]any{"reference": map[string]any{"type": "string"}}))}},
	}
}

func environmentFixture(t *testing.T) (*Service, *environmentAgent, string, store.User) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "panel.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := db.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	actor, _, err := db.Login("admin", "fixture-long-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	n := store.Node{ID: uuid.NewString(), Name: "节点一", Endpoint: "https://node.test"}
	if err := db.AddNode(t.Context(), n, time.Now()); err != nil {
		t.Fatal(err)
	}
	auditDB, err := audit.Open(filepath.Join(dir, "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auditDB.Close() })
	a := &environmentAgent{node: n.ID, boot: uuid.NewString(), actions: fixtureCaps()}
	client := &agentclient.Client{Node: a, Plugins: a, Invoke: a, Tasks: a}
	wire := instancewire.New(func(ctx context.Context, id string, f func(store.Node, *agentclient.Client) error) error {
		n, err := db.Node(ctx, id)
		if err != nil {
			return err
		}
		return f(n, client)
	})
	return New(db, wire, auditDB, nil, dir), a, path, actor
}
func taskReply(r *pb.InvokeRequest, id string) *pb.InvokeReply {
	return &pb.InvokeReply{RequestId: r.RequestId, Output: fields(nil), Task: &pb.TaskStatus{TaskId: id, RequestId: r.RequestId, PluginId: r.PluginId, Action: r.Action}}
}
func syncReply(r *pb.InvokeRequest, out map[string]any) *pb.InvokeReply {
	return &pb.InvokeReply{RequestId: r.RequestId, Output: fields(out)}
}
func javaItem(id string) map[string]any {
	return map[string]any{"environmentId": id, "version": "21.0.7+6", "major": 21, "provider": "sponsor", "channel": "ga", "arch": "x86_64", "os": "linux", "state": "ready"}
}
func catalogMatch(r *pb.InvokeRequest) *pb.InvokeReply {
	return syncReply(r, map[string]any{"available": true, "target": r.Input.AsMap(), "archive": "jdk-21-x64.tar.gz"})
}
func approved() error { return nil }

func TestEnvironmentOfflineLegacyReviewReleasesAfterOnlineMissingTask(t *testing.T) {
	s, a, _, actor := environmentFixture(t)
	ctx := t.Context()
	first, second := uuid.NewString(), uuid.NewString()
	var submissions int
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		if r.GetAction() == "java.catalog" {
			return catalogMatch(r), nil
		}
		submissions++
		return nil, status.Error(codes.Unavailable, "提交断开")
	}
	target := Target{"sponsor", 21, "ga"}
	if _, err := s.InstallJava(ctx, actor, "", a.node, first, target, false, approved); err != nil {
		t.Fatal(err)
	}
	row, err := s.db.EnvironmentOperation(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	op, err := readOperation(row)
	if err != nil {
		t.Fatal(err)
	}
	op.Phase, op.StartedAt = "needsReview", time.Now().Add(-2*environmentReceiptWindow)
	if err := s.save(ctx, &row, op, time.Now()); err != nil {
		t.Fatal(err)
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		if r.GetSubmissionKey().GetRequestId() != first {
			t.Fatal("未查询原编号", r)
		}
		return nil, status.Error(codes.Unavailable, "仍离线")
	}
	if err := s.reconcile(ctx, row); err != nil {
		t.Fatal(err)
	}
	if v, err := s.JavaInstallStatus(ctx, actor, a.node, first); err != nil || v.Phase != "pending" {
		t.Fatal(v, err)
	}
	if _, err := s.InstallJava(ctx, actor, "", a.node, second, target, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Fatal("离线不能当作原任务已结束", err)
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		if r.GetSubmissionKey().GetRequestId() != first {
			t.Fatal("未查询原编号", r)
		}
		return nil, status.Error(codes.NotFound, "在线节点查不到原任务")
	}
	row, err = s.db.EnvironmentOperation(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.reconcile(ctx, row); err != nil {
		t.Fatal(err)
	}
	if v, err := s.JavaInstallStatus(ctx, actor, a.node, first); err != nil || v.Phase != "failed" || submissions != 1 {
		t.Fatal(v, err, submissions)
	}
	if v, err := s.InstallJava(ctx, actor, "", a.node, second, target, false, approved); err != nil || v.ID != second || submissions != 2 {
		t.Fatal(v, err, submissions)
	}
}

func TestDockerInstallAfterPowerLossWaitsOrAllowsOfflineRelease(t *testing.T) {
	for _, manual := range []bool{false, true} {
		name := "重连后查询原号"
		if manual {
			name = "离线手动解除"
		}
		t.Run(name, func(t *testing.T) {
			s, a, _, actor := environmentFixture(t)
			ctx := t.Context()
			first, second, task := uuid.NewString(), uuid.NewString(), uuid.NewString()
			image := images[0]
			var submitted []string
			a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
				switch r.Action {
				case "engine.probe":
					return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": "engine-1"}), nil
				case "image.list":
					return syncReply(r, map[string]any{"images": []any{}}), nil
				case "image.pull":
					submitted = append(submitted, r.RequestId)
					return taskReply(r, task), nil
				}
				return nil, status.Error(codes.Unimplemented, "unexpected action")
			}
			if v, err := s.InstallImage(ctx, actor, "", a.node, first, image.ID, false, false, approved); err != nil || v.TaskID != task {
				t.Fatal(v, err)
			}
			reads := 0
			a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
				reads++
				if r.GetTaskId() != task {
					t.Fatal("未查询原节点任务号", r)
				}
				return nil, status.Error(codes.Unavailable, "节点断电")
			}
			reconcile := func() store.EnvironmentOperation {
				t.Helper()
				row, err := s.db.EnvironmentOperation(ctx, first)
				if err != nil {
					t.Fatal(err)
				}
				if err := s.reconcile(ctx, row); err != nil {
					t.Fatal(err)
				}
				return row
			}
			reconcile()
			if v, err := s.InstallImage(ctx, actor, "", a.node, first, image.ID, false, false, approved); err != nil || v.Phase != "running" || v.TaskID != task {
				t.Fatal(v, err)
			}
			if _, err := s.InstallImage(ctx, actor, "", a.node, second, image.ID, false, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
				t.Fatal("原安装仍在途时应防止重复安装：", err)
			}
			if manual {
				cards, err := s.db.ListTasks(ctx, actor.ID, 0, 10)
				if err != nil || len(cards) != 1 || !cards[0].ReleaseSupported {
					t.Fatal(cards, err)
				}
				if got, _, changed, err := s.db.ReleaseTask(ctx, cards[0].ID, ""); err != nil || !changed || got.Status != "interrupted" || reads != 1 {
					t.Fatal(got, changed, reads, err)
				}
			} else {
				a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
					reads++
					if r.GetTaskId() != task {
						t.Fatal("重连后未查询原节点任务号", r)
					}
					return nil, status.Error(codes.NotFound, "在线节点已无原任务")
				}
				reconcile()
			}
			if v, err := s.InstallImage(ctx, actor, "", a.node, first, image.ID, false, false, approved); err != nil || v.Phase != "failed" || v.TaskID != task || len(submitted) != 1 {
				t.Fatal(v, submitted, err)
			}
			if v, err := s.InstallImage(ctx, actor, "", a.node, second, image.ID, false, false, approved); err != nil || v.ID != second || len(submitted) != 2 || submitted[1] != second {
				t.Fatal(v, submitted, err)
			}
		})
	}
}

func TestEnvironmentConcurrentSubmissionLostReplyAndRestart(t *testing.T) {
	s, a, path, actor := environmentFixture(t)
	ctx := t.Context()
	req, task, jdk := uuid.NewString(), uuid.NewString(), uuid.NewString()
	second, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	other := New(second, s.wire, s.audit, nil, filepath.Dir(path))
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var submissions atomic.Int32
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "java.catalog":
			return catalogMatch(r), nil
		case "java.install":
			if submissions.Add(1) != 1 {
				return nil, errors.New("重复派发")
			}
			close(entered)
			<-release
			return nil, status.Error(codes.Unavailable, "受理后连接断开")
		case "java.list":
			return syncReply(r, map[string]any{"installations": []any{javaItem(jdk)}}), nil
		default:
			t.Errorf("unexpected %s", r.Action)
			return nil, status.Error(codes.Unimplemented, "unexpected")
		}
	}
	target := Target{"sponsor", 21, "ga"}
	go func() {
		v, err := s.InstallJava(ctx, actor, "", a.node, req, target, true, approved)
		if err == nil && v.Phase != "pending" {
			err = errors.New("普通断线应按原号等待，不应进入待核查")
		}
		done <- err
	}()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("failed before dispatch: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("no dispatch")
	}
	v, err := other.JavaInstallStatus(ctx, actor, a.node, req)
	if err != nil || v.ID != req || v.Phase != "pending" {
		t.Errorf("原号只读查询未取得在途回执: %#v %v", v, err)
	}
	if v, err := other.InstallJava(ctx, actor, "", a.node, req, target, false, approved); err != nil || v.ID != req || v.Phase != "pending" {
		t.Errorf("same-key replay: %#v %v", v, err)
	}
	if _, err := other.InstallJava(ctx, actor, "", a.node, uuid.NewString(), target, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Errorf("target lock: %v", err)
	}
	if _, err := other.InstallJava(ctx, actor, "", a.node, req, Target{"azul", 21, "ga"}, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
		t.Errorf("changed payload: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		key := r.GetSubmissionKey()
		if key.GetRequestId() != req || key.GetPluginId() != instancewire.Java || key.GetAction() != "java.install" {
			t.Fatalf("did not recover by original tuple: %v", r)
		}
		return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Java, Action: "java.install", State: pb.TaskState_TASK_STATE_SUCCEEDED,
			Output: fields(map[string]any{"installation": javaItem(jdk), "downloadChannel": "public", "fallbackReason": "noKey"})}, nil
	}
	row, err := second.EnvironmentOperation(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	// 与另一连接的常规任务写入交错；环境操作的卡片只由原键投影。
	writes := make(chan error, 1)
	go func() { _, err := s.db.CreateTask(ctx, actor.ID, "fixture.other", "其他任务"); writes <- err }()
	if err := other.reconcile(ctx, row); err != nil {
		t.Fatal(err)
	}
	if err := <-writes; err != nil {
		t.Fatal(err)
	}
	v, err = s.JavaInstallStatus(ctx, actor, a.node, req)
	if err != nil || v.Phase != "succeeded" || v.TaskID != task || v.DownloadChannel != "public" || v.FallbackReason != "noKey" || submissions.Load() != 1 {
		t.Fatalf("replay result: %#v / %v", v, err)
	}
	row, err = second.EnvironmentOperation(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if err := other.reconcile(ctx, row); err != nil {
		t.Fatal(err)
	}
	cards, err := s.db.ListTasks(ctx, actor.ID, 0, 10)
	if err != nil || len(cards) != 2 || len(slices.DeleteFunc(cards, func(c store.Task) bool {
		return !(c.Type == "environment.java" && c.Status == "succeeded" && strings.Contains(c.Message, req))
	})) != 1 {
		t.Fatalf("cards: %#v %v", cards, err)
	}
	entries, err := s.audit.List(ctx, actor.ID, 0, 5)
	if err != nil || len(entries) != 1 || entries[0].Operation != "installJavaJdk" || entries[0].Transport != "mcp" || entries[0].Outcome != "success" || !strings.Contains(entries[0].OperationLabel, "sponsor:21:ga") {
		t.Fatalf("终态只审计一次：%v %v", entries, err)
	}
	otherAdmin := actor
	otherAdmin.ID++
	if _, err := s.JavaInstallStatus(ctx, otherAdmin, a.node, req); !errors.Is(err, ErrOperationNotFound) {
		t.Fatalf("不能读取其他超级管理的安装回执：%v", err)
	}
	if err := s.db.RemoveNode(ctx, a.node); err != nil {
		t.Fatal(err)
	}
	if err := s.db.AddNode(ctx, store.Node{ID: a.node, Name: "重新登记的节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.JavaInstallStatus(ctx, actor, a.node, req); !errors.Is(err, ErrOperationNotFound) {
		t.Fatalf("不能把旧登记的回执认作当前节点的任务：%v", err)
	}
}

func TestEnvironmentStarResponseBoundToTLSAndOriginalTask(t *testing.T) {
	for _, mode := range []string{"tls", "plaintext", "wrongBoot"} {
		t.Run(mode, func(t *testing.T) {
			s, a, path, actor := environmentFixture(t)
			ctx := t.Context()
			key := "test-only-secret-never-persist-in-task"
			if _, err := s.SetStarKey(key); err != nil {
				t.Fatal(err)
			}
			n, err := s.db.Node(ctx, a.node)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "plaintext" {
				n.Endpoint = "http://node.test"
				if err := s.db.UpdateNode(ctx, n); err != nil {
					t.Fatal(err)
				}
			}
			req, task, challenge := uuid.NewString(), uuid.NewString(), uuid.NewString()
			sent := 0
			a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
				switch r.Action {
				case "java.catalog":
					return catalogMatch(r), nil
				case "java.install":
					if strings.Contains(r.String(), key) {
						t.Fatal("secret present in persistent request")
					}
					expected := "challenge"
					if mode == "plaintext" {
						expected = "plaintext"
					}
					if r.Input.GetFields()["keyMode"].GetStringValue() != expected {
						t.Fatal("key mode")
					}
					return taskReply(r, task), nil
				case "java.challenge":
					if mode == "plaintext" || r.Input.GetFields()["taskId"].GetStringValue() != task {
						t.Fatal("challenge scope")
					}
					boot := a.boot
					if mode == "wrongBoot" {
						boot = uuid.NewString()
					}
					return syncReply(r, map[string]any{"challenge": map[string]any{"bootId": boot, "challengeId": challenge, "remainingMs": 1000}}), nil
				case "java.respond":
					input := r.Input.AsMap()
					sent++
					if mode != "tls" || input["value"] != key || input["bootId"] != a.boot || input["challengeId"] != challenge || input["taskId"] != task {
						t.Fatal("response scope")
					}
					return nil, status.Error(codes.Unavailable, "应答已送达但回执丢失")
				}
				t.Fatalf("unexpected action: %s", r.Action)
				return nil, nil
			}
			a.onTask = func(r *pb.GetTaskRequest) (*pb.TaskStatus, error) {
				if r.GetTaskId() != task {
					t.Fatal("lost original task id")
				}
				return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Java, Action: "java.install", State: pb.TaskState_TASK_STATE_RUNNING, Progress: &pb.TaskProgress{Phase: "awaitingKey"}}, nil
			}
			if _, err := s.InstallJava(ctx, actor, "", a.node, req, Target{"sponsor", 21, "ga"}, false, approved); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				reopened := New(s.db, s.wire, s.audit, nil, filepath.Dir(path))
				row, err := s.db.EnvironmentOperation(ctx, req)
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(row.Data), key) || strings.Contains(string(row.Data), challenge) {
					t.Fatal("secret or challenge persisted")
				}
				if err := reopened.reconcile(ctx, row); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "tls" && sent != 1 || mode != "tls" && sent != 0 {
				t.Fatalf("unexpected responses: %d", sent)
			}
		})
	}
}

func TestEnvironmentRunnerCanClearWithoutJavaPlugin(t *testing.T) {
	s, a, _, _ := environmentFixture(t)
	a.actions = []*pb.Capability{{PluginId: instancewire.Native, Actions: []*pb.Action{
		ac("instance.controlCapabilities", false, nil), ac("instance.environmentCheck", false, nil),
		ac("instance.save", false, envProps(map[string]any{"config": envProps(map[string]any{"environmentId": map[string]any{
			"oneOf": []any{map[string]any{"type": "string", "format": "uuid"}, map[string]any{"type": "null"}},
		}})})),
	}}}
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		if r.Action != "instance.controlCapabilities" {
			t.Fatal(r.Action)
		}
		return syncReply(r, map[string]any{"javaHome": true}), nil
	}
	if err := os.MkdirAll(filepath.Join(s.key.dir, "star-download-key"), 0o700); err != nil {
		t.Fatal(err)
	}
	v, err := s.Read(t.Context(), a.node)
	if err != nil || v.StarKeyError == "" || v.Configured || !v.Java.BindingReady || v.Java.Status != "notInstalled" || len(v.Java.Installations) != 0 {
		t.Fatal(v.Java, err)
	}
}

func TestImageManagedJavaListsBindingsWithoutOfferingDownload(t *testing.T) {
	s, a, _, actor := environmentFixture(t)
	a.actions = a.actions[:1]
	ctx, jdk := t.Context(), uuid.NewString()
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "java.catalog":
			if len(r.Input.GetFields()) != 0 {
				return syncReply(r, map[string]any{"available": false, "target": r.Input.AsMap(), "archive": nil}), nil
			}
			return syncReply(r, map[string]any{"os": "linux", "arch": "x86_64", "imageManaged": true, "presets": []any{}, "providers": []any{}}), nil
		case "java.list":
			return syncReply(r, map[string]any{"installations": []any{javaItem(jdk)}}), nil
		default:
			t.Fatalf("镜像 JDK 不应派发管理动作：%s", r.Action)
			return nil, nil
		}
	}
	v, err := s.Read(ctx, a.node)
	if err != nil || !v.Java.ImageManaged || v.Java.Status != "ready" || v.Java.UninstallSupported || len(v.Java.Presets) != 0 || len(v.Java.Providers) != 0 ||
		len(v.Java.Installations) != 1 || v.Java.Installations[0].ID != jdk || v.Java.Installations[0].Major != 21 {
		t.Fatal(v.Java, err)
	}
	if _, err := s.InstallJava(ctx, actor, "", a.node, uuid.NewString(), Target{"sponsor", 21, "ga"}, false, approved); err == nil {
		t.Fatal("不得提交镜像 JDK 下载")
	}
}

func TestEnvironmentDockerStatusAndExactReceipt(t *testing.T) {
	s, a, _, actor := environmentFixture(t)
	ctx := t.Context()
	image := images[1]
	const pullReference = "xiaozhu674/game_container:minecraft-java-latest"
	iid := "sha256:" + strings.Repeat("a", 64)
	task, req := uuid.NewString(), uuid.NewString()
	local := false
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "java.catalog":
			if len(r.Input.GetFields()) != 0 {
				return catalogMatch(r), nil
			}
			return syncReply(r, map[string]any{"os": "linux", "arch": "x86_64", "presets": []any{21}, "providers": []any{map[string]any{"id": "sponsor", "label": "星辰", "channels": []any{"ga"}}}}), nil
		case "java.list":
			return syncReply(r, map[string]any{"installations": []any{map[string]any{"environmentId": uuid.NewString(), "state": "unavailable"}}}), nil
		case "engine.probe":
			return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": "engine-1", "registryMirrors": []any{"https://mirror.test", "https://secret@mirror.test", "https://mirror.test/?key=secret"}}), nil
		case "image.list":
			values := []any{}
			if local {
				values = append(values, map[string]any{"id": iid, "tags": []any{pullReference}})
			}
			return syncReply(r, map[string]any{"images": values}), nil
		case "image.pull":
			if got := r.Input.AsMap()["reference"]; got != pullReference {
				t.Errorf("安装必须下发不指定仓库域名的引用，得到 %v", got)
				return nil, status.Error(codes.InvalidArgument, "镜像引用错误")
			}
			return taskReply(r, task), nil
		}
		t.Fatalf("unexpected action: %s", r.Action)
		return nil, nil
	}
	if v, err := s.Read(ctx, a.node); err != nil || v.Docker == nil || !slices.Equal(v.Docker.Mirrors, []string{"https://mirror.test"}) || v.Docker.Images[1].Reference != pullReference || v.Docker.Images[1].Status != "missing" || len(v.Java.Installations) != 1 {
		t.Fatalf("initial: %#v %v", v, err)
	}
	if _, err := s.InstallImage(ctx, actor, "", a.node, req, image.ID, false, false, approved); err != nil {
		t.Fatal(err)
	}
	local = true
	for _, tc := range []struct{ reference, platform, expected string }{
		{"other-registry.test/" + pullReference, "linux/amd64", "tagPresent"},
		{pullReference, "linux/arm64", "tagPresent"},
		{"docker.io/" + pullReference, "linux/amd64", "installed"},
	} {
		a.onTask = func(_ *pb.GetTaskRequest) (*pb.TaskStatus, error) {
			return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Docker, Action: "image.pull", State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(map[string]any{"reference": tc.reference, "id": iid, "platform": tc.platform, "alreadyInstalled": false, "digests": []any{}})}, nil
		}
		row, err := s.db.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		v, err := s.Read(ctx, a.node)
		if err != nil || v.Docker.Images[1].Status != tc.expected {
			t.Fatalf("receipt state: %#v %v", v.Docker, err)
		}
	}
}

func TestEnvironmentBedrockOfficialImageAndRegistryIdentity(t *testing.T) {
	if image := images[2]; image.ID != instancewire.BedrockImageID || image.Reference != "ubuntu:22.04" || !sameDockerTag(image.Reference, instancewire.BedrockImage) {
		t.Fatal(image)
	}
	for _, refs := range [][2]string{
		{"ghcr.io/team/game:v1", "docker.io/ghcr.io/team/game:v1"},
		{"ghcr.io/library/ubuntu:22.04", "ubuntu:22.04"},
		{"ubuntu:22.04", "ubuntu:24.04"},
	} {
		if sameDockerTag(refs[0], refs[1]) {
			t.Fatal("不能混淆不同镜像", refs)
		}
	}
}

func TestEnvironmentDockerUpdateClaimsInstallTargetAndVerifiesReceipt(t *testing.T) {
	s, a, path, actor := environmentFixture(t)
	ctx := t.Context()
	otherDB, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer otherDB.Close()
	other := New(otherDB, s.wire, s.audit, nil, filepath.Dir(path))
	image := images[0]
	const pullReference = "xiaozhu674/game_container:steam-games-latest"
	iid := "sha256:" + strings.Repeat("a", 64)
	engine := "engine-1"
	local := false
	req, task := uuid.NewString(), uuid.NewString()
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var submissions atomic.Int32
	a.onInvoke = func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
		switch r.Action {
		case "engine.probe":
			return syncReply(r, map[string]any{"ready": true, "status": "ready", "linuxAmd64": true, "engineId": engine}), nil
		case "image.list":
			rows := []any{}
			if local {
				rows = append(rows, map[string]any{"id": iid, "tags": []any{image.Reference}})
			}
			return syncReply(r, map[string]any{"images": rows}), nil
		case "image.pull":
			in := r.Input.AsMap()
			if submissions.Add(1) != 1 || r.RequestId != req || in["reference"] != pullReference || in["update"] != true || in["engineId"] != engine {
				t.Errorf("invalid or duplicate dispatch: %v", in)
				return nil, status.Error(codes.InvalidArgument, "invalid update")
			}
			close(entered)
			<-release
			return taskReply(r, task), nil
		default:
			return nil, status.Error(codes.Unimplemented, "unexpected action")
		}
	}
	if _, err := s.InstallImage(ctx, actor, "", a.node, req, image.ID, true, false, approved); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("旧节点不应降级为旧安装: %v", err)
	}
	pull := a.actions[1].Actions[2]
	pull.InputSchema = fields(envProps(map[string]any{"reference": map[string]any{"type": "string"}, "update": map[string]any{"type": "boolean"}, "engineId": map[string]any{"type": "string"}}))
	pull.OutputSchema = fields(envProps(map[string]any{"updated": map[string]any{"type": "boolean"}}))
	if _, err := s.InstallImage(ctx, actor, "", a.node, req, image.ID, true, false, approved); !errors.Is(err, ErrInvalid) {
		t.Fatalf("缺标签不应顺带安装: %v", err)
	}
	local = true
	go func() {
		v, err := s.InstallImage(ctx, actor, "", a.node, req, image.ID, true, false, approved)
		if err == nil && (v.Action != "update" || v.TaskID != task) {
			err = errors.New("未保留更新动作或任务编号")
		}
		done <- err
	}()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("未派发更新: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("等待更新派发超时")
	}
	if v, err := other.InstallImage(ctx, actor, "", a.node, req, image.ID, true, false, approved); err != nil || v.Action != "update" {
		t.Errorf("相同更新请求应对账: %#v %v", v, err)
	}
	for _, id := range []string{req, uuid.NewString()} {
		if _, err := other.InstallImage(ctx, actor, "", a.node, id, image.ID, false, false, approved); !errors.Is(err, store.ErrEnvironmentClaim) {
			t.Errorf("安装和更新争用同一个目标: %v", err)
		}
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	out := map[string]any{"reference": pullReference, "id": iid, "platform": "linux/amd64", "alreadyInstalled": true, "digests": []any{}}
	a.onTask = func(_ *pb.GetTaskRequest) (*pb.TaskStatus, error) {
		return &pb.TaskStatus{TaskId: task, RequestId: req, PluginId: instancewire.Docker, Action: "image.pull", State: pb.TaskState_TASK_STATE_SUCCEEDED, Output: fields(out)}, nil
	}
	for _, step := range []struct{ engine, phase string }{{"engine-1", "running"}, {"engine-2", "running"}, {"engine-1", "succeeded"}} {
		engine = step.engine
		row, err := otherDB.EnvironmentOperation(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.reconcile(ctx, row); err != nil {
			t.Fatal(err)
		}
		v, err := other.InstallImage(ctx, actor, "", a.node, req, image.ID, true, false, approved)
		if err != nil || v.Phase != step.phase || step.phase == "succeeded" && !strings.Contains(v.Message, "镜像 ID 未变化") {
			t.Fatalf("终态核对: %#v %v", v, err)
		}
		out["updated"] = false
	}
	caps, err := s.wire.Declarations(ctx, a.node)
	if err != nil {
		t.Fatal(err)
	}
	n, err := s.db.Node(ctx, a.node)
	if err != nil {
		t.Fatal(err)
	}
	view := s.readDocker(ctx, s.wire, n, caps)
	row, err := otherDB.EnvironmentOperation(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := readOperation(row)
	if err != nil {
		t.Fatal(err)
	}
	iid = "sha256:" + strings.Repeat("b", 64)
	out["id"], out["updated"] = iid, true
	if ok, _ := s.acceptResult(ctx, s.wire, n, &updated, out); !ok || updated.ImageID != iid || !strings.Contains(updated.Message, "镜像已更新") {
		t.Fatalf("未核验已变化的镜像 ID: %#v", updated)
	}
	entries, err := s.audit.List(ctx, actor.ID, 0, 5)
	if err != nil || !view.UpdateSupported || view.image(image.ID).Status != "installed" || submissions.Load() != 1 || len(entries) != 1 || entries[0].Operation != "updateDockerImage" || entries[0].Outcome != "success" || entries[0].Transport != "rest" {
		t.Fatalf("更新核验与审计: %#v / %v / %v", view, entries, err)
	}
}

func TestEnvironmentJavaFailureStagesAreRedacted(t *testing.T) {
	for mark, hint := range map[string]string{
		"[JDK_PREPARE]": "准备 JDK 安装目录", "[JDK_RESOLVE]": "解析匹配", "[JDK_DOWNLOAD]": "JDK 下载失败",
		"[JDK_ARCHIVE]": "归档解包失败", "[JDK_VERIFY]": "未通过校验", "[JDK_PUBLISH]": "无法发布",
	} {
		got := failure("java", mark+" https://private.test/path?key=secret /private/path")
		if !strings.Contains(got, hint) || strings.Contains(got, "private") || strings.Contains(got, "secret") {
			t.Errorf("%s: %q", mark, got)
		}
	}
	if got := failure("java", "No such file or directory (os error 2)"); !strings.Contains(got, "旧插件未记录失败阶段") {
		t.Fatal(got)
	}
}
