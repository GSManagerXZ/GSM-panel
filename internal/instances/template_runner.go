package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Service) instanceTemplateWriteBusy(ctx context.Context, id string) (bool, error) {
	return s.db.InstanceTemplateWriteBusy(ctx, id)
}

func (s *Service) runTemplateOperations(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		wake := s.Changes()
		s.reconcileTemplateOperations(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-wake:
		}
	}
}

func (s *Service) reconcileTemplateOperations(ctx context.Context) {
	rows, err := s.db.InstanceTemplateOperations(ctx)
	if err != nil {
		s.lifecycleDiagnosticIf(ctx, "读取实例模板在途操作失败", err)
		return
	}
	for _, raw := range rows {
		if ctx.Err() != nil {
			return
		}
		var op operationRecord
		if err := json.Unmarshal(raw, &op); err != nil {
			s.lifecycleDiagnosticIf(ctx, "读取实例模板操作意图失败", err)
			continue
		}
		if op.TemplateRequest != nil {
			s.lifecycleDiagnosticIf(ctx, "预检实例模板原操作失败", s.advanceTemplateRequest(ctx, op.ID))
		} else if op.TemplatePlan != nil && !op.Frozen && (op.CleanupRetryAt == nil || !s.now().Before(*op.CleanupRetryAt)) {
			s.lifecycleDiagnosticIf(ctx, "核对实例模板原操作失败", s.advanceTemplateOperation(ctx, op))
		}
	}
}

func (s *Service) advanceTemplateOperation(ctx context.Context, old operationRecord) error {
	defer s.cloneReqLock(old.ID)()
	if old.InstanceID != "" {
		defer s.lock(old.InstanceID)()
	}
	defer s.lock(templateLockKey(old.TemplateID))()
	defer s.lock("dirs:" + old.NodeID)()
	op, err := s.readOperation(ctx, old.ID)
	if err != nil || !opLive(op.Status) || op.TemplatePlan == nil || op.Frozen {
		return err
	}
	plan := op.TemplatePlan
	n, err := s.db.Node(ctx, op.NodeID)
	if err != nil {
		return err
	}
	if n.Registration != plan.Registration {
		return fmt.Errorf("%w：节点登记已变化，不向新登记核对或派发原模板任务", ErrConflict)
	}
	i := nextStep(op)
	if i < 0 {
		return s.finishTemplateOperation(ctx, &op, opCompleted, templateSuccessMessage(op.Action), false)
	}
	w := s.deploymentWire(n.Registration)
	call, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	step := op.Steps[i]
	if step.Status != opPending {
		if step.Action == cloneSaveAction {
			return s.reconcileTemplateInstanceSave(call, w, &op, i)
		}
		if step.Action == templateCreateDir {
			return s.finishTemplateOperation(ctx, &op, opReview, "未核实原节点回执，已保留目录和占用；不要再次提交", true)
		}
		return s.pollTemplateStep(call, w, &op, i)
	}
	actor := s.templateOperationActor(ctx, op)
	if err := actor.check(true); err != nil {
		if errors.Is(err, store.ErrSessionNotFound) || errors.Is(err, ErrForbidden) {
			return s.finishTemplateOperation(ctx, &op, opFailed, "原会话或角色已失效；未派发当前步骤，已复制的目录保留", false)
		}
		return err
	}
	c, err := w.Capabilities(call, op.NodeID)
	if err != nil {
		return s.deferTemplateOperation(ctx, &op, "节点暂不可用，尚未派发；恢复后将重新核对原确认范围")
	}
	if c.OS != plan.OS || c.DirectoryGeneration != plan.Generation || !c.DirectoryBinding {
		return s.finishTemplateOperation(ctx, &op, opFailed, "节点平台或文件授权已变化；未派发当前步骤，已处理的目录保留", false)
	}
	input, err := s.templateStepInput(call, w, n, c, &op, i)
	if err != nil {
		if instancewire.NotDispatched(err) || status.Code(err) == codes.Unavailable || status.Code(err) == codes.DeadlineExceeded {
			return s.deferTemplateOperation(ctx, &op, "节点暂不可用，尚未派发；不会换号重发已受理步骤")
		}
		return s.finishTemplateOperation(ctx, &op, opFailed, "派发前核对失败，未派发当前步骤："+err.Error(), false)
	}
	if err := actor.check(true); err != nil {
		return s.finishTemplateOperation(ctx, &op, opFailed, "原会话无法核实，未派发当前步骤", false)
	}
	op.CleanupRetryAt = nil
	op.Status, op.Steps[i].Status, op.Message = opRunning, opRunning, "已登记派发意图，等待原节点回执"
	if err := s.writeOperation(ctx, &op, false); err != nil {
		return err
	}
	var out map[string]any
	if step.Action == templateCreateDir || step.Action == cloneSaveAction {
		plugin := instancewire.Files
		if step.Action == cloneSaveAction {
			plugin = op.CatalogRecord.Provider
		}
		out, err = w.Call(call, op.NodeID, plugin, step.Action, step.RequestID, input)
	} else if step.Action == templateSteamSubmit {
		op.Steps[i].TaskID, err = w.(steamSubmitter).SubmitSteam(call, op.NodeID, step.Action, step.RequestID, input)
		if err == nil && !catalogRemoteID(op.Steps[i].TaskID) {
			err = errors.New("节点没有返回合规的原 Steam 任务编号")
		}
	} else {
		op.Steps[i].TaskID, err = w.Submit(call, op.NodeID, instancewire.Files, step.Action, step.RequestID, input)
		if err == nil && !catalogRemoteID(op.Steps[i].TaskID) {
			err = errors.New("节点没有返回合规的原任务编号")
		}
	}
	persist, done := operationPersist(ctx)
	defer done()
	if err != nil {
		if instancewire.NotDispatched(err) {
			op.Steps[i].Status = opPending
			return s.deferTemplateOperation(persist, &op, "连接未派发当前步骤，恢复后重新核对")
		}
		if step.Action != templateCreateDir && step.Action != cloneSaveAction && instancewire.DefiniteRejection(err) {
			if step.Action == templateSteamSubmit {
				return s.finishTemplateOperation(persist, &op, opFailed, "节点拒绝受理 SteamCMD 更新，未执行该任务："+steamFailure("update", err.Error()), false)
			}
			return s.finishTemplateOperation(persist, &op, opFailed, "节点拒绝受理，未执行目录任务："+err.Error(), false)
		}
		return s.finishTemplateOperation(persist, &op, opReview, "节点回执未核实；保留目录与占用，按原操作号查证，不要重新提交", step.Action == templateCreateDir)
	}
	if step.Action == templateCreateDir || step.Action == cloneSaveAction {
		return s.applyTemplateReceipt(persist, &op, i, out)
	}
	op.Message = "节点已受理原任务，等待核对结果"
	return s.writeOperation(persist, &op, false)
}

func (s *Service) templateOperationActor(ctx context.Context, op operationRecord) Actor {
	a := Actor{User: store.User{ID: op.ActorID, Username: op.ActorName, Role: op.ActorRole}, SessionID: op.SessionID, IP: op.ActorIP, ViaMCP: op.ViaMCP}
	a.Recheck = func() error {
		if err := s.db.CheckInstanceSession(ctx, op.SessionID, op.ActorID); err != nil {
			return err
		}
		u, err := s.db.InstanceUser(ctx, op.ActorID)
		if err != nil {
			return err
		}
		if u.Role != "admin" {
			return ErrForbidden
		}
		return nil
	}
	return a
}

func (s *Service) deferTemplateOperation(ctx context.Context, op *operationRecord, message string) error {
	next := s.now().Add(8 * time.Second)
	op.CleanupRetryAt, op.Message = &next, message
	if i := nextStep(*op); i >= 0 && op.Steps[i].Status == opPending {
		op.Status = opPending
	}
	return s.writeOperation(ctx, op, false)
}

func templateSyncInput(op operationRecord) map[string]any {
	mode := "overlay"
	if op.Action == templateReinstall {
		mode = "replaceContents"
	}
	return map[string]any{"nodeId": op.NodeID, "source": op.TemplatePlan.From.Binding, "target": op.TemplatePlan.To.Binding, "mode": mode}
}

func (s *Service) templateStepInput(ctx context.Context, w Gateway, n store.Node, c instancewire.Caps, op *operationRecord, i int) (map[string]any, error) {
	p := op.TemplatePlan
	step := op.Steps[i]
	if p.TemplateVersion != 0 {
		t, _, err := s.readInstanceTemplate(ctx, n.ID, op.TemplateID)
		state := "ready"
		if op.Action == templateDelete {
			state = "deleting"
		}
		if err != nil || t.Version != p.TemplateVersion || t.Registration != n.Registration || t.Status != state {
			return nil, fmt.Errorf("%w：原模板身份、规格版本或忙状态已变化", ErrConflict)
		}
	}
	for _, d := range []Directory{p.Root, p.From, p.To} {
		if d.Binding != nil {
			if err := templateVerifyBound(ctx, w, n.ID, c, d); err != nil {
				return nil, err
			}
		}
	}
	if op.Action == templateClone || op.Action == templateUpdate || op.Action == templateReinstall {
		r, err := s.load(ctx, op.InstanceID)
		if err != nil {
			return nil, err
		}
		if r.NodeID != n.ID || r.Version != op.Version || r.Provider != op.Provider || r.RemoteID != op.RemoteID {
			return nil, fmt.Errorf("%w：原实例身份或面板版本已变化", ErrConflict)
		}
		snap, _, err := s.templateStoppedDirectory(ctx, w, r, c, op.Action != templateClone)
		if err != nil {
			return nil, err
		}
		if p.RunID != snap.RunID || op.RemoteRevision != snap.Revision || p.Scope != snapshotScope(snap) {
			return nil, fmt.Errorf("%w：实例运行代次、配置或目录范围在确认后变化", ErrConflict)
		}
		instanceDir := p.To
		if op.Action == templateClone {
			instanceDir = p.From
		}
		if err := s.RevokeTargetFileTickets(ctx, r.ID, "instance", (fileScope{binding: instanceDir.Binding}).version(r.ID)); err != nil {
			return nil, fmt.Errorf("撤销实例旧文件票据失败：%w", err)
		}
	}
	if p.TemplateVersion > 0 {
		templateDir := p.From
		if op.Action == templateDelete {
			templateDir = p.To
		}
		if err := s.RevokeTargetFileTickets(ctx, op.TemplateID, "template", FileScopeVersion("template", n.ID, op.TemplateID, templateDir.Binding)); err != nil {
			return nil, fmt.Errorf("撤销模板旧文件票据失败：%w", err)
		}
	}
	switch step.Action {
	case templateSteamSubmit:
		if _, ok := w.(steamSubmitter); !ok {
			return nil, catalogInvalid("当前节点连接不支持 Steam 持久任务提交")
		}
		return s.templateSteamPayload(ctx, w, s.templateOperationActor(ctx, *op), op)
	case templateCreateDir:
		if err := templateCloneProofCapability(ctx, w, n.ID, c); err != nil {
			return nil, err
		}
		if err := s.templateExclusive(ctx, w, Record{NodeID: n.ID}, p.To, c); err != nil {
			return nil, err
		}
		return templateCreateBoundInput(p.To.Path, p.Root), nil
	case instancewire.CloneDirectorySubmit:
		if err := templateCapability(ctx, w, n.ID, c, false); err != nil {
			return nil, err
		}
		owner := Record{NodeID: n.ID}
		if op.CatalogRecord != nil {
			owner = *op.CatalogRecord
		}
		if err := s.templateExclusive(ctx, w, owner, p.To, c); err != nil {
			return nil, err
		}
		payload := map[string]any{"nodeId": n.ID, "source": p.From.Path, "sourceView": "host", "target": p.To.Path, "targetView": "host", "generation": p.Generation,
			"expectedSourceProof": p.From.Binding["proof"], "expectedTargetParentProof": p.Root.Binding["proof"],
			"excludeTopLevel": []any{directoryBackupRoot, cloneExcludeTopLevel}}
		if op.Action == templateInstantiate {
			payload["requireFiles"] = true
		}
		return payload, nil
	case cloneSaveAction:
		r := op.CatalogRecord
		if r == nil || p.To.Binding == nil || p.Config == nil || r.ID != op.InstanceID || !c.SupportsCreateID(r.Provider) || !catalogRemoteID(op.RemoteID) {
			return nil, ErrConflict
		}
		if _, err := s.catalogPolicy(ctx, Record{}, AssignmentInput{MemberIDs: r.MemberIDs, ExpiresAt: r.ExpiresAt, AutoDelete: r.AutoDelete, DeleteAfterDays: r.DeleteAfterDays}); err != nil {
			return nil, err
		}
		if r.Mode == "docker" {
			if err := validateTemplateImage(ctx, w, n.ID, c, catalogString(p.Config, "image"), ""); err != nil {
				return nil, fmt.Errorf("%w；已复制的目录保留", err)
			}
		}
		if err := s.validateEnvironmentChange(ctx, n.ID, r.Mode, c, p.Config, ""); err != nil {
			return nil, err
		}
		if err := instancewire.ValidateConfig(r.Mode, p.Config, c); err != nil {
			return nil, err
		}
		_, refs := catalogReferences(c.OS, p.Config, &p.To)
		if err := s.catalogDirectoryGuards(ctx, *r, c.OS, refs); err != nil {
			return nil, err
		}
		if err := s.templateExclusive(ctx, w, *r, p.To, c); err != nil {
			return nil, err
		}
		return map[string]any{"name": r.Name, "config": p.Config, "createId": op.RemoteID}, nil
	case removeBound:
		if err := s.templateExclusive(ctx, w, Record{NodeID: n.ID}, p.To, c); err != nil {
			return nil, err
		}
		return map[string]any{"nodeId": n.ID, "expected": p.To.Binding, "confirm": true}, nil
	case templateSyncSubmit:
		if err := templateCapability(ctx, w, n.ID, c, true); err != nil {
			return nil, err
		}
		if err := s.templateExclusive(ctx, w, Record{NodeID: n.ID}, p.From, c); err != nil {
			return nil, err
		}
		return templateSyncInput(*op), nil
	}
	return nil, fmt.Errorf("%w：不支持的模板操作步骤", ErrConflict)
}

func (s *Service) pollTemplateStep(ctx context.Context, w Gateway, op *operationRecord, i int) error {
	step := &op.Steps[i]
	plugin := instancewire.Files
	if step.Action == templateSteamSubmit {
		plugin = instancewire.Steam
	}
	res, err := w.Task(ctx, op.NodeID, plugin, step.Action, step.RequestID, step.TaskID)
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err != nil {
		if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) {
			return s.reviewTemplateTask(persist, op, "未查到原节点回执；保留原目录和编号，不会重派")
		}
		return s.deferTemplateOperation(persist, op, "节点暂不可用，等待按原编号查询")
	}
	if !catalogRemoteID(res.TaskID) || step.TaskID != "" && step.TaskID != res.TaskID {
		return s.reviewTemplateTask(persist, op, "节点返回的任务编号与原操作不符")
	}
	step.TaskID = res.TaskID
	switch res.State {
	case "running":
		step.Status, op.Status = opRunning, opRunning
		if step.Action == templateSteamSubmit {
			if label, _ := steamProgressPhase("update", res.Progress.GetPhase()); label != "" {
				return s.deferTemplateOperation(persist, op, label)
			}
		}
		return s.deferTemplateOperation(persist, op, "节点正在执行原任务，请按原号查看进度")
	case "succeeded":
		if step.Action != templateSyncSubmit || str(res.Result, "status") != "needsReview" {
			return s.applyTemplateReceipt(persist, op, i, res.Result)
		}
	case "failed":
		if step.Action == templateSteamSubmit {
			return s.finishTemplateOperation(persist, op, opFailed, steamFailure("update", res.Message), false)
		}
		if step.Action == removeBound {
			return s.finishTemplateOperation(persist, op, opReview, "模板目录未核实完整删除，不解绑实例。节点反馈："+res.Message, true)
		}
		return s.finishTemplateOperation(persist, op, opFailed, "节点未完成原目录操作："+res.Message, false)
	}
	if step.Action == templateSyncSubmit && (res.TerminalUnknown || str(res.Result, "status") == "needsReview") {
		input := templateSyncInput(*op)
		input["taskId"] = res.TaskID
		out, checkErr := w.Call(ctx, op.NodeID, instancewire.Files, templateSyncRecheck, step.RequestID, input)
		if checkErr == nil && str(out, "status") == "applied" {
			return s.applyTemplateReceipt(persist, op, i, out)
		}
	}
	return s.reviewTemplateTask(persist, op, "节点未核实原目录任务是否完整提交，保留占用并继续按原号查证")
}

func (s *Service) reviewTemplateTask(ctx context.Context, op *operationRecord, message string) error {
	next := s.now().Add(15 * time.Second)
	op.CleanupRetryAt = &next
	if op.Status == opReview {
		return s.deferTemplateOperation(ctx, op, message)
	}
	return s.finishTemplateOperation(ctx, op, opReview, message, false)
}

func (s *Service) reconcileTemplateInstanceSave(ctx context.Context, w Gateway, op *operationRecord, i int) error {
	r := op.CatalogRecord
	if r == nil || !catalogRemoteID(op.RemoteID) {
		return s.finishTemplateOperation(ctx, op, opReview, "没有可信的原实例编号，不能继续核对保存", true)
	}
	p, err := w.Get(ctx, op.NodeID, r.Provider, op.RemoteID)
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err != nil {
		return s.reviewTemplateTask(persist, op, "暂未读回原实例定义；保留原编号和端口，不重发保存")
	}
	c, err := w.Capabilities(ctx, op.NodeID)
	if err != nil || templateVerifyBound(ctx, w, op.NodeID, c, op.TemplatePlan.To) != nil {
		return s.reviewTemplateTask(persist, op, "已读到原实例，但未核实其原目录对象；不登记实例")
	}
	return s.applyTemplateSavedInstance(persist, op, i, p)
}

func (s *Service) applyTemplateReceipt(ctx context.Context, op *operationRecord, i int, out map[string]any) error {
	p := op.TemplatePlan
	step := &op.Steps[i]
	switch step.Action {
	case templateSteamSubmit:
		if !templateSteamReceipt(p, out) {
			return s.reviewTemplateTask(ctx, op, "SteamCMD 回执未确认原模板、AppID、分支或布局，保留占用并按原号核对")
		}
	case templateCreateDir:
		d, err := catalogBound(op.NodeID, p.OS, p.Generation, p.To.Path, "host", out, true)
		if err != nil {
			return s.finishTemplateOperation(ctx, op, opReview, "目录创建回执的原对象未能核实，保留目录", true)
		}
		p.To = d
	case instancewire.CloneDirectorySubmit:
		binding, canonical, err := validateCloneReceipt(op.NodeID, p.OS, p.To.Path, "host", p.Generation, out)
		if err != nil || !reflect.DeepEqual(p.From.Binding, out["source"]) {
			return s.finishTemplateOperation(ctx, op, opReview, "复制任务回执的原目录未能核实，保留目录与占用", true)
		}
		old := p.To.Path
		p.To = Directory{Path: canonical, Binding: binding, Owned: true}
		if op.Action == templateInstantiate {
			r := op.CatalogRecord
			p.Config = templateRelocate(p.OS, old, canonical, p.Config)
			if r.Ports != nil && r.Ports.Template != nil {
				command := templateRelocateCommand(p.OS, r.Mode, old, canonical, *r.Ports.Template)
				r.Ports.Template = &command
			}
			r.WorkDir = canonical
			r.FileWorkProof, _ = binding["proof"].(map[string]any)
			_, r.Directories = catalogReferences(p.OS, p.Config, &p.To)
		} else if op.Action == templateClone && p.Spec != nil && old != canonical {
			p.Spec.Config = templateRelocate(p.OS, old, canonical, p.Spec.Config)
			if command, ok := p.Spec.Config["startCommand"].(string); ok {
				p.Spec.Config["startCommand"] = templateRelocateCommand(p.OS, p.Spec.Mode, old, canonical, command)
			}
		}
	case cloneSaveAction:
		snap, err := instancewire.DecodeSnapshot(op.CatalogRecord.Provider, out)
		if err != nil {
			return s.reviewTemplateTask(ctx, op, "节点保存回执无效，只按预分配实例编号核对")
		}
		return s.applyTemplateSavedInstance(ctx, op, i, snap)
	case removeBound:
		if !instancewire.MatchesDirectoryNode(op.NodeID, str(out, "nodeId")) || !reflect.DeepEqual(p.To.Binding, out["expected"]) || !countAtLeast(out, "removed", 1) {
			return s.finishTemplateOperation(ctx, op, opReview, "模板目录删除回执与原对象不符，未解除绑定", true)
		}
	case templateSyncSubmit:
		input := templateSyncInput(*op)
		if !instancewire.MatchesDirectoryNode(op.NodeID, str(out, "nodeId")) || out["mode"] != input["mode"] || !reflect.DeepEqual(p.From.Binding, out["source"]) ||
			!reflect.DeepEqual(p.To.Binding, out["target"]) || str(out, "status") != "applied" {
			return s.finishTemplateOperation(ctx, op, opReview, "目录维护回执未与原确认匹配，不修改备份索引或实例记录", true)
		}
	default:
		return ErrConflict
	}
	return s.completeTemplateStep(ctx, op, i)
}

func (s *Service) applyTemplateSavedInstance(ctx context.Context, op *operationRecord, i int, snap instancewire.Snapshot) error {
	r := op.CatalogRecord
	expected, e1 := catalogConfigDigest(r.Mode, op.TemplatePlan.Config)
	actual, e2 := catalogConfigDigest(r.Mode, snap.Config)
	if e1 != nil || e2 != nil || actual != expected || snap.ID != op.RemoteID || snap.Mode != r.Mode || snap.Name != r.Name || snap.Revision != 1 || snap.State != "stopped" || snap.RunID != "" {
		return s.reviewTemplateTask(ctx, op, "原编号实例的完整配置和停止状态未核实；保留目录及预留")
	}
	r.RemoteID, r.State, r.Revision = snap.ID, snap.State, snap.Revision
	if r.Ports != nil {
		r.Ports.Digest = actual
	}
	return s.completeTemplateStep(ctx, op, i)
}

func (s *Service) completeTemplateStep(ctx context.Context, op *operationRecord, i int) error {
	op.Steps[i].Status, op.Status, op.CleanupRetryAt = opCompleted, opRunning, nil
	op.Message = "原节点步骤已核实，正在登记结果"
	if err := s.writeOperation(ctx, op, false); err != nil {
		return err
	}
	if nextStep(*op) < 0 {
		return s.finishTemplateOperation(ctx, op, opCompleted, templateSuccessMessage(op.Action), false)
	}
	return nil
}

func templateSuccessMessage(action string) string {
	switch action {
	case templateEmpty, templateClone:
		return "实例模板已登记，可管理文件或编辑运行规格"
	case templateInstantiate:
		return "已复制到独立目录并绑定模板；实例保持停止"
	case templateUpdate:
		return "已覆盖模板包含的文件，保留实例的其他文件；未开服"
	case templateReinstall:
		return "已清空当前工作目录并复制模板，包括清理该目录中的受管备份；未开服"
	case templateDelete:
		return "已删除模板目录并解除绑定；未修改实例或实例文件"
	case templateSteamUpdate:
		return "已用 SteamCMD 更新模板目录中的游戏；未修改已创建的实例"
	}
	return "已核实操作结果"
}

func (s *Service) finishTemplateOperation(ctx context.Context, op *operationRecord, state, message string, frozen bool) error {
	plan := op.TemplatePlan
	before := op.Status
	op.Status, op.Message, op.Frozen, op.UpdatedAt = state, message, frozen, s.now().UTC()
	if i := nextStep(*op); i >= 0 {
		op.Steps[i].Status = state
	}
	f := store.InstanceTemplateFinish{Operation: op.templateOperationRow(), Status: state, UpdatedAt: op.UpdatedAt}
	f.SteamUpdated = state == opCompleted && op.Action == templateSteamUpdate
	if state == opCompleted && (op.Action == templateEmpty || op.Action == templateClone) {
		data, err := encodeTemplateData(plan.To, plan.Source, plan.Spec)
		if err != nil {
			return err
		}
		f.Publish = &store.InstanceTemplateRow{ID: op.TemplateID, NodeID: op.NodeID, Registration: plan.Registration, Name: plan.Name,
			Description: plan.Description, WorkDir: plan.To.Path, Status: "ready", Version: 1, UpdatedAt: op.UpdatedAt, Data: data}
	}
	if r := op.CatalogRecord; r != nil {
		f.Instance, f.Claims, f.Bindings = portTarget(*r), savedPorts(*r).Assignments, op.PortBindings
		if state == opCompleted {
			if r.RemoteID == "" || plan.To.Binding == nil {
				return ErrConflict
			}
			// 会话可能在节点确认后失效；不重发保存，只收回不再有效的成员授权。
			members := []int64{}
			for _, id := range r.MemberIDs {
				active, err := s.db.ActiveOrdinary(ctx, id)
				if err != nil {
					return err
				}
				if active && !expiredAt(*r, s.now()) {
					members = append(members, id)
				}
			}
			r.MemberIDs = members
			var err error
			f.InstanceData, err = json.Marshal(r)
			if err != nil {
				return err
			}
		}
	}
	if state == opCompleted && op.Action == templateReinstall {
		f.RemovedBackupScope = plan.BackupScope
	}
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	f.Data = data
	if err := s.db.FinishInstanceTemplateOperation(ctx, f); err != nil {
		return err
	}
	if state == opCompleted && (op.Action == templateUpdate || op.Action == templateReinstall) {
		s.lifecycleDiagnosticIf(ctx, "模板维护已完成，登记工作目录用量重查失败", s.markStorageReviewLocked(ctx, op.InstanceID, op.NodeID, op.RemoteID))
	}
	s.syncOperationTask(ctx, *op)
	if before != state && (state == opReview || !opLive(state)) {
		s.auditTemplateOperation(ctx, op, plan.Name)
	}
	s.changed()
	return nil
}

func (s *Service) auditTemplateOperation(ctx context.Context, op *operationRecord, name string) {
	a := Actor{User: store.User{ID: op.ActorID, Username: op.ActorName}, IP: op.ActorIP, SessionID: op.SessionID, ViaMCP: op.ViaMCP}
	names := []string{op.NodeName, name}
	if op.Name != "" && name != op.Name {
		names = append(names, op.Name)
	}
	s.record(ctx, a, op.Action, templateOperationLabel(op.Action)+"："+strings.Join(names, " / "), strings.Join([]string{op.NodeID, op.TemplateID, op.InstanceID, op.ID}, "/"), op.Status)
}
