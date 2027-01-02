package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const (
	opPending     = "pending"
	opRunning     = "running"
	opReview      = "needsReview"
	opCompleted   = "completed"
	opFailed      = "failed"
	stepPreserved = "leftUnchanged"
)

type OperationView struct {
	ID                    string              `json:"id"`
	InstanceID            string              `json:"instanceId"`
	TemplateID            string              `json:"templateId,omitempty"`
	TemplatePreview       *TemplatePreview    `json:"templatePreview,omitempty"`
	GamePresetID          string              `json:"gamePresetId,omitempty"`
	Action                string              `json:"action"`
	Status                string              `json:"status"`
	Message               string              `json:"message"`
	CreatedAt             time.Time           `json:"createdAt"`
	UpdatedAt             time.Time           `json:"updatedAt"`
	Steps                 []OperationStepView `json:"steps"`
	DirectoryCleanupRetry *OperationStepView  `json:"directoryCleanupRetry,omitempty"`
	CanReconcileEdit      bool                `json:"canReconcileEdit,omitempty"`
	EditReconcileResult   string              `json:"editReconcileResult,omitempty"`
	CanCancel             bool                `json:"canCancel,omitempty"`
	ClonedInstanceID      string              `json:"clonedInstanceId,omitempty"`
}

type OperationStepView struct {
	Action    string `json:"action"`
	Target    string `json:"target,omitempty"`
	Status    string `json:"status"`
	Message   string `json:"message,omitempty"`
	RequestID string `json:"requestId,omitempty"`
	TaskID    string `json:"taskId,omitempty"`
}

type operationRecord struct {
	SaveOperationID string `json:",omitempty"`
	OperationView
	NodeID, NodeName, Provider, RemoteID, Name                    string
	ActorID                                                       int64
	ActorName, ActorRole, SessionID                               string
	ActorIP                                                       string
	ViaMCP                                                        bool `json:",omitempty"`
	Version, RemoteRevision                                       int64
	PayloadDigest                                                 string
	PowerBatchID                                                  string `json:",omitempty"`
	ScopeDigest                                                   [32]byte
	CatalogRecord                                                 *Record
	PortsTracked                                                  bool               `json:",omitempty"`
	PortSaveDigest                                                string             `json:",omitempty"`
	PortBindings                                                  map[int]ports.Mask `json:",omitempty"`
	PortAdded, PortUpdated, PortReleased                          []int              `json:",omitempty"`
	Automatic, Thorough                                           bool
	StorageRevision                                               uint64 `json:",omitempty"`
	StorageLockEpoch                                              uint64 `json:",omitempty"`
	StorageQuotaChanged                                           bool   `json:",omitempty"`
	ExpiresAt                                                     *time.Time
	RunID, RunMode, StopInput, OriginalOperationID, ScheduleRunID string
	ResultRunID, ResultRunMode                                    string
	StopMode                                                      string
	Bindings                                                      map[int]map[string]any
	DeletionReviewAudit                                           map[int]uint8       `json:",omitempty"`
	CleanupRetryAt                                                *time.Time          `json:",omitempty"`
	LogPurgeDeferrals                                             []OperationStepView `json:",omitempty"`
	// 不能证明已派发的步骤可安全继续时，持久保留原清单与关联。
	Frozen bool
	// DeleteBatchID 关联批量删除批次；PowerBatchID 关联批量电源批次。
	DeleteBatchID string `json:",omitempty"`
	// ClonedInstanceID 是克隆操作正在创建的新面板实例编号。
	ClonedInstanceID string `json:",omitempty"`
	// ClonedVersion 是发布新实例时的面板版本；事件同步前据此复核并发修改。
	ClonedVersion int64 `json:",omitempty"`
	// ClonePlan 持久保存克隆的派发意图与目标参数；崩溃后只按原编号查证，不重发。
	ClonePlan            *clonePlan         `json:",omitempty"`
	TemplatePlan         *templateOperation `json:",omitempty"`
	TemplateRequest      *templateRequest   `json:",omitempty"`
	TemplatePreviewScope *[32]byte          `json:",omitempty"`
	TemplatePreviewUsed  bool               `json:",omitempty"`
	// CancelRequested 表示已向节点发出协作取消请求，等待原任务回执。
	CancelRequested bool `json:",omitempty"`
}

func operationID() string { return uuid.NewString() }

func operationPersist(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
}

func (s *Service) newOperation(a Actor, r Record, action string, automatic bool) operationRecord {
	return operationRecord{
		OperationView: OperationView{ID: operationID(), InstanceID: r.ID, Action: action, Status: opPending, CreatedAt: s.now().UTC(), Steps: []OperationStepView{}},
		NodeID:        r.NodeID, NodeName: r.NodeName, Provider: r.Provider, RemoteID: r.RemoteID, Name: r.Name,
		ActorID: a.User.ID, ActorName: a.User.Username, ActorRole: a.User.Role, ActorIP: a.IP, SessionID: a.SessionID, ViaMCP: a.ViaMCP,
		Version: r.Version, ExpiresAt: r.ExpiresAt, Automatic: automatic,
	}
}

func (s *Service) writeOperation(ctx context.Context, op *operationRecord, insert bool) error {
	op.UpdatedAt = s.now().UTC()
	b, err := json.Marshal(op)
	if err != nil {
		return err
	}
	instance := op.InstanceID
	if op.TemplateRequest != nil {
		// 等待预检不占用实例；预检和占用事务按实际目标再核对。
		instance = ""
	}
	if insert && op.TemplateRequest != nil {
		err = templateServiceError(s.db.QueueInstanceTemplateOperation(ctx, op.ID, op.NodeID, op.TemplateRequest.Registration, b))
	} else {
		err = s.db.WriteInstanceOperation(ctx, op.ID, op.storageNode(), instance, op.Status, b, insert)
	}
	if err != nil {
		return err
	}
	if op.ScheduleRunID == "" {
		s.syncOperationTask(ctx, *op)
	}
	return nil
}

func (s *Service) writeScheduledOperationIntent(ctx context.Context, op *operationRecord) error {
	op.UpdatedAt = s.now().UTC()
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	return s.db.WriteScheduledInstanceOperationIntent(ctx, op.ScheduleRunID,
		store.InstancePowerBatchOperation{ID: op.ID, NodeID: op.NodeID, InstanceID: op.InstanceID, Data: data}, op.UpdatedAt)
}

// writeSaveScheduleOperationIntent 在子电源步骤首次派发的意图写事务中复核原计划绑定（BLOCKER），
// 授权失效时中止派发并暂停计划。
func (s *Service) writeSaveScheduleOperationIntent(ctx context.Context, op *operationRecord) error {
	op.UpdatedAt = s.now().UTC()
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if err := s.db.WriteSaveScheduleOperationIntent(ctx, op.InstanceID, op.SaveOperationID, op.ID, op.NodeID, op.Status, data, op.UpdatedAt); err != nil {
		return err
	}
	s.syncOperationTask(ctx, *op)
	return nil
}

func (s *Service) readOperation(ctx context.Context, id string) (op operationRecord, err error) {
	b, err := s.db.InstanceOperation(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return op, ErrNotFound
	}
	if err == nil {
		err = json.Unmarshal(b, &op)
	}
	return op, err
}

func (s *Service) operations(ctx context.Context, instance string, activeOnly bool) ([]operationRecord, error) {
	rows, err := s.db.InstanceOperations(ctx, instance, activeOnly)
	if err != nil {
		return nil, err
	}
	out := make([]operationRecord, len(rows))
	for i, b := range rows {
		if err := json.Unmarshal(b, &out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *Service) ensureInstanceIdle(ctx context.Context, id string) error {
	return s.ensureInstanceIdleExcept(ctx, id, "")
}

func (s *Service) ensureInstanceIdleExcept(ctx context.Context, id, allowed string) error {
	if ctx.Value(savePowerKey{}) == nil {
		if e := s.saveWriteGuard(ctx, id); e != nil {
			return e
		}
	}
	phase, _, err := s.db.SteamInstanceStatus(ctx, id)
	if err != nil {
		return err
	}
	if phase != "" && !steamDone(phase) {
		return ErrConflict
	}
	ops, err := s.operations(ctx, id, true)
	if err != nil {
		return err
	}
	for _, op := range ops {
		if allowed == "" || op.ID != allowed {
			return ErrConflict
		}
	}
	return nil
}

func (s *Service) Operation(ctx context.Context, a Actor, opID string) (OperationView, error) {
	if err := a.check(false); err != nil {
		return OperationView{}, err
	}
	op, err := s.readOperation(ctx, opID)
	if errors.Is(err, ErrNotFound) {
		// 兼容尚未入库的普通克隆；已入库的任务查询不等待后台预检持有的锁。
		unlock := s.cloneReqLock(opID)
		op, err = s.readOperation(ctx, opID)
		unlock()
	}
	if err != nil {
		return OperationView{}, err
	}
	if a.User.Role != "admin" {
		if op.ActorID != a.User.ID || !isPower(op.Action) {
			return OperationView{}, ErrNotFound
		}
		if _, err := s.authorized(ctx, a, op.InstanceID, false); err != nil {
			return OperationView{}, err
		}
	}
	return op.view(a), nil
}

func (op operationRecord) view(a Actor) OperationView {
	v := op.OperationView
	v.Status = op.visibleStatus()
	v.ClonedInstanceID = op.ClonedInstanceID
	if op.ActorID != a.User.ID || op.SessionID != a.SessionID || a.User.Role != "admin" || op.TemplatePreviewUsed {
		v.TemplatePreview = nil
	}
	if a.User.Role == "admin" {
		i := op.editRecoveryStep()
		v.CanReconcileEdit = op.Provider == instancewire.Native && i >= 0 && op.Steps[i].Status == opReview
		v.CanCancel = op.cloneCanCancel()
		return v
	}
	v.Steps = []OperationStepView{}
	v.CanCancel = false
	v.Message = map[string]string{
		opPending: "等待派发", opRunning: "正在核对运行结果", opReview: "无法核实原操作；不会重新派发", opCompleted: "操作完成", opFailed: "操作未完成，请刷新实例状态",
	}[v.Status]
	return v
}

// cloneCanCancel 仅当克隆仍处于可协作取消的目录复制步骤且已取得原任务编号时为真。
func (op operationRecord) cloneCanCancel() bool {
	if op.Action != "clone" || !opLive(op.Status) || op.Frozen {
		return false
	}
	i := nextStep(op)
	if i < 0 || !cloneFileStep(op.Steps[i].Action) || op.Steps[i].TaskID == "" {
		return false
	}
	return op.Steps[i].Status == opRunning || op.Steps[i].Status == opReview
}

func (op operationRecord) visibleStatus() string {
	// 旧版将电源回执的断线写成待核查；原记录仍用于对账，不再作为概览告警。
	if op.Status == opReview && (isPower(op.Action) || op.Action == "expire") {
		return opRunning
	}
	return op.Status
}

func isPower(action string) bool {
	switch action {
	case "start", "stop", "restart", "forceStop":
		return true
	}
	return false
}

func opLive(status string) bool { return status != opCompleted && status != opFailed }

func (s *Service) operationAudit(ctx context.Context, op *operationRecord, result bool) {
	code, label := "", ""
	switch op.Action {
	case "start":
		code, label = "startInstance", "开启实例"
	case "stop":
		code, label = "stopInstance", "停止实例"
	case "restart":
		code, label = "restartInstance", "重启实例"
	case "forceStop":
		code, label = "forceStopInstance", "立即终止实例"
	case "expire":
		code, label = "expireInstance", "实例到期停机"
	case storageStopAction:
		code, label = "stopInstanceForStorageQuota", "实例磁盘超额正常停机"
	case "delete":
		code, label = "deleteInstance", deletionAuditLabel(op, "删除实例")
	case "clone":
		code, label = "cloneInstance", cloneAuditLabel(op)
	}
	if code == "" {
		return
	}
	outcome := op.Status
	if result && op.Action != "delete" {
		outcome = "结果：" + outcome
	}
	s.writeLifecycleAudit(ctx, op, code, label, outcome)
}

func deletionAuditLabel(op *operationRecord, label string) string {
	if op.Thorough {
		label += "（彻底删除）"
	} else {
		label += "（保留游戏数据）"
	}
	if op.Automatic {
		return label + "（到期自动）"
	}
	return label + "（手动）"
}

// cloneAuditLabel 在操作与收尾审计中固定给出源实例、目标目录与新实例编号。
func cloneAuditLabel(op *operationRecord) string {
	label := "克隆实例（手动）"
	if op.CatalogRecord != nil && op.CatalogRecord.NodeID != op.NodeID {
		label += "，目标节点「" + op.CatalogRecord.NodeName + "」"
	}
	if op.ClonePlan != nil && op.ClonePlan.TargetPath != "" {
		label += "，目标目录 " + op.ClonePlan.TargetPath
	}
	if op.ClonedInstanceID != "" {
		label += "，新实例 " + op.ClonedInstanceID
	}
	return label
}

func (s *Service) writeLifecycleAudit(ctx context.Context, op *operationRecord, code, label, outcome string) {
	target := op.NodeID + "/" + op.InstanceID + "/" + op.ID
	if op.PowerBatchID != "" {
		target += "/" + op.PowerBatchID
	}
	if op.DeleteBatchID != "" {
		target += "/" + op.DeleteBatchID
	}
	s.record(ctx, Actor{User: store.User{ID: op.ActorID, Username: op.ActorName}, IP: op.ActorIP, SessionID: op.SessionID, Scheduled: op.ScheduleRunID != "", ViaMCP: op.ViaMCP}, code, label+"："+op.NodeName+" / "+op.Name, target, outcome)
}

func (s *Service) enqueueOperation(ctx context.Context, op *operationRecord) error {
	if err := s.writeOperation(ctx, op, true); err != nil {
		return err
	}
	s.operationAudit(ctx, op, false)
	s.changed()
	return nil
}

func (s *Service) recordOperationState(ctx context.Context, op *operationRecord, status, message string) error {
	logChange := op.Status != status && (!opLive(status) || status == opReview)
	if op.Action == "delete" && status == opReview {
		i := nextStep(*op)
		// 分别记录「尚未派发」和「原任务待核查」，每一步每类只记一次。
		kind := uint8(1)
		if i >= 0 && op.Steps[i].Status == opPending {
			kind = 2
		}
		logChange = op.DeletionReviewAudit[i]&kind == 0
		if logChange {
			if op.DeletionReviewAudit == nil {
				op.DeletionReviewAudit = make(map[int]uint8)
			}
			op.DeletionReviewAudit[i] |= kind
		}
	}
	op.Status, op.Message = status, message
	if err := s.writeOperation(ctx, op, false); err != nil {
		return err
	}
	if logChange {
		s.operationAudit(ctx, op, true)
	}
	return nil
}

func (s *Service) actorCanDispatch(ctx context.Context, op operationRecord, r Record) error {
	if op.SaveOperationID != "" {
		o, e := s.findSaveOp(ctx, r.ID, op.SaveOperationID)
		if e != nil || o.Power != op.ID || o.Status != "running" {
			return ErrForbidden
		}
		_, e = s.saveActor(ctx, o)
		return e
	}
	if op.ScheduleRunID != "" {
		return s.scheduledOperationAllowed(ctx, op, r)
	}
	if op.Automatic {
		return nil
	}
	u, err := s.db.InstanceUser(ctx, op.ActorID)
	if err != nil {
		return err
	}
	if u.Role != op.ActorRole || op.SessionID == "" {
		return ErrForbidden
	}
	if err := s.db.CheckInstanceSession(ctx, op.SessionID, u.ID); err != nil {
		return err
	}
	if u.Role == "admin" {
		return nil
	}
	if !isPower(op.Action) || !containsMember(r.MemberIDs, u.ID) || expiredAt(r, s.now()) {
		return ErrForbidden
	}
	return nil
}

func containsMember(ids []int64, id int64) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}
