package store

import (
	"context"
	"database/sql"
	"time"
)

const releaseUpgradeSchema = `
CREATE TABLE IF NOT EXISTS panel_release_upgrades (
 id TEXT PRIMARY KEY,
 owner_id INTEGER NOT NULL REFERENCES users(id),
 username TEXT NOT NULL,
 session_id TEXT NOT NULL,
 phase TEXT NOT NULL CHECK (phase IN ('plugins','files','panelReady','panelHandoff','succeeded','failed')),
 panel_selected INTEGER NOT NULL CHECK (panel_selected IN (0,1)),
 panel_child_id TEXT NOT NULL DEFAULT '',
 payload BLOB NOT NULL,
 message TEXT NOT NULL DEFAULT '',
 created_at_ns INTEGER NOT NULL,
 synced INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_release_panel_slot ON panel_release_upgrades(panel_selected)
 WHERE panel_selected=1 AND phase NOT IN ('failed','succeeded');
CREATE TABLE IF NOT EXISTS panel_release_nodes (
 node_id TEXT PRIMARY KEY,
 release_id TEXT NOT NULL REFERENCES panel_release_upgrades(id)
);
CREATE INDEX IF NOT EXISTS panel_release_nodes_owner ON panel_release_nodes(release_id);
CREATE TABLE IF NOT EXISTS panel_release_children (
 batch_id TEXT PRIMARY KEY REFERENCES panel_node_upgrade_batches(id),
 release_id TEXT NOT NULL REFERENCES panel_release_upgrades(id),
 baseline TEXT NOT NULL
);
`

type ReleaseUpgrade struct {
	ID, Username, Session, Phase, Message string
	OwnerID, CreatedAtNS                  int64
	PanelSelected                         bool
	Payload                               []byte
}

type ReleaseChild struct {
	Batch          NodeUpgradeBatch
	NodeID         string
	Install        bool
	InstallPlugins []string
}

const releaseCols = `id,owner_id,username,session_id,phase,panel_selected,payload,message,created_at_ns`

type releaseScanner interface{ Scan(...any) error }

func scanRelease(row releaseScanner) (ReleaseUpgrade, error) {
	var r ReleaseUpgrade
	err := row.Scan(&r.ID, &r.OwnerID, &r.Username, &r.Session, &r.Phase, &r.PanelSelected, &r.Payload, &r.Message, &r.CreatedAtNS)
	return r, err
}

func (s *Store) ReleaseUpgrade(ctx context.Context, id string, owner int64) (ReleaseUpgrade, error) {
	return scanRelease(s.db.QueryRowContext(ctx, `SELECT `+releaseCols+` FROM panel_release_upgrades WHERE id=? AND owner_id=?`, id, owner))
}

func (s *Store) ActiveReleaseUpgrades(ctx context.Context) ([]ReleaseUpgrade, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+releaseCols+` FROM panel_release_upgrades WHERE synced=0 ORDER BY created_at_ns`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ReleaseUpgrade
	for rows.Next() {
		r, err := scanRelease(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

const releaseSessionActive = `EXISTS(SELECT 1 FROM sessions se JOIN users u ON u.id=se.user_id LEFT JOIN user_login_state st ON st.user_id=u.id
 WHERE se.id=? AND u.id=? AND u.role='admin' AND se.revoked=0 AND se.expires_at>unixepoch() AND st.locked_password_hash IS NULL)`

func (s *Store) InsertReleaseUpgrade(ctx context.Context, r ReleaseUpgrade, nodes []string, children []ReleaseChild, deadline time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `INSERT INTO panel_release_upgrades (`+releaseCols+`)
 SELECT ?,?,?,?,?,?,?,?,? WHERE `+releaseSessionActive+`
 AND (?=0 OR NOT EXISTS(SELECT 1 FROM panel_upgrades WHERE status='pending')) ON CONFLICT DO NOTHING`,
		r.ID, r.OwnerID, r.Username, r.Session, r.Phase, r.PanelSelected, r.Payload, r.Message, r.CreatedAtNS, r.Session, r.OwnerID, r.PanelSelected)
	if err := nodeChanged(res, err, ErrNodeUpgradeConflict); err != nil {
		return err
	}
	for _, node := range nodes {
		res, err := tx.ExecContext(ctx, `INSERT INTO panel_release_nodes (node_id,release_id) SELECT n.id,? FROM panel_nodes n
 WHERE n.id=? AND n.maintenance=0 AND NOT EXISTS(SELECT 1 FROM panel_node_upgrade_targets t WHERE t.node_id=n.id AND `+activeNodeUpgrade+`) ON CONFLICT DO NOTHING`, r.ID, node)
		if err := nodeChanged(res, err, ErrNodeUpgradeConflict); err != nil {
			return err
		}
	}
	if err := insertReleaseChildren(ctx, tx, r, children, deadline); err != nil {
		return err
	}
	return tx.Commit()
}

func insertReleaseChildren(ctx context.Context, tx *sql.Tx, r ReleaseUpgrade, children []ReleaseChild, deadline time.Time) error {
	for _, child := range children {
		b, id := child.Batch, child.NodeID
		b.ReleaseID, b.OwnerID = r.ID, r.OwnerID
		if err := insertNodeUpgrade(ctx, tx, b, []string{id}, map[string]bool{id: child.Install}, map[string][]string{id: child.InstallPlugins}, deadline); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_release_children VALUES(?,?,?)`, b.ID, r.ID, b.Baseline); err != nil {
			return err
		}
	}
	return nil
}

// AdvanceReleaseUpgrade 在短写事务内切换阶段，重复对账不会创建第二个子任务。
// 已失败、已成功的子回执不可写回活动状态；上层只按这些回执做阶段判定。
func (s *Store) AdvanceReleaseUpgrade(ctx context.Context, r ReleaseUpgrade, next, message string, children []ReleaseChild, deadline time.Time, panel *PanelUpgrade) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	query := `UPDATE panel_release_upgrades SET phase=?,message=? WHERE id=? AND phase=?`
	args := []any{next, message, r.ID, r.Phase}
	if panel != nil {
		query = `UPDATE panel_release_upgrades SET phase=?,message=?,panel_child_id=? WHERE id=? AND phase=?`
		args = []any{next, message, panel.ID, r.ID, r.Phase}
	}
	if next == "files" || next == "panelReady" || next == "panelHandoff" {
		query += ` AND ` + releaseSessionActive + ` AND NOT EXISTS(SELECT 1 FROM panel_release_children c
 JOIN panel_node_upgrade_targets t ON t.batch_id=c.batch_id WHERE c.release_id=panel_release_upgrades.id AND t.status NOT IN ('updated','alreadyCurrent'))`
		args = append(args, r.Session, r.OwnerID)
	}
	res, err := tx.ExecContext(ctx, query, args...)
	if err := nodeChanged(res, err, ErrNodeUpgradeConflict); err != nil {
		return err
	}
	if panel != nil {
		res, err := tx.ExecContext(ctx, `INSERT INTO panel_upgrades (`+panelUpgradeColumns+`)
 VALUES (?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT DO NOTHING`, panel.ID, panel.ArchiveSHA256, panel.Version, panel.OwnerID, panel.SubmittedAtNS, panel.Username)
		if err := nodeChanged(res, err, ErrNodeUpgradeConflict); err != nil {
			return err
		}
	}
	if err := insertReleaseChildren(ctx, tx, r, children, deadline); err != nil {
		return err
	}
	if next == "failed" || next == "succeeded" {
		if _, err := tx.ExecContext(ctx, `DELETE FROM panel_release_nodes WHERE release_id=?`, r.ID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) MarkReleaseUpgradeSynced(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE panel_release_upgrades SET synced=1 WHERE id=? AND phase IN ('succeeded','failed')`, id)
	return err
}

func (s *Store) PanelReservedForRelease(ctx context.Context) (bool, error) {
	var reserved bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_release_upgrades
 WHERE panel_selected=1 AND phase NOT IN ('failed','succeeded')) OR EXISTS(SELECT 1 FROM panel_upgrades WHERE status='pending')`).Scan(&reserved)
	return reserved, err
}

func (s *Store) ReleaseArchiveNeeded(ctx context.Context, id string) (bool, error) {
	var keep bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_release_upgrades WHERE id=? AND panel_selected=1 AND phase IN ('plugins','files','panelReady'))`, id).Scan(&keep)
	return keep, err
}

func (s *Store) ReleaseChildren(ctx context.Context, id string) ([]NodeUpgradeRow, error) {
	return s.nodeUpgradeRows(ctx, `rc.release_id=? ORDER BY b.id`, id)
}

func (s *Store) IsReleasePanelChild(ctx context.Context, id string) (bool, error) {
	var child bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_release_upgrades WHERE panel_child_id=?)`, id).Scan(&child)
	return child, err
}
