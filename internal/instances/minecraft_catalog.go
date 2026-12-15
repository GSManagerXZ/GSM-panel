package instances

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strconv"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const (
	minecraftAttribution = "本服务由MSL开服器提供"
	minecraftHome        = "https://www.mslmc.cn"
)

type MinecraftRuntime struct {
	Kind            string `json:"kind"`
	EnvironmentID   string `json:"environmentId,omitempty"`
	EngineID        string `json:"engineId,omitempty"`
	ExpectedImageID string `json:"expectedImageId,omitempty"`
}

type minecraftRuntimeOption struct {
	MinecraftRuntime
	Version    string   `json:"version,omitempty"`
	Provider   string   `json:"provider,omitempty"`
	Reference  string   `json:"reference,omitempty"`
	JavaMajors []int    `json:"javaMajors"`
	Modes      []string `json:"modes"`
}

type MinecraftEnvironment struct {
	NodeID       string                   `json:"nodeId"`
	Platform     string                   `json:"platform"`
	Architecture string                   `json:"architecture"`
	Ready        bool                     `json:"ready"`
	Blockers     []map[string]string      `json:"blockers"`
	Runtimes     []minecraftRuntimeOption `json:"runtimes"`
	Attribution  string                   `json:"attribution"`
	Home         string                   `json:"home"`
}

type MinecraftCatalog struct {
	NodeID           string   `json:"nodeId"`
	Core             string   `json:"core"`
	Source           string   `json:"source"`
	Versions         []string `json:"versions"`
	MinecraftVersion string   `json:"minecraftVersion,omitempty"`
	ResolvedBuild    string   `json:"resolvedBuild,omitempty"`
	JavaMajor        int      `json:"javaMajor,omitempty"`
	Attribution      string   `json:"attribution"`
	Home             string   `json:"home"`
}

func (s *Service) deploymentWire(registration string) Gateway {
	if wire, ok := s.wire.(*instancewire.Service); ok && registration != "" {
		return wire.ForRegistration(registration)
	}
	return s.wire
}

func (s *Service) MinecraftEnvironment(ctx context.Context, a Actor, id string) (MinecraftEnvironment, error) {
	if err := a.check(true); err != nil {
		return MinecraftEnvironment{}, err
	}
	node, err := s.db.Node(ctx, id)
	if err != nil {
		return MinecraftEnvironment{}, err
	}
	env, _, err := minecraftEnvironment(ctx, a, node, s.deploymentWire(node.Registration))
	return env, err
}

func minecraftEnvironment(ctx context.Context, a Actor, node store.Node, wire Gateway) (MinecraftEnvironment, instancewire.Caps, error) {
	env := MinecraftEnvironment{NodeID: node.ID, Blockers: []map[string]string{}, Runtimes: []minecraftRuntimeOption{}, Attribution: minecraftAttribution, Home: minecraftHome}
	var caps instancewire.Caps
	addBlocker := func(code, message string) {
		env.Blockers = append(env.Blockers, map[string]string{"code": code, "message": message})
	}
	block := func(code, message string) (MinecraftEnvironment, instancewire.Caps, error) {
		addBlocker(code, message)
		return env, caps, a.check(true)
	}
	if node.Maintenance {
		return block("nodeOffline", "目标节点正在维护，恢复连接后重新检测")
	}
	caps, err := wire.Capabilities(ctx, node.ID)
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
		return block("platform", "Minecraft Java 部署仅支持 Windows/Linux x86_64 节点")
	}
	if caps.MinecraftProblem != "" {
		return block("minecraftPlugin", caps.MinecraftProblem)
	}
	if err := a.check(true); err != nil {
		return env, caps, err
	}
	out, err := wire.Call(ctx, node.ID, instancewire.Minecraft, "environment.get", operationID(), nil)
	if err != nil || out["platform"] != caps.OS || !minecraftAMD64(catalogString(out, "arch")) || out["supported"] != true {
		return block("environment", "未能核实 Minecraft 部署环境，请检查节点插件并重新检测")
	}
	if minecraftNumber(out["deploymentSchema"], 2) != 2 {
		return block("minecraftPlugin", "节点尚不支持选择 Minecraft 运行环境，请更新 Minecraft 部署插件后重新检测")
	}
	network, _ := out["networkEgress"].(map[string]any)
	if network["ready"] != true {
		return block("networkEgress", "目标节点未通过版本清单联网探测，请检查出站联网插件及节点网络")
	}
	managed, _ := out["managedJdk"].(map[string]any)
	if !caps.NativeCreate || !caps.JavaHome || managed["ready"] != true {
		addBlocker("managedJdk", "未能核实受管 JDK 和原生 Runner，请检查 Java、原生进程插件和 Runner 是否已就绪")
	} else if !slices.Contains(caps.Modes, "pty") || !caps.ByMode["pty"].GracefulStop {
		addBlocker("managedJdk", "受管 JDK 部署需要支持命令停机的 PTY，请检查或更新原生进程插件和 Runner 后重新检测")
	} else {
		if err := a.check(true); err != nil {
			return env, caps, err
		}
		list, err := wire.Call(ctx, node.ID, instancewire.Java, "java.list", operationID(), nil)
		rows, ok := list["installations"].([]any)
		if err != nil || !ok {
			addBlocker("managedJdk", "无法读取目标节点已装 JDK，请检查环境管理并重新检测")
		} else {
			seen := map[string]bool{}
			for _, raw := range rows {
				row, _ := raw.(map[string]any)
				id, version, provider := catalogString(row, "environmentId"), catalogString(row, "version"), catalogString(row, "provider")
				major := minecraftNumber(row["major"], 65535)
				if !seen[id] && catalogRemoteID(id) && row["state"] == "ready" && row["os"] == caps.OS && minecraftAMD64(catalogString(row, "arch")) &&
					major != 0 && minecraftJDKVersion.MatchString(version) && (provider == "sponsor" || provider == "adoptium" || provider == "azul") {
					env.Runtimes = append(env.Runtimes, minecraftRuntimeOption{MinecraftRuntime: MinecraftRuntime{Kind: "managedJdk", EnvironmentID: id}, Version: version, Provider: provider, JavaMajors: []int{major}, Modes: []string{"pty"}})
					seen[id] = true
				}
			}
			if len(env.Runtimes) == 0 {
				addBlocker("managedJdk", "目标节点没有可用的受管 JDK，请先在环境管理安装")
			}
		}
	}
	if caps.OS == "linux" {
		image, _ := out["image"].(map[string]any)
		runtime := MinecraftRuntime{Kind: "image", EngineID: catalogString(image, "engineId"), ExpectedImageID: catalogString(image, "expectedImageId")}
		var majors []int
		rows, _ := image["javaMajors"].([]any)
		for _, value := range rows {
			if major := minecraftNumber(value, 65535); slices.Contains([]int{8, 11, 16, 17, 21, 25}, major) && !slices.Contains(majors, major) {
				majors = append(majors, major)
			}
		}
		if !caps.MinecraftDockerCreate || !slices.Contains(caps.Modes, "docker") || !caps.ByMode["docker"].WorkingDir {
			addBlocker("image", "Docker 实例提供方未就绪或不支持镜像身份核验，请检查 Engine 和 Docker 插件")
		} else if !caps.ByMode["docker"].StopInput {
			addBlocker("image", "Docker 部署需要支持命令停机，请更新 Docker 实例插件后重新检测")
		} else if image["ready"] != true || image["reference"] != instancewire.MinecraftImage || !runtime.valid() || len(majors) == 0 {
			addBlocker("image", "未核实本机的 Minecraft Java 项目镜像，请在环境管理检查 Engine、镜像安装及平台后刷新")
		} else {
			env.Runtimes = append(env.Runtimes, minecraftRuntimeOption{MinecraftRuntime: runtime, Reference: instancewire.MinecraftImage, JavaMajors: majors, Modes: []string{"docker"}})
		}
	}
	env.Ready = len(env.Runtimes) > 0
	return env, caps, a.check(true)
}

func (r MinecraftRuntime) valid() bool {
	switch r.Kind {
	case "managedJdk":
		return catalogRemoteID(r.EnvironmentID) && r.EngineID == "" && r.ExpectedImageID == ""
	case "image":
		return r.EnvironmentID == "" && r.EngineID != "" && len(r.EngineID) <= 128 && minecraftCleanText(r.EngineID) && minecraftImageID.MatchString(r.ExpectedImageID)
	default:
		return false
	}
}

func minecraftAMD64(arch string) bool { return arch == "x86_64" || arch == "amd64" }

var (
	minecraftVersionToken = regexp.MustCompile(`^[0-9][0-9A-Za-z._+\-]{0,31}$`)
	minecraftBuildToken   = regexp.MustCompile(`^[0-9A-Za-z._+\-]{1,32}$`)
	minecraftPaperBuild   = regexp.MustCompile(`^[0-9]{1,9}$`)
	minecraftLevelName    = regexp.MustCompile(`^[0-9A-Za-z._\-]{1,64}$`)
	minecraftJDKVersion   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+\-]{0,95}$`)
	minecraftImageID      = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

func minecraftPreset(core string) string {
	switch core {
	case "vanilla":
		return "minecraft-java"
	case "paper", "fabric", "forge":
		return core
	default:
		return ""
	}
}

func validateMinecraftSelection(core, version, build string, requireVersion bool) error {
	if minecraftPreset(core) == "" {
		return catalogInvalid("请选择原版、Paper、Fabric 或 Forge")
	}
	if (requireVersion || version != "" || build != "") && !minecraftVersionToken.MatchString(version) {
		return catalogInvalid("请选择有效的 Minecraft 版本")
	}
	if build != "" && (core == "vanilla" || !minecraftBuildToken.MatchString(build) || core == "paper" && !minecraftPaperBuild.MatchString(build)) {
		return catalogInvalid("所选核心不支持该构建号或加载器版本，请核对后重试")
	}
	return nil
}

func (s *Service) MinecraftCatalog(ctx context.Context, a Actor, id, core, version, build string) (MinecraftCatalog, error) {
	if err := a.check(true); err != nil {
		return MinecraftCatalog{}, err
	}
	if err := validateMinecraftSelection(core, version, build, false); err != nil {
		return MinecraftCatalog{}, err
	}
	node, err := s.db.Node(ctx, id)
	if err != nil {
		return MinecraftCatalog{}, err
	}
	wire := s.deploymentWire(node.Registration)
	caps, err := wire.Capabilities(ctx, id)
	if err != nil {
		return MinecraftCatalog{}, err
	}
	if caps.MinecraftProblem != "" {
		return MinecraftCatalog{}, catalogInvalid(caps.MinecraftProblem)
	}
	return minecraftCatalog(ctx, a, wire, id, core, version, build)
}

func minecraftCatalog(ctx context.Context, a Actor, wire Gateway, id, core, version, build string) (MinecraftCatalog, error) {
	input := map[string]any{"core": core}
	if version != "" {
		input["minecraftVersion"] = version
	}
	if build != "" {
		input["build"] = build
	}
	if err := a.check(true); err != nil {
		return MinecraftCatalog{}, err
	}
	out, err := wire.Call(ctx, id, instancewire.Minecraft, "catalog.get", operationID(), input)
	if authErr := a.check(true); authErr != nil {
		return MinecraftCatalog{}, authErr
	}
	if err != nil {
		return MinecraftCatalog{}, catalogInvalid("节点未能解析所选核心的版本或构建，请核对选择、节点联网及上游状态后重试")
	}
	c, err := projectMinecraftCatalog(id, core, version, out)
	if err == nil && build != "" && c.ResolvedBuild != build {
		return MinecraftCatalog{}, catalogInvalid("节点解析出的构建与所选构建不符，请刷新版本清单")
	}
	return c, err
}

func projectMinecraftCatalog(node, core, version string, out map[string]any) (MinecraftCatalog, error) {
	c := MinecraftCatalog{NodeID: node, Core: core, Source: catalogString(out, "source"), Versions: []string{}, MinecraftVersion: version, Attribution: minecraftAttribution, Home: minecraftHome}
	validSource := c.Source == "msl" || core == "vanilla" && c.Source == "mojang" || core == "fabric" && c.Source == "mojang" || core == "paper" && c.Source == "papermc" || core == "forge" && c.Source == "forge"
	versions, ok := out["versions"].([]any)
	if !ok || out["core"] != core || catalogString(out, "minecraftVersion") != version || !validSource {
		return MinecraftCatalog{}, catalogInvalid("目标节点未返回与所选核心/版本相符的目录，请重新查询")
	}
	seen := make(map[string]bool)
	for _, item := range versions {
		v, _ := item.(string)
		if minecraftVersionToken.MatchString(v) && !seen[v] {
			c.Versions = append(c.Versions, v)
			seen[v] = true
		}
	}
	if version == "" {
		return c, nil
	}
	c.JavaMajor = minecraftNumber(out["javaMajor"], 1000)
	switch core {
	case "paper":
		artifact, _ := out["artifact"].(map[string]any)
		if build := minecraftNumber(artifact["build"], 999999999); build > 0 {
			c.ResolvedBuild = strconv.Itoa(build)
		}
	case "fabric":
		fabric, _ := out["fabric"].(map[string]any)
		c.ResolvedBuild = catalogString(fabric, "loader")
	case "forge":
		forge, _ := out["forge"].(map[string]any)
		c.ResolvedBuild = catalogString(forge, "version")
	}
	if c.JavaMajor == 0 || out["javaRequirementError"] != nil && out["javaRequirementError"] != "" {
		return MinecraftCatalog{}, catalogInvalid("节点未能确认该版本与构建的 Java 主版本，请检查插件版本或选择有明确要求的版本")
	}
	if b, present := out["build"]; present && (core == "vanilla" && b != nil || core != "vanilla" && b != c.ResolvedBuild) || core != "vanilla" && !minecraftBuildToken.MatchString(c.ResolvedBuild) {
		return MinecraftCatalog{}, catalogInvalid("节点未确认所选构建，请重新查询")
	}
	return c, nil
}

func minecraftNumber(raw any, max int) int {
	n, _ := raw.(float64)
	if n < 1 || n > float64(max) || n != float64(int(n)) {
		return 0
	}
	return int(n)
}
