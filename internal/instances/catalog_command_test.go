package instances

import (
	"errors"
	"reflect"
	"testing"
)

func TestSplitStartCommand(t *testing.T) {
	for _, tc := range []struct {
		command string
		args    []any
	}{
		{`java -jar "服务端 文件.jar" ''`, []any{"java", "-jar", "服务端 文件.jar", ""}},
		{`"C:\Program Files\Java\bin\java.exe" -jar C:\Games\server.jar`, []any{`C:\Program Files\Java\bin\java.exe`, "-jar", `C:\Games\server.jar`}},
		{`server "\\machine\share\data folder\\"`, []any{"server", `\\machine\share\data folder\`}},
		{`server --name="a \"quote\"" ; $HOME *.jar`, []any{"server", `--name=a "quote"`, ";", "$HOME", "*.jar"}},
		{`/bin/sh -c 'cd /data && exec java -jar "my server.jar" nogui'`, []any{"/bin/sh", "-c", `cd /data && exec java -jar "my server.jar" nogui`}},
		{"  \t\n", []any{}},
	} {
		got, err := splitStartCommand(tc.command)
		if err != nil || !reflect.DeepEqual(got, tc.args) {
			t.Errorf("拆分 %q：得到 %#v，预期 %#v，错误 %v", tc.command, got, tc.args, err)
		}
	}
	for _, bad := range []string{`app "未关闭`, `app '未关闭`, "app\x00argument", "app\xff"} {
		if _, err := splitStartCommand(bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("应拒绝无效命令 %q：%v", bad, err)
		}
	}
}

func TestCatalogNativeSavesParsedCommand(t *testing.T) {
	s, wire, actor, input := catalogFixture(t)
	const program = `C:\Program Files\Java\bin\java.exe`
	wire.c.OS = "windows"
	input.WorkDir = `C:\games\server`
	input.Config = map[string]any{"mode": "native", "startCommand": `"` + program + `" -jar "game server.jar" ''`}
	wire.call = func(action, _ string, payload map[string]any) (map[string]any, error) {
		want := map[string]any{"mode": "native", "program": program, "args": []any{"-jar", "game server.jar", ""}, "cwd": input.WorkDir}
		if action != "instance.save" || !reflect.DeepEqual(payload["config"], want) {
			t.Fatal("原生程序及参数未按独立字段下发", action, payload)
		}
		return catalogReply(wire.saveID, 1, payload), nil
	}
	if op, err := s.Create(t.Context(), actor, input); err != nil || op.Status != opCompleted {
		t.Fatal(op, err)
	}
}

func TestCatalogCommandRoundTrip(t *testing.T) {
	for _, mode := range []string{"native", "pty", "docker"} {
		t.Run(mode, func(t *testing.T) {
			args := []any{"", `a'"b`, `C:\game path\`, "中文\n内容", `--x=$HOME`, "  "}
			wire := map[string]any{"mode": mode, "args": args}
			if mode != "docker" {
				wire["program"] = `C:\Program Files\game.exe`
			}
			view := catalogCommandForView(wire)
			if len(view) != 2 || catalogString(view, "startCommand") == "" {
				t.Fatal(view)
			}
			got, err := catalogCommandForAgent(mode, view)
			if err != nil || !reflect.DeepEqual(got, wire) {
				t.Fatalf("命令回显后再保存丢失参数：%#v，预期 %#v，错误 %v", got, wire, err)
			}
		})
	}
	defaultDocker, err := catalogCommandForAgent("docker", map[string]any{"startCommand": ""})
	if err != nil || !reflect.DeepEqual(defaultDocker, map[string]any{"args": []any{}}) {
		t.Fatal(defaultDocker, err)
	}
	for _, bad := range []map[string]any{
		{"startCommand": `'' --arg`}, {"startCommand": "  "}, {"startCommand": nil},
		{"startCommand": "run", "args": []any{}}, {"startCommand": "run", "program": "run"},
	} {
		if _, err := catalogCommandForAgent("native", bad); !errors.Is(err, ErrInvalid) {
			t.Error("应拒绝空原生程序、非文本或混合格式", bad, err)
		}
	}
}
