package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

// FinishInstanceDeletion 逐项核对结果确认后，在同一事务释放实例归属并结束原操作。
func (s *Store) FinishInstanceDeletion(ctx context.Context, operation, instance, node, provider, remote string, data []byte) error {
	return s.sql.Write(ctx, "FinishInstanceDeletion", func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='completed',data=? WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed')`, data, operation, node, instance)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return fmt.Errorf("结束原删除操作失败：%w", err)
		}
		res, err = tx.ExecContext(ctx, `DELETE FROM panel_instances WHERE id=? AND node_id=? AND provider=? AND remote_id=?`, instance, node, provider, remote)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return fmt.Errorf("释放已核实的实例归属失败：%w", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM panel_port_claims WHERE node_id=? AND (instance_id=? OR (remote_id=? AND provider=?))`, node, instance, remote, provider); err != nil {
			return fmt.Errorf("释放已核实实例的端口失败：%w", err)
		}
		if provider == "process.docker" {
			if _, err := tx.ExecContext(ctx, `DELETE FROM panel_docker_port_bindings WHERE node_id=? AND remote_id=?`, node, remote); err != nil {
				return fmt.Errorf("清理已核实 Docker 端口记录失败：%w", err)
			}
		}
		if err := detachInstanceSchedules(ctx, tx, false, instance, time.Now()); err != nil {
			return fmt.Errorf("停止跟踪已删除实例的定时任务失败：%w", err)
		}
		return nil
	})
}
