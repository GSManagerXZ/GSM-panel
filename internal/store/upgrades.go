package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

type PanelUpgrade struct {
	ID, ArchiveSHA256, Version, Status string
	OwnerID, SubmittedAtNS             int64
	Username                           string
}

const panelUpgradeColumns = `id, archive_sha256, version, status, owner_id, submitted_at_ns, username`

func scanPanelUpgrade(row *sql.Row) (PanelUpgrade, error) {
	var item PanelUpgrade
	err := row.Scan(&item.ID, &item.ArchiveSHA256, &item.Version, &item.Status, &item.OwnerID, &item.SubmittedAtNS, &item.Username)
	return item, err
}

func (s *Store) PanelUpgrade(ctx context.Context, id string, ownerID int64) (PanelUpgrade, error) {
	return scanPanelUpgrade(s.db.QueryRowContext(ctx, `SELECT `+panelUpgradeColumns+` FROM panel_upgrades WHERE id=? AND owner_id=?`, id, ownerID))
}

func (s *Store) PendingPanelUpgrade(ctx context.Context) (PanelUpgrade, error) {
	return scanPanelUpgrade(s.db.QueryRowContext(ctx, `SELECT `+panelUpgradeColumns+` FROM panel_upgrades WHERE status='pending'`))
}

func (s *Store) ReservePanelUpgrade(ctx context.Context, item PanelUpgrade) (bool, error) {
	result, err := s.sql.Exec(ctx, "ReservePanelUpgrade", `INSERT INTO panel_upgrades (`+panelUpgradeColumns+`)
	SELECT ?, ?, ?, 'pending', ?, ?, ? WHERE NOT EXISTS(
 SELECT 1 FROM panel_release_upgrades WHERE panel_selected=1 AND phase NOT IN ('failed','succeeded')) ON CONFLICT DO NOTHING`, item.ID, item.ArchiveSHA256, item.Version, item.OwnerID, item.SubmittedAtNS, item.Username)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

func (s *Store) FinishPanelUpgrade(ctx context.Context, id, status string) error {
	item, err := scanPanelUpgrade(s.db.QueryRowContext(ctx, `SELECT `+panelUpgradeColumns+` FROM panel_upgrades WHERE id=? AND status='pending'`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	item.Status = status
	return s.syncPanelUpgradeTask(ctx, item, true)
}

func (s *Store) SyncPendingPanelUpgradeTask(ctx context.Context, item PanelUpgrade) error {
	item.Status = "pending"
	return s.syncPanelUpgradeTask(ctx, item, false)
}

func (s *Store) syncPanelUpgradeTask(ctx context.Context, item PanelUpgrade, finish bool) error {
	update := ExternalTaskUpdate{
		ExternalKey: "panel-upgrade:" + item.ID,
		OwnerID:     item.OwnerID,
		TaskType:    "panel-upgrade.apply",
		Title:       "应用面板升级",
		Status:      "running",
		Progress:    50,
		Message:     "已交接至独立更新执行器，等待重启回执",
	}
	if item.Version != "" {
		update.Title += "：" + item.Version
	}
	switch item.Status {
	case "succeeded":
		update.Status, update.Progress, update.Message = "succeeded", 100, "新版面板已启动并通过就绪检查"
	case "failed":
		update.Status, update.Message, update.Error = "failed", "", "本次升级未应用，请检查本机安装入口的状态与日志"
	case "rolled_back":
		update.Status, update.Message, update.Error = "failed", "", "升级失败，原面板已恢复"
	case "recovery_required":
		update.Status, update.Message, update.Error = "interrupted", "", "升级结果尚未安全确认，请使用同批本机安装入口恢复并核对"
	case "pending":
		if finish {
			return errors.New("保存面板升级回执失败：预期终态，不能再次标为等待")
		}
	default:
		return errors.New("保存面板升级回执失败：独立更新执行器返回未知状态")
	}
	_, err := s.syncExternalTaskWithSource(ctx, update, func(tx paneldb.Tx) (bool, error) {
		if finish {
			changed, err := tx.ExecContext(ctx, `UPDATE panel_upgrades SET status=? WHERE id=? AND status='pending'`, item.Status, item.ID)
			if err != nil {
				return false, err
			}
			if n, err := changed.RowsAffected(); err != nil || n != 1 {
				return false, err
			}
		}
		var show bool
		// 完整发行升级只显示父任务；迟到的待处理投影不得覆盖已提交的终态。
		err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_upgrades WHERE id=?1 AND status=?2)
 AND NOT EXISTS(SELECT 1 FROM panel_release_upgrades WHERE panel_child_id=?1)`, item.ID, item.Status).Scan(&show)
		return show, err
	}, nil)
	return err
}
