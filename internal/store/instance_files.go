package store

import (
	"context"
	"database/sql"
	"errors"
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

// InstanceFileReceiptsByTarget 读取未过期且属于该目标（实例或模板编号）的全部文件回执，
// 供目录维护前的占用核对与旧票据退休；只读，不解释回执内容。
func (s *Store) InstanceFileReceiptsByTarget(ctx context.Context, target string, now time.Time) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_file_receipts
 WHERE expires_at>? AND json_valid(CAST(data AS TEXT)) AND json_extract(CAST(data AS TEXT),'$.Instance')=?`, now.Unix(), target))
}

// expireTargetFileReceipts 在目录维护的事务内退休旧的文件票据与仍开放的上传批次：
// 未终结的传输标为 expired 并停止续租，批次关闭提交入口；只改持久回执，不联系节点。
// kind 为空或 "instance" 仅匹配实例回执（含未记录类型/作用域的旧回执，避免旧票据对同一工作目录继续生效）；
// "template" 仅匹配模板回执且要求作用域一致——模板编号可能与实例编号相同，不能跨类型退休。
func expireTargetFileReceipts(ctx context.Context, tx paneldb.Tx, target, kind, scope string, now time.Time) error {
	if kind == "" {
		kind = "instance"
	}
	if target == "" || scope == "" || kind != "instance" && kind != "template" {
		return errors.New("退休文件票据须提供目标、目标类型与文件作用域版本")
	}
	if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET renew_at=NULL,
 data=CAST(json_set(CAST(data AS TEXT),'$.TransferState.status','expired','$.TransferState.message',?) AS BLOB)
 WHERE expires_at>? AND json_valid(CAST(data AS TEXT)) AND json_extract(CAST(data AS TEXT),'$.Instance')=?
 AND COALESCE(NULLIF(json_extract(CAST(data AS TEXT),'$.Target'),''),'instance')=?
 AND (json_extract(CAST(data AS TEXT),'$.Scope')=? OR (?='instance' AND COALESCE(json_extract(CAST(data AS TEXT),'$.Scope'),'')=''))
 AND json_extract(CAST(data AS TEXT),'$.TransferState.status') IN ('issuing','ready','running')`,
		"工作目录已由模板维护改写，原票据作废", now.Unix(), target, kind, scope, kind); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET renew_at=NULL,
 data=CAST(json_set(CAST(data AS TEXT),'$.UploadBatch.Closed',json('true')) AS BLOB)
 WHERE expires_at>? AND json_valid(CAST(data AS TEXT)) AND json_extract(CAST(data AS TEXT),'$.Instance')=?
 AND COALESCE(NULLIF(json_extract(CAST(data AS TEXT),'$.Target'),''),'instance')=?
 AND (json_extract(CAST(data AS TEXT),'$.Scope')=? OR (?='instance' AND COALESCE(json_extract(CAST(data AS TEXT),'$.Scope'),'')=''))
 AND json_extract(CAST(data AS TEXT),'$.UploadBatch.Closed')=0`, now.Unix(), target, kind, scope, kind)
	return err
}

// ExpireTargetFileReceipts 以短写事务执行 expireTargetFileReceipts；节点撤销另由调用者在事务外完成。
func (s *Store) ExpireTargetFileReceipts(ctx context.Context, target, kind, scope string, now time.Time) error {
	return s.sql.Write(ctx, "ExpireTargetFileReceipts", func(tx paneldb.Tx) error {
		return expireTargetFileReceipts(ctx, tx, target, kind, scope, now)
	})
}

func fileRenewAt(when *time.Time) any {
	if when == nil {
		return nil
	}
	return when.Unix()
}
