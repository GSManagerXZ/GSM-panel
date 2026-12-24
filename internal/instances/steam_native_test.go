package instances

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestSteamBranchesConcurrentRuntimeQueriesStaySeparate(t *testing.T) {
	s, w, admin, node, _ := steamBranchFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	w.c.SteamNative = true
	dockerSubmit, nativePreflight, resume := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var release sync.Once
	defer release.Do(func() { close(resume) })
	w.call = func(_, _ string, input map[string]any) (map[string]any, error) {
		if input["runtime"] == steamNative {
			close(nativePreflight)
			return map[string]any{"platform": "linux", "ready": true, "steamcmdDirectory": "/opt/steamcmd"}, nil
		}
		return map[string]any{"platform": "linux", "ready": true, "inspectAppInfo": true}, nil
	}
	submitted := make(chan string, 2)
	w.submitCtx = func(callCtx context.Context, _, _ string, input map[string]any) (string, error) {
		runtime := catalogString(input["environment"].(map[string]any), "runtime")
		submitted <- runtime
		if runtime == "" {
			close(dockerSubmit)
			select {
			case <-resume:
			case <-callCtx.Done():
				return "", callCtx.Err()
			}
		}
		return w.serve(input["appId"].(string)), nil
	}
	done := make(chan error, 2)
	start := func(runtime string) {
		view, err := s.SteamBranchesForRuntime(ctx, admin, node, "105600", "", false, runtime)
		if err == nil && !view.Available {
			err = errors.New("未读取到公开分支")
		}
		done <- err
	}
	await := func(ch <-chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	go start("")
	await(dockerSubmit)
	go start(steamNative)
	await(nativePreflight)
	if len(submitted) != 1 {
		t.Fatal("原生查询不能在 Docker 的持久查询尚未确认时派发")
	}
	release.Do(func() { close(resume) })
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if len(submitted) != 2 || <-submitted != "" || <-submitted != steamNative {
		t.Fatal("两种运行方式不能误用同一节点查询飞行或缓存")
	}
}

func TestSteamLinuxNativePreflightDeployAndMaintain(t *testing.T) {
	for _, panelMode := range []string{store.SingleNode, store.MultiNode} {
		t.Run(panelMode, func(t *testing.T) {
			s, w, admin, req := steamFixture(t)
			ctx := t.Context()
			if _, _, err := s.db.SetPanelNodeMode(ctx, panelMode); err != nil {
				t.Fatal(err)
			}
			w.c.Modes = []string{"pty"}
			w.c.NativeCreate, w.c.SteamCreate = true, false
			w.c.ByMode = map[string]instancewire.ModeCaps{"pty": {Terminal: true}}
			w.c.Images = nil
			tool := map[string]any{"platform": "linux", "disableSteamcmdSelfUpdate": true, "steamcmdConfigToken": strings.Repeat("a", 64)}
			preflights := 0
			w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
				if action == "environment.get" {
					preflights++
					if input["runtime"] != steamNative || input["steamcmdDirectory"] != nil {
						t.Fatalf("原生预检必须使用所选节点配置，不能发送 Docker 或旧 Windows 路径：%v", input)
					}
					return tool, nil
				}
				if action != "instance.save" {
					t.Fatalf("意外同步调用：%s", action)
				}
				w.saves++
				cfg := input["config"].(map[string]any)
				if cfg["mode"] != "pty" || cfg["program"] != req.Directory+"/server" || cfg["cwd"] != req.Directory || cfg["image"] != nil || cfg["networkMode"] != nil {
					t.Fatalf("新实例应使用宿主 PTY 配置：%v", cfg)
				}
				out := catalogReply(catalogString(input, "createId"), 1, input)
				var err error
				w.snap, err = instancewire.DecodeSnapshot(instancewire.Native, out)
				return out, err
			}
			if c, err := s.SteamCatalog(ctx, admin, req.NodeID, "Rust"); err != nil || c.Ready || !c.NativeConfirmationRequired || len(c.Blockers) != 0 || len(c.Warnings) != 1 || c.Warnings[0]["code"] != "docker" || preflights != 0 {
				t.Fatal(c, err, preflights)
			}
			if _, err := s.StartSteam(ctx, admin, req); !errors.Is(err, ErrInvalid) || w.submits != 0 {
				t.Fatal("没有显式确认不能下载", err)
			}
			if c, err := s.SteamCatalogForRuntime(ctx, admin, req.NodeID, "Rust", steamNative); err != nil || c.Ready || len(c.Blockers) != 1 || c.Blockers[0]["code"] != "steamNativeUnsupported" || preflights != 0 {
				t.Fatal("旧插件不能误走 Docker", c, err, preflights)
			}
			w.c.SteamNative = true
			if c, err := s.SteamCatalog(ctx, admin, req.NodeID, "Rust"); err != nil || !c.NativeConfirmationRequired || preflights != 0 {
				t.Fatal("仅支持原生的宿主节点仍需明确确认", c, err)
			}
			w.c.SteamNativeDefault = true
			if c, err := s.steamEnvironment(ctx, admin, req.NodeID, steamDocker); err != nil || c.Runtime != steamDocker || c.NativeConfirmationRequired || preflights != 0 {
				t.Fatal("原 Docker 实例不得自动改走原生维护", c, err)
			}
			confirm := func(want string) {
				t.Helper()
				c, err := s.SteamCatalogForRuntime(ctx, admin, req.NodeID, "Rust", steamNative)
				if err != nil || c.Ready || c.NativeConfirmationRequired || c.Runtime != steamNative || len(c.Blockers) != 1 || c.Blockers[0]["code"] != want {
					t.Fatal(c, err)
				}
			}
			tool["steamcmdProblem"] = "directoryMissing"
			confirm("steamcmdMissing")
			tool["steamcmdDirectory"], tool["steamcmdProblem"] = "/opt/Steam CMD", "directoryInvalid"
			confirm("steamcmdInvalid")
			delete(tool, "steamcmdProblem")
			tool["probeRequired"] = true
			confirm("probeRequired")
			w.submit = func(action, _ string, input map[string]any) (string, error) {
				if action != "environment.probe.submit" || input["runtime"] != steamNative || input["expectedSteamcmdConfigToken"] != tool["steamcmdConfigToken"] {
					t.Fatalf("探测没有绑定目标原生配置：%s %v", action, input)
				}
				return w.task.TaskID, nil
			}
			if _, err := s.StartSteam(ctx, admin, SteamRequest{NodeID: req.NodeID, RequestID: operationID(), Action: "probe"}); err != nil {
				t.Fatal(err)
			}
			tool["probeRequired"], tool["ready"] = false, true
			c, err := s.SteamCatalog(ctx, admin, req.NodeID, "Rust")
			if err != nil || !c.Ready || c.Runtime != steamNative || c.SteamCMDDirectory == nil || len(c.Games) != 1 || c.Games[0]["mode"] != "pty" || c.Games[0]["networkModes"] != nil || c.Games[0]["usesCommandLineFallback"] != true || strings.Contains(c.Games[0]["startCommand"].(string), "PowerShell") {
				t.Fatal("Rust 的镜像专用命令不能直接用在 Linux 宿主", c, err)
			}
			w.task.TaskID = operationID()
			req.StartCommand = new("./server --test")
			withNetwork := req
			withNetwork.NetworkMode = new("bridge")
			if _, err := s.StartSteam(ctx, admin, withNetwork); !errors.Is(err, ErrInvalid) || w.submits != 1 {
				t.Fatal("原生实例不能使用 Docker 网络", err, w.submits)
			}
			var sent []string
			w.submit = func(action, _ string, input map[string]any) (string, error) {
				game := input["game"].(map[string]any)
				environment := input["environment"].(map[string]any)
				if action != "deployment.submit" || environment["runtime"] != steamNative || environment["expectedSteamcmdConfigToken"] != tool["steamcmdConfigToken"] || game["directoryLayout"] != nil || game["directory"] != req.Directory {
					t.Fatalf("原生任务不得使用镜像或 Docker 布局：%s %v", action, input)
				}
				sent = append(sent, game["action"].(string))
				return w.task.TaskID, nil
			}
			if _, err := s.StartSteam(ctx, admin, req); err != nil {
				t.Fatal(err)
			}
			w.task.State = "succeeded"
			w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true}
			if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
				t.Fatal(err)
			}
			v, err := s.SteamStatus(ctx, admin, req.RequestID)
			if err != nil || v.Phase != "succeeded" || v.InstanceID == "" || w.saves != 1 {
				t.Fatal(v, err, w.saves)
			}
			w.c.Images = []string{steamImage}
			w.c.ByMode[steamDocker] = instancewire.ModeCaps{WorkingDir: true, UDP: true}
			w.c.SteamNativeDefault = false
			if _, err = s.StartSteam(ctx, admin, SteamRequest{RequestID: operationID(), InstanceID: v.InstanceID, Action: "update"}); err != nil || !slices.Equal(sent, []string{"install", "update"}) {
				t.Fatal("后装 Docker 也须按原生方式维护", sent, err)
			}
		})
	}
}
