package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

type releaseStepReceipt struct {
	Kind          string     `json:"kind"`
	NodeID        string     `json:"nodeId"`
	Name          string     `json:"name"`
	ComponentIDs  []string   `json:"componentIds"`
	Status        string     `json:"status"`
	Message       string     `json:"message,omitempty"`
	BatchID       string     `json:"batchId,omitempty"`
	UploadID      string     `json:"uploadId,omitempty"`
	PrepareTaskID string     `json:"prepareTaskId,omitempty"`
	ApplyTaskID   string     `json:"applyTaskId,omitempty"`
	Deadline      *time.Time `json:"deadline,omitempty"`
}

type releasePanelReceipt struct {
	Version string `json:"version"`
	Status  string `json:"status"`
	Message string `json:"message,omitempty"`
}

type releaseReceipt struct {
	ID             string                      `json:"id"`
	InspectionID   string                      `json:"inspectionId"`
	ArchiveSHA256  string                      `json:"archiveSha256"`
	Size           int64                       `json:"size"`
	Status         string                      `json:"status"`
	Message        string                      `json:"message,omitempty"`
	Main           systemupgrade.ArchiveSlice  `json:"main"`
	FileComponents *systemupgrade.ArchiveSlice `json:"fileComponents,omitempty"`
	Steps          []releaseStepReceipt        `json:"steps"`
	Panel          *releasePanelReceipt        `json:"panel,omitempty"`
}

func (s *Server) GetReleaseUpgrade(c *gin.Context, id string) {
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	if !validReleaseHex(id, 32) {
		s.nodeUpgradeError(c, nodeupgrade.ErrInvalid)
		return
	}
	r, err := s.Store.ReleaseUpgrade(c.Request.Context(), id, actor.ID)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(c, http.StatusNotFound, "未找到此编号的完整发行包确认记录；请核对编号，不要自动重发")
		return
	}
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	s.replyReleaseUpgrade(c, r, http.StatusOK)
}

func (s *Server) replyReleaseUpgrade(c *gin.Context, r store.ReleaseUpgrade, status int) {
	var plan releasePlan
	if err := json.Unmarshal(r.Payload, &plan); err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	out, err := s.releaseReceipt(c.Request.Context(), r, plan)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(status, out)
}

func (s *Server) releaseReceipt(ctx context.Context, r store.ReleaseUpgrade, plan releasePlan) (releaseReceipt, error) {
	out := releaseReceipt{ID: r.ID, InspectionID: plan.InspectionID, ArchiveSHA256: plan.ArchiveSHA256, Size: plan.Size,
		Status: "pending", Message: r.Message, Main: plan.Main, FileComponents: plan.Files, Steps: []releaseStepReceipt{}}
	if r.Phase == "failed" || r.Phase == "succeeded" {
		out.Status = r.Phase
	}
	rows, err := s.Store.ReleaseChildren(ctx, r.ID)
	if err != nil {
		return out, err
	}
	children := make(map[string]store.NodeUpgradeTarget, len(rows))
	for _, row := range rows {
		children[row.Batch.ID] = row.Target
	}
	for _, step := range plan.Steps {
		receipt := releaseStepReceipt{Kind: step.Kind, NodeID: step.Child.NodeID, Name: step.Name, ComponentIDs: step.ComponentIDs, Status: "waiting"}
		if t, ok := children[step.Child.Batch.ID]; ok {
			receipt.BatchID, receipt.Status, receipt.Message = t.BatchID, t.Status, t.Message
			receipt.UploadID, receipt.PrepareTaskID, receipt.ApplyTaskID = t.UploadID, t.PrepareTaskID, t.ApplyTaskID
			if !t.Deadline.IsZero() {
				receipt.Deadline = &t.Deadline
			}
			if t.Status == "needsReview" && out.Status == "pending" {
				out.Status, out.Message = "needsReview", "节点应用结果待核实，继续对账原任务；不会重发或重启面板"
			}
		} else if r.Phase == "failed" {
			receipt.Status, receipt.Message = "notSubmitted", "前置阶段未通过，未提交"
		}
		out.Steps = append(out.Steps, receipt)
	}
	if plan.Panel != nil {
		out.Panel = &releasePanelReceipt{Version: plan.Panel.Version, Status: "waiting"}
		p, err := s.Store.PanelUpgrade(ctx, panelReleaseID(r.ID), r.OwnerID)
		switch {
		case err == nil:
			view := panelUpgradeApplication(p)
			out.Panel.Status, out.Panel.Message = string(view.Status), *view.Message
			if out.Panel.Status == "recovery_required" && out.Status == "pending" {
				out.Status, out.Message = "needsReview", out.Panel.Message
			}
		case errors.Is(err, sql.ErrNoRows):
			if r.Phase == "failed" {
				out.Panel.Status, out.Panel.Message = "notSubmitted", r.Message
			}
		default:
			return out, err
		}
	}
	if out.Status == "pending" {
		out.Message = releasePendingMessage(r.Phase, out.Steps)
	}
	return out, nil
}

const releaseAwaitingBrowser = "等待浏览器在升级页为尚未领票的节点上传原签名内包"

func releasePendingMessage(phase string, steps []releaseStepReceipt) string {
	switch phase {
	case "panelReady":
		return "正在核对面板内包，尚未交接重启"
	case "panelHandoff":
		return "等待独立更新执行器回执，期间面板可能暂时断开"
	}
	var waiting, uploading bool
	for _, step := range steps {
		waiting = waiting || step.Status == "pending"
		uploading = uploading || step.Status == "uploading"
	}
	switch {
	case uploading:
		return "节点已进入上传阶段，尚未核实完整归档；请在升级页按原确认编号查看，不要重传"
	case waiting:
		return releaseAwaitingBrowser
	default:
		return "正在核对节点的准备或应用回执"
	}
}

func panelReleaseID(id string) string { return nodeupgrade.SnapshotHash([]string{"panel", id})[:32] }

// ReconcileReleaseUpgrades 只依据已持久化的子回执推进。只读接口从不推进阶段。
func (s *Server) ReconcileReleaseUpgrades(ctx context.Context) {
	if s.Store == nil || !s.upgradeApplyMu.TryLock() {
		return
	}
	defer s.upgradeApplyMu.Unlock()
	rows, err := s.Store.ActiveReleaseUpgrades(ctx)
	if err != nil {
		s.logPanelUpgradeError(err)
		return
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return
		}
		if err := s.advanceRelease(ctx, row); err != nil && !errors.Is(err, store.ErrNodeUpgradeConflict) {
			s.logPanelUpgradeError(err)
		}
	}
	if s.SystemUpgrade != nil {
		s.logPanelUpgradeError(s.SystemUpgrade.PruneReleaseArchives(func(id string) (bool, error) {
			return s.Store.ReleaseArchiveNeeded(ctx, id)
		}))
	}
}

func (s *Server) advanceRelease(ctx context.Context, r store.ReleaseUpgrade) error {
	var plan releasePlan
	if err := json.Unmarshal(r.Payload, &plan); err != nil {
		return err
	}
	out, err := s.releaseReceipt(ctx, r, plan)
	if err != nil {
		return err
	}
	if r.Phase == "succeeded" || r.Phase == "failed" {
		return s.syncReleaseUpgrade(ctx, r, r.Phase, r.Message)
	}
	advance := func(phase, reason string) error {
		return s.Store.AdvanceReleaseUpgrade(ctx, r, phase, reason, plan.children(phase), nodeupgrade.ReleaseUploadDeadline(), nil)
	}
	switch r.Phase {
	case "plugins", "files":
		kind := "plugins"
		if r.Phase == "files" {
			kind = "fileComponents"
		}
		allDone, anyFailed := releaseStepsComplete(out.Steps, kind)
		if allDone {
			if anyFailed {
				return advance("failed", "所选节点有安装或升级未完成；不撤回已成功的节点，面板未升级")
			}
			if r.Phase == "plugins" && len(plan.children("files")) != 0 || plan.Panel != nil {
				if reason, err := s.releaseWriteReason(ctx, r); err != nil {
					return err
				} else if reason != "" {
					return advance("failed", reason)
				}
			}
			if r.Phase == "plugins" && len(plan.children("files")) != 0 {
				return advance("files", "普通插件已完成，等待上传签名 Linux 文件组合")
			}
			if plan.Panel == nil {
				return advance("succeeded", "所选节点插件全部已完成")
			}
			return advance("panelReady", "节点均已完成，准备交接面板升级")
		}
	case "panelReady":
		return s.handoffReleasePanel(ctx, r, plan)
	case "panelHandoff":
		switch out.Panel.Status {
		case "succeeded":
			return advance("succeeded", "所有所选组件均已完成，面板已通过独立更新器就绪检查")
		case "failed", "rolled_back":
			return advance("failed", out.Panel.Message)
		}
	}
	return s.syncReleaseUpgrade(ctx, r, out.Status, out.Message)
}

func releaseStepsComplete(steps []releaseStepReceipt, kind string) (allDone, anyFailed bool) {
	allDone = true
	for _, step := range steps {
		if step.Kind != kind {
			continue
		}
		switch step.Status {
		case "updated", "alreadyCurrent":
		case "failed", "rolledBack", "notSubmitted":
			anyFailed = true
		default:
			allDone = false
		}
	}
	return allDone, anyFailed
}

func (s *Server) releaseWriteReason(ctx context.Context, row store.ReleaseUpgrade) (string, error) {
	if reason := s.Deployment.Mode().UpgradeBlockReason(); reason != "" {
		return reason, nil
	}
	active, err := s.Store.ActiveAdmin(row.OwnerID)
	if err != nil {
		return "", err
	}
	if !active || row.Session == "" || store.IsInstanceAPIKeyID(row.Session) {
		return "原操作者或浏览器会话已失效，未提交下一阶段", nil
	}
	if err := s.Store.CheckInstanceSession(ctx, row.Session, row.OwnerID); err != nil {
		if errors.Is(err, store.ErrSessionNotFound) {
			return "原浏览器会话已失效，未提交下一阶段", nil
		}
		return "", err
	}
	return "", nil
}

func (s *Server) handoffReleasePanel(ctx context.Context, row store.ReleaseUpgrade, plan releasePlan) error {
	fail := func(reason string) error {
		return s.Store.AdvanceReleaseUpgrade(ctx, row, "failed", reason, nil, time.Time{}, nil)
	}
	if s.ImageManaged {
		return fail(panelImageUpdateReason)
	}
	if reason, err := s.releaseWriteReason(ctx, row); err != nil {
		return err
	} else if reason != "" {
		return fail(reason)
	}
	if s.PanelUpdater == nil || s.SystemUpgrade == nil || plan.Panel == nil || s.PanelUpdater.CurrentBuildSHA256() != plan.Panel.Previous {
		return fail("面板原构建或安装环境已变化，未交接重启")
	}
	path := s.SystemUpgrade.ReleaseArchivePath(row.ID)
	f, err := os.Open(path)
	if err != nil {
		return fail("私有暂存的签名面板内包无法打开，未交接重启")
	}
	call, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	r, inspectErr := s.PanelUpdater.Inspect(call, f, plan.Main.Size, currentPanelTarget(s.Version))
	_ = f.Close()
	if inspectErr != nil || !r.ApplyAvailable || r.ArchiveSHA256 != plan.Main.SHA256 || r.PanelBuildSHA256() != plan.Panel.Candidate ||
		r.VerifiedSigningKeyID() != plan.Panel.KeyID || r.Panel == nil || r.Panel.Version != plan.Panel.Version {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fail("面板内包摘要、发行信任或兼容性已变化，未交接重启")
	}
	id := panelReleaseID(row.ID)
	if err := s.PanelUpdater.Draft(id, r); err != nil {
		if errors.Is(err, os.ErrExist) {
			// 无对应持久交接的原草稿不是可执行请求；核实后结束，不再创建草稿。
			if unpublished, verifyErr := s.PanelUpdater.Unpublished(id); verifyErr == nil && unpublished {
				if removeErr := s.PanelUpdater.RemoveDraftMarker(id); removeErr != nil {
					return removeErr
				}
				return fail("上次进程在持久交接前中断，未应用面板升级")
			}
		}
		return fail("不能建立面板升级草稿；未交接重启，请检查本机安装入口")
	}
	p := store.PanelUpgrade{ID: id, OwnerID: row.OwnerID, Username: row.Username, ArchiveSHA256: plan.Main.SHA256,
		Version: plan.Panel.Version, Status: "pending", SubmittedAtNS: time.Now().UnixNano()}
	if err := s.Store.AdvanceReleaseUpgrade(call, row, "panelHandoff", "等待独立更新执行器回执，期间面板可能暂时断开", nil, time.Time{}, &p); err != nil {
		// 保留原草稿以备对账：不能假定数据库提交失败意味着没有持久保存。
		return err
	}
	if err := s.PanelUpdater.Stage(call, id, path, p.ArchiveSHA256); err != nil {
		return err
	}
	if reason, err := s.releaseWriteReason(call, row); err != nil || reason != "" {
		return errors.Join(err, fmt.Errorf("面板交接前复核未通过：%s", reason))
	}
	if published, err := s.PanelUpdater.Publish(id); !published {
		return err
	} else {
		s.logPanelUpgradeError(err)
	}
	return s.PanelUpdater.Wake()
}

func (s *Server) syncReleaseUpgrade(ctx context.Context, row store.ReleaseUpgrade, status, message string) error {
	taskStatus, progress := "running", 20
	code, outcome, errText := "", "", ""
	switch status {
	case "succeeded":
		taskStatus, progress, code, outcome = "succeeded", 100, "finishReleaseUpgrade", "success"
	case "failed":
		taskStatus, progress, code, outcome, errText = "failed", 50, "finishReleaseUpgrade", "failure", message
	case "needsReview":
		// 外部任务的终态不会改回运行中；原号仍在持续对账，不提前把卡片设为终态。
		progress = 60
	}
	call, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var auditErr error
	if s.Audit != nil {
		auditErr = s.Audit.RecordOnce(call, audit.Entry{UserID: row.OwnerID, Username: row.Username, TargetID: row.ID,
			OccurredAt: time.Unix(0, row.CreatedAtNS), Operation: "submitReleaseUpgrade", OperationLabel: "确认完整发行包升级：「" + row.ID + "」",
			Transport: "http", Method: http.MethodPost, Outcome: "success", Status: http.StatusAccepted})
		if code != "" {
			auditErr = errors.Join(auditErr, s.Audit.RecordOnce(call, audit.Entry{UserID: row.OwnerID, Username: row.Username, TargetID: row.ID,
				OccurredAt: time.Now(), Operation: code, OperationLabel: "结束完整发行包升级：「" + row.ID + "」", Transport: "internal", Outcome: outcome}))
		}
	}
	_, taskErr := s.Store.SyncExternalTask(call, store.ExternalTaskUpdate{ExternalKey: "release-upgrade:" + row.ID, OwnerID: row.OwnerID,
		TaskType: "release-upgrade.apply", Title: "完整发行包升级：" + row.ID, Status: taskStatus, Progress: progress, Message: message, Error: errText})
	if code != "" && taskErr == nil && auditErr == nil {
		return s.Store.MarkReleaseUpgradeSynced(call, row.ID)
	}
	return errors.Join(taskErr, auditErr)
}
