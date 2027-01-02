package instances

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"unicode"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const minecraftInstall = "minecraftInstall"

type MinecraftMemory struct {
	MinMB int `json:"minMb"`
	MaxMB int `json:"maxMb"`
}

type MinecraftServer struct {
	Port       int     `json:"port"`
	OnlineMode *bool   `json:"onlineMode"`
	MaxPlayers int     `json:"maxPlayers"`
	MOTD       *string `json:"motd"`
	LevelName  string  `json:"levelName"`
}

type MinecraftRequest struct {
	RequestID           string             `json:"requestId"`
	NodeID              string             `json:"nodeId"`
	InstanceName        string             `json:"instanceName"`
	Directory           string             `json:"directory"`
	DirectoryView       string             `json:"directoryView,omitempty"`
	DirectoryGeneration string             `json:"directoryGeneration,omitempty"`
	Core                string             `json:"core"`
	MinecraftVersion    string             `json:"minecraftVersion"`
	Build               string             `json:"build,omitempty"`
	AcceptEULA          bool               `json:"acceptEula"`
	Memory              MinecraftMemory    `json:"memory"`
	Server              *MinecraftServer   `json:"server,omitempty"`
	JavaPath            string             `json:"javaPath,omitempty"` // 仅用于核对旧请求的摘要。
	Runtime             *MinecraftRuntime  `json:"runtime,omitempty"`
	Instance            *MinecraftInstance `json:"instance,omitempty"`
	Destination         string             `json:"destination,omitempty"`
}

type MinecraftView struct {
	OperationID               string         `json:"operationId"`
	NodeID                    string         `json:"nodeId"`
	Phase                     string         `json:"phase"`
	TaskID                    string         `json:"taskId,omitempty"`
	InstanceID                string         `json:"instanceId,omitempty"`
	Error                     string         `json:"error,omitempty"`
	Progress                  *SteamProgress `json:"progress,omitempty"`
	NodeUnresponsive          bool           `json:"nodeUnresponsive,omitempty"`
	ServerPropertiesPreserved bool           `json:"serverPropertiesPreserved,omitempty"`
	Destination               string         `json:"destination,omitempty"`
	TemplateID                string         `json:"templateId,omitempty"`
}

type minecraftOperation struct {
	Registration              string
	Core, Version, Build      string
	Memory                    MinecraftMemory
	JavaPath                  string                    `json:",omitempty"`
	Runtime                   *MinecraftRuntime         `json:",omitempty"`
	JavaMajor                 int                       `json:",omitempty"`
	CustomCommand             bool                      `json:",omitempty"`
	StopInput                 string                    `json:",omitempty"`
	Ports                     *ports.Saved              `json:",omitempty"`
	ServerPropertiesPreserved bool                      `json:",omitempty"`
	ViaMCP                    bool                      `json:",omitempty"`
	BedrockSettings           *MinecraftBedrockSettings `json:",omitempty"`
}

func (op steamOperation) minecraftView() MinecraftView {
	v := op.view()
	return MinecraftView{OperationID: v.OperationID, NodeID: v.NodeID, Phase: v.Phase, TaskID: v.TaskID,
		InstanceID: v.InstanceID, Error: v.Error, Progress: v.Progress, NodeUnresponsive: v.NodeUnresponsive,
		ServerPropertiesPreserved: op.Minecraft != nil && op.Minecraft.ServerPropertiesPreserved,
		Destination:               v.Destination, TemplateID: v.TemplateID}
}

func (s *Service) MinecraftStatus(ctx context.Context, a Actor, id string) (MinecraftView, error) {
	op, err := s.deploymentStatus(ctx, a, id, true)
	return op.minecraftView(), err
}

func minecraftCleanText(v string) bool { return strings.IndexFunc(v, unicode.IsControl) < 0 }

func (r MinecraftRequest) validate() error {
	if !catalogRemoteID(r.RequestID) || r.NodeID == "" {
		return catalogInvalid("请先确认选定节点和本次操作编号")
	}
	if err := validateMinecraftSelection(r.Core, r.MinecraftVersion, r.Build, true); err != nil {
		return err
	}
	if !r.AcceptEULA {
		return catalogInvalid("请先阅读并明确同意 Minecraft EULA")
	}
	if strings.TrimSpace(r.InstanceName) == "" || len(r.InstanceName) > 64 || !minecraftCleanText(r.InstanceName) {
		return catalogInvalid("请填写有效的实例名称，不超过 64 个 UTF-8 字节且不包含控制字符")
	}
	if r.Memory.MinMB < 128 || r.Memory.MaxMB > 262144 || r.Memory.MinMB > r.Memory.MaxMB {
		return catalogInvalid("内存须在 128–262144 MiB 内，且最小值不能超过最大值")
	}
	if v := r.Server; v != nil && (v.Port < 1 || v.Port > 65535 || v.OnlineMode == nil || v.MaxPlayers < 1 || v.MaxPlayers > 1000 ||
		v.MOTD == nil || len(*v.MOTD) > 128 || !minecraftCleanText(*v.MOTD) || !minecraftLevelName.MatchString(v.LevelName) || v.LevelName == "." || v.LevelName == "..") {
		return catalogInvalid("服务器设置必须完整：端口 1–65535，人数 1–1000，MOTD 最多 128 个 UTF-8 字节且无控制字符，世界名为 1–64 个字母、数字或 ._- 且不是 . 或 ..")
	}
	if r.DirectoryView == "file" && r.DirectoryGeneration == "" || r.DirectoryView != "file" && (r.DirectoryView != "" || r.DirectoryGeneration != "") {
		return catalogInvalid("授权根视图需要当前授权代次，请重新选择目录")
	}
	return nil
}

func minecraftVolumeRoot(os, dir string) bool {
	key := catalogPathKey(os, dir)
	return key == "/" || os == "windows" && (strings.HasSuffix(key, ":") ||
		strings.HasPrefix(strings.ReplaceAll(dir, `\`, "/"), "//") && len(strings.Split(strings.Trim(key, "/"), "/")) <= 2)
}

func minecraftDirectory(ctx context.Context, w Gateway, a Actor, caps instancewire.Caps, in MinecraftRequest) (string, error) {
	os, dir := caps.OS, in.Directory
	components := dir
	if os == "windows" {
		components = strings.ReplaceAll(dir, `\`, "/")
	}
	if !catalogAbsolute(os, dir) || !minecraftCleanText(dir) || slices.Contains(strings.Split(components, "/"), "..") {
		return "", catalogInvalid("请选择目标节点的绝对部署目录，不能包含上级路径片段或控制字符")
	}
	if minecraftVolumeRoot(os, dir) {
		return "", catalogInvalid("不能使用根目录或卷根，请选择独立游戏目录")
	}
	if in.DirectoryView != "file" {
		return dir, nil
	}
	if os == "linux" && catalogPathKey(os, dir) == catalogPathKey(os, caps.FileRoot) {
		return "", catalogInvalid("不能直接使用文件授权根，请选择根下的独立目录")
	}
	resolved, err := resolveCatalogDirectory(ctx, w, a, in.NodeID, caps, dir, "file", in.DirectoryGeneration, false)
	if status.Code(err) == codes.NotFound {
		parent, child, ok := catalogSplit(os, dir)
		if !ok {
			return "", catalogInvalid("新目录须在已存在的授权目录下，请重新选择")
		}
		resolved, err = resolveCatalogDirectory(ctx, w, a, in.NodeID, caps, parent, "file", in.DirectoryGeneration, false)
		resolved.Path = catalogJoin(os, resolved.Path, child)
	}
	if err != nil {
		if e := a.check(true); e != nil {
			return "", e
		}
		return "", catalogInvalid("未能核实授权根内的部署目录，请刷新授权并重新选择")
	}
	if minecraftVolumeRoot(os, resolved.Path) {
		return "", catalogInvalid("授权视图指向宿主根目录，不能用作部署目录")
	}
	return resolved.Path, nil
}

func (s *Service) StartMinecraft(ctx context.Context, a Actor, in MinecraftRequest) (MinecraftView, error) {
	if err := a.check(true); err != nil {
		return MinecraftView{}, err
	}
	destination, derr := deploymentDestination(in.Destination)
	if derr != nil {
		return MinecraftView{}, derr
	}
	templateDest := destination == deployDestinationTemplate
	if templateDest {
		// Minecraft 部署写入节点的实例模板沿用 64 字节的部署名称；模板登记同样受其校验。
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
		if row.OwnerID != a.User.ID || row.NodeID != node.ID || op.Action != minecraftInstall || op.Minecraft == nil || op.Minecraft.Registration != node.Registration || op.Digest != digest {
			return MinecraftView{}, ErrConflict
		}
		return op.minecraftView(), a.check(true)
	}
	if v, err := replay(); !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	if in.JavaPath != "" || in.Runtime == nil || !in.Runtime.valid() || in.Instance == nil || !minecraftModeCompatible(*in.Runtime, in.Instance.Mode) {
		return MinecraftView{}, catalogInvalid("请选择本节点的受管 JDK（必须用 PTY）或项目镜像（必须用 Docker）")
	}
	wire := s.deploymentWire(node.Registration)
	env, caps, err := minecraftEnvironment(ctx, a, node, wire)
	if err != nil {
		return MinecraftView{}, err
	}
	if !env.Ready {
		return MinecraftView{}, catalogInvalid(env.Blockers[0]["message"])
	}
	catalog, err := minecraftCatalog(ctx, a, wire, node.ID, in.Core, in.MinecraftVersion, in.Build)
	if err != nil {
		return MinecraftView{}, err
	}
	if !slices.ContainsFunc(env.Runtimes, func(r minecraftRuntimeOption) bool {
		return r.MinecraftRuntime == *in.Runtime && slices.Contains(r.Modes, in.Instance.Mode) && slices.Contains(r.JavaMajors, catalog.JavaMajor)
	}) {
		return MinecraftView{}, catalogInvalid(fmt.Sprintf("所选运行环境未通过 Java %d 核对；请刷新并选择匹配的本机 JDK 或项目镜像", catalog.JavaMajor))
	}
	// 目录校验和认领串行；提交节点任务前释放目录锁。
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
		directory, err = minecraftDirectory(ctx, wire, a, caps, in)
	}
	if err != nil {
		return MinecraftView{}, err
	}
	mode := in.Instance.Mode
	config, err := minecraftConfig(in, directory, caps)
	if err != nil {
		return MinecraftView{}, err
	}
	records, err := s.all(ctx)
	if err != nil {
		return MinecraftView{}, err
	}
	for _, r := range records {
		if r.NodeID == in.NodeID && (catalogOverlap(env.Platform, r.WorkDir, directory) || slices.ContainsFunc(r.Directories, func(d Directory) bool { return catalogOverlap(env.Platform, d.Path, directory) })) {
			return MinecraftView{}, catalogInvalid("部署目录与其他实例的工作目录或挂载重叠，请核对独占目录")
		}
	}
	_, refs := catalogReferences(env.Platform, config, &Directory{Path: directory})
	if !templateDest {
		if err := s.rejectTemplateDirectories(ctx, in.NodeID, env.Platform, append([]Directory{{Path: directory}}, refs[1:]...)); err != nil {
			return MinecraftView{}, err
		}
	} else if len(refs) > 1 {
		// 模板的外部挂载也不得指向模板命名空间。
		if err := s.rejectTemplateDirectories(ctx, in.NodeID, env.Platform, refs[1:]); err != nil {
			return MinecraftView{}, err
		}
	}
	if err := s.rejectPendingTemplateInstanceDirectories(ctx, in.NodeID, env.Platform, append([]Directory{{Path: directory}}, refs[1:]...), ""); err != nil {
		return MinecraftView{}, err
	}
	remoteID := ""
	if !templateDest {
		remoteID = operationID()
	}
	op := steamOperation{
		SteamView: SteamView{OperationID: in.RequestID, NodeID: in.NodeID, Action: minecraftInstall, Phase: "pending"},
		Digest:    digest, User: a.User, IP: a.IP, NodeName: node.Name, Platform: env.Platform,
		Provider: catalogProvider(mode), RemoteID: remoteID, Name: in.InstanceName, Directory: directory, GameName: "Minecraft Java " + in.MinecraftVersion,
		Minecraft: &minecraftOperation{Registration: node.Registration, Core: in.Core, Version: in.MinecraftVersion, Build: catalog.ResolvedBuild, Memory: in.Memory,
			Runtime: in.Runtime, JavaMajor: catalog.JavaMajor, CustomCommand: in.Instance.StartCommand != "", StopInput: minecraftStopInput,
			ViaMCP: store.IsInstanceAPIKeyID(a.SessionID)},
	}
	if len(refs) > 1 {
		if err := s.catalogDirectoryGuards(ctx, Record{ID: op.RemoteID, NodeID: node.ID}, env.Platform, refs[1:]); err != nil {
			return MinecraftView{}, err
		}
	}
	payload := map[string]any{"core": in.Core, "minecraftVersion": in.MinecraftVersion, "instanceName": in.InstanceName, "directory": directory, "acceptEula": true, "memory": in.Memory, "runtime": in.Runtime}
	if op.Minecraft.Build != "" {
		payload["build"] = op.Minecraft.Build
	}
	if in.Server != nil {
		payload["server"] = in.Server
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
		op.Config, err = minecraftInstanceForAgent(mode, config, caps)
		if err != nil {
			return MinecraftView{}, templateRetainedError(err, in.RequestID, op.Template.Directory.Path)
		}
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
	} else {
		target := store.PortTarget{Node: row.NodeID, ID: row.InstanceID, Name: op.Name, Remote: op.RemoteID, Provider: op.Provider}
		if err := s.db.ReserveSteamPorts(ctx, &row, target, func(snapshot store.PortSnapshot) ([]byte, []ports.Assignment, error) {
			plan, err := ports.Build(config, snapshot.Pool, snapshot.Blocked(target), ports.Saved{}, nil)
			if err != nil {
				return nil, nil, err
			}
			op.Config, err = minecraftInstanceForAgent(mode, plan.Config, caps)
			if err != nil {
				return nil, nil, err
			}
			if len(plan.Assignments) != 0 {
				op.Minecraft.Ports = &plan.Saved
			}
			data, err := json.Marshal(op)
			return data, plan.Assignments, err
		}); err != nil {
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
		task, err := wire.Submit(persist, in.NodeID, instancewire.Minecraft, instancewire.MinecraftDeploy, in.RequestID, payload)
		switch {
		case err != nil && instancewire.DefiniteRejection(err):
			op.Phase, op.Error = "failed", "节点拒绝受理 Minecraft 部署，请检查目标、参数和插件状态后重试"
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
