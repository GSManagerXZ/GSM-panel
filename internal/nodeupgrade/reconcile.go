package nodeupgrade

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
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
		if s.record(ctx, b.OwnerID, b.Username, "finishNodeUpgrade", "结束"+targetOperationLabel(b, t), auditTarget(b, t), t.Status, code) {
			if err := s.db.MarkNodeUpgradeLogged(ctx, t); err != nil && ctx.Err() == nil {
				slog.Error("标记节点升级终态已审计失败")
			}
		}
	}
}

func (s *Service) advance(ctx context.Context, r store.NodeUpgradeRow) error {
	t, b := r.Target, r.Batch
	if t.ApplyKey == "" {
		if reason := s.batchPolicyReason(ctx, b); reason != "" {
			return s.finish(ctx, t, "notSubmitted", reason)
		}
		if err := s.releaseSession(ctx, b); err != nil {
			if errors.Is(err, store.ErrSessionNotFound) {
				return s.finish(ctx, t, "notSubmitted", "原浏览器会话已失效，未提交下一阶段")
			}
			return err
		}
	}
	expired := !s.now().Before(t.Deadline)
	if t.Status == "pending" || (t.Status == "uploading" && t.UploadID == "") {
		if expired {
			return s.finish(ctx, t, "notSubmitted", "未取得已封存上传，未提交安装或升级")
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
		if b.ReleaseID != "" {
			base, ok := readReleaseBaseline(b)
			if !ok || base.Registration != n.Registration {
				if t.ApplyKey != "" {
					if !ok {
						if t.Status == "needsReview" {
							return nil
						}
						return s.finish(call, t, "needsReview", "原应用的节点登记回执不可核实，不会重发")
					}
					return s.finish(call, t, "failed", "原节点登记已变化，无法核实原应用结果；未向当前节点重发")
				}
				return s.finish(call, t, "notSubmitted", "原确认的节点登记已变化，未派发升级")
			}
			if t.Status == "preparing" || t.Status == "uploading" {
				reason, err := releaseBaselineReason(call, c, b, n.Registration)
				if err != nil {
					return s.unconfirmed(call, t, expired)
				}
				if reason != "" {
					return s.finish(call, t, "notSubmitted", reason)
				}
			}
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
	const waiting = "暂时无法读取节点原应用；恢复后按原编号查询，不会重新提交"
	if t.Status == "needsReview" || t.Message == waiting {
		return nil
	}
	return s.finish(ctx, t, "applying", waiting)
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
	ok, err := s.canDispatch(ctx, c, b, t, expired)
	if !ok {
		return err
	}
	t.Status, t.PrepareKey, t.Deadline = "preparing", randomKey(), s.now().Add(unsubmittedWindow)
	if err := s.claimDispatch(ctx, b, &t); err != nil {
		return err
	}
	if ok, err := s.checkClaimedPolicy(ctx, c, b, t); !ok {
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
	if fields["uploadId"].GetStringValue() != t.UploadID || fields["archiveSha256"].GetStringValue() != b.ArchiveSHA256 ||
		b.SignatureStatus == "" || fields["signatureStatus"].GetStringValue() != b.SignatureStatus || fields["publisherKeyId"].GetStringValue() != b.SigningKeyID {
		return false
	}
	rows := fields["components"].GetListValue().GetValues()
	var baseline ReleaseBaseline
	if b.ReleaseID != "" {
		var ok bool
		baseline, ok = readReleaseBaseline(b)
		if !ok || b.SignatureStatus != "verified" {
			return false
		}
	}
	if b.PluginID == FileBundleID {
		if len(rows) != 2 {
			return false
		}
		first, second := rows[0].GetStructValue().GetFields(), rows[1].GetStructValue().GetFields()
		plugin, executor := first, second
		if first["id"].GetStringValue() != filePluginID {
			plugin, executor = second, first
		}
		return readyComponent(plugin, filePluginID, "plugin") && readyComponent(executor, fileExecutorID, "fileExecutor") &&
			(b.ReleaseID == "" || releasePreviewMatches(plugin, baseline.Plugins))
	}
	selected, kind := multiplePlugins(b.PluginID), "agent"
	if len(selected) == 0 {
		selected = []string{effectiveComponent(b.PluginID)}
	}
	if b.PluginID != "" {
		kind = "plugin"
	}
	found := make(map[string]bool, len(selected))
	for _, v := range rows {
		item := v.GetStructValue().GetFields()
		id, itemKind := item["id"].GetStringValue(), item["kind"].GetStringValue()
		if b.PluginID != "" && b.ReleaseID == "" && (id == agentComponentID || itemKind == "fileExecutor") {
			return false
		}
		if !slices.Contains(selected, id) {
			continue
		}
		ready := readyComponent(item, id, kind)
		if t.Install || slices.Contains(t.InstallComponentIDs, id) {
			// 首装要求节点回报确实缺失，空摘要不能代替不存在。
			_, absent := item["currentVersion"].GetKind().(*structpb.Value_NullValue)
			ready = kind == "plugin" && itemKind == kind && item["selectable"].GetBoolValue() && absent && item["currentDigest"] == nil
		}
		if found[id] || !ready || b.ReleaseID != "" && !releasePreviewMatches(item, baseline.Plugins) {
			return false
		}
		found[id] = true
	}
	return len(found) == len(selected) && (b.ReleaseID == "" || len(baseline.Plugins) == len(selected))
}

func releasePreviewMatches(item map[string]*structpb.Value, baseline []ReleasePluginBaseline) bool {
	for _, old := range baseline {
		if old.ID == item["id"].GetStringValue() {
			return old.Version == item["currentVersion"].GetStringValue() && old.Digest == item["currentDigest"].GetStringValue()
		}
	}
	return false
}

func readyComponent(item map[string]*structpb.Value, id, kind string) bool {
	return item["id"].GetStringValue() == id && item["kind"].GetStringValue() == kind &&
		item["selectable"].GetBoolValue() && isDigest(item["currentDigest"].GetStringValue())
}

func (s *Service) canDispatch(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget, expired bool) (bool, error) {
	if expired {
		return false, s.finish(ctx, t, "notSubmitted", "本阶段确认已过期，未提交下一阶段；请重新预检")
	}
	err := s.admin(b.OwnerID)
	if errors.Is(err, ErrForbidden) {
		return false, s.finish(ctx, t, "notSubmitted", "发起账号已不具备超级管理权限，未提交下一阶段")
	}
	if err != nil {
		return false, err
	}
	if err := s.releaseSession(ctx, b); err != nil {
		if errors.Is(err, store.ErrSessionNotFound) {
			return false, s.finish(ctx, t, "notSubmitted", "原浏览器会话已失效，未提交下一阶段")
		}
		return false, err
	}
	reason, err := s.dispatchPolicyReason(ctx, c, b)
	if err != nil {
		return false, s.unconfirmed(ctx, t, expired)
	}
	if reason != "" {
		return false, s.finish(ctx, t, "notSubmitted", reason)
	}
	return true, nil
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
			message := "节点预览未核实原归档或可选 Agent 构建，未提交应用"
			if b.PluginID == FileBundleID {
				message = "节点未核实原归档或两项文件组件不可一起更新，未提交应用；请核对节点维护能力和现有文件授权"
			} else if b.PluginID != "" {
				message = "节点未核实原归档、插件安装状态与确认不符，或包不兼容；未提交安装或升级，请重新预检"
			}
			return s.finish(ctx, t, "failed", message)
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
	ok, err := s.canDispatch(ctx, c, b, t, expired)
	if !ok {
		return err
	}
	t.Status, t.ApplyKey, t.Deadline = "applying", randomKey(), s.now().Add(applyReviewWindow)
	if err := s.claimDispatch(ctx, b, &t); err != nil {
		return err
	}
	if ok, err := s.checkClaimedPolicy(ctx, c, b, t); !ok {
		return err
	}
	ids := multiplePlugins(b.PluginID)
	if b.PluginID == FileBundleID {
		ids = []string{filePluginID, fileExecutorID}
	} else if len(ids) == 0 {
		ids = []string{effectiveComponent(b.PluginID)}
	}
	reply, err := c.Packages.Apply(ctx, &agentv1.ApplyPackageRequest{RequestId: t.ApplyKey, PreparationTaskId: t.PrepareTaskID, ArchiveSha256: b.ArchiveSHA256, ComponentIds: ids})
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
	defer cancel()
	if definitiveRejection(err) {
		return s.finish(persist, t, "failed", "节点明确拒绝提交组件应用任务")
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
		if t.Status == "needsReview" {
			return nil
		}
		return s.finish(ctx, t, "needsReview", "节点返回的应用回执不属于原任务；不会重新提交")
	}
	ordinaryPlugin := b.PluginID != "" && b.PluginID != FileBundleID
	// 普通插件没有独立执行器；不必等待整个核心应用核对窗口。
	settleMissing := expired || ordinaryPlugin && (t.ApplyTaskID != "" || !s.now().Before(t.Deadline.Add(-applyReviewWindow+time.Minute)))
	if status.Code(err) == codes.NotFound && settleMissing {
		return s.finish(ctx, t, "failed", "在线节点已查不到原应用任务，结果无法确认；请刷新已安装组件并重新预检")
	}
	if err != nil {
		return s.unconfirmed(ctx, t, expired)
	}
	haveID := t.ApplyTaskID != ""
	t.ApplyTaskID = r.GetTaskId()
	state, message := applyResult(r, b.ArchiveSHA256, b.PluginID)
	// 普通插件由节点内部完成应用，没有独立执行器可能继续切换组件。
	if state == "needsReview" && r.GetState() == agentv1.TaskState_TASK_STATE_OUTCOME_UNKNOWN && ordinaryPlugin && c.Plugins != nil {
		inv, err := c.Plugins.ListPlugins(ctx, &emptypb.Empty{})
		if err == nil && inv.GetNodeTarget() != nil {
			return s.finish(ctx, t, "failed", "原插件应用任务已结束，但结果无法核实；请刷新已安装组件并重新预检")
		}
		return s.unconfirmed(ctx, t, expired)
	}
	if state == "updated" {
		if multi := multiplePlugins(b.PluginID); len(multi) != 0 {
			message = fmt.Sprintf("节点确认已安装 %d 个插件、升级 %d 个插件", len(t.InstallComponentIDs), len(multi)-len(t.InstallComponentIDs))
		} else if t.Install {
			message = "节点确认所选插件已安装，未重启 Agent"
		}
	}
	if state != "" {
		if t.Status == state && haveID {
			return nil
		}
		return s.finish(ctx, t, state, message)
	}
	if r.GetState() == agentv1.TaskState_TASK_STATE_RUNNING || r.GetState() == agentv1.TaskState_TASK_STATE_QUEUED {
		const running = "节点确认原应用任务仍在途；继续查询原任务，不会重新提交"
		if t.Status != "applying" || t.Message != running {
			return s.finish(ctx, t, "applying", running)
		}
	}
	if !haveID {
		return s.save(ctx, &t)
	}
	return nil
}

func applyResult(r *agentv1.TaskStatus, digest, pluginID string) (string, string) {
	fields := r.GetOutput().GetFields()
	applied := fields["applied"].GetListValue()
	ids := applied.GetValues()
	match := fields["archiveSha256"].GetStringValue() == digest
	review := "节点应用回执未核实；将继续查询原任务，不会重新提交"
	if pluginID == FileBundleID {
		return fileBundleResult(r.GetState(), fields, match, applied, review)
	}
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
		if pluginID != "" {
			selected := multiplePlugins(pluginID)
			if len(selected) == 0 {
				selected = []string{pluginID}
			}
			actual := make([]string, len(ids))
			for j, id := range ids {
				actual[j] = id.GetStringValue()
			}
			slices.Sort(actual)
			restarted, reported := fields["agentRestarted"].GetKind().(*structpb.Value_BoolValue)
			if match && slices.Equal(actual, selected) &&
				!fields["rolledBack"].GetBoolValue() && !fields["alreadyCurrent"].GetBoolValue() && reported && !restarted.BoolValue {
				return "updated", "节点确认所选插件已应用，未重启 Agent"
			}
			return "needsReview", review
		}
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

func fileBundleResult(state agentv1.TaskState, fields map[string]*structpb.Value, match bool, applied *structpb.ListValue, review string) (string, string) {
	ids := applied.GetValues()
	restarted, reported := fields["agentRestarted"].GetKind().(*structpb.Value_BoolValue)
	complete := match && applied != nil && reported
	already, rollback, unchanged := fields["alreadyCurrent"].GetBoolValue(), fields["rolledBack"].GetBoolValue(), fields["noChange"].GetBoolValue()
	switch state {
	case agentv1.TaskState_TASK_STATE_OUTCOME_UNKNOWN:
		return "needsReview", review
	case agentv1.TaskState_TASK_STATE_FAILED, agentv1.TaskState_TASK_STATE_CANCELLED:
		if complete && len(ids) == 0 && !already && rollback != unchanged {
			if rollback {
				return "rolledBack", "节点确认原文件插件及执行器均已恢复"
			}
			return "failed", "节点确认两项文件组件均未变更"
		}
		return "needsReview", review
	case agentv1.TaskState_TASK_STATE_SUCCEEDED:
		if complete && !rollback && !unchanged {
			if already && len(ids) == 0 && !restarted.BoolValue {
				return "alreadyCurrent", "节点确认文件插件及执行器均已是目标构建"
			}
			if !already && len(ids) == 2 && restarted.BoolValue {
				a, b := ids[0].GetStringValue(), ids[1].GetStringValue()
				if (a == filePluginID && b == fileExecutorID) || (a == fileExecutorID && b == filePluginID) {
					return "updated", "节点确认文件插件及执行器均已更新，原 Agent 管理服务已恢复"
				}
			}
		}
		return "needsReview", review
	}
	return "", ""
}
