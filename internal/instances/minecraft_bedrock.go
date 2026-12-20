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

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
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
	directory, err := minecraftDirectory(ctx, wire, a, caps, MinecraftRequest{NodeID: in.NodeID, Directory: in.Directory, DirectoryView: in.DirectoryView, DirectoryGeneration: in.DirectoryGeneration})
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
	settings := in.Settings
	op := steamOperation{SteamView: SteamView{OperationID: in.RequestID, NodeID: in.NodeID, Action: minecraftBedrockInstall, Phase: "pending"}, Digest: digest, User: a.User, IP: a.IP, NodeName: node.Name, Platform: env.Platform, Provider: instancewire.Native, RemoteID: operationID(), Name: in.InstanceName, Directory: directory, GameName: "Minecraft Bedrock " + in.ServerVersion, Config: minecraftBedrockConfig(env.Platform, directory), Minecraft: &minecraftOperation{Registration: node.Registration, Core: "bedrock", Version: in.ServerVersion, StopInput: minecraftStopInput, BedrockSettings: &settings, ViaMCP: a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID)}}
	if err := instancewire.ValidateConfig("native", op.Config, caps); err != nil {
		return MinecraftView{}, catalogInvalid("节点不支持 Bedrock 所需的原生受管输入和日志配置，请更新实例插件后重试")
	}
	if err := a.check(true); err != nil {
		return MinecraftView{}, err
	}
	data, err := json.Marshal(op)
	if err != nil {
		return MinecraftView{}, err
	}
	row := store.SteamRow{ID: in.RequestID, OwnerID: a.User.ID, InstanceID: op.RemoteID, NodeID: in.NodeID, Revision: 1, Status: op.Phase, DirectoryKey: catalogPathKey(env.Platform, directory), Registration: node.Registration, Data: data}
	// 原生实例没有 Docker 端口映射；只认领实际目录和原操作，不伪造端口计划。
	if err := s.db.InsertSteamOperation(ctx, row, nil, ""); err != nil {
		if errors.Is(err, store.ErrSteamBusy) {
			if v, e := replay(); !errors.Is(e, sql.ErrNoRows) {
				return v, e
			}
		}
		if errors.Is(err, store.ErrSteamBusy) || errors.Is(err, store.ErrDeploymentNodeChanged) {
			return MinecraftView{}, fmt.Errorf("%w：%s", ErrConflict, err)
		}
		return MinecraftView{}, err
	}
	unlockDir()
	persist, cancel := operationPersist(ctx)
	defer cancel()
	s.mirrorSteam(persist, row, op)
	if err := a.check(true); err != nil {
		op.Phase, op.Error = "failed", "会话已失效，未派发节点任务"
	} else {
		payload := map[string]any{"serverVersion": in.ServerVersion, "directory": directory, "acceptEula": true, "settings": settings, "instanceName": in.InstanceName}
		task, err := wire.Submit(persist, in.NodeID, instancewire.Minecraft, instancewire.MinecraftBedrockSubmit, in.RequestID, payload)
		switch {
		case err != nil && instancewire.DefiniteRejection(err):
			op.Phase, op.Error = "failed", "节点拒绝受理 Bedrock 部署，请检查目标、参数和插件状态后使用新操作重试"
		case err != nil || !catalogRemoteID(task):
			op.Phase, op.Error = "needsReview", "未收到可信受理回执；只核查原操作，请勿重发"
		default:
			op.TaskID = task
		}
	}
	if err := s.writeSteam(ctx, &row, op); err != nil {
		return MinecraftView{}, err
	}
	return op.minecraftView(), nil
}

func minecraftBedrockConfig(platform, directory string) map[string]any {
	program := catalogJoin(platform, directory, "bedrock_server.exe")
	args := []any{}
	if platform == "linux" {
		program = "/usr/bin/env"
		args = []any{"LD_LIBRARY_PATH=.", catalogJoin(platform, directory, "bedrock_server")}
	}
	return map[string]any{"mode": "native", "program": program, "args": args, "cwd": directory, "managedStdin": true, "recordLogs": true}
}
