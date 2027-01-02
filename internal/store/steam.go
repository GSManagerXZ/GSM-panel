package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

const steamSchema = `
CREATE TABLE IF NOT EXISTS panel_steam_operations (
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL, owner_id INTEGER NOT NULL,
 instance_id TEXT NOT NULL, directory_key TEXT NOT NULL, status TEXT NOT NULL,
 revision INTEGER NOT NULL, mirrored_revision INTEGER NOT NULL DEFAULT 0, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_steam_active_dirs ON panel_steam_operations(node_id,directory_key)
 WHERE status NOT IN ('succeeded','failed','cancelled');
CREATE INDEX IF NOT EXISTS panel_steam_instance ON panel_steam_operations(instance_id);
CREATE TRIGGER IF NOT EXISTS steam_detach BEFORE DELETE ON panel_nodes BEGIN
 UPDATE panel_steam_operations SET status='failed',revision=revision+1,
 data=CAST(json_set(CAST(data AS TEXT),'$.phase','failed','$.error','节点已解除登记，停止跟踪；远端结果未确认，请勿重发') AS BLOB)
 WHERE node_id=OLD.id AND status NOT IN ('succeeded','failed','cancelled');
END;
`

const steamActive = `status NOT IN ('succeeded','failed','cancelled')`

var (
	ErrSteamBusy             = errors.New("原操作或同目录操作尚未结束，请先核查原任务")
	ErrSteamNodeModeChanged  = errors.New("面板节点模式已变更，未开始下载；请刷新并确认网络后重试")
	ErrDeploymentNodeChanged = errors.New("目标节点登记已变化，未开始部署；请刷新并重新确认节点")
)

type SteamRow struct {
	ID, NodeID, InstanceID, DirectoryKey, Status string
	OwnerID, Revision, MirroredRevision          int64
	Data                                         []byte
	Registration                                 string // 非空时，事务内核实目标仍属原登记。
}

func scanSteam(row interface{ Scan(...any) error }) (r SteamRow, err error) {
	err = row.Scan(&r.ID, &r.NodeID, &r.OwnerID, &r.InstanceID, &r.DirectoryKey, &r.Status, &r.Revision, &r.Data, &r.MirroredRevision)
	return
}

const steamFields = `id,node_id,owner_id,instance_id,directory_key,status,revision,data`
const steamReadFields = steamFields + `,mirrored_revision`

func (s *Store) SteamOperation(ctx context.Context, id string) (SteamRow, error) {
	return scanSteam(s.db.QueryRowContext(ctx, `SELECT `+steamReadFields+` FROM panel_steam_operations WHERE id=?`, id))
}

func (s *Store) SteamCreating(ctx context.Context, node, id string) (bool, error) {
	var pending bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_steam_operations WHERE node_id=? AND instance_id=? AND `+steamActive+` AND json_extract(CAST(data AS TEXT),'$.action') IN ('install','minecraftInstall','minecraftBedrockInstall'))`, node, id).Scan(&pending)
	return pending, err
}

type DeployPortResult struct {
	Target      PortTarget
	Assignments []ports.Assignment
	Bindings    map[int]ports.Mask
}

// 只有持有原操作版本的一方可以写实例；失败时连同终态和端口发布一起回滚。
func (s *Store) FinishSteamGame(ctx context.Context, row SteamRow, provider, remote string, creation []byte, account, branch string, port *DeployPortResult) error {
	return s.sql.Write(ctx, "FinishSteamGame", func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_steam_operations SET status='succeeded',revision=revision+1,data=? WHERE id=? AND revision=? AND `+steamActive, row.Data, row.ID, row.Revision)
		if err := nodeChanged(res, err, ErrSteamBusy); err != nil {
			return err
		}
		if creation != nil {
			_, err = tx.ExecContext(ctx, `INSERT INTO panel_instances(id,node_id,provider,remote_id,data) VALUES(?,?,?,?,?)`, row.InstanceID, row.NodeID, provider, remote, creation)
		} else if branch != "" {
			res, err = tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.steamAccountId',?,'$.steamBranch',?) AS BLOB) WHERE id=? AND node_id=? AND provider=? AND remote_id=?`, account, branch, row.InstanceID, row.NodeID, provider, remote)
			err = nodeChanged(res, err, ErrSteamBusy)
		} else {
			res, err = tx.ExecContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.steamAccountId',?) AS BLOB) WHERE id=? AND node_id=? AND provider=? AND remote_id=?`, account, row.InstanceID, row.NodeID, provider, remote)
			err = nodeChanged(res, err, ErrSteamBusy)
		}
		if err != nil {
			return err
		}
		if port != nil {
			if err := checkPortPublication(ctx, tx, port.Target, port.Assignments); err != nil {
				return err
			}
			if err := publishPortClaims(ctx, tx, row.ID, port.Target, port.Assignments, port.Bindings); err != nil {
				return err
			}
		}
		return nil
	})
}

// FinishTemplateDeployment 在同一个短事务里结束原部署回执并登记实例模板。
// 只接受未终态、版本一致且未登记实例身份的部署操作；节点登记已变化或模板编号已被占用时整体回滚，
// 调用方只能按原回执核对，不能重发下载。
func (s *Store) FinishTemplateDeployment(ctx context.Context, row SteamRow, template InstanceTemplateRow) error {
	if template.NodeID != row.NodeID {
		return ErrDeploymentNodeChanged
	}
	return s.sql.Write(ctx, "FinishTemplateDeployment", func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_steam_operations SET status='succeeded',revision=revision+1,data=? WHERE id=? AND node_id=? AND instance_id='' AND revision=? AND `+steamActive, row.Data, row.ID, row.NodeID, row.Revision)
		if err := nodeChanged(res, err, ErrSteamBusy); err != nil {
			return err
		}
		var registration string
		err = tx.QueryRowContext(ctx, `SELECT registration FROM panel_node_registrations WHERE node_id=?`, template.NodeID).Scan(&registration)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDeploymentNodeChanged
		}
		if err != nil {
			return err
		}
		if registration != template.Registration {
			return ErrDeploymentNodeChanged
		}
		return insertInstanceTemplate(ctx, tx, template)
	})
}

func (s *Store) InsertSteamOperation(ctx context.Context, row SteamRow, legacySteamcmd *string, defaultPanelMode string) error {
	return s.sql.Write(ctx, "InsertSteamOperation", func(tx paneldb.Tx) error {
		return insertSteamOperation(ctx, tx, &row, legacySteamcmd, defaultPanelMode, nil)
	})
}

// ReserveSteamPorts 把目录认领、操作和端口预留写入同一短事务。prepare 只计算内存数据。
func (s *Store) ReserveSteamPorts(ctx context.Context, row *SteamRow, target PortTarget, prepare func(PortSnapshot) ([]byte, []ports.Assignment, error)) error {
	return s.sql.Write(ctx, "ReserveSteamPorts", func(tx paneldb.Tx) error {
		return insertSteamOperation(ctx, tx, row, nil, "", func() error {
			snapshot, err := portSnapshot(ctx, tx, row.NodeID)
			if err != nil {
				return err
			}
			data, desired, err := prepare(snapshot)
			if err != nil {
				return err
			}
			row.Data = data
			return reservePortClaims(ctx, tx, target, row.ID, desired)
		})
	})
}

func insertSteamOperation(ctx context.Context, tx paneldb.Tx, row *SteamRow, legacySteamcmd *string, defaultPanelMode string, prepare func() error) error {
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_steam_operations WHERE id=?)`, row.ID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return ErrSteamBusy
	}
	if defaultPanelMode != "" {
		current, _, err := readPanelNodeMode(ctx, tx)
		if err != nil {
			return err
		}
		if current.Mode != defaultPanelMode {
			return ErrSteamNodeModeChanged
		}
	}
	var maintenance bool
	var currentDirectory, registration string
	if err := tx.QueryRowContext(ctx, `SELECT maintenance,COALESCE((SELECT directory FROM panel_node_steamcmd WHERE node_id=panel_nodes.id),''),COALESCE((SELECT registration FROM panel_node_registrations WHERE node_id=panel_nodes.id),'') FROM panel_nodes WHERE id=?`, row.NodeID).Scan(&maintenance, &currentDirectory, &registration); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNodeNotFound
		}
		return err
	}
	if maintenance {
		return ErrNodeMaintenance
	}
	if row.Registration != "" && row.Registration != registration {
		return ErrDeploymentNodeChanged
	}
	var busyAccount bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_steam_operations WHERE node_id=? AND `+steamActive+` AND (
 (json_extract(CAST(? AS TEXT),'$.accountId')=json_extract(CAST(data AS TEXT),'$.accountId') AND (json_extract(CAST(? AS TEXT),'$.action') IN ('auth','deleteAccount') OR json_extract(CAST(data AS TEXT),'$.action') IN ('auth','deleteAccount')))
 OR (json_extract(CAST(? AS TEXT),'$.action')='probe' AND json_extract(CAST(data AS TEXT),'$.action')='probe')
 ))`, row.NodeID, row.Data, row.Data, row.Data).Scan(&busyAccount); err != nil {
		return err
	}
	if busyAccount {
		return ErrSteamBusy
	}
	// 这里只核对曾传给节点的旧路径；插件自己的生效配置由节点任务验证。
	if legacySteamcmd != nil && *legacySteamcmd != currentDirectory {
		return ErrSteamBusy
	}
	if row.InstanceID != "" {
		var busy bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed')) OR EXISTS(SELECT 1 FROM panel_steam_operations WHERE instance_id=? AND `+steamActive+`)`, row.InstanceID, row.InstanceID).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return ErrSteamBusy
		}
	}
	if row.DirectoryKey != "" {
		keys, err := tx.QueryContext(ctx, `SELECT directory_key FROM panel_steam_operations WHERE node_id=? AND directory_key<>'' AND `+steamActive, row.NodeID)
		if err != nil {
			return err
		}
		defer keys.Close()
		for keys.Next() {
			var key string
			if err := keys.Scan(&key); err != nil {
				return err
			}
			if SteamDirectoriesOverlap(key, row.DirectoryKey) {
				return ErrSteamBusy
			}
		}
		if err := keys.Err(); err != nil {
			return err
		}
		if err := keys.Close(); err != nil {
			return err
		}
	}
	if prepare != nil {
		if err := prepare(); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO panel_steam_operations (`+steamFields+`) VALUES (?,?,?,?,?,?,1,?)`, row.ID, row.NodeID, row.OwnerID, row.InstanceID, row.DirectoryKey, row.Status, row.Data)
	return err
}

func SteamDirectoriesOverlap(a, b string) bool {
	return a != "" && b != "" && (a == b || strings.HasPrefix(a, strings.TrimRight(b, "/")+"/") || strings.HasPrefix(b, strings.TrimRight(a, "/")+"/"))
}

func (s *Store) UpdateSteamOperation(ctx context.Context, row SteamRow) (bool, error) {
	update := `UPDATE panel_steam_operations SET status=?,data=?,revision=revision+1 WHERE id=? AND revision=? AND ` + steamActive
	args := []any{row.Status, row.Data, row.ID, row.Revision}
	if row.InstanceID == "" || row.Status != "failed" && row.Status != "cancelled" && row.Status != "needsReview" {
		result, err := s.sql.Exec(ctx, "UpdateSteamOperation", update, args...)
		if err != nil {
			return false, err
		}
		n, err := result.RowsAffected()
		return n == 1, err
	}
	updated := false
	err := s.sql.Write(ctx, "UpdateSteamOperation", func(tx paneldb.Tx) error {
		result, err := tx.ExecContext(ctx, update, args...)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return nil
		}
		if err := endPortClaims(ctx, tx, row.NodeID, row.InstanceID, row.ID, row.Status); err != nil {
			return err
		}
		updated = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return updated, nil
}

func (s *Store) DueSteamOperations(ctx context.Context) ([]SteamRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+steamReadFields+` FROM panel_steam_operations WHERE `+steamActive+` OR mirrored_revision<>revision ORDER BY rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []SteamRow
	for rows.Next() {
		row, err := scanSteam(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func (s *Store) SyncSteamTask(ctx context.Context, row SteamRow, update ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, update, func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_steam_operations SET mirrored_revision=? WHERE id=? AND revision=? AND owner_id=?`, row.Revision, row.ID, row.Revision, update.OwnerID)
		return nodeChanged(res, err, ErrSteamBusy)
	})
	return err
}

func (s *Store) SteamInstanceStatus(ctx context.Context, id string) (string, string, error) {
	var status, message string
	err := s.db.QueryRowContext(ctx, `SELECT status,COALESCE(json_extract(CAST(data AS TEXT),'$.error'),'') FROM panel_steam_operations WHERE instance_id=? ORDER BY (`+steamActive+`) DESC,rowid DESC LIMIT 1`, id).Scan(&status, &message)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return status, message, err
}

func (s *Store) SteamDirectoryBusy(ctx context.Context, node, key, skip string) (bool, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT directory_key FROM panel_steam_operations WHERE node_id=? AND id<>? AND directory_key<>'' AND `+steamActive, node, skip)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var current string
		if err := rows.Scan(&current); err != nil {
			return false, err
		}
		if SteamDirectoriesOverlap(key, current) {
			return true, nil
		}
	}
	return false, rows.Err()
}
