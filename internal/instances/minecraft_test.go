package instances

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type minecraftTestWire struct {
	*steamWire
	node, request  string
	queries, calls []string
	payload, save  map[string]any
	saveProvider   string
	reads          int
	environment    map[string]any
	jdkMajor       int
}

func (w *minecraftTestWire) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	if node != w.node {
		return instancewire.Caps{}, errors.New("读错节点")
	}
	return w.steamWire.Capabilities(ctx, node)
}

func (w *minecraftTestWire) Call(ctx context.Context, node, plugin, action, key string, input map[string]any) (map[string]any, error) {
	if node != w.node || action == "instance.save" && (plugin != w.saveProvider || key != w.request) || action == "environment.get" && plugin != instancewire.Minecraft {
		return nil, errors.New("同步调用串到另一目标或动作")
	}
	w.calls = append(w.calls, action)
	if action == "instance.save" {
		w.save = input
	}
	return w.steamWire.Call(ctx, node, plugin, action, key, input)
}

func (w *minecraftTestWire) Get(_ context.Context, node, provider, id string) (instancewire.Snapshot, error) {
	w.reads++
	if node != w.node || provider != w.saveProvider || id != catalogString(w.save, "createId") {
		return instancewire.Snapshot{}, errors.New("实例读回串到另一目标")
	}
	return w.snap, nil
}

func (w *minecraftTestWire) Submit(_ context.Context, node, plugin, action, request string, payload map[string]any) (string, error) {
	if node != w.node || plugin != instancewire.Minecraft || action != "deployment.run" || request != w.request {
		return "", errors.New("提交键错误")
	}
	w.submits++
	w.payload = payload
	return "", context.DeadlineExceeded
}

func (w *minecraftTestWire) Task(_ context.Context, node, plugin, action, request, task string) (instancewire.TaskResult, error) {
	if node != w.node || plugin != instancewire.Minecraft || action != "deployment.run" || request != w.request {
		return instancewire.TaskResult{}, errors.New("核查串到另一节点或任务")
	}
	w.queries = append(w.queries, task)
	return w.task, nil
}

func minecraftFixture(t *testing.T, os string) (*Service, *minecraftTestWire, Actor, MinecraftRequest) {
	t.Helper()
	s, steam, a, old := steamFixture(t)
	w := &minecraftTestWire{steamWire: steam, node: old.NodeID, request: old.RequestID, saveProvider: instancewire.Native, jdkMajor: 21}
	s.wire = w
	jdk := operationID()
	w.c.OS, w.c.NativeCreate, w.c.JavaHome = os, true, true
	w.c.Modes, w.c.ByMode = []string{"native", "pty"}, map[string]instancewire.ModeCaps{"native": {ManagedStdin: true}, "pty": {Terminal: true, GracefulStop: true}}
	w.environment = map[string]any{"deploymentSchema": float64(2), "platform": os, "arch": "x86_64", "supported": true, "networkEgress": map[string]any{"ready": true}, "managedJdk": map[string]any{"ready": true}}
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "environment.get":
			return w.environment, nil
		case "catalog.get":
			return map[string]any{"source": "msl", "core": "fabric", "versions": []any{"1.21.4"}, "minecraftVersion": "1.21.4", "javaMajor": float64(21), "build": "0.16.9", "fabric": map[string]any{"loader": "0.16.9"}}, nil
		case "java.list":
			return map[string]any{"installations": []any{map[string]any{"environmentId": jdk, "major": float64(w.jdkMajor), "version": fmt.Sprintf("%d.0.2", w.jdkMajor), "provider": "adoptium", "os": os, "arch": "x86_64", "state": "ready"}}}, nil
		case "instance.save":
			w.saves++
			id := catalogString(in, "createId")
			if !catalogRemoteID(id) || id == w.request {
				t.Fatal("未使用已持久化的创建编号", in)
			}
			out := catalogReply(id, 1, in)
			var err error
			w.snap, err = instancewire.DecodeSnapshot(w.saveProvider, out)
			if err != nil {
				t.Fatal(err)
			}
			return nil, context.DeadlineExceeded
		default:
			t.Fatalf("意外同步动作 %s", action)
			return nil, nil
		}
	}
	dir := "/games/我的世界"
	instance := &MinecraftInstance{Mode: "pty"}
	if os == "windows" {
		dir = `D:\Game Servers\Minecraft`
		instance.StopInput = "stop\r\n"
	}
	return s, w, a, MinecraftRequest{RequestID: old.RequestID, NodeID: old.NodeID, Core: "fabric", MinecraftVersion: "1.21.4", Build: "0.16.9", InstanceName: "我的世界", Directory: dir, AcceptEULA: true, Memory: MinecraftMemory{1024, 2048}, Runtime: &MinecraftRuntime{Kind: "managedJdk", EnvironmentID: jdk}, Instance: instance}
}

func minecraftTestReceipt(in MinecraftRequest, program string) map[string]any {
	var build any
	if in.Build != "" {
		build = in.Build
	}
	args := []any{"-Xms1024M", "-Xmx2048M", "-jar", "server.jar", "nogui"}
	out := map[string]any{
		"status": "deployed", "core": in.Core, "minecraftVersion": in.MinecraftVersion, "build": build, "directory": in.Directory,
		"java": map[string]any{"program": program, "major": float64(21)}, "eula": map[string]any{"written": true},
		"serverProperties": map[string]any{"written": false, "preserved": true},
		"instanceTemplate": map[string]any{"provider": instancewire.Native, "action": "instance.save", "createIdRequired": true, "name": in.InstanceName,
			"input": map[string]any{"name": in.InstanceName, "config": map[string]any{"mode": "native", "program": program, "args": args, "cwd": in.Directory, "managedStdin": true, "recordLogs": true}}},
	}
	if in.Runtime != nil {
		runtime := map[string]any{"kind": in.Runtime.Kind}
		if in.Runtime.Kind == "managedJdk" {
			runtime["environmentId"] = in.Runtime.EnvironmentID
		} else {
			runtime["engineId"], runtime["expectedImageId"] = in.Runtime.EngineID, in.Runtime.ExpectedImageID
		}
		out["runtime"] = runtime
		out["artifact"] = map[string]any{"file": "server.jar"}
		out["launch"] = map[string]any{"program": program, "args": args, "relativeArtifacts": []any{"server.jar"}}
	}
	return out
}

func TestMinecraftDeployAndSaveRecoverWithoutReplay(t *testing.T) {
	for _, os := range []string{"linux", "windows"} {
		t.Run(os, func(t *testing.T) {
			ctx := t.Context()
			s, w, a, req := minecraftFixture(t, os)
			program, transport := "java", "rest"
			if os == "windows" {
				// 多节点时在另一登记上有其他节点；所有请求仍只应进入已选登记。
				if err := s.db.AddNode(ctx, store.Node{ID: operationID(), Name: "其他节点"}, s.now()); err != nil {
					t.Fatal(err)
				}
			} else {
				a.SessionID, transport = "key:fixture", "mcp"
			}
			v, err := s.StartMinecraft(ctx, a, req)
			if err != nil || v.Phase != "needsReview" || v.InstanceID != "" || w.submits != 1 || w.payload["runtime"] != req.Runtime || w.payload["javaPath"] != nil || w.payload["acceptEula"] != true || w.payload["directory"] != req.Directory {
				t.Fatal(v, err, w.payload)
			}
			if _, err := s.SteamStatus(ctx, a, req.RequestID); !errors.Is(err, ErrNotFound) {
				t.Fatal("Steam 接口不读取 Minecraft 回执", err)
			}
			if again, err := s.StartMinecraft(ctx, a, req); err != nil || again != v || w.submits != 1 {
				t.Fatal(again, err, w.submits)
			}
			moved := req
			moved.Directory += "-other"
			if _, err := s.StartMinecraft(ctx, a, moved); !errors.Is(err, ErrConflict) {
				t.Fatal("另一载荷复用请求号", err)
			}
			s = New(s.db, w, s.history, nil)
			poll := func(phase string) MinecraftView {
				t.Helper()
				if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
					t.Fatal(err)
				}
				got, err := s.MinecraftStatus(ctx, a, req.RequestID)
				if err != nil || got.Phase != phase || phase != "succeeded" && got.InstanceID != "" {
					t.Fatal(got, err, phase)
				}
				return got
			}
			w.task.Progress = &pb.TaskProgress{Phase: "downloading", BytesTransferred: 16, TotalBytes: new(uint64(64))}
			if got := poll("running"); w.queries[0] != "" || got.Progress == nil || got.Progress.TotalBytes != "64" {
				t.Fatal(got, w.queries)
			}
			w.task.State = "succeeded"
			w.task.Result = map[string]any{"status": "eulaRequired"}
			poll("needsReview")
			w.task.Result = minecraftTestReceipt(req, program)
			w.task.Result["directory"] = req.Directory + "-different"
			poll("needsReview")
			if w.saves != 0 {
				t.Fatal("非最终匹配回执不应保存实例")
			}
			w.task.Result["directory"] = req.Directory
			binding := w.task.Result["runtime"].(map[string]any)
			binding["environmentId"] = operationID()
			poll("needsReview")
			if w.saves != 0 {
				t.Fatal("串到另一 JDK 的回执不能创建实例")
			}
			binding["environmentId"] = req.Runtime.EnvironmentID
			poll("needsReview") // 节点已保存；丢回执后只能核查预置编号。
			w.snap.State = "running"
			poll("needsReview")
			w.snap.State = "stopped"
			got := poll("succeeded")
			rec, err := s.load(ctx, got.InstanceID)
			cfg := w.save["config"].(map[string]any)
			if cfg["environmentId"] != req.Runtime.EnvironmentID || cfg["program"] != "java" || cfg["managedStdin"] != nil {
				t.Fatal("实例未绑定受管 JDK 或 PTY 误传受管输入", cfg)
			}
			if err != nil || rec.Mode != "pty" || rec.StopInput != "stop" || rec.State != "stopped" || rec.Provider != instancewire.Native || rec.GamePresetID != "builtin:fabric" || rec.WorkDir != req.Directory || rec.SteamDirectory != "" || w.saves != 1 || w.submits != 1 || !got.ServerPropertiesPreserved {
				t.Fatal(rec, got, err, w.saves, w.submits)
			}
			poll("succeeded")
			cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
			if err != nil || len(cards) != 1 || cards[0].Type != "minecraft.install" || cards[0].Status != "succeeded" {
				t.Fatal(cards, err)
			}
			entries, err := s.history.List(ctx, 0, 0, 10)
			jsonEntries, _ := json.Marshal(entries)
			if err != nil || len(entries) != 1 || entries[0].Operation != "deployMinecraftServer" || entries[0].Transport != transport || strings.Contains(string(jsonEntries), req.Directory) {
				t.Fatal(entries, err)
			}
		})
	}
}

func TestMinecraftPreflightRequiresPermissionCapabilitiesAndEULA(t *testing.T) {
	s, w, a, in := minecraftFixture(t, "linux")
	ctx := t.Context()
	user := a
	user.User.Role = "user"
	if _, err := s.MinecraftEnvironment(ctx, user, in.NodeID); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	in.AcceptEULA = false
	if _, err := s.StartMinecraft(ctx, a, in); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	in.AcceptEULA = true
	w.c.MinecraftProblem = "minecraft.deployment 未安装"
	env, err := s.MinecraftEnvironment(ctx, a, in.NodeID)
	if err != nil || env.Ready || env.Blockers[0]["code"] != "minecraftPlugin" {
		t.Fatal(env, err)
	}
	if _, err := s.StartMinecraft(ctx, a, in); !errors.Is(err, ErrInvalid) || len(w.calls) != 0 || w.submits != 0 {
		t.Fatal(err, w.calls, w.submits)
	}
	if entries, err := s.history.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatal("只读和未受理操作不产生审计", entries, err)
	}
}

func TestMinecraftDeploymentRequiresCommandStop(t *testing.T) {
	for _, mode := range []string{"pty", "docker"} {
		t.Run(mode, func(t *testing.T) {
			s, w, a, req := minecraftFixture(t, "linux")
			if mode == "docker" {
				minecraftDockerFixture(w, &req)
			}
			ctx := t.Context()
			env, err := s.MinecraftEnvironment(ctx, a, req.NodeID)
			if err != nil || !env.Ready || !reflect.DeepEqual(env.Runtimes[0].Modes, []string{"pty"}) {
				t.Fatal(env, err)
			}
			for _, text := range []string{"say 已关服\nstop", "^C", "stop\r\r", "stop "} {
				req.Instance.StopInput = text
				if _, err := s.StartMinecraft(ctx, a, req); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "固定为 stop") || w.submits != 0 {
					t.Fatal(text, err, w.submits)
				}
			}
			req.Instance.StopInput = ""
			if mode == "pty" {
				req.Instance.Mode = "native"
				if _, err := s.StartMinecraft(ctx, a, req); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "必须用 PTY") || w.submits != 0 {
					t.Fatal(err, w.submits)
				}
				req.Instance.Mode = "pty"
			}
			caps := w.c.ByMode[mode]
			caps.GracefulStop, caps.StopInput = false, false
			w.c.ByMode[mode] = caps
			env, err = s.MinecraftEnvironment(ctx, a, req.NodeID)
			if err != nil || !strings.Contains(fmt.Sprint(env.Blockers), "命令停机") {
				t.Fatal(env, err)
			}
			if _, err := s.StartMinecraft(ctx, a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
				t.Fatal(err, w.submits)
			}
		})
	}
}

func TestMinecraftDirectoryResolvesFileScopeButKeepsExplicitHostPaths(t *testing.T) {
	_, w, a, in := minecraftFixture(t, "linux")
	w.c.FileRoot, w.c.DirectoryBinding, w.c.DirectoryGeneration = "/", true, "current-generation"
	in.Directory, in.DirectoryView, in.DirectoryGeneration = "/games/new-world", "file", w.c.DirectoryGeneration
	w.call = func(action, _ string, data map[string]any) (map[string]any, error) {
		if action != "file.resolveDirectory" || data["view"] != "file" {
			t.Fatal("登记前不准创建目录", action, data)
		}
		switch data["path"] {
		case in.Directory:
			return nil, status.Error(codes.NotFound, "目录尚未存在")
		case "/games":
			return map[string]any{"nodeId": in.NodeID, "binding": map[string]any{"filePath": "/games", "hostPath": "/approved/games", "generation": w.c.DirectoryGeneration, "proof": map[string]any{"identity": "verified"}, "canRemove": true}}, nil
		default:
			t.Fatal(data)
			return nil, nil
		}
	}
	ctx := t.Context()
	if dir, err := minecraftDirectory(ctx, w, a, w.c, in); err != nil || dir != "/approved/games/new-world" || len(w.calls) != 2 {
		t.Fatal(dir, err, w.calls)
	}
	in.DirectoryGeneration = "old-generation"
	if dir, err := minecraftDirectory(ctx, w, a, w.c, in); err == nil || dir != "" || len(w.calls) != 2 {
		t.Fatal("旧授权不应查询或派发", dir, err, w.calls)
	}
	in.Directory, in.DirectoryView, in.DirectoryGeneration = "/elsewhere/mc", "", ""
	if dir, err := minecraftDirectory(ctx, w, a, w.c, in); err != nil || dir != in.Directory || len(w.calls) != 2 {
		t.Fatal("宿主路径不额外经文件授权", dir, err)
	}
	for _, root := range []string{`C:\`, `\\server\share`, `\\?\UNC\server\share`} {
		if !minecraftVolumeRoot("windows", root) {
			t.Fatal("未拒绝卷根", root)
		}
	}
	if minecraftVolumeRoot("windows", `\\server\share\my game`) {
		t.Fatal("不应拒绝正常 UNC 子目录")
	}
}

func TestMinecraftLegacyReceiptAndReplay(t *testing.T) {
	s, w, a, in := minecraftFixture(t, "linux")
	ctx := t.Context()
	in.Runtime, in.Instance, in.JavaPath = nil, nil, "/opt/jre/bin/java"
	if _, err := s.StartMinecraft(ctx, a, in); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("新部署不能使用旧 JVM 路径", err)
	}
	node, err := s.db.Node(ctx, in.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(in)
	op := steamOperation{SteamView: SteamView{OperationID: in.RequestID, NodeID: in.NodeID, Action: minecraftInstall, Phase: "running", TaskID: w.task.TaskID},
		User: a.User, Digest: sha256.Sum256(raw), RemoteID: operationID(), Provider: instancewire.Native, Platform: "linux", Name: in.InstanceName, Directory: in.Directory,
		Minecraft: &minecraftOperation{Registration: node.Registration, Core: in.Core, Version: in.MinecraftVersion, Build: in.Build, Memory: in.Memory, JavaPath: in.JavaPath}}
	if raw, err = json.Marshal(op); err != nil {
		t.Fatal(err)
	}
	if err := s.db.InsertSteamOperation(ctx, store.SteamRow{ID: in.RequestID, NodeID: in.NodeID, OwnerID: a.User.ID, InstanceID: op.RemoteID, DirectoryKey: in.Directory, Status: op.Phase, Data: raw, Registration: node.Registration}, nil, ""); err != nil {
		t.Fatal(err)
	}
	if got, err := s.StartMinecraft(ctx, a, in); err != nil || got.Phase != "running" || w.submits != 0 {
		t.Fatal("旧编号必须只核查不重放", got, err)
	}
	w.task.State, w.task.Result = "succeeded", minecraftTestReceipt(in, in.JavaPath)
	for range 2 {
		if err := s.reconcileSteam(ctx, in.RequestID); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.MinecraftStatus(ctx, a, in.RequestID)
	if err != nil || got.Phase != "succeeded" || got.InstanceID != op.RemoteID || w.saves != 1 || w.submits != 0 {
		t.Fatal(got, err, w.saves, w.submits)
	}
	msg := minecraftFailure("解压 Java 运行时失败：Java 运行时归档包含指向其他位置的链接条目 /private/archive")
	if !strings.Contains(msg, "解压") || strings.Contains(msg, "/private/") {
		t.Fatal(msg)
	}
}

func minecraftDockerFixture(w *minecraftTestWire, in *MinecraftRequest) {
	w.saveProvider = instancewire.Docker
	w.c.MinecraftDockerCreate = true
	w.c.Modes = append(w.c.Modes, "docker")
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, StopInput: true, Env: true, Limits: true, NetworkMode: true}
	in.Runtime = &MinecraftRuntime{Kind: "image", EngineID: "engine-1", ExpectedImageID: "sha256:" + strings.Repeat("b", 64)}
	in.Instance = &MinecraftInstance{Mode: "docker"}
	w.environment["image"] = map[string]any{"ready": true, "reference": instancewire.MinecraftImage, "engineId": in.Runtime.EngineID, "expectedImageId": in.Runtime.ExpectedImageID, "javaMajors": []any{float64(17), float64(21), float64(25)}}
}

func TestMinecraftDockerEnvironmentIsIndependentAndTracksPorts(t *testing.T) {
	s, w, a, in := minecraftFixture(t, "linux")
	ctx := t.Context()
	minecraftDockerFixture(w, &in)
	both, err := s.MinecraftEnvironment(ctx, a, in.NodeID)
	if err != nil || !both.Ready || len(both.Runtimes) != 2 {
		t.Fatal(both, err)
	}
	missing := in
	missing.Runtime = nil
	if _, err := s.StartMinecraft(ctx, a, missing); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("两类环境可用时不能替管理员选择", err)
	}
	w.c.NativeCreate, w.c.JavaHome = false, false
	w.c.Modes = []string{"docker"}
	w.calls = nil
	image, err := s.MinecraftEnvironment(ctx, a, in.NodeID)
	if err != nil || !image.Ready || len(image.Runtimes) != 1 || image.Runtimes[0].MinecraftRuntime != *in.Runtime || !reflect.DeepEqual(w.calls, []string{"environment.get"}) {
		t.Fatal(image, err, w.calls)
	}
	if _, _, _, err := s.db.SetPortPool(ctx, in.NodeID, ports.Pool{TCP: []ports.Range{{Start: 25570, End: 25570}}}); err != nil {
		t.Fatal(err)
	}
	in.Instance.StartCommand = `java21 -Dlabel="两个 字" -Dport={gsm_port25565_tcp} -jar server.jar nogui`
	in.Instance.Config = map[string]any{"ports": []any{map[string]any{"containerPort": float64(25565), "autoHostPort": true}}, "env": map[string]any{"GAME_TAG": "不记入审计"},
		"mounts": []any{map[string]any{"useWorkDir": true, "target": "/backup"}}}
	v, err := s.StartMinecraft(ctx, a, in)
	if err != nil || v.Phase != "needsReview" || w.submits != 1 || w.payload["instance"] != nil || w.payload["startCommand"] != nil {
		t.Fatal(v, err, w.payload)
	}
	claim := func(status string) {
		t.Helper()
		snap, err := s.db.PortSnapshot(ctx, in.NodeID)
		if items := snap.Claims[25570]; err != nil || len(items) == 0 || items[0].Status != status || items[0].Operation != in.RequestID {
			t.Fatal(snap, err, status)
		}
	}
	claim("needsReview")
	w.task.State, w.task.Result = "succeeded", minecraftTestReceipt(in, "java21")
	for range 2 {
		if err := s.reconcileSteam(ctx, in.RequestID); err != nil {
			t.Fatal(err)
		}
	}
	v, err = s.MinecraftStatus(ctx, a, in.RequestID)
	if err != nil || v.Phase != "succeeded" || w.saves != 1 || w.reads != 1 {
		t.Fatal(v, err, w.saves, w.reads)
	}
	cfg := w.save["config"].(map[string]any)
	if w.save["expectedEngineId"] != in.Runtime.EngineID || w.save["expectedImageId"] != in.Runtime.ExpectedImageID || cfg["image"] != instancewire.MinecraftImage || cfg["workingDir"] != "/data" || cfg["environmentId"] != nil ||
		!reflect.DeepEqual(cfg["args"], []any{"java21", "-Dlabel=两个 字", "-Dport=25570", "-jar", "server.jar", "nogui"}) {
		t.Fatal(w.save)
	}
	claim("assigned")
	rec, err := s.load(ctx, v.InstanceID)
	if err != nil || rec.Ports == nil || len(rec.Ports.Assignments) != 1 || rec.Ports.Digest == "" || rec.StopInput != "stop" || rec.Provider != instancewire.Docker {
		t.Fatal(rec, err)
	}
	audit, _ := s.history.List(ctx, 0, 0, 10)
	text, _ := json.Marshal(audit)
	if len(audit) != 1 || strings.Contains(string(text), "-Dlabel") || strings.Contains(string(text), "GAME_TAG") {
		t.Fatal(audit)
	}
}

func TestMinecraftRejectsMismatchedJdkAndUnsafeDockerConfig(t *testing.T) {
	s, w, a, in := minecraftFixture(t, "linux")
	ctx := t.Context()
	w.jdkMajor = 25
	if _, err := s.StartMinecraft(ctx, a, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "Java 21") || w.submits != 0 {
		t.Fatal(err, w.submits)
	}
	image, err := s.MinecraftEnvironment(ctx, a, in.NodeID)
	if err != nil || !image.Ready || len(image.Runtimes) != 1 || image.Runtimes[0].Kind != "managedJdk" {
		t.Fatal(image, err)
	}
	minecraftDockerFixture(w, &in)
	for _, cfg := range []map[string]any{
		{"networkMode": "host", "ports": []any{map[string]any{"containerPort": 25565, "hostPort": 25565}}},
		{"mounts": []any{map[string]any{"source": "/tmp", "target": "/etc/../data/logs"}}},
		{"mounts": []any{map[string]any{"source": "/tmp", "target": "/"}}},
		{"image": "other"},
	} {
		in.Instance.Config = cfg
		if _, err := s.StartMinecraft(ctx, a, in); !errors.Is(err, ErrInvalid) || w.submits != 0 {
			t.Fatal(cfg, err, w.submits)
		}
	}
	in.Instance.Config = map[string]any{"networkMode": "host", "ports": []any{}, "mounts": []any{map[string]any{"source": "/tmp/shared", "target": "/dataset", "readOnly": true}}}
	if _, err := s.StartMinecraft(ctx, a, in); err != nil || w.submits != 1 {
		t.Fatal("显式移除映射后的 Host 与相邻挂载应放行", err, w.submits)
	}
}

func TestMinecraftDockerImageChangeAndCreateIdConflict(t *testing.T) {
	for _, exists := range []bool{false, true} {
		t.Run(fmt.Sprint(exists), func(t *testing.T) {
			s, w, a, in := minecraftFixture(t, "linux")
			ctx := t.Context()
			minecraftDockerFixture(w, &in)
			call := w.call
			w.call = func(action, key string, data map[string]any) (map[string]any, error) {
				if action != "instance.save" {
					return call(action, key, data)
				}
				w.saves++
				if exists {
					return nil, status.Error(codes.InvalidArgument, "createId 对应的实例已存在，未修改定义；请查询原实例")
				}
				return nil, status.Error(codes.FailedPrecondition, "[MC_IMAGE_CHANGED] raw engine diag /hidden")
			}
			in.Server = &MinecraftServer{Port: 25571, MaxPlayers: 20, OnlineMode: new(true), MOTD: new("测试"), LevelName: "world"}
			if _, _, _, err := s.db.SetPortPool(ctx, in.NodeID, ports.Pool{TCP: []ports.Range{{Start: 25571, End: 25571}}}); err != nil {
				t.Fatal(err)
			}
			if start, err := s.StartMinecraft(ctx, a, in); err != nil || start.Phase != "needsReview" {
				t.Fatal(start, err)
			}
			w.task.State, w.task.Result = "succeeded", minecraftTestReceipt(in, "java21")
			for range 2 {
				if err := s.reconcileSteam(ctx, in.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := s.MinecraftStatus(ctx, a, in.RequestID)
			if err != nil || got.InstanceID != "" || w.saves != 1 || strings.Contains(got.Error, "/hidden") {
				t.Fatal(got, err, w.saves)
			}
			cfg := w.save["config"].(map[string]any)
			bindings := ports.DockerBindings(cfg)
			if len(bindings) != 1 || bindings[25571] != ports.TCP || !reflect.DeepEqual(cfg["args"], []any{"java21", "-Xms1024M", "-Xmx2048M", "-jar", "server.jar", "nogui"}) {
				t.Fatal("Bridge 默认同口映射与命令不符", cfg)
			}
			snap, err := s.db.PortSnapshot(ctx, in.NodeID)
			if err != nil {
				t.Fatal(err)
			}
			items := snap.Claims[25571]
			if exists && (got.Phase != "needsReview" || w.reads != 1 || len(items) != 1 || items[0].Status != ports.NeedsReview) || !exists && (got.Phase != "failed" || len(items) != 0 || !strings.Contains(got.Error, "镜像")) {
				t.Fatal(got, items, w.reads)
			}
		})
	}
}

func TestMinecraftCatalogProjectsOnlyVerifiedFields(t *testing.T) {
	for _, v := range []struct {
		core, source, key, field string
		build                    any
		want                     string
	}{
		{"vanilla", "mojang", "server", "url", "https://example.invalid/signed", ""},
		{"paper", "papermc", "artifact", "build", float64(123), "123"},
		{"fabric", "msl", "fabric", "loader", "0.16.9", "0.16.9"},
		{"forge", "forge", "forge", "version", "52.0.1", "52.0.1"},
	} {
		out := map[string]any{"core": v.core, "source": v.source, "versions": []any{"1.21.4", "1.21.4", "<malformed>"}, "minecraftVersion": "1.21.4", "javaMajor": float64(21), v.key: map[string]any{v.field: v.build, "untrusted": "secret"}, "home": "raw-upstream"}
		catalog, err := projectMinecraftCatalog("node", v.core, "1.21.4", out)
		if err != nil || catalog.NodeID != "node" || len(catalog.Versions) != 1 || catalog.ResolvedBuild != v.want || catalog.Home != minecraftHome {
			t.Fatal(v.core, catalog, err)
		}
		b, _ := json.Marshal(catalog)
		if strings.Contains(string(b), "raw-upstream") || strings.Contains(string(b), "signed") || strings.Contains(string(b), "secret") {
			t.Fatal("泄露节点回执原文", string(b))
		}
		if _, err := projectMinecraftCatalog("node", v.core, "1.20.1", out); err == nil {
			t.Fatal("接受串到其他版本的返回")
		}
	}
}
