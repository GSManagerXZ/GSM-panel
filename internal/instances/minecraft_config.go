package instances

import (
	"fmt"
	"maps"
	"path"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

const minecraftStopInput = "stop"

type MinecraftInstance struct {
	Mode         string         `json:"mode"`
	StartCommand string         `json:"startCommand,omitempty"`
	StopInput    string         `json:"stopInput,omitempty"`
	Config       map[string]any `json:"config,omitempty"`
}

func minecraftConfig(in MinecraftRequest, directory string, caps instancewire.Caps) (map[string]any, error) {
	v := in.Instance
	mode := v.Mode
	switch v.StopInput {
	case "", minecraftStopInput, minecraftStopInput + "\r", minecraftStopInput + "\n", minecraftStopInput + "\r\n":
	default:
		return nil, catalogInvalid("Minecraft 正常停止固定为 stop 后回车，请省略停止命令或只填写 stop")
	}
	cfg := make(map[string]any, len(v.Config)+5)
	for key, value := range v.Config {
		switch key {
		case "mode", "image", "workingDir", "cwd", "environmentId", "program", "args", "startCommand":
			return nil, catalogInvalid("Minecraft 部署目录、运行环境与启动命令必须由各自的表单字段指定")
		}
		cfg[key] = value
	}
	cfg["mode"] = mode
	if mode == "docker" {
		cfg["image"] = instancewire.MinecraftImage
		cfg["workingDir"] = "/data"
		extra, ok := cfg["mounts"].([]any)
		if _, present := cfg["mounts"]; present && !ok {
			return nil, catalogInvalid("Docker 额外挂载须为列表")
		}
		mounts := make([]any, 1, len(extra)+1)
		mounts[0] = map[string]any{"useWorkDir": true, "target": "/data", "readOnly": false}
		for _, item := range extra {
			mount, ok := item.(map[string]any)
			target := catalogString(mount, "target")
			if !ok || !catalogAbsolute("linux", target) || catalogOverlap("linux", path.Clean(target), "/data") {
				return nil, catalogInvalid("Docker 额外挂载不能覆盖 /data、其上级或子目录；请修改容器内挂载位置")
			}
			mounts = append(mounts, mount)
		}
		cfg["mounts"] = mounts
		if _, present := cfg["ports"]; !present && cfg["networkMode"] != "host" {
			port := 25565
			if in.Server != nil {
				port = in.Server.Port
			}
			cfg["ports"] = []any{map[string]any{"containerPort": port, "hostPort": port, "protocol": "tcp"}}
		}
	} else {
		cfg["environmentId"] = in.Runtime.EnvironmentID
		if _, present := cfg["recordLogs"]; !present {
			cfg["recordLogs"] = true
		}
	}
	var err error
	cfg, err = catalogWithDirectory(caps.OS, mode, in.Directory, directory, cfg)
	if err != nil {
		return nil, err
	}
	if v.StartCommand != "" {
		if strings.TrimSpace(v.StartCommand) == "" {
			return nil, catalogInvalid("请填写实际启动命令，或选择部署后生成推荐命令")
		}
		cfg["startCommand"] = v.StartCommand
	}
	return cfg, nil
}

// 校验推荐命令以外的全部参数；默认命令只在拿到可信部署产物后填充。
func minecraftInstanceForAgent(mode string, config map[string]any, c instancewire.Caps) (map[string]any, error) {
	var out map[string]any
	var err error
	if _, explicit := config["startCommand"]; explicit {
		out, err = catalogCommandForAgent(mode, config)
		if err != nil {
			return nil, err
		}
		if args, _ := out["args"].([]any); mode == "docker" && (len(args) == 0 || strings.TrimSpace(args[0].(string)) == "") {
			return nil, catalogInvalid("请在启动命令的第一项填写容器内程序")
		}
	} else {
		out = maps.Clone(config)
		out["args"] = []any{}
		if mode != "docker" {
			out["program"] = "java"
		}
	}
	if err := instancewire.ValidateConfig(mode, out, c); err != nil {
		return nil, fmt.Errorf("%w：%s", ErrInvalid, err)
	}
	return out, nil
}

func minecraftModeCompatible(r MinecraftRuntime, mode string) bool {
	return r.Kind == "managedJdk" && mode == "pty" || r.Kind == "image" && mode == "docker"
}
