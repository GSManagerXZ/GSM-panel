package store

import (
	"context"
	"database/sql"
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
	result, err := s.db.ExecContext(ctx, `INSERT INTO panel_upgrades (`+panelUpgradeColumns+`)
	SELECT ?, ?, ?, 'pending', ?, ?, ? WHERE NOT EXISTS(
 SELECT 1 FROM panel_release_upgrades WHERE panel_selected=1 AND phase NOT IN ('failed','succeeded')) ON CONFLICT DO NOTHING`, item.ID, item.ArchiveSHA256, item.Version, item.OwnerID, item.SubmittedAtNS, item.Username)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

func (s *Store) FinishPanelUpgrade(ctx context.Context, id, status string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE panel_upgrades SET status=? WHERE id=? AND status='pending'`, status, id)
	return err
}
