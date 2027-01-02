package instancewire

import (
	"context"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

const (
	terminalMethod = "/gsm.agent.v1.TerminalService/Attach"
	resourceMethod = "/gsm.agent.v1.ResourceService/Watch"
	resourceGet    = "instance.resources.get"

	// CloneDirectorySubmit 是同步受理动作，回执只给持久任务编号；CloneDirectoryTask
	// 是宿主持久异步任务，支持协作取消与标准 TaskProgress。
	CloneDirectorySubmit = "file.cloneDirectory.submit"
	CloneDirectoryTask   = "file.cloneDirectory"
	CloneDirectoryProbe  = "file.cloneDirectory.probe"
	CloneExportSubmit    = "file.cloneDirectory.export.submit"
	CloneExportTask      = "file.cloneDirectory.export"
	CloneImportSubmit    = "file.cloneDirectory.import.submit"
	CloneImportTask      = "file.cloneDirectory.import"
)

type ModeCaps struct {
	Terminal       bool `json:"terminal"`
	Resources      bool `json:"resources"`
	Limits         bool `json:"limits"`
	UDP            bool `json:"udp"`
	Env            bool `json:"env"`
	WorkingDir     bool `json:"workingDir"`
	GracefulStop   bool `json:"gracefulStop"`
	StopInput      bool `json:"stopInput,omitempty"`
	ForceStop      bool `json:"forceStop"`
	Kill           bool `json:"kill"`
	ManagedStdin   bool `json:"managedStdin"`
	SendCommand    bool `json:"sendCommand"`
	StopOnStdinEof bool `json:"stopOnStdinEof"`
	CPUCores       bool `json:"cpuCores"`
	NetworkMode    bool `json:"networkMode"`
	Events         bool `json:"events"`
}

type Caps struct {
	SaveVersion             int                 `json:"-"`
	DirectoryBackupVersion  int                 `json:"-"`
	JavaHome                bool                `json:"-"`
	Architecture            string              `json:"-"`
	SteamProblem            string              `json:"-"`
	SteamCreate             bool                `json:"-"`
	SteamNative             bool                `json:"-"`
	SteamNativeDefault      bool                `json:"-"`
	SteamBranch             bool                `json:"-"`
	SteamBranchesQuery      bool                `json:"-"`
	MinecraftProblem        string              `json:"-"`
	MinecraftBedrockProblem string              `json:"-"`
	MinecraftDockerCreate   bool                `json:"-"`
	BedrockDockerInspect    bool                `json:"-"`
	NativeCreate            bool                `json:"-"`
	CloneVersion            int                 `json:"-"`
	DirectoryClone          bool                `json:"directoryClone"`
	Modes                   []string            `json:"modes"`
	DirectoryPreview        bool                `json:"directoryPreview"`
	DirectoryBinding        bool                `json:"directoryBinding"`
	Limits                  []string            `json:"limits"`
	UDP                     bool                `json:"udp"`
	Env                     bool                `json:"env"`
	WorkingDir              bool                `json:"workingDir"`
	GracefulStop            bool                `json:"gracefulStop"`
	ForceStop               bool                `json:"forceStop"`
	StopOnStdinEof          bool                `json:"stopOnStdinEof"`
	Images                  []string            `json:"images"`
	Reasons                 []string            `json:"reasons"`
	OS                      string              `json:"os"`
	FileRoot                string              `json:"fileRoot"`
	ByMode                  map[string]ModeCaps `json:"byMode"`
	DirectoryGeneration     string              `json:"-"`
	actions                 map[string]map[string]*pb.Action
	pluginVersions          map[string]string
	inventory               *pb.PluginInventory
	inventoryInterrupted    bool
	nativeInterrupted       bool
	dockerInterrupted       bool
}

func (c Caps) InventoryKnown() bool { return c.inventory != nil }

func (c Caps) ConnectionInterrupted(provider string) bool {
	return c.inventoryInterrupted || provider == Native && c.nativeInterrupted || provider == Docker && c.dockerInterrupted
}

func (c Caps) HasProvider(plugin string) bool {
	if _, ready := c.actions[plugin]; ready {
		return true
	}
	for _, item := range c.inventory.GetInstalled() {
		if item.GetMetadata().GetPluginId() == plugin {
			return true
		}
	}
	return false
}

// 插件仍在启动或重载时不能把缺动作当作明确停用。
func (c Caps) ProviderMayBeLoading(plugin string) bool {
	if c.actions[plugin] != nil {
		return false
	}
	for _, item := range c.inventory.GetInstalled() {
		if item.GetMetadata().GetPluginId() == plugin {
			return item.GetEnabled()
		}
	}
	return false
}

func (c Caps) unavailable(plugin string) string {
	if _, ready := c.actions[plugin]; ready {
		return plugin + " 未发布兼容且完整的实例动作"
	}
	for _, item := range c.inventory.GetInstalled() {
		if item.GetMetadata().GetPluginId() != plugin {
			continue
		}
		if reason := pluginProblem(item.GetProblem()); reason != "" {
			return plugin + "：" + reason
		}
		if !item.GetEnabled() {
			return plugin + " 已安装但未启用"
		}
		return plugin + " 已启用但未就绪"
	}
	for _, item := range c.inventory.GetCandidates() {
		if item.GetMetadata().GetPluginId() != plugin {
			continue
		}
		if reason := pluginProblem(item.GetProblem()); reason != "" {
			return plugin + "：" + reason
		}
	}
	if c.InventoryKnown() {
		return plugin + " 未安装"
	}
	return plugin + " 未就绪，且无法核实安装状态"
}

func pluginProblem(problem *pb.PluginProblem) string {
	switch problem.GetCode() {
	case pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_PLATFORM_MISMATCH, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_MISSING_PLATFORM_BUILD:
		return "节点平台不适用或缺少对应的构建"
	case pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_AGENT_VERSION_MISMATCH, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_IPC_MISMATCH:
		return "Agent 或插件接口版本不兼容"
	case pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_DEPENDENCY:
		return "插件依赖未就绪"
	case pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_INVALID_PACKAGE, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_LIFECYCLE_FAILURE:
		return "插件安装或运行失败，请在节点插件页面核查"
	}
	return ""
}

func (c Caps) SupportsAction(plugin, action string, asynchronous bool) bool {
	a := c.actions[plugin][action]
	return a != nil && a.GetAsynchronous() == asynchronous
}

const (
	Minecraft               = "minecraft.deployment"
	MinecraftDeploy         = "deployment.run"
	MinecraftBedrockCatalog = "bedrock.catalog"
	MinecraftBedrockSubmit  = "bedrock.submit"
	MinecraftBedrockDeploy  = "bedrock.deploy"
	MinecraftModsList       = "mods.list"
	MinecraftModsPrepare    = "mods.prepare"
	MinecraftModsInstall    = "mods.install"
	MinecraftModsReconcile  = "mods.reconcile"
)

func stableVersionAtLeast(version string, minimum [3]uint64) bool {
	version, _, _ = strings.Cut(version, "+")
	parts := strings.Split(version, ".")
	if len(parts) != 3 {
		return false
	}
	var parsed [3]uint64
	for i, part := range parts {
		v, err := strconv.ParseUint(part, 10, 64)
		if err != nil || strconv.FormatUint(v, 10) != part {
			return false
		}
		parsed[i] = v
	}
	return slices.Compare(parsed[:], minimum[:]) >= 0
}

func (c Caps) SupportsMinecraftUnstartedWriterRecovery() bool {
	return c.OS == "linux" && stableVersionAtLeast(c.pluginVersions[Minecraft], [3]uint64{0, 2, 2}) &&
		stableVersionAtLeast(c.pluginVersions[Docker], [3]uint64{0, 2, 16}) && c.SupportsAction(Minecraft, MinecraftModsReconcile, true)
}

func (c Caps) MinecraftModsProblem() string {
	if !stableVersionAtLeast(c.inventory.GetAgentVersion(), [3]uint64{0, 8, 0}) {
		return "未核实节点 Agent 至少为 0.8.0，请检查或更新节点"
	}
	plugins := []struct {
		id      string
		minimum [3]uint64
	}{
		{Minecraft, [3]uint64{0, 2, 0}}, {Native, [3]uint64{0, 3, 9}},
	}
	if c.OS == "linux" {
		plugins = append(plugins, struct {
			id      string
			minimum [3]uint64
		}{Docker, [3]uint64{0, 2, 14}})
	}
	for _, plugin := range plugins {
		if _, ready := c.actions[plugin.id]; !ready {
			return c.unavailable(plugin.id)
		}
		if !stableVersionAtLeast(c.pluginVersions[plugin.id], plugin.minimum) {
			return plugin.id + " 版本不兼容，请更新节点插件"
		}
	}
	// network.egress 是桥接插件，不一定发布外部动作。
	const network = "network.egress"
	ready := false
	for _, item := range c.inventory.GetInstalled() {
		if item.GetMetadata().GetPluginId() != network {
			continue
		}
		if reason := pluginProblem(item.GetProblem()); reason != "" {
			return network + "：" + reason
		}
		if !item.GetEnabled() {
			return network + " 已安装但未启用"
		}
		if !stableVersionAtLeast(item.GetMetadata().GetVersion(), [3]uint64{0, 1, 1}) {
			return network + " 版本不兼容，请更新节点插件"
		}
		if item.GetWorkerGeneration() == 0 {
			return network + " 已启用但未就绪"
		}
		ready = true
		break
	}
	if !ready {
		return c.unavailable(network)
	}
	if !c.SupportsAction(Minecraft, MinecraftModsList, true) || !c.SupportsAction(Minecraft, MinecraftModsPrepare, false) ||
		!c.SupportsAction(Minecraft, MinecraftModsInstall, true) || !c.SupportsAction(Minecraft, MinecraftModsReconcile, true) {
		return "Minecraft 模组动作不兼容，请更新节点插件"
	}
	return ""
}

// MinecraftPresetModsProblem 适用于按实例预设和工作目录安装、没有原部署绑定的目标，
// 须在 MinecraftModsProblem 通过后调用：节点须支持全部加载器及空构建；原生与 PTY 另需 process.native
// 配套处理仅运行方式的维护检查，Linux Docker 另需配套写入能力。
func (c Caps) MinecraftPresetModsProblem(mode string) string {
	if !stableVersionAtLeast(c.pluginVersions[Minecraft], [3]uint64{0, 2, 3}) {
		return "按实例预设安装模组或插件需要 minecraft.deployment 0.2.3 或更高版本，请更新节点插件后刷新"
	}
	if mode == "docker" {
		if !stableVersionAtLeast(c.pluginVersions[Docker], [3]uint64{0, 2, 19}) {
			return "Docker 实例按预设安装模组或插件需要 process.docker 0.2.19 或更高版本，请更新节点插件后刷新"
		}
		return ""
	}
	if !stableVersionAtLeast(c.pluginVersions[Native], [3]uint64{0, 3, 12}) {
		return "原生或 PTY 实例按预设安装模组或插件需要 process.native 0.3.12 或更高版本，请更新节点插件后刷新"
	}
	return ""
}

func (c Caps) canCreateWithID(provider string) bool {
	id := property(c.actions[provider]["instance.save"].GetInputSchema().AsMap(), "createId")
	return id["type"] == "string" && id["format"] == "uuid"
}

// SupportsCreateID 表示节点能使用面板预分配的身份保存，并允许在回执丢失后读取原对象。
func (c Caps) SupportsCreateID(provider string) bool {
	return c.canCreateWithID(provider) && c.SupportsAction(provider, "instance.get", false)
}

func (c Caps) minecraftProblem() string {
	if !c.SupportsAction(Minecraft, "environment.get", false) || !c.SupportsAction(Minecraft, "catalog.get", false) || !c.SupportsAction(Minecraft, MinecraftDeploy, true) {
		return c.unavailable(Minecraft)
	}
	input := c.actions[Minecraft][MinecraftDeploy].GetInputSchema().AsMap()
	if property(input, "directory")["type"] != "string" || property(input, "acceptEula")["type"] != "boolean" || property(input, "memory", "minMb")["type"] != "integer" {
		return "Minecraft 部署参数不兼容，请更新节点插件"
	}
	for _, core := range []string{"vanilla", "paper", "fabric", "forge"} {
		if !advertisedEnum(property(input, "core"), core) {
			return "Minecraft 核心清单不兼容，请更新节点插件"
		}
	}
	return ""
}

// CanForceStopRun 用于已经核实运行模式的实例；Docker 停机持锁时镜像列表可能读不到。
func (c Caps) CanForceStopRun(mode string) bool {
	if mode == "docker" {
		return c.SupportsAction(Docker, "instance.get", false) && c.SupportsAction(Docker, "instance.stop", true) &&
			c.SupportsAction(Docker, "instance.forceStop", false)
	}
	return c.ByMode[mode].ForceStop
}

func (c *Caps) add(mode string, m ModeCaps) {
	c.Modes = append(c.Modes, mode)
	c.ByMode[mode] = m
	if m.Limits {
		c.Limits = append(c.Limits, mode)
	}
	c.UDP = c.UDP || m.UDP
	c.Env = c.Env || m.Env
	c.WorkingDir = c.WorkingDir || m.WorkingDir
	c.GracefulStop = c.GracefulStop || m.GracefulStop
	c.ForceStop = c.ForceStop || m.ForceStop
	c.StopOnStdinEof = c.StopOnStdinEof || m.StopOnStdinEof
}

func property(schema map[string]any, fields ...string) map[string]any {
	for _, field := range fields {
		props, _ := schema["properties"].(map[string]any)
		schema, _ = props[field].(map[string]any)
	}
	return schema
}

func advertisedEnum(schema map[string]any, value string) bool {
	values, _ := schema["enum"].([]any)
	return slices.Contains(values, any(value))
}

func integerArray(schema map[string]any) bool {
	items, _ := schema["items"].(map[string]any)
	return schema["type"] == "array" && items["type"] == "integer"
}

func (s *Service) Capabilities(ctx context.Context, node string) (Caps, error) {
	var out Caps
	err := s.onNode(ctx, node, func(n store.Node, c *agentclient.Client) error {
		var err error
		out, err = probeCapabilities(ctx, n.ID, c)
		return err
	})
	return out, err
}

func readInventory(ctx context.Context, c *agentclient.Client) (*pb.PluginInventory, error) {
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	return c.Plugins.ListPlugins(call, &emptypb.Empty{})
}

func declaredCapabilities(ctx context.Context, client *agentclient.Client) (Caps, map[string][]string, error) {
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	list, err := client.Node.ListCapabilities(call, &emptypb.Empty{})
	cancel()
	if err != nil {
		return Caps{}, nil, err
	}
	if list == nil {
		return Caps{}, nil, errors.New("Agent 未返回实例能力清单")
	}
	c := Caps{Modes: []string{}, Limits: []string{}, Images: []string{}, Reasons: []string{},
		ByMode: map[string]ModeCaps{}, actions: map[string]map[string]*pb.Action{}, pluginVersions: map[string]string{}}
	streams := map[string][]string{}
	for _, plugin := range list.GetPlugins() {
		id := plugin.GetPluginId()
		c.pluginVersions[id] = plugin.GetPluginVersion()
		streams[id] = plugin.GetStreamingMethods()
		c.actions[id] = map[string]*pb.Action{}
		for _, action := range plugin.GetActions() {
			c.actions[id][action.GetName()] = action
		}
	}
	if client.Plugins != nil {
		c.inventory, err = readInventory(ctx, client)
		c.inventoryInterrupted = agentclient.TransportUnavailable(ctx, err)
		c.OS = c.inventory.GetNodeTarget().GetOs()
		c.Architecture = c.inventory.GetNodeTarget().GetArch()
	}
	c.SteamNative = c.declaresSteamNative()
	return c, streams, nil
}

func probeCapabilities(ctx context.Context, node string, client *agentclient.Client) (Caps, error) {
	c, streams, err := declaredCapabilities(ctx, client)
	if err != nil {
		return Caps{}, err
	}
	c.SteamProblem, c.MinecraftProblem = c.steamProblem(), c.minecraftProblem()
	c.MinecraftBedrockProblem = c.minecraftBedrockProblem()
	if c.SupportsAction(Steam, "deployment.submit", false) {
		deploy := c.actions[Steam]["deployment.submit"].GetInputSchema().AsMap()
		c.SteamBranch = property(deploy, "game", "branch")["type"] == "string"
	}
	c.SteamBranchesQuery = c.SupportsAction(Steam, "branches.submit", false) && c.SupportsAction(Steam, "branches.list", true)
	c.NativeCreate = c.canCreateWithID(Native)
	c.SteamCreate = c.NativeCreate
	if c.OS == "linux" {
		c.SteamCreate = c.canCreateWithID(Docker)
		save := c.actions[Docker]["instance.save"].GetInputSchema().AsMap()
		c.MinecraftDockerCreate = c.SteamCreate && property(save, "expectedEngineId")["type"] == "string" && property(save, "expectedImageId")["type"] == "string"
		c.BedrockDockerInspect = c.MinecraftDockerCreate && c.SupportsAction(Docker, "image.inspect", false) &&
			property(c.actions[Docker]["image.inspect"].GetInputSchema().AsMap(), "reference")["type"] == "string"
	}
	probe := func(plugin, action string, input map[string]any) (map[string]any, error) {
		req, err := request(plugin, action, newRequestID(), input)
		if err != nil {
			return nil, err
		}
		reply, err := invoke(ctx, client, req)
		if err != nil {
			return nil, err
		}
		if reply.GetTask() != nil {
			return nil, errors.New("Agent 能力探测意外返回任务")
		}
		return reply.GetOutput().AsMap(), nil
	}
	if c.SupportsAction(Files, "file.instanceSaveCapabilities", false) {
		if out, err := probe(Files, "file.instanceSaveCapabilities", map[string]any{}); err == nil && out["version"] == float64(1) {
			c.SaveVersion = 1
			if out["directoryBackupVersion"] == float64(1) {
				c.DirectoryBackupVersion = 1
			}
		}
	}
	ready := func(plugin string) bool {
		return c.SupportsAction(plugin, "instance.list", false) && c.SupportsAction(plugin, "instance.get", false) &&
			c.SupportsAction(plugin, "instance.save", false) && c.SupportsAction(plugin, "instance.start", true)
	}
	if ready(Native) {
		config := property(c.actions[Native]["instance.save"].GetInputSchema().AsMap(), "config")
		control, err := probe(Native, "instance.list", nil)
		c.nativeInterrupted = agentclient.TransportUnavailable(ctx, err)
		_, listed := control["instances"].([]any)
		if err == nil && listed {
			var probeControl map[string]any
			if c.SupportsAction(Native, "instance.controlCapabilities", false) {
				probeControl, err = probe(Native, "instance.controlCapabilities", nil)
				c.nativeInterrupted = agentclient.TransportUnavailable(ctx, err)
				if err != nil {
					c.Reasons = append(c.Reasons, "无法核实原生 Runner 控制能力；请重试")
				}
			}
			c.JavaHome = flag(probeControl, "javaHome") && c.DeclaresJavaBinding()
			grace := flag(probeControl, "gracefulStop") && c.SupportsAction(Native, "instance.stopGracefully", true)
			events := flag(probeControl, "eventPolicy") && c.SupportsAction(Native, "instance.events.get", false) && c.SupportsAction(Native, "instance.events.save", false)
			force := flag(probeControl, "forceStop") && grace && c.SupportsAction(Native, "instance.forceStop", false)
			kill := flag(probeControl, "kill") && c.SupportsAction(Native, "instance.kill", true)
			managedStdin := flag(probeControl, "managedStdin") && property(config, "managedStdin") != nil && c.SupportsAction(Native, "instance.sendCommand", true)
			if !grace {
				c.Reasons = append(c.Reasons, "当前原生 Runner 未确认正常停止能力；不会改用旧强制停止")
			}
			confirmedResource := false
			if c.SupportsAction(Native, resourceGet, false) && advertisedEnum(property(config, "mode"), "native") {
				// 以不存在的合法代次探测协议，不启动进程、不采样；NotFound 须来自 Runner 的实例查找。
				_, probeErr := probe(Native, resourceGet, map[string]any{"instanceId": newRequestID(), "runId": newRequestID()})
				st := status.Convert(probeErr)
				confirmedResource = st != nil && st.Code() == codes.NotFound && st.Message() == "实例不存在"
				if !confirmedResource {
					c.Reasons = append(c.Reasons, "未能核实原生 Runner 的资源协议；暂不显示普通原生限额或资源")
				}
			}
			if advertisedEnum(property(config, "mode"), "native") {
				c.add("native", ModeCaps{Limits: confirmedResource && property(config, "limits") != nil,
					CPUCores:     flag(probeControl, "cpuCores") && integerArray(property(config, "cpuCores")),
					Resources:    confirmedResource && slices.Contains(streams[Native], resourceMethod),
					GracefulStop: grace, ForceStop: force, Kill: kill, ManagedStdin: managedStdin, SendCommand: managedStdin,
					StopOnStdinEof: grace && flag(probeControl, "stopOnStdinEof") && property(config, "stopOnStdinEof") != nil,
					Events:         events})
			}
			if advertisedEnum(property(config, "mode"), "pty") && slices.Contains(streams[Native], terminalMethod) {
				c.add("pty", ModeCaps{Terminal: true, GracefulStop: grace, ForceStop: force, Kill: kill, SendCommand: true, Events: events})
			}
		} else {
			c.Reasons = append(c.Reasons, "无法读取原生实例，暂不提供原生创建")
		}
	} else {
		c.Reasons = append(c.Reasons, c.unavailable(Native))
	}
	if ready(Docker) && c.SupportsAction(Docker, "image.list", false) {
		config := property(c.actions[Docker]["instance.save"].GetInputSchema().AsMap(), "config")
		if advertisedEnum(property(config, "mode"), "docker") {
			data, err := probe(Docker, "image.list", nil)
			c.dockerInterrupted = agentclient.TransportUnavailable(ctx, err)
			images, valid := imageNames(data)
			if err == nil && valid {
				c.Images = images
				ports, _ := property(config, "ports")["items"].(map[string]any)
				stop := c.actions[Docker]["instance.stop"]
				grace := stop.GetAsynchronous()
				terminal := slices.Contains(streams[Docker], terminalMethod)
				stopInput := grace && terminal && property(stop.GetInputSchema().AsMap(), "stopInput")["type"] == "string"
				networkMode := property(config, "networkMode")
				c.add("docker", ModeCaps{Terminal: terminal, SendCommand: terminal,
					Resources:   c.SupportsAction(Docker, resourceGet, false) && slices.Contains(streams[Docker], resourceMethod),
					CPUCores:    integerArray(property(config, "cpuCores")),
					NetworkMode: networkMode["type"] == "string" && advertisedEnum(networkMode, "bridge") && advertisedEnum(networkMode, "host"),
					Limits:      property(config, "limits") != nil, UDP: advertisedEnum(property(ports, "protocol"), "udp"),
					Env: property(config, "env") != nil, WorkingDir: property(config, "workingDir") != nil,
					GracefulStop: grace, StopInput: stopInput, ForceStop: c.CanForceStopRun("docker"),
					Kill:   c.SupportsAction(Docker, "instance.kill", true),
					Events: c.SupportsAction(Docker, "instance.events.get", false) && c.SupportsAction(Docker, "instance.events.save", false)})
			} else {
				c.Reasons = append(c.Reasons, "无法核实 Docker Engine 和本机镜像；检查节点后重试")
			}
		} else {
			c.Reasons = append(c.Reasons, "Docker 提供方未声明兼容的保存配置模式")
		}
	} else {
		c.Reasons = append(c.Reasons, c.unavailable(Docker))
	}
	if c.OS == "linux" && c.SteamNative && !c.ByMode["docker"].WorkingDir && client.Packages != nil {
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		policy, err := client.Packages.GetPolicy(call, &emptypb.Empty{})
		cancel()
		c.SteamNativeDefault = err == nil && policy.GetContainerManaged()
	}
	if len(c.Limits) > 0 {
		c.Reasons = append(c.Reasons, "限额配置可提交；宿主计量及能否执行以 Agent 保存或启动时核验为准")
	}
	c.DirectoryPreview = c.SupportsAction(Files, "file.list", false)
	if c.DirectoryPreview && c.OS == "linux" {
		c.FileRoot = "/"
	}
	if c.SupportsAction(Files, "file.directoryCapabilities", false) {
		data, err := probe(Files, "file.directoryCapabilities", nil)
		if err == nil && MatchesDirectoryNode(node, wireString(data, "nodeId")) && wireString(data, "generation") != "" {
			c.DirectoryGeneration = wireString(data, "generation")
			// 旧版执行器不返回 cloneVersion 或返回 0；只有确认执行器已升级才开放克隆。
			if v, ok := data["cloneVersion"].(float64); ok && v >= 1 && v < 1<<53 && math.Trunc(v) == v {
				c.CloneVersion = int(v)
			}
			c.DirectoryBinding = data["bindingVersion"] == float64(1) &&
				c.SupportsAction(Files, "file.resolveDirectory", false) && c.SupportsAction(Files, "file.createBoundDirectory", false) &&
				c.SupportsAction(Files, boundSubmit, false) && c.SupportsAction(Files, boundTask, true)
			c.DirectoryClone = c.CloneDirectoryProblem() == "" && c.DirectoryBinding
		} else {
			c.DirectoryPreview, c.FileRoot = false, ""
			c.Reasons = append(c.Reasons, "无法核实文件视图的节点身份或授权代次；请重试")
		}
	}
	if !c.DirectoryPreview {
		c.Reasons = append(c.Reasons, "节点暂不能预览目录，可手填已有宿主工作目录")
	}
	if !c.DirectoryBinding {
		c.Reasons = append(c.Reasons, "节点未确认目录归属绑定及条件清理；不会自动认领目录")
	}
	return c, ctx.Err()
}

func flag(data map[string]any, key string) bool { value, _ := data[key].(bool); return value }

func (c Caps) steamProblem() string {
	if c.actions[Steam] == nil {
		return c.unavailable(Steam)
	}
	for _, name := range []string{"environment.get", "environment.probe.submit", "accounts.list", "accounts.active.set", "accounts.delete.submit", "auth.begin", "auth.status", "auth.respond", "deployment.submit"} {
		if !c.SupportsAction(Steam, name, false) {
			return "Steam 部署插件未提供兼容的同步接口：" + name
		}
	}
	for _, name := range []string{"auth.run", "environment.probe", "accounts.delete", "deployment.run"} {
		if !c.SupportsAction(Steam, name, true) {
			return "Steam 部署插件未提供持久任务：" + name
		}
	}
	schema := c.actions[Steam]["auth.respond"].GetInputSchema().AsMap()
	if property(schema, "value")["writeOnly"] != true || property(schema, "challengeId")["format"] != "uuid" || property(schema, "taskId")["format"] != "uuid" || property(schema, "accountId")["format"] != "uuid" {
		return "Steam 插件未声明安全的一次性认证应答"
	}
	deploy := c.actions[Steam]["deployment.submit"].GetInputSchema().AsMap()
	for _, action := range []string{"install", "update", "validate", "reinstall"} {
		if !advertisedEnum(property(deploy, "game", "action"), action) {
			return "Steam 部署动作版本不兼容"
		}
	}
	if property(deploy, "game", "appId")["type"] != "string" || property(deploy, "game", "confirmReinstall")["type"] != "boolean" {
		return "Steam 部署参数版本不兼容"
	}
	return ""
}

func imageNames(data map[string]any) ([]string, bool) {
	rows, ok := data["images"].([]any)
	if !ok {
		return nil, false
	}
	images := []string{}
	for _, row := range rows {
		image, _ := row.(map[string]any)
		id := wireString(image, "id")
		tags, ok := image["tags"].([]any)
		if id == "" || !ok {
			return nil, false
		}
		count := len(images)
		for _, raw := range tags {
			tag, ok := raw.(string)
			if !ok {
				return nil, false
			}
			if tag != "" && tag != "<none>:<none>" {
				images = append(images, tag)
			}
		}
		if count == len(images) {
			images = append(images, id)
		}
	}
	slices.Sort(images)
	return slices.Compact(images), true
}

const SaveAction = "file.instanceSave"

func (c Caps) DirectoryBackupsProblem() string {
	if c.DirectoryBackupVersion != 1 || !c.SupportsAction(Files, SaveAction, false) || !c.SupportsAction(Files, SaveAction+".task", true) {
		return "节点未提供目录备份能力，请更新并启用文件管理插件（Linux 同时核对文件执行器）"
	}
	return ""
}

func (c Caps) MinecraftSavesProblem() string {
	if !stableVersionAtLeast(c.pluginVersions[Files], [3]uint64{0, 2, 3}) || !c.SupportsAction(Files, "file.instanceSaveCapabilities", false) || !c.SupportsAction(Files, SaveAction, false) || !c.SupportsAction(Files, SaveAction+".task", true) || c.SaveVersion != 1 {
		return "请升级并启用 file.manager >= 0.2.3（存档协议 v1；Linux 需同步更新文件执行器）"
	}
	return ""
}

// CloneDirectoryProblem 返回节点当前不能执行实例克隆的具体原因；空串表示全部门通过。
func (c Caps) CloneDirectoryProblem() string {
	if _, ready := c.actions[Files]; !ready {
		return c.unavailable(Files)
	}
	if !stableVersionAtLeast(c.pluginVersions[Files], [3]uint64{0, 2, 4}) {
		return "实例克隆需要 file.manager 0.2.4 或更高版本，请更新并启用节点文件插件后重试"
	}
	if !c.SupportsAction(Files, CloneDirectorySubmit, false) || !c.SupportsAction(Files, CloneDirectoryTask, true) {
		return "节点文件插件未提供兼容的目录克隆动作，请更新 file.manager 后重试"
	}
	if c.CloneVersion < 1 {
		return "节点文件执行器未确认支持目录克隆（cloneVersion 缺失或低于 1），请升级文件执行器后重试"
	}
	return ""
}
