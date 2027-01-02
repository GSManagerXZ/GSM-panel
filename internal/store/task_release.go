package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const taskReleaseMessage = "管理员已解除面板占用；原操作结果未确认，节点仍可能执行。请核对现场，不要直接重发。"

const taskReleaseSchema = `
CREATE TABLE IF NOT EXISTS panel_task_releases (external_key TEXT PRIMARY KEY);
-- 视图定义随版本演进：IF NOT EXISTS 不会更新既有库的旧定义（如缺 instance-delete-batch），
-- 升级后在迁移事务里先删后建，保证旧库立即生效。
DROP VIEW IF EXISTS panel_task_release_candidates;
CREATE VIEW panel_task_release_candidates AS
 SELECT 'environment:'||id AS external_key FROM panel_environment_ops WHERE terminal=0
 UNION ALL SELECT 'node-upgrade:'||batch_id||':'||node_id FROM panel_node_upgrade_targets WHERE ` + activeNodeUpgrade + `
 UNION ALL SELECT 'instance-op:'||id FROM panel_instance_operations WHERE status NOT IN ('completed','failed')
 AND CASE WHEN json_valid(CAST(data AS TEXT)) THEN COALESCE(json_extract(CAST(data AS TEXT),'$.action'),'')!='updateInstanceTemplateSteam' ELSE 1 END
 UNION ALL SELECT 'instance-power-batch:'||id FROM panel_instance_power_batches WHERE settled=0
 UNION ALL SELECT 'instance-delete-batch:'||id FROM panel_instance_delete_batches WHERE settled=0
 UNION ALL SELECT (CASE WHEN json_extract(CAST(data AS TEXT),'$.action') IN ('minecraftInstall','minecraftBedrockInstall') THEN 'minecraft:' ELSE 'steam:' END)||id
 FROM panel_steam_operations WHERE ` + steamActive + `
 UNION ALL SELECT 'minecraft-mod:'||id FROM panel_minecraft_mod_operations WHERE ` + minecraftModActive + `
 UNION ALL SELECT 'schedule-run:'||id FROM panel_instance_schedule_runs WHERE ` + scheduleRunLive + `
 UNION ALL SELECT 'release-upgrade:'||id FROM panel_release_upgrades WHERE phase IN ('plugins','files','panelReady');`

var ErrTaskReleaseUnsupported = errors.New("该任务没有可解除的面板业务占用")

// ReleaseTask 同一事务结束原业务占用并保存任务卡。业务编号入口不依赖任务卡保留策略。
func (s *Store) ReleaseTask(ctx context.Context, taskID int64, key string) (task Task, target string, changed bool, err error) {
	err = s.sql.Write(ctx, "ReleaseTask", func(tx paneldb.Tx) error {
		if taskID != 0 {
			err := tx.QueryRowContext(ctx, `SELECT COALESCE(l.external_key,'') FROM panel_tasks t LEFT JOIN panel_task_links l ON l.task_id=t.id WHERE t.id=?`, taskID).Scan(&key)
			if errors.Is(err, sql.ErrNoRows) {
				key = ""
				return ErrTaskNotFound
			}
			if err != nil {
				key = ""
				return err
			}
			if key == "" {
				return ErrTaskReleaseUnsupported
			}
		}
		var active, released bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_task_release_candidates WHERE external_key=?1),
 EXISTS(SELECT 1 FROM panel_task_releases WHERE external_key=?1)`, key).Scan(&active, &released); err != nil {
			return err
		}
		if !active && !released {
			if id, ok := strings.CutPrefix(key, "instance-op:"); ok {
				var updating bool
				if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE id=? AND status NOT IN ('completed','failed')
 AND json_valid(CAST(data AS TEXT)) AND json_extract(CAST(data AS TEXT),'$.action')='updateInstanceTemplateSteam')`, id).Scan(&updating); err != nil {
					return err
				}
				if updating {
					return ErrTaskReleaseUnsupported
				}
			}
			if id, ok := strings.CutPrefix(key, "release-upgrade:"); ok {
				var handoff bool
				if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_release_upgrades WHERE id=? AND phase='panelHandoff')`, id).Scan(&handoff); err != nil {
					return err
				}
				if handoff {
					return ErrTaskReleaseUnsupported
				}
			}
			if taskID == 0 {
				return ErrTaskNotFound
			}
			if !isReleaseKey(key) {
				return ErrTaskReleaseUnsupported
			}
		}
		now := time.Now().UTC()
		if active {
			if err := releaseTaskSource(ctx, tx, key, now); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_task_releases(external_key) VALUES (?)`, key); err != nil {
				return err
			}
			_, operationID, _ := strings.Cut(key, ":")
			if _, err := tx.ExecContext(ctx, `UPDATE panel_tasks SET status='interrupted',progress=min(progress,99),message=?,error=?,updated_at_ns=?,finished_at_ns=?
 WHERE id=(SELECT task_id FROM panel_task_links WHERE external_key=?)`, "原业务编号："+operationID, taskReleaseMessage, now.UnixNano(), now.UnixNano(), key); err != nil {
				return err
			}
		}
		if taskID == 0 {
			err = tx.QueryRowContext(ctx, `SELECT task_id FROM panel_task_links WHERE external_key=?`, key).Scan(&taskID)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		if taskID != 0 {
			task, err = scanTask(tx.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM panel_tasks t JOIN users u ON u.id=t.owner_id WHERE t.id=?`, taskID))
			if err != nil {
				return err
			}
		}
		changed = active
		return nil
	})
	if err != nil {
		return task, key, false, err
	}
	if changed {
		s.emitTask(ctx, task)
	}
	return task, key, changed, nil
}

func isReleaseKey(key string) bool {
	kind, _, _ := strings.Cut(key, ":")
	switch kind {
	case "environment", "node-upgrade", "instance-op", "instance-power-batch", "instance-delete-batch", "steam", "minecraft", "minecraft-mod", "schedule-run", "release-upgrade":
		return true
	}
	return false
}

func releaseTaskSource(ctx context.Context, tx paneldb.Tx, key string, now time.Time) error {
	kind, id, _ := strings.Cut(key, ":")
	at := now.Format(time.RFC3339Nano)
	switch kind {
	case "environment":
		_, err := tx.ExecContext(ctx, `UPDATE panel_environment_ops SET terminal=1, mirrored=1, revision=revision+1,
 data=CAST(json_set(CAST(data AS TEXT),'$.phase','failed','$.error',?,'$.message','') AS BLOB) WHERE id=?`, taskReleaseMessage, id)
		return err
	case "node-upgrade":
		batch, node, _ := strings.Cut(id, ":")
		if _, err := tx.ExecContext(ctx, `UPDATE panel_node_upgrade_targets SET status='failed',message=?,revision=revision+1,terminal_audited=1
 WHERE batch_id=? AND node_id=?`, taskReleaseMessage, batch, node); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM panel_release_nodes WHERE node_id=? AND release_id=(SELECT release_id FROM panel_release_children WHERE batch_id=?)`, node, batch)
		return err
	case "release-upgrade":
		if _, err := tx.ExecContext(ctx, `UPDATE panel_node_upgrade_targets SET status='failed',message=?,revision=revision+1,terminal_audited=1
 WHERE batch_id IN (SELECT batch_id FROM panel_release_children WHERE release_id=?) AND `+activeNodeUpgrade, taskReleaseMessage, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_release_upgrades SET phase='failed',message=?,synced=1 WHERE id=?`, taskReleaseMessage, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM panel_release_nodes WHERE release_id=?`, id)
		return err
	case "instance-op":
		var node, instance, run, action string
		if err := tx.QueryRowContext(ctx, `UPDATE panel_instance_operations SET status='failed',
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.message',?,'$.updatedAt',?) AS BLOB) WHERE id=?
 RETURNING node_id,instance_id,COALESCE(json_extract(CAST(data AS TEXT),'$.ScheduleRunID'),''),COALESCE(json_extract(CAST(data AS TEXT),'$.action'),'')`, taskReleaseMessage, at, id).Scan(&node, &instance, &run, &action); err != nil {
			return err
		}
		if action == "delete" {
			if _, err := tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_remove(CAST(data AS TEXT),'$.deleting','$.Deleting') AS BLOB)
 WHERE id=? AND node_id=? AND NOT EXISTS(SELECT 1 FROM panel_instance_operations o WHERE o.instance_id=panel_instances.id
  AND o.node_id=panel_instances.node_id AND o.status NOT IN ('completed','failed') AND json_extract(CAST(o.data AS TEXT),'$.action')='delete')`, instance, node); err != nil {
				return err
			}
		}
		if err := endPortClaims(ctx, tx, node, instance, id, "failed"); err != nil || run == "" {
			return err
		}
		return releaseScheduleRun(ctx, tx, run, now)
	case "instance-power-batch":
		if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='failed',
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.message',?,'$.updatedAt',?) AS BLOB)
 WHERE id IN (SELECT json_extract(e.value,'$.OperationID') FROM panel_instance_power_batches b,json_each(CAST(b.data AS TEXT),'$.Entries') e WHERE b.id=?)
 AND json_extract(CAST(data AS TEXT),'$.PowerBatchID')=? AND status NOT IN ('completed','failed')`, taskReleaseMessage, at, id, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `UPDATE panel_instance_power_batches SET settled=1 WHERE id=?`, id)
		return err
	case "instance-delete-batch":
		// 与电源批次同模式：未终态的子删除操作标失败；没有其他存活删除操作的实例解除 deleting，
		// 批次收口。节点已派发的清理仍可能继续，原编号仅供核对，不重发。
		if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='failed',
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.message',?,'$.updatedAt',?) AS BLOB)
 WHERE id IN (SELECT json_extract(e.value,'$.operationId') FROM panel_instance_delete_batches b,json_each(CAST(b.data AS TEXT),'$.Entries') e WHERE b.id=?)
 AND json_extract(CAST(data AS TEXT),'$.DeleteBatchID')=? AND status NOT IN ('completed','failed')`, taskReleaseMessage, at, id, id); err != nil {
			return err
		}
		// 列表刷新可能把小写 deleting:true 整行写回为大写 Deleting:true；
		// 释放时两种大小写键都要清除，实例才能恢复可操作。
		if _, err := tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_remove(CAST(data AS TEXT),'$.deleting','$.Deleting') AS BLOB)
 WHERE id IN (SELECT json_extract(e.value,'$.instanceId') FROM panel_instance_delete_batches b,json_each(CAST(b.data AS TEXT),'$.Entries') e WHERE b.id=?)
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations o WHERE o.instance_id=panel_instances.id
  AND o.node_id=panel_instances.node_id AND o.status NOT IN ('completed','failed') AND json_extract(CAST(o.data AS TEXT),'$.action')='delete')`, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `UPDATE panel_instance_delete_batches SET settled=1 WHERE id=?`, id)
		return err
	case "steam", "minecraft":
		var node, instance string
		if err := tx.QueryRowContext(ctx, `UPDATE panel_steam_operations SET status='failed',mirrored_revision=revision+1,revision=revision+1,
 data=CAST(json_set(CAST(data AS TEXT),'$.phase','failed','$.error',?) AS BLOB) WHERE id=? RETURNING node_id,instance_id`, taskReleaseMessage, id).Scan(&node, &instance); err != nil {
			return err
		}
		return endPortClaims(ctx, tx, node, instance, id, "failed")
	case "minecraft-mod":
		_, err := tx.ExecContext(ctx, `UPDATE panel_minecraft_mod_operations SET status='failed',mirrored_revision=revision+1,revision=revision+1,
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.phase','','$.message',?,'$.TrackingEnded',json('true'),'$.canCancel',json('false')) AS BLOB) WHERE id=?`, taskReleaseMessage, id)
		return err
	case "schedule-run":
		return releaseScheduleRun(ctx, tx, id, now)
	}
	return ErrTaskReleaseUnsupported
}

func releaseScheduleRun(ctx context.Context, tx paneldb.Tx, id string, now time.Time) error {
	at := now.Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='failed',
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.message',?,'$.updatedAt',?) AS BLOB)
 WHERE instance_id=(SELECT instance_id FROM panel_instance_schedule_runs WHERE id=?) AND json_extract(CAST(data AS TEXT),'$.ScheduleRunID')=?
 AND status NOT IN ('completed','failed')`, taskReleaseMessage, at, id, id); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedule_runs SET status='failed',revision=revision+1,updated_sec=?,updated_nano=?,
 data=CAST(json_set(CAST(data AS TEXT),'$.status','failed','$.message',?,'$.finishedAt',?) AS BLOB) WHERE id=? AND `+scheduleRunLive,
		now.Unix(), now.Nanosecond(), taskReleaseMessage, at, id)
	return err
}
