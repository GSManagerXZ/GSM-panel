package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const activeNodeUpgrade = `status IN ('pending','uploading','preparing','applying','needsReview')`

const nodeUpgradeSchema = `
CREATE TABLE IF NOT EXISTS panel_node_upgrade_batches (
 id TEXT PRIMARY KEY,
 owner_id INTEGER NOT NULL REFERENCES users(id),
 username TEXT NOT NULL,
 inspection_id TEXT NOT NULL,
 archive_sha256 TEXT NOT NULL,
 archive_size INTEGER NOT NULL CHECK (archive_size > 0),
 target_os TEXT NOT NULL,
 target_arch TEXT NOT NULL,
 signing_key_id TEXT NOT NULL,
 created_at_ns INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_node_upgrade_owner ON panel_node_upgrade_batches(owner_id, created_at_ns);
CREATE TABLE IF NOT EXISTS panel_node_upgrade_plugins (
 batch_id TEXT PRIMARY KEY REFERENCES panel_node_upgrade_batches(id),
 plugin_id TEXT NOT NULL CHECK (plugin_id NOT IN ('', 'gsm-agent'))
);
CREATE TABLE IF NOT EXISTS panel_node_upgrade_targets (
 batch_id TEXT NOT NULL REFERENCES panel_node_upgrade_batches(id),
 node_id TEXT NOT NULL,
 name TEXT NOT NULL,
 status TEXT NOT NULL CHECK (` + activeNodeUpgrade + ` OR status IN ('updated','alreadyCurrent','failed','rolledBack','notSubmitted')),
 message TEXT NOT NULL DEFAULT '',
 upload_id TEXT NOT NULL DEFAULT '',
 upload_key TEXT NOT NULL DEFAULT '',
 prepare_task_id TEXT NOT NULL DEFAULT '',
 prepare_key TEXT NOT NULL DEFAULT '',
 apply_task_id TEXT NOT NULL DEFAULT '',
 apply_key TEXT NOT NULL DEFAULT '',
 deadline_ns INTEGER NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,
 terminal_audited INTEGER NOT NULL DEFAULT 0 CHECK (terminal_audited IN (0, 1)),
 PRIMARY KEY(batch_id,node_id)
);
CREATE TABLE IF NOT EXISTS panel_node_plugin_installs (
 batch_id TEXT NOT NULL,
 node_id TEXT NOT NULL,
 PRIMARY KEY(batch_id,node_id),
 FOREIGN KEY(batch_id,node_id) REFERENCES panel_node_upgrade_targets(batch_id,node_id)
);
CREATE TABLE IF NOT EXISTS panel_node_upgrade_install_components (
 batch_id TEXT NOT NULL,
 node_id TEXT NOT NULL,
 component_ids TEXT NOT NULL,
 PRIMARY KEY(batch_id,node_id),
 FOREIGN KEY(batch_id,node_id) REFERENCES panel_node_upgrade_targets(batch_id,node_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_node_upgrade_one_active ON panel_node_upgrade_targets(node_id) WHERE ` + activeNodeUpgrade + `;
CREATE INDEX IF NOT EXISTS panel_node_upgrade_unlogged ON panel_node_upgrade_targets(batch_id,node_id) WHERE terminal_audited=0 AND NOT (` + activeNodeUpgrade + `);
`

var ErrNodeUpgradeConflict = errors.New("确认编号已被使用，或节点已有未结束的升级、已移除或处于维护中")

type NodeUpgradeBatch struct {
	ID, Username, InspectionID, ArchiveSHA256 string
	TargetOS, TargetArch, SigningKeyID        string
	ReleaseID, ReleaseSession, Baseline       string
	PluginID, SignatureStatus                 string
	PolicyRevision, OwnerID, Size             int64
	CreatedAt                                 time.Time
}

type NodeUpgradeTarget struct {
	BatchID, NodeID, Name, Status, Message                                string
	UploadID, UploadKey, PrepareTaskID, PrepareKey, ApplyTaskID, ApplyKey string
	Deadline                                                              time.Time
	Revision                                                              int64
	Install                                                               bool
	InstallComponentIDs                                                   []string
}

type NodeUpgradeRow struct {
	Batch  NodeUpgradeBatch
	Target NodeUpgradeTarget
}

func (s *Store) HasActiveNodeUpgrade(nodeID string) (bool, error) {
	var active bool
	err := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM panel_node_upgrade_targets WHERE node_id=? AND `+activeNodeUpgrade+`) OR EXISTS(SELECT 1 FROM panel_release_nodes WHERE node_id=?)`, nodeID, nodeID).Scan(&active)
	return active, err
}

func (s *Store) InsertNodeUpgrade(ctx context.Context, b NodeUpgradeBatch, nodeIDs []string, installNodes map[string]bool, installComponents map[string][]string, deadline time.Time) error {
	return s.sql.Write(ctx, "InsertNodeUpgrade", func(tx paneldb.Tx) error {
		return insertNodeUpgrade(ctx, tx, b, nodeIDs, installNodes, installComponents, deadline)
	})
}

func insertNodeUpgrade(ctx context.Context, tx paneldb.Tx, b NodeUpgradeBatch, nodeIDs []string, installNodes map[string]bool, installComponents map[string][]string, deadline time.Time) error {
	result, err := tx.ExecContext(ctx, `INSERT INTO panel_node_upgrade_batches (id,owner_id,username,inspection_id,archive_sha256,archive_size,target_os,target_arch,signing_key_id,created_at_ns)
 SELECT ?,u.id,u.username,?,?,?,?,?,?,? FROM users u LEFT JOIN user_login_state st ON u.id=st.user_id
 WHERE u.id=? AND u.role='admin' AND st.locked_password_hash IS NULL ON CONFLICT DO NOTHING`,
		b.ID, b.InspectionID, b.ArchiveSHA256, b.Size, b.TargetOS, b.TargetArch, b.SigningKeyID, b.CreatedAt.UnixNano(), b.OwnerID)
	if err := nodeChanged(result, err, ErrNodeUpgradeConflict); err != nil {
		return err
	}
	if b.SignatureStatus != "" {
		result, err := tx.ExecContext(ctx, `INSERT INTO panel_node_upgrade_signatures(batch_id,status,policy_revision)
 SELECT ?,?,? WHERE ?='verified' OR EXISTS(SELECT 1 FROM panel_plugin_signing_policy WHERE id=1 AND allow_unsigned=1 AND revision=?)`,
			b.ID, b.SignatureStatus, b.PolicyRevision, b.SignatureStatus, b.PolicyRevision)
		if err := nodeChanged(result, err, ErrPluginSigningPolicyChanged); err != nil {
			return err
		}
	}
	if b.PluginID != "" {
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_node_upgrade_plugins(batch_id,plugin_id) VALUES (?,?)`, b.ID, b.PluginID); err != nil {
			return err
		}
	}
	for _, id := range nodeIDs {
		result, err := tx.ExecContext(ctx, `INSERT INTO panel_node_upgrade_targets (batch_id,node_id,name,status,deadline_ns)
  SELECT ?,id,name,'pending',? FROM panel_nodes WHERE id=? AND maintenance=0
  AND NOT EXISTS(SELECT 1 FROM panel_release_nodes r WHERE r.node_id=panel_nodes.id AND r.release_id<>?) ON CONFLICT DO NOTHING`, b.ID, deadline.UnixNano(), id, b.ReleaseID)
		if err := nodeChanged(result, err, ErrNodeUpgradeConflict); err != nil {
			return err
		}
		if installNodes[id] {
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_node_plugin_installs(batch_id,node_id) VALUES (?,?)`, b.ID, id); err != nil {
				return err
			}
		}
		if components := installComponents[id]; len(components) != 0 {
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_node_upgrade_install_components(batch_id,node_id,component_ids) VALUES (?,?,?)`, b.ID, id, strings.Join(components, "+")); err != nil {
				return err
			}
		}
	}
	return nil
}

const nodeUpgradeSelect = `SELECT b.id,b.owner_id,b.username,b.inspection_id,b.archive_sha256,b.archive_size,b.target_os,b.target_arch,b.signing_key_id,b.created_at_ns,COALESCE(p.plugin_id,''),COALESCE(sig.status,''),COALESCE(sig.policy_revision,0),
 t.node_id,t.name,t.status,t.message,t.upload_id,t.upload_key,t.prepare_task_id,t.prepare_key,t.apply_task_id,t.apply_key,t.deadline_ns,t.revision,i.node_id IS NOT NULL,COALESCE(ic.component_ids,''),COALESCE(r.id,''),COALESCE(r.session_id,''),COALESCE(rc.baseline,'')
 FROM panel_node_upgrade_batches b JOIN panel_node_upgrade_targets t ON b.id=t.batch_id
 LEFT JOIN panel_node_upgrade_plugins p ON b.id=p.batch_id
 LEFT JOIN panel_node_upgrade_signatures sig ON b.id=sig.batch_id
 LEFT JOIN panel_node_plugin_installs i ON t.batch_id=i.batch_id AND t.node_id=i.node_id
 LEFT JOIN panel_node_upgrade_install_components ic ON t.batch_id=ic.batch_id AND t.node_id=ic.node_id
 LEFT JOIN panel_release_children rc ON b.id=rc.batch_id LEFT JOIN panel_release_upgrades r ON rc.release_id=r.id WHERE `

func (s *Store) nodeUpgradeRows(ctx context.Context, where string, args ...any) ([]NodeUpgradeRow, error) {
	rows, err := s.db.QueryContext(ctx, nodeUpgradeSelect+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []NodeUpgradeRow{}
	for rows.Next() {
		var row NodeUpgradeRow
		var created, deadline int64
		var installComponents string
		b, t := &row.Batch, &row.Target
		err := rows.Scan(&b.ID, &b.OwnerID, &b.Username, &b.InspectionID, &b.ArchiveSHA256, &b.Size, &b.TargetOS, &b.TargetArch, &b.SigningKeyID, &created, &b.PluginID, &b.SignatureStatus, &b.PolicyRevision,
			&t.NodeID, &t.Name, &t.Status, &t.Message, &t.UploadID, &t.UploadKey, &t.PrepareTaskID, &t.PrepareKey, &t.ApplyTaskID, &t.ApplyKey, &deadline, &t.Revision, &t.Install, &installComponents, &b.ReleaseID, &b.ReleaseSession, &b.Baseline)
		if err != nil {
			return nil, err
		}
		if installComponents != "" {
			t.InstallComponentIDs = strings.Split(installComponents, "+")
		}
		b.CreatedAt, t.Deadline = time.Unix(0, created).UTC(), time.Unix(0, deadline).UTC()
		t.BatchID = b.ID
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *Store) NodeUpgradeBatches(ctx context.Context, owner int64, id string) ([]NodeUpgradeRow, error) {
	if id != "" {
		return s.nodeUpgradeRows(ctx, `b.owner_id=? AND b.id=? ORDER BY t.node_id`, owner, id)
	}
	return s.nodeUpgradeRows(ctx, `b.owner_id=? ORDER BY b.created_at_ns DESC,b.id,t.node_id`, owner)
}

func (s *Store) NodeUpgradeTargetRow(ctx context.Context, batchID, nodeID string) (NodeUpgradeRow, bool, error) {
	rows, err := s.nodeUpgradeRows(ctx, `b.id=? AND t.node_id=?`, batchID, nodeID)
	if err != nil || len(rows) == 0 {
		return NodeUpgradeRow{}, false, err
	}
	return rows[0], true, nil
}

func (s *Store) ActiveNodeUpgrades(ctx context.Context) ([]NodeUpgradeRow, error) {
	return s.nodeUpgradeRows(ctx, `t.`+activeNodeUpgrade+` ORDER BY b.created_at_ns,t.node_id`)
}

func (s *Store) UnloggedNodeUpgrades(ctx context.Context) ([]NodeUpgradeRow, error) {
	return s.nodeUpgradeRows(ctx, `t.terminal_audited=0 AND NOT (t.`+activeNodeUpgrade+`) ORDER BY b.created_at_ns,t.node_id LIMIT 100`)
}

func (s *Store) MarkNodeUpgradeLogged(ctx context.Context, t NodeUpgradeTarget) error {
	_, err := s.sql.Exec(ctx, "MarkNodeUpgradeLogged", `UPDATE panel_node_upgrade_targets SET terminal_audited=1 WHERE batch_id=? AND node_id=? AND revision=?`, t.BatchID, t.NodeID, t.Revision)
	return err
}

func (s *Store) SaveNodeUpgradeTarget(ctx context.Context, t NodeUpgradeTarget) (bool, error) {
	return s.saveNodeUpgradeTarget(ctx, t, false)
}

// ClaimNodeUpgradeDispatch 把派发认领和持久策略放在同一 SQL 写入中，不锁住数据库等待网络。
func (s *Store) ClaimNodeUpgradeDispatch(ctx context.Context, t NodeUpgradeTarget) (bool, error) {
	return s.saveNodeUpgradeTarget(ctx, t, true)
}

func (s *Store) saveNodeUpgradeTarget(ctx context.Context, t NodeUpgradeTarget, dispatch bool) (bool, error) {
	where := activeNodeUpgrade
	operation := "SaveNodeUpgradeTarget"
	if dispatch {
		operation = "ClaimNodeUpgradeDispatch"
		where += ` AND EXISTS(SELECT 1 FROM panel_node_upgrade_signatures sig JOIN panel_node_upgrade_batches b ON b.id=sig.batch_id
 JOIN users u ON u.id=b.owner_id WHERE sig.batch_id=panel_node_upgrade_targets.batch_id AND u.role='admin'
 AND NOT EXISTS(SELECT 1 FROM user_login_state st WHERE st.user_id=u.id AND st.locked_password_hash IS NOT NULL)
 AND (sig.status='verified' OR EXISTS(SELECT 1 FROM panel_plugin_signing_policy p WHERE p.id=1 AND p.allow_unsigned=1 AND p.revision=sig.policy_revision)))`
		where += ` AND NOT EXISTS(SELECT 1 FROM panel_release_children rc JOIN panel_release_upgrades r ON r.id=rc.release_id
 WHERE rc.batch_id=panel_node_upgrade_targets.batch_id AND NOT EXISTS(SELECT 1 FROM sessions s
 WHERE s.id=r.session_id AND s.user_id=r.owner_id AND s.revoked=0 AND s.expires_at>unixepoch()))`
	}
	result, err := s.sql.Exec(ctx, operation, `UPDATE panel_node_upgrade_targets SET status=?,message=?,upload_id=?,upload_key=?,prepare_task_id=?,prepare_key=?,apply_task_id=?,apply_key=?,deadline_ns=?,revision=revision+1
 WHERE batch_id=? AND node_id=? AND revision=? AND `+where,
		t.Status, t.Message, t.UploadID, t.UploadKey, t.PrepareTaskID, t.PrepareKey, t.ApplyTaskID, t.ApplyKey, t.Deadline.UnixNano(), t.BatchID, t.NodeID, t.Revision)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}
