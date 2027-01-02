package instances

import (
	"context"
	"errors"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/status"
)

const (
	steamImage          = instancewire.SteamImage
	steamRunNonRoot     = "/usr/local/bin/gsm-run-game"
	steamRootLayout     = "root"
	steamGameDir        = "/data/server"
	steamRootUpdate     = "节点不支持将 Steam 服务端安装到实例目录本身，请升级 Steam 部署与 Docker 实例插件后重试"
	steamDocker         = "docker"
	steamNative         = instancewire.SteamRuntimeNative
	steamInstanceNative = "instanceNative"
	steamNativeNotice   = "不使用 Docker 时，需要自行补齐对应游戏的运行库，否则游戏可能启动失败。"
)

type SteamCatalog struct {
	NodeID                     string              `json:"nodeId"`
	Platform                   string              `json:"platform"`
	Architecture               string              `json:"architecture"`
	BasePath                   string              `json:"basePath"`
	Runtime                    string              `json:"runtime,omitempty"`
	NativeConfirmationRequired bool                `json:"nativeConfirmationRequired,omitempty"`
	Ready                      bool                `json:"ready"`
	ProbeRequired              bool                `json:"probeRequired"`
	SteamCMDDirectory          *string             `json:"steamcmdDirectory,omitempty"`
	DisableSelfUpdate          *bool               `json:"disableSteamcmdSelfUpdate,omitempty"`
	SupportsBetaBranch         bool                `json:"supportsBetaBranch"`
	BranchUnavailableReason    string              `json:"branchUnavailableReason,omitempty"`
	SupportsBranchLookup       bool                `json:"supportsBranchLookup"`
	SupportsDeleteAppManifest  bool                `json:"supportsDeleteAppManifest,omitempty"`
	CatalogSHA256              string              `json:"catalogSha256,omitempty"`
	Blockers                   []map[string]string `json:"blockers"`
	Warnings                   []map[string]string `json:"warnings,omitempty"`
	Games                      []map[string]any    `json:"games"`
	HasMoreGames               bool                `json:"hasMoreGames,omitempty"`
	node                       store.Node
	caps                       instancewire.Caps
	rootLayout                 bool
	templateUpdate             bool
	steamcmdConfigToken        string
}

const (
	steamToolDirectory      = "请在目标 Windows 节点的「插件 → Steam 游戏部署 → 配置」填写 SteamCMD 安装目录"
	steamToolMissing        = "目标 Windows 节点未检测到 SteamCMD，请前往该节点的「环境管理」安装后重新检测"
	steamToolInvalid        = "未能核实 SteamCMD，请检查目标节点插件配置中的安装目录、steamcmd.exe 和执行权限后重试"
	steamLinuxToolDirectory = "请在目标 Linux 节点的「插件 → Steam 游戏部署 → 配置」填写 SteamCMD 安装绝对目录"
	steamLinuxToolMissing   = "目标 Linux 节点未检测到 SteamCMD，请前往该节点的「环境管理」安装，或配置手工安装目录后重新检测"
	steamLinuxToolInvalid   = "未能核实 Linux SteamCMD，请检查插件配置中的目录、steamcmd.sh 及执行权限后重试"
	steamToolNotInit        = "SteamCMD 尚未完成首次初始化；请先初始化安装目录，或明确关闭「禁用 SteamCMD 自身更新」后重试"
	steamToolHelperOld      = "目标节点的 Docker 实例插件不支持禁用 SteamCMD 自身更新；请升级该插件后重试"
	steamToolConfigChanged  = "SteamCMD 插件配置已变化，未启动工具；请重新预检后发起新操作"
	steamToolConfigClash    = "私有 SteamCMD 目录已有无法确认归属的 steam.cfg，原配置已保留；请核对后重试"
)

func (c SteamCatalog) native() bool { return c.Platform == "windows" || c.Runtime == steamNative }

func steamHasImage(images []string, ref string) bool {
	short := strings.TrimPrefix(ref, "docker.io/")
	return slices.ContainsFunc(images, func(image string) bool {
		return strings.TrimPrefix(image, "docker.io/") == short
	})
}

func (c SteamCatalog) environment() map[string]any {
	environment := map[string]any{}
	if c.Platform == "windows" && catalogAbsolute(c.Platform, c.node.SteamCMDDirectory) {
		environment["steamcmdDirectory"] = c.node.SteamCMDDirectory
	}
	if c.Platform == "linux" && c.native() {
		environment["runtime"] = steamNative
	}
	if c.steamcmdConfigToken != "" {
		environment["expectedSteamcmdConfigToken"] = c.steamcmdConfigToken
	}
	return environment
}

// 配置只由节点解释；旧节点没有策略字段时只沿用旧路径，不推断禁更状态。
func (c *SteamCatalog) readToolSettings(env map[string]any) (code, message string) {
	if c.native() {
		if dir, ok := env["steamcmdDirectory"].(string); ok {
			c.SteamCMDDirectory = &dir
		}
	}
	if raw, present := env["disableSteamcmdSelfUpdate"]; present || env["steamcmdConfigToken"] != nil {
		policy, ok := raw.(bool)
		c.steamcmdConfigToken = catalogString(env, "steamcmdConfigToken")
		if !ok || !validSteamManifestSHA(c.steamcmdConfigToken) {
			return "environment", "节点未返回可核实的 SteamCMD 配置版本，请检查 Steam 部署插件后重试"
		}
		c.DisableSelfUpdate = &policy
	}
	switch catalogString(env, "steamcmdProblem") {
	case "directoryMissing":
		if c.Platform == "windows" {
			return "steamcmdMissing", steamToolMissing
		}
		if c.native() {
			return "steamcmdMissing", steamLinuxToolMissing
		}
	case "selfUpdateUnsupported":
		return "steamcmdSelfUpdateUnsupported", steamToolHelperOld
	case "notInitialized":
		return "steamcmdNotInitialized", steamToolNotInit
	case "directoryInvalid":
		if c.Platform == "linux" && c.native() {
			return "steamcmdInvalid", steamLinuxToolInvalid
		}
		return "steamcmdInvalid", steamToolInvalid
	}
	if c.Platform == "windows" {
		dir := c.node.SteamCMDDirectory
		if c.SteamCMDDirectory != nil {
			dir = *c.SteamCMDDirectory
		} else if c.DisableSelfUpdate != nil {
			dir = ""
		}
		if !catalogAbsolute(c.Platform, dir) {
			return "steamcmdDirectory", steamToolDirectory
		}
	} else if c.native() && (c.SteamCMDDirectory == nil || !catalogAbsolute(c.Platform, *c.SteamCMDDirectory)) {
		return "steamcmdDirectory", steamLinuxToolDirectory
	}
	return "", ""
}

func (s *Service) steamEnvironment(ctx context.Context, a Actor, node, runtime string) (SteamCatalog, error) {
	c := SteamCatalog{NodeID: node, Blockers: []map[string]string{}, Games: []map[string]any{}}
	if err := a.check(true); err != nil {
		return c, err
	}
	var err error
	c.node, err = s.db.Node(ctx, node)
	if err != nil {
		return c, err
	}
	c.BasePath, err = s.db.InstanceBase(ctx, node)
	if err != nil {
		return c, err
	}
	block := func(code, message string) (SteamCatalog, error) {
		c.Blockers = append(c.Blockers, map[string]string{"code": code, "message": message})
		return c, a.check(true)
	}
	gw := s.deploymentWire(c.node.Registration)
	c.caps, err = gw.Capabilities(ctx, node)
	if errors.Is(err, nodes.ErrIdentity) || errors.Is(err, instancewire.ErrRegistrationChanged) {
		return block("identityMismatch", "节点身份和登记编号不符，已拒绝部署")
	}
	if nodeUnavailable(err) || c.node.Maintenance {
		return block("nodeOffline", "节点已离线或正在维护，恢复后重新校验")
	}
	if err != nil {
		return block("capability", "未能读取节点插件能力，请检查连接后重试")
	}
	c.Platform, c.Architecture = c.caps.OS, c.caps.Architecture
	c.BasePath = s.catalogEffectiveBase(ctx, a, node, c.BasePath, c.caps)
	if c.Platform != "windows" && c.Platform != "linux" {
		return block("platform", "无法确认节点是 Windows 或 Linux，请检查节点平台")
	}
	if c.Architecture != "x86_64" && c.Architecture != "amd64" {
		return block("architecture", "Steam 部署仅支持 x86_64 / amd64 节点")
	}
	if c.caps.SteamProblem != "" {
		return block("steamPlugin", c.caps.SteamProblem)
	}
	if c.Platform == "windows" {
		if runtime == steamNative {
			return c, catalogInvalid("仅 Linux 节点可显式选择宿主 SteamCMD；Windows 直接使用既有原生流程")
		}
		c.Runtime = steamNative
	} else if runtime == steamNative || runtime == steamInstanceNative || (runtime == "" && c.caps.SteamNativeDefault) {
		c.Runtime = steamNative
		if !c.caps.SteamNative {
			return block("steamNativeUnsupported", "当前节点的 Steam 游戏部署插件不支持 Linux 原生部署，请更新插件后重新检测")
		}
	} else {
		c.Runtime = steamDocker
		var code, message string
		switch {
		case !c.caps.ByMode[steamDocker].WorkingDir:
			code, message = "docker", "未检测到可用的 Docker 游戏容器环境。"
		case !steamHasImage(c.caps.Images, steamImage):
			code, message = "imageMissing", "目标节点缺少 Steam Games 镜像；可前往该节点的「环境管理」安装或核验。"
		}
		if code != "" {
			if runtime == steamDocker {
				return block(code, message+" 此实例仍需使用原 Docker 环境，恢复后重试。")
			}
			c.Runtime = ""
			c.NativeConfirmationRequired = true
			c.Warnings = append(c.Warnings, map[string]string{"code": code, "message": message + " 可继续检查原生部署环境。"})
			return c, a.check(true)
		}
	}
	canCreate := c.caps.SteamCreate
	if c.Platform == "linux" && c.native() {
		canCreate = c.caps.NativeCreate
	}
	if !canCreate {
		return block("createId", "节点实例提供方不支持指定创建编号，请更新相应的实例插件后重试")
	}
	if err := a.check(true); err != nil {
		return c, err
	}
	env, err := gw.Call(ctx, node, instancewire.Steam, "environment.get", operationID(), c.environment())
	if err != nil || env["platform"] != c.Platform {
		if errors.Is(err, nodes.ErrIdentity) || errors.Is(err, instancewire.ErrRegistrationChanged) {
			return block("identityMismatch", "节点身份和登记编号不符，已拒绝部署")
		}
		if nodeUnavailable(err) {
			return block("nodeOffline", "节点已离线或正在维护，恢复后重新校验")
		}
		if c.Platform == "windows" {
			if steamLegacyDirectoryMissing(err) {
				return block("steamcmdDirectory", steamToolDirectory)
			}
			return block("steamcmdInvalid", steamToolInvalid)
		}
		if c.native() {
			return block("steamcmdInvalid", steamLinuxToolInvalid)
		}
		return block("environment", "节点无法确认 Linux 本地镜像和部署环境，请检查插件依赖及镜像架构")
	}
	if code, message := c.readToolSettings(env); code != "" {
		return block(code, message)
	}
	if c.native() {
		if _, ok := c.caps.ByMode["pty"]; !ok {
			return block("native", "节点未确认原生 PTY 和 Runner 就绪，请检查原生进程插件")
		}
	}
	if c.native() && env["probeRequired"] == true {
		c.ProbeRequired = true
		return block("probeRequired", "SteamCMD 需要执行探测；请提交探测并等待原任务完成")
	}
	if env["ready"] != true || !c.native() && catalogString(env, "imageId") == "" {
		return block("environment", "SteamCMD 环境尚未就绪，请检查节点工具或镜像版本后重试")
	}
	c.SupportsBetaBranch = c.caps.SteamBranch && (c.native() || env["betaBranch"] == true)
	c.rootLayout = !c.native() && env["rootLayout"] == true
	c.templateUpdate = env["templateUpdate"] == true
	c.SupportsDeleteAppManifest = env["deleteAppManifest"] == true
	c.SupportsBranchLookup = c.caps.SteamBranchesQuery && (c.native() || env["inspectAppInfo"] == true)
	if !c.SupportsBetaBranch {
		if !c.caps.SteamBranch {
			c.BranchUnavailableReason = "当前节点 steam.deployment 插件版本较低（需 >= 0.1.8），更新后即可选择 Steam 分支。"
		} else {
			c.BranchUnavailableReason = "当前 Linux 节点的 process.docker 插件版本较低（需 >= 0.2.13），更新后即可选择 Steam 分支；当前仍可按默认主线部署。"
		}
	}
	c.Ready = true
	return c, a.check(true)
}

func steamLegacyDirectoryMissing(err error) bool {
	return err != nil && status.Convert(err).Message() == "节点尚未配置 Windows SteamCMD 安装目录"
}

func (s *Service) SteamCatalog(ctx context.Context, a Actor, node, search string) (SteamCatalog, error) {
	return s.SteamCatalogForRuntime(ctx, a, node, search, "")
}

func (s *Service) SteamCatalogForRuntime(ctx context.Context, a Actor, node, search, runtime string) (SteamCatalog, error) {
	if err := a.check(true); err != nil {
		return SteamCatalog{}, err
	}
	if runtime != "" && runtime != steamNative {
		return SteamCatalog{}, catalogInvalid("Steam 环境仅支持显式选择 Linux 原生部署")
	}
	search = strings.ToLower(strings.TrimSpace(search))
	if utf8.RuneCountInString(search) > 100 || strings.ContainsFunc(search, unicode.IsControl) {
		return SteamCatalog{}, catalogInvalid("Steam 游戏搜索须为最多 100 个字符的游戏名、游戏编号或 AppID")
	}
	c, err := s.steamEnvironment(ctx, a, node, runtime)
	if err != nil || !c.Ready {
		return c, err
	}
	if !c.native() && !c.rootLayout {
		c.Ready = false
		c.Blockers = append(c.Blockers, map[string]string{"code": "steamRootLayout", "message": steamRootUpdate})
		return c, nil
	}
	manifest, err := s.steamDeploymentManifest()
	if err != nil {
		c.Ready = false
		return c, err
	}
	c.CatalogSHA256 = manifest.SHA256
	games := manifest.games
	sampleDir, panelMode := "/data", ""
	if c.Platform == "windows" {
		if c.SteamCMDDirectory != nil {
			sampleDir = *c.SteamCMDDirectory
		} else {
			sampleDir = c.node.SteamCMDDirectory
		}
	} else if !c.native() {
		mode, err := s.db.PanelNodeMode(ctx)
		if err != nil {
			return c, err
		}
		panelMode = mode.Mode
	}
	exact := []map[string]any{}
	hasExact := false
	for _, g := range games {
		var exactMatch bool
		if search != "" {
			name, key := strings.ToLower(g.Name), strings.ToLower(g.Key)
			exactMatch = search == name || search == key || search == "steam:"+key || search == g.AppID || search == g.StoreAppID
			hasExact = hasExact || exactMatch
			if !exactMatch && !strings.Contains(name, search) && !strings.Contains(key, search) {
				continue
			}
		}
		p, ok := g.LaunchPresets[c.Platform]
		if !ok {
			continue
		}
		p = c.steamLaunchPreset(p)
		fallback := p.Program == ""
		p = steamDefaultLaunchPreset(p, c.Platform)
		warning := g.LaunchWarnings[c.Platform]
		if fallback {
			warning = strings.TrimSpace("没有游戏启动预设，仍可部署；默认启动只进入命令行。可在部署时填写实际启动命令，或之后在「编辑实例」中修改。使用命令行默认值时，请只把实例分配给可信用户。 " + warning)
		}
		item := map[string]any{"marketGameId": g.ID(), "name": g.Name, "appId": g.AppID, "storeAppId": g.StoreAppID, "anonymous": g.Anonymous, "platforms": g.System, "ports": g.Ports, "mode": p.ProcessType, "imageUrl": g.ImageURL, "storeUrl": g.StoreURL, "docsUrl": g.DocsURL, "hint": g.Hint, "startCommand": steamPresetCommand(p)}
		if fallback {
			item["usesCommandLineFallback"] = true
		}
		if p.ProcessType == "docker" {
			modes := steamDockerNetworks(c, g, p, sampleDir)
			if len(modes) == 0 {
				continue
			}
			item["networkModes"] = modes
			if selected := steamDefaultNetwork(panelMode, modes); selected != "" {
				item["defaultNetworkMode"] = selected
			}
		} else if instancewire.ValidateConfig(p.ProcessType, steamConfig(c, g, p, sampleDir, ""), c.caps) != nil {
			continue
		}
		if c.Platform == "linux" && !c.native() && g.LinuxNonRoot {
			warning = strings.TrimSpace(warning + " 游戏以非 root 启动，请确认节点已导入含降权启动器的新版 steam-games-latest 镜像；游戏工作目录和 HOME 均在宿主机持久挂载内。")
		}
		item["launchWarning"] = strings.TrimSpace(warning + " 未做实际游戏运行测试，请核对启动参数与运行依赖。")
		if exactMatch {
			exact = append(exact, item)
		} else {
			c.Games = append(c.Games, item)
		}
	}
	if search != "" {
		if hasExact {
			c.Games = exact
		}
		const maxSearchGames = 8
		if len(c.Games) > maxSearchGames {
			c.HasMoreGames = true
			c.Games = c.Games[:maxSearchGames]
		}
	}
	if err := a.check(true); err != nil {
		return c, err
	}
	if s.steamBranchFast != nil {
		c.SupportsBranchLookup = c.SupportsBranchLookup || c.SupportsBetaBranch
		if search == "" {
			s.prefetchSteamCatalogBranches(games)
		}
	}
	return c, nil
}

func steamDockerNetworks(c SteamCatalog, g market.Game, p market.Preset, dir string) []string {
	var modes []string
	for _, network := range []string{"bridge", "host"} {
		if instancewire.ValidateConfig("docker", steamConfig(c, g, p, dir, network), c.caps) == nil {
			modes = append(modes, network)
		}
	}
	return modes
}

func steamDefaultNetwork(panelMode string, modes []string) string {
	if panelMode == store.SingleNode && slices.Contains(modes, "host") {
		return "host"
	}
	if slices.Contains(modes, "bridge") {
		return "bridge"
	}
	return ""
}

func steamConfig(c SteamCatalog, g market.Game, p market.Preset, dir, network string) map[string]any {
	if c.native() {
		program := p.Program
		if c.Platform == "windows" && strings.HasPrefix(program, `.\`) || c.Platform == "linux" && strings.HasPrefix(program, "./") {
			program = catalogJoin(c.Platform, dir, program[2:])
		}
		return map[string]any{"mode": "pty", "program": program, "args": p.Args, "cwd": dir, "recordLogs": true}
	}
	args := append([]string{p.Program}, p.Args...)
	if g.LinuxNonRoot {
		args = append([]string{steamRunNonRoot}, args...)
	}
	// 宿主不再多一层 server；保留容器内工作目录、启动参数和降权启动器约定。
	config := map[string]any{"mode": "docker", "image": steamImage, "args": args, "workingDir": steamGameDir, "mounts": []any{map[string]any{"source": dir, "target": steamGameDir}}}
	if network == "host" {
		config["networkMode"] = network
		return config
	}
	// 省略 networkMode 表示桥接，兼容未声明此字段的旧 Docker 插件。
	ports := []any{}
	for _, port := range g.Ports {
		ports = append(ports, map[string]any{"hostPort": port.Port, "containerPort": port.Port, "protocol": port.Protocol})
	}
	config["ports"] = ports
	return config
}
