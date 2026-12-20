package main

import (
	"context"
	"fmt"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

// 只模拟选定节点的能力和丢失的部署回执，不访问真实节点。
type bedrockTransportWire struct {
	instances.Gateway
	node, request string
	settings      instances.MinecraftBedrockSettings
	submits       int
}

func (w *bedrockTransportWire) Capabilities(_ context.Context, node string) (instancewire.Caps, error) {
	if node != w.node {
		return instancewire.Caps{}, fmt.Errorf("错误的目标节点：%s", node)
	}
	return instancewire.Caps{OS: "linux", Architecture: "x86_64", Modes: []string{"pty", "docker"}, NativeCreate: true,
		MinecraftDockerCreate: true, BedrockDockerInspect: true, ByMode: map[string]instancewire.ModeCaps{
			"pty":    {Terminal: true, SendCommand: true, GracefulStop: true},
			"docker": {Terminal: true, SendCommand: true, GracefulStop: true, StopInput: true, UDP: true, WorkingDir: true},
		}}, nil
}

func (w *bedrockTransportWire) Call(_ context.Context, node, plugin, action, _ string, in map[string]any) (map[string]any, error) {
	if node == w.node && plugin == instancewire.Docker && action == "image.inspect" && in["reference"] == instancewire.BedrockImage {
		return map[string]any{"reference": instancewire.BedrockImage, "id": "sha256:" + strings.Repeat("a", 64), "engineId": "engine-1", "os": "linux", "architecture": "amd64"}, nil
	}
	if node == w.node && plugin == instancewire.Minecraft {
		switch action {
		case "environment.get":
			return map[string]any{"platform": "linux", "arch": "x86_64", "supported": true, "networkEgress": map[string]any{"ready": true}}, nil
		case instancewire.MinecraftBedrockCatalog:
			return map[string]any{"edition": "bedrock", "platform": "linux-x86_64", "channel": "stable", "source": "mojang", "serverVersion": "1.21.93.1", "eulaUrl": "https://www.minecraft.net/eula"}, nil
		}
	}
	return nil, fmt.Errorf("意外的节点查询：%s %s %s", node, plugin, action)
}

func (w *bedrockTransportWire) Submit(_ context.Context, node, plugin, action, request string, payload map[string]any) (string, error) {
	if node != w.node || plugin != instancewire.Minecraft || action != instancewire.MinecraftBedrockSubmit || request != w.request || payload["settings"] != w.settings {
		return "", fmt.Errorf("部署目标、设置或原编号不符")
	}
	w.submits++
	return "", context.DeadlineExceeded
}
