package store

import (
	"context"
	"database/sql"
)

// InstanceDeleteBatchOperation 是批量删除批次里的一个标准实例删除操作。
type InstanceDeleteBatchOperation = InstancePowerBatchOperation

// CreateInstanceDeleteBatch 在同一 BEGIN IMMEDIATE 事务里写入批次、逐项删除操作，
// 并把每个目标实例标记 deleting=true。任一实例不存在时整体回退。
func (s *Store) CreateInstanceDeleteBatch(ctx context.Context, id string, data []byte, ops []InstanceDeleteBatchOperation, settled bool, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_delete_batches(id,settled,data) VALUES(?,?,?)`, id, settled, data); err != nil {
			return err
		}
		for _, op := range ops {
			res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data)
 SELECT ?,?,?,'pending',? WHERE EXISTS (SELECT 1 FROM panel_instances WHERE id=? AND node_id=?)`,
				op.ID, op.NodeID, op.InstanceID, op.Data, op.InstanceID, op.NodeID)
			if err := nodeChanged(res, err, sql.ErrNoRows); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.deleting',json('true')) AS BLOB)
 WHERE id=? AND node_id=?`, op.InstanceID, op.NodeID); err != nil {
				return err
			}
		}
		return nil
	})
	return err
}

func (s *Store) InstanceDeleteBatch(ctx context.Context, id string) (data []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_delete_batches WHERE id=?`, id).Scan(&data)
	return
}

func (s *Store) ActiveInstanceDeleteBatches(ctx context.Context) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_delete_batches WHERE settled=0`))
}

func (s *Store) SettleInstanceDeleteBatch(ctx context.Context, id string, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE panel_instance_delete_batches SET settled=1 WHERE id=?`, id)
		return err
	})
	return err
}
