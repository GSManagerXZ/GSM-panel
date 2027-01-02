package instances

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const minecraftBedrockInstall = "minecraftBedrockInstall"
const minecraftEULA = "https://www.minecraft.net/eula"

// MinecraftBedrockSettings 只表达节点支持的 BDS 配置，不接受启动命令、URL 或运行环境。
// 调用方须提交完整配置；默认值与节点 BedrockSettings 一致。
type MinecraftBedrockSettings struct {
	ServerName          string `json:"serverName"`
	LevelName           string `json:"levelName"`
	Gamemode            string `json:"gamemode"`
	Difficulty          string `json:"difficulty"`
	MaxPlayers          int    `json:"maxPlayers"`
	ServerPort          int    `json:"serverPort"`
	ServerPortV6        int    `json:"serverPortV6"`
	Transport           string `json:"transport"`
	OnlineMode          bool   `json:"onlineMode"`
	AllowCheats         bool   `json:"allowCheats"`
	AllowList           bool   `json:"allowList"`
	EnableLanVisibility bool   `json:"enableLanVisibility"`
}

func DefaultMinecraftBedrockSettings() MinecraftBedrockSettings {
	return MinecraftBedrockSettings{ServerName: "Dedicated Server", LevelName: "Bedrock level", Gamemode: "survival", Difficulty: "easy", MaxPlayers: 10, ServerPort: 19132, ServerPortV6: 19133, Transport: "nethernet", OnlineMode: true}
}

type MinecraftBedrockRequest struct {
	RequestID           string                   `json:"requestId"`
	NodeID              string                   `json:"nodeId"`
	InstanceName        string                   `json:"instanceName"`
	Directory           string                   `json:"directory"`
	DirectoryView       string                   `json:"directoryView,omitempty"`
	DirectoryGeneration string                   `json:"directoryGeneration,omitempty"`
	ServerVersion       string                   `json:"serverVersion"`
	AcceptEULA          bool                     `json:"acceptEula"`
	Settings            MinecraftBedrockSettings `json:"settings"`
	Mode                string                   `json:"mode,omitempty"`
	ImageID             string                   `json:"imageId,omitempty"`
	ExpectedImageID     string                   `json:"expectedImageId,omitempty"`
	Destination         string                   `json:"destination,omitempty"`
}

var minecraftBedrockVersion = regexp.MustCompile(`^[0-9][0-9.]{0,31}$`)
var minecraftBedrockLevel = regexp.MustCompile(`^[0-9A-Za-z ._-]{1,64}$`)

func (r MinecraftBedrockRequest) validate() error {
	if !catalogRemoteID(r.RequestID) || r.NodeID == "" || !minecraftBedrockVersion.MatchString(r.ServerVersion) {
		return catalogInvalid("请核对选定节点、本次操作编号和 Bedrock 稳定版版本")
	}
	if !r.AcceptEULA {
		return catalogInvalid("请先阅读并明确同意 Minecraft EULA")
	}
	if strings.TrimSpace(r.InstanceName) == "" || len(r.InstanceName) > 64 || !minecraftCleanText(r.InstanceName) {
		return catalogInvalid("实例名称不能为空、不超过 64 个 UTF-8 字节且不能包含控制字符")
	}
	if r.DirectoryView == "file" && r.DirectoryGeneration == "" || r.DirectoryView != "file" && (r.DirectoryView != "" || r.DirectoryGeneration != "") {
		return catalogInvalid("授权根视图需要当前授权代次，请重新选择目录")
	}
	switch r.Mode {
	case "", "pty":
		if r.ImageID != "" || r.ExpectedImageID != "" {
			return catalogInvalid("只有 Docker 实例可选择镜像，请清除镜像选项")
		}
	case "docker":
		if !slices.ContainsFunc(bedrockImages, func(image bedrockImage) bool { return image.ID == r.ImageID }) || !minecraftImageID.MatchString(r.ExpectedImageID) {
			return catalogInvalid("请选择已核验的基岩版 Docker 镜像，并提交本次检查返回的完整镜像 ID")
		}
	default:
		return catalogInvalid("请选择 PTY 或 Linux Docker 实例")
	}
	v := r.Settings
	if len(v.ServerName) > 64 || strings.Contains(v.ServerName, ";") || !minecraftCleanText(v.ServerName) || !minecraftBedrockLevel.MatchString(v.LevelName) || v.LevelName == "." || v.LevelName == ".." {
		return catalogInvalid("Bedrock 服务端名称最多 64 字节且不能有分号或控制字符；世界名须为 1–64 个字母、数字、空格或 ._- 且不是 . 或 ..")
	}
	if !slices.Contains([]string{"survival", "creative", "adventure"}, v.Gamemode) || !slices.Contains([]string{"peaceful", "easy", "normal", "hard"}, v.Difficulty) || !slices.Contains([]string{"nethernet", "raknet"}, v.Transport) {
		return catalogInvalid("请核对 Bedrock 游戏模式、难度和 transport")
	}
	if v.MaxPlayers < 1 || v.MaxPlayers > 1000 || v.ServerPort < 1 || v.ServerPort > 65535 || v.ServerPortV6 < 1 || v.ServerPortV6 > 65535 {
		return catalogInvalid("Bedrock 人数须为 1–1000，IPv4 和 IPv6 端口须为 1–65535")
	}
	return nil
}

func (s *Service) StartMinecraftBedrock(ctx context.Context, a Actor, in MinecraftBedrockRequest) (MinecraftView, error) {
	if err := a.check(true); err != nil {
		return MinecraftView{}, err
	}
	destination, derr := deploymentDestination(in.Destination)
	if derr != nil {
		return MinecraftView{}, derr
	}
	templateDest := destination == deployDestinationTemplate
	if templateDest {
		// 节点部署回执以部署名称核对实例模板，沿用 64 字节的部署名称限制。
		name, _, err := templateLabels(in.InstanceName, "")
		if err != nil {
			return MinecraftView{}, err
		}
		if len(name) > 64 {
			return MinecraftView{}, catalogInvalid("Minecraft 模板部署的模板名称不能超过 64 字节（节点部署名称限制），请缩短后重试")
		}
		in.InstanceName = name
	}
	if err := in.validate(); err != nil {
		return MinecraftView{}, err
	}
	node, err := s.db.Node(ctx, in.NodeID)
	if err != nil {
		return MinecraftView{}, err
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return MinecraftView{}, err
	}
	digest := sha256.Sum256(raw)
	defer s.lock("steam:" + in.RequestID)()
	replay := func() (MinecraftView, error) {
		row, err := s.db.SteamOperation(ctx, in.RequestID)
		if err != nil {
			return MinecraftView{}, err
		}
		var op steamOperation
		if err := json.Unmarshal(row.Data, &op); err != nil {
			return MinecraftView{}, err
		}
		if row.OwnerID != a.User.ID || row.NodeID != node.ID || op.Action != minecraftBedrockInstall || op.Minecraft == nil || op.Minecraft.Registration != node.Registration || op.Digest != digest {
			return MinecraftView{}, ErrConflict
		}
		return op.minecraftView(), a.check(true)
	}
	if v, err := replay(); !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	wire := s.deploymentWire(node.Registration)
	env, caps, err := minecraftBedrockEnvironment(ctx, a, node, wire)
	if err != nil {
		return MinecraftView{}, err
	}
	if !env.Ready {
		return MinecraftView{}, catalogInvalid(env.Blockers[0]["message"])
	}
	mode := in.Mode
	if mode == "" {
		mode = "pty"
	}
	if !slices.Contains(env.Modes, mode) {
		if mode == "docker" {
			if env.DockerReason != "" {
				return MinecraftView{}, catalogInvalid(env.DockerReason)
			}
			return MinecraftView{}, catalogInvalid("基岩版 Docker 仅支持已就绪的 Linux x86_64 节点")
		}
		return MinecraftView{}, catalogInvalid("此节点未确认 PTY 创建及命令停机能力，请更新原生进程插件后重试")
	}
	var image bedrockImage
	if mode == "docker" {
		ix := slices.IndexFunc(env.DockerImages, func(image bedrockImage) bool { return image.ID == in.ImageID && image.ImageID == in.ExpectedImageID })
		if ix < 0 {
			return MinecraftView{}, catalogInvalid("所选镜像不可用或已变化；请重新检测此节点并确认镜像，不会自动改选")
		}
		image = env.DockerImages[ix]
	}
	catalog, err := minecraftBedrockCatalog(ctx, a, wire, node.ID, caps.OS)
	if err != nil {
		return MinecraftView{}, err
	}
	if catalog.ServerVersion != in.ServerVersion {
		return MinecraftView{}, catalogInvalid("官方当前稳定版已变化，请刷新 Bedrock 版本后提交")
	}
	unlockDir := sync.OnceFunc(s.lock("dirs:" + in.NodeID))
	defer unlockDir()
	if v, err := replay(); !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	var directory string
	if templateDest {
		if in.Directory != "" || in.DirectoryView != "" || in.DirectoryGeneration != "" {
			return MinecraftView{}, catalogInvalid("模板部署直接使用模板目录，请省略实例目录参数")
		}
		directory, err = s.templateTargetPath(ctx, a, in.NodeID, in.RequestID, node.Registration)
		if err == nil {
			err = s.templateAcceptanceRegistration(ctx, in.NodeID, node.Registration)
		}
	} else {
		directory, err = minecraftDirectory(ctx, wire, a, caps, MinecraftRequest{NodeID: in.NodeID, Directory: in.Directory, DirectoryView: in.DirectoryView, DirectoryGeneration: in.DirectoryGeneration})
	}
	if err != nil {
		return MinecraftView{}, err
	}
	records, err := s.all(ctx)
	if err != nil {
		return MinecraftView{}, err
	}
	for _, r := range records {
		if r.NodeID == in.NodeID && (catalogOverlap(env.Platform, r.WorkDir, directory) || slices.ContainsFunc(r.Directories, func(d Directory) bool { return catalogOverlap(env.Platform, d.Path, directory) })) {
			return MinecraftView{}, catalogInvalid("部署目录与其他实例工作目录或挂载重叠，请选择独占目录")
		}
	}
	if !templateDest {
		if err := s.rejectTemplateDirectories(ctx, in.NodeID, env.Platform, []Directory{{Path: directory}}); err != nil {
			return MinecraftView{}, err
		}
	}
	if err := s.rejectPendingTemplateInstanceDirectories(ctx, in.NodeID, env.Platform, []Directory{{Path: directory}}, ""); err != nil {
		return MinecraftView{}, err
	}
	settings := in.Settings
	remoteID := ""
	if !templateDest {
		remoteID = operationID()
	}
	op := steamOperation{SteamView: SteamView{OperationID: in.RequestID, NodeID: in.NodeID, Action: minecraftBedrockInstall, Phase: "pending"}, Digest: digest, User: a.User, IP: a.IP, NodeName: node.Name, Platform: env.Platform, Provider: catalogProvider(mode), RemoteID: remoteID, Name: in.InstanceName, Directory: directory, GameName: "Minecraft Bedrock " + in.ServerVersion, Minecraft: &minecraftOperation{Registration: node.Registration, Core: "bedrock", Version: in.ServerVersion, StopInput: minecraftStopInput, BedrockSettings: &settings, ViaMCP: a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID)}}
	if mode == "docker" {
		runtime := image.runtime()
		op.Minecraft.Runtime = &runtime
		op.Config = minecraftBedrockDockerConfig(image.Reference, directory, settings)
	} else {
		op.Config = minecraftBedrockConfig(env.Platform, directory, mode)
	}
	if err := instancewire.ValidateConfig(mode, op.Config, caps); err != nil {
		return MinecraftView{}, fmt.Errorf("%w：%s", ErrInvalid, err)
	}
	if err := a.check(true); err != nil {
		return MinecraftView{}, err
	}
	if templateDest {
		d, e := s.templateTarget(ctx, a, in.NodeID, in.RequestID, node.Registration)
		if e == nil {
			e = s.templateAcceptanceRegistration(ctx, in.NodeID, node.Registration)
		}
		if e != nil {
			return MinecraftView{}, e
		}
		if !catalogSamePath(env.Platform, d.Path, directory) || d.Binding == nil {
			return MinecraftView{}, fmt.Errorf("模板目录回执与已核对的目标路径不一致；原请求 %s 的目录已保留，未受理", in.RequestID)
		}
		op.Template = &templateDeployment{ID: in.RequestID, Name: op.Name, Directory: d}
		directory = d.Path
	}
	row := store.SteamRow{ID: in.RequestID, OwnerID: a.User.ID, InstanceID: op.RemoteID, NodeID: in.NodeID, Revision: 1, Status: op.Phase, DirectoryKey: catalogPathKey(env.Platform, directory), Registration: node.Registration}
	if templateDest {
		// 模板不分配实例端口：保留规格里的默认映射，创建实例时仍按节点规则重新认领。
		row.Data, err = json.Marshal(op)
		if err == nil {
			err = s.db.InsertSteamOperation(ctx, row, nil, store.MultiNode)
		}
		if err != nil {
			if errors.Is(err, store.ErrSteamNodeModeChanged) || errors.Is(err, store.ErrDeploymentNodeChanged) {
				return MinecraftView{}, templateRetainedError(fmt.Errorf("%w：%s", ErrConflict, templateModeError(err)), in.RequestID, op.Template.Directory.Path)
			}
			if errors.Is(err, store.ErrSteamBusy) {
				if v, e := replay(); !errors.Is(e, sql.ErrNoRows) {
					return v, e
				}
				return MinecraftView{}, templateRetainedError(fmt.Errorf("%w：%s", ErrConflict, err), in.RequestID, op.Template.Directory.Path)
			}
			return MinecraftView{}, templateRetainedError(err, in.RequestID, op.Template.Directory.Path)
		}
	} else if mode == "docker" {
		target := store.PortTarget{Node: row.NodeID, ID: row.InstanceID, Name: op.Name, Remote: op.RemoteID, Provider: op.Provider}
		err = s.db.ReserveSteamPorts(ctx, &row, target, func(snapshot store.PortSnapshot) ([]byte, []ports.Assignment, error) {
			plan, err := ports.Build(op.Config, snapshot.Pool, snapshot.Blocked(target), ports.Saved{}, nil)
			if err != nil {
				return nil, nil, err
			}
			op.Config = plan.Config
			if len(plan.Assignments) != 0 {
				op.Minecraft.Ports = &plan.Saved
			}
			data, err := json.Marshal(op)
			return data, plan.Assignments, err
		})
	} else if row.Data, err = json.Marshal(op); err == nil {
		err = s.db.InsertSteamOperation(ctx, row, nil, "")
	}
	if err != nil {
		if errors.Is(err, store.ErrSteamBusy) {
			if v, e := replay(); !errors.Is(e, sql.ErrNoRows) {
				return v, e
			}
		}
		if errors.Is(err, store.ErrSteamBusy) || errors.Is(err, store.ErrDeploymentNodeChanged) {
			return MinecraftView{}, fmt.Errorf("%w：%s", ErrConflict, err)
		}
		return MinecraftView{}, portError(err)
	}
	unlockDir()
	persist, cancel := operationPersist(ctx)
	defer cancel()
	s.mirrorSteam(persist, row, op)
	if err := a.check(true); err != nil {
		op.Phase, op.Error = "failed", "会话已失效，未派发节点任务"
		if op.Template != nil {
			op.Error += "；模板目录已保留，可按原请求核对"
		}
	} else {
		payload := map[string]any{"serverVersion": in.ServerVersion, "directory": directory, "acceptEula": true, "settings": settings, "instanceName": in.InstanceName}
		task, err := wire.Submit(persist, in.NodeID, instancewire.Minecraft, instancewire.MinecraftBedrockSubmit, in.RequestID, payload)
		switch {
		case err != nil && instancewire.DefiniteRejection(err):
			op.Phase, op.Error = "failed", "节点拒绝受理 Bedrock 部署，请检查目标、参数和插件状态后使用新操作重试"
		case err != nil || !catalogRemoteID(task):
			op.Phase, op.Error = "pending", "尚未收到节点受理回执；按原编号查询，不会重发"
			op.NodeUnresponsive = agentclient.TransportUnavailable(persist, err)
		default:
			op.TaskID = task
		}
	}
	if err := s.writeSteam(ctx, &row, op); err != nil {
		return MinecraftView{}, err
	}
	return op.minecraftView(), nil
}

func minecraftBedrockConfig(platform, directory, mode string) map[string]any {
	program := catalogJoin(platform, directory, "bedrock_server.exe")
	args := []any{}
	if platform == "linux" {
		program = "/usr/bin/env"
		args = []any{"LD_LIBRARY_PATH=.", catalogJoin(platform, directory, "bedrock_server")}
	}
	cfg := map[string]any{"mode": mode, "program": program, "args": args, "cwd": directory, "recordLogs": true}
	if mode == "native" {
		cfg["managedStdin"] = true
	}
	return cfg
}
