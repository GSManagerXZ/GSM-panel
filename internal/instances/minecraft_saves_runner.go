package instances

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"time"

	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

type savePowerKey struct{}

func (s *Service) findSaveOp(ctx context.Context, id, key string) (store.SaveOp, error) {
	o, e := s.db.GetSaveOp(ctx, id, key)
	if errors.Is(e, store.ErrSaveNotFound) {
		return store.SaveOp{}, ErrNotFound
	}
	return o, e
}

func (s *Service) saveActor(ctx context.Context, o store.SaveOp) (Actor, error) {
	if o.ReviewerID != 0 && o.Recovery != "" {
		admin, e := s.db.InstanceUser(ctx, o.ReviewerID)
		if e != nil || admin.Role != "admin" {
			return Actor{}, ErrForbidden
		}
		a := Actor{User: admin, SessionID: o.ReviewerSession, Recheck: func() error { return s.db.CheckInstanceSession(ctx, o.ReviewerSession, admin.ID) }}
		return a, a.check(true)
	}
	u, e := s.db.InstanceUser(ctx, o.ActorID)
	if e != nil || u.Role != o.Role {
		return Actor{}, ErrForbidden
	}
	a := Actor{User: u, SessionID: o.Session, Scheduled: o.RunID != "", ViaMCP: o.Channel == "mcp"}
	a.Recheck = func() error {
		if o.RunID == "" {
			return s.db.CheckInstanceSession(ctx, o.Session, u.ID)
		}
		if o.Phase == "rotate" {
			// 已发布定时备份的收尾轮换由调度器推进，只完成回执不再要求计划绑定仍活跃；
			// 后续电源复开动作仍按原计划授权判断。
			return nil
		}
		run, e := s.db.InstanceScheduleRun(ctx, o.RunID)
		if e != nil {
			return e
		}
		plan, e := s.db.InstanceSchedule(ctx, o.InstanceID, run.ScheduleID)
		if e != nil || plan.Version != run.ScheduleVersion || plan.OwnerID != u.ID || plan.OwnerRole != u.Role || plan.Status != "active" || !scheduleRunIsLive(run.Status) {
			return ErrForbidden
		}
		return nil
	}
	_, e = s.authorized(ctx, a, o.InstanceID, false)
	return a, e
}

func (s *Service) dispatchSaveQueue(ctx context.Context) {
	s.reapSaveTransfers(ctx)
	ops, e := s.db.SaveOps(ctx, "", "")
	if e != nil {
		s.lifecycleDiagnostic(ctx, "读取存档队列失败", e)
		return
	}
	for _, o := range ops {
		s.scheduleWork(ctx, "save:"+o.NodeID+":"+o.Registration, func() {
			defer s.lock(o.InstanceID)()
			live, e := s.findSaveOp(ctx, o.InstanceID, o.ID)
			if e != nil || live.Revision != o.Revision {
				return
			}
			call, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			if e = s.advanceSave(call, live); e != nil && !errors.Is(e, context.Canceled) {
				s.lifecycleDiagnostic(ctx, "推进存档操作失败", e)
			}
		})
	}
	// 按 rowid 游标翻页扫完全部待清理项：早期长期离线的过期导出绝不饿死
	// 后续在线节点的导入清理。
	after := int64(0)
	for {
		cleanups, next, e := s.db.CleanupSaveOpsAfter(ctx, after, 16)
		if e != nil {
			s.lifecycleDiagnostic(ctx, "读取待清理存档操作失败", e)
			return
		}
		for _, o := range cleanups {
			o := o
			s.scheduleWork(ctx, "save:"+o.NodeID+":"+o.Registration, func() {
				defer s.lock(o.InstanceID)()
				live, e := s.findSaveOp(ctx, o.InstanceID, o.ID)
				if e != nil {
					return
				}
				call, cancel := context.WithTimeout(ctx, 30*time.Second)
				defer cancel()
				if live.Kind == "export" && live.Status == "succeeded" && live.Phase == "expire" {
					// 后台非独占回收：失败只保留待清理状态重试，绝不改变前台状态或阻塞实例。
					if e = s.advanceExportCleanup(call, live); e != nil && !errors.Is(e, context.Canceled) {
						s.lifecycleDiagnostic(ctx, "回收过期导出包失败", e)
					}
					return
				}
				if (live.Status != "canceled" && live.Status != "failed") || live.Phase != "cleanup" {
					return
				}
				if e = s.advanceSaveCleanup(call, live); e != nil && !errors.Is(e, context.Canceled) {
					s.lifecycleDiagnostic(ctx, "清理存档临时文件失败", e)
				}
			})
		}
		if next == 0 || next <= after || ctx.Err() != nil {
			break
		}
		after = next
	}
}

func (s *Service) reapSaveTransfers(ctx context.Context) {
	// 同样按 rowid 游标翻页，避免同一批次内的饿死风险。
	after := int64(0)
	for {
		expired, next, err := s.db.ExpiredSaveTransfersAfter(ctx, s.now(), after, 16)
		if err != nil {
			s.lifecycleDiagnostic(ctx, "读取到期存档传输失败", err)
			return
		}
		for _, o := range expired {
			o := o
			s.scheduleWork(ctx, "save:"+o.NodeID+":"+o.Registration, func() {
				defer s.lock(o.InstanceID)()
				live, e := s.findSaveOp(ctx, o.InstanceID, o.ID)
				if e != nil || live.Revision != o.Revision || s.now().Before(live.Deadline) {
					return
				}
				call, cancel := context.WithTimeout(ctx, 30*time.Second)
				defer cancel()
				if live.Kind == "import" && live.Status == "queued" && (live.Phase == "upload" || live.Phase == "waiting") {
					if e = s.queueImportCleanup(call, live, "canceled", "上传已过期"); e != nil {
						s.lifecycleDiagnostic(ctx, "过期导入清理失败", e)
					}
					return
				}
				if live.Kind == "export" && live.Status == "succeeded" && live.Phase == "succeeded" {
					busy, err := s.db.ActiveSaveFile(call, live.InstanceID, exportPath(live.ID), s.now())
					if err != nil || busy {
						return
					}
					// 独立后台清理：绝不把已成功的导出改回占用独占锁的前台状态；
					// 旧导出任务键已终结，清理按新提交键派发。
					live.Recovery, live.Phase, live.Dispatch, live.TaskID = "cleanup", "expire", "", ""
					live.Deadline = s.now().Add(time.Hour)
					if e = s.persistSave(call, live); e != nil {
						s.lifecycleDiagnostic(ctx, "登记过期导出清理失败", e)
					}
				}
			})
		}
		if next == 0 || next <= after || ctx.Err() != nil {
			break
		}
		after = next
	}
}

func (s *Service) saveTransferTerminal(ctx context.Context, o store.SaveOp) (bool, error) {
	if o.Transfer == "" {
		return true, nil
	}
	r, e := s.readFileReceipt(ctx, o.Transfer)
	if errors.Is(e, ErrNotFound) {
		return true, nil
	}
	if e != nil {
		return false, e
	}
	if r.TransferState == nil {
		return true, nil
	}
	if !transferFinished(r.TransferState.Status) {
		if e = s.controlFileTransfer(ctx, r, "Revoke"); e != nil {
			return false, e
		}
		if _, ok := s.observeFileTransfer(ctx, r, false); !ok {
			return false, nil
		}
		r, e = s.readFileReceipt(ctx, o.Transfer)
		if errors.Is(e, ErrNotFound) {
			return true, nil
		}
		if e != nil {
			return false, e
		}
		if r.TransferState == nil || !transferFinished(r.TransferState.Status) {
			return false, nil
		}
	}
	return true, nil
}

func (s *Service) saveTransferTerminalErr(ctx context.Context, o store.SaveOp) error {
	terminal, err := s.saveTransferTerminal(ctx, o)
	if err != nil {
		return err
	}
	if !terminal {
		return fileConflict("传输尚未确认终止，请稍后重试")
	}
	return nil
}

func (s *Service) queueImportCleanup(ctx context.Context, o store.SaveOp, status, msg string) error {
	terminal, e := s.saveTransferTerminal(ctx, o)
	if e != nil {
		return e
	}
	if !terminal {
		return fileConflict("导入传输尚未确认终止，未清理暂存文件")
	}
	if status != "failed" && status != "canceled" {
		status = "canceled"
	}
	if o.Outcome == "" {
		o.Outcome = status
	}
	// 统一后台暂存清理状态模型：失败进入清理保持 failed、取消保持 canceled；
	// phase=cleanup 的 canceled/failed 终态不占实例独占锁，且始终被 CleanupSaveOps 扫描。
	o.Recovery, o.Status, o.Phase, o.Message = "cleanup", status, "cleanup", msg
	o.TaskID, o.Dispatch = "", ""
	o.Deadline = s.now().Add(time.Hour)
	if o.Binding == nil {
		// 没有可绑定的目录时无法派发清理，直接按原结果结束并释放独占锁。
		o.Recovery, o.Status, o.Phase = "", o.Outcome, o.Outcome
		return s.persistSave(ctx, o)
	}
	if e := s.persistSave(ctx, o); e != nil {
		return e
	}
	o.Revision++
	return s.dispatchSaveCleanup(ctx, o)
}

// submitSaveCleanup 按已有提交键 o.Dispatch 派发清理：requestId/opId 均为原键，
// targetOpId 为原操作编号，并处理确定拒绝、回执不明与成功回执的持久化。供首次
// 派发与"节点确认原键无任务"后的幂等补交共用，绝不换新键重复派发清理。
func (s *Service) submitSaveCleanup(ctx context.Context, o store.SaveOp) error {
	w := s.deploymentWire(o.Registration)
	m := map[string]any{
		"scope": o.Binding, "edition": o.Edition, "layoutHint": o.Hint,
		"operation": "cleanup", "targetOpId": o.ID,
		"requestId": o.Dispatch, "opId": o.Dispatch,
	}
	task, e := w.Submit(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, m)
	if e != nil {
		if instancewire.DefiniteRejection(e) {
			o.Message = "节点拒绝清理存档临时文件，稍后重试"
			o.Dispatch, o.TaskID = "", ""
			return s.persistSave(ctx, o)
		}
		o.Message = "清理存档临时文件的回执不明，稍后按原编号核对"
		return s.persistSave(ctx, o)
	}
	o.TaskID = task
	return s.persistSave(ctx, o)
}

func (s *Service) dispatchSaveCleanup(ctx context.Context, o store.SaveOp) error {
	// 先持久化新提交键再派发：若节点已受理但 Panel 在回执写回前退出，重启后仍能
	// 按已落盘的原编号核对，绝不因库内 Dispatch 为空而换新键重复派发清理。
	o.Dispatch, o.TaskID = uuid.NewString(), ""
	if e := s.persistSave(ctx, o); e != nil {
		return e
	}
	o.Revision++
	return s.submitSaveCleanup(ctx, o)
}

// advanceExportCleanup 在后台非独占地回收过期导出临时包；失败仅保留待清理状态重试，
// 绝不改变原成功导出的前台状态，也绝不占用实例独占锁。
func (s *Service) advanceExportCleanup(ctx context.Context, o store.SaveOp) error {
	w := s.deploymentWire(o.Registration)
	if o.TaskID == "" {
		if o.Dispatch != "" {
			// 已发出带原提交键的清理意图时只按原键核对，绝不换编号重发。
			result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, "")
			if e == nil {
				if result.State == "running" {
					if result.TaskID != "" {
						o.TaskID = result.TaskID
						return s.persistSave(ctx, o)
					}
					return nil
				}
				if result.State != "unknown" && !result.TerminalUnknown {
					return s.finishExportCleanup(ctx, o, result)
				}
				if result.TerminalUnknown && result.TaskID == "" {
					// 节点明确确认该提交键从未受理过任务（写键后、到达 Agent 前崩溃）：
					// 按原键与原 targetOpId 幂等补交，绝不换新键重复派发。
					return s.submitSaveCleanup(ctx, o)
				}
				// 普通未知，或带非空任务编号的终态未知（原任务已在节点登记为
				// OUTCOME_UNKNOWN，重复 Submit 只会拿回同一旧任务）：保留原提交键
				// 继续按原编号查证，绝不重复补交，也绝不清空任何键空烧 DB Revision。
			}
			return nil
		}
		return s.dispatchSaveCleanup(ctx, o)
	}
	result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, o.TaskID)
	if e != nil {
		return nil
	}
	if result.State == "running" || result.State == "unknown" && !result.TerminalUnknown {
		return nil
	}
	if result.TerminalUnknown {
		if result.TaskID != "" {
			// 原任务已在节点登记且处于终态未知（OUTCOME_UNKNOWN）：按同提交键重复
			// Submit 只会拿回同一旧任务，必须保留原键与任务编号继续核对，绝不重复
			// 补交，也绝不清空任何键空烧 DB Revision。
			return nil
		}
		// 任务编号在节点上已确认不存在：清空后按原提交键幂等补交。
		o.TaskID = ""
		if e := s.persistSave(ctx, o); e != nil {
			return e
		}
		o.Revision++
		return s.submitSaveCleanup(ctx, o)
	}
	return s.finishExportCleanup(ctx, o, result)
}

func (s *Service) finishExportCleanup(ctx context.Context, o store.SaveOp, result instancewire.TaskResult) error {
	if result.State != "succeeded" {
		if result.State == "unknown" || result.TerminalUnknown {
			// 结果未知：保留原提交键继续按原编号核对，绝不换键盲目重发。
			o.TaskID = ""
			return s.persistSave(ctx, o)
		}
		// 明确失败/取消终态：旧提交键已终结且不会再变化，必须同时清空两个键，
		// 下一轮按原 targetOpId 用新提交键重新派发幂等清理；否则只会永远按旧键
		// 核对同一失败终态，导出包残留并饿死 CleanupSaveOps 的清理批次。
		o.TaskID, o.Dispatch = "", ""
		return s.persistSave(ctx, o)
	}
	o.Recovery, o.Phase, o.Message = "", "expired", "临时导出包已回收"
	if e := s.persistSave(ctx, o); e != nil {
		return e
	}
	s.record(ctx, Actor{Scheduled: true}, "cleanupMinecraftSaveExport", "回收临时导出包", o.InstanceID+"/"+o.ID, "succeeded")
	return nil
}

func (s *Service) advanceSaveCleanup(ctx context.Context, o store.SaveOp) error {
	w := s.deploymentWire(o.Registration)
	if o.TaskID == "" {
		if o.Dispatch != "" {
			// 已发出带原提交键的清理意图时只按原键核对，绝不换编号重发。
			result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, "")
			if e == nil {
				if result.State == "running" {
					if result.TaskID != "" {
						o.TaskID = result.TaskID
						return s.persistSave(ctx, o)
					}
					return nil
				}
				// 明确终态或 Agent 确认按键已查不到任务（终态未知）都统一交
				// saveCleanupResult 处理：终态未知会清空两个提交键转 needsReview，
				// 使恢复能按原 targetOpId 换新键重发幂等清理；普通未知仍按原键等待。
				if result.State != "unknown" || result.TerminalUnknown {
					return s.saveCleanupResult(ctx, o, result)
				}
			}
			if s.now().After(o.Deadline) {
				return s.finishSave(ctx, o, "needsReview", "导入暂存清理结果未核实，请核对节点临时目录")
			}
			return nil
		}
		if s.now().After(o.Deadline) {
			// 因节点明确拒绝等原因未能派发时不再无限重试，超期转入可核查状态。
			return s.finishSave(ctx, o, "needsReview", "导入暂存清理未能派发，请核对节点状态")
		}
		return s.dispatchSaveCleanup(ctx, o)
	}
	result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, o.TaskID)
	if e != nil {
		// 节点离线等真实查询失败同样受 Deadline 约束：超期转入可核查状态，
		// 并保留原 Dispatch/TaskID 供恢复后按原编号核查，绝不绕过超时检查。
		if s.now().After(o.Deadline) {
			return s.finishSave(ctx, o, "needsReview", "导入暂存清理结果未核实，请核对节点临时目录")
		}
		return e
	}
	if result.State == "running" || result.State == "unknown" && !result.TerminalUnknown && !s.now().After(o.Deadline) {
		return nil
	}
	return s.saveCleanupResult(ctx, o, result)
}

func (s *Service) saveCleanupResult(ctx context.Context, o store.SaveOp, result instancewire.TaskResult) error {
	if result.State == "succeeded" {
		o.Recovery, o.Phase = "", "canceled"
		status := o.Outcome
		if status != "failed" && status != "canceled" {
			status = "canceled"
		}
		if e := s.finishSave(ctx, o, status, "已清理导入暂存文件"); e != nil {
			return e
		}
		s.record(ctx, Actor{Scheduled: true}, "cleanupMinecraftSaveImport", "清理导入暂存文件", o.InstanceID+"/"+o.ID, "succeeded")
		return nil
	}
	if result.State == "unknown" && !result.TerminalUnknown {
		// 结果未知（非明确终态）：保留原提交键按原编号继续核对。
		o.TaskID = ""
		return s.finishSave(ctx, o, "needsReview", "导入暂存文件清理未确认，请核对节点临时目录")
	}
	// 明确失败/取消终态，或 Agent 确认任务记录已不存在：清空两个提交键，
	// 便于恢复时按原 targetOpId 用新提交键重新发起幂等清理。
	o.TaskID, o.Dispatch = "", ""
	return s.finishSave(ctx, o, "needsReview", "导入暂存文件清理未确认，请核对节点临时目录")
}

func (s *Service) pendingSaveJournal(ctx context.Context, o store.SaveOp, w Gateway, message string) bool {
	if strings.Contains(message, "未创建未决日志") {
		return false
	}
	if len(o.Binding) == 0 {
		return true
	}
	insp, _, err := s.inspectSaveRequest(ctx, w, o.NodeID, saveNodeRequest(o, "inspect"))
	if err != nil {
		return !strings.Contains(message, "缺少插件私有事务日志")
	}
	id := o.Journal
	if id == "" {
		id = o.Dispatch
	}
	for _, p := range insp.Pending {
		if p.OpID == id {
			return true
		}
	}
	return false
}

func (s *Service) persistSave(ctx context.Context, o store.SaveOp) error {
	tail, cancel := operationPersist(ctx)
	defer cancel()
	return s.db.CommitSave(tail, o, nil, "", false)
}

func (s *Service) finishSave(ctx context.Context, o store.SaveOp, status, msg string) error {
	if status == "needsReview" {
		if o.Outcome != "needsReview" || o.ReviewPhase == "" {
			o.ReviewPhase = o.Phase
		}
		if o.Stopped && o.Phase == "poll" && o.TaskID != "" && o.Published {
			o.Outcome, o.Phase, o.Status, o.Message, o.Resume = "needsReview", "resume", "running", msg, "等待复开"
			return s.persistSave(ctx, o)
		}
	}
	o.Message = msg
	if status != "needsReview" {
		o.Outcome = status
	}
	if status == "succeeded" && o.Rotate && !o.Stopped {
		o.Status, o.Phase = "running", "rotate"
		o.Rotate = false
		return s.persistSave(ctx, o)
	}
	if o.Stopped && status != "needsReview" {
		o.Phase, o.Status, o.Resume = "resume", "running", "等待复开"
		return s.persistSave(ctx, o)
	}
	o.Status, o.Phase = status, status
	if e := s.persistSave(ctx, o); e != nil {
		return e
	}
	a := Actor{User: store.User{ID: o.ActorID, Username: o.Username}, Scheduled: o.RunID != "", ViaMCP: o.Channel == "mcp"}
	s.backupFinishAudit(ctx, o, a, status)
	return nil
}

func (s *Service) savePower(ctx context.Context, o store.SaveOp, c saveContext, a Actor, action string) error {
	if action == "start" {
		if _, e := s.authorized(ctx, a, o.InstanceID, false); e != nil || o.Generation == "" {
			o.Stopped = false
			o.Resume = "原服未自动恢复：授权或原运行代次已失效"
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
	}
	// Authorize only this internal power operation to pass the instance save lock.
	op, e := s.planPower(context.WithValue(ctx, savePowerKey{}, o.ID), a, c.r, action, false)
	if e != nil || (action == "stop" || action == "start") && (op.RunID == "" || op.RunID != o.Generation) {
		if action == "start" {
			o.Stopped = false
			o.Resume = "原服未自动恢复：实例状态或运行代次已变化"
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
		return s.finishSave(ctx, o, "failed", "无法确认原运行代次或正常停止能力，原服未自动恢复")
	}
	if action == "stop" {
		op.Steps[0].Action = stopAction(c.r.Provider)
	}
	op.SaveOperationID = o.ID
	o.Power, o.Status, o.Phase = op.ID, "running", action
	op.UpdatedAt = s.now().UTC()
	data, e := json.Marshal(op)
	if e != nil {
		return e
	}
	if e = s.db.SavePowerIntent(ctx, o, data, s.now()); e != nil {
		if errors.Is(e, store.ErrInstanceScheduleAuthorization) || errors.Is(e, store.ErrInstanceScheduleConflict) || errors.Is(e, store.ErrNodeMaintenance) || errors.Is(e, store.ErrGamePresetConflict) || errors.Is(e, store.ErrSaveAuthorization) || o.GenericBackup && errors.Is(e, store.ErrSaveConflict) {
			if action == "start" {
				o.Stopped = false
				o.Resume = "原服未自动恢复：计划授权或实例状态已变化"
				return s.finishSave(ctx, o, o.Outcome, o.Message)
			}
			return s.finishSave(ctx, o, "failed", "计划授权或实例到期，已暂停计划并中止派发，原服未自动恢复")
		}
		return e
	}
	s.operationAudit(ctx, &op, false)
	s.changed()
	return nil
}

func (s *Service) advanceSave(ctx context.Context, o store.SaveOp) error {
	w := s.deploymentWire(o.Registration)
	if o.Edition == store.DirectoryBackupEdition && o.Phase == "verifyBackup" {
		result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, o.TaskID)
		if e != nil {
			return s.finishSave(ctx, o, "needsReview", "无法读取原节点备份回执，请稍后重新核查")
		}
		o.Phase, o.Status = "poll", "running"
		if result.State != "unknown" && result.State != "running" {
			return s.saveResult(ctx, o, result)
		}
		if result.TerminalUnknown {
			o.Phase, o.Recovery = "recover", "recheck"
		}
		return s.persistSave(ctx, o)
	}
	if o.Phase == "upload" || o.Status == "succeeded" {
		if o.Recovery == "" && s.now().Before(o.Deadline) {
			return nil
		}
		path := exportPath(o.ID)
		if o.Kind == "import" {
			path = uploadPath(o.ID)
		}
		busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, path, s.now())
		if e != nil || busy {
			return e
		}
		if o.Kind == "import" {
			if o.Recovery == "" {
				return s.queueImportCleanup(ctx, o, "canceled", "上传已过期")
			}
			return nil
		}
		o.Recovery, o.Phase, o.Dispatch, o.TaskID = "cleanup", "expire", "", ""
		o.Deadline = s.now().Add(time.Hour)
		return s.persistSave(ctx, o)
	}
	if o.Phase == "poll" {
		result, e := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, o.TaskID)
		if e != nil || result.State == "unknown" {
			if result.TerminalUnknown || s.now().After(o.Deadline) {
				return s.finishSave(ctx, o, "needsReview", "节点回执不明，请按原编号核查")
			}
			return nil
		}
		if result.State == "running" {
			if o.TaskID == "" {
				o.TaskID = result.TaskID
				return s.persistSave(ctx, o)
			}
			return nil
		}
		return s.saveResult(ctx, o, result)
	}
	if o.Phase == "stop" || o.Phase == "start" {
		op, e := s.readOperation(ctx, o.Power)
		if e != nil || op.SaveOperationID != o.ID || op.Status == opReview {
			return s.finishSave(ctx, o, "needsReview", "电源操作未核实")
		}
		if opLive(op.Status) {
			return nil
		}
		if o.Phase == "start" {
			o.Stopped = false
			o.Resume = "原服未自动恢复：复开失败"
			if op.Status == opCompleted && op.ResultRunID != "" && op.ResultRunMode != "" {
				o.Resume = "已自动复开"
			} else if op.Status == opCompleted {
				o.Resume = "原服未自动恢复：复开回执缺少运行代次"
			}
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
		if op.Status != opCompleted || op.RunID == "" || o.Generation == "" || op.RunID != o.Generation {
			return s.finishSave(ctx, o, "failed", "正常停服失败，原服未自动恢复，未执行备份")
		}
		if op.StopMode != "exited" {
			return s.finishSave(ctx, o, "failed", "未取得同代次明确正常停止回执（强制停止或回执缺失），原服未自动恢复，未执行备份")
		}
		o.Stopped, o.Phase = true, "packing"
		return s.persistSave(ctx, o)
	}
	if o.Recovery == "cleanup" {
		// 遗留或恢复出的暂存清理记录一律按原登记与原目录绑定走后台非独占清理，
		// 绝不依赖当前预设仍支持 Minecraft 存档（防止预设切换后恢复被 saveContext 卡死）。
		return s.advanceSaveCleanup(ctx, o)
	}
	if o.Phase == "rotate" && o.Published {
		// 已确认入库的收尾淘汰：按原绑定独立推进，不再依赖原主人存活或旧计划仍活跃。
		return s.advanceRotate(ctx, o)
	}
	a, e := s.saveActor(ctx, o)
	if e != nil {
		if o.Stopped {
			o.Stopped = false
			o.Resume = "原服未自动恢复：授权或计划已失效"
		}
		// 已有明确结果的操作（含已入库、待复开且需轮换的 stopAndResume 备份）
		// 按原结果收尾：入库备份经 finishSave 转入 rotate 由 advanceRotate 完成
		// retiring 旧包删除，绝不把已入库操作错改为 failed 或遗留 retiring。
		if o.Outcome != "" && o.Phase != "rotate" && o.Recovery == "" {
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
		if o.Recovery != "" || o.Phase == "rotate" {
			return s.finishSave(ctx, o, "needsReview", "原授权已失效，请管理员核查")
		}
		if o.Kind == "import" {
			// 已确认上传的导入授权失效（如退出登录、撤权）时保持失败结果，
			// 并由后台按原绑定回收暂存文件，绝不让暂存包永久遗留。
			return s.queueImportCleanup(ctx, o, "failed", "原授权或计划已失效，暂存文件待清理")
		}
		return s.finishSave(ctx, o, "failed", "原授权或计划已失效")
	}
	var c saveContext
	if o.Edition == store.DirectoryBackupEdition {
		c, e = s.directoryBackupContext(ctx, a, o.InstanceID)
	} else {
		c, e = s.saveContext(ctx, a, o.InstanceID)
	}
	if e != nil || c.node.Registration != o.Registration || c.r.NodeID != o.NodeID || c.bound.version(o.InstanceID) != o.Scope || c.library != o.Library || c.hint != o.Hint {
		if o.Stopped || o.Recovery != "" || o.Phase == "rotate" {
			return s.finishSave(ctx, o, "needsReview", "无法核实原目录或节点，请核查")
		}
		if o.Kind == "import" {
			// 节点或上下文前置核验失败（如预设切换、能力缺失）时保持失败结果，
			// 并由后台按原绑定回收暂存文件。
			return s.queueImportCleanup(ctx, o, "failed", "无法核实原目录、节点或存档库，暂存文件待清理")
		}
		return s.finishSave(ctx, o, "failed", "无法核实原目录、节点或存档库")
	}
	if o.Phase == "resume" {
		p, err := s.freshInstance(ctx, c.r)
		if err != nil {
			return err
		}
		if o.Generation == "" || p.RunID == "" || p.RunID != o.Generation {
			o.Stopped = false
			o.Resume = "原服未自动恢复：缺少非空同代次证据或运行代次已变化"
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
		if !stoppedState(p.State) {
			o.Stopped = false
			o.Resume = "原服未自动恢复：实例状态已变化"
			return s.finishSave(ctx, o, o.Outcome, o.Message)
		}
		return s.savePower(ctx, o, c, a, "start")
	}
	if o.Kind != "delete" && o.Phase != "rotate" && o.Recovery == "" {
		if err := s.checkStorageWrite(ctx, c.r); err != nil {
			if o.Stopped {
				o.Stopped, o.Resume = false, "磁盘配额未确认允许启动，原服未自动复开"
			}
			if o.Kind == "import" {
				return s.queueImportCleanup(ctx, o, "failed", err.Error())
			}
			return s.finishSave(ctx, o, "failed", err.Error())
		}
	}
	if o.Edition == store.DirectoryBackupEdition && o.Kind == "backup" && o.Recovery == "" {
		if e := s.verifyDirectoryBackupPreset(ctx, c.r, o.PresetID, o.PresetRevision); e != nil {
			return s.finishSave(ctx, o, "failed", "预设或绑定已变化，未执行备份；请重新读预设，定时任务需重新保存")
		}
	}
	if o.Phase == "rotate" {
		o.Retiring = ""
		for _, x := range c.items {
			if x.State == "retiring" {
				o.Retiring, o.SHA = x.ID, x.SHA
				break
			}
		}
		if o.Retiring == "" {
			return s.finishSave(ctx, o, "succeeded", "存档已入库")
		}
	} else if o.Recovery == "" {
		if s.now().After(o.Deadline) {
			if o.Kind == "import" {
				return s.queueImportCleanup(ctx, o, "canceled", "上传已过期")
			}
			return s.finishSave(ctx, o, "failed", "排队时间过长，请重新提交")
		}
		if o.Kind == "backup" && o.RunID == "" {
			b, e := s.limitForSave(ctx, o)
			if e != nil {
				return e
			}
			if b.Used >= b.Max {
				return s.finishSave(ctx, o, "failed", "backup_limit_reached：请先删除旧备份")
			}
		}
	}
	p, e := s.freshInstance(ctx, c.r)
	if e != nil {
		return e
	}
	if o.Recovery != "" && o.Kind == "activate" && !stoppedState(p.State) {
		return s.finishSave(ctx, o, "needsReview", "恢复切换前须确认停服")
	}
	if o.Recovery == "" && o.Retiring == "" && (o.Kind == "backup" || o.Kind == "export" || o.Kind == "activate") {
		if c.Level != o.Level || c.Problem != "" || len(c.Pending) > 0 || o.Kind == "activate" && (c.Exists != (o.Guard != "") || c.guard() != o.Replace) {
			return s.finishSave(ctx, o, "failed", "目标世界已变化或存在未完成操作，请重新预览后再切换")
		}
		if !stoppedState(p.State) {
			if p.State != "running" || o.Generation != p.RunID || o.Stopped || o.Mode == "stopped" {
				return s.finishSave(ctx, o, "failed", "运行代次或状态已改变")
			}
			if o.Mode == "stopAndResume" {
				return s.savePower(ctx, o, c, a, "stop")
			}
			if o.Mode != "javaBestEffort" || o.Edition != "java" {
				return s.finishSave(ctx, o, "failed", "不支持热备")
			}
		}
	}
	return s.submitSave(ctx, o, c, w)
}

// advanceRotate 推进已确认入库备份的收尾淘汰：只按原登记、原目录绑定和库内 retiring
// 状态独立核验推进，不再调用依赖原主人存活或旧计划仍活跃的 saveActor / saveContext
// （计划可能已被修改或原主人已被封禁/撤权），绝不把已入库的操作改成 failed；
// 实例、节点或原目录绑定已变动时转 needsReview 供管理员核查。
func (s *Service) advanceRotate(ctx context.Context, o store.SaveOp) error {
	// 先查库内 retiring 旧包：已无淘汰目标时直接按已入库结果收尾，
	// 绝不因正式实例登记只存目录路径（无目录绑定对象）等结构差异卡死已入库备份。
	items, e := s.rotationItems(ctx, o)
	if e != nil {
		return e
	}
	retiringID, retiringSHA := "", ""
	for _, x := range items {
		if x.State == "retiring" {
			retiringID, retiringSHA = x.ID, x.SHA
			break
		}
	}
	if retiringID == "" {
		// 已无 retiring 旧包：不依赖旧计划仍活跃，直接按已入库结果收尾成功。
		// 若原服曾被停止，会进入 resume 阶段按原授权严格执行复开（不复开则以
		// 明确提示按原结果完成），绝不静默自动复开电源。
		return s.finishSave(ctx, o, "succeeded", "存档已入库")
	}
	r, e := s.load(ctx, o.InstanceID)
	if e != nil || r.Deleting || r.WorkDir == "" || r.NodeID != o.NodeID {
		return s.finishSave(ctx, o, "needsReview", "无法核实原实例或节点，请核查")
	}
	node, e := s.db.Node(ctx, o.NodeID)
	if e != nil || node.Registration != o.Registration {
		return s.finishSave(ctx, o, "needsReview", "无法核实原节点登记，请核查")
	}
	if node.Maintenance {
		// 节点维护中：保持后台轮换状态等待恢复，不翻转任何状态。
		return nil
	}
	// 原目录绑定缺失时无从核验旧包仍在原目录，转待核查。
	if o.Binding == nil {
		return s.finishSave(ctx, o, "needsReview", "原目录绑定缺失，请核查")
	}
	// 按原登记重新解析当前工作目录绑定（与 fileRoot 同一解析路径，不依赖原主人
	// 或预设；正式 minecraftInstall 实例的 Directories 可能只登记 Path 无绑定对象）。
	bound, scope, e := s.resolveSaveWorkBinding(ctx, r)
	if e != nil {
		// 节点明确拒绝或目录对象核实失败属确定性失败，转 needsReview 供管理员核查；
		// 离线等回执不明的错误保留状态，由下一轮推进按原键重试。
		if instancewire.DefiniteRejection(e) || errors.Is(e, ErrConflict) {
			return s.finishSave(ctx, o, "needsReview", "无法核实原工作目录绑定，请核查")
		}
		return e
	}
	// 工作目录或目录对象确被替换时不得继续删除：作用域版本、宿主路径与对象出生
	// 证明必须与派发备份时完全一致，任何不一致都转 needsReview，绝不转 failed。
	proof, _ := o.Binding["proof"].(map[string]any)
	current, _ := bound.Binding["proof"].(map[string]any)
	host, _ := o.Binding["hostPath"].(string)
	currentHost, _ := bound.Binding["hostPath"].(string)
	if scope != o.Scope || !reflect.DeepEqual(proof, current) || host != currentHost {
		return s.finishSave(ctx, o, "needsReview", "原目录或节点已变化，请核查")
	}
	busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, saveOperationPath(o, retiringID), s.now())
	if e != nil {
		return e
	}
	if busy {
		// 淘汰目标存在活跃下载引用：保持后台轮换状态等待引用释放后重试删除。
		return nil
	}
	// 所有实例/节点/目录绑定与活跃引用核验全部通过、准备生成删除提交键时才把
	// 淘汰目标写入 o.Retiring：o.Retiring 与 o.Dispatch/o.Journal（删除私有日志
	// 编号）同帧落盘，结构性保证待核查状态里的 o.Retiring 绝不与旧 pack 日志
	// 编号共存，恢复路径绝不可能拿旧 pack 日志的 committed 回执误删 retiring 元数据。
	o.Retiring, o.SHA = retiringID, retiringSHA
	o.Dispatch = uuid.NewString()
	// 淘汰删除的私有日志编号同步指向新提交键：恢复核查按删除编号进行，
	// 绝不误用已入库备份的原打包编号。
	o.Journal = o.Dispatch
	m := saveNodeRequest(o, "delete")
	m["saveId"], m["expectedSha256"] = o.Retiring, o.SHA
	m["requestId"], m["opId"] = o.Dispatch, o.Dispatch
	o.Status, o.Phase, o.TaskID = "running", "poll", ""
	if e := s.db.BeginSaveTask(ctx, o, s.now()); e != nil {
		o.Retiring = ""
		o.Status, o.Phase, o.TaskID, o.ReviewPhase = "running", "rotate", "", "rotate"
		return s.finishSave(ctx, o, "needsReview", "淘汰收尾未能派发，请核查节点与计划状态")
	}
	o.Revision++
	task, e := s.deploymentWire(o.Registration).Submit(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, m)
	if e != nil {
		if instancewire.DefiniteRejection(e) {
			o.Retiring = ""
			o.Status, o.Phase, o.TaskID, o.ReviewPhase = "running", "rotate", "", "rotate"
			return s.finishSave(ctx, o, "needsReview", "节点拒绝淘汰旧包，请核查原目录绑定")
		}
		// 回执不明：保留已登记的 poll 状态，下一轮按原提交键核对。
		return nil
	}
	o.TaskID = task
	return s.persistSave(ctx, o)
}

// reissueRotateDelete 处理显式 recheck 确认"淘汰删除意图已落盘但从未到达节点"的
// 幂等补交：BeginSaveTask 持久化删除键后、Submit 前进程退出时，重启后按键查询得
// 终态未知转 needsReview，而 Agent 既无该任务也无该私有日志，recover 一律返回
// "缺少插件私有事务日志"，任何恢复动作都会无限打回，实例独占锁永不释放。此处仅在
// 原删除键被节点明确确认无任务、节点无该键未决日志、原实例/节点/目录绑定与库内
// retiring 行完全一致时，按原删除键与完全相同的删除参数幂等补交，绝不换新键重复派发。
func (s *Service) reissueRotateDelete(ctx context.Context, o store.SaveOp, w Gateway, message string) (bool, error) {
	if o.Retiring == "" || o.Recovery != "recheck" || !o.Published || o.Journal == "" ||
		!strings.Contains(message, "缺少插件私有事务日志") {
		return false, nil
	}
	stay := func(msg string) (bool, error) { return true, s.finishSave(ctx, o, "needsReview", msg) }
	// 二次核实原删除键在节点上确无任务：节点离线、普通未知或任何明确任务终态
	// 都绝不补交，保持待核查等待管理员稍后重试。
	taskRes, err := w.Task(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Journal, "")
	if err != nil || !taskRes.TerminalUnknown || taskRes.TaskID != "" {
		// 仅当节点明确确认原删除键从未受理过任务（终态未知且任务编号为空）时才允许
		// 原键补交；带非空任务编号的终态未知说明原任务仍在节点上（OUTCOME_UNKNOWN），
		// 同键重复 Submit 只会拿回同一旧任务，必须保持待核查等待管理员稍后重试。
		return stay("淘汰删除原键未确认无任务，请稍后重新核查")
	}
	// 二次核实节点上确无该键未决日志：核实失败或日志仍在待决时保持待核查。
	if len(o.Binding) == 0 {
		return stay("原目录绑定缺失，请核查")
	}
	insp, _, e := s.inspectSaveRequest(ctx, w, o.NodeID, saveNodeRequest(o, "inspect"))
	if e != nil {
		return stay("无法核实节点未决事务日志，请稍后重新核查")
	}
	if len(insp.Pending) > 0 {
		// 节点目录存在任何未决事务日志（无论编号是否等于原删除键）时，Agent 都会在
		// 写新日志前拒绝本次补交并把原提交键永久记为 failed，后续核查无法解锁：
		// 必须先保持待核查，等管理员处理完未决事务后再核查补交。
		return stay("节点仍保留未决事务日志，请先处理未决事务后再核查")
	}
	// 复核原实例、原节点登记、节点非维护中，且当前工作目录绑定与原派发完全一致。
	r, e := s.load(ctx, o.InstanceID)
	if e != nil || r.Deleting || r.WorkDir == "" || r.NodeID != o.NodeID {
		return stay("无法核实原实例或节点，请核查")
	}
	node, e := s.db.Node(ctx, o.NodeID)
	if e != nil || node.Registration != o.Registration || node.Maintenance {
		return stay("无法核实原节点登记，请核查")
	}
	bound, scope, e := s.resolveSaveWorkBinding(ctx, r)
	if e != nil {
		return stay("无法核实原工作目录绑定，请核查")
	}
	proof, _ := o.Binding["proof"].(map[string]any)
	current, _ := bound.Binding["proof"].(map[string]any)
	host, _ := o.Binding["hostPath"].(string)
	currentHost, _ := bound.Binding["hostPath"].(string)
	if scope != o.Scope || !reflect.DeepEqual(proof, current) || host != currentHost {
		return stay("原目录或节点已变化，请核查")
	}
	// 复核库内 retiring 旧包仍与原删除意图一致且无活跃下载引用。
	items, e := s.rotationItems(ctx, o)
	if e != nil {
		return stay("无法核实库内 retiring 旧包，请核查")
	}
	matched := false
	for _, x := range items {
		if x.ID == o.Retiring {
			matched = x.State == "retiring" && x.SHA == o.SHA
			break
		}
	}
	if !matched {
		return stay("库内 retiring 旧包已变化，请核查")
	}
	busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, saveOperationPath(o, o.Retiring), s.now())
	if e != nil {
		return false, e
	}
	if busy {
		return stay("淘汰目标存在活跃下载引用，请稍后重新核查")
	}
	// 全部复核通过：按原删除键与完全相同的删除参数幂等补交。
	o.Recovery, o.Dispatch, o.TaskID = "", o.Journal, ""
	o.Status, o.Phase = "running", "poll"
	m := saveNodeRequest(o, "delete")
	m["saveId"], m["expectedSha256"] = o.Retiring, o.SHA
	m["requestId"], m["opId"] = o.Dispatch, o.Dispatch
	if e := s.db.BeginSaveTask(ctx, o, s.now()); e != nil {
		return stay("淘汰删除补交未能落盘，请核查节点与计划状态")
	}
	o.Revision++
	task, e := w.Submit(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, m)
	if e != nil {
		if instancewire.DefiniteRejection(e) {
			o.Retiring = ""
			o.Status, o.Phase, o.TaskID, o.ReviewPhase = "running", "rotate", "", "rotate"
			return stay("节点拒绝淘汰旧包，请核查原目录绑定")
		}
		// 回执不明：保留已登记的 poll 状态与原键，下一轮按原提交键核对。
		return true, s.persistSave(ctx, o)
	}
	o.TaskID = task
	return true, s.persistSave(ctx, o)
}

// resolveSaveWorkBinding 按与 fileRoot 一致的节点解析流程重新解析实例当前工作目录
// 的宿主绑定与作用域版本；不做任何按角色的授权或预设检查，供已入库备份的后台
// 轮换在原计划失效后仍能按原登记独立核验目录一致性。
func (s *Service) resolveSaveWorkBinding(ctx context.Context, r Record) (Directory, string, error) {
	probe, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.instanceCapabilities", uuid.NewString(), nil)
	if err != nil {
		return Directory{}, "", fileRootError(err)
	}
	if probe["version"] != float64(1) {
		return Directory{}, "", fileConflict("节点文件插件或 Linux 文件执行器不兼容，请更新对应组件")
	}
	os, generation := catalogString(probe, "os"), catalogString(probe, "generation")
	if !instancewire.MatchesDirectoryNode(r.NodeID, catalogString(probe, "nodeId")) || generation == "" || !catalogAbsolute(os, r.WorkDir) {
		return Directory{}, "", fileConflict("节点返回的文件能力或实例工作目录无效，请核对配置")
	}
	out, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.resolveDirectory", uuid.NewString(), map[string]any{"path": r.WorkDir, "view": "host"})
	if err != nil {
		return Directory{}, "", fileRootError(err)
	}
	bound, err := catalogBound(r.NodeID, os, generation, r.WorkDir, "host", out, false)
	if err != nil {
		return Directory{}, "", fileConflict("未能核实节点工作目录对象及文件授权")
	}
	proof, _ := bound.Binding["proof"].(map[string]any)
	if catalogString(proof, "birth") == "" {
		return Directory{}, "", fileConflict("工作目录所在文件系统未提供目录创建时间，无法安全区分同名替换")
	}
	scope := fileScope{binding: bound.Binding, os: os, canonical: catalogString(out, "canonicalHostPath")}
	return bound, scope.version(r.ID), nil
}

func savePath(id string) string { return ".gsm-mc-saves/items/" + id + "/world.zip" }

func (s *Service) submitSave(ctx context.Context, o store.SaveOp, c saveContext, w Gateway) error {
	o.Dispatch = o.ID
	m := saveNodeRequest(o, "")
	m["scope"] = c.bound.binding
	switch {
	case o.Recovery == "cleanup":
		o.Dispatch = uuid.NewString()
		m["operation"], m["targetOpId"] = "cleanup", o.ID
	case o.Recovery != "":
		o.Dispatch = uuid.NewString()
		m["operation"], m["targetOpId"], m["action"] = "recover", o.Journal, o.Recovery
	case o.Kind == "delete" || o.Retiring != "":
		key := o.SaveID
		if o.Retiring != "" {
			key = o.Retiring
			o.Dispatch = uuid.NewString()
		}
		busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, saveOperationPath(o, key), s.now())
		if e != nil || busy {
			return e
		}
		m["operation"], m["saveId"], m["expectedSha256"] = "delete", key, o.SHA
	case o.Kind == "activate":
		if o.Replace != "" {
			busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, savePath(o.Replace), s.now())
			if e != nil || busy {
				return e
			}
			m["replaceGuardSaveId"] = o.Replace
		}
		if o.SaveID != "" {
			busy, e := s.db.ActiveSaveFile(ctx, o.InstanceID, savePath(o.SaveID), s.now())
			if e != nil || busy {
				return e
			}
		}
		insp, _, e := s.inspectSave(ctx, w, o.NodeID, c.bound.binding, o.Edition, o.Hint)
		if e != nil {
			return e
		}
		if insp.Exists != (o.Guard != "") {
			if insp.Exists && o.Guard == "" {
				return s.finishSave(ctx, o, "failed", "目标世界在排队期间出现，请重新预览后再切换")
			}
			return s.finishSave(ctx, o, "failed", "目标世界在排队期间已不存在，请重新预览后再切换")
		}
		if o.Guard != "" {
			m["guardSaveId"] = o.Guard
		}
		m["operation"], m["saveId"], m["expectedSha256"], m["expectedLevelName"] = "activate", o.SaveID, o.SHA, o.Level
	case o.Kind == "import":
		m["operation"], m["saveId"], m["inputRelPath"], m["source"], m["name"], m["note"] = "normalize", o.SaveID, uploadPath(o.ID), "import", o.Name, o.Note
	default:
		m["operation"], m["mode"], m["expectedLevelName"], m["source"], m["name"], m["note"] = "pack", o.Kind, o.Level, "manual", o.Name, o.Note
		if o.RunID != "" {
			m["source"] = "scheduled"
		}
		if o.Kind == "backup" {
			m["saveId"] = o.SaveID
		}
		if o.Edition == store.DirectoryBackupEdition {
			delete(m, "expectedLevelName")
			directories := make([]any, len(o.BackupDirectories))
			for i, p := range o.BackupDirectories {
				directories[i] = p
			}
			m["backupDirectories"] = directories
		}
	}
	m["requestId"], m["opId"] = o.Dispatch, o.Dispatch
	if o.Recovery == "" {
		o.Journal = o.Dispatch
		o.Published = false
	}
	o.Status, o.Phase, o.TaskID = "running", "poll", ""
	if e := s.db.BeginSaveTask(ctx, o, s.now()); e != nil {
		var full *store.BackupFull
		if errors.As(e, &full) {
			return s.finishSave(ctx, o, "failed", "backup_limit_reached：请先删除旧备份")
		}
		if errors.Is(e, store.ErrInstanceScheduleAuthorization) || errors.Is(e, store.ErrInstanceScheduleConflict) || errors.Is(e, store.ErrNodeMaintenance) {
			if o.Recovery != "" && o.Journal != "" {
				return s.finishSave(ctx, o, "needsReview", "恢复未派发：目录绑定或节点已变化，请管理员按原编号核查")
			}
			if o.Retiring != "" {
				// 已入库操作的淘汰收尾绝不转 failed：稍后重试或转待核查。
				return s.finishSave(ctx, o, "needsReview", "淘汰收尾未能派发，请核查节点与计划状态")
			}
			if o.Kind == "import" {
				// 计划授权或到期核验失败时保持失败结果，并由后台回收暂存文件。
				return s.queueImportCleanup(ctx, o, "failed", "计划授权或实例已到期，暂存文件待清理")
			}
			return s.finishSave(ctx, o, "failed", "计划授权或实例已到期，已暂停计划并中止派发")
		}
		if errors.Is(e, store.ErrSaveAuthorization) {
			if o.Kind != "import" {
				return s.finishSave(ctx, o, "failed", "原授权或会话已失效，未派发备份操作")
			}
			// 派发事务复核发现原授权或会话已失效（如 RPC 期间登出/撤权）：
			// 保持失败结果并由后台按原绑定回收暂存文件，绝不派发 normalize。
			return s.queueImportCleanup(ctx, o, "failed", "原授权或会话已失效，暂存文件待清理")
		}
		if errors.Is(e, store.ErrGamePresetConflict) || (o.GenericBackup || o.Edition == store.DirectoryBackupEdition) && errors.Is(e, store.ErrSaveConflict) {
			if o.Recovery != "" || o.Retiring != "" {
				return s.finishSave(ctx, o, "needsReview", "原目录、实例或备份已变化，未派发核查")
			}
			return s.finishSave(ctx, o, "failed", "预设、实例或目录绑定已变化，未派发备份操作")
		}
		return e
	}
	o.Revision++
	task, e := w.Submit(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, m)
	if e != nil {
		if instancewire.DefiniteRejection(e) {
			if o.Recovery == "cleanup" {
				return s.finishSave(ctx, o, "failed", "节点拒绝清理临时存档文件")
			}
			if o.Recovery != "" || o.Retiring != "" {
				return s.finishSave(ctx, o, "needsReview", "节点拒绝清理或恢复，请核查原操作")
			}
			if o.Kind == "import" {
				return s.queueImportCleanup(ctx, o, "failed", "节点拒绝存档操作")
			}
			if o.Edition == store.DirectoryBackupEdition {
				return s.finishSave(ctx, o, "failed", "节点拒绝备份操作："+fileReason(e))
			}
			return s.finishSave(ctx, o, "failed", "节点拒绝存档操作")
		}
		return nil
	}
	o.TaskID = task
	return s.persistSave(ctx, o)
}

func decodeSaveItem(o store.SaveOp, out map[string]any, key, source string) (*store.MCSave, error) {
	var x store.MCSave
	b, e := json.Marshal(out)
	if e != nil || json.Unmarshal(b, &x) != nil {
		return nil, ErrConflict
	}
	digest, e := hex.DecodeString(x.SHA)
	if e != nil || len(digest) != 32 || out["saveId"] != key || out["libraryId"] != o.Library || x.Edition != o.Edition || x.Size <= 0 || x.Size > maxSaveBytes {
		return nil, ErrConflict
	}
	if o.Edition == store.DirectoryBackupEdition && !validDirectoryPackReceipt(o, out, x, source) {
		return nil, ErrConflict
	}
	x.ID, x.Name, x.Note, x.Source = key, o.Name, o.Note, source
	if x.Level == "" {
		x.Level = o.Level
	}
	if source == "switchGuard" {
		x.Name = "切换保护 · " + o.Level
		x.Note = ""
	}
	return &x, nil
}

func (s *Service) saveResult(ctx context.Context, o store.SaveOp, r instancewire.TaskResult) error {
	w := s.deploymentWire(o.Registration)
	if o.Recovery == "cleanup" {
		if r.State == "succeeded" {
			if o.Kind == "import" {
				status := o.Outcome
				if status != "failed" && status != "canceled" {
					status = "canceled"
				}
				msg := o.Message
				if msg == "" {
					msg = "已清理导入暂存文件"
				}
				if e := s.finishSave(ctx, o, status, msg); e != nil {
					return e
				}
				s.record(ctx, Actor{Scheduled: true}, "cleanupMinecraftSaveImport", "清理导入暂存文件", o.InstanceID+"/"+o.ID, "succeeded")
				return nil
			}
			o.Recovery = ""
			o.Phase, o.Status, o.Message = "expired", "succeeded", "临时导出包已回收"
			if e := s.persistSave(ctx, o); e != nil {
				return e
			}
			s.record(ctx, Actor{Scheduled: true}, "cleanupMinecraftSaveExport", "回收临时导出包", o.InstanceID+"/"+o.ID, "succeeded")
			return nil
		}
		return s.finishSave(ctx, o, "needsReview", "临时文件清理未确认，请核对节点临时目录")
	}
	if r.State != "succeeded" {
		if o.Retiring != "" {
			if strings.Contains(r.Message, "未创建未决日志") {
				// 日志创建前的明确引用冲突：退回 rotate 等待引用释放后延后重试删除。
				o.Retiring, o.Phase, o.Dispatch, o.TaskID = "", "rotate", "", ""
				return s.persistSave(ctx, o)
			}
			if handled, e := s.reissueRotateDelete(ctx, o, w, r.Message); handled || e != nil {
				return e
			}
			return s.finishSave(ctx, o, "needsReview", "请核对节点事务日志")
		}
		if o.Recovery != "" {
			// 恢复动作失败、被拒或取消绝不收敛原操作；仅 recover(recheck) 明确结果后才收敛。
			o.TaskID = ""
			return s.finishSave(ctx, o, "needsReview", "恢复动作未确认完成，请按原编号重新核查")
		}
		journal := s.pendingSaveJournal(ctx, o, w, r.Message)
		if journal {
			return s.finishSave(ctx, o, "needsReview", "节点仍保留未决事务日志，请核对并按原编号恢复")
		}
		if r.Cancelled {
			if o.Kind == "import" {
				return s.queueImportCleanup(ctx, o, "canceled", "任务已取消")
			}
			return s.finishSave(ctx, o, "canceled", "任务已取消")
		}
		if o.Kind == "import" {
			return s.queueImportCleanup(ctx, o, "failed", "节点未能生成有效存档，请检查世界、压缩包和可用空间")
		}
		if o.Kind == "activate" {
			if strings.Contains(r.Message, "保护包编号不一致") {
				return s.finishSave(ctx, o, "failed", "目标世界与保护包编号不一致，请重新预览后再切换")
			}
			return s.finishSave(ctx, o, "failed", "节点拒绝切换操作，请重新预览")
		}
		if o.Edition == store.DirectoryBackupEdition {
			return s.finishSave(ctx, o, "failed", directoryBackupFailure(r.Message))
		}
		return s.finishSave(ctx, o, "failed", "节点未能生成有效存档，请检查世界、压缩包和可用空间")
	}
	out := r.Result
	if o.Edition == store.DirectoryBackupEdition && (o.Kind == "delete" || o.Retiring != "") && out["committed"] == true && !validDirectoryDeleteReceipt(o, out) {
		return s.finishSave(ctx, o, "needsReview", "节点删除回执与原备份、摘要或操作编号不一致")
	}
	if o.Edition == store.DirectoryBackupEdition && o.Recovery == "" && out["committed"] != true {
		return s.finishSave(ctx, o, "needsReview", "节点未确认原备份操作提交")
	}
	if o.Edition == store.DirectoryBackupEdition && o.Retiring != "" && out["committed"] == true && out["cleanupPending"] == true {
		// 保留原淘汰目标和日志编号，收尾确认后再删除面板条目。
		o.ReviewPhase, o.Phase = "cleanup", "cleanup"
		return s.finishSave(ctx, o, "needsReview", "旧备份删除已提交，等待核查并清理原暂存")
	}
	if o.Recovery != "" && o.Published {
		if o.Retiring != "" {
			// 已入库备份的淘汰删除恢复回执：绝不把已入库操作改为 failed。
			if out["committed"] == true {
				if out["cleanupPending"] == true {
					// 删除已提交但节点清理未完成：保持 Retiring/Journal 与已入库
					// 标记，转 needsReview 等待管理员完成清理后收敛。
					return s.finishSave(ctx, o, "needsReview", "淘汰删除已提交，等待清理")
				}
				// 删除已提交且无需再清理：删除库内 retiring 行并继续后台轮换。
				remove := o.Retiring
				o.Retiring, o.Phase, o.Recovery, o.Status = "", "rotate", "", "running"
				if e := s.db.CommitSave(ctx, o, nil, remove, false); e != nil {
					return e
				}
				a := Actor{User: store.User{ID: o.ActorID, Username: o.Username}, Scheduled: o.RunID != "", ViaMCP: o.Channel == "mcp"}
				s.backupRotateAudit(ctx, o, a, remove)
				return nil
			}
			if out["phase"] == "rolledBack" || out["rolledBack"] == true {
				// 淘汰删除已回滚、旧包仍在：退回 rotate 由 advanceRotate 重新尝试删除，
				// 绝不把已入库备份改为 failed。
				o.Recovery, o.Retiring, o.Dispatch, o.TaskID = "", "", "", ""
				o.Status, o.Phase = "running", "rotate"
				return s.persistSave(ctx, o)
			}
			return s.finishSave(ctx, o, "needsReview", "尚未确认提交，请核对节点事务")
		}
		if out["committed"] != true || out["cleanupPending"] == true {
			return s.finishSave(ctx, o, "needsReview", "已提交，等待清理")
		}
		o.Recovery = ""
		return s.finishSave(ctx, o, "succeeded", "已完成清理")
	}
	if o.Recovery != "" && out["committed"] != true {
		if out["phase"] == "rolledBack" || out["rolledBack"] == true {
			return s.finishSave(ctx, o, "failed", "已回滚")
		}
		return s.finishSave(ctx, o, "needsReview", "尚未确认提交，请核对节点事务")
	}
	o.Phase = "complete"
	o.Recovery = ""
	var item *store.MCSave
	var e error
	var remove string
	activate := false
	switch {
	case o.Retiring != "":
		remove = o.Retiring
		o.Retiring = ""
		o.Phase = "rotate"
	case o.Kind == "delete":
		remove = o.SaveID
	case o.Kind == "activate":
		if out["committed"] != true || out["levelName"] != o.Level {
			return s.finishSave(ctx, o, "needsReview", "切换结果尚未核实")
		}
		activate = true
		remove = o.Replace
		if o.Guard != "" {
			guard, _ := out["guardSave"].(map[string]any)
			item, e = decodeSaveItem(o, guard, o.Guard, "switchGuard")
		}
	case o.Kind == "export":
		o.Deadline = s.now().Add(time.Hour)
		if out["exportRelPath"] != exportPath(o.ID) || out["edition"] != o.Edition {
			return s.finishSave(ctx, o, "needsReview", "导出路径或版别不符")
		}
	case o.Kind == "backup" || o.Kind == "import":
		source := "manual"
		if o.Kind == "import" {
			source = "import"
		} else if o.RunID != "" {
			source = "scheduled"
			o.Phase = "rotate"
		}
		item, e = decodeSaveItem(o, out, o.SaveID, source)
	}
	if e != nil {
		return s.finishSave(ctx, o, "needsReview", "存档编号、摘要或版别未核实")
	}
	o.Published = true
	o.Message = "操作完成"
	o.Outcome = "succeeded"
	if o.Stopped {
		o.Rotate = o.Phase == "rotate"
		o.Phase = "resume"
		o.Resume = "等待复开"
	} else if o.Phase == "complete" {
		o.Status = "succeeded"
		o.Phase = o.Status
	}
	if out["cleanupPending"] == true {
		o.Rotate = o.Rotate || o.Phase == "rotate"
		o.Status, o.Phase, o.Message = "needsReview", "cleanup", "已提交，待清理"
		// 待核查阶段与 Phase 同步登记为 cleanup：既不残留早前的 rotate 等旧阶段
		// （否则 finishCleanup 会被误拒、recheck 会误报成功），也让管理员恢复
		// 时能按 cleanup 收敛。
		o.ReviewPhase = "cleanup"
	}
	e = s.db.CommitSave(ctx, o, item, remove, activate)
	var full *store.BackupFull
	if errors.As(e, &full) {
		o.Published = false
		if o.Stopped {
			o.Phase, o.Status, o.Outcome, o.Message = "resume", "running", "needsReview", "backup_limit_reached：配额改变，请调整上限后核查原任务"
			o.ReviewPhase = "poll"
			return s.persistSave(ctx, o)
		}
		return s.finishSave(ctx, o, "needsReview", "backup_limit_reached：配额改变，请调整上限后核查原任务")
	}
	if e != nil {
		return e
	}
	a := Actor{User: store.User{ID: o.ActorID, Username: o.Username}, Scheduled: o.RunID != "", ViaMCP: o.Channel == "mcp"}
	if remove != "" {
		if o.Kind != "delete" || !o.GenericBackup {
			s.backupRotateAudit(ctx, o, a, remove)
		}
	}
	if o.Status != "running" {
		s.backupFinishAudit(ctx, o, a, o.Status)
	}
	return nil
}
