package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const maxDeleteBatchItems = 50

type DeleteBatchPreviewInput struct {
	InstanceIDs []string `json:"instanceIds"`
	Thorough    *bool    `json:"thorough"`
}

type DeleteBatchPreviewItem struct {
	InstanceID    string       `json:"instanceId"`
	Name          string       `json:"name"`
	NodeID        string       `json:"nodeId"`
	NodeName      string       `json:"nodeName"`
	Mode          string       `json:"mode"`
	State         string       `json:"state"`
	WillStopFirst bool         `json:"willStopFirst"`
	DataScope     string       `json:"dataScope"`
	Paths         []DeletePath `json:"paths"`
	Blocked       bool         `json:"blocked"`
	Reason        string       `json:"reason"`
}

type DeleteBatchPreviewView struct {
	Token        string                   `json:"token"`
	Thorough     bool                     `json:"thorough"`
	CanConfirm   bool                     `json:"canConfirm"`
	NotBefore    time.Time                `json:"notBefore"`
	ExpiresAt    time.Time                `json:"expiresAt"`
	ReadyCount   int                      `json:"readyCount"`
	BlockedCount int                      `json:"blockedCount"`
	Items        []DeleteBatchPreviewItem `json:"items"`
}

type DeleteBatchInput struct {
	RequestID string `json:"requestId"`
	Token     string `json:"token"`
}

type DeleteBatchItem struct {
	InstanceID  string `json:"instanceId"`
	Name        string `json:"name"`
	OperationID string `json:"operationId,omitempty"`
	Status      string `json:"status,omitempty"`
	Message     string `json:"message,omitempty"`
}

type DeleteBatchView struct {
	ID        string            `json:"id"`
	Thorough  bool              `json:"thorough"`
	Status    string            `json:"status"`
	CreatedAt time.Time         `json:"createdAt"`
	UpdatedAt time.Time         `json:"updatedAt"`
	Items     []DeleteBatchItem `json:"items"`
}

type deleteBatchEntry struct {
	DeleteBatchItem
}

type deleteBatchRecord struct {
	ID        string
	Thorough  bool
	ActorID   int64
	CreatedAt time.Time
	UpdatedAt time.Time `json:",omitempty"`
	Entries   []deleteBatchEntry
}

// deleteBatchConfirmation 是预览签发的内存确认令牌；绑定操作者与会话，并锁定每项删除摘要。
type deleteBatchConfirmation struct {
	thorough  bool
	actorID   int64
	sessionID string
	notBefore time.Time
	expiresAt time.Time
	ids       []string
	digests   map[string][32]byte
	consumed  bool
	requestID string
}

func (s *Service) PreviewDeleteBatch(ctx context.Context, a Actor, in DeleteBatchPreviewInput) (DeleteBatchPreviewView, error) {
	if err := a.check(true); err != nil {
		return DeleteBatchPreviewView{}, err
	}
	if in.Thorough == nil {
		return DeleteBatchPreviewView{}, catalogInvalid("请明确指定是否彻底删除，再预览批量删除范围")
	}
	ids := slices.Clone(in.InstanceIDs)
	slices.Sort(ids)
	if len(ids) < 1 || len(ids) > maxDeleteBatchItems {
		return DeleteBatchPreviewView{}, catalogInvalid("请提供 1 至 50 个实例")
	}
	for i, id := range ids {
		if !catalogRemoteID(id) || i > 0 && id == ids[i-1] {
			return DeleteBatchPreviewView{}, catalogInvalid("实例编号必须是互不重复的 UUID")
		}
	}
	// 先按编号持锁并逐项核对权限，任何对象未授权都不会继续预览其他项。
	// 排序加锁与克隆事件同步共用同一辅助函数，防止互相等待。
	unlock := s.lockInstancesAscending(ids...)
	defer unlock()
	rows := make([]Record, len(ids))
	for i, id := range ids {
		r, err := s.authorized(ctx, a, id, true)
		if err != nil {
			return DeleteBatchPreviewView{}, err
		}
		rows[i] = r
	}
	items := make([]DeleteBatchPreviewItem, len(rows))
	digests := make([][32]byte, len(rows))
	ready := make([]bool, len(rows))
	slots := make(chan struct{}, 8)
	var work sync.WaitGroup
	for i, r := range rows {
		work.Go(func() {
			entry := &items[i]
			entry.InstanceID, entry.Name, entry.NodeID, entry.NodeName, entry.Mode = r.ID, r.Name, r.NodeID, r.NodeName, r.Mode
			// OpenAPI 契约要求 paths 始终是数组：阻塞项也返回空数组而非 null。
			entry.Paths = []DeletePath{}
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-ctx.Done():
				entry.Blocked, entry.Reason = true, "预览超时，未能核实该实例"
				return
			}
			if digest, err := s.planDeleteBatchItem(ctx, r, *in.Thorough, entry); err == nil {
				digests[i], ready[i] = digest, true
			}
		})
	}
	work.Wait()
	now := s.now().UTC()
	out := DeleteBatchPreviewView{Thorough: *in.Thorough, NotBefore: now.Add(deleteDelay), ExpiresAt: now.Add(deleteLifetime), Items: items}
	for _, item := range items {
		if item.Blocked {
			out.BlockedCount++
		} else {
			out.ReadyCount++
		}
	}
	out.CanConfirm = out.BlockedCount == 0 && out.ReadyCount > 0
	if !out.CanConfirm {
		return out, nil
	}
	locked := map[string][32]byte{}
	for i, id := range ids {
		locked[id] = digests[i]
	}
	out.Token = operationID()
	s.deleteMu.Lock()
	defer s.deleteMu.Unlock()
	if s.deleteBatchPreviews == nil {
		s.deleteBatchPreviews = make(map[string]deleteBatchConfirmation)
	}
	for token, entry := range s.deleteBatchPreviews {
		if !now.Before(entry.expiresAt) || entry.actorID == a.User.ID && entry.sessionID == a.SessionID {
			delete(s.deleteBatchPreviews, token)
		}
	}
	s.deleteBatchPreviews[out.Token] = deleteBatchConfirmation{
		thorough: *in.Thorough, actorID: a.User.ID, sessionID: a.SessionID,
		notBefore: out.NotBefore, expiresAt: out.ExpiresAt, ids: ids, digests: locked,
	}
	return out, nil
}

// planDeleteBatchItem 复用单实例删除的核对逻辑，产出逐项范围、状态与阻塞原因。
// 只读取节点与面板记录，不派发任何动作。
func (s *Service) planDeleteBatchItem(ctx context.Context, r Record, thorough bool, entry *DeleteBatchPreviewItem) ([32]byte, error) {
	entry.DataScope = "保留游戏数据"
	if thorough {
		entry.DataScope = "彻底删除（含经核实的独占数据）"
	}
	if r.Deleting {
		entry.Blocked, entry.Reason = true, "实例已在删除流程中，请核对原删除操作"
		return [32]byte{}, ErrConflict
	}
	if err := s.ensureInstanceIdle(ctx, r.ID); err != nil {
		entry.Blocked, entry.Reason = true, "实例仍有未结束操作或部署，请核对后再试"
		return [32]byte{}, err
	}
	if busy, err := s.db.SaveBusy(ctx, r.ID); err == nil && busy {
		entry.Blocked, entry.Reason = true, "实例有未结束的 Minecraft 存档操作，请核对后再试"
		return [32]byte{}, ErrConflict
	}
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	if err != nil {
		entry.Blocked, entry.Reason = true, "无法核实实例当前运行；节点失联、维护下线或运行方不可用"
		return [32]byte{}, err
	}
	entry.State = p.State
	entry.WillStopFirst = !stoppedState(p.State)
	// 与确认阶段 deletionPlan 的运行态校验同源：启动中、停止中或未知状态
	// 在预览阶段立即阻塞，避免签发必然失败的确认令牌。
	if err := deletionStateProblem(p); err != nil {
		entry.Blocked, entry.Reason = true, "实例正在启动或停止，无法核实可删除状态，请稍后重试"
		return [32]byte{}, err
	}
	if r.Provider == instancewire.Docker && !thorough && (p.RunID != "" || r.RunID != "") {
		// 快照或上次观察带运行代次，说明该 Docker 实例至少启动过一次；
		// 保留可写层的删除会被节点明确拒绝，直接给出友好预检提示。
		entry.Blocked, entry.Reason = true, "已启动过的 Docker 实例只接受彻底删除模式，请勾选彻底删除后重试"
		return [32]byte{}, ErrConflict
	}
	paths, bindings, err := s.deletionPaths(call, r, p, thorough)
	if err != nil {
		entry.Blocked, entry.Reason = true, deletionBatchReason(err)
		return [32]byte{}, err
	}
	entry.Paths = paths
	digest, err := deleteDigest(r, p, paths, bindings)
	if err != nil {
		entry.Blocked, entry.Reason = true, "无法计算删除范围摘要，请重试"
		return [32]byte{}, err
	}
	return digest, nil
}

func deletionBatchReason(err error) string {
	switch {
	case errors.Is(err, ErrConflict):
		return err.Error()
	case errors.Is(err, store.ErrNodeMaintenance):
		return "节点正在维护，暂不能核实删除范围"
	default:
		return "暂不能核实实例目录或同节点引用，请稍后重试"
	}
}

// batchConfirmation 校验并按需消费内存确认令牌。
func (s *Service) batchConfirmation(a Actor, token string, consume bool) (deleteBatchConfirmation, error) {
	s.deleteMu.Lock()
	defer s.deleteMu.Unlock()
	c, ok := s.deleteBatchPreviews[token]
	now := s.now()
	if !ok || c.actorID != a.User.ID || c.sessionID != a.SessionID || !now.Before(c.expiresAt) {
		return deleteBatchConfirmation{}, fmt.Errorf("%w：批量删除确认无效或已过期，请重新预览", ErrConflict)
	}
	if now.Before(c.notBefore) {
		return deleteBatchConfirmation{}, fmt.Errorf("%w：批量删除确认须等待 3 秒冷静期后提交", ErrConflict)
	}
	if consume {
		if c.consumed {
			return deleteBatchConfirmation{}, fmt.Errorf("%w：批量删除确认令牌已被使用，请重新预览", ErrConflict)
		}
		c.consumed = true
		s.deleteBatchPreviews[token] = c
	}
	return c, nil
}

func (s *Service) DeleteInstanceBatch(ctx context.Context, a Actor, in DeleteBatchInput) (DeleteBatchView, error) {
	if err := a.check(true); err != nil {
		return DeleteBatchView{}, err
	}
	if !catalogRemoteID(in.RequestID) || in.Token == "" {
		return DeleteBatchView{}, catalogInvalid("请提供请求 UUID 与原预览确认令牌")
	}
	defer s.lock("delete-batch:" + in.RequestID)()
	if view, err := s.deleteBatchReplay(ctx, a, in.RequestID); !errors.Is(err, ErrNotFound) {
		return view, err
	}
	c, err := s.batchConfirmation(a, in.Token, false)
	if err != nil {
		return DeleteBatchView{}, err
	}
	if len(c.ids) == 0 || len(c.ids) > maxDeleteBatchItems {
		return DeleteBatchView{}, fmt.Errorf("%w：确认令牌内容无效，请重新预览", ErrConflict)
	}
	// 与电源批次一致：先按编号持锁，再并发只读核实；任一实例状态变化整批拒绝，绝不部分删除。
	unlock := s.lockInstancesAscending(c.ids...)
	defer unlock()
	ops := make([]operationRecord, len(c.ids))
	failed := ""
	var mu sync.Mutex
	slots := make(chan struct{}, 8)
	var work sync.WaitGroup
	setFailed := func(reason string) {
		mu.Lock()
		if failed == "" {
			failed = reason
		}
		mu.Unlock()
	}
	for i, id := range c.ids {
		work.Go(func() {
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-ctx.Done():
				setFailed("确认核实超时，请重新预览")
				return
			}
			r, err := s.authorized(ctx, a, id, true)
			if err != nil {
				setFailed("部分实例已不可访问或不存在，请重新预览")
				return
			}
			if r.Deleting {
				setFailed("部分实例已进入删除流程，请重新预览")
				return
			}
			if err := s.ensureInstanceIdle(ctx, id); err != nil {
				setFailed("部分实例仍有未结束操作，请重新预览")
				return
			}
			call, cancel := context.WithTimeout(ctx, 12*time.Second)
			defer cancel()
			p, err := s.freshInstance(call, r)
			if err != nil {
				setFailed("无法核实部分实例当前运行，请重新预览")
				return
			}
			paths, bindings, err := s.deletionPaths(call, r, p, c.thorough)
			if err != nil {
				setFailed("部分实例删除范围无法核实，请重新预览")
				return
			}
			digest, err := deleteDigest(r, p, paths, bindings)
			if err != nil || digest != c.digests[id] {
				setFailed("部分实例版本、运行态或目录范围已变化，请重新预览")
				return
			}
			op, err := s.deletionPlan(a, r, p, c.thorough, false, paths, bindings)
			if err != nil {
				setFailed("部分实例无法计划删除，请重新预览")
				return
			}
			op.DeleteBatchID = in.RequestID
			ops[i] = op
		})
	}
	work.Wait()
	if failed != "" {
		return DeleteBatchView{}, fmt.Errorf("%w：%s", ErrConflict, failed)
	}
	// 核实全部通过后才消费令牌；落库失败也不归还令牌，需重新预览。
	if _, err := s.batchConfirmation(a, in.Token, true); err != nil {
		return DeleteBatchView{}, err
	}
	batch := deleteBatchRecord{ID: in.RequestID, Thorough: c.thorough, ActorID: a.User.ID, CreatedAt: s.now().UTC(), Entries: make([]deleteBatchEntry, len(ops))}
	batch.UpdatedAt = batch.CreatedAt
	toSave := make([]store.InstanceDeleteBatchOperation, 0, len(ops))
	out := DeleteBatchView{ID: batch.ID, Thorough: batch.Thorough, CreatedAt: batch.CreatedAt, UpdatedAt: batch.UpdatedAt, Items: make([]DeleteBatchItem, len(ops))}
	for i, op := range ops {
		op.UpdatedAt = s.now().UTC()
		b, err := json.Marshal(op)
		if err != nil {
			return DeleteBatchView{}, err
		}
		toSave = append(toSave, store.InstanceDeleteBatchOperation{ID: op.ID, NodeID: op.NodeID, InstanceID: op.InstanceID, Data: b})
		batch.Entries[i] = deleteBatchEntry{DeleteBatchItem{InstanceID: op.InstanceID, Name: op.Name, OperationID: op.ID, Status: opPending, Message: "等待派发"}}
		out.Items[i] = batch.Entries[i].DeleteBatchItem
	}
	out.Status = opPending
	task, _ := out.task(batch.ActorID)
	data, err := json.Marshal(batch)
	if err != nil {
		return DeleteBatchView{}, err
	}
	if err := s.db.CreateInstanceDeleteBatch(ctx, batch.ID, data, toSave, false, task); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return DeleteBatchView{}, ErrNotFound
		}
		return DeleteBatchView{}, err
	}
	for _, op := range ops {
		s.operationAudit(ctx, &op, false)
	}
	s.record(ctx, a, "deleteInstanceBatch", fmt.Sprintf("批量删除实例（%d 个实例，%s）", len(ops), deleteBatchModeLabel(c.thorough)), "instance-delete-batch:"+batch.ID, "accepted")
	s.changed()
	return out, nil
}

func deleteBatchModeLabel(thorough bool) string {
	if thorough {
		return "彻底删除"
	}
	return "保留游戏数据"
}

// deleteBatchReplay 按 requestId 幂等返回原批次；原批次只属于原发起人。
func (s *Service) deleteBatchReplay(ctx context.Context, a Actor, id string) (DeleteBatchView, error) {
	batch, err := s.readDeleteBatch(ctx, id)
	if err != nil {
		return DeleteBatchView{}, err
	}
	if batch.ActorID != a.User.ID {
		return DeleteBatchView{}, ErrNotFound
	}
	return s.deleteBatchView(ctx, batch, a)
}

func (s *Service) readDeleteBatch(ctx context.Context, id string) (deleteBatchRecord, error) {
	data, err := s.db.InstanceDeleteBatch(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return deleteBatchRecord{}, ErrNotFound
	}
	var batch deleteBatchRecord
	if err == nil {
		err = json.Unmarshal(data, &batch)
	}
	return batch, err
}

func (s *Service) InstanceDeleteBatch(ctx context.Context, a Actor, id string) (DeleteBatchView, error) {
	if err := a.check(true); err != nil {
		return DeleteBatchView{}, err
	}
	if !catalogRemoteID(id) {
		return DeleteBatchView{}, ErrNotFound
	}
	batch, err := s.readDeleteBatch(ctx, id)
	if err != nil {
		return DeleteBatchView{}, err
	}
	view, err := s.deleteBatchView(ctx, batch, a)
	if err != nil {
		return view, err
	}
	// 查询同时让任务中心卡与批次收口保持一致；纯查询不记审计。
	// 非终态同步与 settled=0 核对在同一写事务内完成，已结算批次跳过迟到的写回。
	task, settled := view.task(batch.ActorID)
	if settled {
		err = s.db.SettleInstanceDeleteBatch(ctx, batch.ID, task)
	} else {
		err = s.db.SyncInstanceDeleteBatchTask(ctx, batch.ID, task)
	}
	s.lifecycleDiagnosticIf(ctx, "同步实例删除批次任务失败", err)
	return view, nil
}

func (s *Service) deleteBatchView(ctx context.Context, batch deleteBatchRecord, a Actor) (DeleteBatchView, error) {
	out := DeleteBatchView{ID: batch.ID, Thorough: batch.Thorough, CreatedAt: batch.CreatedAt, UpdatedAt: batch.UpdatedAt, Items: make([]DeleteBatchItem, 0, len(batch.Entries))}
	for _, entry := range batch.Entries {
		item := entry.DeleteBatchItem
		if entry.OperationID != "" {
			op, err := s.readOperation(ctx, entry.OperationID)
			if err != nil {
				return DeleteBatchView{}, err
			}
			if op.UpdatedAt.After(out.UpdatedAt) {
				out.UpdatedAt = op.UpdatedAt
			}
			view := op.view(a)
			item.Status, item.Message = view.Status, view.Message
			if item.Message == "" {
				item.Message = instanceOperationMessage(op)
			}
		}
		if item.Status == "" {
			item.Status = opPending
		}
		out.Items = append(out.Items, item)
	}
	out.task(batch.ActorID)
	return out, nil
}

// task 汇总规则与电源批次一致；返回任务卡更新与是否全部终态。
func (b *DeleteBatchView) task(owner int64) (store.ExternalTaskUpdate, bool) {
	var pending, running, done, failed, review int
	for _, item := range b.Items {
		switch item.Status {
		case opPending:
			pending++
		case opRunning:
			running++
		case opCompleted:
			done++
		case opFailed:
			failed++
		default:
			review++
		}
	}
	total := max(len(b.Items), 1)
	task := store.ExternalTaskUpdate{
		ExternalKey: "instance-delete-batch:" + b.ID,
		OwnerID:     owner, TaskType: "instance.delete.batch",
		Title:    fmt.Sprintf("批量删除实例（%d 个实例，%s）", total, deleteBatchModeLabel(b.Thorough)),
		Progress: (done + failed) * 100 / total,
		Message:  fmt.Sprintf("完成 %d，失败 %d，待核查 %d，等待 %d，运行中 %d。批次号：%s", done, failed, review, pending, running, b.ID),
	}
	switch {
	case pending == len(b.Items):
		b.Status, task.Status = opPending, "queued"
	case pending+running > 0:
		b.Status, task.Status = opRunning, "running"
	case review > 0:
		b.Status, task.Status = opReview, "interrupted"
		task.Error = "部分结果仍待核查；不会重新派发"
	case failed > 0:
		b.Status, task.Status = opFailed, "failed"
		task.Error = "并非全部实例删除成功，请核对批次结果"
	default:
		b.Status, task.Status = opCompleted, "succeeded"
	}
	return task, !opLive(b.Status)
}

func (s *Service) syncDeleteBatchTasks(ctx context.Context) error {
	rows, err := s.db.ActiveInstanceDeleteBatches(ctx)
	if err != nil {
		return err
	}
	for _, raw := range rows {
		var batch deleteBatchRecord
		if err := json.Unmarshal(raw, &batch); err != nil {
			s.lifecycleDiagnostic(ctx, "解码实例删除批次失败", err)
			continue
		}
		out, err := s.deleteBatchView(ctx, batch, Actor{})
		if err != nil {
			s.lifecycleDiagnostic(ctx, "读取实例删除批次结果失败", err)
			continue
		}
		task, settled := out.task(batch.ActorID)
		if settled {
			err = s.db.SettleInstanceDeleteBatch(ctx, batch.ID, task)
		} else {
			err = s.db.SyncInstanceDeleteBatchTask(ctx, batch.ID, task)
		}
		s.lifecycleDiagnosticIf(ctx, "同步实例删除批次任务失败", err)
	}
	return nil
}
