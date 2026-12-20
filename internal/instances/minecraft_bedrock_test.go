package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type bedrockTestWire struct {
	*minecraftTestWire
	mu             sync.Mutex
	catalogBarrier *sync.WaitGroup
	version        string
	images         map[string]string
}

func (w *bedrockTestWire) Call(ctx context.Context, node, plugin, action, key string, in map[string]any) (map[string]any, error) {
	if action == instancewire.MinecraftBedrockCatalog && w.catalogBarrier != nil {
		w.catalogBarrier.Done()
		w.catalogBarrier.Wait()
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if node != w.node {
		return nil, errors.New("错节点")
	}
	if plugin == instancewire.Docker && action == "image.inspect" {
		ref := catalogString(in, "reference")
		if id := w.images[ref]; id != "" {
			return map[string]any{"reference": ref, "engineId": "engine-1", "id": id, "os": "linux", "architecture": "amd64"}, nil
		}
		return nil, errors.New("镜像不可用")
	}
	if action == instancewire.MinecraftBedrockCatalog {
		if plugin != instancewire.Minecraft {
			return nil, errors.New("错插件")
		}
		w.calls = append(w.calls, action)
		return map[string]any{"edition": "bedrock", "serverVersion": w.version, "channel": "stable", "platform": w.c.OS + "-x86_64", "source": "mojang", "eulaUrl": minecraftEULA, "note": "https://private.invalid/secret", "downloadUrl": "https://private.invalid/token"}, nil
	}
	return w.minecraftTestWire.Call(ctx, node, plugin, action, key, in)
}
func (w *bedrockTestWire) Submit(_ context.Context, node, plugin, action, key string, in map[string]any) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if node != w.node || plugin != instancewire.Minecraft || action != instancewire.MinecraftBedrockSubmit || key != w.request {
		return "", errors.New("错提交键")
	}
	w.submits++
	w.payload = in
	return "", context.DeadlineExceeded
}
func (w *bedrockTestWire) Task(_ context.Context, node, plugin, action, key, task string) (instancewire.TaskResult, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if node != w.node || plugin != instancewire.Minecraft || action != instancewire.MinecraftBedrockDeploy || key != w.request {
		return instancewire.TaskResult{}, errors.New("必须按原 bedrock.deploy 查证")
	}
	w.queries = append(w.queries, task)
	return w.task, nil
}
func (w *bedrockTestWire) Get(ctx context.Context, node, plugin, id string) (instancewire.Snapshot, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.minecraftTestWire.Get(ctx, node, plugin, id)
}

func bedrockFixture(t *testing.T, platform string) (*Service, *bedrockTestWire, Actor, MinecraftBedrockRequest) {
	s, base, a, old := minecraftFixture(t, platform)
	w := &bedrockTestWire{minecraftTestWire: base, version: "1.21.93.1"}
	s.wire = w
	w.c.JavaHome, w.c.MinecraftDockerCreate = false, false
	w.c.MinecraftProblem = "Java 不可用"
	w.c.Modes = []string{"native", "pty"}
	w.c.ByMode = map[string]instancewire.ModeCaps{"native": {ManagedStdin: true, SendCommand: true, GracefulStop: true}, "pty": {Terminal: true, SendCommand: true, GracefulStop: true}}
	w.environment["managedJdk"] = map[string]any{"ready": false}
	w.environment["image"] = map[string]any{"ready": false}
	return s, w, a, MinecraftBedrockRequest{RequestID: old.RequestID, NodeID: old.NodeID, InstanceName: old.InstanceName, Directory: old.Directory, ServerVersion: w.version, AcceptEULA: true, Settings: DefaultMinecraftBedrockSettings()}
}

func bedrockTestReceipt(req MinecraftBedrockRequest, platform string) map[string]any {
	binary := "bedrock_server"
	protocols := []any{"tcp", "udp"}
	if platform == "windows" {
		binary += ".exe"
	}
	if req.Settings.Transport == "raknet" {
		protocols = []any{"udp"}
	}
	return map[string]any{"status": "deployed", "edition": "bedrock", "serverVersion": req.ServerVersion, "platform": platform + "-x86_64", "directory": req.Directory, "executable": catalogJoin(platform, req.Directory, binary), "serverProperties": catalogJoin(platform, req.Directory, "server.properties"), "eula": map[string]any{"accepted": true, "url": minecraftEULA}, "ports": map[string]any{"ipv4": float64(req.Settings.ServerPort), "ipv6": float64(req.Settings.ServerPortV6), "transport": req.Settings.Transport, "protocols": protocols}, "recommendedStopInput": "stop\n", "instanceTemplate": map[string]any{"provider": instancewire.Native, "action": "instance.save", "createIdRequired": true, "name": req.InstanceName, "input": map[string]any{"name": req.InstanceName, "config": minecraftBedrockConfig(platform, req.Directory, "native")}}}
}

func TestBedrockDeployAndOriginalSaveRecovery(t *testing.T) {
	for _, platform := range []string{"windows", "linux"} {
		t.Run(platform, func(t *testing.T) {
			ctx := t.Context()
			s, w, a, req := bedrockFixture(t, platform)
			if platform == "linux" {
				a.ViaMCP = true
				req.Settings.Transport = "raknet"
			} else {
				if err := s.db.AddNode(ctx, store.Node{ID: operationID(), Name: "另一节点"}, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			env, err := s.MinecraftBedrockEnvironment(ctx, a, req.NodeID)
			if err != nil || !env.Ready {
				t.Fatal(env, err)
			}
			catalog, err := s.MinecraftBedrockCatalog(ctx, a, req.NodeID)
			encoded, _ := json.Marshal(catalog)
			if err != nil || catalog.ServerVersion != req.ServerVersion || strings.Contains(string(encoded), "private.invalid") {
				t.Fatal(catalog, err)
			}
			v, err := s.StartMinecraftBedrock(ctx, a, req)
			if err != nil || v.Phase != "needsReview" || w.submits != 1 || w.payload["settings"] != req.Settings {
				t.Fatal(v, err, w.payload)
			}
			for _, key := range []string{"javaPath", "runtime", "memory", "instance", "command", "downloadUrl"} {
				if _, ok := w.payload[key]; ok {
					t.Fatal("不允许 Java/Docker/任意命令参数", key)
				}
			}
			if again, err := s.StartMinecraftBedrock(ctx, a, req); err != nil || again != v || w.submits != 1 {
				t.Fatal(again, err)
			}
			moved := req
			moved.Settings.ServerPort++
			if _, err := s.StartMinecraftBedrock(ctx, a, moved); !errors.Is(err, ErrConflict) {
				t.Fatal("同号内容冲突", err)
			}
			if _, err := s.SteamStatus(ctx, a, req.RequestID); !errors.Is(err, ErrNotFound) {
				t.Fatal(err)
			}
			if audits, err := s.history.List(ctx, 0, 0, 10); err != nil || len(audits) != 0 {
				t.Fatal("查询不审计", audits, err)
			}
			s = New(s.db, w, s.history, nil)
			w.task.State = "succeeded"
			w.task.Result = bedrockTestReceipt(req, platform)
			if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
				t.Fatal(err)
			}
			pending, err := s.MinecraftStatus(ctx, a, req.RequestID)
			if err != nil || pending.Phase != "needsReview" || w.saves != 1 || w.queries[0] != "" {
				t.Fatal(pending, err, w.saves, w.queries)
			}
			if creating, err := s.db.SteamCreating(ctx, req.NodeID, catalogString(w.save, "createId")); err != nil || !creating {
				t.Fatal("未知保存应保留创建保护", creating, err)
			}
			wrong := minecraftBedrockConfig(platform, req.Directory, "pty")
			wrong["program"] = "unexpected"
			w.snap.Config = wrong
			if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
				t.Fatal(err)
			}
			got, err := s.MinecraftStatus(ctx, a, req.RequestID)
			if err != nil || got.Phase != "needsReview" {
				t.Fatal(got, err)
			}
			w.snap.Config = minecraftBedrockConfig(platform, req.Directory, "pty")
			if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
				t.Fatal(err)
			}
			got, err = s.MinecraftStatus(ctx, a, req.RequestID)
			if err != nil || got.Phase != "succeeded" || w.saves != 1 || w.submits != 1 {
				t.Fatal(got, err, w.saves, w.submits)
			}
			rec, err := s.load(ctx, got.InstanceID)
			if err != nil || rec.Provider != instancewire.Native || rec.Mode != "pty" || rec.GamePresetID != "builtin:minecraft-bedrock" || rec.StopInput != "stop" || rec.Ports != nil || rec.SteamDirectory != "" {
				t.Fatal(rec, err)
			}
			cfg := w.save["config"].(map[string]any)
			if !reflect.DeepEqual(cfg, minecraftBedrockConfig(platform, req.Directory, "pty")) {
				t.Fatal(cfg)
			}
			audits, err := s.history.List(ctx, 0, 0, 10)
			if err != nil || len(audits) != 1 || audits[0].Operation != "deployMinecraftBedrockServer" {
				t.Fatal(audits, err)
			}
			transport := "rest"
			if platform == "linux" {
				transport = "mcp"
			}
			if audits[0].Transport != transport {
				t.Fatal(audits)
			}
			cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
			if err != nil || len(cards) != 1 || cards[0].Status != "succeeded" {
				t.Fatal(cards, err)
			}
		})
	}
}

func TestBedrockPreflightPermissionAndCapabilities(t *testing.T) {
	s, w, a, req := bedrockFixture(t, "linux")
	user := a
	user.User.Role = "user"
	if _, err := s.MinecraftBedrockEnvironment(t.Context(), user, req.NodeID); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.MinecraftBedrockCatalog(t.Context(), user, req.NodeID); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := s.StartMinecraftBedrock(t.Context(), user, req); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	for _, mutate := range []func(){func() { w.c.MinecraftBedrockProblem = "缺少插件" }, func() { w.c.NativeCreate = false }, func() { w.c.Architecture = "aarch64" }, func() { w.c.ByMode["pty"] = instancewire.ModeCaps{} }} {
		old := w.c
		old.ByMode = map[string]instancewire.ModeCaps{"native": w.c.ByMode["native"], "pty": w.c.ByMode["pty"]}
		mutate()
		env, err := s.MinecraftBedrockEnvironment(t.Context(), a, req.NodeID)
		if err != nil || env.Ready || len(env.Blockers) == 0 {
			t.Fatal(env, err)
		}
		if _, err := s.StartMinecraftBedrock(t.Context(), a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
			t.Fatal(err, w.submits)
		}
		w.c = old
	}
	req.ServerVersion = "1.20.1"
	if _, err := s.StartMinecraftBedrock(t.Context(), a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("只允许当前稳定版", err)
	}
	if audits, err := s.history.List(t.Context(), 0, 0, 10); err != nil || len(audits) != 0 {
		t.Fatal(audits, err)
	}
}

func bedrockDockerTestCaps(w *bedrockTestWire) {
	w.c.BedrockDockerInspect, w.c.MinecraftDockerCreate = true, true
	w.c.Modes = append(w.c.Modes, "docker")
	w.c.ByMode["docker"] = instancewire.ModeCaps{Terminal: true, SendCommand: true, GracefulStop: true, StopInput: true, WorkingDir: true, UDP: true}
}

func TestBedrockDockerSelectAndRecoverOriginal(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := bedrockFixture(t, "linux")
	bedrockDockerTestCaps(w)
	w.saveProvider = instancewire.Docker
	bedrockID := "sha256:" + strings.Repeat("a", 64)
	steamID := "sha256:" + strings.Repeat("b", 64)
	w.images = map[string]string{}
	for n := range 3 {
		env, err := s.MinecraftBedrockEnvironment(ctx, a, req.NodeID)
		if err != nil || !env.Ready || !slices.Equal(env.Modes, []string{"pty", "docker"}) || len(env.DockerImages) != n || (env.DockerReason != "") != (n == 0) {
			t.Fatal(env, err)
		}
		if n == 0 {
			w.images[instancewire.BedrockImage] = bedrockID
		} else if n == 1 {
			w.images[instancewire.SteamImage] = steamID
		}
	}
	req.Mode = "docker"
	if _, err := s.StartMinecraftBedrock(ctx, a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("有多个镜像时不能猜选", err)
	}
	req.ImageID, req.ExpectedImageID = instancewire.SteamImageID, bedrockID
	if _, err := s.StartMinecraftBedrock(ctx, a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal("标签变更不能转用另一个镜像", err)
	}
	req.ExpectedImageID = steamID
	if _, _, _, err := s.db.SetPortPool(ctx, req.NodeID, ports.Pool{UDP: []ports.Range{{Start: req.Settings.ServerPort, End: req.Settings.ServerPort}}}); err != nil {
		t.Fatal(err)
	}
	if got, err := s.StartMinecraftBedrock(ctx, a, req); err != nil || got.Phase != "needsReview" || w.submits != 1 {
		t.Fatal(got, err, w.submits)
	}
	other := req
	other.RequestID, other.Directory = operationID(), "/games/另一个基岩服"
	if _, err := s.StartMinecraftBedrock(ctx, a, other); !errors.Is(err, ErrConflict) || w.submits != 1 {
		t.Fatal("待核查的原部署必须继续占用端口", err, w.submits)
	}
	w.task.State, w.task.Result = "succeeded", bedrockTestReceipt(req, "linux")
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	if w.saves != 1 || w.save["expectedEngineId"] != "engine-1" || w.save["expectedImageId"] != steamID {
		t.Fatal(w.saves, w.save)
	}
	cfg := w.save["config"].(map[string]any)
	if cfg["image"] != instancewire.SteamImage || !reflect.DeepEqual(ports.DockerBindings(cfg), ports.DockerBindings(minecraftBedrockDockerConfig(instancewire.SteamImage, req.Directory, req.Settings))) {
		t.Fatal(cfg)
	}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	got, err := s.MinecraftStatus(ctx, a, req.RequestID)
	if err != nil || got.Phase != "succeeded" || w.saves != 1 {
		t.Fatal(got, err, w.saves)
	}
	record, err := s.load(ctx, got.InstanceID)
	if err != nil || record.Mode != "docker" || record.StopInput != "stop" || record.WorkDir != req.Directory || record.Ports == nil || len(record.Ports.Assignments) != 1 || record.Ports.Assignments[0].Port != req.Settings.ServerPort {
		t.Fatal(record, err)
	}
}

func TestBedrockNoDockerChoiceOnWindows(t *testing.T) {
	s, w, a, req := bedrockFixture(t, "windows")
	bedrockDockerTestCaps(w)
	env, err := s.MinecraftBedrockEnvironment(t.Context(), a, req.NodeID)
	if err != nil || !env.Ready || !slices.Equal(env.Modes, []string{"pty"}) || len(env.DockerImages) != 0 {
		t.Fatal(env, err)
	}
	req.Mode, req.ImageID, req.ExpectedImageID = "docker", instancewire.BedrockImageID, "sha256:"+strings.Repeat("a", 64)
	if _, err := s.StartMinecraftBedrock(t.Context(), a, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
		t.Fatal(err, w.submits)
	}
}

func TestBedrockSettingsAndDirectoryValidation(t *testing.T) {
	s, w, a, req := bedrockFixture(t, "linux")
	for _, mutate := range []func(*MinecraftBedrockRequest){
		func(r *MinecraftBedrockRequest) { r.AcceptEULA = false }, func(r *MinecraftBedrockRequest) { r.Settings.ServerName = "x;y" }, func(r *MinecraftBedrockRequest) { r.Settings.LevelName = ".." }, func(r *MinecraftBedrockRequest) { r.Settings.LevelName = "x/y" }, func(r *MinecraftBedrockRequest) { r.Settings.Gamemode = "hardcore" }, func(r *MinecraftBedrockRequest) { r.Settings.Difficulty = "unknown" }, func(r *MinecraftBedrockRequest) { r.Settings.Transport = "tcp" }, func(r *MinecraftBedrockRequest) { r.Settings.MaxPlayers = 1001 }, func(r *MinecraftBedrockRequest) { r.Settings.ServerPort = 0 }, func(r *MinecraftBedrockRequest) { r.Settings.ServerPortV6 = 65536 }, func(r *MinecraftBedrockRequest) { r.Directory = "/" }, func(r *MinecraftBedrockRequest) { r.Directory = "/games/../other" }, func(r *MinecraftBedrockRequest) { r.DirectoryView = "file" },
	} {
		bad := req
		mutate(&bad)
		if _, err := s.StartMinecraftBedrock(t.Context(), a, bad); !errors.Is(err, ErrInvalid) || w.submits != 0 {
			t.Fatal(bad, err)
		}
	}
	req.Settings.ServerName = ""
	req.Settings.LevelName = "Bedrock 世界"
	if req.validate() == nil {
		t.Fatal("节点只允许 ASCII 世界名")
	}
	req.Settings.LevelName = " "
	if err := req.validate(); err != nil {
		t.Fatal("节点允许空格世界名", err)
	}
}

func TestBedrockRejectsMismatchedReceipts(t *testing.T) {
	for _, platform := range []string{"windows", "linux"} {
		t.Run(platform, func(t *testing.T) {
			s, w, a, req := bedrockFixture(t, platform)
			if _, err := s.StartMinecraftBedrock(t.Context(), a, req); err != nil {
				t.Fatal(err)
			}
			row, err := s.db.SteamOperation(t.Context(), req.RequestID)
			if err != nil {
				t.Fatal(err)
			}
			var op steamOperation
			if err := json.Unmarshal(row.Data, &op); err != nil {
				t.Fatal(err)
			}
			for _, mutate := range []func(map[string]any){
				func(out map[string]any) { out["platform"] = "other" }, func(out map[string]any) { out["serverVersion"] = "other" }, func(out map[string]any) { out["executable"] = "/other" }, func(out map[string]any) { out["serverProperties"] = "/other" }, func(out map[string]any) { out["eula"].(map[string]any)["accepted"] = false }, func(out map[string]any) { out["ports"].(map[string]any)["ipv6"] = float64(1234) }, func(out map[string]any) { out["ports"].(map[string]any)["protocols"] = []any{"udp"} }, func(out map[string]any) { out["recommendedStopInput"] = "stop" }, func(out map[string]any) {
					out["instanceTemplate"].(map[string]any)["input"].(map[string]any)["config"].(map[string]any)["program"] = "arbitrary"
				}, func(out map[string]any) {
					out["instanceTemplate"].(map[string]any)["input"].(map[string]any)["config"].(map[string]any)["environmentId"] = operationID()
				},
			} {
				out := bedrockTestReceipt(req, platform)
				mutate(out)
				if minecraftBedrockReceipt(&op, out) {
					t.Fatal("错误回执不应通过", out)
				}
			}
			if !minecraftBedrockReceipt(&op, bedrockTestReceipt(req, platform)) || w.saves != 0 {
				t.Fatal("合法相邻回执应该通过")
			}
			op.Config = minecraftBedrockConfig(platform, op.Directory, "native")
			if !minecraftBedrockReceipt(&op, bedrockTestReceipt(req, platform)) {
				t.Fatal("升级前受理的普通进程仍须按原配置核对")
			}
		})
	}
}

func TestBedrockDuplicateRequestsActuallyInterleaveAcrossConnections(t *testing.T) {
	for _, mode := range []string{"pty", "docker"} {
		t.Run(mode, func(t *testing.T) { testBedrockDuplicateRequests(t, mode) })
	}
}

func testBedrockDuplicateRequests(t *testing.T, mode string) {
	t.Helper()
	s, w, a, req := bedrockFixture(t, "linux")
	if mode == "docker" {
		bedrockDockerTestCaps(w)
		req.Mode, req.ImageID, req.ExpectedImageID = mode, instancewire.BedrockImageID, "sha256:"+strings.Repeat("a", 64)
		w.images = map[string]string{instancewire.BedrockImage: req.ExpectedImageID}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	node, err := s.db.Node(ctx, req.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "concurrent.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.CreateAdmin("admin", "concurrent-test-password"); err != nil {
		t.Fatal(err)
	}
	if err := db.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	if mode == "docker" {
		if _, _, _, err := db.SetPortPool(ctx, node.ID, ports.Pool{UDP: []ports.Range{{Start: req.Settings.ServerPort, End: req.Settings.ServerPort}}}); err != nil {
			t.Fatal(err)
		}
	}
	otherDB, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer otherDB.Close()
	s = New(db, w, s.history, nil)
	other := New(otherDB, w, s.history, nil)
	var barrier sync.WaitGroup
	barrier.Add(2)
	w.catalogBarrier = &barrier
	type answer struct {
		view MinecraftView
		err  error
	}
	done := make(chan answer, 2)
	for _, service := range []*Service{s, other} {
		go func(s *Service) { v, err := s.StartMinecraftBedrock(ctx, a, req); done <- answer{v, err} }(service)
	}
	for range 2 {
		select {
		case result := <-done:
			if result.err != nil || result.view.OperationID != req.RequestID {
				t.Fatal(result)
			}
		case <-ctx.Done():
			t.Fatal("并发调用未完成", ctx.Err())
		}
	}
	if w.submits != 1 {
		t.Fatal("两个连接竞争同号也只能派发一次", w.submits)
	}
	row, err := db.SteamOperation(ctx, req.RequestID)
	if err != nil || row.Status != "needsReview" {
		t.Fatal(row, err)
	}
	if mode == "docker" {
		snap, err := db.PortSnapshot(ctx, node.ID)
		if claims := snap.Claims[req.Settings.ServerPort]; err != nil || len(claims) != 1 || claims[0].Operation != req.RequestID {
			t.Fatal(snap, err)
		}
	}
	cards, err := db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || len(cards) != 1 {
		t.Fatal("任务卡不能重复或丢失", cards, err)
	}
}

func TestBedrockFailureProjectionDoesNotExposeNodeDiagnostic(t *testing.T) {
	for _, tc := range []struct{ message, want string }{
		{"[MC_BEDROCK_DOWNLOAD_FAILED] 内部错误", "下载或校验"},
		{"[MC_BEDROCK_ARCHIVE_FAILED] 内部错误", "解包 Bedrock 服务端归档失败"},
		{"[MC_BEDROCK_ARCHIVE_UNSAFE] 内部错误", "拒绝解包"},
		{"[MC_BEDROCK_EXECUTABLE_INVALID] 内部错误", "未找到可安装"},
		{"Linux Bedrock 服务端文件缺少可执行位；未发布归档", "缺少可执行权限"},
		{"Bedrock 服务端归档解包失败", "解包 Bedrock 服务端归档失败"},
		{"官方当前稳定版已更新为 1.22.0.1", "当前稳定版已变化"},
		{"运行失败", "节点未完成 Bedrock 部署"},
	} {
		projected := minecraftBedrockFailure(tc.message + " /private/path https://secret.invalid/token")
		if !strings.Contains(projected, tc.want) || strings.Contains(projected, "secret.invalid") || strings.Contains(projected, "/private/") || strings.Contains(projected, "Java") || strings.Contains(projected, "Docker") {
			t.Fatalf("%q: %q", tc.message, projected)
		}
	}
}

func TestBedrockArchiveFailureRetainsOriginalReceipt(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := bedrockFixture(t, "linux")
	if _, err := s.StartMinecraftBedrock(ctx, a, req); err != nil {
		t.Fatal(err)
	}
	w.task.State = "failed"
	w.task.Message = "[MC_BEDROCK_ARCHIVE_FAILED] /private/path https://secret.invalid/token"
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	want := minecraftBedrockFailure(w.task.Message)
	v, err := s.MinecraftStatus(ctx, a, req.RequestID)
	if err != nil || v.Phase != "failed" || v.Error != want || v.InstanceID != "" || w.saves != 0 || w.submits != 1 || len(w.queries) != 1 {
		t.Fatal(v, w.saves, w.submits, w.queries, err)
	}
	cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Status != "failed" || cards[0].Error != want || !strings.Contains(cards[0].Message, req.RequestID) {
		t.Fatal(cards, err)
	}
}
