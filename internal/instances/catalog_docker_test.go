package instances

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func TestCatalogDockerUsesResolvedWorkDirForCreateEditAndDetail(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	const hostPath = "/root/Code/test/game"
	const cmd = `/bin/sh -c 'cd /data && exec java -jar "my server.jar" nogui'`
	w.c.Modes = []string{"docker"}
	w.c.ByMode = map[string]instancewire.ModeCaps{"docker": {WorkingDir: true}}
	w.c.Images = []string{"docker.io/library/eclipse-temurin:25-jre", "docker.io/library/ubuntu:22.04"}
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root-1"
	in.Mode, in.WorkDir = "docker", "/game"
	in.DirectoryView, in.DirectoryGeneration = "file", "old-root"
	wantImage := "eclipse-temurin:25-jre"
	in.Config = map[string]any{"mode": "docker", "image": wantImage, "startCommand": cmd, "workingDir": "/data", "mounts": []any{
		map[string]any{"useWorkDir": true, "target": "/data"},
		map[string]any{"source": "/game", "target": "/other", "readOnly": true},
	}}
	if _, err := s.Create(t.Context(), actor, in); !errors.Is(err, ErrInvalid) {
		t.Fatal("旧授权代次不能用于保存 Docker 挂载", err)
	}
	in.DirectoryGeneration = "root-1"
	wantMounts := []any{map[string]any{"source": hostPath, "target": "/data"}, map[string]any{"source": "/game", "target": "/other", "readOnly": true}}
	wantArgs := []any{"/bin/sh", "-c", `cd /data && exec java -jar "my server.jar" nogui`}
	saves, resolves := int64(0), 0
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		switch action {
		case "file.resolveDirectory":
			resolves++
			if input["view"] == "file" && input["path"] != in.WorkDir || input["view"] == "host" && input["path"] != hostPath {
				t.Fatal("解析或复核使用了错误的路径空间", input)
			}
			return map[string]any{"nodeId": in.NodeID, "binding": map[string]any{"filePath": in.WorkDir, "hostPath": hostPath, "generation": "root-1", "proof": map[string]any{"identity": "inode", "birth": "1"}, "canRemove": true}}, nil
		case "instance.save":
			saves++
			cfg := input["config"].(map[string]any)
			if !reflect.DeepEqual(cfg["mounts"], wantMounts) || !reflect.DeepEqual(cfg["args"], wantArgs) || cfg["workingDir"] != "/data" || cfg["startCommand"] != nil || cfg["program"] != nil || cfg["image"] != wantImage {
				t.Fatal("下发 Docker 的参数或路径错误", cfg)
			}
			reply := catalogReply(w.saveID, saves, input)
			var err error
			w.snap, err = instancewire.DecodeSnapshot(instancewire.Docker, reply)
			if err != nil {
				t.Fatal(err)
			}
			return reply, nil
		default:
			t.Fatalf("意外动作：%s", action)
			return nil, nil
		}
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	view, err := s.Detail(t.Context(), actor, created.InstanceID)
	if err != nil || view.WorkDir != hostPath || view.Config["startCommand"] != cmd || view.Config["args"] != nil || !reflect.DeepEqual(view.Config["mounts"], wantMounts) {
		t.Fatal(view, err)
	}
	// 编辑可直接提交回显的宿主绝对路径，无须重新选择授权视图。
	wantImage = "ubuntu:22.04"
	view.Config["image"] = wantImage
	edit, err := s.Edit(t.Context(), actor, view.ID, EditInput{Version: view.Version, Name: view.Name, WorkDir: view.WorkDir, Config: view.Config})
	if err != nil || edit.Status != opCompleted || saves != 2 || resolves != 4 {
		t.Fatal(edit, err, saves, resolves)
	}
	// 列表不再有原镜像，也能原样保留，并从授权视图选目录。
	w.c.Images = []string{"docker.io/library/ubuntu:latest"}
	in.Config["image"] = wantImage
	edit, err = s.Edit(t.Context(), actor, view.ID, EditInput{Version: view.Version + 1, Name: view.Name, WorkDir: in.WorkDir, DirectoryView: "file", DirectoryGeneration: "root-1", Config: in.Config})
	if err != nil || edit.Status != opCompleted || saves != 3 || resolves != 6 {
		t.Fatal(edit, err, saves, resolves)
	}
	in.Config["image"] = "ghcr.io/library/ubuntu:latest"
	if _, err := s.Edit(t.Context(), actor, view.ID, EditInput{Version: view.Version + 2, Name: view.Name, WorkDir: view.WorkDir, Config: in.Config}); !errors.Is(err, ErrInvalid) || saves != 3 {
		t.Fatal("其他仓库的同名镜像不能代替本机镜像", err, saves)
	}
}

func TestCatalogDockerStopInputSaveAndCompatibility(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	w.c.Modes = []string{"docker"}
	w.c.ByMode["docker"] = instancewire.ModeCaps{GracefulStop: true}
	w.c.Images = []string{"game:latest"}
	in.Mode, in.Config = "docker", map[string]any{"mode": "docker", "image": w.c.Images[0], "mounts": []any{
		map[string]any{"source": in.WorkDir, "target": "/data"},
	}}
	const command = "保存\nstop"
	in.StopInput = command
	if _, err := s.Create(ctx, actor, in); !errors.Is(err, ErrInvalid) {
		t.Fatal("旧节点不能新设命令", err)
	}
	w.c.ByMode["docker"] = instancewire.ModeCaps{GracefulStop: true, StopInput: true}
	for _, bad := range []string{"stop\x00", strings.Repeat("界", 1366), strings.Repeat("x", 4096)} {
		try := in
		try.StopInput = bad
		if _, err := s.Create(ctx, actor, try); !errors.Is(err, ErrInvalid) {
			t.Fatal("应拒绝空字符、同侧或转换后超长", err)
		}
	}
	var saves int64
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" || input["stopInput"] != nil || input["config"].(map[string]any)["stopInput"] != nil {
			t.Fatal("命令只由面板保存，不写入 Docker 启动定义", action, input)
		}
		saves++
		reply := catalogReply(w.saveID, saves, input)
		var err error
		w.snap, err = instancewire.DecodeSnapshot(instancewire.Docker, reply)
		return reply, err
	}
	created, err := s.Create(ctx, actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	view, err := s.Detail(ctx, actor, created.InstanceID)
	if err != nil || view.StopInput != command {
		t.Fatal(view, err)
	}
	w.c.ByMode["docker"] = instancewire.ModeCaps{GracefulStop: true}
	edit := EditInput{Version: view.Version, Name: view.Name, WorkDir: view.WorkDir, Config: view.Config, StopInput: new("other")}
	if _, err := s.Edit(ctx, actor, view.ID, edit); !errors.Is(err, ErrInvalid) || saves != 1 {
		t.Fatal("旧节点不能更改为另一非空命令", err, saves)
	}
	for _, input := range []*string{nil, new(command), new("")} {
		edit.StopInput = input
		out, err := s.Edit(ctx, actor, view.ID, edit)
		if err != nil || out.Status != opCompleted {
			t.Fatal(out, err)
		}
		want := command
		if input != nil {
			want = *input
		}
		view, err = s.Detail(ctx, actor, view.ID)
		if err != nil || view.StopInput != want {
			t.Fatal(view, err)
		}
		edit.Version = view.Version
	}
}

func TestCatalogDockerCpuAndHostNetworkRoundTrip(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	w.c.Modes = []string{"docker"}
	w.c.ByMode = map[string]instancewire.ModeCaps{"docker": {CPUCores: true, NetworkMode: true, WorkingDir: true}}
	w.c.Images = []string{"game:latest"}
	in.Mode = "docker"
	in.Config = map[string]any{"mode": "docker", "image": "game:latest", "networkMode": "host", "cpuCores": []any{0, 2, 4}, "mounts": []any{
		map[string]any{"useWorkDir": true, "target": "/data"},
	}}
	var saved map[string]any
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			t.Fatal("意外的节点调用", action)
		}
		saved = input["config"].(map[string]any)
		reply := catalogReply(w.saveID, 1, input)
		var err error
		w.snap, err = instancewire.DecodeSnapshot(instancewire.Docker, reply)
		return reply, err
	}
	created, err := s.Create(t.Context(), actor, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	if saved["networkMode"] != "host" || !reflect.DeepEqual(saved["cpuCores"], []any{0, 2, 4}) {
		t.Fatal("应向 Agent 无损提交 CPU 与 host 网络配置", saved)
	}
	view, err := s.Detail(t.Context(), actor, created.InstanceID)
	if err != nil || view.Config["networkMode"] != "host" || !reflect.DeepEqual(view.Config["cpuCores"], []any{0, 2, 4}) {
		t.Fatal("编辑/详情必须保留 CPU 与网络配置", view.Config, err)
	}
}

func TestCatalogWorkDirMountRejectsAmbiguousSource(t *testing.T) {
	mount := map[string]any{"useWorkDir": true, "source": "/other", "target": "/data"}
	cfg := map[string]any{"mounts": []any{mount}}
	if _, err := catalogWithDirectory("linux", "docker", "/game", "/host/game", cfg); !errors.Is(err, ErrInvalid) {
		t.Fatal("不能同时使用工作目录和另一宿主源", err)
	}
	delete(mount, "useWorkDir")
	if _, err := catalogWithDirectory("linux", "docker", "/game", "/host/game", cfg); !errors.Is(err, ErrInvalid) {
		t.Fatal("不能误用无关的宿主挂载作为主目录", err)
	}
}
