package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

const nodeSchema = `
CREATE TABLE IF NOT EXISTS panel_nodes (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL,
 endpoint TEXT NOT NULL,
 token TEXT NOT NULL,
 fingerprint TEXT NOT NULL DEFAULT '',
 maintenance INTEGER NOT NULL DEFAULT 0 CHECK (maintenance IN (0, 1)),
 last_seen_ns INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS panel_node_file_transfer (
 node_id TEXT PRIMARY KEY REFERENCES panel_nodes(id) ON DELETE CASCADE,
 proxy_enabled INTEGER NOT NULL CHECK (proxy_enabled IN (0,1)),
 panel_download_limit_kibps INTEGER NOT NULL CHECK(typeof(panel_download_limit_kibps)='integer' AND panel_download_limit_kibps BETWEEN 0 AND 2147483647)
);
CREATE TABLE IF NOT EXISTS panel_node_steamcmd (
 node_id TEXT PRIMARY KEY REFERENCES panel_nodes(id) ON DELETE CASCADE,
 directory TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_node_mode (
 id INTEGER PRIMARY KEY CHECK(id=1),
 multi INTEGER NOT NULL CHECK(multi IN (0,1)),
 local_node_id TEXT REFERENCES panel_nodes(id) ON DELETE SET NULL
);
INSERT OR IGNORE INTO panel_node_mode(id,multi) VALUES(1,0);
UPDATE panel_node_mode SET multi=1 WHERE id=1 AND multi=0 AND (SELECT COUNT(*) FROM panel_nodes)>1;`

var (
	ErrNodeNotFound    = errors.New("节点未登记")
	ErrNodeMaintenance = errors.New("本面板已将节点维护下线；请先恢复连接")
	ErrNodeExists      = errors.New("该节点已经登记")
)

type Node struct {
	ID                      string     `json:"id"`
	Name                    string     `json:"name"`
	Endpoint                string     `json:"endpoint"`
	DisplayHost             string     `json:"displayHost,omitempty"`
	Token                   string     `json:"-"`
	Fingerprint             string     `json:"fingerprint,omitempty"`
	Maintenance             bool       `json:"-"`
	LastSeenAt              *time.Time `json:"lastSeenAt,omitempty"`
	SteamCMDDirectory       string     `json:"steamcmdDirectory,omitempty"`
	Registration            string     `json:"-"`
	fileProxyOverride       sql.NullBool
	PanelDownloadLimitKiBps int64 `json:"-"`
}

const nodeFields = `id, name, endpoint, token, fingerprint, maintenance, last_seen_ns, COALESCE((SELECT directory FROM panel_node_steamcmd WHERE node_id=panel_nodes.id),''), (SELECT registration FROM panel_node_registrations WHERE node_id=panel_nodes.id), (SELECT proxy_enabled FROM panel_node_file_transfer WHERE node_id=panel_nodes.id), COALESCE((SELECT panel_download_limit_kibps FROM panel_node_file_transfer WHERE node_id=panel_nodes.id),0), COALESCE((SELECT json_extract(CAST(data AS TEXT),'$.displayHost') FROM panel_node_port_pools WHERE node_id=panel_nodes.id),'')`

func scanNode(row interface{ Scan(...any) error }) (n Node, err error) {
	var seen int64
	err = row.Scan(&n.ID, &n.Name, &n.Endpoint, &n.Token, &n.Fingerprint, &n.Maintenance, &seen, &n.SteamCMDDirectory, &n.Registration, &n.fileProxyOverride, &n.PanelDownloadLimitKiBps, &n.DisplayHost)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNodeNotFound
	}
	if seen > 0 {
		t := time.Unix(0, seen).UTC()
		n.LastSeenAt = &t
	}
	return
}

func (s *Store) Nodes(ctx context.Context) ([]Node, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+nodeFields+` FROM panel_nodes ORDER BY name,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	nodes := []Node{}
	for rows.Next() {
		n, err := scanNode(rows)
		if err != nil {
			return nil, err
		}
		nodes = append(nodes, n)
	}
	return nodes, rows.Err()
}

func (s *Store) Node(ctx context.Context, id string) (Node, error) {
	return scanNode(s.db.QueryRowContext(ctx, `SELECT `+nodeFields+` FROM panel_nodes WHERE id=?`, id))
}

func (s *Store) AddNode(ctx context.Context, n Node, seen time.Time) error {
	_, err := s.RegisterNode(ctx, n, seen, false)
	return err
}

// verifiedLocal 仅由已通过身份核对的本机安装路径传入。
func (s *Store) RegisterNode(ctx context.Context, n Node, seen time.Time, verifiedLocal bool) (switchedToMulti bool, err error) {
	err = s.sql.Write(ctx, "RegisterNode", func(tx paneldb.Tx) error {
		r, err := tx.ExecContext(ctx, `INSERT INTO panel_nodes(id,name,endpoint,token,fingerprint,last_seen_ns) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, n.ID, n.Name, n.Endpoint, n.Token, n.Fingerprint, seen.UnixNano())
		if err := nodeChanged(r, err, ErrNodeExists); err != nil {
			return err
		}
		if n.DisplayHost != "" {
			if err := writeNodeDisplayHost(ctx, tx, n.ID, n.DisplayHost); err != nil {
				return err
			}
		}
		if verifiedLocal {
			if _, err := tx.ExecContext(ctx, `UPDATE panel_node_mode SET local_node_id=? WHERE id=1`, n.ID); err != nil {
				return err
			}
		}
		r, err = tx.ExecContext(ctx, `UPDATE panel_node_mode SET multi=1 WHERE id=1 AND multi=0 AND (SELECT COUNT(*) FROM panel_nodes)>1`)
		if err != nil {
			return err
		}
		changed, err := r.RowsAffected()
		if err != nil {
			return err
		}
		switchedToMulti = changed > 0
		return nil
	})
	if err != nil {
		return false, err
	}
	return switchedToMulti, nil
}

func (s *Store) UpdateNode(ctx context.Context, n Node) error {
	return s.UpdateNodeAccess(ctx, n, false)
}

func (s *Store) UpdateNodeAccess(ctx context.Context, n Node, setDisplayHost bool) error {
	return s.sql.Write(ctx, "UpdateNode", func(tx paneldb.Tx) error {
		r, err := tx.ExecContext(ctx, `UPDATE panel_nodes SET name=?,endpoint=?,token=?,fingerprint=? WHERE id=?`, n.Name, n.Endpoint, n.Token, n.Fingerprint, n.ID)
		if err := nodeChanged(r, err, ErrNodeNotFound); err != nil {
			return err
		}
		if setDisplayHost {
			if err := writeNodeDisplayHost(ctx, tx, n.ID, n.DisplayHost); err != nil {
				return err
			}
		}
		if n.SteamCMDDirectory == "" {
			_, err = tx.ExecContext(ctx, `DELETE FROM panel_node_steamcmd WHERE node_id=?`, n.ID)
		} else {
			_, err = tx.ExecContext(ctx, `INSERT INTO panel_node_steamcmd(node_id,directory) VALUES(?,?) ON CONFLICT(node_id) DO UPDATE SET directory=excluded.directory`, n.ID, n.SteamCMDDirectory)
		}
		return err
	})
}

// 使用原有端口池记录，避免迁移或让旧客户端与接入表单产生两份地址。
func writeNodeDisplayHost(ctx context.Context, tx paneldb.Tx, id, host string) error {
	pool := ports.Pool{TCP: []ports.Range{}, UDP: []ports.Range{}}
	var data []byte
	err := tx.QueryRowContext(ctx, `SELECT data FROM panel_node_port_pools WHERE node_id=?`, id).Scan(&data)
	if err == nil {
		if err = json.Unmarshal(data, &pool); err != nil {
			return err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if pool.DisplayHost == host {
		return nil
	}
	pool.DisplayHost, pool.Version = host, pool.Version+1
	return writePortPool(ctx, tx, id, pool)
}

func (s *Store) SetNodeMaintenance(ctx context.Context, id string, maintenance bool) error {
	r, err := s.sql.Exec(ctx, "SetNodeMaintenance", `UPDATE panel_nodes SET maintenance=? WHERE id=?`, maintenance, id)
	return nodeChanged(r, err, ErrNodeNotFound)
}

func (s *Store) ObserveNode(ctx context.Context, id string, at time.Time) error {
	_, err := s.sql.Exec(ctx, "ObserveNode", `UPDATE panel_nodes SET last_seen_ns=? WHERE id=?`, at.UnixNano(), id)
	return err
}

func (s *Store) RemoveNode(ctx context.Context, id string) error {
	return s.sql.Write(ctx, "RemoveNode", func(tx paneldb.Tx) error {
		// 仅解除本地管理。保留原操作及任务编号，不将停止跟踪当作远端已结束。
		const detached = "节点已从本面板移除，停止跟踪；未核实远端结果"
		// 旧回执不一定是 JSON，解除登记仍应停止其跟踪，不能因解析异常留下节点关联。
		const crossClone = `CASE WHEN json_valid(CAST(data AS TEXT)) THEN json_extract(CAST(data AS TEXT),'$.action')='clone' AND node_id<>json_extract(CAST(data AS TEXT),'$.NodeID') ELSE 0 END`
		const crossCloneOnNode = crossClone + ` AND (node_id=? OR json_extract(CAST(data AS TEXT),'$.NodeID')=?)`
		if _, err := tx.ExecContext(ctx, `UPDATE panel_port_claims SET status='needsReview' WHERE status='reserved' AND operation_id IN
 (SELECT id FROM panel_instance_operations WHERE status NOT IN ('completed','failed') AND `+crossCloneOnNode+`)`, id, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='needsReview',
 data=CAST(json_set(CAST(data AS TEXT),'$.status','needsReview','$.Frozen',json('true'),'$.message',?,'$.updatedAt',?) AS BLOB)
 WHERE status NOT IN ('completed','failed') AND `+crossCloneOnNode, detached, time.Now().UTC().Format(time.RFC3339Nano), id, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='failed',
 data=CASE WHEN json_valid(CAST(data AS TEXT)) THEN CAST(json_set(CAST(data AS TEXT), '$.status', 'failed', '$.message', ?, '$.updatedAt', ?) AS BLOB) ELSE data END
 WHERE node_id=? AND status NOT IN ('completed','failed') AND NOT coalesce((`+crossClone+`),0)`, detached, time.Now().UTC().Format(time.RFC3339Nano), id); err != nil {
			return err
		}
		// 本次解除登记只记 removeNode，不以原升级发起人的身份记录远端结果。
		if _, err := tx.ExecContext(ctx, `UPDATE panel_node_upgrade_targets SET
 status=CASE WHEN apply_key='' THEN 'notSubmitted' ELSE 'failed' END,
 message=CASE WHEN apply_key='' THEN '节点已从本面板移除，未提交应用' ELSE ? END,
 revision=revision+1, terminal_audited=1 WHERE node_id=? AND `+activeNodeUpgrade, detached, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_port_claims SET status='needsReview' WHERE node_id=?`, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_docker_port_bindings SET instance_id='' WHERE node_id=?`, id); err != nil {
			return err
		}
		if err := detachInstanceSchedules(ctx, tx, true, id, time.Now()); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM panel_instances WHERE node_id=?`, id); err != nil {
			return err
		}
		r, err := tx.ExecContext(ctx, `DELETE FROM panel_nodes WHERE id=?`, id)
		return nodeChanged(r, err, ErrNodeNotFound)
	})
}

func nodeChanged(r sql.Result, err, missing error) error {
	if err != nil {
		return err
	}
	if n, err := r.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return missing
	}
	return nil
}

func (s *Store) ActiveAdmin(id int64) (bool, error) {
	var active bool
	err := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u LEFT JOIN user_login_state st ON u.id=st.user_id
 WHERE u.id=? AND u.role='admin' AND st.locked_password_hash IS NULL)`, id).Scan(&active)
	return active, err
}
