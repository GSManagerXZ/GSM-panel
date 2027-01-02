package instances

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type SteamRequest struct {
	DirectoryView, DirectoryGeneration                                                                    string
	RequestID, NodeID, Action, InstanceID, MarketGameID, Name, Directory, LoginName, AccountID, LoginMode string
	Branch                                                                                                string `json:",omitempty"`
	Runtime                                                                                               string `json:",omitempty"`
	ConfirmReinstall                                                                                      bool
	DeleteAppManifest                                                                                     bool    `json:",omitempty"`
	StartCommand                                                                                          *string `json:",omitempty"`
	NetworkMode                                                                                           *string `json:",omitempty"`
	CatalogSHA256                                                                                         string  `json:",omitempty"`
	Destination                                                                                           string  `json:"destination,omitempty"`
}

func validSteamBranch(name string) bool {
	if len(name) == 0 || len(name) > 64 || name[0] == '-' {
		return false
	}
	for i := 0; i < len(name); i++ {
		b := name[i]
		if !(b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '.' || b == '_' || b == '-') {
			return false
		}
	}
	return true
}

func normalizeSteamBranch(branch string) string {
	if branch == "" {
		return "public"
	}
	return branch
}

type SteamView struct {
	OperationID      string          `json:"operationId"`
	NodeID           string          `json:"nodeId"`
	Phase            string          `json:"phase"`
	Action           string          `json:"action"`
	TaskID           string          `json:"taskId,omitempty"`
	InstanceID       string          `json:"instanceId,omitempty"`
	AccountID        string          `json:"accountId,omitempty"`
	Error            string          `json:"error,omitempty"`
	Challenge        *SteamChallenge `json:"challenge,omitempty"`
	Progress         *SteamProgress  `json:"progress,omitempty"`
	NodeUnresponsive bool            `json:"nodeUnresponsive,omitempty"`
	Destination      string          `json:"destination,omitempty"`
	TemplateID       string          `json:"templateId,omitempty"`
}

type SteamProgress struct {
	Phase      string `json:"phase"`
	Bytes      string `json:"bytes,omitempty"`
	TotalBytes string `json:"totalBytes,omitempty"`
}

// 不持久化挑战、认证应答、节点输出、原始请求或登录名。
type steamOperation struct {
	SteamView
	Digest                                                                                 [32]byte
	User                                                                                   store.User
	IP, NodeName, Platform, Provider, RemoteID, Name, Directory, AppID, MarketID, GameName string
	Branch                                                                                 string         `json:",omitempty"`
	DirectoryLayout                                                                        string         `json:",omitempty"`
	CatalogSHA256                                                                          string         `json:",omitempty"`
	Config                                                                                 map[string]any `json:",omitempty"`
	Ports                                                                                  []market.Port  `json:",omitempty"`
	SaveSent                                                                               bool
	Minecraft                                                                              *minecraftOperation `json:",omitempty"`
	DeleteAppManifest                                                                      bool                `json:",omitempty"`
	ViaMCP                                                                                 bool                `json:",omitempty"`
	ReceiptMissingSince                                                                    *time.Time          `json:",omitempty"`
	SteamRegistration                                                                      string              `json:",omitempty"`
	Template                                                                               *templateDeployment `json:",omitempty"`
}

func (op steamOperation) tracksNodeResponse() bool {
	switch op.Action {
	case "install", "update", "validate", "reinstall", minecraftInstall, minecraftBedrockInstall:
		return op.Phase == "pending" || op.Phase == "running" || op.Phase == "savingInstance"
	default:
		return false
	}
}

func (op steamOperation) view() SteamView {
	v := op.SteamView
	v.NodeUnresponsive = v.NodeUnresponsive && op.tracksNodeResponse()
	if op.Action == "install" || isMinecraftInstall(op.Action) {
		v.Destination, v.TemplateID = op.destination(), ""
		if op.Template != nil {
			v.TemplateID = op.Template.ID
		}
	}
	return v
}

func (op steamOperation) plugin() string {
	if isMinecraftInstall(op.Action) {
		return instancewire.Minecraft
	}
	return instancewire.Steam
}

func (op steamOperation) registration() string {
	if op.Minecraft != nil {
		return op.Minecraft.Registration
	}
	return op.SteamRegistration
}

var steamActions = map[string]struct{ submit, code, label string }{
	"probe":                 {"environment.probe.submit", "probeSteamEnvironment", "探测 SteamCMD"},
	"auth":                  {"auth.begin", "authenticateSteamAccount", "认证 Steam 账号"},
	"deleteAccount":         {"accounts.delete.submit", "deleteSteamAccount", "删除 Steam 账号"},
	"install":               {"deployment.submit", "deploySteamGame", "部署游戏"},
	"update":                {"deployment.submit", "updateSteamGame", "更新游戏"},
	"validate":              {"deployment.submit", "validateSteamGame", "校验游戏完整性"},
	"reinstall":             {"deployment.submit", "reinstallSteamGame", "重装游戏"},
	minecraftInstall:        {instancewire.MinecraftDeploy, "deployMinecraftServer", "部署 Minecraft Java"},
	minecraftBedrockInstall: {instancewire.MinecraftBedrockDeploy, "deployMinecraftBedrockServer", "部署 Minecraft Bedrock"},
}

type steamSubmitter interface {
	SubmitSteam(context.Context, string, string, string, map[string]any) (string, error)
}

func (s *Service) SteamStatus(ctx context.Context, a Actor, id string) (SteamView, error) {
	op, err := s.deploymentStatus(ctx, a, id, false)
	return op.view(), err
}

func (s *Service) deploymentStatus(ctx context.Context, a Actor, id string, minecraft bool) (steamOperation, error) {
	if err := a.check(true); err != nil {
		return steamOperation{}, err
	}
	if !catalogRemoteID(id) {
		return steamOperation{}, ErrNotFound
	}
	row, err := s.db.SteamOperation(ctx, id)
	if errors.Is(err, sql.ErrNoRows) || err == nil && row.OwnerID != a.User.ID {
		return steamOperation{}, ErrNotFound
	}
	if err != nil {
		return steamOperation{}, err
	}
	var op steamOperation
	if err = json.Unmarshal(row.Data, &op); err != nil {
		return steamOperation{}, err
	}
	if minecraft != isMinecraftInstall(op.Action) {
		return steamOperation{}, ErrNotFound
	}
	return op, nil
}

func (s *Service) StartSteam(ctx context.Context, a Actor, in SteamRequest) (SteamView, error) {
	if err := a.check(true); err != nil {
		return SteamView{}, err
	}
	spec, valid := steamActions[in.Action]
	if !valid || isMinecraftInstall(in.Action) || !catalogRemoteID(in.RequestID) {
		return SteamView{}, catalogInvalid("请提供有效的部署动作及原请求 UUID")
	}
	defer s.lock("steam:" + in.RequestID)()
	raw, err := json.Marshal(in)
	if err != nil {
		return SteamView{}, err
	}
	op := steamOperation{SteamView: SteamView{OperationID: in.RequestID, Action: in.Action, NodeID: in.NodeID, Phase: "pending", AccountID: in.AccountID}, User: a.User, IP: a.IP, Digest: sha256.Sum256(raw), DeleteAppManifest: in.DeleteAppManifest, ViaMCP: a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID)}
	replay := func() (SteamView, error) {
		row, err := s.db.SteamOperation(ctx, in.RequestID)
		if err != nil {
			return SteamView{}, err
		}
		var old steamOperation
		if err := json.Unmarshal(row.Data, &old); err != nil {
			return SteamView{}, err
		}
		if row.OwnerID != a.User.ID || old.Digest != op.Digest {
			return SteamView{}, ErrConflict
		}
		return old.view(), a.check(true)
	}
	if v, err := replay(); !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	destination, derr := deploymentDestination(in.Destination)
	if derr != nil {
		return SteamView{}, derr
	}
	templateDest := destination == deployDestinationTemplate
	if templateDest && in.Action != "install" {
		return SteamView{}, catalogInvalid("仅首次部署可选择实例模板目的地")
	}
	if in.NetworkMode != nil && (in.Action != "install" || *in.NetworkMode != "host" && *in.NetworkMode != "bridge") {
		return SteamView{}, catalogInvalid("仅首次 Docker 游戏部署可选择 Host 或桥接网络")
	}
	if in.CatalogSHA256 != "" && (in.Action != "install" || !validSteamManifestSHA(in.CatalogSHA256)) {
		return SteamView{}, catalogInvalid("仅首次 Steam 部署可提交有效的清单 SHA-256，请刷新游戏清单后重试")
	}
	var defaultPanelMode string
	var existing Record
	maintenance := in.Action == "update" || in.Action == "validate" || in.Action == "reinstall"
	if in.DeleteAppManifest && in.Action != "update" && in.Action != "validate" {
		return SteamView{}, catalogInvalid("仅 Steam 实例的更新或校验完整性可删除游戏文件清单")
	}
	if in.Runtime != "" && (in.Runtime != steamNative || maintenance || in.Action == "deleteAccount") {
		return SteamView{}, catalogInvalid("仅 Linux 原生部署、探测和认证可显式指定原生环境；维护沿用实例原有方式")
	}
	runtime := in.Runtime
	if in.Branch != "" && in.Action != "install" && !maintenance {
		return SteamView{}, catalogInvalid("仅首次部署与维护操作支持指定 Steam 分支")
	}
	if in.Branch != "" && !validSteamBranch(in.Branch) {
		return SteamView{}, catalogInvalid("Steam 分支名称无效，仅支持 1–64 字节 ASCII 字母、数字、点、下划线或连字符，且不能以 - 开头")
	}
	if maintenance {
		if in.InstanceID == "" || in.ConfirmReinstall != (in.Action == "reinstall") {
			return SteamView{}, catalogInvalid("重装必须单独确认清空原目录；更新或校验不能提交重装确认")
		}
		defer s.lock(in.InstanceID)()
		existing, err = s.authorized(ctx, a, in.InstanceID, true)
		if err != nil {
			return SteamView{}, err
		}
		if existing.MarketGameID == "" || existing.SteamDirectory == "" || existing.SteamAppID == "" || existing.Deleting || existing.RemoteID == "" {
			return SteamView{}, catalogInvalid("只能维护已部署且未在删除中的市场实例")
		}
		if err := s.checkStorageWrite(ctx, existing); err != nil {
			return SteamView{}, err
		}
		if err := s.ensureInstanceIdle(ctx, existing.ID); err != nil {
			return SteamView{}, err
		}
		op.InstanceID, op.NodeID = existing.ID, existing.NodeID
		in.MarketGameID, in.Directory, in.Name = existing.MarketGameID, existing.SteamDirectory, existing.Name
		if existing.Provider == instancewire.Docker {
			runtime = steamDocker
		} else {
			// 原生实例不因为节点随后安装 Docker 而改变维护方式。
			runtime = steamInstanceNative
		}
		if op.AccountID == "" {
			op.AccountID = existing.SteamAccountID
		}
	}
	if op.NodeID == "" {
		return SteamView{}, catalogInvalid("请先选择目标节点")
	}
	var c SteamCatalog
	if in.Action == "deleteAccount" {
		c.node, err = s.db.Node(ctx, op.NodeID)
		if err != nil {
			return SteamView{}, err
		}
	} else {
		c, err = s.steamEnvironment(ctx, a, op.NodeID, runtime)
		if err != nil {
			return SteamView{}, err
		}
		if !c.Ready && !(in.Action == "probe" && c.ProbeRequired) {
			if c.NativeConfirmationRequired {
				return SteamView{}, catalogInvalid("节点没有可用的 Docker 游戏容器；请确认原生部署风险并重新检测 SteamCMD。" + steamNativeNotice)
			}
			return SteamView{}, catalogInvalid(c.Blockers[0]["message"])
		}
	}
	if in.DeleteAppManifest && !c.SupportsDeleteAppManifest {
		return SteamView{}, catalogInvalid("目标节点不支持删除 Steam 游戏文件清单；请升级该节点的 Steam 部署插件，或取消勾选后重试")
	}
	wire, ok := s.deploymentWire(c.node.Registration).(steamSubmitter)
	if op.tracksNodeResponse() {
		op.SteamRegistration = c.node.Registration
	}
	if !ok {
		return SteamView{}, nodesUnavailableSteam()
	}
	if !c.native() && in.Action == "install" {
		op.DirectoryLayout = steamRootLayout
	} else if maintenance {
		op.DirectoryLayout = existing.SteamDirectoryLayout
	}
	if op.DirectoryLayout != "" && (!c.rootLayout || op.DirectoryLayout != steamRootLayout) {
		return SteamView{}, catalogInvalid(steamRootUpdate)
	}
	op.Platform, op.NodeName = c.Platform, c.node.Name
	if op.AccountID != "" || in.Action == "deleteAccount" {
		if !catalogRemoteID(op.AccountID) {
			return SteamView{}, catalogInvalid("请提供当前节点有效的 Steam 账号编号")
		}
		accounts, err := s.SteamAccounts(ctx, a, op.NodeID)
		if err != nil {
			return SteamView{}, err
		}
		if !slices.ContainsFunc(accounts.Accounts, func(ac SteamAccount) bool {
			return ac.AccountID == op.AccountID && (in.Action != "auth" || strings.EqualFold(in.LoginName, ac.LoginName))
		}) {
			return SteamView{}, catalogInvalid("原 Steam 账号在此节点不可用，请重新认证或选择有权限的账号")
		}
	}
	payload := map[string]any{"environment": c.environment()}
	row := store.SteamRow{ID: op.OperationID, OwnerID: a.User.ID, InstanceID: op.InstanceID, NodeID: op.NodeID, Revision: 1, Status: op.Phase, Registration: c.node.Registration}
	if templateDest {
		// 模板部署没有实例身份；任何调用方传入的实例编号都不能写进该回执。
		row.InstanceID = ""
	}
	switch in.Action {
	case "probe":
		if !c.ProbeRequired || !c.native() {
			return SteamView{}, catalogInvalid("当前环境不需要执行 SteamCMD 探测，请重新校验")
		}
		payload = c.environment()
	case "auth":
		if !steamAuthLoginName(in.LoginName) {
			return SteamView{}, catalogInvalid("请填写有效的 Steam 登录名")
		}
		payload["loginName"] = in.LoginName
		if op.AccountID != "" {
			payload["accountId"] = op.AccountID
		}
	case "deleteAccount":
		payload = map[string]any{"accountId": op.AccountID}
	default:
		defer s.lock("dirs:" + op.NodeID)()
		if templateDest {
			if in.Directory != "" || in.DirectoryView != "" || in.DirectoryGeneration != "" {
				return SteamView{}, catalogInvalid("模板部署直接使用模板目录，请省略实例目录参数")
			}
			target, e := s.templateTargetPath(ctx, a, op.NodeID, in.RequestID, c.node.Registration)
			if e == nil {
				e = s.templateAcceptanceRegistration(ctx, op.NodeID, c.node.Registration)
			}
			if e != nil {
				return SteamView{}, e
			}
			in.Directory = target
		} else {
			if in.DirectoryView != "" || in.DirectoryGeneration != "" {
				if in.DirectoryView != "file" || in.DirectoryGeneration == "" {
					return SteamView{}, catalogInvalid("文件视图需要当前授权代次，请重新选择目录")
				}
				if c.Platform == "linux" && catalogPathKey(c.Platform, in.Directory) == "/" {
					return SteamView{}, catalogInvalid("不能直接使用文件授权根作为部署目录，请选择根下的独立子目录")
				}
				bound, e := s.catalogResolve(ctx, a, op.NodeID, c.caps, in.Directory, "file", in.DirectoryGeneration, false)
				if status.Code(e) == codes.NotFound && c.Platform == "linux" && !maintenance {
					// 首装由原 Steam 持久任务创建目录；这里只核实已有父目录，不提前产生文件副作用。
					parent, child, ok := catalogSplit(c.Platform, in.Directory)
					if !ok {
						return SteamView{}, catalogInvalid("新部署目录须是已有目录下的单级子目录")
					}
					bound, e = s.catalogResolve(ctx, a, op.NodeID, c.caps, parent, "file", in.DirectoryGeneration, false)
					if e == nil {
						bound.Path = catalogJoin(c.Platform, bound.Path, child)
					}
				}
				if e != nil {
					return SteamView{}, e
				}
				in.Directory = bound.Path
			}
		}
		if !catalogAbsolute(c.Platform, in.Directory) || strings.IndexFunc(in.Directory, unicode.IsControl) >= 0 {
			return SteamView{}, catalogInvalid("请确认目标节点的绝对部署目录")
		}
		row.DirectoryKey = catalogPathKey(c.Platform, in.Directory)
		if row.DirectoryKey == "/" || c.Platform == "windows" && strings.HasSuffix(row.DirectoryKey, ":") {
			return SteamView{}, catalogInvalid("不可将卷根目录用作游戏目录")
		}
		if !templateDest {
			if err := s.rejectTemplateDirectories(ctx, op.NodeID, c.Platform, []Directory{{Path: in.Directory}}); err != nil {
				return SteamView{}, err
			}
		}
		if err := s.rejectPendingTemplateInstanceDirectories(ctx, op.NodeID, c.Platform, []Directory{{Path: in.Directory}}, ""); err != nil {
			return SteamView{}, err
		}
		var g market.Game
		var p market.Preset
		if maintenance && existing.SteamCatalogSHA256 != "" {
			// 新实例已经绑定部署时的清单与 AppID；之后更新或移除条目不能改写原目标。
			if !validSteamAppID(existing.SteamAppID) {
				return SteamView{}, catalogInvalid("原实例登记的 Steam AppID 无效，请先核查原部署")
			}
			op.MarketID, op.GameName, op.AppID = existing.MarketGameID, existing.MarketGameName, existing.SteamAppID
			mode := "pty"
			if !c.native() {
				mode = "docker"
			}
			op.Provider = catalogProvider(mode)
		} else {
			if maintenance {
				// 旧实例继续核对内置基线，防止历史错配被网络清单变更放行。
				g, p, err = market.Find(in.MarketGameID, c.Platform)
			} else {
				manifest, readErr := s.steamDeploymentManifest()
				if readErr != nil {
					return SteamView{}, readErr
				}
				if in.CatalogSHA256 != "" && in.CatalogSHA256 != manifest.SHA256 {
					return SteamView{}, ErrSteamCatalogStale
				}
				g, p, err = market.FindIn(manifest.games, in.MarketGameID, c.Platform)
				op.CatalogSHA256 = manifest.SHA256
			}
			if err != nil {
				return SteamView{}, catalogInvalid(err.Error())
			}
			p = c.steamLaunchPreset(p)
			op.MarketID, op.GameName, op.AppID = g.ID(), g.Name, g.AppID
			op.Provider = catalogProvider(p.ProcessType)
			if op.AccountID == "" && !g.Anonymous {
				return SteamView{}, catalogInvalid("该游戏需要选择已认证的节点 Steam 账号")
			}
		}
		op.Name, op.Directory = strings.TrimSpace(in.Name), in.Directory
		login := map[string]any{"mode": "anonymous"}
		if op.AccountID != "" {
			login = map[string]any{"mode": "account", "accountId": op.AccountID}
		}
		payload["login"] = login
		game := map[string]any{"action": in.Action, "appId": op.AppID, "directory": in.Directory}
		if op.DirectoryLayout != "" {
			game["directoryLayout"] = op.DirectoryLayout
		}
		payload["game"] = game
		if !maintenance {
			if in.Branch != "" {
				if !c.SupportsBetaBranch {
					return SteamView{}, catalogInvalid("目标节点插件或 Docker 镜像不支持指定 Steam 分支，请升级节点 steam.deployment 插件后重试")
				}
				game["branch"] = in.Branch
				op.Branch = in.Branch
			}
			if in.StartCommand != nil && strings.TrimSpace(*in.StartCommand) != "" {
				p, err = steamCommandPreset(p, *in.StartCommand)
				if err != nil {
					return SteamView{}, err
				}
			} else {
				p = steamDefaultLaunchPreset(p, c.Platform)
			}
			if templateDest {
				name, _, e := templateLabels(op.Name, "")
				if e != nil {
					return SteamView{}, e
				}
				op.Name = name
			} else if op.Name == "" || len(op.Name) > 512 || strings.IndexFunc(op.Name, unicode.IsControl) >= 0 {
				return SteamView{}, catalogInvalid("请填写有效的实例名称，不超过 512 字节")
			}
			if in.LoginMode != "" && in.LoginMode != "anonymous" && in.LoginMode != "account" || (in.LoginMode == "account") != (op.AccountID != "") {
				return SteamView{}, catalogInvalid("匿名登录不需要账号；账号登录必须指定节点账号")
			}
			var network string
			if p.ProcessType == "docker" {
				modes := steamDockerNetworks(c, g, p, op.Directory)
				if in.NetworkMode == nil {
					mode, err := s.db.PanelNodeMode(ctx)
					if err != nil {
						return SteamView{}, err
					}
					defaultPanelMode = mode.Mode
					network = steamDefaultNetwork(defaultPanelMode, modes)
					if network == "" && len(modes) > 0 {
						return SteamView{}, catalogInvalid("该游戏的桥接端口映射不可用；请在部署确认中明确选择支持的网络方式")
					}
				} else {
					network = *in.NetworkMode
				}
				if !slices.Contains(modes, network) {
					return SteamView{}, catalogInvalid("该游戏在目标节点不支持所选网络或所需端口映射；未开始下载，请重新校验后改选")
				}
			} else if in.NetworkMode != nil {
				return SteamView{}, catalogInvalid("原生游戏实例不支持 Docker 网络选择；请移除网络选项后重试")
			}
			if !templateDest {
				op.RemoteID = operationID()
				row.InstanceID = op.RemoteID
				op.Ports = g.Ports
			}
			op.Config = steamConfig(c, g, p, op.Directory, network)
			if p.ProcessType != "docker" {
				if err := instancewire.ValidateConfig(p.ProcessType, op.Config, c.caps); err != nil {
					return SteamView{}, catalogInvalid(err.Error())
				}
			}
		} else {
			if existing.Provider != op.Provider || existing.SteamAppID != op.AppID || catalogPathKey(c.Platform, existing.WorkDir) != row.DirectoryKey {
				return SteamView{}, catalogInvalid("当前目录、游戏或运行方式与原部署不符，请先核查实例配置")
			}
			snap, e := s.wire.Get(ctx, op.NodeID, op.Provider, existing.RemoteID)
			if e != nil {
				return SteamView{}, e
			}
			if snap.ID != existing.RemoteID || !stoppedState(snap.State) || snap.Revision != existing.Revision {
				return SteamView{}, catalogInvalid("目标实例必须已停止，且配置版本与节点一致，请刷新后重试")
			}
			op.RemoteID = existing.RemoteID
			game["instanceId"], game["revision"] = op.RemoteID, strconv.FormatInt(snap.Revision, 10)
			currentBranch := existing.SteamBranch
			if in.Branch == "" {
				if currentBranch != "" && currentBranch != "public" {
					if !validSteamBranch(currentBranch) {
						return SteamView{}, catalogInvalid("实例记录的当前 Steam 分支名称无效，请显式指定目标分支后重试")
					}
					if !c.SupportsBetaBranch {
						return SteamView{}, catalogInvalid("目标节点插件或 Docker 镜像不支持保持当前 Steam 分支，请升级节点 steam.deployment 插件后重试")
					}
					game["branch"] = currentBranch
					op.Branch = currentBranch
				}
			} else {
				if !c.SupportsBetaBranch {
					return SteamView{}, catalogInvalid("目标节点插件或 Docker 镜像不支持指定 Steam 分支，请升级节点 steam.deployment 插件后重试")
				}
				game["branch"] = in.Branch
				op.Branch = in.Branch
				if in.Action == "update" && normalizeSteamBranch(in.Branch) != normalizeSteamBranch(currentBranch) {
					game["action"] = "validate"
					op.Action = "validate"
				}
			}
			if in.Action == "reinstall" {
				game["confirmReinstall"] = true
			}
			if in.DeleteAppManifest {
				game["deleteAppManifest"] = true
			}
		}
		records, e := s.all(ctx)
		if e != nil {
			return SteamView{}, e
		}
		for _, r := range records {
			if r.NodeID != op.NodeID || r.ID == row.InstanceID {
				continue
			}
			if catalogOverlap(c.Platform, r.WorkDir, in.Directory) || slices.ContainsFunc(r.Directories, func(d Directory) bool { return catalogOverlap(c.Platform, d.Path, in.Directory) }) {
				return SteamView{}, catalogInvalid("部署目录与其他实例目录或挂载重叠，请先核实独占目录")
			}
		}
		if templateDest {
			d, e := s.templateTarget(ctx, a, op.NodeID, in.RequestID, c.node.Registration)
			if e == nil {
				e = s.templateAcceptanceRegistration(ctx, op.NodeID, c.node.Registration)
			}
			if e != nil {
				return SteamView{}, e
			}
			if !catalogSamePath(c.Platform, d.Path, in.Directory) || d.Binding == nil {
				return SteamView{}, fmt.Errorf("模板目录回执与已核对的目标路径不一致；原请求 %s 的目录已保留，未受理", in.RequestID)
			}
			op.Template = &templateDeployment{ID: in.RequestID, Name: op.Name, Directory: d}
		}
	}
	if err := a.check(true); err != nil {
		if op.Template != nil {
			return SteamView{}, templateRetainedError(err, in.RequestID, op.Template.Directory.Path)
		}
		return SteamView{}, err
	}
	row.Data, err = json.Marshal(op)
	if err != nil {
		return SteamView{}, err
	}
	var legacyTool *string
	if c.Platform == "windows" {
		legacyTool = &c.node.SteamCMDDirectory
	}
	insertPanelMode := defaultPanelMode
	if templateDest {
		insertPanelMode = store.MultiNode
	}
	if err = s.db.InsertSteamOperation(ctx, row, legacyTool, insertPanelMode); err != nil {
		if templateDest && (errors.Is(err, store.ErrSteamNodeModeChanged) || errors.Is(err, store.ErrDeploymentNodeChanged)) {
			return SteamView{}, templateRetainedError(fmt.Errorf("%w：%s", ErrConflict, templateModeError(err)), in.RequestID, op.Template.Directory.Path)
		}
		if errors.Is(err, store.ErrSteamNodeModeChanged) || errors.Is(err, store.ErrDeploymentNodeChanged) {
			return SteamView{}, fmt.Errorf("%w：%s", ErrConflict, err)
		}
		if errors.Is(err, store.ErrSteamBusy) {
			if v, re := replay(); !errors.Is(re, sql.ErrNoRows) {
				return v, re
			}
			if templateDest {
				return SteamView{}, templateRetainedError(fmt.Errorf("%w：%s", ErrConflict, err), in.RequestID, op.Template.Directory.Path)
			}
			return SteamView{}, fmt.Errorf("%w：%s", ErrConflict, err)
		}
		if templateDest {
			return SteamView{}, templateRetainedError(err, in.RequestID, op.Template.Directory.Path)
		}
		return SteamView{}, err
	}
	// 原编号已持久化。此后无论连接、卡片或写回是否失败，恢复只能查询该编号。
	persist, cancel := operationPersist(ctx)
	defer cancel()
	s.mirrorSteam(persist, row, op)
	if in.Action == "auth" && op.AccountID == "" {
		s.record(persist, a, "addSteamAccount", "添加 Steam 账号：「"+op.NodeName+"」", op.NodeID+"/"+op.OperationID, "accepted")
	}
	if e := a.check(true); e != nil {
		op.Phase, op.Error = "failed", "会话已失效，未派发节点任务"
		if op.Template != nil {
			op.Error += "；模板目录已保留，可按原请求核对"
		}
	} else {
		task, e := wire.SubmitSteam(persist, op.NodeID, spec.submit, op.OperationID, payload)
		switch {
		case errors.Is(e, instancewire.ErrRegistrationChanged):
			op.Phase, op.Error = "failed", "目标节点登记已变化，未派发节点任务；请重新确认节点后重试"
		case e != nil && instancewire.DefiniteRejection(e):
			op.Phase, op.Error = "failed", "节点拒绝受理，请检查目标、账号及插件兼容性后重试"
			if reason := steamToolFailure(status.Convert(e).Message()); reason != "" {
				op.Error = reason
			}
		case e != nil || !catalogRemoteID(task):
			op.Phase, op.Error = "pending", "尚未收到节点受理回执；按原编号查询，不会重发"
			op.NodeUnresponsive = op.tracksNodeResponse() && agentclient.TransportUnavailable(persist, e)
		default:
			op.TaskID, op.Phase = task, "pending"
		}
	}
	if err := s.writeSteam(ctx, &row, op); err != nil {
		return SteamView{}, err
	}
	return op.view(), nil
}

func nodesUnavailableSteam() error {
	return catalogInvalid("节点连接不支持 Steam 持久任务，请更新节点后重试")
}
