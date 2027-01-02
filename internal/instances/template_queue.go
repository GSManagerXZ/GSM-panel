package instances

import (
	"context"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type templateRequest struct {
	Registration    string
	TemplateVersion int64                        `json:",omitempty"`
	Clone           *TemplateNewInput            `json:",omitempty"`
	Create          *TemplateCreateInstanceInput `json:",omitempty"`
	Maintenance     *TemplateConfirmInput        `json:",omitempty"`
}

func (s *Service) CloneInstanceToTemplate(ctx context.Context, a Actor, instance string, in TemplateNewInput) (OperationView, error) {
	name, description, err := templateLabels(in.Name, in.Description)
	if err != nil {
		return OperationView{}, err
	}
	plan := in
	plan.Name, plan.Description = name, description
	return s.queueTemplateInstanceRequest(ctx, a, instance, in.RequestID, templateClone, in, templateRequest{Clone: &plan})
}

func (s *Service) CreateInstanceFromTemplate(ctx context.Context, a Actor, node, template string, in TemplateCreateInstanceInput) (OperationView, error) {
	if v, digest, err := s.templateOp(ctx, a, in.RequestID, node+"/"+template, templateInstantiate, in); err != nil || digest == "" {
		return v, err
	}
	defer s.cloneReqLock(in.RequestID)()
	v, digest, err := s.templateOp(ctx, a, in.RequestID, node+"/"+template, templateInstantiate, in)
	if err != nil || digest == "" {
		return v, err
	}
	if in.NodeID != node || !in.CreateDirectory || in.TemplateVersion < 1 {
		return OperationView{}, catalogInvalid("从模板创建实例必须提供当前模板版本，并在模板所在节点指定全新独立工作目录")
	}
	name, _, err := templateLabels(in.Name, "")
	if err != nil {
		return OperationView{}, err
	}
	t, _, err := s.authorizeTemplateFiles(ctx, a, node, template, false)
	if err != nil {
		return OperationView{}, err
	}
	if t.Version != in.TemplateVersion {
		return OperationView{}, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	op := s.newOperation(a, Record{NodeID: node, Name: name}, templateInstantiate, false)
	op.TemplateID = template
	return s.queueTemplateOperation(ctx, &op, a, in.RequestID, digest, templateRequest{Registration: t.Registration, Create: &in})
}

func (s *Service) queueTemplateInstanceRequest(ctx context.Context, a Actor, instance, id, action string, input any, req templateRequest) (OperationView, error) {
	if v, digest, err := s.templateOp(ctx, a, id, instance, action, input); err != nil || digest == "" {
		return v, err
	}
	defer s.cloneReqLock(id)()
	v, digest, err := s.templateOp(ctx, a, id, instance, action, input)
	if err != nil || digest == "" {
		return v, err
	}
	if err := s.templateMode(ctx, a); err != nil {
		return OperationView{}, err
	}
	r, err := s.authorized(ctx, a, instance, true)
	if err != nil {
		return OperationView{}, err
	}
	n, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		return OperationView{}, err
	}
	op := s.newOperation(a, r, action, false)
	req.Registration = n.Registration
	if action == templateClone {
		op.TemplateID = id
	} else {
		t, err := s.db.InstanceTemplateLink(ctx, instance)
		if err != nil {
			return OperationView{}, templateServiceError(err)
		}
		if t.NodeID != r.NodeID || t.Registration != n.Registration || t.Status != "ready" {
			return OperationView{}, templateServiceError(store.ErrInstanceTemplateBusy)
		}
		if action == templateReinstall && (r.Version != req.Maintenance.InstanceVersion || t.Version != req.Maintenance.TemplateVersion) {
			return OperationView{}, catalogInvalid("实例或模板版本已变化；请刷新后重新确认清空与重装")
		}
		if action == templateUpdate {
			if _, err := s.readTemplateUpdatePreview(ctx, a, instance, req.Maintenance.Confirmation); err != nil {
				return OperationView{}, err
			}
		}
		op.TemplateID, req.TemplateVersion = t.ID, t.Version
	}
	return s.queueTemplateOperation(ctx, &op, a, id, digest, req)
}

func (s *Service) queueTemplateOperation(ctx context.Context, op *operationRecord, a Actor, id, digest string, req templateRequest) (OperationView, error) {
	if err := s.templateMode(ctx, a); err != nil {
		return OperationView{}, err
	}
	op.ID, op.PayloadDigest, op.TemplateRequest = id, digest, &req
	op.Message = "已登记原请求，等待核对节点和目录"
	if err := s.writeOperation(ctx, op, true); err != nil {
		return OperationView{}, err
	}
	s.changed()
	return op.view(a), nil
}

func (s *Service) advanceTemplateRequest(ctx context.Context, id string) error {
	defer s.cloneReqLock(id)()
	op, err := s.readOperation(ctx, id)
	if err != nil || !opLive(op.Status) || op.TemplateRequest == nil {
		return err
	}
	if op.Status == opPending {
		op.Status, op.Message = opRunning, "正在核对节点、实例和目录，尚未派发文件任务"
		if err := s.writeOperation(ctx, &op, false); err != nil {
			return err
		}
	}
	check, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	a := s.templateOperationActor(check, op)
	if err = s.templateMode(check, a); err == nil {
		switch r := op.TemplateRequest; op.Action {
		case templateClone:
			err = ErrInvalid
			if r.Clone != nil {
				err = s.planCloneInstanceToTemplate(check, a, op, *r.Clone)
			}
		case templateInstantiate:
			err = ErrInvalid
			if r.Create != nil {
				_, err = s.planCreateInstanceFromTemplate(check, a, op, *r.Create)
			}
		case templateUpdatePreview, templateUpdate, templateReinstall:
			err = s.planTemplateMaintenance(check, a, op)
		default:
			err = ErrInvalid
		}
	}
	if err == nil || ctx.Err() != nil {
		return nil
	}
	op.Status = opFailed
	op.TemplateRequest = &templateRequest{Registration: op.TemplateRequest.Registration}
	if errors.Is(check.Err(), context.DeadlineExceeded) || status.Code(err) == codes.DeadlineExceeded {
		op.Message = "节点或目录核对超时，未派发复制或维护任务；请检查节点后重试"
	} else {
		op.Message = "核对未通过，未派发复制或维护任务：" + err.Error()
	}
	persist, done := operationPersist(ctx)
	defer done()
	if err := s.writeOperation(persist, &op, false); err != nil {
		return err
	}
	if op.Action != templateUpdatePreview {
		s.auditTemplateOperation(persist, &op, op.Name)
	}
	s.changed()
	return nil
}
