package nodeupgrade

import (
	"context"
	"log/slog"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func (s *Service) syncTargetTask(ctx context.Context, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) {
	if s.db == nil || b.ID == "" || t.NodeID == "" || b.ReleaseID != "" {
		return
	}
	taskType := "node-upgrade.agent"
	switch {
	case t.Install:
		taskType = "node-plugin.install"
	case b.PluginID == FileBundleID:
		taskType = "node-plugin.bundle-upgrade"
	case b.PluginID != "":
		taskType = "node-plugin.upgrade"
	}
	status, progress, msg, errText := nodeTargetTaskState(t)
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := s.db.SyncExternalTask(persist, store.ExternalTaskUpdate{
		ExternalKey: "node-upgrade:" + b.ID + ":" + t.NodeID,
		OwnerID:     b.OwnerID,
		TaskType:    taskType,
		Title:       targetOperationLabel(b, t),
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	}); err != nil {
		slog.Error("同步节点升级异步任务失败", "batchId", b.ID, "nodeId", t.NodeID, "error", err)
	}
}

func (s *Service) syncTargetByKey(ctx context.Context, batchID, nodeID string) {
	if s.db == nil || batchID == "" || nodeID == "" {
		return
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	row, ok, err := s.db.NodeUpgradeTargetRow(persist, batchID, nodeID)
	if err != nil || !ok {
		return
	}
	s.syncTargetTask(persist, row.Batch, row.Target)
}

func (s *Service) syncBatchTasks(ctx context.Context, ownerID int64, batchID string) {
	if s.db == nil || batchID == "" {
		return
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	rows, err := s.db.NodeUpgradeBatches(persist, ownerID, batchID)
	if err != nil {
		return
	}
	for _, row := range rows {
		s.syncTargetTask(persist, row.Batch, row.Target)
	}
}

func nodeTargetTaskState(t store.NodeUpgradeTarget) (status string, progress int, msg, errText string) {
	switch t.Status {
	case "pending":
		return "queued", 5, "等待向节点上传更新包", ""
	case "uploading":
		return "running", 25, "正在向节点上传更新包", ""
	case "preparing":
		return "running", 55, "节点正在校验与准备更新包", ""
	case "applying":
		if t.Message != "" {
			return "running", 80, t.Message, ""
		}
		return "running", 80, "节点正在应用更新", ""
	case "updated", "alreadyCurrent":
		msg = t.Message
		if msg == "" {
			msg = "节点更新已完成"
		}
		return "succeeded", 100, msg, ""
	case "needsReview":
		errText = t.Message
		if errText == "" {
			errText = "节点更新结果尚未核实，请勿重复提交"
		}
		return "interrupted", 85, "", errText
	default:
		errText = t.Message
		if errText == "" {
			errText = "节点更新未完成"
		}
		return "failed", 0, "", errText
	}
}
