package instances

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type TemplateConfirmInput struct {
	RequestID       string `json:"requestId"`
	Mode            string `json:"mode,omitempty"`
	Confirmation    string `json:"confirmation,omitempty"`
	Confirmed       bool   `json:"confirmed,omitempty"`
	InstanceVersion int64  `json:"instanceVersion,omitempty"`
	TemplateVersion int64  `json:"templateVersion,omitempty"`
}

type TemplateMaintenancePreviewInput struct {
	RequestID string `json:"requestId"`
	Mode      string `json:"mode"`
}

type TemplatePreview struct {
	Confirmation  string    `json:"confirmation"`
	ExpiresAt     time.Time `json:"expiresAt"`
	TemplateName  string    `json:"templateName"`
	WorkDir       string    `json:"workDir"`
	InstanceCount *int      `json:"instanceCount,omitempty"`
}

type templateConfirmation struct {
	ExpiresAt time.Time
	ActorID   int64
	SessionID string
	Digest    [32]byte
}

func templatePreviewDigest(op operationRecord, linked int) [32]byte {
	// 包含原对象证明、双方版本、配置修订及实例停止代次；不使用浏览器提供的路径。
	b, _ := json.Marshal([]any{op.Action, op.NodeID, op.TemplateID, op.InstanceID, op.Version, op.RemoteRevision, op.TemplatePlan, linked})
	return sha256.Sum256(b)
}

func (s *Service) templatePreview(a Actor, op operationRecord, linked int) TemplatePreview {
	now := s.now().UTC()
	v := TemplatePreview{Confirmation: operationID(), ExpiresAt: now.Add(3 * time.Minute), TemplateName: op.TemplatePlan.Name, WorkDir: op.TemplatePlan.To.Path}
	if op.Action == templateDelete {
		v.InstanceCount = &linked
	}
	s.deleteMu.Lock()
	defer s.deleteMu.Unlock()
	if s.templatePreviews == nil {
		s.templatePreviews = make(map[string]templateConfirmation)
	}
	for id, preview := range s.templatePreviews {
		if !now.Before(preview.ExpiresAt) {
			delete(s.templatePreviews, id)
		}
	}
	s.templatePreviews[v.Confirmation] = templateConfirmation{v.ExpiresAt, a.User.ID, a.SessionID, templatePreviewDigest(op, linked)}
	return v
}

func (s *Service) checkTemplateConfirmation(a Actor, op operationRecord, token string, linked int) error {
	s.deleteMu.Lock()
	p, ok := s.templatePreviews[token]
	s.deleteMu.Unlock()
	if !ok || p.ActorID != a.User.ID || p.SessionID != a.SessionID || !s.now().Before(p.ExpiresAt) || p.Digest != templatePreviewDigest(op, linked) {
		return fmt.Errorf("%w：模板、实例或确认范围已变化，或预览已失效；请重新预览后确认", ErrConflict)
	}
	return nil
}

func (s *Service) consumeTemplateConfirmation(token string) {
	s.deleteMu.Lock()
	delete(s.templatePreviews, token)
	s.deleteMu.Unlock()
}

func (s *Service) templateDeletePlan(ctx context.Context, a Actor, node, template string, version int64) (operationRecord, instancewire.Caps, int, error) {
	var op operationRecord
	var caps instancewire.Caps
	t, d, err := s.authorizeTemplateFiles(ctx, a, node, template, true)
	if err != nil {
		return op, caps, 0, err
	}
	if version > 0 && t.Version != version {
		return op, caps, 0, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	if err := s.templateFileIdle(ctx, template, "template"); err != nil {
		return op, caps, 0, err
	}
	n, err := s.db.Node(ctx, node)
	if err != nil || n.Registration != t.Registration {
		return op, caps, 0, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	w := s.deploymentWire(n.Registration)
	caps, err = w.Capabilities(ctx, node)
	if err != nil {
		return op, caps, 0, err
	}
	if !validBinding(d) || !caps.SupportsAction(instancewire.Files, removeBound, false) {
		return op, caps, 0, catalogInvalid("节点无法核实此模板目录的条件删除能力，请检查文件插件和目录的原对象证明")
	}
	if err := templateVerifyBound(ctx, w, node, caps, d); err != nil {
		return op, caps, 0, err
	}
	if err := s.templateExclusive(ctx, w, Record{NodeID: node}, d, caps); err != nil {
		return op, caps, 0, err
	}
	op = s.newTemplateOperation(a, Record{Name: t.Name}, n, caps, "", template, templateDelete, "")
	op.TemplatePlan.To, op.TemplatePlan.Name, op.TemplatePlan.TemplateVersion = d, t.Name, t.Version
	addStep(&op, removeBound, d.Path)
	return op, caps, t.InstanceCount, nil
}

func (s *Service) PreviewDeleteInstanceTemplate(ctx context.Context, a Actor, node, template string, version int64) (TemplatePreview, error) {
	if version <= 0 {
		return TemplatePreview{}, catalogInvalid("请按当前模板版本预览删除")
	}
	defer s.lock(templateLockKey(template))()
	defer s.lock("dirs:" + node)()
	op, _, linked, err := s.templateDeletePlan(ctx, a, node, template, version)
	if err != nil {
		return TemplatePreview{}, err
	}
	return s.templatePreview(a, op, linked), nil
}

func (s *Service) DeleteInstanceTemplate(ctx context.Context, a Actor, node, template string, in TemplateConfirmInput) (OperationView, error) {
	defer s.cloneReqLock(in.RequestID)()
	v, digest, err := s.templateOp(ctx, a, in.RequestID, node+"/"+template, templateDelete, in)
	if err != nil || digest == "" {
		return v, err
	}
	if in.Mode != "" || in.Confirmed || in.InstanceVersion != 0 || in.TemplateVersion != 0 {
		return OperationView{}, catalogInvalid("模板删除不接受实例维护模式")
	}
	defer s.lock(templateLockKey(template))()
	defer s.lock("dirs:" + node)()
	op, caps, linked, err := s.templateDeletePlan(ctx, a, node, template, 0)
	if err != nil {
		return OperationView{}, err
	}
	if err := s.checkTemplateConfirmation(a, op, in.Confirmation, linked); err != nil {
		return OperationView{}, err
	}
	op.ID, op.PayloadDigest = in.RequestID, digest
	v, err = s.acceptTemplateOperation(ctx, a, &op, caps, false, "")
	if err == nil {
		s.consumeTemplateConfirmation(in.Confirmation)
	}
	return v, err
}

func templateMaintenanceAction(mode string) (string, error) {
	switch mode {
	case "update":
		return templateUpdate, nil
	case "reinstall":
		return templateReinstall, nil
	default:
		return "", catalogInvalid("请选择按模板更新或清空后重装")
	}
}

// 预览和提交同用实例锁、模板锁及节点目录锁，保证确认的绑定没有在两次核对间串到别的节点。
func (s *Service) withTemplateMaintenancePlan(ctx context.Context, a Actor, queued operationRecord, action string, apply func(operationRecord, instancewire.Caps) error) error {
	if err := s.templateMode(ctx, a); err != nil {
		return err
	}
	instance := queued.InstanceID
	defer s.lock(instance)()
	r, err := s.authorized(ctx, a, instance, true)
	if err != nil {
		return err
	}
	link, err := s.db.InstanceTemplateLink(ctx, instance)
	if err != nil {
		return templateServiceError(err)
	}
	if r.NodeID != queued.NodeID || r.Version != queued.Version || r.RemoteID != queued.RemoteID ||
		link.NodeID != r.NodeID || link.ID != queued.TemplateID || link.Version != queued.TemplateRequest.TemplateVersion {
		return fmt.Errorf("%w：实例或绑定模板已变化，请刷新后重新确认", ErrConflict)
	}
	defer s.lock(templateLockKey(link.ID))()
	defer s.lock("dirs:" + r.NodeID)()
	t, from, err := s.authorizeTemplateFiles(ctx, a, r.NodeID, link.ID, true)
	if err != nil {
		return err
	}
	if t.Version != link.Version {
		return fmt.Errorf("%w：模板版本已变化，请刷新后重新确认", ErrConflict)
	}
	d, err := decodeTemplateData(t)
	if err != nil || d.Spec == nil {
		return catalogInvalid("模板尚无有效的运行规格，请先核实文件和规格")
	}
	if err := s.templateFileIdle(ctx, t.ID, "template"); err != nil {
		return err
	}
	if err := s.templateInstanceIdle(ctx, instance); err != nil {
		return err
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return err
	}
	n, err := s.db.Node(ctx, r.NodeID)
	if err != nil || n.Registration != t.Registration || n.Registration != queued.TemplateRequest.Registration {
		return templateServiceError(store.ErrInstanceTemplateBusy)
	}
	w := s.deploymentWire(n.Registration)
	caps, err := w.Capabilities(ctx, n.ID)
	if err != nil {
		return err
	}
	if err := templateCapability(ctx, w, n.ID, caps, true); err != nil {
		return err
	}
	if err := templateVerifyBound(ctx, w, n.ID, caps, from); err != nil {
		return err
	}
	if err := s.templateExclusive(ctx, w, Record{NodeID: r.NodeID}, from, caps); err != nil {
		return err
	}
	hasFiles, err := s.templateHasFiles(ctx, t, from)
	if err != nil {
		return err
	}
	if !hasFiles {
		return catalogInvalid("模板工作目录内没有服务端文件，不能更新或重装实例")
	}
	p, to, err := s.templateStoppedDirectory(ctx, w, r, caps, true)
	if err != nil {
		return err
	}
	if !truth(from.Binding, "canRemove") || !truth(to.Binding, "canRemove") {
		return catalogInvalid("模板或实例目录不是可核实的独占子目录，不能覆盖或清空；请检查工作目录和文件系统")
	}
	if catalogOverlap(caps.OS, from.Path, to.Path) || directoryShared(from, []Directory{to}) {
		return catalogInvalid("模板目录和实例工作目录重叠，未执行维护")
	}
	op := s.newTemplateOperation(a, r, n, caps, "", t.ID, action, "")
	op.RemoteRevision = p.Revision
	plan := op.TemplatePlan
	plan.Name, plan.TemplateVersion, plan.From, plan.To = t.Name, t.Version, from, to
	plan.RunID, plan.Scope = p.RunID, snapshotScope(p)
	if action == templateReinstall {
		plan.BackupScope = (fileScope{binding: to.Binding}).version(r.ID)
	}
	addStep(&op, templateSyncSubmit, to.Path)
	return apply(op, caps)
}

func (s *Service) PreviewInstanceTemplateMaintenance(ctx context.Context, a Actor, instance string, in TemplateMaintenancePreviewInput) (OperationView, error) {
	if in.Mode != "update" {
		return OperationView{}, catalogInvalid("只预览更新影响；重装无需预览，请核对清空范围后明确确认")
	}
	return s.queueTemplateInstanceRequest(ctx, a, instance, in.RequestID, templateUpdatePreview, in, templateRequest{})
}

func (s *Service) MaintainInstanceTemplate(ctx context.Context, a Actor, instance string, in TemplateConfirmInput) (OperationView, error) {
	action, err := templateMaintenanceAction(in.Mode)
	if err != nil {
		return OperationView{}, err
	}
	if action == templateUpdate {
		if _, ok := templateUpdateConfirmationID(in.Confirmation); !ok || in.Confirmed || in.InstanceVersion != 0 || in.TemplateVersion != 0 {
			return OperationView{}, catalogInvalid("更新需要已完成的影响预览及其 confirmation")
		}
	} else if !in.Confirmed || in.InstanceVersion < 1 || in.TemplateVersion < 1 || in.Confirmation != "" {
		return OperationView{}, catalogInvalid("重装会清空实例工作目录（含受管备份和存档）；请核对当前实例与模板版本并明确确认")
	}
	return s.queueTemplateInstanceRequest(ctx, a, instance, in.RequestID, action, in, templateRequest{Maintenance: &in})
}

func templateUpdateConfirmationID(confirmation string) (string, bool) {
	id, secret, ok := strings.Cut(confirmation, ".")
	return id, ok && catalogRemoteID(id) && catalogRemoteID(secret)
}

func (s *Service) readTemplateUpdatePreview(ctx context.Context, a Actor, instance, confirmation string) (operationRecord, error) {
	id, _ := templateUpdateConfirmationID(confirmation)
	p, err := s.readOperation(ctx, id)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return p, err
	}
	if err != nil || p.Action != templateUpdatePreview || p.Status != opCompleted || p.InstanceID != instance || p.ActorID != a.User.ID ||
		p.SessionID != a.SessionID || p.TemplatePreview == nil || p.TemplatePreview.Confirmation != confirmation || p.TemplatePreviewScope == nil ||
		p.TemplatePreviewUsed || !s.now().Before(p.TemplatePreview.ExpiresAt) {
		return p, fmt.Errorf("%w：更新影响预览不存在、已使用或已过期，请重新预览后确认", ErrConflict)
	}
	return p, nil
}

func (s *Service) planTemplateMaintenance(ctx context.Context, a Actor, queued operationRecord) error {
	action := queued.Action
	if action == templateUpdatePreview {
		action = templateUpdate
	}
	return s.withTemplateMaintenancePlan(ctx, a, queued, action, func(op operationRecord, c instancewire.Caps) error {
		if queued.Action == templateUpdatePreview {
			scope := templatePreviewDigest(op, 0)
			queued.TemplatePreviewScope = &scope
			queued.TemplatePreview = &TemplatePreview{Confirmation: queued.ID + "." + operationID(), ExpiresAt: s.now().UTC().Add(3 * time.Minute), TemplateName: op.TemplatePlan.Name, WorkDir: op.TemplatePlan.To.Path}
			queued.Status, queued.Message = opCompleted, "已核对更新范围；预览不会写入实例文件"
			return s.writeOperation(ctx, &queued, false)
		}
		in := queued.TemplateRequest.Maintenance
		if in == nil {
			return ErrInvalid
		}
		previewID := ""
		if action == templateUpdate {
			p, err := s.readTemplateUpdatePreview(ctx, a, queued.InstanceID, in.Confirmation)
			if err != nil {
				return err
			}
			if *p.TemplatePreviewScope != templatePreviewDigest(op, 0) {
				return fmt.Errorf("%w：实例、模板或目录已变化，请重新预览更新影响", ErrConflict)
			}
			previewID = p.ID
		}
		op.ID, op.PayloadDigest, op.CreatedAt = queued.ID, queued.PayloadDigest, queued.CreatedAt
		_, err := s.acceptTemplateOperation(ctx, a, &op, c, true, previewID)
		return err
	})
}
