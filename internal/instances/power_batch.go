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

	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const maxPowerBatchItems = 50

type PowerBatchInput struct {
	RequestID   string   `json:"requestId"`
	InstanceIDs []string `json:"instanceIds"`
	Action      string   `json:"action"`
}

type PowerBatchItem struct {
	InstanceID string `json:"instanceId"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Message    string `json:"message"`
}

type PowerBatchView struct {
	ID     string           `json:"id"`
	Action string           `json:"action"`
	Status string           `json:"status"`
	Items  []PowerBatchItem `json:"items"`
}

type powerBatchEntry struct {
	PowerBatchItem
	OperationID string `json:",omitempty"`
}

type powerBatchRecord struct {
	ID, Action string
	ActorID    int64
	Entries    []powerBatchEntry
}

func (s *Service) BatchPower(ctx context.Context, a Actor, in PowerBatchInput) (PowerBatchView, error) {
	if err := a.check(false); err != nil {
		return PowerBatchView{}, err
	}
	if !catalogRemoteID(in.RequestID) || !isPower(in.Action) || len(in.InstanceIDs) < 1 || len(in.InstanceIDs) > maxPowerBatchItems {
		return PowerBatchView{}, catalogInvalid("请提供请求 UUID、有效电源动作与 1 至 50 个实例")
	}
	ids := slices.Clone(in.InstanceIDs)
	slices.Sort(ids)
	for i, id := range ids {
		if !catalogRemoteID(id) || i > 0 && id == ids[i-1] {
			return PowerBatchView{}, catalogInvalid("实例编号必须是互不重复的 UUID")
		}
	}
	defer s.lock("power-batch:" + in.RequestID)()
	batch, err := s.readPowerBatch(ctx, in.RequestID)
	if err == nil {
		if a.User.ID != batch.ActorID {
			return PowerBatchView{}, ErrNotFound
		}
		if err := s.checkPowerBatchAccess(ctx, a, batch); err != nil {
			return PowerBatchView{}, err
		}
		if batch.Action != in.Action || len(batch.Entries) != len(ids) {
			return PowerBatchView{}, ErrConflict
		}
		for i, entry := range batch.Entries {
			if entry.InstanceID != ids[i] {
				return PowerBatchView{}, ErrConflict
			}
		}
		return s.powerBatchView(ctx, batch, a)
	}
	if !errors.Is(err, ErrNotFound) {
		return PowerBatchView{}, err
	}

	batch = powerBatchRecord{ID: in.RequestID, Action: in.Action, ActorID: a.User.ID, Entries: make([]powerBatchEntry, len(ids))}
	rows := make([]Record, len(ids))
	// 按编号持锁并逐项核对权限，任何对象未授权都不会受理其他项。
	for i, id := range ids {
		defer s.lock(id)()
		r, err := s.authorized(ctx, a, id, false)
		if err != nil {
			return PowerBatchView{}, err
		}
		rows[i] = r
	}

	ops := s.planPowerBatch(ctx, a, batch, rows)
	// 调用节点只做读取。事务提交前重新检查会话、分配与到期。
	for _, id := range ids {
		if _, err := s.authorized(ctx, a, id, false); err != nil {
			return PowerBatchView{}, err
		}
	}
	toSave := make([]store.InstancePowerBatchOperation, 0, len(ops))
	out := PowerBatchView{ID: batch.ID, Action: batch.Action, Items: make([]PowerBatchItem, len(ids))}
	for i, op := range ops {
		entry := batch.Entries[i]
		if op.ID != "" {
			op.UpdatedAt = s.now().UTC()
			b, err := json.Marshal(op)
			if err != nil {
				return PowerBatchView{}, err
			}
			toSave = append(toSave, store.InstancePowerBatchOperation{ID: op.ID, NodeID: op.NodeID, InstanceID: op.InstanceID, Data: b})
		}
		out.Items[i] = entry.PowerBatchItem
	}
	task, settled := out.task(batch.ActorID)
	b, err := json.Marshal(batch)
	if err != nil {
		return PowerBatchView{}, err
	}
	if err := s.db.CreateInstancePowerBatch(ctx, batch.ID, b, toSave, settled, task); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PowerBatchView{}, ErrNotFound
		}
		return PowerBatchView{}, err
	}
	for _, op := range ops {
		if op.ID != "" {
			s.operationAudit(ctx, &op, false)
		}
	}
	s.changed()
	return out, nil
}

func (s *Service) planPowerBatch(ctx context.Context, a Actor, batch powerBatchRecord, rows []Record) []operationRecord {
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	ops := make([]operationRecord, len(rows))
	slots := make(chan struct{}, 8)
	var work sync.WaitGroup
	for i, r := range rows {
		work.Go(func() {
			entry := &batch.Entries[i]
			entry.InstanceID, entry.Name = r.ID, r.Name
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-call.Done():
				entry.Status, entry.Message = opFailed, powerBatchPlanMessage(call.Err())
				return
			}
			var op operationRecord
			var err error
			if batch.Action == "forceStop" {
				op, err = s.planForcePower(call, a, r)
			} else {
				op, err = s.planPower(call, a, r, batch.Action, false)
			}
			if err != nil {
				entry.Status, entry.Message = opFailed, powerBatchPlanMessage(err)
				return
			}
			op.PowerBatchID = batch.ID
			ops[i] = op
			entry.OperationID, entry.Status, entry.Message = op.ID, opPending, "等待派发"
			if op.Name != "" {
				entry.Name = op.Name
			}
		})
	}
	work.Wait()
	return ops
}

func powerBatchPlanMessage(err error) string {
	switch {
	case errors.Is(err, ErrConflict):
		return err.Error() + "；本次未派发"
	case errors.Is(err, store.ErrNodeMaintenance):
		return "节点正在维护，本次未派发；请在恢复连接后核对实例状态"
	case errors.Is(err, nodes.ErrOffline), errors.Is(err, context.DeadlineExceeded):
		return "未能及时连接节点，本次未派发；请在恢复连接后核对实例状态"
	default:
		return "无法核实实例或节点的当前状态，本次未派发；请刷新后核对"
	}
}

func (s *Service) readPowerBatch(ctx context.Context, id string) (batch powerBatchRecord, err error) {
	data, err := s.db.InstancePowerBatch(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return batch, ErrNotFound
	}
	if err == nil {
		err = json.Unmarshal(data, &batch)
	}
	return batch, err
}

func (s *Service) InstancePowerBatch(ctx context.Context, a Actor, id string) (PowerBatchView, error) {
	if err := a.check(false); err != nil {
		return PowerBatchView{}, err
	}
	if !catalogRemoteID(id) {
		return PowerBatchView{}, ErrNotFound
	}
	batch, err := s.readPowerBatch(ctx, id)
	if err != nil {
		return PowerBatchView{}, err
	}
	if err := s.checkPowerBatchAccess(ctx, a, batch); err != nil {
		return PowerBatchView{}, err
	}
	return s.powerBatchView(ctx, batch, a)
}

func (s *Service) checkPowerBatchAccess(ctx context.Context, a Actor, batch powerBatchRecord) error {
	if a.User.Role == "admin" {
		return nil
	}
	if a.User.ID != batch.ActorID {
		return ErrNotFound
	}
	for _, entry := range batch.Entries {
		if _, err := s.authorized(ctx, a, entry.InstanceID, false); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) powerBatchView(ctx context.Context, batch powerBatchRecord, a Actor) (PowerBatchView, error) {
	if len(batch.Entries) == 0 || !isPower(batch.Action) {
		return PowerBatchView{}, errors.New("保存的电源批次缺少动作或目标")
	}
	out := PowerBatchView{ID: batch.ID, Action: batch.Action, Items: make([]PowerBatchItem, 0, len(batch.Entries))}
	for _, entry := range batch.Entries {
		item := entry.PowerBatchItem
		if entry.OperationID != "" {
			op, err := s.readOperation(ctx, entry.OperationID)
			if err != nil {
				return PowerBatchView{}, err
			}
			view := op.view(a)
			item.Status, item.Message = view.Status, view.Message
			if item.Message == "" {
				item.Message = instanceOperationMessage(op)
			}
		}
		out.Items = append(out.Items, item)
	}
	out.task(batch.ActorID)
	return out, nil
}

func (b *PowerBatchView) task(owner int64) (store.ExternalTaskUpdate, bool) {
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
	kind, label := instanceOperationMeta(operationRecord{OperationView: OperationView{Action: b.Action}})
	total := len(b.Items)
	task := store.ExternalTaskUpdate{
		ExternalKey: "instance-power-batch:" + b.ID,
		OwnerID:     owner, TaskType: kind + ".batch",
		Title:    fmt.Sprintf("批量%s（%d 个实例）", label, total),
		Progress: (done + failed) * 100 / total,
		Message:  fmt.Sprintf("完成 %d，失败 %d，待核查 %d，等待 %d，运行中 %d。批次号：%s", done, failed, review, pending, running, b.ID),
	}
	switch {
	case pending == total:
		b.Status, task.Status = opPending, "queued"
	case pending+running > 0:
		b.Status, task.Status = opRunning, "running"
	case review > 0:
		b.Status, task.Status = opReview, "interrupted"
		task.Error = "部分结果仍待核查；不会重新派发"
	case failed > 0:
		b.Status, task.Status = opFailed, "failed"
		task.Error = "并非全部实例执行成功，请核对批次结果"
	default:
		b.Status, task.Status = opCompleted, "succeeded"
	}
	return task, !opLive(b.Status)
}

func (s *Service) syncPowerBatchTasks(ctx context.Context) error {
	rows, err := s.db.ActiveInstancePowerBatches(ctx)
	if err != nil {
		return err
	}
	for _, b := range rows {
		var batch powerBatchRecord
		if err := json.Unmarshal(b, &batch); err != nil {
			s.lifecycleDiagnostic(ctx, "解码实例电源批次失败", err)
			continue
		}
		out, err := s.powerBatchView(ctx, batch, Actor{})
		if err != nil {
			s.lifecycleDiagnostic(ctx, "读取实例电源批次结果失败", err)
			continue
		}
		task, settled := out.task(batch.ActorID)
		if settled {
			err = s.db.SettleInstancePowerBatch(ctx, batch.ID, task)
		} else {
			_, err = s.db.SyncExternalTask(ctx, task)
		}
		s.lifecycleDiagnosticIf(ctx, "同步实例电源批次任务失败", err)
	}
	return nil
}
