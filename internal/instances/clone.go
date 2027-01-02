package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// 目录复制可由本地任务完成，或由源节点导出、目标节点导入两个任务完成。
const (
	cloneSaveAction   = "instance.save"
	cloneEventsAction = "instance.events.save"

	cloneExcludeTopLevel = ".gsm-mc-saves"
)

type CloneInput struct {
	RequestID             string           `json:"requestId"`
	Name                  string           `json:"name"`
	WorkDir               string           `json:"workDir"`
	DirectoryView         string           `json:"directoryView,omitempty"`
	DirectoryGeneration   string           `json:"directoryGeneration,omitempty"`
	ExcludeMinecraftSaves *bool            `json:"excludeMinecraftSaves,omitempty"`
	NodeID                string           `json:"nodeId,omitempty"`
	Mode                  string           `json:"mode,omitempty"`
	Config                map[string]any   `json:"config,omitempty"`
	Assignment            *AssignmentInput `json:"assignment,omitempty"`
	GamePresetID          *string          `json:"gamePresetId,omitempty"`
	StopInput             *string          `json:"stopInput,omitempty"`
	CreateDirectory       *bool            `json:"createDirectory,omitempty"`
}

// clonePlan 持久保存克隆的派发意图；崩溃或回执丢失后只按原编号查证，绝不重发克隆。
type clonePlan struct {
	// SourcePath/SourceView 是提交给节点的源目录与视角；SourceProof 防源目录 TOCTOU。
	SourcePath  string
	SourceView  string
	SourceProof map[string]any `json:",omitempty"`
	// Generation 是源或目标任一端使用文件视图时核实过的授权代次；提交时原样发送。
	Generation string `json:",omitempty"`
	// TargetPath/TargetView 是克隆目标与视角，按入参 directoryView 原样对应。
	TargetPath         string
	TargetView         string
	TargetHost         string        `json:",omitempty"`
	TargetGeneration   string        `json:",omitempty"`
	SourceRegistration string        `json:",omitempty"`
	TargetRegistration string        `json:",omitempty"`
	Archive            *cloneArchive `json:",omitempty"`
	ExplicitConfig     bool          `json:",omitempty"`
	// SourceWorkDir 是源实例核实的宿主工作目录，用于改写 cwd 与 Docker 挂载。
	SourceWorkDir string
	// SourceRevision 是规划时核实过的源节点配置修订；派发前复核，期间被节点侧改动即放弃。
	SourceRevision int64 `json:",omitempty"`
	// Config 是新实例的完整节点配置；复制完成后改写 cwd / 挂载，端口已按新分配重排。
	Config map[string]any
	// Events 是要写入新实例的事件策略；nil 表示无需同步，绝不复制 eventState。
	Events                *EventPolicy `json:",omitempty"`
	ExcludeMinecraftSaves bool
	SaveLibrary           *store.CloneSaveLibrary `json:",omitempty"`
	// ReplanPorts 表示配置模板中的端口池端口须按新分配重排，绝不复用源实例端口。
	ReplanPorts bool `json:",omitempty"`
}

// cloneSourceProof 取源实例既有证明里工作目录的文件视图身份证明。
// 同路径目录重建并由管理员重新保存后，FileWorkProof 已更新为新对象，
// 而目录清单仍保留历史绑定，因此优先取 FileWorkProof；
// 旧记录没有该字段时，才逆序找目录清单里最后一条匹配当前宿主 WorkDir 的绑定
// （与 files.go 的回退口径一致），绝不被清单里的历史第一条绑定抢先。
func cloneSourceProof(r Record, osName string) (map[string]any, bool) {
	if r.FileWorkProof != nil {
		return r.FileWorkProof, true
	}
	for i := len(r.Directories) - 1; i >= 0; i-- {
		d := r.Directories[i]
		if d.Binding == nil || str(d.Binding, "filePath") == "" {
			continue
		}
		if catalogPathKey(osName, d.Path) == catalogPathKey(osName, r.WorkDir) {
			proof, _ := d.Binding["proof"].(map[string]any)
			return proof, true
		}
	}
	return nil, false
}

func cloneExclude(in *bool) bool { return in == nil || *in }

func (s *Service) Clone(ctx context.Context, a Actor, id string, in CloneInput) (OperationView, error) {
	if err := a.check(true); err != nil {
		return OperationView{}, err
	}
	if !catalogRemoteID(in.RequestID) {
		return OperationView{}, catalogInvalid("克隆需要固定的请求 UUID；请使用原表单的请求编号")
	}
	digest, err := json.Marshal(struct {
		SourceID string     `json:"sourceId"`
		Input    CloneInput `json:"input"`
	}{id, in})
	if err != nil {
		return OperationView{}, catalogInvalid("克隆参数无法编码")
	}
	sum := sha256.Sum256(digest)
	fingerprint := hex.EncodeToString(sum[:])
	// 请求锁取自与实例锁表隔离的 cloneReqLock：源 ID 恰为「clone:+请求号」时也不会自锁。
	defer s.cloneReqLock(in.RequestID)()
	if view, err := s.cloneReplay(ctx, a, id, in.RequestID, fingerprint); !errors.Is(err, ErrNotFound) {
		return view, err
	}
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, true)
	if err != nil {
		return OperationView{}, err
	}
	targetID := in.NodeID
	if targetID == "" {
		targetID = r.NodeID
	}
	defer s.lock("dirs:" + targetID)()
	if err := s.ensureInstanceIdle(ctx, id); err != nil {
		return OperationView{}, err
	}
	if busy, err := s.db.SaveBusy(ctx, id); err != nil {
		return OperationView{}, err
	} else if busy {
		return OperationView{}, fmt.Errorf("%w：源实例仍有未结束的 Minecraft 存档操作，请先核对原存档任务", ErrConflict)
	}
	op, targetCaps, err := s.planClone(ctx, a, r, in, fingerprint, targetID)
	if err != nil {
		return OperationView{}, err
	}
	return s.acceptClone(ctx, a, &op, targetCaps)
}

func (s *Service) cloneReplay(ctx context.Context, a Actor, sourceID, requestID, digest string) (OperationView, error) {
	op, err := s.readOperation(ctx, requestID)
	if err != nil {
		return OperationView{}, err
	}
	// 同一请求号只属于原源实例：跨实例重放一律冲突，绝不把 A 的克隆当成 B 的回执。
	if op.Action != "clone" || op.InstanceID != sourceID || op.ActorID != a.User.ID || op.PayloadDigest != digest {
		return OperationView{}, ErrConflict
	}
	return op.view(a), a.check(true)
}

// planClone 只读取节点，不派发；端口预留与操作落库由 acceptClone 在同一事务原子完成。
func (s *Service) planClone(ctx context.Context, a Actor, r Record, in CloneInput, fingerprint, targetID string) (operationRecord, instancewire.Caps, error) {
	sourceCaps, err := s.wire.Capabilities(ctx, r.NodeID)
	if err != nil {
		return operationRecord{}, instancewire.Caps{}, err
	}
	targetCaps := sourceCaps
	targetName := r.NodeName
	var sourceNode, targetNode store.Node
	if targetID != r.NodeID {
		sourceNode, err = s.db.Node(ctx, r.NodeID)
		if err != nil {
			return operationRecord{}, targetCaps, err
		}
		targetNode, err = s.db.Node(ctx, targetID)
		if err != nil {
			return operationRecord{}, targetCaps, err
		}
		targetCaps, err = s.wire.Capabilities(ctx, targetID)
		if err != nil {
			return operationRecord{}, targetCaps, err
		}
		targetName = targetNode.Name
	}
	op, err := s.planCloneDefinition(ctx, a, r, in, fingerprint, targetID, targetName, sourceCaps, targetCaps)
	if err == nil && sourceNode.ID != "" {
		if err = s.probeClonePeer(ctx, a, sourceNode, targetNode, sourceCaps, targetCaps); err == nil {
			op.ClonePlan.SourceRegistration, op.ClonePlan.TargetRegistration = sourceNode.Registration, targetNode.Registration
		}
	}
	return op, targetCaps, err
}

func (s *Service) planCloneDefinition(ctx context.Context, a Actor, r Record, in CloneInput, fingerprint, targetID, targetName string, c, targetCaps instancewire.Caps) (operationRecord, error) {
	if r.Deleting {
		return operationRecord{}, fmt.Errorf("%w：源实例正在删除，不能克隆", ErrConflict)
	}
	if r.RemoteID == "" {
		return operationRecord{}, fmt.Errorf("%w：源实例定义尚未核实", ErrConflict)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return operationRecord{}, catalogInvalid("新实例名称不能为空或包含控制字符")
	}
	mode := r.Mode
	explicit := in.Config != nil || in.Mode != ""
	cross := targetID != r.NodeID
	if explicit || cross {
		if in.Mode == "" || in.Config == nil || catalogProvider(in.Mode) == "" || catalogString(in.Config, "mode") != in.Mode {
			return operationRecord{}, catalogInvalid("请为目标节点提交一致的运行方式和完整配置")
		}
		mode = in.Mode
	}
	if in.CreateDirectory != nil && !*in.CreateDirectory {
		return operationRecord{}, catalogInvalid("克隆必须使用全新的工作目录，不会覆盖现有目录")
	}
	if mode == "docker" && len(name) > 512 {
		return operationRecord{}, catalogInvalid("Docker 实例名称不能超过 512 字节")
	}
	if in.WorkDir == "" || !catalogAbsolute("windows", in.WorkDir) && !catalogAbsolute("linux", in.WorkDir) {
		return operationRecord{}, catalogInvalid("克隆目标目录必须是目标节点的绝对路径")
	}
	if _, ok := c.ByMode[r.Mode]; !ok {
		return operationRecord{}, catalogInvalid("当前节点未确认源实例的运行方式，不能克隆")
	}
	if cross {
		if err := cloneTransferProblem(c, targetCaps); err != nil {
			return operationRecord{}, err
		}
	} else {
		if problem := c.CloneDirectoryProblem(); problem != "" {
			return operationRecord{}, catalogInvalid(problem + "；未派发克隆")
		}
	}
	modeCaps, ok := targetCaps.ByMode[mode]
	if !ok {
		return operationRecord{}, catalogInvalid("目标节点未确认能保存所选运行方式")
	}
	if err := a.check(true); err != nil {
		return operationRecord{}, err
	}
	if !catalogAbsolute(targetCaps.OS, in.WorkDir) {
		return operationRecord{}, catalogInvalid("克隆目标目录必须是目标节点的绝对路径")
	}
	if in.DirectoryView != "" && in.DirectoryView != "host" && in.DirectoryView != "file" {
		return operationRecord{}, catalogInvalid("目录视图须为 host 或 file")
	}
	view := in.DirectoryView
	if view == "" {
		view = "host"
	}
	if view == "file" && (in.DirectoryGeneration == "" || in.DirectoryGeneration != targetCaps.DirectoryGeneration) {
		return operationRecord{}, catalogInvalid("目录授权代次已变化，请重新选择目标目录")
	}
	if view == "host" && in.DirectoryGeneration != "" {
		return operationRecord{}, catalogInvalid("仅文件视图可提交预览代次")
	}
	if targetCaps.OS == "linux" && catalogPathKey(targetCaps.OS, in.WorkDir) == "/" {
		return operationRecord{}, catalogInvalid("不能使用授权根作为克隆目标目录，请选择根下的独立子目录")
	}
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	if err != nil {
		return operationRecord{}, err
	}
	if !stoppedState(p.State) {
		return operationRecord{}, fmt.Errorf("%w：克隆前请先停止原实例", ErrConflict)
	}
	// 克隆出的新实例继承源预设：本地预设必须未归档才能新绑定（与受理事务内
	// checkActiveGamePreset 同一口径），内置预设引用不在事务守卫范围内，按源现状继承。
	preset := r.GamePresetID
	if in.GamePresetID != nil {
		preset = *in.GamePresetID
	}
	if in.GamePresetID != nil || strings.HasPrefix(preset, "local:") {
		if err := s.checkPresetBinding(ctx, preset); err != nil {
			return operationRecord{}, err
		}
	}
	if !validSnapshotDirectoryData(p) {
		return operationRecord{}, fmt.Errorf("%w：节点未提供可核实的源工作目录或挂载清单", ErrConflict)
	}
	// 与文件窗口同一口径核对节点当前配置：节点已把工作目录或 Docker 主挂载改走、
	// 面板尚未刷新时，克隆会把旧目录当作源复制、把新目录当外部挂载原样保留，
	// 克隆与源实例将共同读写同一目录；不符即拒绝，请先重新保存源实例。
	if !fileWorkDirMatches(r, c.OS, p.Config) {
		return operationRecord{}, fmt.Errorf("%w：节点当前配置的工作目录或挂载与面板登记不一致，请重新保存源实例后再克隆", ErrConflict)
	}
	// 源目录一律按宿主 WorkDir 向节点重新核实：绝不把旧授权根的 filePath 套到新代次上，
	// 否则授权根换代后旧 filePath 会指向另一个目录，克隆甚至挂载到别人实例的目录。
	source, err := s.catalogResolve(ctx, a, r.NodeID, c, r.WorkDir, "host", "", false)
	if err != nil {
		return operationRecord{}, err
	}
	if source.Path == "" {
		source.Path = r.WorkDir
	}
	srcPath, srcView := r.WorkDir, "host"
	if proof, ok := cloneSourceProof(r, c.OS); ok {
		current, _ := source.Binding["proof"].(map[string]any)
		// 登记过文件视图绑定的源目录必须与当前核实对象同一身份；身份不符立即拒绝。
		if str(source.Binding, "filePath") == "" || str(proof, "identity") == "" || !reflect.DeepEqual(proof, current) {
			return operationRecord{}, fmt.Errorf("%w：源目录对象身份与实例登记不符，可能授权根已更换或目录已重建，不能克隆", ErrConflict)
		}
		srcPath, srcView = str(source.Binding, "filePath"), "file"
	}
	if cross && str(source.Binding, "filePath") != "" {
		srcPath, srcView = str(source.Binding, "filePath"), "file"
	}
	generation := ""
	if cross || srcView == "file" || view == "file" {
		generation = c.DirectoryGeneration
	}
	// 目标先解析出规范宿主路径，再据此做目标=源、落入源内与既有实例重叠校验；
	// 文件视图路径与宿主路径直接比较会绕过重叠检查。
	targetHost := in.WorkDir
	if cross || view == "file" {
		parent, child, ok := catalogSplit(targetCaps.OS, in.WorkDir)
		if !ok {
			return operationRecord{}, catalogInvalid("克隆目标目录必须是授权根下的独立子目录")
		}
		resolved, err := s.catalogResolve(ctx, a, targetID, targetCaps, parent, view, in.DirectoryGeneration, false)
		if err != nil {
			return operationRecord{}, err
		}
		if cross && resolved.Binding == nil {
			return operationRecord{}, catalogInvalid("目标父目录不在节点文件授权范围内，不能接收 TAR 包")
		}
		targetHost = catalogJoin(targetCaps.OS, resolved.Path, child)
		if !catalogAbsolute(targetCaps.OS, targetHost) {
			return operationRecord{}, catalogInvalid("无法把目标目录解析为宿主路径，请重新选择目标目录")
		}
	}
	if !cross && catalogOverlap(c.OS, targetHost, source.Path) {
		return operationRecord{}, catalogInvalid("目标目录不能等于源目录或位于源目录内部")
	}
	if err := s.catalogDirectoryGuards(ctx, Record{NodeID: targetID}, targetCaps.OS, []Directory{{Path: targetHost}}); err != nil {
		return operationRecord{}, err
	}
	records, err := s.all(ctx)
	if err != nil {
		return operationRecord{}, err
	}
	for _, other := range records {
		if other.NodeID != targetID || other.ID == r.ID {
			continue
		}
		dirs := append([]Directory{{Path: other.WorkDir}}, other.Directories...)
		for _, d := range dirs {
			if catalogOverlap(targetCaps.OS, targetHost, d.Path) {
				return operationRecord{}, catalogInvalid(fmt.Sprintf("目标目录与实例「%s」的工作目录或挂载重叠；请更换目标目录", other.Name))
			}
		}
	}
	plan := &clonePlan{
		SourcePath:            srcPath,
		SourceView:            srcView,
		Generation:            generation,
		TargetPath:            in.WorkDir,
		TargetView:            view,
		TargetHost:            targetHost,
		TargetGeneration:      targetCaps.DirectoryGeneration,
		SourceWorkDir:         source.Path,
		SourceRevision:        p.Revision,
		ExcludeMinecraftSaves: cloneExclude(in.ExcludeMinecraftSaves),
		ReplanPorts:           explicit || r.Ports != nil && (len(savedPorts(r).Assignments) > 0 || savedPorts(r).Template != nil),
		ExplicitConfig:        explicit,
	}
	if err := s.rejectTemplateDirectories(ctx, targetID, targetCaps.OS, []Directory{{Path: targetHost}}); err != nil {
		return operationRecord{}, err
	}
	if err := s.rejectPendingTemplateInstanceDirectories(ctx, targetID, targetCaps.OS, []Directory{{Path: targetHost}}, ""); err != nil {
		return operationRecord{}, err
	}
	if !plan.ExcludeMinecraftSaves && preset != r.GamePresetID {
		return operationRecord{}, catalogInvalid("复制 Minecraft 世界库须保留源实例游戏预设；也可以选择排除世界库")
	}
	if _, _, supported := minecraftSavePreset(r.GamePresetID); supported && !plan.ExcludeMinecraftSaves {
		lib, _, _, _, _, err := s.db.SaveLibrary(ctx, r.ID)
		if err != nil {
			return operationRecord{}, err
		}
		if lib != "" {
			// 复用存档管理的源库核验；首次操作只登记过面板库、磁盘尚无 library.json 时无需复制索引。
			saves, err := s.saveContext(ctx, a, r.ID)
			if err != nil {
				return operationRecord{}, err
			}
			if saves.Library.Exists {
				plan.SaveLibrary = &store.CloneSaveLibrary{ID: saves.library, Edition: saves.edition, SourceScope: saves.bound.version(r.ID)}
			}
		}
	}
	if proof, ok := source.Binding["proof"].(map[string]any); ok && str(proof, "identity") != "" {
		// Agent 端 schema 要求 birth 键存在；无出生信息的文件系统显式序列化为 null。
		expected := map[string]any{"identity": str(proof, "identity"), "birth": nil}
		if birth := str(proof, "birth"); birth != "" {
			expected["birth"] = birth
		}
		plan.SourceProof = expected
	}
	if cross && plan.SourceProof == nil {
		return operationRecord{}, catalogInvalid("源工作目录不在文件授权范围内或无法核实目录身份，不能跨节点打包")
	}
	stopInput := r.StopInput
	if explicit {
		stopInput = ""
		if err := s.validateEnvironmentChange(ctx, targetID, mode, targetCaps, in.Config, ""); err != nil {
			return operationRecord{}, err
		}
		if mode == "docker" && !slices.Contains(targetCaps.Images, catalogString(in.Config, "image")) {
			return operationRecord{}, catalogInvalid("目标节点未列出所选 Docker 镜像；不会自动拉取")
		}
		config := in.Config
		// Docker 详情回显的是已经解析过的宿主路径，无法保留前端提交时的
		// useWorkDir 标记。仅同节点克隆时，把源工作目录及其子路径挂载
		// 先同步到新的目标宿主路径，再交给统一目录处理；外部挂载保持不变。
		if mode == "docker" && !cross {
			config = cloneRewriteConfig(targetCaps.OS, mode, config, source.Path, targetHost)
		}
		if plan.Config, err = catalogWithDirectory(targetCaps.OS, mode, in.WorkDir, targetHost, config); err != nil {
			return operationRecord{}, err
		}
		_, refs := catalogReferences(targetCaps.OS, plan.Config, &Directory{Path: targetHost})
		if err := s.catalogDirectoryGuards(ctx, Record{NodeID: targetID}, targetCaps.OS, refs); err != nil {
			return operationRecord{}, err
		}
	} else if plan.Config, err = cloneConfigTemplate(r, p.Config, true); err != nil {
		return operationRecord{}, err
	}
	if in.StopInput != nil {
		stopInput = *in.StopInput
		if err := validateCatalogStopInput(mode, modeCaps, stopInput, false); err != nil {
			return operationRecord{}, err
		}
	}
	if modeCaps.Events && catalogProvider(mode) == r.Provider {
		if plan.Events, err = s.cloneEventPolicy(ctx, r, c); err != nil {
			return operationRecord{}, err
		}
	}
	nr := Record{
		ID: operationID(), NodeID: targetID, NodeName: targetName, Provider: catalogProvider(mode),
		Mode: mode, Name: name, Version: 1, GamePresetID: preset,
		StopInput: stopInput, State: "stopped",
	}
	if preset == r.GamePresetID {
		nr.MinecraftModVersion = r.MinecraftModVersion
	}
	if in.Assignment != nil {
		if nr, err = s.catalogPolicy(ctx, nr, *in.Assignment); err != nil {
			return operationRecord{}, err
		}
	}
	op := s.newOperation(a, r, "clone", false)
	op.ID, op.PayloadDigest = in.RequestID, fingerprint
	op.CatalogRecord = &nr
	op.ClonedInstanceID = nr.ID
	op.ClonePlan = plan
	if cross {
		op.Steps = append(op.Steps, OperationStepView{Action: instancewire.CloneExportSubmit, Target: plan.SourcePath, Status: opPending, RequestID: operationID()},
			OperationStepView{Action: instancewire.CloneImportSubmit, Target: plan.TargetPath, Status: opPending, RequestID: operationID()})
	} else {
		op.Steps = append(op.Steps, OperationStepView{Action: instancewire.CloneDirectorySubmit, Target: plan.SourcePath, Status: opPending, RequestID: operationID()})
	}
	op.Steps = append(op.Steps, OperationStepView{Action: cloneSaveAction, Target: name, Status: opPending, RequestID: op.ID})
	if plan.Events != nil {
		op.Steps = append(op.Steps, OperationStepView{Action: cloneEventsAction, Target: name, Status: opPending, RequestID: operationID()})
	}
	return op, nil
}

// cloneConfigTemplate 把源完整配置改写为「端口待重排」的模板：
// 原生/PTY 换回变量形式的启动命令，Docker 恢复自动映射，普通克隆可重排已领用端口；
// 源启动命令含 {gsm_port...} 变量时同样恢复模板并移除已展开的旧参数。
func cloneConfigTemplate(r Record, config map[string]any, reassignClaimedDockerPorts bool) (map[string]any, error) {
	saved := savedPorts(r)
	if r.Ports == nil || len(saved.Assignments) == 0 && saved.Template == nil {
		return maps.Clone(config), nil
	}
	// 重排前复用详情读回的摘要口径确认面板端口快照与节点当前配置一致：
	// 节点已改启动参数、面板刷新滞后时，旧模板会无条件覆盖新 program/args 甚至启动旧程序；
	// 摘要缺失或不符都先拒绝，请重新保存源实例配置后再克隆。
	if saved.Digest == "" {
		return nil, fmt.Errorf("%w：源实例的端口摘要缺失，无法核实端口模板与当前配置一致；请重新保存源实例配置后再克隆", ErrConflict)
	}
	if digest, err := catalogConfigDigest(r.Mode, config); err != nil || digest != saved.Digest {
		return nil, fmt.Errorf("%w：源实例的端口摘要与节点当前配置不一致，启动参数可能已在节点侧变化；请重新保存源实例配置后再克隆", ErrConflict)
	}
	template := maps.Clone(config)
	if r.Provider == instancewire.Docker {
		rows, _ := template["ports"].([]any)
		updated := make([]any, 0, len(rows))
		for _, raw := range rows {
			m, ok := raw.(map[string]any)
			if !ok {
				return nil, catalogInvalid("源实例的 Docker 端口配置无法核实，不能克隆")
			}
			m = maps.Clone(m)
			auto := false
			if reassignClaimedDockerPorts {
				n := portNumberAny(m["hostPort"])
				auto = n != 0 && slices.ContainsFunc(saved.Assignments, func(a ports.Assignment) bool { return a.Port == n })
			} else {
				auto = slices.ContainsFunc(saved.Auto, func(binding ports.Mapping) bool { return ports.IsMapping(m, binding) })
			}
			if auto {
				delete(m, "hostPort")
				m["autoHostPort"] = true
			}
			updated = append(updated, m)
		}
		template["ports"] = updated
		if saved.Template != nil {
			delete(template, "args")
			template["startCommand"] = *saved.Template
		}
		return template, nil
	}
	if saved.Template == nil {
		return nil, catalogInvalid("源实例的端口分配缺少原始启动命令模板，不能克隆")
	}
	delete(template, "program")
	delete(template, "args")
	template["startCommand"] = *saved.Template
	return template, nil
}

func portNumberAny(raw any) int {
	switch v := raw.(type) {
	case int:
		return v
	case float64:
		if v < 1 || v > 65535 || v != float64(int(v)) {
			return 0
		}
		return int(v)
	}
	return 0
}

// cloneEventPolicy 读取源实例的事件策略；只有启用或非默认策略时才需要同步，绝不复制 eventState。
func (s *Service) cloneEventPolicy(ctx context.Context, r Record, c instancewire.Caps) (*EventPolicy, error) {
	if !c.ByMode[r.Mode].Events {
		return nil, nil
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	out, err := s.wire.Call(call, r.NodeID, r.Provider, "instance.events.get", operationID(), map[string]any{"instanceId": r.RemoteID})
	if err != nil {
		return nil, err
	}
	events, _, err := decodeEvents(r, out)
	if err != nil {
		return nil, err
	}
	if !eventPolicyCustomized(events) {
		return nil, nil
	}
	if err := events.validate(); err != nil {
		return nil, err
	}
	return &events, nil
}

func eventPolicyCustomized(e EventPolicy) bool {
	return e.CrashRestart.Enabled || e.AutoStart.Enabled ||
		e.CrashRestart.Condition != "" && e.CrashRestart.Condition != "on_failure" ||
		e.CrashRestart.DelaySeconds != 0 || e.CrashRestart.MaxRetries != 0 || e.CrashRestart.StableWindowSeconds != 0 ||
		e.AutoStart.DelaySeconds != 0
}

// acceptClone 在同一 BEGIN IMMEDIATE 事务里写入克隆操作并预留新端口，然后立即尝试首次派发。
func (s *Service) acceptClone(ctx context.Context, a Actor, op *operationRecord, caps instancewire.Caps) (OperationView, error) {
	nr := *op.CatalogRecord
	op.UpdatedAt = s.now().UTC()
	err := s.db.ReserveCatalogOperationOnBehalfOf(ctx, portTarget(nr), op.InstanceID, op.ID, nr.GamePresetID, func(snapshot store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		desired := []ports.Assignment(nil)
		if op.ClonePlan.ReplanPorts {
			plan, err := ports.Build(op.ClonePlan.Config, snapshot.Pool, snapshot.Blocked(portTarget(nr)), ports.Saved{}, nil)
			if err != nil {
				return nil, nil, portError(err)
			}
			config, err := catalogCommandForAgent(nr.Mode, plan.Config)
			if err != nil {
				return nil, nil, err
			}
			if op.ClonePlan.ExplicitConfig {
				if err := instancewire.ValidateConfig(nr.Mode, config, caps); err != nil {
					return nil, nil, catalogInvalid(err.Error())
				}
			}
			op.ClonePlan.Config = config
			target := *op.CatalogRecord
			if len(plan.Assignments) > 0 || op.ClonePlan.ExplicitConfig {
				target.Ports = &plan.Saved
				op.PortBindings = ports.DockerBindings(plan.Config)
				op.PortsTracked = true
				desired = plan.Assignments
			}
			op.CatalogRecord = &target
		}
		b, err := json.Marshal(op)
		return b, desired, err
	})
	if errors.Is(err, store.ErrCatalogOperationExists) {
		return s.cloneReplay(ctx, a, op.InstanceID, op.ID, op.PayloadDigest)
	}
	if err != nil {
		return OperationView{}, portError(err)
	}
	s.syncOperationTask(ctx, *op)
	s.operationAudit(ctx, op, false)
	// 不在持锁路径上内联派发；唤醒调度循环后按原编号核对与派发。
	s.changed()
	fresh, err := s.readOperation(ctx, op.ID)
	if err != nil {
		return op.view(a), nil
	}
	return fresh.view(a), nil
}

// advanceClone 是克隆操作的状态机：步骤 1 轮询持久克隆任务，步骤 2/3 同步派发。
func (s *Service) advanceClone(ctx context.Context, opID, instanceID string) error {
	unlock := s.lock(instanceID)
	op, err := s.readOperation(ctx, opID)
	if err != nil {
		unlock()
		return err
	}
	if !opLive(op.Status) || op.Frozen {
		unlock()
		return nil
	}
	i := nextStep(op)
	if i < 0 {
		unlock()
		// 全部步骤已确认但收尾前中断：补执行收尾终态并解锁源实例，绝不重发任何步骤。
		if len(op.Steps) == 0 {
			return s.endClone(ctx, &op, opFailed, "克隆意图数据缺失；未派发任何节点动作，请重新发起克隆")
		}
		message := "实例克隆完成；新实例保持停止，未复制成员分配、到期策略或计划任务"
		if slices.ContainsFunc(op.Steps, func(st OperationStepView) bool { return st.Action == "instance.events.save" }) {
			message = "实例克隆完成；事件策略已同步，新实例保持停止"
		}
		return s.endClone(ctx, &op, opCompleted, message)
	}
	if step := op.Steps[i]; step.Status == opPending {
		if step.Action == cloneEventsAction {
			// 步骤 3 要同时锁定源实例与新实例：先释放单源锁，
			// 由 dispatchCloneStep 按编号升序重新取得双锁并复核，避免与批删预览互相等待。
			unlock()
			return s.dispatchCloneStep(ctx, &op, i)
		}
		defer unlock()
		return s.dispatchCloneStep(ctx, &op, i)
	}
	if !cloneFileStep(op.Steps[i].Action) {
		// 同步步骤的结果未知时按重启恢复语义核对持久状态；没有可信回执绝不重发。
		unlock()
		return s.recoverCloneSyncStep(ctx, &op, i)
	}
	// 轮询原克隆任务时不占实例锁，取消入口不会被长时间阻塞。
	unlock()
	return s.pollCloneStep(ctx, op, i)
}

// recoverCloneSyncStep 处理同步步骤（instance.save / instance.events.save）在派发意图落库后
// 进程中断的恢复：已有可信保存回执只补本地发布，否则转入待核查，绝不重发节点动作。
func (s *Service) recoverCloneSyncStep(ctx context.Context, op *operationRecord, i int) error {
	if op.Status != opRunning {
		// 内联流程已经给出回执未知或待核查结论；保持原状，等管理员按原编号核查。
		return nil
	}
	if op.Steps[i].Action == cloneSaveAction && op.CatalogRecord != nil && op.CatalogRecord.RemoteID != "" {
		// 节点已确认保存且回执已持久化，但面板尚未发布：只补本地发布，不重发 instance.save。
		nr := *op.CatalogRecord
		if err := func() error {
			defer s.lock("dirs:" + nr.NodeID)()
			return s.clonePublish(ctx, op, nr)
		}(); err != nil {
			return s.setStepState(ctx, op, i, opReview, "节点已确认保存；面板关联尚未核实，请查询原操作")
		}
		if err := s.confirmStep(ctx, op, i, "已核实新实例定义并完成面板关联"); err != nil {
			return err
		}
		if !cloneNextEvents(*op) {
			return s.endClone(ctx, op, opCompleted, "实例克隆完成；新实例保持停止，未复制成员分配、到期策略或计划任务")
		}
		// 事件策略改由调度循环推进，避免在节点目录锁内再取实例锁。
		return nil
	}
	message := "节点可能已受理实例保存但未取得可信回执；请按原提交编号核查，不会重发，克隆目录保留"
	if op.Steps[i].Action == cloneEventsAction {
		message = "实例已克隆成功；事件策略同步结果未核实，请按原提交编号核查，不会重发；可在新实例事件设置中手动保存"
	}
	return s.setStepState(ctx, op, i, opReview, message)
}

func (s *Service) dispatchCloneStep(ctx context.Context, op *operationRecord, i int) error {
	action := op.Steps[i].Action
	if action == cloneEventsAction {
		return s.dispatchCloneEventsStep(ctx, op, i)
	}
	r, err := s.load(ctx, op.InstanceID)
	if errors.Is(err, ErrNotFound) {
		return s.failClone(ctx, op, i, "源实例已解除登记；未派发本步骤，已复制的目录保留")
	}
	if err != nil {
		return err
	}
	if op.ClonePlan == nil || op.CatalogRecord == nil {
		return s.endClone(ctx, op, opFailed, "克隆意图数据缺失；未派发任何节点动作，请重新发起克隆")
	}
	if action == instancewire.CloneDirectorySubmit || action == instancewire.CloneExportSubmit {
		// 源实例必须在派发时保持身份、版本与停止态；变化即放弃未派发的克隆。
		if r.Deleting || r.NodeID != op.NodeID || r.Provider != op.Provider || r.RemoteID != op.RemoteID || r.RemoteID == "" {
			return s.failClone(ctx, op, i, "源实例身份或状态已变化，不再克隆")
		}
		if r.Version != op.Version {
			return s.failClone(ctx, op, i, "源实例版本已变化，不再克隆；请重新发起")
		}
		call, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		p, err := s.freshInstance(call, r)
		if err != nil {
			return s.setStepState(ctx, op, i, opPending, "无法核实源实例当前运行；节点失联或维护下线，尚未派发克隆")
		}
		if !stoppedState(p.State) {
			return s.failClone(ctx, op, i, "克隆前请先停止原实例；本次克隆已取消，未复制目录")
		}
		c, err := s.wire.Capabilities(call, r.NodeID)
		if err != nil {
			return s.setStepState(ctx, op, i, opPending, "节点或提供方当前不可用，尚未派发克隆")
		}
		if action == instancewire.CloneDirectorySubmit {
			if problem := c.CloneDirectoryProblem(); problem != "" {
				return s.failClone(ctx, op, i, problem+"；未派发克隆")
			}
		} else if c.DirectoryGeneration != op.ClonePlan.Generation {
			return s.failClone(ctx, op, i, "源节点文件授权代次已变化；未派发 TAR 打包")
		}
		// 派发前复核规划时的源快照：工作目录口径与 Revision 都必须与规划一致，
		// 期间被节点侧改动（改挂载、改配置）即放弃未派发的克隆，绝不复制漂移后的目录。
		if !fileWorkDirMatches(r, c.OS, p.Config) || p.Revision != op.ClonePlan.SourceRevision {
			return s.failClone(ctx, op, i, "源实例工作目录或配置已在节点侧变化，不再克隆；请核对后重新发起")
		}
		if err := s.actorCanDispatch(ctx, *op, r); err != nil {
			return s.failClone(ctx, op, i, "原会话或账号已变化，不再派发克隆")
		}
		return s.dispatchCloneCopy(ctx, op, i)
	}
	nr := *op.CatalogRecord
	if action == instancewire.CloneImportSubmit {
		return s.dispatchCloneImport(ctx, op, i, r)
	}
	if action == cloneSaveAction {
		// 与 catalog_save 同一锁区间：从保存前复核覆盖到 instance.save 与本地发布完成，
		// 防止并发外部发现把新远端编号抢注为外部实例。
		defer s.lock("dirs:" + nr.NodeID)()
		call, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		c, err := s.wire.Capabilities(call, nr.NodeID)
		if err != nil {
			return s.setStepState(ctx, op, i, opPending, "节点或提供方当前不可用，尚未派发实例保存")
		}
		if _, ok := c.ByMode[nr.Mode]; !ok || nr.WorkDir == "" || len(nr.Directories) == 0 {
			return s.failClone(ctx, op, i, "节点运行方式或克隆回执目标无法核实；未派发实例保存，克隆目录保留")
		}
		if c.DirectoryGeneration != "" && str(nr.Directories[0].Binding, "generation") != c.DirectoryGeneration {
			return s.failClone(ctx, op, i, "保存前文件授权代次已变化；未派发实例保存，克隆目录保留")
		}
		// 与创建一致：保存前重新核实目标目录对象身份，防止授权换代后错认。
		check, err := s.catalogResolve(ctx, s.cloneActor(ctx, *op, r), nr.NodeID, c, nr.WorkDir, "host", "", false)
		if err != nil || !catalogSameBinding(nr.Directories[0], check) {
			return s.failClone(ctx, op, i, "保存前无法核实克隆目标目录对象；未派发实例保存，目录保留")
		}
		if library := op.ClonePlan.SaveLibrary; library != nil {
			library.TargetScope = fileScope{binding: check.Binding}.version(nr.ID)
		}
		if err := s.actorCanDispatch(ctx, *op, r); err != nil {
			return s.failClone(ctx, op, i, "原会话或账号已变化，不再派发实例保存；克隆目录保留")
		}
		if op.ClonePlan.ExplicitConfig {
			if err := instancewire.ValidateConfig(nr.Mode, op.ClonePlan.Config, c); err != nil {
				return s.failClone(ctx, op, i, "保存前目标节点已不支持所选运行配置；未保存实例，克隆目录保留")
			}
		}
		digest, err := catalogConfigDigest(nr.Mode, op.ClonePlan.Config)
		if err != nil {
			return s.failClone(ctx, op, i, "无法生成完整配置摘要；未派发实例保存，克隆目录保留")
		}
		op.PortSaveDigest = digest
		return s.dispatchCloneCall(ctx, op, i, nr.Provider, map[string]any{"name": nr.Name, "config": op.ClonePlan.Config},
			"节点拒绝保存新实例；克隆目录已保留在目标路径，未创建面板实例，预留端口已释放",
			"实例保存回执未知；请核查原操作，不要重复提交，克隆目录保留")
	}
	// 步骤 3 已在函数入口转交 dispatchCloneEventsStep；此分支不可达，仅作兜底返回。
	return nil
}

// dispatchCloneEventsStep 推进克隆步骤 3（事件策略）。新实例已发布；失败只提示手动同步，不回滚克隆。
// 事件同步要同时锁定源实例与新实例：先按编号升序取得双锁（与批量删除预览/确认同一顺序），
// 消除旧实现「持源锁再锁新实例」与新实例编号更小时批删预览升序加锁形成的 AB-BA 死锁；
// 双锁到手后重新从 store 核对操作仍在步骤 3 未终态、新实例未删除且版本/原会话未变，
// 再执行受保护的事件保存与收尾。
func (s *Service) dispatchCloneEventsStep(ctx context.Context, op *operationRecord, i int) error {
	if op.ClonePlan == nil || op.ClonePlan.Events == nil {
		return s.endClone(ctx, op, opFailed, "克隆意图数据缺失；未派发任何节点动作，请重新发起克隆")
	}
	if op.ClonedInstanceID == "" {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但新实例编号缺失；事件策略可在新实例事件设置中手动保存")
	}
	unlockBoth := s.lockInstancesAscending(op.InstanceID, op.ClonedInstanceID)
	defer unlockBoth()
	// 双锁到手后重新核对：期间被并发收尾、冻结或推进到别的步骤的克隆绝不重发事件同步。
	fresh, err := s.readOperation(ctx, op.ID)
	if err != nil {
		return err
	}
	if fresh.Frozen || !opLive(fresh.Status) || nextStep(fresh) != i {
		return nil
	}
	*op = fresh
	published, err := s.load(ctx, op.ClonedInstanceID)
	if err != nil {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但新实例记录暂时无法读取；事件策略可在新实例事件设置中手动保存")
	}
	if published.Deleting {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但期间新实例已进入删除流程，未自动同步事件策略，请在事件设置中确认")
	}
	if published.Version != op.ClonedVersion {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但期间新实例已修改，未自动同步事件策略，请在事件设置中确认")
	}
	if err := s.actorCanDispatch(ctx, *op, published); err != nil {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但原会话或账号已变化，未自动同步事件策略，请在事件设置中确认")
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	c, err := s.wire.Capabilities(call, published.NodeID)
	if err != nil || !c.ByMode[published.Mode].Events {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但事件策略同步失败，可在新实例事件设置中手动保存")
	}
	payload, err := eventsPayload(*op.ClonePlan.Events)
	if err != nil {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但事件策略无法编码，可在新实例事件设置中手动保存")
	}
	return s.dispatchCloneCall(ctx, op, i, published.Provider, map[string]any{"instanceId": published.RemoteID, "events": payload, "resetCircuit": false},
		"实例已克隆成功，但节点拒绝了事件策略同步；可在新实例事件设置中手动保存",
		"实例已克隆成功；事件策略同步结果未核实，请在新实例事件设置中核对")
}

// cloneActor 供调度上下文里需要通过 actor.check 的目录核对复用；复检沿用原派发授权。
func (s *Service) cloneActor(ctx context.Context, op operationRecord, r Record) Actor {
	return Actor{User: store.User{ID: op.ActorID, Username: op.ActorName, Role: op.ActorRole}, SessionID: op.SessionID, IP: op.ActorIP,
		Recheck: func() error { return s.actorCanDispatch(context.WithoutCancel(ctx), op, r) }}
}

// dispatchCloneCopy 持久化原派发意图后提交同步受理动作；只保存编号，绝不重发。
func (s *Service) dispatchCloneCopy(ctx context.Context, op *operationRecord, i int) error {
	plan := op.ClonePlan
	input := map[string]any{
		"nodeId":     op.NodeID,
		"source":     plan.SourcePath,
		"sourceView": plan.SourceView,
		"target":     plan.TargetPath,
		"targetView": plan.TargetView,
	}
	if plan.Generation != "" {
		input["generation"] = plan.Generation
	}
	if plan.SourceProof != nil {
		input["expectedSourceProof"] = plan.SourceProof
	}
	exclude := []any{directoryBackupRoot}
	if plan.ExcludeMinecraftSaves {
		exclude = append(exclude, cloneExcludeTopLevel)
	}
	input["excludeTopLevel"] = exclude
	if op.Steps[i].Action == instancewire.CloneExportSubmit {
		delete(input, "target")
		delete(input, "targetView")
	}
	return s.submitCloneFileStep(ctx, op, i, input)
}

func (s *Service) submitCloneFileStep(ctx context.Context, op *operationRecord, i int, input map[string]any) error {
	if err := s.persistCloneIntent(ctx, op, i, "已写入原派发意图，尚未确认回执"); err != nil {
		return err
	}
	step := &op.Steps[i]
	taskID, err := s.wire.Submit(ctx, op.cloneStepNode(i), instancewire.Files, step.Action, step.RequestID, input)
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err != nil {
		if instancewire.NotDispatched(err) {
			step.Status = opPending
			return s.setStepState(persist, op, i, opPending, "节点确认未受理克隆，等待重新核对节点与授权")
		}
		if instancewire.DefiniteRejection(err) {
			return s.failClone(persist, op, i, fmt.Sprintf("节点明确拒绝克隆（%s），未复制目录，预留端口已释放", status.Code(err)))
		}
		return s.setStepState(persist, op, i, opReview, "克隆提交回执未知；只按原提交编号查询，不会重发")
	}
	if taskID == "" {
		return s.setStepState(persist, op, i, opReview, "未获克隆任务编号；只按原提交编号查询，不会重发")
	}
	step.TaskID = taskID
	return s.setStepState(persist, op, i, opRunning, "已受理持久克隆任务，等待核对复制进度与结果")
}

// dispatchCloneCall 供同步步骤复用：先持久化意图，再调用节点并按回执分类收尾。
func (s *Service) dispatchCloneCall(ctx context.Context, op *operationRecord, i int, plugin string, input map[string]any, rejected, unknown string) error {
	if err := s.persistCloneIntent(ctx, op, i, "已写入原派发意图，尚未确认回执"); err != nil {
		return err
	}
	out, err := s.wire.Call(ctx, op.cloneStepNode(i), plugin, op.Steps[i].Action, op.Steps[i].RequestID, input)
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err != nil {
		if instancewire.NotDispatched(err) {
			op.Steps[i].Status = opPending
			return s.setStepState(persist, op, i, opPending, "节点确认未受理，等待重新核对节点、授权与策略")
		}
		if instancewire.DefiniteRejection(err) {
			return s.failClone(persist, op, i, rejected+"（节点明确拒绝："+status.Code(err).String()+"）")
		}
		return s.setStepState(persist, op, i, opReview, unknown)
	}
	return s.applyCloneCallReply(persist, op, i, out)
}

// persistCloneIntent 在发出节点调用前落盘原编号；崩溃只能依据这个编号查证。
func (s *Service) persistCloneIntent(ctx context.Context, op *operationRecord, i int, message string) error {
	step := &op.Steps[i]
	step.Status, step.Message = opReview, message
	op.CleanupRetryAt = nil
	op.Status, op.Message = opRunning, "正在核对原操作回执"
	return s.writeOperation(ctx, op, false)
}

func (s *Service) pollCloneStep(ctx context.Context, op operationRecord, i int) error {
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	step := op.Steps[i]
	result, err := s.wire.Task(call, op.cloneStepNode(i), instancewire.Files, step.Action, step.RequestID, step.TaskID)
	if err != nil {
		result = instancewire.TaskResult{State: "unknown", TaskID: step.TaskID}
		if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) {
			// 节点明确确认原任务不存在：留出原提交窗口后按结果未知收口，绝不重发克隆。
			if step.TaskID != "" || !s.now().Before(op.UpdatedAt.Add(time.Minute)) {
				result.TerminalUnknown = true
			}
		}
	}
	return s.applyClonePolled(ctx, op, i, result)
}

func (s *Service) applyClonePolled(ctx context.Context, before operationRecord, i int, result instancewire.TaskResult) error {
	defer s.lock(before.InstanceID)()
	op, err := s.readOperation(ctx, before.ID)
	if err != nil {
		return err
	}
	if op.Frozen || !opLive(op.Status) || nextStep(op) != i || op.Steps[i] != before.Steps[i] {
		return nil
	}
	// 回执按 requestId 找到的任务编号立即落库，断线恢复后取消入口才可用。
	if result.TaskID != "" && op.Steps[i].TaskID == "" {
		op.Steps[i].TaskID = result.TaskID
		op.UpdatedAt = s.now().UTC()
		b, err := json.Marshal(op)
		if err != nil {
			return err
		}
		if err := s.db.WriteInstanceOperation(ctx, op.ID, op.storageNode(), op.InstanceID, op.Status, b, false); err != nil {
			return err
		}
	}
	switch {
	case result.Cancelled:
		if op.Steps[i].Action == instancewire.CloneImportSubmit {
			return s.cancelClone(ctx, &op, i, "目标节点确认已取消传输或解包并清理临时文件；未创建新实例，预留端口已释放，可重新检测后克隆")
		}
		return s.cancelClone(ctx, &op, i, "已按请求取消：节点确认原复制任务已取消；未创建新实例，源实例恢复空闲")
	case result.State == "running":
		msg := "正在核对原克隆任务"
		stage := "正在复制目录"
		switch op.Steps[i].Action {
		case instancewire.CloneExportSubmit:
			stage = "源节点正在打包 TAR"
			msg = stage
		case instancewire.CloneImportSubmit:
			stage = "目标节点正在接收、校验或解包 TAR"
			msg = stage
		}
		if p := result.Progress; p != nil && (p.GetPhase() != "" || p.GetTotalBytes() > 0) {
			msg = stage
			if p.GetPhase() != "" {
				msg += "：" + p.GetPhase()
			}
			if p.GetTotalBytes() > 0 {
				msg += fmt.Sprintf("，已传输 %d / %d 字节", p.GetBytesTransferred(), p.GetTotalBytes())
			}
		}
		return s.setStepState(ctx, &op, i, opRunning, msg)
	case result.State == "succeeded":
		if op.Steps[i].Action == instancewire.CloneExportSubmit {
			if err := applyCloneArchive(&op, result.Result); err != nil {
				return s.setStepState(ctx, &op, i, opReview, "源节点 TAR 打包回执无法核实；请查询原操作，不会重新打包")
			}
			return s.confirmStep(ctx, &op, i, "已核实源节点 TAR 包的大小和摘要，等待传输到目标节点")
		}
		verified, err := s.applyCloneReceipt(ctx, &op, i, result.Result)
		if err != nil {
			return err
		}
		// 回执未通过核对已转待核查；立即停止，绝不推进步骤 2 或释放端口。
		if !verified {
			return nil
		}
		if err := s.confirmStep(ctx, &op, i, "已核实目录克隆回执与新目录绑定"); err != nil {
			return err
		}
		return s.dispatchCloneStep(ctx, &op, i+1)
	case result.State == "failed":
		reason := result.Message
		if reason == "" {
			reason = "节点报告原克隆任务失败"
		}
		if op.Steps[i].Action == instancewire.CloneImportSubmit {
			return s.failClone(ctx, &op, i, "目标节点传输或解包失败："+reason+"；临时文件已清理，未创建实例，预留端口已释放。恢复后可重新检测并克隆")
		}
		if op.Steps[i].Action == instancewire.CloneExportSubmit {
			return s.failClone(ctx, &op, i, "源节点 TAR 打包失败："+reason+"；尚未传输或创建目标实例，预留端口已释放")
		}
		return s.failClone(ctx, &op, i, "目录复制未完成："+reason+"；未创建新实例，预留端口已释放")
	default:
		if result.TerminalUnknown {
			return s.setStepState(ctx, &op, i, opReview, "节点确认原克隆任务不存在或结果未知；请按原提交编号核查节点，不会重发克隆")
		}
		return s.setStepState(ctx, &op, i, opReview, "未取得克隆任务确定回执；继续按原编号核对，不会重发")
	}
}

// applyCloneReceipt 核对克隆回执并把目标绑定与改写后的完整配置写入操作。
// 返回值区分「回执未通过核对」（已落库待核查）与持久化错误，调用方据此前行或停止。
func (s *Service) applyCloneReceipt(ctx context.Context, op *operationRecord, i int, out map[string]any) (bool, error) {
	if op.ClonePlan == nil || op.CatalogRecord == nil {
		return false, s.setStepState(ctx, op, i, opReview, "克隆意图数据缺失；请按原提交编号核查节点，不会重发")
	}
	nr := *op.CatalogRecord
	c, err := s.wire.Capabilities(ctx, nr.NodeID)
	if err != nil {
		return false, err
	}
	plan := op.ClonePlan
	if op.Steps[i].Action == instancewire.CloneImportSubmit && !instancewire.MatchesDirectoryNode(op.NodeID, str(out, "sourceNodeId")) {
		return false, s.setStepState(ctx, op, i, opReview, "解包回执的源节点身份不符；请查询原操作，不会重新传输")
	}
	binding, canonical, err := validateCloneReceipt(nr.NodeID, c.OS, plan.TargetPath, plan.TargetView, c.DirectoryGeneration, out)
	if err != nil {
		return false, s.setStepState(ctx, op, i, opReview, "克隆回执身份或目标绑定不完整；请按原提交编号核查节点，不会重发："+err.Error())
	}
	if op.Steps[i].Action == instancewire.CloneImportSubmit && (catalogPathKey(c.OS, canonical) != catalogPathKey(c.OS, plan.TargetHost) || c.DirectoryGeneration != plan.TargetGeneration) {
		return false, s.setStepState(ctx, op, i, opReview, "解包回执的宿主目录或授权代次已变化；未创建实例，请查询原操作")
	}
	oldPath := plan.SourceWorkDir
	if plan.ExplicitConfig {
		oldPath = plan.TargetHost
	}
	plan.Config = cloneRewriteConfig(c.OS, nr.Mode, plan.Config, oldPath, canonical)
	// 最终配置在此刻才算定稿：把摘要写入新实例 Ports.Digest 并同步保存核对，
	// 详情页才能按同一摘要还原模板变量与自动映射。
	if nr.Ports != nil {
		saved := *nr.Ports
		digest, err := catalogConfigDigest(nr.Mode, plan.Config)
		if err != nil {
			return false, err
		}
		saved.Digest = digest
		nr.Ports = &saved
		op.PortSaveDigest = digest
	}
	nr.WorkDir = canonical
	nr.FileWorkProof, _ = binding["proof"].(map[string]any)
	dir := Directory{Path: canonical, Binding: binding, Owned: true}
	nr.Directories = []Directory{dir}
	if plan.ExplicitConfig {
		_, nr.Directories = catalogReferences(c.OS, plan.Config, &dir)
	}
	op.CatalogRecord = &nr
	op.UpdatedAt = s.now().UTC()
	b, err := json.Marshal(op)
	if err != nil {
		return false, err
	}
	if err := s.db.WriteInstanceOperation(ctx, op.ID, op.storageNode(), op.InstanceID, op.Status, b, false); err != nil {
		return false, err
	}
	s.syncOperationTask(ctx, *op)
	return true, nil
}

// cloneRewriteConfig 把源工作目录前缀精确改写为新克隆目录；独立于源目录之外的外部挂载保持不变。
func cloneRewriteConfig(osName, mode string, config map[string]any, source, canonical string) map[string]any {
	cfg := maps.Clone(config)
	if mode != "docker" {
		cfg["cwd"] = canonical
		return cfg
	}
	raw, ok := cfg["mounts"].([]any)
	if !ok {
		return cfg
	}
	sourceKey := strings.TrimRight(catalogPathKey(osName, source), "/")
	prefix := sourceKey + "/"
	mounts := make([]any, len(raw))
	for i, item := range raw {
		m, ok := item.(map[string]any)
		if !ok {
			mounts[i] = item
			continue
		}
		m = maps.Clone(m)
		if key := catalogPathKey(osName, str(m, "source")); key != "" {
			switch {
			case key == sourceKey:
				m["source"] = canonical
			case strings.HasPrefix(key, prefix):
				m["source"] = strings.TrimRight(canonical, "/") + key[len(sourceKey):]
			}
		}
		mounts[i] = m
	}
	cfg["mounts"] = mounts
	return cfg
}

// validateCloneReceipt 复用 catalogBound 的严格口径核对克隆回执的目标绑定：
// 节点身份、宿主与文件路径必须都是有效绝对路径、授权代次与当前核实一致、
// 对象身份与原请求视角下的目标路径缺一不可；canRemove 只要求是布尔值，
// false 时同样落库（无创建时间的文件系统合法返回 false），清理权由后续删除路径判定。
// 任何核对不通过都返回错误，由调用方立即转入待核查并保留端口，绝不进入后续步骤。
func validateCloneReceipt(node, osName, targetPath, targetView, generation string, out map[string]any) (map[string]any, string, error) {
	if !instancewire.MatchesDirectoryNode(node, str(out, "nodeId")) {
		return nil, "", errors.New("回执的节点身份不符")
	}
	target, _ := out["target"].(map[string]any)
	if target == nil {
		return nil, "", errors.New("回执缺少目标目录绑定")
	}
	bound, err := catalogBound(node, osName, generation, targetPath, targetView,
		map[string]any{"nodeId": str(out, "nodeId"), "binding": target}, true)
	if err != nil {
		return nil, "", err
	}
	canonical := str(out, "canonicalHostPath")
	if catalogPathKey(osName, canonical) != catalogPathKey(osName, bound.Path) {
		return nil, "", errors.New("canonicalHostPath 与目标宿主路径不符")
	}
	return target, canonical, nil
}

// applyCloneCallReply 处理步骤 2/3 的同步回执。
func (s *Service) applyCloneCallReply(ctx context.Context, op *operationRecord, i int, out map[string]any) error {
	nr := *op.CatalogRecord
	if op.Steps[i].Action == cloneSaveAction {
		snap, err := instancewire.DecodeSnapshot(nr.Provider, out)
		if err != nil || snap.Mode != nr.Mode || snap.Name != nr.Name || !stoppedState(snap.State) || snap.RunID != "" {
			return s.setStepState(ctx, op, i, opReview, "实例保存回执未能核实，克隆目录保留；请核查原请求，不要重发")
		}
		existing, err := s.lookup(ctx, nr.NodeID, nr.Provider, snap.ID)
		switch {
		case err == nil && existing.ID != nr.ID:
			return s.setStepState(ctx, op, i, opReview, "节点返回的实例编号已被其他面板实例使用；请核查原请求，不要重发")
		case err != nil && !errors.Is(err, ErrNotFound):
			return err
		}
		if op.PortSaveDigest != "" {
			if digest, e := catalogConfigDigest(snap.Mode, snap.Config); e != nil || digest != op.PortSaveDigest {
				return s.setStepState(ctx, op, i, opReview, "实例保存回执的完整配置未能核实；请核查原请求，不要重发")
			}
		}
		// 回执状态先并入 CatalogRecord 再落库：崩溃恢复只凭持久化记录即可补发布，不重发保存。
		nr.RemoteID = snap.ID
		nr.Revision = snap.Revision
		nr.State, nr.RunID, nr.RunMode = snap.State, snap.RunID, snap.RunMode
		op.CatalogRecord = &nr
		persist, cancel := operationPersist(ctx)
		defer cancel()
		if err := s.writeOperation(persist, op, false); err != nil {
			return err
		}
		if err := s.clonePublish(persist, op, nr); err != nil {
			return s.setStepState(persist, op, i, opReview, "节点已确认保存；面板关联尚未核实，请查询原操作")
		}
		if err := s.confirmStep(persist, op, i, "已核实新实例定义并完成面板关联"); err != nil {
			return err
		}
		if !cloneNextEvents(*op) {
			return s.endClone(persist, op, opCompleted, "实例克隆完成；新实例保持停止，未复制成员分配、到期策略或计划任务")
		}
		// 事件策略改由调度循环在节点目录锁外推进：步骤 3 要按编号升序同时取源与新实例锁，
		// 与删除新实例（新实例锁 → 目录锁）和批删预览（升序加锁）保持同一顺序，避免互相等待。
		return nil
	}
	// 步骤 3：核对回执归属后在持锁的全新快照上递增面板记录版本并收尾；
	// 绝不用派发前的旧快照整行覆盖并发保存的分配或字段。
	published, err := s.load(ctx, op.ClonedInstanceID)
	if err != nil {
		return s.endClone(ctx, op, opCompleted, "实例已克隆成功，但新实例记录暂时无法读取；事件策略可在新实例事件设置中手动保存")
	}
	if _, _, err := decodeEvents(published, out); err != nil {
		return s.setStepState(ctx, op, i, opReview, "事件策略回执与目标实例不符；请在新实例事件设置中核对")
	}
	published.Version++
	if err := s.update(ctx, published); err != nil {
		return err
	}
	op.CatalogRecord = &published
	if err := s.confirmStep(ctx, op, i, "已核实事件策略写入新实例"); err != nil {
		return err
	}
	return s.endClone(ctx, op, opCompleted, "实例克隆完成；事件策略已同步，新实例保持停止")
}

// clonePublish 在事务中写入新实例记录并把预占端口发布为归属新实例的分配。
func (s *Service) clonePublish(ctx context.Context, op *operationRecord, nr Record) error {
	nr.ObservedAt = new(s.now().UTC())
	op.CatalogRecord = &nr
	op.ClonedInstanceID = nr.ID
	op.ClonedVersion = nr.Version
	b, err := json.Marshal(nr)
	if err != nil {
		return err
	}
	var library *store.CloneSaveLibrary
	if op.ClonePlan != nil {
		library = op.ClonePlan.SaveLibrary
	}
	if op.PortsTracked && nr.Ports != nil {
		return s.db.PublishCloneCatalogPorts(ctx, op.ID, op.InstanceID, portTarget(nr), b, nr.Ports.Assignments, op.PortBindings, library)
	}
	return s.db.PublishInstanceOperation(ctx, op.ID, op.InstanceID, nr.ID, nr.NodeID, nr.Provider, nr.RemoteID, b, library)
}

// failClone 收口失败的克隆：释放未入库的预占端口，保留克隆目录，不创建新实例。
func (s *Service) failClone(ctx context.Context, op *operationRecord, i int, message string) error {
	op.Steps[i].Status = opFailed
	return s.endClone(ctx, op, opFailed, message)
}

func (s *Service) cancelClone(ctx context.Context, op *operationRecord, i int, message string) error {
	op.Steps[i].Status = opFailed
	op.CancelRequested = false
	return s.endClone(ctx, op, opFailed, message)
}

// endClone 持久收尾克隆操作；端口跟踪的操作在同一事务里释放或收口预占。
func (s *Service) endClone(ctx context.Context, op *operationRecord, status, message string) error {
	op.Status, op.Message = status, message
	op.UpdatedAt = s.now().UTC()
	b, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if op.PortsTracked {
		if err := s.db.EndCatalogPorts(ctx, op.ID, op.storageNode(), op.InstanceID, status, b); err != nil {
			return err
		}
	} else if err := s.writeOperation(ctx, op, false); err != nil {
		return err
	}
	s.syncOperationTask(ctx, *op)
	s.operationAudit(ctx, op, true)
	s.changed()
	return nil
}

// CancelCloneOperation 对仍在目录复制阶段的克隆发送协作取消；进入发布后不可取消。
func (s *Service) CancelCloneOperation(ctx context.Context, a Actor, opID string) (OperationView, error) {
	if err := a.check(true); err != nil {
		return OperationView{}, err
	}
	op, err := s.readOperation(ctx, opID)
	if err != nil {
		return OperationView{}, err
	}
	if op.Action != "clone" {
		return OperationView{}, fmt.Errorf("%w：只有克隆操作支持协作取消", ErrConflict)
	}
	defer s.lock(op.InstanceID)()
	op, err = s.readOperation(ctx, opID)
	if err != nil {
		return OperationView{}, err
	}
	if !op.cloneCanCancel() {
		if !opLive(op.Status) {
			return OperationView{}, fmt.Errorf("%w：该克隆操作已经结束，无需取消", ErrConflict)
		}
		return OperationView{}, fmt.Errorf("%w：克隆已进入发布或尚未取得节点任务编号，不能协作取消；请继续查询原操作", ErrConflict)
	}
	i := nextStep(op)
	step := op.Steps[i]
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	result, err := s.wire.CancelTask(call, op.cloneStepNode(i), instancewire.Files, step.Action, step.RequestID, step.TaskID)
	if err != nil {
		return OperationView{}, err
	}
	op.CancelRequested = true
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if result.Cancelled {
		message := "已按请求取消：节点确认原复制任务已取消；未创建新实例，源实例恢复空闲"
		if step.Action == instancewire.CloneImportSubmit {
			message = "目标节点确认已取消传输或解包并清理临时文件；未创建新实例，预留端口已释放，可重新检测后克隆"
		}
		if err := s.cancelClone(persist, &op, i, message); err != nil {
			return OperationView{}, err
		}
	} else if err := s.writeOperation(persist, &op, false); err != nil {
		return OperationView{}, err
	} else {
		s.syncOperationTask(persist, op)
	}
	fresh, err := s.readOperation(persist, opID)
	if err != nil {
		return OperationView{}, err
	}
	return fresh.view(a), nil
}
