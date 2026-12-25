package store

import (
	"context"
	"database/sql"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

type InstancePowerBatchOperation struct {
	ID, NodeID, InstanceID string
	Data                   []byte
}

func (s *Store) CreateInstancePowerBatch(ctx context.Context, id string, data []byte, ops []InstancePowerBatchOperation, settled bool, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx paneldb.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_power_batches(id,settled,data) VALUES(?,?,?)`, id, settled, data); err != nil {
			return err
		}
		for _, op := range ops {
			res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data)
 SELECT ?,?,?,'pending',? WHERE EXISTS (SELECT 1 FROM panel_instances WHERE id=? AND node_id=?)`,
				op.ID, op.NodeID, op.InstanceID, op.Data, op.InstanceID, op.NodeID)
			if err := nodeChanged(res, err, sql.ErrNoRows); err != nil {
				return err
			}
		}
		return nil
	})
	return err
}

func (s *Store) InstancePowerBatch(ctx context.Context, id string) (data []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_power_batches WHERE id=?`, id).Scan(&data)
	return
}

func (s *Store) ActiveInstancePowerBatches(ctx context.Context) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_power_batches WHERE settled=0`))
}

func (s *Store) SettleInstancePowerBatch(ctx context.Context, id string, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx paneldb.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE panel_instance_power_batches SET settled=1 WHERE id=?`, id)
		return err
	})
	return err
}
