package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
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
);`

var (
	ErrNodeNotFound    = errors.New("节点未登记")
	ErrNodeMaintenance = errors.New("本面板已将节点维护下线；请先恢复连接")
	ErrNodeBusy        = errors.New("节点仍有实例、未核实的实例操作或未对账的升级，请先处理原记录")
	ErrNodeExists      = errors.New("该节点已经登记")
)

type Node struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Endpoint    string     `json:"endpoint"`
	Token       string     `json:"-"`
	Fingerprint string     `json:"fingerprint,omitempty"`
	Maintenance bool       `json:"-"`
	LastSeenAt  *time.Time `json:"lastSeenAt,omitempty"`
}

const nodeFields = `id, name, endpoint, token, fingerprint, maintenance, last_seen_ns`

func scanNode(row interface{ Scan(...any) error }) (n Node, err error) {
	var seen int64
	err = row.Scan(&n.ID, &n.Name, &n.Endpoint, &n.Token, &n.Fingerprint, &n.Maintenance, &seen)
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
	r, err := s.db.ExecContext(ctx, `INSERT INTO panel_nodes(id,name,endpoint,token,fingerprint,last_seen_ns) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`, n.ID, n.Name, n.Endpoint, n.Token, n.Fingerprint, seen.UnixNano())
	return nodeChanged(r, err, ErrNodeExists)
}

func (s *Store) UpdateNode(ctx context.Context, n Node) error {
	r, err := s.db.ExecContext(ctx, `UPDATE panel_nodes SET name=?,endpoint=?,token=?,fingerprint=? WHERE id=?`, n.Name, n.Endpoint, n.Token, n.Fingerprint, n.ID)
	return nodeChanged(r, err, ErrNodeNotFound)
}

func (s *Store) SetNodeMaintenance(ctx context.Context, id string, maintenance bool) error {
	r, err := s.db.ExecContext(ctx, `UPDATE panel_nodes SET maintenance=? WHERE id=?`, maintenance, id)
	return nodeChanged(r, err, ErrNodeNotFound)
}

func (s *Store) ObserveNode(ctx context.Context, id string, at time.Time) error {
	_, err := s.db.ExecContext(ctx, `UPDATE panel_nodes SET last_seen_ns=? WHERE id=?`, at.UnixNano(), id)
	return err
}

func (s *Store) RemoveNode(ctx context.Context, id string) error {
	r, err := s.db.ExecContext(ctx, `DELETE FROM panel_nodes WHERE id=? AND NOT EXISTS(SELECT 1 FROM panel_node_upgrade_targets WHERE node_id=panel_nodes.id AND status IN ('pending','uploading','preparing','applying','needsReview'))
 AND NOT EXISTS(SELECT 1 FROM panel_instances WHERE node_id=panel_nodes.id)
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE node_id=panel_nodes.id AND status NOT IN ('completed','failed'))`, id)
	if err := nodeChanged(r, err, ErrNodeBusy); err != nil {
		return err
	}
	return nil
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
