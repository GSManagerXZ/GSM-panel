package instances

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func uploadPath(op string) string { return ".gsm-mc-saves/txn/" + op + "/in.zip" }

func exportPath(op string) string { return ".gsm-mc-saves/exports/" + op + "/world.zip" }

func (s *Service) SaveTransfer(ctx context.Context, a Actor, id string, in SaveInput, secure bool) (any, error) {
	defer s.lock(id)()
	ctx, checkNode := nodes.WithFileAccess(ctx)
	c, e := s.saveContext(ctx, a, id)
	if e != nil {
		return nil, e
	}
	count := 0
	for _, v := range []string{in.Import, in.Export, in.SaveID} {
		if v != "" {
			count++
		}
	}
	if count != 1 {
		return nil, catalogInvalid("请选择唯一传输目标")
	}
	// 存档代理限制在副作用前检查，不影响已支持 API Key 的通用文件传输。
	if store.IsInstanceAPIKeyID(a.SessionID) && c.node.FileProxyEnabled() {
		return nil, fileConflict("该节点启用了面板文件代理，存档代理传输仅支持原浏览器会话；请改用浏览器页面传输，未签发票据")
	}
	var o store.SaveOp
	path, direction, size := savePath(in.SaveID), "download", uint64(maxSaveBytes)
	if in.SaveID != "" {
		x, e := c.item(in.SaveID)
		if e != nil || x.State != "ready" || !fileUUID(x.ID) {
			return nil, ErrNotFound
		}
	} else {
		o, e = s.findSaveOp(ctx, id, in.Import+in.Export)
		if e != nil {
			return nil, e
		}
		if o.ActorID != a.User.ID || o.Scope != c.bound.version(id) || o.Registration != c.node.Registration || o.Library != c.library {
			return nil, ErrForbidden
		}
		if in.Import != "" && o.Kind == "import" && o.Phase == "upload" && s.now().Before(o.Deadline) {
			path, direction, size = uploadPath(o.ID), "upload", uint64(o.Bytes)
			if !fileUUID(o.ID) {
				return nil, ErrConflict
			}
			// Scoped PUT requires a pre-existing parent. Never accept a directory from the client.
			w := s.deploymentWire(o.Registration)
			for _, dir := range []string{".gsm-mc-saves", ".gsm-mc-saves/txn", ".gsm-mc-saves/txn/" + o.ID} {
				params := map[string]any{"scope": c.bound.binding, "operation": "create", "path": dir, "kind": "directory"}
				if _, err := w.Call(ctx, o.NodeID, instancewire.Files, fileAction, uuid.NewString(), params); err != nil {
					if _, err = w.Call(ctx, o.NodeID, instancewire.Files, fileAction, uuid.NewString(), map[string]any{"scope": c.bound.binding, "operation": "list", "path": dir}); err != nil {
						return nil, fileConflict("无法准备存档上传目录")
					}
				}
			}
		} else if in.Export != "" && o.Kind == "export" && o.Status == "succeeded" && o.Phase == "succeeded" && s.now().Before(o.Deadline) {
			path = exportPath(o.ID)
		} else {
			return nil, ErrConflict
		}
		if o.Transfer != "" {
			r, e := s.readFileReceipt(ctx, o.Transfer)
			if e == nil && r.TransferState != nil && !transferFinished(r.TransferState.Status) {
				if e = s.controlFileTransfer(ctx, r, "Revoke"); e != nil {
					return nil, e
				}
			}
		}
	}
	t, e := s.issueBoundTransfer(ctx, a, c.r, c.bound, FileTransferInput{Direction: direction, Path: path}, secure, size, s.deploymentWire(c.node.Registration), checkNode)
	if e != nil {
		return nil, e
	}
	if o.ID != "" {
		o.Transfer = t.ID
		if e = s.persistSave(ctx, o); e != nil {
			return nil, e
		}
	}
	s.record(ctx, a, "issueMinecraftSaveTransfer", "签发存档传输："+c.r.Name, id+"/"+t.ID, "issued")
	return t, nil
}

func saveOperationView(a Actor, o store.SaveOp) store.SaveView {
	v := o.SaveView
	v.Own = o.ActorID == a.User.ID
	if v.Own && o.Phase == "upload" {
		v.TransferID = o.Transfer
	}
	if o.Kind == "backup" {
		v.BackupResult = o.Outcome
	}
	return v
}

func (s *Service) SaveOperations(ctx context.Context, a Actor, id, key, action string, in SaveInput) (any, error) {
	defer s.lock(id)()
	return s.saveOperations(ctx, a, id, key, action, in, false)
}

func (s *Service) saveOperations(ctx context.Context, a Actor, id, key, action string, in SaveInput, generic bool) (any, error) {
	if generic {
		if _, e := s.authorized(ctx, a, id, false); e != nil {
			return nil, e
		}
		o, e := s.findSaveOp(ctx, id, key)
		if e != nil || !publicBackupOperation(o) {
			return nil, ErrNotFound
		}
	}
	// 管理员核查恢复暂存清理、或查看操作详情时，不要求实例当前工作目录仍是原目录：
	// 工作目录在非独占期从 A 切到 B 后，原 A 清理的恢复必须仍按原登记与原目录绑定
	// 执行，绝不被当前目录作用域拒绝而与独占锁互相卡死。
	adminCleanupRecover := false
	if a.User.Role == "admin" && (action == "recover" || action == "get") {
		if o, e := s.findSaveOp(ctx, id, key); e == nil && (action == "get" || o.Recovery == "cleanup") {
			adminCleanupRecover = true
		}
	}
	r, b, e := s.fileRoot(ctx, a, id)
	if e != nil {
		if !adminCleanupRecover {
			return nil, e
		}
		if r, e = s.authorized(ctx, a, id, false); e != nil {
			return nil, e
		}
	}
	if action == "list" {
		ops, e := s.db.SaveOps(ctx, id, key)
		views := []store.SaveView{}
		for _, o := range ops {
			if o.Edition == store.DirectoryBackupEdition {
				continue
			}
			views = append(views, saveOperationView(a, o))
		}
		return map[string]any{"items": views}, e
	}
	o, e := s.findSaveOp(ctx, id, key)
	if e != nil {
		return nil, e
	}
	if !generic && o.Edition == store.DirectoryBackupEdition {
		return nil, ErrNotFound
	}
	if action == "get" {
		return saveOperationView(a, o), nil
	}
	if o.ActorID != a.User.ID && a.User.Role != "admin" {
		return nil, ErrForbidden
	}
	if adminCleanupRecover && action == "recover" {
		// 管理员恢复暂存清理：只校验会话授权与原节点登记，不要求当前目录仍是
		// 原目录，也不要求当前预设仍支持 Minecraft 存档；恢复后仍按原 o.Binding
		// 与 targetOpId 由后台派发清理，绝不向新目录派发。
		if _, e := s.authorized(ctx, a, id, false); e != nil {
			return nil, e
		}
		node, e := s.db.Node(ctx, o.NodeID)
		if e != nil || node.Registration != o.Registration {
			return nil, ErrConflict
		}
	} else {
		if o.Scope != b.version(id) || o.NodeID != r.NodeID {
			return nil, ErrConflict
		}
		node, e := s.db.Node(ctx, r.NodeID)
		if e != nil || node.Registration != o.Registration {
			return nil, ErrConflict
		}
	}
	code := ""
	switch action {
	case "finalize":
		if o.Kind != "import" || in.Transfer == "" || o.Transfer != in.Transfer {
			return nil, ErrConflict
		}
		if o.Phase != "upload" {
			return o.SaveView, nil
		}
		status, e := s.TransferStatus(ctx, a, id, in.Transfer)
		if e != nil {
			return nil, e
		}
		if status.Status != opCompleted || status.BytesTransferred != strconv.FormatInt(o.Bytes, 10) {
			return nil, fileConflict("请等待上传完成并核对文件大小")
		}
		o.Phase = "waiting"
		code = "finalizeMinecraftSaveImport"
	case "cancel":
		code = "cancelMinecraftSaveOperation"
		if generic {
			code = "cancelInstanceBackupOperation"
		}
		if o.Status == "queued" && (o.Phase == "waiting" || o.Phase == "upload") {
			if o.Kind == "import" {
				if e = s.queueImportCleanup(ctx, o, "canceled", "导入已取消"); e != nil {
					return nil, e
				}
				fresh, e := s.findSaveOp(ctx, id, o.ID)
				if e != nil {
					return nil, e
				}
				s.record(ctx, a, code, "更新存档操作："+r.Name, id+"/"+o.ID, fresh.Status)
				return fresh.SaveView, nil
			}
			if o.Transfer != "" {
				if receipt, e := s.readFileReceipt(ctx, o.Transfer); e == nil {
					if e = s.controlFileTransfer(ctx, receipt, "Revoke"); e != nil {
						return nil, e
					}
				}
			}
			if e = s.saveTransferTerminalErr(ctx, o); e != nil {
				return nil, e
			}
			o.Status, o.Phase = "canceled", "canceled"
		} else if o.Phase == "poll" && o.TaskID != "" && o.Retiring == "" {
			gw, ok := s.deploymentWire(o.Registration).(interface {
				CancelTask(context.Context, string, string, string, string, string) (instancewire.TaskResult, error)
			})
			if !ok {
				return nil, ErrConflict
			}
			if _, e = gw.CancelTask(ctx, o.NodeID, instancewire.Files, instancewire.SaveAction, o.Dispatch, o.TaskID); e != nil {
				return nil, e
			}
			o.Message = "已请求取消，等待原任务结果"
		} else {
			return nil, ErrConflict
		}
	case "recover":
		if o.Status != "needsReview" || in.Action != "recheck" && in.Action != "rollback" && in.Action != "finishCleanup" {
			return nil, ErrConflict
		}
		code = "recoverMinecraftSaveOperation"
		if generic {
			code = "recheckInstanceBackupOperation"
		}
		if o.RunID == "" && o.ActorID == a.User.ID {
			o.Session = a.SessionID
		}
		if a.User.Role == "admin" && (o.ActorID != a.User.ID || o.RunID != "") {
			o.ReviewerID, o.ReviewerSession = a.User.ID, a.SessionID
		}
		o.Deadline = s.now().Add(time.Hour)
		if o.Recovery == "cleanup" {
			// 暂存清理恢复：直接送回按原登记、原目录绑定和 targetOpId 执行的
			// 后台非独占清理路径，不要求实例当前预设仍支持 Minecraft 存档，
			// 也绝不送往依赖 saveContext 预设检查的 advanceSave。
			if o.Binding == nil {
				// 没有可绑定的目录时无法派发清理，直接按原结果结束并释放独占锁。
				o.Recovery, o.Status, o.Phase = "", o.Outcome, o.Outcome
				if o.Status != "failed" && o.Status != "canceled" {
					o.Status, o.Phase = "canceled", "canceled"
				}
				break
			}
			o.Status, o.Phase = o.Outcome, "cleanup"
			if o.Status != "failed" {
				o.Status = "canceled"
			}
			// 明确失败或记录已不存在时 TaskID/Dispatch 已清空，直接触发新派发；
			// 离线超时未决时保留原提交键，先按原编号核对再决定是否重发。
			break
		}
		o.Status = "queued"
		if generic && o.Edition == store.DirectoryBackupEdition && o.ReviewPhase == "cleanup" && o.Published && o.Journal != "" {
			// 只有已确认提交且仅欠收尾的原日志才可清理；普通待核查不执行删除。
			o.Phase, o.Recovery = "recover", "finishCleanup"
		} else if o.Edition == store.DirectoryBackupEdition && o.ReviewPhase == "poll" && o.Journal != "" && o.Recovery == "" {
			// 先查原宿主任务，再结合该任务的插件日志处理终态未知。
			o.Phase = "verifyBackup"
		} else if o.ReviewPhase == "rotate" {
			// 已入库备份的收尾轮换待核查：只允许 recheck 切回 rotate 重新核验并
			// 派发删除。此时库内 retiring 行对应的删除提交键尚未生成（或已随退回
			// 清空），o.Journal 仍是上一步打包日志编号；finishCleanup/rollback 绝
			// 不能落入该旧日志的恢复路径——旧日志的 committed 回执会把 retired
			// 旧包元数据误删并误报成功，节点上的旧包成为孤儿。
			if in.Action != "recheck" {
				return nil, ErrConflict
			}
			o.Phase, o.ReviewPhase = o.ReviewPhase, ""
		} else if in.Action == "recheck" && (o.ReviewPhase == "stop" || o.ReviewPhase == "start" || o.ReviewPhase == "resume" || o.ReviewPhase == "packing") {
			o.Phase, o.ReviewPhase = o.ReviewPhase, ""
		} else if o.Journal != "" {
			// 落入 recover 的恢复路径不消费也不清空 ReviewPhase：待核查阶段记录
			// 仍需保留原阶段供后续核查；残留的 rotate 已在上方消费时清空，绝不
			// 会泄漏到后续 cleanup 待核查误拦 finishCleanup。
			o.Phase, o.Recovery = "recover", in.Action
		} else {
			return nil, ErrConflict
		}
	default:
		return nil, ErrInvalid
	}
	if e = s.persistSave(ctx, o); e != nil {
		return nil, e
	}
	o.Revision++
	s.record(ctx, a, code, "更新存档操作："+r.Name, id+"/"+o.ID, o.Status)
	return o.SaveView, nil
}

func (s *Service) queueScheduleBackup(ctx context.Context, p store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, a Actor, action ScheduleAction) error {
	var o store.SaveOp
	var e error
	if run.DirectoryBackup == nil {
		o, e = s.prepareSave(ctx, a, row.InstanceID, "", "backup", SaveInput{Mode: action.Mode, RequestID: uuid.NewString()}, run.ID, run.Cursor)
	} else {
		r, authErr := s.authorized(ctx, a, row.InstanceID, false)
		if authErr != nil || s.verifyDirectoryBackupPreset(ctx, r, run.DirectoryBackup.PresetID, run.DirectoryBackup.PresetRevision) != nil {
			return s.failScheduleStep(ctx, p, row, run, "备份预设或实例绑定已变化，请核对目录并重新保存定时任务")
		}
		o, e = s.prepareDirectoryBackup(ctx, a, row.InstanceID, "", "backup", BackupInput{BackupPresetRef: *run.DirectoryBackup, Mode: action.Mode, RequestID: uuid.NewString()}, 0, run.ID, run.Cursor)
	}
	if e != nil || o.Generation != run.RunID {
		return s.failScheduleStep(ctx, p, row, run, "无法确认备份条件、原运行代次或存档库权限")
	}
	step.Status, step.SaveOperationID, step.StartedAt, step.Message = "running", o.ID, new(s.now().UTC()), "等待存档备份结果"
	run.Status, run.Message, run.UpdatedAt = "waiting", step.Message, s.now().UTC()
	update, e := scheduleRunToRow(run, row.Revision, row.OperationID)
	if e != nil {
		return e
	}
	if e = s.db.SaveInstanceScheduleBackup(ctx, update, o); e != nil {
		if errors.Is(e, store.ErrInstanceScheduleConflict) {
			return e
		}
		step.SaveOperationID = ""
		if errors.Is(e, store.ErrGamePresetConflict) {
			return s.failScheduleStep(ctx, p, row, run, "备份预设或实例绑定已变化，请核对目录并重新保存定时任务")
		}
		return s.failScheduleStep(ctx, p, row, run, "计划授权或实例状态已变化")
	}
	s.saveAudit(ctx, a, o)
	return errScheduleAdvanceWait
}

func (s *Service) pollScheduleBackup(ctx context.Context, p store.InstanceSchedule, row store.InstanceScheduleRun, run scheduleRunRecord, step *ScheduleRunStep, stale bool) error {
	o, e := s.findSaveOp(ctx, row.InstanceID, step.SaveOperationID)
	if e != nil || o.RunID != row.ID || o.StepIndex != run.Cursor || o.Status == "needsReview" {
		if run.Status == "needsReview" {
			return errScheduleAdvanceWait
		}
		return s.settleScheduleRun(ctx, p, row, run, "needsReview", "等待原备份操作核查")
	}
	switch o.Status {
	case "succeeded":
		step.SaveID = o.SaveID
		if o.Resume != "" {
			op, e := s.readOperation(ctx, o.Power)
			if e != nil || op.Status != opCompleted || op.Action != "start" || op.ResultRunID == "" || op.ResultRunMode == "" {
				return s.failScheduleStep(ctx, p, row, run, "备份成功，复开回执缺少非空运行代次，未继续后续动作")
			}
			run.RunID, run.RunMode = op.ResultRunID, op.ResultRunMode
		}
		return s.completeScheduleStep(ctx, p, row, run, step, "备份入库及滚动回收完成", stale)
	case "failed", "canceled":
		return s.failScheduleStep(ctx, p, row, run, o.Message)
	}
	return errScheduleAdvanceWait
}
