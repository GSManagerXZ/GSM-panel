package instances

import (
	"context"
	"errors"
	"time"
)

const defaultExpiryDeleteDays = 7

func deletionDue(r Record, now time.Time) bool {
	if !r.AutoDelete || r.ExpiresAt == nil {
		return false
	}
	days := r.DeleteAfterDays
	if days == 0 {
		days = defaultExpiryDeleteDays
	}
	if days < 0 {
		return false
	}
	return !now.Before(r.ExpiresAt.UTC().AddDate(0, 0, days))
}

func sameExpiry(op operationRecord, r Record) bool {
	return r.Version == op.Version && r.ExpiresAt != nil && op.ExpiresAt != nil && r.ExpiresAt.Equal(*op.ExpiresAt)
}

func (s *Service) scheduleExpiry(ctx context.Context, id string) error {
	r, err := s.load(ctx, id)
	if err != nil {
		return err
	}
	now := s.now()
	if r.Deleting || r.RemoteID == "" || !expiredAt(r, now) {
		return nil
	}
	// 原任务仍在途或结果未确认时，不能提交另一条停止、启动或删除。
	if err = s.ensureInstanceIdle(ctx, id); err != nil {
		if err == ErrConflict {
			return nil
		}
		return err
	}
	previous, err := s.operations(ctx, id, false)
	if err != nil {
		return err
	}
	stopAttempted, stopConfirmed := false, false
	for _, op := range previous {
		if !op.Automatic || !sameExpiry(op, r) {
			continue
		}
		if op.Action == "delete" {
			return nil
		}
		if op.Action == "expire" {
			stopAttempted = true
			stopConfirmed = op.Status == opCompleted
		}
	}
	if !stopAttempted {
		s.disableExpiredEvents(ctx, r)
		op := s.newOperation(Actor{}, r, "expire", true)
		op.Message = "到期，待停机：先核实节点和原代次"
		addStep(&op, stopAction(r.Provider), "")
		return s.enqueueOperation(ctx, &op)
	}
	if !deletionDue(r, now) {
		return nil
	}
	if err := s.checkTunnelsRevoked(ctx, r.ID); err != nil {
		if errors.Is(err, ErrConflict) {
			return nil
		}
		return err
	}
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	// 失败结论不自动重发；如果管理员随后已安全停机，可继续核对到期清理。
	if err != nil || !stopConfirmed && !stoppedState(p.State) {
		return nil
	}
	defer s.lock("dirs:" + r.NodeID)()
	paths, bindings, err := s.deletionPaths(call, r, p, true)
	if errors.Is(err, ErrConflict) {
		// 明确无法确认范围时留可追踪的结论，不循环尝试或丢失失败原因。
		op := s.newOperation(Actor{}, r, "delete", true)
		op.Thorough, op.Status, op.Message = true, opFailed, err.Error()+"；未派发删除，实例及数据仍保留"
		op.Steps = []OperationStepView{{Action: "verifyDeletionScope", Status: opFailed, Message: op.Message}}
		return s.enqueueOperation(ctx, &op)
	}
	if err != nil {
		return err
	}
	op, err := s.deletionPlan(Actor{}, r, p, true, true, paths, bindings)
	if err != nil {
		return err
	}
	return s.enqueueOperation(ctx, &op)
}

// 到期停机前尽力关闭节点上的崩溃重启和自启动，避免停机后被重拉起；
// 失败只留诊断，绝不阻塞到期停机本身。
func (s *Service) disableExpiredEvents(ctx context.Context, r Record) {
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		s.lifecycleDiagnostic(ctx, "到期停机前核实实例事件能力失败", err)
		return
	}
	if !caps.ByMode[r.Mode].Events {
		return
	}
	payload, err := eventsPayload(EventPolicy{CrashRestart: CrashRestartPolicy{
		Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}})
	if err != nil {
		s.lifecycleDiagnostic(ctx, "到期停机前编码实例事件策略失败", err)
		return
	}
	if _, err = s.wire.Call(call, r.NodeID, r.Provider, "instance.events.save", operationID(),
		map[string]any{"instanceId": r.RemoteID, "events": payload, "resetCircuit": false}); err != nil {
		s.lifecycleDiagnostic(ctx, "到期停机前关闭实例事件策略失败", err)
	}
}
