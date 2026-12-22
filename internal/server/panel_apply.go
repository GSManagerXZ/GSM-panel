package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

const panelApplyPath = "/api/v1/system-upgrade/inspections/{inspectionID}/apply"
const panelReceiptWait = 12 * time.Minute
const panelImageUpdateReason = "容器版面板本体随镜像更新，不能从网页替换本体。"

func (s *Server) panelUpgradeBlockReason() string {
	if s.ImageManaged {
		return panelImageUpdateReason
	}
	return s.Deployment.Mode().UpgradeBlockReason()
}

func (s *Server) ApplyPanelUpgrade(c *gin.Context, inspectionID string) {
	if !s.sameOrigin(c) {
		return
	}
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	session, err := s.upgradeBrowserSession(c, actor)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	if s.replyPanelUpgrade(c, inspectionID, actor.ID, http.StatusAccepted) || !s.allowUpgradeWrite(c) {
		return
	}
	if s.ImageManaged {
		writeError(c, http.StatusForbidden, panelImageUpdateReason)
		return
	}
	if s.PanelUpdater == nil || s.SystemUpgrade == nil {
		writeError(c, http.StatusServiceUnavailable, "当前面板未接入本机更新执行器，请使用新版统一安装入口")
		return
	}
	if !s.upgradeApplyMu.TryLock() {
		writeError(c, http.StatusConflict, "正在交接面板升级，请先查询原编号")
		return
	}
	defer s.upgradeApplyMu.Unlock()
	if s.replyPanelUpgrade(c, inspectionID, actor.ID, http.StatusAccepted) || !s.allowUpgradeWrite(c) {
		return
	}
	item, err := s.SystemUpgrade.ClaimArchive(inspectionID, actor.ID)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(c, http.StatusNotFound, "预检不存在、已过期或不属于当前账号")
		} else {
			writeError(c, http.StatusConflict, err.Error())
		}
		return
	}
	defer s.SystemUpgrade.Release()
	if item.Result.Distribution != nil {
		writeError(c, http.StatusConflict, "完整发行 ZIP 请在原预检的组件确认中提交，不支持直接交接外层归档")
		return
	}
	deadline := time.Now().Add(2 * time.Minute)
	controller := http.NewResponseController(c.Writer)
	if err := controller.SetWriteDeadline(deadline.Add(5 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.failPanelApply(c, err)
		return
	}
	ctx, cancel := context.WithDeadline(context.WithoutCancel(c.Request.Context()), deadline)
	defer cancel()
	if reserved, err := s.Store.PanelReservedForRelease(ctx); err != nil || reserved {
		if err != nil {
			s.failPanelApply(c, err)
		} else {
			writeError(c, http.StatusConflict, systemupgrade.ErrApplyBusy.Error())
		}
		return
	}
	if err := s.PanelUpdater.Draft(inspectionID, *item.Result); err != nil {
		if errors.Is(err, systemupgrade.ErrApplyUnavailable) || errors.Is(err, systemupgrade.ErrApplyBusy) {
			writeError(c, http.StatusConflict, err.Error())
		} else {
			s.failPanelApply(c, err)
		}
		return
	}
	application := store.PanelUpgrade{ID: inspectionID, ArchiveSHA256: item.Result.ArchiveSHA256,
		Version: item.Result.Panel.Version, Status: "pending", OwnerID: actor.ID, Username: actor.Username, SubmittedAtNS: time.Now().UnixNano()}
	reserved, err := s.Store.ReservePanelUpgrade(ctx, application)
	if err != nil {
		// 提交结果不明时保留标记，重启只对账，不派发原请求。
		s.failPanelApply(c, err)
		return
	}
	if !reserved {
		s.logPanelUpgradeError(s.PanelUpdater.RemoveDraftMarker(inspectionID))
		writeError(c, http.StatusConflict, systemupgrade.ErrApplyBusy.Error())
		return
	}
	s.recordUpgradeAudit(ctx, application, false)
	if err := s.PanelUpdater.Stage(ctx, inspectionID, s.SystemUpgrade.ArchivePath(inspectionID), application.ArchiveSHA256); err != nil {
		s.failPanelApply(c, err)
		return
	}
	if err := s.Store.CheckInstanceSession(ctx, session, actor.ID); err != nil {
		writeError(c, http.StatusUnauthorized, "交接前凭据已失效，未应用升级；请用有效凭据核对原编号")
		return
	}
	if !s.allowUpgradeWrite(c) {
		// 未发布的草稿由对账器收尾，不能被执行器当作已交接请求。
		return
	}
	published, err := s.PanelUpdater.Publish(inspectionID)
	if !published {
		s.failPanelApply(c, err)
		return
	}
	s.logPanelUpgradeError(err)
	s.logPanelUpgradeError(s.SystemUpgrade.ConsumeArchive(inspectionID))
	s.syncPanelUpgradeTask(ctx, application)
	c.JSON(http.StatusAccepted, panelUpgradeApplication(application))
	// 先尝试发送回执；即使连接断开，已持久化的交接仍由独立执行器处理。
	_ = http.NewResponseController(c.Writer).Flush()
	s.logPanelUpgradeError(s.PanelUpdater.Wake())
}

func (s *Server) GetPanelUpgradeApplication(c *gin.Context, inspectionID string) {
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	if !s.replyPanelUpgrade(c, inspectionID, actor.ID, http.StatusOK) {
		writeError(c, http.StatusNotFound, "未找到此编号的升级确认记录，请勿自动重传")
	}
}

func (s *Server) replyPanelUpgrade(c *gin.Context, id string, ownerID int64, status int) bool {
	item, err := s.Store.PanelUpgrade(c.Request.Context(), id, ownerID)
	if errors.Is(err, sql.ErrNoRows) {
		return false
	}
	if err != nil {
		s.failPanelApply(c, err)
		return true
	}
	c.JSON(status, panelUpgradeApplication(item))
	return true
}

func panelUpgradeApplication(item store.PanelUpgrade) api.PanelUpgradeApplication {
	status := item.Status
	if status == "pending" && time.Since(time.Unix(0, item.SubmittedAtNS)) >= panelReceiptWait {
		status = "recovery_required"
	}
	message := map[string]string{
		"pending":           "已记录升级确认，等待独立执行器回执，期间面板可能断开",
		"succeeded":         "新版面板已启动并通过就绪检查",
		"failed":            "本次升级未应用，请检查本机安装入口的状态与日志",
		"rolled_back":       "升级失败，原面板已恢复",
		"recovery_required": "升级结果尚未安全确认，请使用同批本机安装入口恢复并核对，勿重传",
	}[status]
	return api.PanelUpgradeApplication{Id: item.ID, ArchiveSha256: item.ArchiveSHA256, Version: item.Version,
		Status: api.PanelUpgradeApplicationStatus(status), Message: &message}
}

func (s *Server) failPanelApply(c *gin.Context, err error) {
	s.logPanelUpgradeError(err)
	writeError(c, http.StatusServiceUnavailable, "面板升级交接未能确认，请按原编号核对，不要直接重传")
}

func (s *Server) logPanelUpgradeError(err error) {
	if err != nil && s.Logger != nil {
		s.Logger.Error("面板升级交接或回执处理失败", "error", err)
	}
}

// ReconcilePanelUpgrade only consumes an original request's receipt or detects an unsubmitted draft.
func (s *Server) ReconcilePanelUpgrade(ctx context.Context) {
	if s.PanelUpdater == nil || !s.upgradeApplyMu.TryLock() {
		return
	}
	defer s.upgradeApplyMu.Unlock()
	item, err := s.Store.PendingPanelUpgrade(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	if err != nil {
		s.logPanelUpgradeError(err)
		return
	}
	receipt, err := s.PanelUpdater.ReadReceipt(item.ID, item.ArchiveSHA256)
	wasDraft := false
	switch {
	case err == nil:
		item.Status = receipt.Status
	case errors.Is(err, os.ErrNotExist):
		wasDraft, err = s.PanelUpdater.Unpublished(item.ID)
		if err != nil || !wasDraft {
			s.logPanelUpgradeError(err)
			return
		}
		if err := s.PanelUpdater.AbortDraft(item.ID); err != nil {
			s.logPanelUpgradeError(err)
			return
		}
		item.Status = "failed"
	default:
		s.logPanelUpgradeError(err)
		return
	}
	s.recordUpgradeAudit(ctx, item, false)
	s.recordUpgradeAudit(ctx, item, true)
	if err := s.Store.FinishPanelUpgrade(ctx, item.ID, item.Status); err != nil {
		s.logPanelUpgradeError(err)
		return
	}
	s.syncPanelUpgradeTask(ctx, item)
	if wasDraft {
		s.logPanelUpgradeError(s.PanelUpdater.RemoveDraftMarker(item.ID))
	}
}

func (s *Server) recordUpgradeAudit(ctx context.Context, item store.PanelUpgrade, finished bool) {
	if s.Audit == nil {
		return
	}
	entry := audit.Entry{UserID: item.OwnerID, Username: item.Username, TargetID: item.ID,
		OccurredAt: time.Unix(0, item.SubmittedAtNS), Operation: "submitPanelUpgrade", OperationLabel: "确认面板升级：「" + item.ID + "」",
		Transport: "http", Method: http.MethodPost, Route: panelApplyPath, Status: http.StatusAccepted, Outcome: "success"}
	if finished {
		entry.OccurredAt = time.Now()
		entry.Operation, entry.OperationLabel = "finishPanelUpgrade", "完成面板升级：「"+item.ID+"」"
		entry.Transport, entry.Method, entry.Route, entry.Status = "internal", "", "", 0
		if item.Status != "succeeded" {
			entry.Outcome = "failure"
		}
	}
	s.logPanelUpgradeError(s.Audit.RecordOnce(ctx, entry))
}

func (s *Server) syncPanelUpgradeTask(ctx context.Context, item store.PanelUpgrade) {
	if s.Store == nil || item.ID == "" {
		return
	}
	child, err := s.Store.IsReleasePanelChild(ctx, item.ID)
	if err != nil || child {
		s.logPanelUpgradeError(err)
		return
	}
	status := "running"
	progress := 50
	msg := "已交接至独立更新执行器，等待重启回执"
	errText := ""
	switch item.Status {
	case "succeeded":
		status, progress, msg = "succeeded", 100, "新版面板已启动并通过就绪检查"
	case "failed":
		status, progress, msg, errText = "failed", 50, "", "本次升级未应用，请检查本机安装入口的状态与日志"
	case "rolled_back":
		status, progress, msg, errText = "failed", 50, "", "升级失败，原面板已恢复"
	case "recovery_required":
		status, progress, msg, errText = "interrupted", 50, "", "升级结果尚未安全确认，请使用同批本机安装入口恢复并核对"
	}
	title := "应用面板升级"
	if item.Version != "" {
		title += "：" + item.Version
	}
	syncCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, err = s.Store.SyncExternalTask(syncCtx, store.ExternalTaskUpdate{
		ExternalKey: "panel-upgrade:" + item.ID,
		OwnerID:     item.OwnerID,
		TaskType:    "panel-upgrade.apply",
		Title:       title,
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	})
	s.logPanelUpgradeError(err)
}
