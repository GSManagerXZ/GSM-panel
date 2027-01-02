package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func scheduleRunIsLive(status string) bool {
	switch status {
	case "completed", "failed", "skipped", "cancelled":
		return false
	default:
		return true
	}
}

func (s *Service) runSchedules(ctx context.Context) {
	startedAt := s.now().UTC()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	defer func() {
		s.scheduleMu.Lock()
		s.scheduleStopping = true
		s.scheduleMu.Unlock()
		s.scheduleWG.Wait()
	}()
	for ctx.Err() == nil {
		if err := s.db.CompleteExhaustedInstanceSchedules(ctx, s.now().UTC()); err != nil {
			s.lifecycleDiagnostic(ctx, "收尾已耗尽的实例定时任务失败", err)
		}
		s.dispatchSaveQueue(ctx)
		s.resumeScheduleRuns(ctx, startedAt)
		s.claimDueSchedules(ctx, startedAt)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) resumeScheduleRuns(ctx context.Context, startedAt time.Time) {
	runs, err := s.db.ActiveInstanceScheduleRuns(ctx)
	if err != nil {
		s.lifecycleDiagnostic(ctx, "读取待恢复的定时任务执行失败", err)
		return
	}
	for _, row := range runs {
		if row.Status == "needsReview" && !scheduleRunHasPollableTask(row) {
			continue
		}
		s.startScheduleWorker(ctx, row.ID, startedAt)
	}
}

func scheduleRunHasPollableTask(row store.InstanceScheduleRun) bool {
	run, err := scheduleRunFromRow(row)
	if err != nil || run.Cursor < 0 || run.Cursor >= len(run.Steps) {
		return false
	}
	step := run.Steps[run.Cursor]
	return step.FinishedAt == nil && (step.SaveOperationID != "" || step.OperationID != "" || step.RequestID != "" && (step.Type == "kill" || step.Type == "command" && run.RunMode == "native"))
}

func (s *Service) startScheduleWorker(ctx context.Context, runID string, startedAt time.Time) {
	s.scheduleWork(ctx, runID, func() { s.advanceScheduleRun(ctx, runID, startedAt) })
}

func (s *Service) scheduleWork(ctx context.Context, key string, work func()) {
	if ctx.Err() != nil {
		return
	}
	s.scheduleMu.Lock()
	if s.scheduleStopping {
		s.scheduleMu.Unlock()
		return
	}
	if s.scheduleWorkers == nil {
		s.scheduleWorkers = make(map[string]struct{})
	}
	if _, exists := s.scheduleWorkers[key]; exists {
		s.scheduleMu.Unlock()
		return
	}
	s.scheduleWorkers[key] = struct{}{}
	s.scheduleWG.Go(func() {
		defer func() {
			s.scheduleMu.Lock()
			delete(s.scheduleWorkers, key)
			s.scheduleMu.Unlock()
		}()
		work()
	})
	s.scheduleMu.Unlock()
}

func (s *Service) claimDueSchedules(ctx context.Context, startedAt time.Time) {
	now := s.now().UTC()
	plans, err := s.db.DueInstanceSchedules(ctx, now, 128)
	if err != nil {
		s.lifecycleDiagnostic(ctx, "读取到期的实例定时任务失败", err)
		return
	}
	byInstance := make(map[string][]store.InstanceSchedule)
	for _, row := range plans {
		byInstance[row.InstanceID] = append(byInstance[row.InstanceID], row)
	}
	for id, rows := range byInstance {
		s.scheduleWork(ctx, "claim:"+id, func() {
			for _, row := range rows {
				if ctx.Err() != nil {
					return
				}
				if err := s.claimSchedule(ctx, row, startedAt); err != nil && !errors.Is(err, store.ErrInstanceScheduleConflict) && !errors.Is(err, store.ErrInstanceScheduleAuthorization) {
					s.lifecycleDiagnostic(ctx, "认领实例定时任务触发点失败", err)
				}
			}
		})
	}
}

func (s *Service) claimSchedule(ctx context.Context, row store.InstanceSchedule, startedAt time.Time) error {
	unlock := s.lock(row.InstanceID)
	defer unlock()
	current, err := s.db.InstanceSchedule(ctx, row.InstanceID, row.ID)
	if err != nil || current.Status != "active" || current.Version != row.Version || current.NextAt == nil || row.NextAt == nil || !current.NextAt.Equal(*row.NextAt) {
		return store.ErrInstanceScheduleConflict
	}
	plan, err := scheduleViewFromRow(current)
	if err != nil {
		return err
	}
	record, err := s.load(ctx, row.InstanceID)
	if err != nil {
		return err
	}
	actor, authErr := s.scheduleActor(ctx, current, record)
	var snapshot instancewire.Snapshot
	reason := ""
	switch {
	case authErr != nil:
		// Claim 会在同一 SQLite 写事务重新核对并暂停失效授权。
		reason = "原计划授权已失效；已停止派发并等待有权用户重新保存"
	case row.NextAt.Before(startedAt):
		reason = "面板在该触发点之后恢复，已跳过；从下一个未来时点继续"
	default:
		call, cancel := context.WithTimeout(ctx, 6*time.Second)
		snapshot, err = s.freshInstance(call, record)
		cancel()
		switch {
		case err != nil:
			reason = scheduleNodeReason(err)
		case snapshot.State == "starting" || snapshot.State == "unknown":
			reason = "实例当前状态未完成或未知，该触发点已跳过"
		}
	}

	now := s.now().UTC()
	anchor := plan.Anchor
	if anchor.IsZero() {
		anchor = current.CreatedAt
	}
	next, err := plan.Rule.Next(now, &anchor)
	if err != nil {
		return err
	}
	status, message := "running", "已开始执行并扣减本次次数"
	started := new(now)
	var finished *time.Time
	steps := make([]ScheduleRunStep, len(plan.Actions))
	for i, action := range plan.Actions {
		steps[i] = ScheduleRunStep{Index: i, Type: action.Type, Status: "pending", Message: "等待执行"}
	}
	if reason != "" {
		status, message, started = "skipped", reason, nil
		finished = new(now)
		for i := range steps {
			steps[i].Status, steps[i].Message, steps[i].FinishedAt = "skipped", reason, new(now)
		}
	}
	run := scheduleRunRecord{ScheduleRunView: ScheduleRunView{ID: uuid.NewString(), ScheduleID: row.ID, ScheduledAt: *row.NextAt,
		Status: status, Message: message, StartedAt: started, FinishedAt: finished, Steps: steps},
		InstanceID: row.InstanceID, NodeID: row.NodeID, Provider: record.Provider, RemoteID: record.RemoteID, Name: record.Name,
		ScheduleVersion: row.Version, OwnerID: row.OwnerID, OwnerRole: row.OwnerRole, OwnerName: actor.User.Username,
		Actions: append([]ScheduleAction(nil), plan.Actions...), DirectoryBackup: plan.DirectoryBackup, UpdatedAt: now}
	run.RunID, run.RunMode = snapshot.RunID, snapshot.RunMode
	runRow, err := scheduleRunToRow(run, 0, "")
	if err != nil {
		return err
	}
	skip := run
	skip.Status = "skipped"
	if reason == "" {
		skip.Message = "实例上一轮执行、电源操作仍在途，或节点已维护下线；该触发点跳过，次数保留"
	}
	skip.StartedAt, skip.FinishedAt = nil, new(now)
	for i := range skip.Steps {
		skip.Steps[i].Status, skip.Steps[i].Message, skip.Steps[i].FinishedAt = "skipped", skip.Message, new(now)
	}
	skipRow, err := scheduleRunToRow(skip, 0, "")
	if err != nil {
		return err
	}
	offline := reason != "" && authErr == nil
	var nextAt *time.Time
	if !next.IsZero() {
		nextAt = &next
	}
	claimed, err := s.db.ClaimInstanceSchedule(ctx, store.InstanceScheduleClaim{Plan: current, Run: runRow, Skip: skipRow, Offline: offline, NextAt: nextAt})
	if err != nil {
		return err
	}
	actual, err := scheduleRunFromRow(claimed)
	if err != nil {
		return err
	}
	scheduleAuditActor := Actor{User: store.User{ID: row.OwnerID, Username: plan.OwnerName, Role: row.OwnerRole}, Scheduled: true}
	target := row.InstanceID + "/" + row.ID + "/" + actual.ID
	s.record(ctx, scheduleAuditActor, "runInstanceSchedule", "执行实例定时任务：「"+record.Name+" / "+plan.Name+"」", target, actual.Status)
	if !scheduleRunIsLive(actual.Status) {
		s.recordScheduleRunFinish(ctx, actual)
		return nil
	}
	s.startScheduleWorker(ctx, claimed.ID, startedAt)
	return nil
}

func (s *Service) scheduleOwnerForRun(ctx context.Context, run scheduleRunRecord) Actor {
	return Actor{User: store.User{ID: run.OwnerID, Username: run.OwnerName, Role: run.OwnerRole}, Scheduled: true}
}

func (s *Service) saveScheduleRun(ctx context.Context, row store.InstanceScheduleRun, record scheduleRunRecord) error {
	record.UpdatedAt = s.now().UTC()
	updated, err := scheduleRunToRow(record, row.Revision, row.OperationID)
	if err != nil {
		return err
	}
	if err := s.db.UpdateInstanceScheduleRun(ctx, updated); err != nil {
		return err
	}
	return nil
}

func (s *Service) recordScheduleRunFinish(ctx context.Context, run scheduleRunRecord) {
	if scheduleRunIsLive(run.Status) && run.FinishedAt == nil {
		return
	}
	actor := s.scheduleOwnerForRun(ctx, run)
	target := run.InstanceID + "/" + run.ScheduleID + "/" + run.ID
	s.record(ctx, actor, "finishInstanceSchedule", "完成实例定时任务：「"+run.Name+" / "+run.ScheduleID+"」", target, run.Status)
}

func (s *Service) advanceScheduleRun(ctx context.Context, runID string, startedAt time.Time) {
	for steps := 0; steps < maxScheduleActions+4 && ctx.Err() == nil; steps++ {
		row, err := s.db.InstanceScheduleRun(ctx, runID)
		if err != nil {
			s.lifecycleDiagnostic(ctx, "读取原定时任务执行失败", err)
			return
		}
		if !scheduleRunIsLive(row.Status) || row.Status == "needsReview" && !scheduleRunHasPollableTask(row) {
			return
		}
		err = s.advanceScheduleRunStep(ctx, row, startedAt)
		if errors.Is(err, errScheduleAdvanceWait) {
			return
		}
		if err != nil && !errors.Is(err, store.ErrInstanceScheduleConflict) {
			s.lifecycleDiagnostic(ctx, "推进实例定时任务步骤失败", err)
			return
		}
		if errors.Is(err, store.ErrInstanceScheduleConflict) {
			return
		}
	}
}

var errScheduleAdvanceWait = errors.New("定时任务步骤等待外部结果或延迟到时")

func (s *Service) advanceScheduleRunStep(ctx context.Context, row store.InstanceScheduleRun, startedAt time.Time) error {
	current, err := s.db.InstanceScheduleRun(ctx, row.ID)
	if err != nil || current.Revision != row.Revision {
		return store.ErrInstanceScheduleConflict
	}
	run, err := scheduleRunFromRow(current)
	if err != nil {
		return err
	}
	if !scheduleRunIsLive(run.Status) || run.Status == "needsReview" && !scheduleRunHasPollableTask(current) {
		return errScheduleAdvanceWait
	}
	planRow, planErr := s.db.InstanceSchedule(ctx, run.InstanceID, run.ScheduleID)
	if planErr != nil && !errors.Is(planErr, store.ErrInstanceScheduleNotFound) {
		return planErr
	}
	if errors.Is(planErr, store.ErrInstanceScheduleNotFound) {
		return s.settleScheduleRun(ctx, store.InstanceSchedule{}, current, run, "needsReview", "原计划记录不存在；保留执行编号，不继续派发")
	}
	stalePlan := planRow.Status == "deleted" || planRow.Status == "detached" || planRow.Status == "paused" || planRow.Version != run.ScheduleVersion
	if run.Cursor >= len(run.Steps) {
		return s.settleScheduleRun(ctx, planRow, current, run, "completed", "全部定时任务动作已核对完成")
	}
	step := &run.Steps[run.Cursor]
	interrupted := step.StartedAt != nil && step.StartedAt.Before(startedAt) || run.Status == "needsReview"
	if step.SaveOperationID != "" {
		return s.pollScheduleBackup(ctx, planRow, current, run, step, stalePlan || interrupted)
	}
	if step.OperationID != "" {
		return s.advanceSchedulePowerOperation(ctx, planRow, current, run, step, stalePlan || interrupted)
	}
	if step.Type == "kill" && step.RequestID != "" {
		return s.pollScheduleKill(ctx, planRow, current, run, step, stalePlan || interrupted)
	}
	if step.Type == "command" && step.RequestID != "" {
		if run.RunMode == "native" {
			return s.completeScheduleCommand(ctx, planRow, current, run, step, stalePlan || interrupted)
		}
		return s.endUnconfirmedScheduleRun(ctx, planRow, current, run, "原终端输入未取得接受回执；请核对游戏端结果，不会重发")
	}
	if stalePlan {
		return s.cancelScheduleTail(ctx, planRow, current, run, "定时任务已编辑、删除或暂停；未派发的旧版步骤已取消")
	}
	if step.Status == "pending" && current.UpdatedAt.Before(startedAt) {
		return s.cancelScheduleTail(ctx, planRow, current, run, "面板重启时步骤尚未派发；错过的动作已跳过")
	}
	if step.Type == "delay" {
		return s.advanceScheduleDelay(ctx, planRow, current, run, step, startedAt)
	}
	defer s.lock(row.InstanceID)()
	return s.dispatchScheduleAction(ctx, planRow, current, run, step)
}

func (s *Service) advanceScheduleDelay(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, startedAt time.Time) error {
	now := s.now().UTC()
	if step.Status == "pending" {
		delay := time.Duration(run.Actions[run.Cursor].DelayMs) * time.Millisecond
		resumeAt := now.Add(delay)
		step.Status, step.Message, step.StartedAt, step.ResumeAt = "running", "等待延迟结束；期间不持有实例锁", new(now), &resumeAt
		run.Status, run.Message = "waiting", step.Message
		if err := s.saveScheduleRun(ctx, row, run); err != nil {
			return err
		}
		row.Revision++
		if delay == 0 {
			step.Status, step.Message, step.FinishedAt = "completed", "零延迟已完成", new(now)
			run.Cursor++
			run.Status = "running"
			if err := s.saveScheduleRun(ctx, row, run); err != nil {
				return err
			}
			return nil
		}
		return errScheduleAdvanceWait
	}
	if step.ResumeAt == nil {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "延迟时点缺失；未派发后续动作")
	}
	if !now.Before(*step.ResumeAt) {
		if step.StartedAt != nil && step.StartedAt.Before(startedAt) && step.ResumeAt.Before(startedAt) {
			return s.cancelScheduleTail(ctx, plan, row, run, "面板重启期间延迟已结束；错过的后续动作未派发")
		}
		step.Status, step.Message, step.FinishedAt = "completed", "延迟结束", new(now)
		run.Cursor++
		run.Status, run.Message = "running", "延迟结束，继续核对下一步"
		return s.saveScheduleRun(ctx, row, run)
	}
	return errScheduleAdvanceWait
}

func (s *Service) cancelScheduleTail(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, message string) error {
	now := s.now().UTC()
	for i := run.Cursor; i < len(run.Steps); i++ {
		if run.Steps[i].Status == "pending" || run.Steps[i].Status == "running" {
			run.Steps[i].Status, run.Steps[i].Message, run.Steps[i].FinishedAt = "cancelled", message, new(now)
		}
	}
	return s.settleScheduleRun(ctx, plan, row, run, "failed", message)
}

func (s *Service) settleScheduleRun(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, status, message string) error {
	now := s.now().UTC()
	run.Status, run.Message, run.UpdatedAt = status, message, now
	if status == "needsReview" && run.Cursor < len(run.Steps) {
		step := &run.Steps[run.Cursor]
		step.Status, step.Message = "needsReview", message
	}
	if !scheduleRunIsLive(status) {
		run.FinishedAt = new(now)
	}
	if err := s.saveScheduleRun(ctx, row, run); err != nil {
		return err
	}
	s.recordScheduleRunFinish(ctx, run)
	if status == "needsReview" {
		return errScheduleAdvanceWait
	}
	return nil
}

func (s *Service) endUnconfirmedScheduleRun(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, message string) error {
	now := s.now().UTC()
	run.FinishedAt = &now
	run.Steps[run.Cursor].FinishedAt = &now
	for i := run.Cursor + 1; i < len(run.Steps); i++ {
		run.Steps[i].Status, run.Steps[i].Message, run.Steps[i].FinishedAt = "cancelled", "原步骤结果待核查，未派发后续动作", &now
	}
	return s.settleScheduleRun(ctx, plan, row, run, "needsReview", message)
}

func (s *Service) dispatchScheduleAction(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep) error {
	if plan.Status != "active" && plan.Status != "completed" || plan.Version != run.ScheduleVersion {
		return s.cancelScheduleTail(ctx, plan, row, run, "定时任务规则已变化；未派发后续动作")
	}
	current, err := s.load(ctx, run.InstanceID)
	if err != nil || current.NodeID != run.NodeID || current.Provider != run.Provider || current.RemoteID != run.RemoteID {
		return s.cancelScheduleTail(ctx, plan, row, run, "原实例无法核实，后续步骤未派发")
	}
	actor, err := s.scheduleActor(ctx, plan, current)
	if err != nil {
		return s.cancelScheduleTail(ctx, plan, row, run, "执行授权已失效，后续步骤未派发；请由仍有权用户核对计划")
	}
	ctxCall, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	snapshot, err := s.freshInstance(ctxCall, current)
	if err != nil {
		return s.cancelScheduleTail(ctx, plan, row, run, "节点离线或无法核实原实例；本轮剩余步骤已停止，不会补发")
	}
	if snapshot.RunID != run.RunID || snapshot.RunID != "" && snapshot.RunMode != run.RunMode {
		return s.cancelScheduleTail(ctx, plan, row, run, "原运行代次已变化；后续步骤未派发")
	}
	action := run.Actions[run.Cursor]
	if action.Type == "start" || action.Type == "restart" || action.Type == "command" {
		if err := s.checkStorageWrite(ctxCall, current); err != nil {
			return s.failScheduleStep(ctx, plan, row, run, err.Error())
		}
	}
	if action.Type == "backup" {
		return s.queueScheduleBackup(ctx, plan, row, run, step, actor, action)
	}
	if (action.Type == "start" || action.Type == "restart") && s.saveWriteGuard(ctx, current.ID) != nil {
		return s.failScheduleStep(ctx, plan, row, run, "存档操作尚未完成")
	}
	switch action.Type {
	case "command":
		return s.dispatchScheduleCommand(ctx, plan, row, run, step, actor, current, snapshot, action)
	case "kill":
		if stop := priorScheduleStop(run); stop != nil && stop.Status == "running" {
			parent, err := s.readOperation(ctx, stop.OperationID)
			if err != nil || parent.ScheduleRunID != run.ID || parent.RunID != run.RunID || parent.RunMode != run.RunMode || parent.Status == opReview {
				return s.cancelScheduleTail(ctx, plan, row, run, "无法核实本轮原正常停止结果；未派发终止")
			}
			if parent.Status == opFailed {
				stop.Status, stop.Message, stop.FinishedAt = "failed", parent.Message, new(s.now().UTC())
				return s.cancelScheduleTail(ctx, plan, row, run, "原正常停止失败；未派发终止")
			}
			if stoppedState(snapshot.State) && parent.Status == opRunning {
				return errScheduleAdvanceWait
			}
			if stoppedState(snapshot.State) && parent.Status == opCompleted && parent.StopMode != "" {
				stop.Status, stop.Message, stop.FinishedAt = "completed", "已核实原停止任务退出回执", new(s.now().UTC())
				return s.skipScheduleStep(ctx, plan, row, run, step, "原运行已停止，终止动作跳过")
			}
			if snapshot.State != "stopping" || liveStop(parent) == nil {
				return s.cancelScheduleTail(ctx, plan, row, run, "原正常停止等待状态已变化；未派发终止")
			}
			return s.queueSchedulePower(ctx, plan, row, run, step, actor, current, snapshot, "forceStop", parent.ID)
		}
		if snapshot.State != "running" || snapshot.RunID == "" {
			return s.skipScheduleStep(ctx, plan, row, run, step, "当前没有可核实的活动代次，终止动作跳过")
		}
		return s.dispatchScheduleKill(ctx, plan, row, run, step, current, snapshot)
	case "start":
		if snapshot.State == "running" {
			return s.skipScheduleStep(ctx, plan, row, run, step, "实例已在运行，开启动作跳过")
		}
		if !stoppedState(snapshot.State) {
			return s.skipScheduleStep(ctx, plan, row, run, step, "当前实例状态不适合开启，动作跳过")
		}
		return s.queueSchedulePower(ctx, plan, row, run, step, actor, current, snapshot, "start", "")
	case "stop":
		if stoppedState(snapshot.State) {
			return s.skipScheduleStep(ctx, plan, row, run, step, "实例已停止，正常停止动作跳过")
		}
		if snapshot.State != "running" || snapshot.RunID == "" {
			return s.skipScheduleStep(ctx, plan, row, run, step, "当前实例状态不适合正常停止，动作跳过")
		}
		return s.queueSchedulePower(ctx, plan, row, run, step, actor, current, snapshot, "stop", "")
	case "restart":
		if !stoppedState(snapshot.State) && (snapshot.State != "running" || snapshot.RunID == "") {
			return s.skipScheduleStep(ctx, plan, row, run, step, "当前实例状态不适合重启，动作跳过")
		}
		return s.queueSchedulePower(ctx, plan, row, run, step, actor, current, snapshot, "restart", "")
	default:
		return s.settleScheduleRun(ctx, plan, row, run, "failed", "动作类型无效；后续步骤未派发")
	}
}

func (s *Service) skipScheduleStep(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, message string) error {
	now := s.now().UTC()
	step.Status, step.Message, step.FinishedAt = "skipped", message, new(now)
	run.Cursor++
	run.Status, run.Message = "running", message
	if run.Cursor >= len(run.Steps) {
		return s.settleScheduleRun(ctx, plan, row, run, "completed", "执行完毕；部分动作因运行状态不适用而跳过")
	}
	return s.saveScheduleRun(ctx, row, run)
}

func (s *Service) dispatchScheduleCommand(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, actor Actor, current Record, snapshot instancewire.Snapshot, action ScheduleAction) error {
	if snapshot.State != "running" || snapshot.RunID == "" || snapshot.RunID != run.RunID {
		return s.skipScheduleStep(ctx, plan, row, run, step, "当前运行状态或代次不适合发送命令，动作跳过")
	}
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, current.NodeID)
	if err != nil {
		return s.cancelScheduleTail(ctx, plan, row, run, scheduleNodeReason(err)+"；命令未发送")
	}
	mode := caps.ByMode[snapshot.RunMode]
	terminal := snapshot.RunMode == "pty" || snapshot.RunMode == "docker"
	gateway, terminalGateway := s.wire.(terminalSender)
	if terminal {
		if !mode.SendCommand || !snapshot.Terminal || !terminalGateway {
			return s.cancelScheduleTail(ctx, plan, row, run, "当前运行未提供可核实的终端输入通道，命令未发送")
		}
	} else if snapshot.RunMode != "native" || !mode.ManagedStdin || !mode.SendCommand || !snapshot.RunManagedStdin {
		return s.cancelScheduleTail(ctx, plan, row, run, "当前原生运行未提供受管 stdin；请核对插件与 Runner，启用后重新启动实例")
	}
	requestID := uuid.NewString()
	now := s.now().UTC()
	step.Status, step.Message, step.RequestID, step.StartedAt = "needsReview", "原输入意图已保存，正在等待一次接受回执；不会重复发送", requestID, new(now)
	run.Status, run.Message = "running", step.Message
	if err := s.saveRunDispatch(ctx, row, run); err != nil {
		if errors.Is(err, store.ErrInstanceScheduleBusy) {
			step.RequestID = ""
			return s.skipScheduleStep(ctx, plan, row, run, step, "实例仍有未结束的电源操作，命令未发送")
		}
		if errors.Is(err, store.ErrInstanceScheduleAuthorization) || errors.Is(err, store.ErrNodeMaintenance) {
			step.RequestID, step.Status = "", "pending"
			return s.cancelScheduleTail(ctx, plan, row, run, "执行授权或节点状态已变化，命令未发送")
		}
		return err
	}
	row.Revision++
	if terminal {
		accepted, err := gateway.SendTerminalCommand(call, current.NodeID, current.Provider, current.RemoteID, snapshot.RunID, action.Text)
		if instancewire.NotDispatched(err) {
			return s.failScheduleStep(ctx, plan, row, run, "未连上原代次终端，命令未发送")
		}
		outcome := "accepted"
		var saved error
		if err != nil || accepted != 1 {
			outcome = "needsReview"
			saved = s.endUnconfirmedScheduleRun(ctx, plan, row, run, "终端输入结果不明；请核对游戏端结果，不会重发")
		} else {
			saved = s.completeScheduleStep(ctx, plan, row, run, step, "原终端已接受输入；游戏内执行结果由游戏报告", false)
		}
		if saved == nil || errors.Is(saved, errScheduleAdvanceWait) {
			s.record(ctx, actor, "sendInstanceScheduledCommand", "发送实例定时命令：「"+current.Name+"」", run.InstanceID+"/"+run.ScheduleID+"/"+run.ID+fmt.Sprintf("/%d", step.Index), outcome)
		}
		return saved
	}
	taskID, err := s.wire.Submit(call, current.NodeID, current.Provider, "instance.sendCommand", requestID,
		map[string]any{"instanceId": current.RemoteID, "runId": snapshot.RunID, "text": action.Text})
	if instancewire.DefiniteRejection(err) {
		return s.failScheduleStep(ctx, plan, row, run, "节点未受理受管 stdin 请求，未自动重试")
	}
	if err != nil || taskID == "" {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "受管 stdin 请求未取得可信任务回执；只核对原编号，不会重发")
	}
	step.TaskID, step.Status, step.Message = taskID, "running", "已受理原生输入任务，正在核对写入回执"
	return s.waitScheduleRun(ctx, row, run, step.Message)
}

func (s *Service) waitScheduleRun(ctx context.Context, row store.InstanceScheduleRun, run scheduleRunRecord, message string) error {
	if run.Status != "needsReview" {
		run.Status = "waiting"
	}
	run.Message = message
	if err := s.saveScheduleRun(ctx, row, run); err != nil {
		return err
	}
	return errScheduleAdvanceWait
}

func (s *Service) failScheduleStep(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, message string) error {
	step := &run.Steps[run.Cursor]
	step.Status, step.Message, step.FinishedAt = "failed", message, new(s.now().UTC())
	return s.cancelScheduleTail(ctx, plan, row, run, message)
}

func (s *Service) saveRunDispatch(ctx context.Context, row store.InstanceScheduleRun, run scheduleRunRecord) error {
	run.UpdatedAt = s.now().UTC()
	updated, err := scheduleRunToRow(run, row.Revision, row.OperationID)
	if err != nil {
		return err
	}
	return s.db.SaveInstanceScheduleDispatch(ctx, updated)
}

func (s *Service) dispatchScheduleKill(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, current Record, snapshot instancewire.Snapshot) error {
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, current.NodeID)
	if err != nil {
		return s.cancelScheduleTail(ctx, plan, row, run, scheduleNodeReason(err)+"；未派发终止")
	}
	if !caps.ByMode[snapshot.RunMode].Kill || !caps.SupportsAction(run.Provider, "instance.kill", true) {
		return s.failScheduleStep(ctx, plan, row, run, "当前进程插件或 Runner 不支持直接终止，未派发；请升级后核对计划")
	}
	requestID := uuid.NewString()
	now := s.now().UTC()
	step.Status, step.Message, step.RequestID, step.StartedAt = "needsReview", "直接终止意图已持久化；等待原任务回执，不会重发", requestID, new(now)
	run.Status, run.Message = "running", step.Message
	if err := s.saveRunDispatch(ctx, row, run); err != nil {
		if errors.Is(err, store.ErrInstanceScheduleBusy) {
			step.RequestID = ""
			return s.skipScheduleStep(ctx, plan, row, run, step, "实例仍有未结束操作，终止未派发")
		}
		if errors.Is(err, store.ErrInstanceScheduleAuthorization) || errors.Is(err, store.ErrNodeMaintenance) {
			step.RequestID, step.Status = "", "pending"
			return s.cancelScheduleTail(ctx, plan, row, run, "执行授权或节点状态已变化，终止未派发")
		}
		return err
	}
	row.Revision++
	taskID, err := s.wire.Submit(call, current.NodeID, current.Provider, "instance.kill", requestID, map[string]any{"instanceId": current.RemoteID, "runId": snapshot.RunID})
	if instancewire.DefiniteRejection(err) {
		return s.failScheduleStep(ctx, plan, row, run, "节点未受理原代次终止请求，未自动重试")
	}
	if err != nil || taskID == "" {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "终止请求回执不明；仅按原编号核对，不会重发")
	}
	step.TaskID, step.Status, step.Message = taskID, "running", "原代次终止已受理，正在核对同一任务回执"
	return s.waitScheduleRun(ctx, row, run, step.Message)
}

func (s *Service) pollScheduleKill(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, stale bool) error {
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	result, err := s.wire.Task(call, run.NodeID, run.Provider, "instance.kill", step.RequestID, step.TaskID)
	if err != nil {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "无法读取原终止任务；按原 requestId/任务编号核对，不会重发")
	}
	if result.TaskID != "" && step.TaskID == "" {
		step.TaskID = result.TaskID
	}
	if result.State == "unknown" && step.TaskID != "" {
		out, err := s.wire.Call(call, run.NodeID, run.Provider, "instance.operation", uuid.NewString(), map[string]any{"taskId": step.TaskID})
		if err == nil && scheduleKillReceipt(out, run) {
			result.State, result.Result = "succeeded", out
		}
	}
	switch result.State {
	case "running":
		step.Message = "原终止任务仍在运行；不会重发"
		return s.waitScheduleRun(ctx, row, run, step.Message)
	case "succeeded":
		if !scheduleKillReceipt(result.Result, run) {
			return s.endUnconfirmedScheduleRun(ctx, plan, row, run, "终止任务回执未证明原代次退出；不会重发")
		}
		saved := s.completeScheduleStep(ctx, plan, row, run, step, "已核实节点强制结束原运行代次", stale)
		if saved == nil {
			s.record(ctx, s.scheduleOwnerForRun(ctx, run), "killInstance", "终止实例：「"+run.Name+"」", run.InstanceID+"/"+run.ScheduleID+"/"+run.ID, "forced")
		}
		return saved
	case "failed":
		return s.failScheduleStep(ctx, plan, row, run, "节点报告原终止任务失败；未继续后续动作")
	default:
		if result.TerminalUnknown {
			return s.endUnconfirmedScheduleRun(ctx, plan, row, run, "原终止任务结果不明；保留原编号供核查，不会重发")
		}
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "节点未给出确定的原终止结果；不会重发")
	}
}

func scheduleKillReceipt(result map[string]any, run scheduleRunRecord) bool {
	snapshot, err := instancewire.DecodeSnapshot(run.Provider, result)
	return err == nil && snapshot.ID == run.RemoteID && snapshot.RunID == run.RunID && snapshot.RunMode == run.RunMode &&
		stoppedState(snapshot.State) && str(result, "stopMode") == "forced"
}

func priorScheduleStop(run scheduleRunRecord) *ScheduleRunStep {
	i := run.Cursor
	if i >= 2 && run.Steps[i].Type == "kill" && run.Steps[i-1].Type == "delay" && run.Steps[i-2].Type == "stop" {
		return &run.Steps[i-2]
	}
	return nil
}

func (s *Service) queueSchedulePower(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, actor Actor, current Record, snapshot instancewire.Snapshot, action, parentID string) error {
	var op operationRecord
	var err error
	if action == "forceStop" {
		op, err = s.planForcePower(ctx, actor, current)
	} else {
		op, err = s.planPower(ctx, actor, current, action, false)
	}
	if err != nil {
		return s.failScheduleStep(ctx, plan, row, run, "当前电源操作或节点状态无法核实，未派发；请刷新实例状态")
	}
	if op.RunID != run.RunID || op.RunMode != run.RunMode || op.OriginalOperationID != parentID || op.RemoteRevision != snapshot.Revision {
		return s.failScheduleStep(ctx, plan, row, run, "原代次、实例版本或正常停止操作已变化，未派发电源操作")
	}
	op.ScheduleRunID = run.ID
	op.ActorID, op.ActorName, op.ActorRole, op.ActorIP = actor.User.ID, actor.User.Username, actor.User.Role, actor.IP
	step.Status, step.Message, step.OperationID, step.StartedAt = "running", "已保存面板原操作，等待节点回执", op.ID, new(s.now().UTC())
	run.Status, run.Message = "waiting", step.Message
	updated, err := scheduleRunToRow(run, row.Revision, op.ID)
	if err != nil {
		return err
	}
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	opRow := store.InstancePowerBatchOperation{ID: op.ID, NodeID: op.NodeID, InstanceID: op.InstanceID, Data: data}
	if err := s.db.SaveInstanceSchedulePower(ctx, updated, opRow); err != nil {
		if errors.Is(err, store.ErrInstanceScheduleBusy) || errors.Is(err, store.ErrInstanceScheduleConflict) || errors.Is(err, store.ErrInstanceScheduleAuthorization) || errors.Is(err, store.ErrNodeMaintenance) {
			step.OperationID = ""
			return s.failScheduleStep(ctx, plan, row, run, "执行授权、计划版本或实例状态已变化，电源步骤未派发")
		}
		return err
	}
	s.operationAudit(ctx, &op, false)
	s.changed()
	return errScheduleAdvanceWait
}

func (s *Service) advanceSchedulePowerOperation(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, stale bool) error {
	op, err := s.readOperation(ctx, step.OperationID)
	if err != nil {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "无法读取原面板电源操作；保留 operationId，不重发")
	}
	if op.ScheduleRunID != run.ID || op.RemoteID != run.RemoteID || op.NodeID != run.NodeID || op.Provider != run.Provider || op.RunID != run.RunID {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "原电源操作与本次执行或运行代次不符；未继续派发")
	}
	if len(op.Steps) == 1 && op.Steps[0].Status != opPending {
		step.RequestID, step.TaskID = op.Steps[0].RequestID, op.Steps[0].TaskID
	}
	if op.Status == opPending || op.Status == opRunning {
		if !stale && step.Type == "stop" && op.Status == opRunning && run.Cursor+2 < len(run.Steps) &&
			run.Steps[run.Cursor+1].Type == "delay" && run.Steps[run.Cursor+2].Type == "kill" {
			original := liveStop(op)
			if original != nil && original.Status == opRunning && original.TaskID != "" {
				call, cancel := context.WithTimeout(ctx, 6*time.Second)
				snapshot, getErr := s.wire.Get(call, run.NodeID, run.Provider, run.RemoteID)
				cancel()
				if getErr == nil && snapshot.ID == run.RemoteID && snapshot.RunID == run.RunID && snapshot.RunMode == run.RunMode && snapshot.State == "stopping" {
					step.Message = "已核实原正常停止正在等待退出；延迟结束后继续核对该停止操作"
					run.Cursor++
					run.Status, run.Message = "running", step.Message
					return s.saveScheduleRun(ctx, row, run)
				}
			}
		}
		return s.waitScheduleRun(ctx, row, run, "等待核对原面板生命周期操作")
	}
	if op.Status == opReview {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "原面板电源操作待核查；未继续或重发")
	}
	if op.Action == "forceStop" {
		stop := priorScheduleStop(run)
		parent, err := s.readOperation(ctx, op.OriginalOperationID)
		if err != nil || stop == nil || parent.ID != stop.OperationID || parent.ScheduleRunID != run.ID || parent.RunID != run.RunID {
			return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "无法核实本轮的原正常停止回执")
		}
		if parent.StopMode != "" {
			stop.Status, stop.Message, stop.FinishedAt = "completed", "已核实同代次原停止任务退出回执", new(s.now().UTC())
		}
		if op.Status == opFailed && parent.StopMode == "exited" {
			return s.skipScheduleStep(ctx, plan, row, run, step, "原停止已证明自然退出；终止未产生效果")
		}
	}
	if op.Status == opFailed {
		return s.failScheduleStep(ctx, plan, row, run, op.Message)
	}
	if op.Status != opCompleted {
		return errScheduleAdvanceWait
	}
	message := "原电源操作已核实完成"
	if step.Type == "start" || step.Type == "restart" {
		if op.ResultRunID == "" || op.ResultRunMode == "" {
			return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "原开启回执缺少可信新运行代次，后续动作未派发")
		}
		run.RunID, run.RunMode = op.ResultRunID, op.ResultRunMode
		message = "已核实原开启回执中的新运行代次"
	}
	return s.completeScheduleStep(ctx, plan, row, run, step, message, stale)
}

func (s *Service) completeScheduleCommand(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, stale bool) error {
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	result, err := s.wire.Task(call, run.NodeID, run.Provider, "instance.sendCommand", step.RequestID, step.TaskID)
	if err != nil {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "无法读取原受管输入任务；按原编号核对，不会重发")
	}
	if result.TaskID != "" && step.TaskID == "" {
		step.TaskID = result.TaskID
	}
	if result.State == "running" {
		return s.waitScheduleRun(ctx, row, run, "正在核对原受管 stdin 回执")
	}
	if result.State == "unknown" && !result.TerminalUnknown {
		return s.settleScheduleRun(ctx, plan, row, run, "needsReview", "输入任务结果未知；继续查询原编号，不会重发")
	}
	delivery := nativeCommandDelivery(result.Result, run.RemoteID, run.RunID, run.Actions[run.Cursor].Text)
	var saved error
	switch {
	case result.State == "succeeded" && delivery == "written":
		saved = s.completeScheduleStep(ctx, plan, row, run, step, "节点确认输入完整写入；游戏内执行结果由游戏报告", stale)
	case result.State == "succeeded" && delivery == "not_written":
		saved = s.failScheduleStep(ctx, plan, row, run, "节点确认没有写入命令；后续动作未派发")
	case result.State == "failed":
		delivery = "failed"
		saved = s.failScheduleStep(ctx, plan, row, run, "节点报告原输入任务失败；未继续后续动作")
	default:
		delivery = "needsReview"
		saved = s.endUnconfirmedScheduleRun(ctx, plan, row, run, "原输入未获完整写入证明，可能部分写入；请核对游戏端结果，不会重发")
	}
	if saved == nil || errors.Is(saved, errScheduleAdvanceWait) {
		s.record(ctx, s.scheduleOwnerForRun(ctx, run), "sendInstanceScheduledCommand", "发送实例定时命令：「"+run.Name+"」", run.InstanceID+"/"+run.ScheduleID+"/"+run.ID+fmt.Sprintf("/%d", step.Index), delivery)
	}
	return saved
}

func (s *Service) completeScheduleStep(ctx context.Context, plan store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, message string, interrupted bool) error {
	step.Status, step.Message, step.FinishedAt = "completed", message, new(s.now().UTC())
	run.Cursor++
	run.Status, run.Message = "running", message
	if run.Cursor >= len(run.Steps) {
		return s.settleScheduleRun(ctx, plan, row, run, "completed", "全部定时任务动作已核对完成")
	}
	if interrupted {
		return s.cancelScheduleTail(ctx, plan, row, run, "已核实原派发结果；计划已变化或执行曾中断，其余步骤未派发")
	}
	return s.saveScheduleRun(ctx, row, run)
}

func nativeCommandDelivery(result map[string]any, instanceID, runID, text string) string {
	if result == nil || result["instanceId"] != instanceID || result["runId"] != runID {
		return "unknown"
	}
	delivery, _ := result["delivery"].(string)
	bytesWritten, ok := result["bytesWritten"].(float64)
	switch delivery {
	case "not_written":
		if ok && bytesWritten == 0 {
			return delivery
		}
	case "written":
		if ok && bytesWritten == float64(len(text)+1) {
			return delivery
		}
	}
	return "unknown"
}
