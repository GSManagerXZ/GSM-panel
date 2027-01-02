package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	templateEmpty         = "createEmptyInstanceTemplate"
	templateClone         = "cloneInstanceToTemplate"
	templateInstantiate   = "createInstanceFromTemplate"
	templateUpdatePreview = "previewInstanceTemplateMaintenance"
	templateUpdate        = "updateInstanceFromTemplate"
	templateReinstall     = "reinstallInstanceFromTemplate"
	templateDelete        = "deleteInstanceTemplate"
	templateCreateDir     = "file.createBoundDirectory"
	templateSyncSubmit    = "file.syncBoundDirectory.submit"
	templateSyncRecheck   = "file.syncBoundDirectory.recheck"
)

type TemplateCreateInstanceInput struct {
	CreateInput
	TemplateVersion int64 `json:"templateVersion"`
}

type templateOperation struct {
	Registration, OS, Generation string
	TemplateVersion              int64
	Name, Description            string
	Source                       TemplateSource
	Spec                         *TemplateSpec
	Root, From, To               Directory
	RunID                        string
	Scope                        [32]byte
	BackupScope                  string
	Config                       map[string]any
	Steam                        *templateSteamPlan `json:",omitempty"`
}

func templateOperationLabel(action string) string {
	switch action {
	case templateEmpty:
		return "创建空模板"
	case templateClone:
		return "克隆实例为模板"
	case templateInstantiate:
		return "从模板创建实例"
	case templateUpdatePreview:
		return "预览模板更新影响"
	case templateUpdate:
		return "按模板更新实例"
	case templateReinstall:
		return "按模板重装实例"
	case templateDelete:
		return "删除实例模板"
	case templateSteamUpdate:
		return "更新模板的 Steam 游戏"
	default:
		return ""
	}
}

func (s *Service) templateOp(ctx context.Context, a Actor, id, target, action string, input any) (OperationView, string, error) {
	if err := a.check(true); err != nil {
		return OperationView{}, "", err
	}
	if !catalogRemoteID(id) {
		return OperationView{}, "", catalogInvalid("请提交固定的原请求 UUID")
	}
	raw, err := json.Marshal([]any{target, action, input})
	if err != nil {
		return OperationView{}, "", catalogInvalid("模板操作参数无法编码")
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	op, err := s.readOperation(ctx, id)
	if errors.Is(err, ErrNotFound) {
		return OperationView{}, digest, nil
	}
	if err != nil {
		return OperationView{}, "", err
	}
	if op.ActorID != a.User.ID || op.Action != action || op.PayloadDigest != digest || action == templateUpdatePreview && op.SessionID != a.SessionID {
		return OperationView{}, "", ErrConflict
	}
	return op.view(a), "", nil
}

func (s *Service) newTemplateOperation(a Actor, r Record, n store.Node, c instancewire.Caps, id, template, action, digest string) operationRecord {
	r.NodeID, r.NodeName = n.ID, n.Name
	op := s.newOperation(a, r, action, false)
	op.ID, op.TemplateID, op.PayloadDigest = id, template, digest
	op.TemplatePlan = &templateOperation{Registration: n.Registration, OS: c.OS, Generation: c.DirectoryGeneration}
	return op
}

func (op *operationRecord) templateOperationRow() store.InstanceTemplateOperationRow {
	return store.InstanceTemplateOperationRow{ID: op.ID, NodeID: op.NodeID, Registration: op.TemplatePlan.Registration, InstanceID: op.InstanceID,
		TemplateID: op.TemplateID, TemplateVersion: op.TemplatePlan.TemplateVersion, Delete: op.Action == templateDelete}
}

func (s *Service) acceptTemplateOperation(ctx context.Context, a Actor, op *operationRecord, c instancewire.Caps, promote bool, previewID string) (OperationView, error) {
	if err := a.check(true); err != nil {
		return OperationView{}, err
	}
	op.UpdatedAt = s.now().UTC()
	var target store.PortTarget
	var preset string
	if op.CatalogRecord != nil {
		target, preset = portTarget(*op.CatalogRecord), op.CatalogRecord.GamePresetID
	}
	row := op.templateOperationRow()
	row.Promote, row.ConsumePreview = promote, previewID
	err := s.db.ReserveInstanceTemplateOperation(ctx, row, target, preset, func(p store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		var claims []ports.Assignment
		if r := op.CatalogRecord; r != nil {
			plan, err := ports.Build(op.TemplatePlan.Config, p.Pool, p.Blocked(target), ports.Saved{}, nil)
			if err != nil {
				return nil, nil, portError(err)
			}
			cfg, err := catalogCommandForAgent(r.Mode, plan.Config)
			if err != nil {
				return nil, nil, err
			}
			cfg = templateRelocate(c.OS, op.TemplatePlan.From.Path, op.TemplatePlan.To.Path, cfg)
			if err := instancewire.ValidateConfig(r.Mode, cfg, c); err != nil {
				return nil, nil, catalogInvalid(err.Error())
			}
			// 池外的显式宿主端口也不能撞到其他实例，不能靠自动换端口掩盖冲突。
			blocked := p.Blocked(target)
			bindings := ports.DockerBindings(cfg)
			for port, mask := range bindings {
				if blocked[port] {
					return nil, nil, portError(ports.Conflict("宿主端口 %d 已被其他实例占用或待核查，请修改后重试", port))
				}
				if !slices.ContainsFunc(plan.Assignments, func(a ports.Assignment) bool { return a.Port == port }) {
					plan.Assignments = append(plan.Assignments, ports.Assignment{Port: port, Protocols: mask.Names()})
				}
			}
			slices.SortFunc(plan.Assignments, func(a, b ports.Assignment) int { return a.Port - b.Port })
			plan.Saved.Assignments = plan.Assignments
			if command := plan.Saved.Template; command != nil {
				relocated := templateRelocateCommand(c.OS, r.Mode, op.TemplatePlan.From.Path, op.TemplatePlan.To.Path, *command)
				plan.Saved.Template = &relocated
			}
			op.TemplatePlan.Config, r.Ports, op.PortBindings = cfg, &plan.Saved, bindings
			claims = plan.Assignments
		}
		data, err := json.Marshal(op)
		return data, claims, err
	})
	if err != nil {
		return OperationView{}, templateServiceError(err)
	}
	s.syncOperationTask(ctx, *op)
	s.changed()
	return op.view(a), nil
}

func (s *Service) CreateEmptyInstanceTemplate(ctx context.Context, a Actor, node string, in TemplateNewInput) (OperationView, error) {
	defer s.cloneReqLock(in.RequestID)()
	v, digest, err := s.templateOp(ctx, a, in.RequestID, node, templateEmpty, in)
	if err != nil || digest == "" {
		return v, err
	}
	name, desc, err := templateLabels(in.Name, in.Description)
	if err != nil {
		return OperationView{}, err
	}
	defer s.lock(templateLockKey(in.RequestID))()
	defer s.lock("dirs:" + node)()
	n, c, root, target, err := s.templateTargetPlan(ctx, a, node, in.RequestID, "")
	if err != nil {
		return OperationView{}, err
	}
	op := s.newTemplateOperation(a, Record{Name: name}, n, c, in.RequestID, in.RequestID, templateEmpty, digest)
	op.TemplatePlan.Root, op.TemplatePlan.To = root, Directory{Path: target}
	op.TemplatePlan.Name, op.TemplatePlan.Description, op.TemplatePlan.Source = name, desc, TemplateSource{Kind: "empty"}
	addStep(&op, templateCreateDir, target)
	return s.acceptTemplateOperation(ctx, a, &op, c, false, "")
}

func (s *Service) planCloneInstanceToTemplate(ctx context.Context, a Actor, queued operationRecord, in TemplateNewInput) error {
	instance := queued.InstanceID
	defer s.lock(instance)()
	defer s.lock(templateLockKey(in.RequestID))()
	r, err := s.authorized(ctx, a, instance, true)
	if err != nil {
		return err
	}
	if r.NodeID != queued.NodeID || r.Version != queued.Version || r.RemoteID != queued.RemoteID {
		return catalogInvalid("原实例配置或节点已变化，请重新核对后克隆")
	}
	defer s.lock("dirs:" + r.NodeID)()
	if err := s.templateInstanceIdle(ctx, r.ID); err != nil {
		return err
	}
	n, c, root, target, err := s.templateTargetPlan(ctx, a, r.NodeID, in.RequestID, queued.TemplateRequest.Registration)
	if err != nil {
		return err
	}
	w := s.deploymentWire(n.Registration)
	if err := templateCapability(ctx, w, n.ID, c, false); err != nil {
		return err
	}
	p, from, err := s.templateStoppedDirectory(ctx, w, r, c, false)
	if err != nil {
		return err
	}
	if err := s.rejectTemplateDirectories(ctx, n.ID, c.OS, []Directory{from}); err != nil {
		return err
	}
	config, err := cloneConfigTemplate(r, p.Config, false)
	if err != nil {
		return err
	}
	spec := templateSpecFromConfig(p.Mode, r.GamePresetID, r.StopInput, from.Path, c.OS, config)
	spec.Config = templateRelocate(c.OS, from.Path, target, spec.Config)
	if command, ok := spec.Config["startCommand"].(string); ok {
		spec.Config["startCommand"] = templateRelocateCommand(c.OS, p.Mode, from.Path, target, command)
	}
	op := s.newTemplateOperation(a, r, n, c, in.RequestID, in.RequestID, templateClone, queued.PayloadDigest)
	op.CreatedAt = queued.CreatedAt
	op.RemoteRevision = p.Revision
	plan := op.TemplatePlan
	plan.Scope, plan.RunID, plan.Root, plan.From, plan.To = snapshotScope(p), p.RunID, root, from, Directory{Path: target}
	plan.Name, plan.Description, plan.Spec = in.Name, in.Description, &spec
	plan.Source = TemplateSource{Kind: "clone", Label: r.Name}
	addStep(&op, instancewire.CloneDirectorySubmit, target)
	_, err = s.acceptTemplateOperation(ctx, a, &op, c, true, "")
	return err
}

func (s *Service) templateStoppedDirectory(ctx context.Context, w Gateway, r Record, c instancewire.Caps, destructive bool) (instancewire.Snapshot, Directory, error) {
	p, err := w.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
	if err != nil {
		return p, Directory{}, err
	}
	if r.Deleting || r.RemoteID == "" || p.ID != r.RemoteID || !stoppedState(p.State) || !validSnapshotDirectoryData(p) || !fileWorkDirMatches(r, c.OS, p.Config) || !c.DirectoryBinding {
		return p, Directory{}, fmt.Errorf("%w：请先停止实例，并核实其原工作目录、挂载及文件授权", ErrConflict)
	}
	d, err := templateResolveBound(ctx, w, r.NodeID, c, r.WorkDir)
	if err != nil {
		return p, d, err
	}
	if proof, _ := cloneSourceProof(r, c.OS); proof == nil || !reflectProof(proof, d.Binding["proof"]) {
		return p, d, fmt.Errorf("%w：实例原工作目录证明缺失或已变化；请先核对并保存现有工作目录", ErrConflict)
	}
	for i := len(r.Directories) - 1; i >= 0; i-- {
		previous := r.Directories[i]
		proof, _ := previous.Binding["proof"].(map[string]any)
		if catalogPathKey(c.OS, previous.Path) == catalogPathKey(c.OS, d.Path) && reflectProof(proof, d.Binding["proof"]) {
			if str(previous.Binding, "generation") != c.DirectoryGeneration {
				return p, d, fmt.Errorf("%w：实例工作目录的原文件授权代次已改变，请先核对并重新保存工作目录", ErrConflict)
			}
			break
		}
	}
	if destructive {
		if r.Provider == instancewire.Docker {
			for _, ref := range snapshotDirectories(p) {
				if catalogPathKey(c.OS, d.Path) != catalogPathKey(c.OS, ref.Path) && catalogOverlap(c.OS, d.Path, ref.Path) {
					return p, d, catalogInvalid("实例有与工作目录重叠的独立挂载；不能清空或覆盖该挂载")
				}
			}
		}
		if err := s.templateExclusive(ctx, w, r, d, c); err != nil {
			return p, d, err
		}
	}
	return p, d, nil
}

func reflectProof(expected map[string]any, value any) bool {
	actual, ok := value.(map[string]any)
	return ok && str(expected, "identity") != "" && str(expected, "identity") == str(actual, "identity") && str(expected, "birth") == str(actual, "birth")
}

func (s *Service) templateExclusive(ctx context.Context, w Gateway, owner Record, d Directory, c instancewire.Caps) error {
	refs, err := s.freshDirectoryReferencesFrom(ctx, w, owner, c)
	if err != nil {
		return err
	}
	for _, ref := range refs {
		if ref.Path == "" {
			continue
		}
		if catalogOverlap(c.OS, d.Path, ref.Path) || directoryShared(d, []Directory{ref}) {
			return catalogInvalid("选定目录与同节点其他实例的目录或挂载相互重叠")
		}
		if !catalogAbsolute(c.OS, ref.Path) {
			return catalogInvalid("同节点其他实例的目录或挂载无法核实，不能确认目录独占")
		}
		resolved, err := templateResolveBound(ctx, w, owner.NodeID, c, ref.Path)
		if err != nil {
			if status.Code(err) == codes.NotFound {
				continue
			}
			// 已在 Linux 文件授权之外的宿主挂载不属于本次节点文件操作。
			if c.OS == "linux" && status.Code(err) == codes.InvalidArgument && strings.HasSuffix(status.Convert(err).Message(), "宿主目录不在当前文件授权根内") {
				continue
			}
			return fmt.Errorf("核对同节点目录别名失败，不能确认所选目录独占：%w", err)
		}
		if catalogOverlap(c.OS, d.Path, resolved.Path) || directoryShared(d, []Directory{resolved}) {
			return catalogInvalid("选定目录和另一实例的目录别名指向同一对象或重叠范围")
		}
	}
	return nil
}

func (s *Service) templateInstanceIdle(ctx context.Context, id string) error {
	if err := s.ensureInstanceIdle(ctx, id); err != nil {
		return err
	}
	busy, err := s.db.SaveBusy(ctx, id)
	if err != nil {
		return err
	}
	if busy {
		return fmt.Errorf("%w：请先核对在途备份或存档任务", ErrConflict)
	}
	return s.templateFileIdle(ctx, id, "instance")
}

func (s *Service) templateFileIdle(ctx context.Context, id, kind string) error {
	busy, err := s.instanceTemplateFileBusy(ctx, id, kind)
	if busy && err == nil {
		err = fmt.Errorf("%w：请先结束正在进行的文件写入、传输或上传批次", ErrConflict)
	}
	return err
}

func (s *Service) planCreateInstanceFromTemplate(ctx context.Context, a Actor, queued operationRecord, in TemplateCreateInstanceInput) (OperationView, error) {
	node, template := queued.NodeID, queued.TemplateID
	defer s.lock(templateLockKey(template))()
	defer s.lock("dirs:" + node)()
	t, from, err := s.authorizeTemplateFiles(ctx, a, node, template, true)
	if err != nil {
		return OperationView{}, err
	}
	if t.Version != in.TemplateVersion {
		return OperationView{}, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	d, err := decodeTemplateData(t)
	if err != nil || d.Spec == nil {
		return OperationView{}, catalogInvalid("模板尚未配置有效的运行规格，请先保存模板规格")
	}
	if err := s.templateFileIdle(ctx, template, "template"); err != nil {
		return OperationView{}, err
	}
	n, err := s.db.Node(ctx, node)
	if err != nil || n.Registration != t.Registration || n.Registration != queued.TemplateRequest.Registration {
		return OperationView{}, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	w := s.deploymentWire(n.Registration)
	c, err := w.Capabilities(ctx, node)
	if err != nil {
		return OperationView{}, err
	}
	if err := templateVerifyBound(ctx, w, node, c, from); err != nil {
		return OperationView{}, err
	}
	if err := templateCapability(ctx, w, node, c, false); err != nil {
		return OperationView{}, err
	}
	if support, ok := c.ByMode[in.Mode]; !ok || catalogProvider(in.Mode) == "" || catalogString(in.Config, "mode") != in.Mode {
		return OperationView{}, catalogInvalid("所选运行方式无效或节点当前不支持")
	} else if err := validateCatalogStopInput(in.Mode, support, in.StopInput, false); err != nil {
		return OperationView{}, err
	}
	if !c.SupportsCreateID(catalogProvider(in.Mode)) {
		return OperationView{}, catalogInvalid("节点运行插件不支持保存后按原实例编号查证，请更新对应的运行插件")
	}
	if err := s.checkPresetBinding(ctx, in.GamePresetID); err != nil {
		return OperationView{}, err
	}
	if err := s.validateEnvironmentChange(ctx, node, in.Mode, c, in.Config, ""); err != nil {
		return OperationView{}, err
	}
	if in.Mode == "docker" {
		if err := validateTemplateImage(ctx, w, node, c, catalogString(in.Config, "image"), ""); err != nil {
			return OperationView{}, err
		}
		if err := s.observeNodeDockerPorts(ctx, a, n.ID); err != nil {
			return OperationView{}, err
		}
	}
	to, parent, err := s.templateNewInstancePath(ctx, a, n, c, in.CreateInput)
	if err != nil {
		return OperationView{}, err
	}
	cfg := templateRelocate(c.OS, from.Path, to, in.Config)
	cfg, err = catalogWithDirectory(c.OS, in.Mode, in.WorkDir, to, cfg)
	if err != nil {
		return OperationView{}, err
	}
	name, _, err := templateLabels(in.Name, "")
	if err != nil {
		return OperationView{}, err
	}
	r := Record{ID: operationID(), NodeID: n.ID, NodeName: n.Name, Provider: catalogProvider(in.Mode), Mode: in.Mode, Version: 1, Name: name,
		WorkDir: to, GamePresetID: in.GamePresetID, StopInput: in.StopInput, State: "stopped"}
	if source, err := s.originalTemplateSteam(ctx, t, d); err != nil {
		return OperationView{}, err
	} else if source != nil {
		r.MarketGameID, r.MarketGameName = source.MarketID, source.GameName
	}
	r, err = s.catalogPolicy(ctx, r, in.Assignment)
	if err != nil {
		return OperationView{}, err
	}
	if err := s.checkStorageQuotaTarget(ctx, r, r.Mode, in.StorageQuota); err != nil {
		return OperationView{}, err
	}
	if in.StorageQuota.Present {
		r.StorageQuotaMB = in.StorageQuota.MB
	}
	_, refs := catalogReferences(c.OS, cfg, &Directory{Path: to})
	if err := s.catalogDirectoryGuards(ctx, r, c.OS, refs); err != nil {
		return OperationView{}, err
	}
	if err := s.templateExclusive(ctx, w, r, Directory{Path: to}, c); err != nil {
		return OperationView{}, err
	}
	op := s.newTemplateOperation(a, r, n, c, in.RequestID, template, templateInstantiate, queued.PayloadDigest)
	op.CreatedAt = queued.CreatedAt
	op.CatalogRecord, op.GamePresetID = &r, r.GamePresetID
	op.RemoteID = operationID()
	op.TemplatePlan.Name, op.TemplatePlan.TemplateVersion, op.TemplatePlan.Root = t.Name, t.Version, parent
	op.TemplatePlan.From, op.TemplatePlan.To, op.TemplatePlan.Config = from, Directory{Path: to}, cfg
	addStep(&op, instancewire.CloneDirectorySubmit, to)
	addStep(&op, cloneSaveAction, name)
	return s.acceptTemplateOperation(ctx, a, &op, c, true, "")
}

func (s *Service) templateNewInstancePath(ctx context.Context, a Actor, n store.Node, c instancewire.Caps, in CreateInput) (string, Directory, error) {
	parent, child, ok := catalogSplit(c.OS, in.WorkDir)
	if !ok || child == "" || (in.DirectoryView != "" && in.DirectoryView != "host" && in.DirectoryView != "file") {
		return "", Directory{}, catalogInvalid("新工作目录须是节点现有目录下的单级子目录")
	}
	w := s.deploymentWire(n.Registration)
	d, err := resolveCatalogDirectory(ctx, w, a, n.ID, c, parent, in.DirectoryView, in.DirectoryGeneration, false)
	if err != nil || d.Binding == nil {
		if err == nil {
			err = catalogInvalid("新工作目录的父目录不在当前文件授权内")
		}
		return "", d, err
	}
	path := catalogJoin(c.OS, d.Path, child)
	if _, err := templateResolveBound(ctx, w, n.ID, c, path); status.Code(err) != codes.NotFound {
		if err == nil {
			err = catalogInvalid("目标工作目录已经存在；请选择尚未创建的新目录")
		}
		return "", d, err
	}
	return path, d, nil
}

func templateCapability(ctx context.Context, w Gateway, node string, c instancewire.Caps, sync bool) error {
	if !sync && c.CloneDirectoryProblem() != "" {
		return catalogInvalid(c.CloneDirectoryProblem())
	}
	if !sync {
		return templateCloneProofCapability(ctx, w, node, c)
	}
	out, err := w.Call(ctx, node, instancewire.Files, templateDirectoryCapabilities, operationID(), map[string]any{})
	if err != nil {
		return err
	}
	if !instancewire.MatchesDirectoryNode(node, str(out, "nodeId")) || str(out, "generation") != c.DirectoryGeneration ||
		!countAtLeast(out, "syncBoundDirectoryVersion", 1) || !c.SupportsAction(instancewire.Files, templateSyncSubmit, false) ||
		!c.SupportsAction(instancewire.Files, "file.syncBoundDirectory", true) || !c.SupportsAction(instancewire.Files, templateSyncRecheck, false) {
		return catalogInvalid("节点文件管理组件不支持该模板操作；请通过统一入口更新文件管理插件，Linux 同批更新文件执行器")
	}
	return nil
}

func templateCloneProofCapability(ctx context.Context, w Gateway, node string, c instancewire.Caps) error {
	out, err := w.Call(ctx, node, instancewire.Files, templateDirectoryCapabilities, operationID(), map[string]any{})
	if err != nil {
		return err
	}
	if !instancewire.MatchesDirectoryNode(node, str(out, "nodeId")) || str(out, "generation") != c.DirectoryGeneration || !truth(out, "cloneRequireFiles") {
		return catalogInvalid("节点文件管理组件不支持带父目录证明的模板操作，请通过统一入口更新，Linux 同批更新文件执行器")
	}
	return nil
}
