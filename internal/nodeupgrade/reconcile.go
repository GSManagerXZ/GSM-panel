package nodeupgrade

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	taskOwner     = "@package-maintenance"
	prepareAction = "package.prepare"
	applyAction   = "package.apply"
)

func randomKey() string {
	var key [16]byte
	_, _ = rand.Read(key[:])
	return "panel-" + hex.EncodeToString(key[:])
}

func (s *Service) Run(ctx context.Context) {
	tick := time.NewTicker(4 * time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		s.reconcile(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-s.wake:
		}
	}
}

func (s *Service) reconcile(ctx context.Context) {
	rows, err := s.db.ActiveNodeUpgrades(ctx)
	if err != nil {
		if ctx.Err() == nil {
			slog.Error("读取节点升级待核对记录失败")
		}
		return
	}
	var wg sync.WaitGroup
	slots := make(chan struct{}, 8)
	for _, r := range rows {
		select {
		case <-ctx.Done():
			wg.Wait()
			return
		case slots <- struct{}{}:
		}
		wg.Go(func() {
			defer func() { <-slots }()
			if err := s.advance(ctx, r); err != nil && ctx.Err() == nil && !errors.Is(err, ErrConflict) {
				slog.Error("写入节点升级核对结果失败")
			}
		})
	}
	wg.Wait()
	pending, err := s.db.UnloggedNodeUpgrades(ctx)
	if err != nil {
		if ctx.Err() == nil {
			slog.Error("读取节点升级待审计记录失败")
		}
		return
	}
	for _, r := range pending {
		if ctx.Err() != nil {
			return
		}
		t, b := r.Target, r.Batch
		code := 200
		if t.Status == "failed" || t.Status == "notSubmitted" || t.Status == "rolledBack" {
			code = 409
		}
		if s.record(ctx, b.OwnerID, b.Username, "finishNodeUpgrade", "结束节点升级："+t.Name, auditTarget(b, t), t.Status, code) {
			if err := s.db.MarkNodeUpgradeLogged(ctx, t); err != nil && ctx.Err() == nil {
				slog.Error("标记节点升级终态已审计失败")
			}
		}
	}
}

func (s *Service) advance(ctx context.Context, r store.NodeUpgradeRow) error {
	t, b := r.Target, r.Batch
	expired := !s.now().Before(t.Deadline)
	if t.Status == "pending" || (t.Status == "uploading" && t.UploadID == "") {
		if expired {
			return s.finish(ctx, t, "notSubmitted", "未取得已封存上传，未提交升级")
		}
		return nil
	}
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	entered := false
	err := s.access(call, t.NodeID, func(n store.Node, c *agentclient.Client) error {
		entered = true
		if c.Packages == nil || c.Tasks == nil {
			return s.unconfirmed(call, t, expired)
		}
		switch t.Status {
		case "uploading":
			return s.afterUpload(call, c, b, t, expired)
		case "preparing":
			return s.afterPrepare(call, c, b, t, expired)
		case "applying", "needsReview":
			return s.afterApply(call, c, b, t, expired)
		}
		return nil
	})
	if entered {
		return err
	}
	if t.ApplyKey == "" && (errors.Is(err, store.ErrNodeMaintenance) || errors.Is(err, store.ErrNodeNotFound)) {
		return s.finish(ctx, t, "notSubmitted", accessReason(err)+"，未提交应用")
	}
	return s.unconfirmed(ctx, t, expired)
}

func (s *Service) unconfirmed(ctx context.Context, t store.NodeUpgradeTarget, expired bool) error {
	if !expired {
		return nil
	}
	if t.ApplyKey == "" {
		return s.finish(ctx, t, "notSubmitted", "无法及时核实上传或准备结果，未提交应用")
	}
	if t.Status == "needsReview" {
		return nil
	}
	return s.finish(ctx, t, "needsReview", "应用结果尚未核实；将继续按原任务核对，不会重新提交")
}

type uploadState int

const (
	uploadWaiting uploadState = iota
	uploadSealed
	uploadMissing
	uploadBad
	uploadUnknown
)

func uploadStatus(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) uploadState {
	reply, err := c.Packages.GetUpload(ctx, &agentv1.TransferQuery{TransferId: t.UploadID})
	if status.Code(err) == codes.NotFound {
		return uploadMissing
	}
	if err != nil {
		return uploadUnknown
	}
	u := reply.GetTransfer()
	if u == nil || u.GetTransferId() != t.UploadID || u.GetTotalSize() != uint64(b.Size) {
		return uploadBad
	}
	switch u.GetState() {
	case agentv1.TransferState_TRANSFER_STATE_READY, agentv1.TransferState_TRANSFER_STATE_IN_PROGRESS:
		return uploadWaiting
	case agentv1.TransferState_TRANSFER_STATE_COMPLETE:
		if u.GetBytesTransferred() == uint64(b.Size) && reply.GetArchiveSha256() == b.ArchiveSHA256 {
			return uploadSealed
		}
		return uploadBad
	case agentv1.TransferState_TRANSFER_STATE_FAILED:
		return uploadBad
	case agentv1.TransferState_TRANSFER_STATE_EXPIRED:
		return uploadMissing
	default:
		return uploadUnknown
	}
}

func (s *Service) afterUpload(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget, expired bool) error {
	switch uploadStatus(ctx, c, b, t) {
	case uploadSealed:
	case uploadBad:
		return s.finish(ctx, t, "failed", "节点归档上传失败，或封存编号、大小及摘要不一致，未提交应用")
	case uploadMissing:
		return s.finish(ctx, t, "notSubmitted", "原上传不存在或已过期，未提交应用")
	default:
		return s.unconfirmed(ctx, t, expired)
	}
	ok, err := s.canDispatch(ctx, b, t)
	if !ok {
		return err
	}
	t.Status, t.PrepareKey, t.Deadline = "preparing", randomKey(), s.now().Add(unsubmittedWindow)
	if err := s.save(ctx, &t); err != nil {
		return err
	}
	reply, err := c.Packages.Prepare(ctx, &agentv1.PreparePackageRequest{RequestId: t.PrepareKey, UploadId: t.UploadID})
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
	defer cancel()
	if definitiveRejection(err) {
		return s.finish(persist, t, "failed", "节点拒绝提交归档准备，未提交应用")
	}
	if err == nil && taskMatches(reply, prepareAction, t.PrepareKey, "") {
		t.PrepareTaskID = reply.GetTaskId()
		return s.save(persist, &t)
	}
	return nil
}

func taskMatches(r *agentv1.TaskStatus, action, key, id string) bool {
	return r != nil && key != "" && keySegment(r.GetTaskId()) && r.GetPluginId() == taskOwner && r.GetAction() == action && r.GetRequestId() == key && (id == "" || r.GetTaskId() == id)
}

func originalTask(ctx context.Context, c *agentclient.Client, action, key, id string) (*agentv1.TaskStatus, error) {
	r, err := c.Tasks.GetTask(ctx, &agentv1.GetTaskRequest{Lookup: &agentv1.GetTaskRequest_SubmissionKey{SubmissionKey: &agentv1.TaskSubmissionKey{PluginId: taskOwner, Action: action, RequestId: key}}})
	if err != nil {
		return nil, err
	}
	if !taskMatches(r, action, key, id) {
		return nil, errTaskMismatch
	}
	return r, nil
}

var errTaskMismatch = errors.New("任务回执不属于原升级请求")

func validPreview(r *agentv1.TaskStatus, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) bool {
	fields := r.GetOutput().GetFields()
	if fields["uploadId"].GetStringValue() != t.UploadID || fields["archiveSha256"].GetStringValue() != b.ArchiveSHA256 {
		return false
	}
	found := false
	for _, v := range fields["components"].GetListValue().GetValues() {
		item := v.GetStructValue().GetFields()
		if item["id"].GetStringValue() != "gsm-agent" {
			continue
		}
		if found || item["kind"].GetStringValue() != "agent" || !item["selectable"].GetBoolValue() || !isDigest(item["currentDigest"].GetStringValue()) {
			return false
		}
		found = true
	}
	return found
}

func (s *Service) canDispatch(ctx context.Context, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) (bool, error) {
	err := s.admin(b.OwnerID)
	if errors.Is(err, ErrForbidden) {
		return false, s.finish(ctx, t, "notSubmitted", "发起账号已不具备超级管理权限，未提交下一阶段")
	}
	return err == nil, err
}

func (s *Service) afterPrepare(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget, expired bool) error {
	r, err := originalTask(ctx, c, prepareAction, t.PrepareKey, t.PrepareTaskID)
	if errors.Is(err, errTaskMismatch) {
		return s.finish(ctx, t, "failed", "节点准备回执不属于原请求，未提交应用")
	}
	if err != nil {
		return s.unconfirmed(ctx, t, expired)
	}
	haveID := t.PrepareTaskID != ""
	t.PrepareTaskID = r.GetTaskId()
	switch r.GetState() {
	case agentv1.TaskState_TASK_STATE_FAILED, agentv1.TaskState_TASK_STATE_CANCELLED, agentv1.TaskState_TASK_STATE_OUTCOME_UNKNOWN:
		return s.finish(ctx, t, "failed", "节点未完成发行包准备，未提交应用")
	case agentv1.TaskState_TASK_STATE_SUCCEEDED:
		if !validPreview(r, b, t) {
			return s.finish(ctx, t, "failed", "节点预览未核实原归档或可选 Agent 构建，未提交应用")
		}
	default:
		if expired {
			return s.unconfirmed(ctx, t, true)
		}
		if !haveID {
			return s.save(ctx, &t)
		}
		return nil
	}
	switch uploadStatus(ctx, c, b, t) {
	case uploadSealed:
	case uploadMissing, uploadBad:
		return s.finish(ctx, t, "failed", "节点原归档已丢失或封存摘要不一致，未提交应用")
	default:
		return s.unconfirmed(ctx, t, expired)
	}
	ok, err := s.canDispatch(ctx, b, t)
	if !ok {
		return err
	}
	t.Status, t.ApplyKey, t.Deadline = "applying", randomKey(), s.now().Add(applyReviewWindow)
	if err := s.save(ctx, &t); err != nil {
		return err
	}
	reply, err := c.Packages.Apply(ctx, &agentv1.ApplyPackageRequest{RequestId: t.ApplyKey, PreparationTaskId: t.PrepareTaskID, ArchiveSha256: b.ArchiveSHA256, ComponentIds: []string{"gsm-agent"}})
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
	defer cancel()
	if definitiveRejection(err) {
		return s.finish(persist, t, "failed", "节点明确拒绝提交 Agent 应用任务")
	}
	if err == nil && taskMatches(reply, applyAction, t.ApplyKey, "") {
		t.ApplyTaskID = reply.GetTaskId()
		return s.save(persist, &t)
	}
	return nil
}

func (s *Service) afterApply(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget, expired bool) error {
	r, err := originalTask(ctx, c, applyAction, t.ApplyKey, t.ApplyTaskID)
	if errors.Is(err, errTaskMismatch) {
		return s.unconfirmed(ctx, t, true)
	}
	if err != nil {
		return s.unconfirmed(ctx, t, expired)
	}
	haveID := t.ApplyTaskID != ""
	t.ApplyTaskID = r.GetTaskId()
	state, message := applyResult(r, b.ArchiveSHA256)
	if state != "" {
		if t.Status == state && haveID {
			return nil
		}
		return s.finish(ctx, t, state, message)
	}
	if expired && t.Status != "needsReview" {
		return s.unconfirmed(ctx, t, true)
	}
	if !haveID {
		return s.save(ctx, &t)
	}
	return nil
}

func applyResult(r *agentv1.TaskStatus, digest string) (string, string) {
	fields := r.GetOutput().GetFields()
	applied := fields["applied"].GetListValue()
	ids := applied.GetValues()
	match := fields["archiveSha256"].GetStringValue() == digest
	review := "节点应用回执未核实；将继续查询原任务，不会重新提交"
	switch r.GetState() {
	case agentv1.TaskState_TASK_STATE_OUTCOME_UNKNOWN:
		return "needsReview", review
	case agentv1.TaskState_TASK_STATE_CANCELLED:
		return "failed", "节点已取消原应用任务"
	case agentv1.TaskState_TASK_STATE_FAILED:
		if r.GetOutput() == nil {
			return "failed", "节点报告原应用任务失败"
		}
		if !match || applied == nil || len(ids) != 0 {
			return "needsReview", review
		}
		if fields["rolledBack"].GetBoolValue() {
			return "rolledBack", "节点确认原应用失败并已回退"
		}
		return "failed", "节点报告原应用任务失败"
	case agentv1.TaskState_TASK_STATE_SUCCEEDED:
		if match && applied != nil && !fields["rolledBack"].GetBoolValue() {
			if fields["alreadyCurrent"].GetBoolValue() && len(ids) == 0 && !fields["agentRestarted"].GetBoolValue() {
				return "alreadyCurrent", "节点确认已是相同构建"
			}
			if !fields["alreadyCurrent"].GetBoolValue() && len(ids) == 1 && ids[0].GetStringValue() == "gsm-agent" && fields["agentRestarted"].GetBoolValue() {
				return "updated", "节点确认 Agent 已更新"
			}
		}
		return "needsReview", review
	}
	return "", ""
}
