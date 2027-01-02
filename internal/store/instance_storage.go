package store

import "context"

func (s *Store) InstanceStorage(ctx context.Context, id string) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_storage WHERE instance_id=?`, id).Scan(&b)
	return
}

func (s *Store) SaveInstanceStorage(ctx context.Context, id string, data []byte) error {
	_, err := s.sql.Exec(ctx, "SaveInstanceStorage", `INSERT INTO panel_instance_storage(instance_id,data) VALUES(?,?)
 ON CONFLICT(instance_id) DO UPDATE SET data=excluded.data`, id, data)
	return err
}
