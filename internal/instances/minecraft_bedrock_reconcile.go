package instances

import (
	"bytes"
	"encoding/json"
	"strings"
)

func isMinecraftInstall(action string) bool {
	return action == minecraftInstall || action == minecraftBedrockInstall
}
func deploymentMinecraftPreset(core string) string {
	if core == "bedrock" {
		return "minecraft-bedrock"
	}
	return minecraftPreset(core)
}

func minecraftBedrockReceipt(op *steamOperation, out map[string]any) bool {
	m := op.Minecraft
	if op.Provider != "process.native" || m == nil || m.Core != "bedrock" || m.BedrockSettings == nil {
		return false
	}
	if out["status"] != "deployed" || out["edition"] != "bedrock" || out["serverVersion"] != m.Version || out["platform"] != op.Platform+"-x86_64" || out["recommendedStopInput"] != "stop\n" {
		return false
	}
	samePath := func(v any, expected string) bool {
		p, ok := v.(string)
		return ok && catalogAbsolute(op.Platform, p) && minecraftCleanText(p) && catalogPathKey(op.Platform, p) == catalogPathKey(op.Platform, expected)
	}
	binary := "bedrock_server"
	if op.Platform == "windows" {
		binary += ".exe"
	}
	executable := catalogJoin(op.Platform, op.Directory, binary)
	if !samePath(out["directory"], op.Directory) || !samePath(out["executable"], executable) || !samePath(out["serverProperties"], catalogJoin(op.Platform, op.Directory, "server.properties")) {
		return false
	}
	eula, _ := out["eula"].(map[string]any)
	if eula["accepted"] != true || eula["url"] != minecraftEULA {
		return false
	}
	ports, _ := out["ports"].(map[string]any)
	settings := m.BedrockSettings
	if minecraftNumber(ports["ipv4"], 65535) != settings.ServerPort || minecraftNumber(ports["ipv6"], 65535) != settings.ServerPortV6 || ports["transport"] != settings.Transport {
		return false
	}
	protocols, ok := ports["protocols"].([]any)
	if !ok {
		return false
	}
	if settings.Transport == "nethernet" {
		if len(protocols) != 2 || protocols[0] != "tcp" || protocols[1] != "udp" {
			return false
		}
	} else if len(protocols) != 1 || protocols[0] != "udp" {
		return false
	}
	template, _ := out["instanceTemplate"].(map[string]any)
	input, _ := template["input"].(map[string]any)
	cfg, _ := input["config"].(map[string]any)
	if len(template) != 5 || template["provider"] != op.Provider || template["action"] != "instance.save" || template["createIdRequired"] != true || template["name"] != op.Name || len(input) != 2 || input["name"] != op.Name || len(cfg) != 6 || cfg["mode"] != "native" || cfg["managedStdin"] != true || cfg["recordLogs"] != true || !samePath(cfg["cwd"], op.Directory) {
		return false
	}
	args, ok := cfg["args"].([]any)
	if !ok {
		return false
	}
	if op.Platform == "windows" {
		if !samePath(cfg["program"], executable) || len(args) != 0 {
			return false
		}
	} else if op.Platform == "linux" {
		if cfg["program"] != "/usr/bin/env" || len(args) != 2 || args[0] != "LD_LIBRARY_PATH=." || !samePath(args[1], executable) {
			return false
		}
	} else {
		return false
	}
	// 不采纳模板作为可执行配置。只保存面板根据平台/目录生成的完全已知模板。
	expected := minecraftBedrockConfig(op.Platform, op.Directory)
	before, e1 := json.Marshal(expected)
	after, e2 := json.Marshal(op.Config)
	return e1 == nil && e2 == nil && bytes.Equal(before, after)
}

func minecraftBedrockProgress(phase string) (string, bool) {
	switch phase {
	case "extracting":
		return "正在解包 Bedrock 服务端", false
	case "publishing":
		return "正在发布已校验的 Bedrock 文件", false
	}
	return minecraftProgress(phase)
}

func minecraftBedrockFailure(message string) string {
	switch {
	case strings.Contains(message, "官方当前稳定版已更新"):
		return "官方 Bedrock 当前稳定版已变化，原任务未完成部署；请重新查询版本并选择空目录后用新操作提交"
	case strings.Contains(message, "非空且没有本插件"), strings.Contains(message, "部署记录与服务端文件不一致"), strings.Contains(message, "未覆盖"):
		return "目标目录已有文件或不匹配的 Bedrock 部署记录，未覆盖；请保留原文件并核查原任务或选择新的空目录"
	case strings.Contains(message, "归档"), strings.Contains(message, "解包"):
		return "Bedrock 归档下载或解包校验失败，未确认部署；请核查节点网络、磁盘和部署插件后重试"
	default:
		return "节点未完成 Bedrock 部署，请核查原任务、目录权限、磁盘和网络；已有文件不会自动清理"
	}
}
