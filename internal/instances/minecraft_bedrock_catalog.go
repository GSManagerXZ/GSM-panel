package instances

import (
	"context"
	"errors"
	"slices"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type MinecraftBedrockEnvironment struct {
	NodeID       string              `json:"nodeId"`
	Platform     string              `json:"platform"`
	Architecture string              `json:"architecture"`
	Ready        bool                `json:"ready"`
	Blockers     []map[string]string `json:"blockers"`
	Modes        []string            `json:"modes"`
	DockerImages []bedrockImage      `json:"dockerImages"`
	DockerReason string              `json:"dockerReason,omitempty"`
}

type MinecraftBedrockCatalog struct {
	NodeID        string `json:"nodeId"`
	Edition       string `json:"edition"`
	ServerVersion string `json:"serverVersion"`
	Channel       string `json:"channel"`
	Platform      string `json:"platform"`
	Source        string `json:"source"`
	EULAURL       string `json:"eulaUrl"`
	Note          string `json:"note"`
}

func (s *Service) MinecraftBedrockEnvironment(ctx context.Context, a Actor, id string) (MinecraftBedrockEnvironment, error) {
	if err := a.check(true); err != nil {
		return MinecraftBedrockEnvironment{}, err
	}
	node, err := s.db.Node(ctx, id)
	if err != nil {
		return MinecraftBedrockEnvironment{}, err
	}
	env, _, err := minecraftBedrockEnvironment(ctx, a, node, s.deploymentWire(node.Registration))
	return env, err
}

func minecraftBedrockEnvironment(ctx context.Context, a Actor, node store.Node, wire Gateway) (MinecraftBedrockEnvironment, instancewire.Caps, error) {
	env := MinecraftBedrockEnvironment{NodeID: node.ID, Blockers: []map[string]string{}, Modes: []string{}, DockerImages: []bedrockImage{}}
	var caps instancewire.Caps
	block := func(code, message string) (MinecraftBedrockEnvironment, instancewire.Caps, error) {
		env.Blockers = append(env.Blockers, map[string]string{"code": code, "message": message})
		return env, caps, a.check(true)
	}
	if node.Maintenance {
		return block("nodeOffline", "目标节点正在维护，恢复连接后重新检测")
	}
	var err error
	caps, err = wire.Capabilities(ctx, node.ID)
	if errors.Is(err, nodes.ErrIdentity) || errors.Is(err, instancewire.ErrRegistrationChanged) {
		return block("identityMismatch", "无法核实目标节点的原登记身份，请刷新核对节点")
	}
	if nodeUnavailable(err) {
		return block("nodeOffline", "节点离线或正在维护，恢复连接后重新检测")
	}
	if err != nil {
		return block("capability", "未能读取节点能力，请检查连接后重新检测")
	}
	env.Platform, env.Architecture = caps.OS, caps.Architecture
	if (caps.OS != "windows" && caps.OS != "linux") || !minecraftAMD64(caps.Architecture) {
		return block("platform", "Minecraft Bedrock 仅支持 Windows/Linux x86_64 节点")
	}
	if caps.MinecraftBedrockProblem != "" {
		return block("minecraftPlugin", caps.MinecraftBedrockProblem)
	}
	if err := a.check(true); err != nil {
		return env, caps, err
	}
	// 共用只读探测只采纳平台和联网结果，Java 与基岩版无关。
	out, err := wire.Call(ctx, node.ID, instancewire.Minecraft, "environment.get", operationID(), nil)
	if err != nil || out["platform"] != caps.OS || !minecraftAMD64(catalogString(out, "arch")) || out["supported"] != true {
		return block("environment", "未能核实 Bedrock 部署环境，请检查节点插件后重新检测")
	}
	network, _ := out["networkEgress"].(map[string]any)
	if network["ready"] != true {
		return block("networkEgress", "目标节点未通过联网探测，请检查出站联网插件及节点网络")
	}
	if bedrockModeReady(caps, "pty") {
		env.Modes = append(env.Modes, "pty")
	}
	if caps.OS == "linux" {
		if bedrockModeReady(caps, "docker") {
			env.Modes = append(env.Modes, "docker")
			for _, image := range bedrockImages {
				if image, ok := inspectBedrockImage(ctx, wire, node.ID, image); ok {
					env.DockerImages = append(env.DockerImages, image)
				}
			}
			if len(env.DockerImages) == 0 {
				env.DockerReason = "未核实可用的基岩版 Docker 镜像，请在此节点的环境管理安装或核验镜像后重新检测"
			}
		} else {
			env.DockerReason = "未能核实 Docker Engine 或兼容的容器插件，请检查此节点的 Docker 环境并更新容器插件后重试"
		}
	}
	if len(env.Modes) == 0 {
		return block("runner", "未能核实支持命令停机的 PTY 或 Docker，请更新对应实例插件后重新检测")
	}
	env.Ready = true
	return env, caps, a.check(true)
}

func bedrockModeReady(c instancewire.Caps, mode string) bool {
	m := c.ByMode[mode]
	if !slices.Contains(c.Modes, mode) || !m.GracefulStop || !m.SendCommand {
		return false
	}
	switch mode {
	case "native": // 只用于核对升级前已受理的操作。
		return c.NativeCreate && m.ManagedStdin
	case "pty":
		return c.NativeCreate && m.Terminal
	case "docker":
		return c.OS == "linux" && c.BedrockDockerInspect && m.Terminal && m.StopInput && m.WorkingDir && m.UDP
	}
	return false
}

func (s *Service) MinecraftBedrockCatalog(ctx context.Context, a Actor, id string) (MinecraftBedrockCatalog, error) {
	if err := a.check(true); err != nil {
		return MinecraftBedrockCatalog{}, err
	}
	node, err := s.db.Node(ctx, id)
	if err != nil {
		return MinecraftBedrockCatalog{}, err
	}
	wire := s.deploymentWire(node.Registration)
	caps, err := wire.Capabilities(ctx, id)
	if err != nil {
		return MinecraftBedrockCatalog{}, err
	}
	if caps.MinecraftBedrockProblem != "" {
		return MinecraftBedrockCatalog{}, catalogInvalid(caps.MinecraftBedrockProblem)
	}
	if (caps.OS != "windows" && caps.OS != "linux") || !minecraftAMD64(caps.Architecture) {
		return MinecraftBedrockCatalog{}, catalogInvalid("Minecraft Bedrock 仅支持 Windows/Linux x86_64 节点")
	}
	return minecraftBedrockCatalog(ctx, a, wire, id, caps.OS)
}

func minecraftBedrockCatalog(ctx context.Context, a Actor, wire Gateway, id, platform string) (MinecraftBedrockCatalog, error) {
	if err := a.check(true); err != nil {
		return MinecraftBedrockCatalog{}, err
	}
	out, err := wire.Call(ctx, id, instancewire.Minecraft, instancewire.MinecraftBedrockCatalog, operationID(), nil)
	if authErr := a.check(true); authErr != nil {
		return MinecraftBedrockCatalog{}, authErr
	}
	if err != nil {
		return MinecraftBedrockCatalog{}, catalogInvalid("节点未能读取官方 Bedrock 当前稳定版，请核对节点联网及上游状态后重试")
	}
	version := catalogString(out, "serverVersion")
	if out["edition"] != "bedrock" || out["channel"] != "stable" || out["platform"] != platform+"-x86_64" || out["source"] != "mojang" || out["eulaUrl"] != minecraftEULA || !minecraftBedrockVersion.MatchString(version) {
		return MinecraftBedrockCatalog{}, catalogInvalid("节点返回的 Bedrock 版本、平台或来源不符，请刷新并核对插件")
	}
	// 不投影下载 URL 或节点原始 note，避免将上游凭据/地址带入面板和任务卡。
	return MinecraftBedrockCatalog{NodeID: id, Edition: "bedrock", ServerVersion: version, Channel: "stable", Platform: platform + "-x86_64", Source: "mojang", EULAURL: minecraftEULA, Note: "官方发布 API 只提供当前稳定版；不提供 Preview 或历史版本。"}, nil
}
