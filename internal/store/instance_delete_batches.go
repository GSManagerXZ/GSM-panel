package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

// InstanceDeleteBatchOperation 是批量删除批次里的一个标准实例删除操作。
type InstanceDeleteBatchOperation = InstancePowerBatchOperation

// errDeleteBatchSettled 表示批次已在并发结算中收口；迟到的非终态任务卡同步应整体跳过。
var errDeleteBatchSettled = errors.New("实例删除批次已结算，跳过迟到的任务卡同步")

// CreateInstanceDeleteBatch 在同一 BEGIN IMMEDIATE 事务里写入批次、逐项删除操作，
// 并把每个目标实例标记 deleting=true。任一实例不存在时整体回退。
func (s *Store) CreateInstanceDeleteBatch(ctx context.Context, id string, data []byte, ops []InstanceDeleteBatchOperation, settled bool, task ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, task, func(tx paneldb.Tx) error {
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
	_, err := s.syncExternalTask(ctx, task, func(tx paneldb.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE panel_instance_delete_batches SET settled=1 WHERE id=?`, id)
		return err
	})
	return err
}

// deleteBatchSyncBarrier 仅供并发回归测试使用：SyncInstanceDeleteBatchTask 在紧邻
// BeginTx（BEGIN IMMEDIATE 取写锁）之前调用。测试用它把「结算批次」精确插到迟到同步的
// 取锁窗口里，并靠钩子内的信号通道严格确认同步已到位；settled 核对一旦被移出写事务，
// 这个窗口就会暴露成覆盖竞态。钩子只挂在 SyncInstanceDeleteBatchTask 路径上，
// 结算与批次创建等其他 syncExternalTask 调用者永不停摆。生产路径恒为 nil。
func (s *Store) SetDeleteBatchSyncBarrierForTest(barrier func()) { s.deleteBatchSyncBarrier = barrier }

// ResetInstanceDeleteBatchForTest 仅用于并发回归测试把批次恢复为未结算，
// 让同一批次可以反复演练「结算 vs 迟到同步」竞争同一写锁。
func (s *Store) ResetInstanceDeleteBatchForTest(ctx context.Context, id string) error {
	_, err := s.sql.Exec(ctx, "ResetInstanceDeleteBatchForTest", `UPDATE panel_instance_delete_batches SET settled=0 WHERE id=?`, id)
	return err
}

// SyncInstanceDeleteBatchTask 在同一 BEGIN IMMEDIATE 写事务里先核对批次尚未结算，再同步任务卡。
// 查询先读到运行中、调度器随后把批次与任务卡结算成功时，迟到的非终态同步在这里被挡下，
// 绝不把已结算的任务卡改回运行中（settled=1 之后后台同步也不再修正）。
// settled 核对与任务卡写入同事务提交；测试屏障注入在本路径专属的 BeginTx 紧前钩子上，
// 把「结算先提交」精确插进取锁窗口——任何把 settled 读取移到写事务之外的改动都会在该窗口被抓住。
func (s *Store) SyncInstanceDeleteBatchTask(ctx context.Context, id string, update ExternalTaskUpdate) error {
	_, err := s.syncExternalTaskHooked(ctx, update, func(tx paneldb.Tx) error {
		var settled bool
		switch scanErr := tx.QueryRowContext(ctx, `SELECT settled FROM panel_instance_delete_batches WHERE id=?`, id).Scan(&settled); {
		case errors.Is(scanErr, sql.ErrNoRows):
			// 批次记录不存在（已被清理）：无需为它维护任务卡。
			return errDeleteBatchSettled
		case scanErr != nil:
			return scanErr
		case settled:
			return errDeleteBatchSettled
		}
		return nil
	}, s.deleteBatchSyncBarrier)
	if errors.Is(err, errDeleteBatchSettled) {
		return nil
	}
	return err
}
