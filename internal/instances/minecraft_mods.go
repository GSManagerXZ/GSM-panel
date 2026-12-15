package instances

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/minecraftmarket"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type minecraftModMarket interface {
	Sources() []string
	Search(context.Context, minecraftmarket.Target, string, string) ([]minecraftmarket.Project, error)
	Versions(context.Context, minecraftmarket.Target, string, string) ([]minecraftmarket.Version, error)
	Resolve(context.Context, minecraftmarket.Target, minecraftmarket.Selection) (minecraftmarket.Artifact, error)
}

type minecraftModTarget struct {
	InstanceID       string `json:"instanceId"`
	Revision         string `json:"revision"`
	DeploymentTaskID string `json:"deploymentTaskId"`
	Mode             string `json:"mode"`
	Directory        string `json:"directory"`
	Core             string `json:"core"`
	MinecraftVersion string `json:"minecraftVersion"`
	Build            string `json:"build"`
}

func (t minecraftModTarget) folder() string {
	if t.Core == "paper" {
		return "plugins"
	}
	return "mods"
}

func (t minecraftModTarget) marketTarget() minecraftmarket.Target {
	return minecraftmarket.Target{Core: t.Core, MinecraftVersion: t.MinecraftVersion}
}

type MinecraftModInstalled struct {
	minecraftmarket.Selection
	TaskID string `json:"taskId"`
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
}

type MinecraftModEntry struct {
	Name      string                 `json:"name"`
	SHA256    string                 `json:"sha256"`
	Installed *MinecraftModInstalled `json:"installed"`
}

type MinecraftMaintenance struct {
	Eligible         bool                    `json:"eligible"`
	CanInstall       bool                    `json:"canInstall"`
	Reason           string                  `json:"reason,omitempty"`
	NodeID           string                  `json:"nodeId"`
	NodeName         string                  `json:"nodeName,omitempty"`
	InstanceID       string                  `json:"instanceId"`
	InstanceName     string                  `json:"instanceName,omitempty"`
	Core             string                  `json:"core,omitempty"`
	MinecraftVersion string                  `json:"minecraftVersion,omitempty"`
	Build            string                  `json:"build,omitempty"`
	RunningState     string                  `json:"runningState"`
	Folder           string                  `json:"folder,omitempty"`
	Sources          []string                `json:"sources"`
	Entries          []MinecraftModEntry     `json:"entries"`
	Operations       []MinecraftModOperation `json:"operations"`
}

type minecraftModScope struct {
	view       MinecraftMaintenance
	record     Record
	node       store.Node
	wire       Gateway
	target     minecraftModTarget
	listDigest string
}

func (s *Service) minecraftModDeployment(ctx context.Context, r Record) (op steamOperation, err error) {
	if r.External || !catalogRemoteID(r.RemoteID) || r.Deleting {
		return op, ErrNotFound
	}
	row, err := s.db.MinecraftModDeployment(ctx, r.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return op, ErrNotFound
	}
	if err != nil {
		return op, err
	}
	if err = json.Unmarshal(row.Data, &op); err != nil {
		return op, err
	}
	if row.NodeID != r.NodeID || op.NodeID != r.NodeID || op.RemoteID != r.RemoteID || op.Provider != r.Provider || op.Action != minecraftInstall || op.Phase != "succeeded" ||
		op.Minecraft == nil || op.Minecraft.Registration == "" || !catalogRemoteID(op.TaskID) || op.Directory == "" ||
		!slices.Contains([]string{"paper", "fabric", "forge"}, op.Minecraft.Core) || op.Minecraft.Version == "" || op.Minecraft.Build == "" {
		return op, ErrNotFound
	}
	return op, nil
}

func (s *Service) minecraftModScope(ctx context.Context, a Actor, id string) (minecraftModScope, error) {
	var m minecraftModScope
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return m, err
	}
	m.record = r
	m.view = MinecraftMaintenance{NodeID: r.NodeID, NodeName: r.NodeName, InstanceID: id, InstanceName: r.Name,
		RunningState: "unknown", Sources: s.minecraftMarket.Sources(), Operations: []MinecraftModOperation{}}
	block := func(reason string) (minecraftModScope, error) {
		m.view.Reason = reason
		return m, s.checkMinecraftModAccess(ctx, a, id)
	}
	op, err := s.minecraftModDeployment(ctx, r)
	if errors.Is(err, ErrNotFound) {
		return block("没有可核实的 Paper、Fabric 或 Forge 原部署记录；原版和手工导入实例不开放安装")
	}
	if err != nil {
		return m, err
	}
	m.view.Core, m.view.MinecraftVersion, m.view.Build = op.Minecraft.Core, op.Minecraft.Version, op.Minecraft.Build
	node, err := s.db.Node(ctx, r.NodeID)
	if errors.Is(err, store.ErrNodeNotFound) || err == nil && node.Registration != op.Minecraft.Registration {
		return block("实例原节点登记已变化，不会转交给新登记")
	}
	if err != nil {
		return m, err
	}
	m.node, m.view.NodeName = node, node.Name
	mode, err := s.db.PanelNodeMode(ctx)
	if err != nil {
		return m, err
	}
	if mode.Mode == store.SingleNode && mode.SingleNodeID != node.ID {
		return block("实例不属于当前唯一登记节点，请刷新核对节点模式")
	}
	if node.Maintenance || s.wire == nil {
		return block("目标节点离线或正在维护，恢复连接后请刷新")
	}
	m.wire = s.deploymentWire(node.Registration)
	readCaps := m.wire.Capabilities
	if wire, ok := m.wire.(*instancewire.Service); ok {
		readCaps = wire.Declarations
	}
	caps, err := readCaps(ctx, node.ID)
	if nodeUnavailable(err) {
		return block("目标节点离线或正在维护，恢复连接后请刷新")
	}
	if err != nil {
		return block("未能核实目标节点身份与能力，请检查连接后刷新")
	}
	if (caps.OS != "windows" && caps.OS != "linux") || !minecraftAMD64(caps.Architecture) {
		return block("模组安装仅支持 Windows/Linux x86_64 节点")
	}
	if problem := caps.MinecraftModsProblem(); problem != "" {
		return block(problem)
	}
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		return m, err
	}
	// 取原回执中的节点规范路径，不用面板路径拼接或对 Windows 路径猜测转换。
	result, err := m.wire.Task(ctx, node.ID, instancewire.Minecraft, instancewire.MinecraftDeploy, op.OperationID, op.TaskID)
	out := result.Result
	dir := catalogString(out, "directory")
	artifact, _ := out["artifact"].(map[string]any)
	if err != nil || result.TaskID != op.TaskID || result.State != "succeeded" || out["status"] != "deployed" || out["core"] != op.Minecraft.Core ||
		out["minecraftVersion"] != op.Minecraft.Version || out["build"] != op.Minecraft.Build || !catalogAbsolute(caps.OS, dir) ||
		catalogPathKey(caps.OS, dir) != catalogPathKey(caps.OS, op.Directory) || !minecraftModHash(catalogString(artifact, "sha256"), 32) {
		return block("未能核实原节点部署回执、规范目录或启动产物摘要；请检查原部署任务后刷新")
	}
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		return m, err
	}
	snap, err := m.wire.Get(ctx, node.ID, r.Provider, r.RemoteID)
	if err != nil || snap.ID != r.RemoteID || snap.Revision <= 0 || snap.Name == "" {
		return block("无法核实实例实时状态和启动定义，请检查节点后刷新")
	}
	m.view.RunningState, m.view.InstanceName = snap.State, snap.Name
	// 普通原生和原生 PTY 共用原生提供方；实际模式和启动定义仍由节点在持有目录占用时核对。
	if !slices.Contains([]string{"native", "pty", "docker"}, snap.Mode) || catalogProvider(snap.Mode) != r.Provider ||
		catalogProvider(catalogString(op.Config, "mode")) != r.Provider || snap.Mode == "docker" && caps.OS != "linux" {
		return block("当前运行方式与原 Minecraft 部署的运行提供方不符，请核对实例配置")
	}
	if !minecraftModDirectory(caps.OS, snap, dir) {
		return block("当前工作目录或 Docker 数据挂载与原 Minecraft 部署目录不符，请核对实例配置")
	}
	m.target = minecraftModTarget{InstanceID: snap.ID, Revision: strconv.FormatInt(snap.Revision, 10), DeploymentTaskID: op.TaskID,
		Mode: snap.Mode, Directory: dir, Core: op.Minecraft.Core, MinecraftVersion: op.Minecraft.Version, Build: op.Minecraft.Build}
	m.view.Folder = m.target.folder()
	return m, s.checkMinecraftModAccess(ctx, a, id)
}

func minecraftModDirectory(os string, snap instancewire.Snapshot, dir string) bool {
	if !catalogAbsolute(os, dir) {
		return false
	}
	if snap.Mode != "docker" {
		return catalogPathKey(os, catalogString(snap.Config, "cwd")) == catalogPathKey(os, dir)
	}
	if catalogString(snap.Config, "workingDir") != "/data" {
		return false
	}
	mounts, _ := snap.Config["mounts"].([]any)
	count := 0
	for _, v := range mounts {
		mount, _ := v.(map[string]any)
		target := catalogString(mount, "target")
		if target == "/data" && catalogPathKey(os, catalogString(mount, "source")) == catalogPathKey(os, dir) && mount["readOnly"] != true {
			count++
		} else if target == "" || catalogOverlap(os, "/data", target) {
			return false
		}
	}
	return count == 1
}

func minecraftModMap(x any) map[string]any {
	// 仅对内部固定结构转换，得到与 gRPC Struct 一致的 JSON 表示。
	b, _ := json.Marshal(x)
	var result map[string]any
	_ = json.Unmarshal(b, &result)
	return result
}

func minecraftModDecode(x any, out any) bool {
	b, err := json.Marshal(x)
	return x != nil && err == nil && json.Unmarshal(b, out) == nil
}

func minecraftModHash(value string, size int) bool {
	if len(value) != 2*size {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func (s *Service) minecraftModInventory(ctx context.Context, a Actor, m *minecraftModScope) error {
	if m.target.InstanceID == "" {
		return catalogInvalid(m.view.Reason)
	}
	if err := s.checkMinecraftModAccess(ctx, a, m.view.InstanceID); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	key := operationID()
	task, err := m.wire.Submit(ctx, m.node.ID, instancewire.Minecraft, instancewire.MinecraftModsList, key, map[string]any{"target": minecraftModMap(m.target)})
	if err != nil || !catalogRemoteID(task) {
		return catalogInvalid("未能在原节点查询模组目录，请检查插件和连接后刷新")
	}
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		result, err := m.wire.Task(ctx, m.node.ID, instancewire.Minecraft, instancewire.MinecraftModsList, key, task)
		if err != nil && status.Code(err) != codes.NotFound || err == nil && result.TaskID != task {
			break
		}
		if err == nil && result.State != "running" {
			var out struct {
				Target   minecraftModTarget
				Folder   string
				Snapshot string
				Entries  []MinecraftModEntry
			}
			if result.State != "succeeded" || !minecraftModDecode(result.Result, &out) || out.Target != m.target || out.Folder != m.target.folder() ||
				!minecraftModHash(out.Snapshot, 32) || out.Entries == nil || len(out.Entries) > 1024 {
				break
			}
			for _, entry := range out.Entries {
				if entry.Name == "" || len(entry.Name) > 1024 || !strings.HasSuffix(strings.ToLower(entry.Name), ".jar") || strings.Contains(entry.Name, "/") ||
					entry.SHA256 != "" && !minecraftModHash(entry.SHA256, 32) || entry.Installed != nil &&
					(!minecraftModInstalledValid(*entry.Installed) || entry.Name != entry.Installed.Name || entry.SHA256 != entry.Installed.SHA256) {
					return catalogInvalid("原节点的 JAR 清单回执格式不符，请检查节点插件后刷新")
				}
			}
			m.listDigest, m.view.Entries, m.view.Eligible = out.Snapshot, out.Entries, true
			if m.view.RunningState != "stopped" && m.view.RunningState != "exited" {
				m.view.Reason = "尚未确认实例已停止，请停服并刷新后安装"
			} else {
				m.view.CanInstall = true
			}
			return s.checkMinecraftModAccess(ctx, a, m.view.InstanceID)
		}
		select {
		case <-ctx.Done():
			return catalogInvalid("未在本次查询时限内核实模组目录，请稍后刷新")
		case <-tick.C:
		}
	}
	return catalogInvalid("未核实原部署产物及模组清单；请检查节点插件、目录及原部署任务后刷新")
}

func (s *Service) MinecraftMaintenance(ctx context.Context, a Actor, id string) (MinecraftMaintenance, error) {
	m, err := s.minecraftModScope(ctx, a, id)
	if err != nil {
		return m.view, err
	}
	if m.target.InstanceID != "" {
		if err := s.minecraftModInventory(ctx, a, &m); err != nil {
			if !errors.Is(err, ErrInvalid) {
				return m.view, err
			}
			m.view.Reason = strings.TrimPrefix(err.Error(), ErrInvalid.Error()+"：")
		}
	}
	rows, err := s.db.MinecraftModHistory(ctx, id)
	if err != nil {
		return m.view, err
	}
	for _, row := range rows {
		op, err := decodeMinecraftMod(row)
		if err != nil {
			return m.view, err
		}
		if row.Registration == m.node.Registration && !minecraftModDone(op.Status) {
			m.view.CanInstall = false
			m.view.Reason = "此实例已有未结安装，请按原编号核对后再操作"
		}
		m.view.Operations = append(m.view.Operations, op.view(a, row.OwnerID))
	}
	return m.view, s.checkMinecraftModAccess(ctx, a, id)
}

func (s *Service) SearchMinecraftMods(ctx context.Context, a Actor, id, source, query string) ([]minecraftmarket.Project, error) {
	m, err := s.minecraftModScope(ctx, a, id)
	if err != nil {
		return nil, err
	}
	if m.target.InstanceID == "" {
		return nil, catalogInvalid(m.view.Reason)
	}
	projects, err := s.minecraftMarket.Search(ctx, m.target.marketTarget(), source, query)
	if e := s.checkMinecraftModAccess(ctx, a, id); e != nil {
		return nil, e
	}
	return projects, minecraftModMarketError(err)
}

func (s *Service) MinecraftModVersions(ctx context.Context, a Actor, id, source, project string) ([]minecraftmarket.Version, error) {
	m, err := s.minecraftModScope(ctx, a, id)
	if err != nil {
		return nil, err
	}
	if err := s.minecraftModInventory(ctx, a, &m); err != nil {
		return nil, err
	}
	versions, err := s.minecraftMarket.Versions(ctx, m.target.marketTarget(), source, project)
	if e := s.checkMinecraftModAccess(ctx, a, id); e != nil {
		return nil, e
	}
	if err != nil {
		return nil, minecraftModMarketError(err)
	}
	source = strings.ToLower(strings.TrimSpace(source))
	if source == "" {
		source = "modrinth"
	}
	for vi := range versions {
		v := &versions[vi]
		for fi := range v.Files {
			f := &v.Files[fi]
			selection := minecraftmarket.Selection{Source: source, ProjectID: project, VersionID: v.VersionID, FileID: f.FileID}
			f.Blockers = append(f.Blockers, minecraftModBlockers(m.view.Entries, selection, *f)...)
		}
	}
	return versions, nil
}

var ErrMinecraftMarketUnavailable = errors.New("官方模组市场暂不可用，请检查面板网络和市场配置后重试")

func minecraftModMarketError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, minecraftmarket.ErrInvalid) {
		return catalogInvalid(err.Error())
	}
	return ErrMinecraftMarketUnavailable
}

func minecraftModToken(s string) bool {
	return len(s) > 0 && len(s) <= 128 && strings.IndexFunc(s, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("._+-", c))
	}) == -1
}

func minecraftModSelectionValid(s minecraftmarket.Selection) bool {
	return (s.Source == "modrinth" || s.Source == "curseforge") && minecraftModToken(s.ProjectID) && minecraftModToken(s.VersionID) && minecraftModToken(s.FileID)
}

func minecraftModJAR(s string) bool {
	return len(s) > 4 && len(s) <= 255 && strings.HasSuffix(strings.ToLower(s), ".jar") &&
		!strings.ContainsAny(s, `/\:?*"<>|`) && minecraftCleanText(s)
}

func minecraftModInstalledValid(i MinecraftModInstalled) bool {
	return minecraftModSelectionValid(i.Selection) && minecraftModJAR(i.Name) && catalogRemoteID(i.TaskID) && minecraftModHash(i.SHA256, 32)
}

func minecraftModBlockers(entries []MinecraftModEntry, selected minecraftmarket.Selection, file minecraftmarket.File) []string {
	out := []string{}
	has := func(d minecraftmarket.Dependency) bool {
		return slices.ContainsFunc(entries, func(e MinecraftModEntry) bool {
			p := e.Installed
			return p != nil && p.Source == selected.Source && p.ProjectID == d.ProjectID && (d.VersionID == "" || p.VersionID == d.VersionID)
		})
	}
	for _, d := range file.Required {
		if !has(d) {
			out = append(out, fmt.Sprintf("未核实必需依赖 %s，请先单独安装", d.ProjectID))
		}
	}
	for _, d := range file.Conflicts {
		if has(d) {
			out = append(out, fmt.Sprintf("发现不兼容项目 %s，不会替换已有文件", d.ProjectID))
		}
	}
	for _, e := range entries {
		p := e.Installed
		if e.Name == file.Name && (p == nil || p.Selection != selected) {
			out = append(out, "已存在不能匹配所选发行的同名 JAR，不会覆盖")
		} else if p != nil && p.Source == selected.Source && p.ProjectID == selected.ProjectID && (p.Selection != selected || p.Name != file.Name) {
			out = append(out, "此项目已安装其他文件或版本，不会自动替换")
		}
	}
	return slices.Compact(out)
}
