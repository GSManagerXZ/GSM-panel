package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const DirectoryBackupEdition = "directories"

const directoryBackupSchema = `
CREATE TABLE IF NOT EXISTS panel_directory_backups (
 instance_id TEXT NOT NULL REFERENCES panel_instances(id) ON DELETE CASCADE,
 id TEXT NOT NULL, node_id TEXT NOT NULL, registration TEXT NOT NULL, scope_digest TEXT NOT NULL,
 source TEXT NOT NULL CHECK(source IN ('manual','scheduled')), name TEXT NOT NULL, note TEXT NOT NULL,
 created_at_utc TEXT NOT NULL, size_bytes INTEGER NOT NULL, unpacked_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('ready','retiring')), revision INTEGER NOT NULL,
 PRIMARY KEY(instance_id,id)
);
CREATE INDEX IF NOT EXISTS panel_directory_backups_scope ON panel_directory_backups(instance_id,node_id,registration,scope_digest,state);
`

type DirectoryBackup struct {
	MCSave
	NodeID, Registration, Scope string
}

func (s *Store) HasDirectoryBackups(ctx context.Context, id string) (bool, error) {
	var exists bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_directory_backups WHERE instance_id=?) OR EXISTS(SELECT 1 FROM mc_save_ops WHERE instance_id=? AND json_extract(CAST(data AS TEXT),'$.Edition')='directories')`, id, id).Scan(&exists)
	return exists, err
}

func (s *Store) HasDirectoryBackup(ctx context.Context, instanceID, key string) (bool, error) {
	var exists bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_directory_backups WHERE instance_id=? AND id=?)`, instanceID, key).Scan(&exists)
	return exists, err
}

// 与备份受理、入库和删除共用写锁；换绑不能掩盖原预设生成的备份。
func checkGamePresetBackups(ctx context.Context, tx paneldb.Tx, presetID string, version int64) error {
	var instanceID string
	err := tx.QueryRowContext(ctx, `WITH bound AS (
 SELECT id FROM panel_instances WHERE json_extract(CAST(data AS TEXT),'$.gamePresetId')=?1
 )
 SELECT b.instance_id FROM panel_directory_backups b
 WHERE b.instance_id IN (SELECT id FROM bound) OR EXISTS (
  SELECT 1 FROM mc_save_ops o WHERE o.instance_id=b.instance_id AND o.save_id=b.id AND o.kind='backup'
  AND json_extract(CAST(o.data AS TEXT),'$.PresetID')=?1
 )
 UNION ALL
 SELECT o.instance_id FROM mc_save_ops o WHERE o.status IN ('queued','running','needsReview')
 AND json_extract(CAST(o.data AS TEXT),'$.Edition')='directories'
 AND (o.instance_id IN (SELECT id FROM bound) OR json_extract(CAST(o.data AS TEXT),'$.PresetID')=?1)
 LIMIT 1`, presetID).Scan(&instanceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return &GamePresetBackupConflict{InstanceID: instanceID, CurrentVersion: version}
}

func (s *Store) SaveOperationByRequest(ctx context.Context, id, request string) (SaveOp, error) {
	var data []byte
	var o SaveOp
	err := s.db.QueryRowContext(ctx, `SELECT data FROM mc_save_ops WHERE instance_id=? AND request_id=?`, id, request).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return o, ErrSaveNotFound
	}
	if err != nil {
		return o, err
	}
	err = json.Unmarshal(data, &o)
	return o, err
}

func (s *Store) BackupOperations(ctx context.Context, id, request string, actor int64) ([]SaveOp, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT data FROM mc_save_ops WHERE instance_id=? AND (?='' OR request_id=?) AND (?=0 OR actor_id=?) AND (kind=? OR (kind=? AND json_extract(CAST(data AS TEXT),'$.GenericBackup')=1)) ORDER BY rowid DESC LIMIT 60`, id, request, request, actor, actor, "backup", "delete")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ops := []SaveOp{}
	for rows.Next() {
		var b []byte
		var o SaveOp
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(b, &o); err != nil {
			return nil, err
		}
		ops = append(ops, o)
	}
	return ops, rows.Err()
}

func (s *Store) DirectoryBackups(ctx context.Context, id string) ([]DirectoryBackup, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,source,name,note,created_at_utc,size_bytes,unpacked_bytes,sha256,state,revision,node_id,registration,scope_digest FROM panel_directory_backups WHERE instance_id=? ORDER BY rowid DESC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DirectoryBackup{}
	for rows.Next() {
		item := DirectoryBackup{}
		if err := rows.Scan(&item.ID, &item.Source, &item.Name, &item.Note, &item.Created, &item.Size, &item.Unpacked, &item.SHA, &item.State, &item.Version, &item.NodeID, &item.Registration, &item.Scope); err != nil {
			return nil, err
		}
		item.Edition = DirectoryBackupEdition
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *Store) DirectoryBackupLimit(ctx context.Context, o SaveOp) (BackupLimit, error) {
	return directoryBackupLimit(ctx, s.db, o)
}

func directoryBackupLimit(ctx context.Context, q saveReader, o SaveOp) (BackupLimit, error) {
	b, err := backupLimit(ctx, q, o.InstanceID)
	if err != nil {
		return b, err
	}
	err = q.QueryRowContext(ctx, `SELECT count(*) FROM panel_directory_backups WHERE instance_id=? AND node_id=? AND registration=? AND scope_digest=? AND state='ready'`, o.InstanceID, o.NodeID, o.Registration, o.Scope).Scan(&b.Used)
	return b, err
}

func saveOpLimit(ctx context.Context, q saveReader, o SaveOp) (BackupLimit, error) {
	if o.Edition == DirectoryBackupEdition {
		return directoryBackupLimit(ctx, q, o)
	}
	return backupLimit(ctx, q, o.InstanceID)
}

// 绑定和预设更新都由 Panel 写库。与派发意图同一事务核对，避免 RPC 返回后仍使用已换掉的定义。
func checkBackupTarget(ctx context.Context, q saveReader, o SaveOp, checkPreset bool) error {
	if !o.GenericBackup && o.Edition != DirectoryBackupEdition {
		return nil
	}
	var data []byte
	err := q.QueryRowContext(ctx, `SELECT data FROM panel_instances WHERE id=? AND node_id=?`, o.InstanceID, o.NodeID).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrSaveConflict
	}
	if err != nil {
		return err
	}
	var r struct {
		WorkDir, RemoteID, GamePresetID string
		Deleting                        bool
	}
	if err := json.Unmarshal(data, &r); err != nil {
		return err
	}
	if r.WorkDir != o.BackupWorkDir || r.RemoteID != o.BackupRemoteID || r.Deleting {
		return ErrSaveConflict
	}
	if !checkPreset || o.Kind != "backup" || o.PresetID == "" {
		return nil
	}
	if r.GamePresetID != o.PresetID {
		return ErrGamePresetConflict
	}
	if o.Edition != DirectoryBackupEdition {
		return nil
	}
	var revision int64
	err = q.QueryRowContext(ctx, `SELECT revision FROM panel_game_presets WHERE id=? AND archived=0`, o.PresetID).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) || err == nil && revision != o.PresetRevision {
		return ErrGamePresetConflict
	}
	return err
}

func commitDirectoryBackup(ctx context.Context, tx paneldb.Tx, o SaveOp, item *MCSave, remove string) error {
	if item != nil {
		// 上限在受理与派发时核对；发往节点后调低上限不能使已确认发布的 ZIP 变成孤儿。
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_directory_backups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'ready',1)`,
			o.InstanceID, item.ID, o.NodeID, o.Registration, o.Scope, item.Source, item.Name, item.Note,
			time.Now().UTC().Format(time.RFC3339Nano), item.Size, item.Unpacked, item.SHA); err != nil {
			return err
		}
		if item.Source == "scheduled" {
			b, err := directoryBackupLimit(ctx, tx, o)
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE panel_directory_backups SET state='retiring',revision=revision+1 WHERE rowid IN (SELECT rowid FROM panel_directory_backups WHERE instance_id=? AND node_id=? AND registration=? AND scope_digest=? AND state='ready' ORDER BY rowid DESC LIMIT -1 OFFSET ?)`,
				o.InstanceID, o.NodeID, o.Registration, o.Scope, b.Max); err != nil {
				return err
			}
		}
	}
	if remove != "" {
		res, err := tx.ExecContext(ctx, `DELETE FROM panel_directory_backups WHERE instance_id=? AND node_id=? AND registration=? AND scope_digest=? AND id=? AND sha256=?`, o.InstanceID, o.NodeID, o.Registration, o.Scope, remove, o.SHA)
		if err := nodeChanged(res, err, ErrSaveConflict); err != nil {
			return err
		}
	}
	return updateSaveOp(ctx, tx, o)
}
