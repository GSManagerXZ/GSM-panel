package store

import (
	"context"
	"database/sql"
	"time"
)

func (s *Store) AddInstanceFileReceipt(ctx context.Context, id string, expires time.Time, renewAt *time.Time, data []byte) (bool, error) {
	r, err := s.db.ExecContext(ctx, `INSERT INTO panel_instance_file_receipts(id,expires_at,renew_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING`, id, expires.Unix(), fileRenewAt(renewAt), data)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	return n == 1, err
}

func (s *Store) InstanceFileReceipt(ctx context.Context, id string, now time.Time) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_file_receipts WHERE id=? AND expires_at>?`, id, now.Unix()).Scan(&b)
	return
}

func (s *Store) UpdateInstanceFileReceipt(ctx context.Context, id string, renewAt *time.Time, data []byte) error {
	r, err := s.db.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET renew_at=?,data=? WHERE id=?`, fileRenewAt(renewAt), data, id)
	return nodeChanged(r, err, sql.ErrNoRows)
}

func (s *Store) DueInstanceFileReceipts(ctx context.Context, now time.Time) ([][]byte, error) {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM panel_instance_file_receipts WHERE id IN (SELECT id FROM panel_instance_file_receipts WHERE expires_at<=? LIMIT 128)`, now.Unix()); err != nil {
		return nil, err
	}
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_file_receipts WHERE renew_at<=? AND expires_at>? ORDER BY renew_at LIMIT 128`, now.Unix(), now.Unix()))
}

func fileRenewAt(when *time.Time) any {
	if when == nil {
		return nil
	}
	return when.Unix()
}
