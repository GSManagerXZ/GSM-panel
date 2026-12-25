package store

import (
	"context"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const environmentSchema = `
CREATE TABLE IF NOT EXISTS panel_environment_ops (
 id TEXT PRIMARY KEY,
 node_id TEXT NOT NULL,
 registration TEXT NOT NULL,
 target TEXT NOT NULL,
 owner_id INTEGER NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1,
 next_ns INTEGER NOT NULL,
 terminal INTEGER NOT NULL DEFAULT 0,
 mirrored INTEGER NOT NULL DEFAULT 0,
 data BLOB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS environment_active_target ON panel_environment_ops(registration,target) WHERE terminal=0;
CREATE INDEX IF NOT EXISTS environment_due ON panel_environment_ops(next_ns) WHERE terminal=0 OR mirrored=0;
CREATE INDEX IF NOT EXISTS environment_history ON panel_environment_ops(registration,terminal);
`

var ErrEnvironmentClaim = errors.New("相同请求号或目标已有环境操作，请刷新并核对原操作")

type EnvironmentOperation struct {
	ID, NodeID, Registration, Target string
	OwnerID, Revision                int64
	Terminal                         bool
	Data                             []byte
}

const environmentColumns = `id,node_id,registration,target,owner_id,revision,terminal,data`

func scanEnvironment(row interface{ Scan(...any) error }) (op EnvironmentOperation, err error) {
	err = row.Scan(&op.ID, &op.NodeID, &op.Registration, &op.Target, &op.OwnerID, &op.Revision, &op.Terminal, &op.Data)
	return
}

func (s *Store) EnvironmentOperation(ctx context.Context, id string) (EnvironmentOperation, error) {
	return scanEnvironment(s.db.QueryRowContext(ctx, `SELECT `+environmentColumns+` FROM panel_environment_ops WHERE id=?`, id))
}

func (s *Store) OwnedCurrentEnvironmentOperation(ctx context.Context, nodeID, id string, ownerID int64) (EnvironmentOperation, error) {
	return scanEnvironment(s.db.QueryRowContext(ctx, `SELECT `+environmentColumns+` FROM panel_environment_ops
	 WHERE id=? AND node_id=? AND owner_id=? AND EXISTS(SELECT 1 FROM panel_node_registrations r
	  WHERE r.node_id=panel_environment_ops.node_id AND r.registration=panel_environment_ops.registration)`, id, nodeID, ownerID))
}

func (s *Store) ClaimEnvironment(ctx context.Context, op EnvironmentOperation, next time.Time) error {
	// 检查当前登记及写入唯一占用在同一个 SQLite 写语句完成。
	r, err := s.sql.Exec(ctx, "ClaimEnvironment", `INSERT INTO panel_environment_ops(id,node_id,registration,target,owner_id,next_ns,data)
 SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)
 ON CONFLICT DO NOTHING`, op.ID, op.NodeID, op.Registration, op.Target, op.OwnerID, next.UnixNano(), op.Data, op.NodeID, op.Registration)
	return nodeChanged(r, err, ErrEnvironmentClaim)
}

func (s *Store) UpdateEnvironment(ctx context.Context, op EnvironmentOperation, next time.Time) error {
	r, err := s.sql.Exec(ctx, "UpdateEnvironment", `UPDATE panel_environment_ops SET data=?,terminal=?,next_ns=?,revision=revision+1,mirrored=0 WHERE id=? AND revision=? AND terminal=0`, op.Data, op.Terminal, next.UnixNano(), op.ID, op.Revision)
	return nodeChanged(r, err, ErrEnvironmentClaim)
}

func (s *Store) SyncEnvironmentTask(ctx context.Context, op EnvironmentOperation, update ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, update, func(tx paneldb.Tx) error {
		var revision int64
		if err := tx.QueryRowContext(ctx, `SELECT revision FROM panel_environment_ops WHERE id=?`, op.ID).Scan(&revision); err != nil {
			return err
		}
		if revision != op.Revision {
			return ErrEnvironmentClaim
		}
		return nil
	})
	return err
}

func (s *Store) MarkEnvironmentMirrored(ctx context.Context, op EnvironmentOperation, next time.Time) error {
	_, err := s.sql.Exec(ctx, "MarkEnvironmentMirrored", `UPDATE panel_environment_ops SET mirrored=1,next_ns=? WHERE id=? AND revision=?`, next.UnixNano(), op.ID, op.Revision)
	return err
}

func (s *Store) DueEnvironments(ctx context.Context, now time.Time) ([]EnvironmentOperation, error) {
	return s.environmentRows(ctx, `WHERE (terminal=0 OR mirrored=0) AND next_ns<=? ORDER BY next_ns LIMIT 24`, now.UnixNano())
}

func (s *Store) NodeEnvironmentOperations(ctx context.Context, registration string) ([]EnvironmentOperation, error) {
	return s.environmentRows(ctx, `WHERE registration=? AND (terminal=0 OR rowid IN (SELECT rowid FROM panel_environment_ops WHERE registration=? AND terminal=1 ORDER BY rowid DESC LIMIT 25)) ORDER BY terminal,rowid DESC`, registration, registration)
}

func (s *Store) LastEnvironmentImage(ctx context.Context, registration, target string) (EnvironmentOperation, error) {
	// success 只在 Engine 终态校验后置位；节点重登不会读取旧回执。
	return scanEnvironment(s.db.QueryRowContext(ctx, `SELECT `+environmentColumns+` FROM panel_environment_ops WHERE registration=? AND target=? AND terminal=1 AND json_extract(CAST(data AS TEXT),'$.phase')='succeeded' ORDER BY rowid DESC LIMIT 1`, registration, target))
}

func (s *Store) environmentRows(ctx context.Context, query string, args ...any) ([]EnvironmentOperation, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+environmentColumns+` FROM panel_environment_ops `+query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EnvironmentOperation{}
	for rows.Next() {
		r, err := scanEnvironment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
