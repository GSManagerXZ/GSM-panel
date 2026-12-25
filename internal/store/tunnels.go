package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const tunnelSchema = `
CREATE TABLE IF NOT EXISTS tunnel_operations (
 id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, node_id TEXT NOT NULL,
 owner_id INTEGER NOT NULL, registration TEXT NOT NULL, fingerprint TEXT NOT NULL,
 settled INTEGER NOT NULL DEFAULT 0, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS tunnel_operations_pending ON tunnel_operations(settled) WHERE settled=0;
CREATE TABLE IF NOT EXISTS tunnel_bindings (
 id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, node_id TEXT NOT NULL,
 registration TEXT NOT NULL, guarded INTEGER NOT NULL, lock_op TEXT NOT NULL,
 data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS tunnel_bindings_instance ON tunnel_bindings(instance_id);
CREATE INDEX IF NOT EXISTS tunnel_bindings_node ON tunnel_bindings(node_id);
CREATE TABLE IF NOT EXISTS tunnel_public_targets (
 node_id TEXT NOT NULL, registration TEXT NOT NULL, provider_id TEXT NOT NULL,
 target_id TEXT NOT NULL, revision TEXT NOT NULL, host TEXT NOT NULL,
 PRIMARY KEY (node_id,registration,provider_id,target_id,revision)
);
`

var ErrTunnelConflict = errors.New("穿透配置或原操作已变化；请刷新并按原编号核对")

type TunnelOperation struct {
	ID, InstanceID, NodeID, Registration, Fingerprint string
	OwnerID                                           int64
	Settled                                           bool
	Data                                              []byte
}

type TunnelBinding struct {
	ID, InstanceID, NodeID, Registration, LockOp string
	Guarded                                      bool
	Data                                         []byte
}

// RememberTunnelHost 只保存管理员提交并由节点配置回执绑定的主机，不保存上游凭据。
func (s *Store) RememberTunnelHost(ctx context.Context, n Node, provider, target, revision, host string) error {
	_, err := s.sql.Exec(ctx, "RememberTunnelHost", `INSERT INTO tunnel_public_targets (node_id,registration,provider_id,target_id,revision,host) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`, n.ID, n.Registration, provider, target, revision, host)
	return err
}

func (s *Store) TunnelPublicHost(ctx context.Context, node, registration, provider, target, revision string) (host string, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT host FROM tunnel_public_targets WHERE node_id=? AND registration=? AND provider_id=? AND target_id=? AND revision=?`, node, registration, provider, target, revision).Scan(&host)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return
}

func (s *Store) TunnelOperation(ctx context.Context, id string) (r TunnelOperation, err error) {
	r.ID = id
	err = s.db.QueryRowContext(ctx, `SELECT instance_id,node_id,registration,owner_id,fingerprint,settled,data FROM tunnel_operations WHERE id=?`, id).
		Scan(&r.InstanceID, &r.NodeID, &r.Registration, &r.OwnerID, &r.Fingerprint, &r.Settled, &r.Data)
	return
}

func (s *Store) PendingTunnelOperations(ctx context.Context, after int64) ([]string, int64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT rowid,id FROM tunnel_operations WHERE settled=0 AND rowid>? ORDER BY rowid LIMIT 32`, after)
	if err != nil {
		return nil, after, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&after, &id); err != nil {
			return nil, after, err
		}
		ids = append(ids, id)
	}
	if len(ids) < 32 {
		after = 0
	}
	return ids, after, rows.Err()
}

const tunnelBindingColumns = `id,instance_id,node_id,registration,lock_op,guarded,data`

func scanTunnelBinding(r interface{ Scan(...any) error }) (b TunnelBinding, err error) {
	err = r.Scan(&b.ID, &b.InstanceID, &b.NodeID, &b.Registration, &b.LockOp, &b.Guarded, &b.Data)
	return
}

func (s *Store) TunnelBinding(ctx context.Context, id string) (TunnelBinding, error) {
	return scanTunnelBinding(s.db.QueryRowContext(ctx, `SELECT `+tunnelBindingColumns+` FROM tunnel_bindings WHERE id=?`, id))
}

func (s *Store) TunnelBindings(ctx context.Context, instance string) ([]TunnelBinding, error) {
	query := `SELECT ` + tunnelBindingColumns + ` FROM tunnel_bindings`
	var args []any
	if instance != "" {
		query += ` WHERE instance_id=?`
		args = append(args, instance)
	}
	rows, err := s.db.QueryContext(ctx, query+` ORDER BY rowid`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TunnelBinding
	for rows.Next() {
		b, err := scanTunnelBinding(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) HasGuardedTunnels(ctx context.Context, instance string) (bool, error) {
	var guarded bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tunnel_bindings WHERE instance_id=? AND guarded=1)`, instance).Scan(&guarded)
	return guarded, err
}

// BeginTunnelOperation 在取得写锁后一次性登记原编号、节点身份和各行占用；提交以后才可调用节点。
func (s *Store) BeginTunnelOperation(ctx context.Context, op TunnelOperation, create []TunnelBinding, manage string, enable bool) (bool, error) {
	created := false
	err := s.sql.Write(ctx, "BeginTunnelOperation", func(tx paneldb.Tx) error {
		var fingerprint, registration string
		var owner int64
		err := tx.QueryRowContext(ctx, `SELECT fingerprint,registration,owner_id FROM tunnel_operations WHERE id=?`, op.ID).Scan(&fingerprint, &registration, &owner)
		if err == nil {
			if fingerprint != op.Fingerprint || registration != op.Registration || owner != op.OwnerID {
				return ErrTunnelConflict
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err = tx.QueryRowContext(ctx, `SELECT registration FROM panel_node_registrations WHERE node_id=?`, op.NodeID).Scan(&registration); errors.Is(err, sql.ErrNoRows) || err == nil && registration != op.Registration {
			return ErrTunnelConflict
		} else if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO tunnel_operations(id,instance_id,node_id,owner_id,registration,fingerprint,data) VALUES(?,?,?,?,?,?,?)`, op.ID, op.InstanceID, op.NodeID, op.OwnerID, op.Registration, op.Fingerprint, op.Data); err != nil {
			return err
		}
		for _, b := range create {
			if _, err = tx.ExecContext(ctx, `INSERT INTO tunnel_bindings (`+tunnelBindingColumns+`) VALUES(?,?,?,?,?,1,?)`, b.ID, op.InstanceID, op.NodeID, op.Registration, op.ID, b.Data); err != nil {
				return err
			}
		}
		if manage != "" {
			r, err := tx.ExecContext(ctx, `UPDATE tunnel_bindings SET lock_op=?,guarded=(guarded OR ?) WHERE id=? AND instance_id=? AND node_id=? AND registration=? AND lock_op=''`, op.ID, enable, manage, op.InstanceID, op.NodeID, op.Registration)
			if err != nil {
				return err
			}
			if n, err := r.RowsAffected(); err != nil || n != 1 {
				return ErrTunnelConflict
			}
		}
		created = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return created, nil
}

type TunnelBindingChange struct {
	ID              string
	Guarded, Remove bool
}

// SaveTunnelOperation 防止慢对账覆盖较新的回执；只释放仍归该次操作所有的隧道。
func (s *Store) SaveTunnelOperation(ctx context.Context, prior TunnelOperation, data []byte, settled bool, changes []TunnelBindingChange) (bool, error) {
	saved := false
	err := s.sql.Write(ctx, "SaveTunnelOperation", func(tx paneldb.Tx) error {
		r, err := tx.ExecContext(ctx, `UPDATE tunnel_operations SET data=?,settled=? WHERE id=? AND data=? AND settled=0`, data, settled, prior.ID, prior.Data)
		if err != nil {
			return err
		}
		n, err := r.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return nil
		}
		for _, b := range changes {
			if b.Remove {
				_, err = tx.ExecContext(ctx, `DELETE FROM tunnel_bindings WHERE id=? AND lock_op=?`, b.ID, prior.ID)
			} else {
				_, err = tx.ExecContext(ctx, `UPDATE tunnel_bindings SET guarded=?,lock_op='' WHERE id=? AND lock_op=?`, b.Guarded, b.ID, prior.ID)
			}
			if err != nil {
				return err
			}
		}
		saved = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return saved, nil
}
