package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

func (s *Store) AddInstanceFileReceipt(ctx context.Context, id string, expires time.Time, renewAt *time.Time, data []byte) (bool, error) {
	r, err := s.sql.Exec(ctx, "AddInstanceFileReceipt", `INSERT INTO panel_instance_file_receipts(id,expires_at,renew_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING`, id, expires.Unix(), fileRenewAt(renewAt), data)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	return n == 1, err
}

// 批次结束和首张子票据的保留使用同一个数据库写边界。
func (s *Store) AddInstanceUploadChild(ctx context.Context, id string, expires time.Time, renewAt *time.Time, data []byte, batch string) (bool, error) {
	r, err := s.sql.Exec(ctx, "AddInstanceUploadChild", `INSERT INTO panel_instance_file_receipts(id,expires_at,renew_at,data)
 SELECT ?,?,?,? FROM panel_instance_file_receipts WHERE id=? AND json_extract(CAST(data AS TEXT),'$.UploadBatch.Closed')=0
 ON CONFLICT(id) DO NOTHING`, id, expires.Unix(), fileRenewAt(renewAt), data, batch)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	return n == 1, err
}

func (s *Store) InstanceUploadChildren(ctx context.Context, ids []byte) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT r.data FROM json_each(?) AS child JOIN panel_instance_file_receipts r ON r.id=child.value`, string(ids)))
}

func (s *Store) CloseInstanceUploadBatch(ctx context.Context, id string) (bool, error) {
	r, err := s.sql.Exec(ctx, "CloseInstanceUploadBatch", `UPDATE panel_instance_file_receipts
 SET data=CAST(json_set(CAST(data AS TEXT),'$.UploadBatch.Closed',json('true')) AS BLOB)
 WHERE id=? AND json_extract(CAST(data AS TEXT),'$.UploadBatch.Closed')=0`, id)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	return n == 1, err
}

func (s *Store) UpdateInstanceUploadBatch(ctx context.Context, id string, previous, data []byte, renewAt *time.Time, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx paneldb.Tx) error {
		r, err := tx.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET renew_at=?,data=? WHERE id=? AND data=?`, fileRenewAt(renewAt), data, id, previous)
		return nodeChanged(r, err, sql.ErrNoRows)
	})
	return err
}

type GameConfigGuard struct {
	InstanceID, PresetID            string
	InstanceVersion, PresetRevision int64
}

// 持久受理点与预设修改串行；数据库不等待节点读取或写入。
func (s *Store) AddGameConfigReceipt(ctx context.Context, id string, expires time.Time, data []byte, g GameConfigGuard) (bool, error) {
	r, err := s.sql.Exec(ctx, "AddGameConfigReceipt", `INSERT INTO panel_instance_file_receipts(id,expires_at,data)
 SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM panel_instances WHERE id=? AND json_extract(CAST(data AS TEXT),'$.Version')=? AND json_extract(CAST(data AS TEXT),'$.gamePresetId')=?)
 AND (? NOT LIKE 'local:%' OR EXISTS(SELECT 1 FROM panel_game_presets WHERE id=? AND revision=?))
 ON CONFLICT(id) DO NOTHING`, id, expires.Unix(), data, g.InstanceID, g.InstanceVersion, g.PresetID, g.PresetID, g.PresetID, g.PresetRevision)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	if err == nil && n == 0 {
		return false, ErrGamePresetConflict
	}
	return n == 1, err
}

func (s *Store) InstanceFileReceipt(ctx context.Context, id string, now time.Time) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_file_receipts WHERE id=? AND expires_at>?`, id, now.Unix()).Scan(&b)
	return
}

func (s *Store) UpdateInstanceFileReceipt(ctx context.Context, id string, renewAt *time.Time, data []byte, task *ExternalTaskUpdate) error {
	const query = `UPDATE panel_instance_file_receipts SET renew_at=?,data=? WHERE id=?`
	if task == nil {
		r, err := s.sql.Exec(ctx, "UpdateInstanceFileReceipt", query, fileRenewAt(renewAt), data, id)
		return nodeChanged(r, err, sql.ErrNoRows)
	}
	_, err := s.syncExternalTask(ctx, *task, func(tx paneldb.Tx) error {
		r, err := tx.ExecContext(ctx, query, fileRenewAt(renewAt), data, id)
		return nodeChanged(r, err, sql.ErrNoRows)
	})
	return err
}

// 旧版可能已经完成回执，却没写入任务中心。只扫描仍有原回执且未结的卡片。
func (s *Store) UnmirroredInstanceFileReceipts(ctx context.Context, now time.Time) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT r.data FROM panel_instance_file_receipts r
 JOIN panel_task_links l ON l.external_key='instance-file-op:'||r.id
 JOIN panel_tasks t ON t.id=l.task_id
 WHERE r.renew_at IS NULL AND r.expires_at>? AND t.status IN ('queued','running','interrupted')`, now.Unix()))
}

func (s *Store) DueInstanceFileReceipts(ctx context.Context, now time.Time) ([][]byte, error) {
	if _, err := s.sql.Exec(ctx, "DueInstanceFileReceipts", `DELETE FROM panel_instance_file_receipts WHERE id IN (SELECT id FROM panel_instance_file_receipts WHERE expires_at<=? LIMIT 128)`, now.Unix()); err != nil {
		return nil, err
	}
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_file_receipts WHERE renew_at<=? AND expires_at>? ORDER BY renew_at LIMIT 128`, now.Unix(), now.Unix()))
}

func fileRenewAt(when *time.Time) any {
	if when == nil {
		return nil
	}
	return when.Unix()
}
