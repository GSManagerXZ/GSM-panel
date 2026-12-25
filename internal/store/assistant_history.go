package store

import (
	"context"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

type AssistantHistory struct {
	ID        string
	UpdatedAt time.Time
	Title     []byte
	Entries   []byte
}

func (s *Store) SaveAssistantHistory(ctx context.Context, userID int64, v AssistantHistory) ([]string, error) {
	var pruned []string
	err := s.sql.Write(ctx, "SaveAssistantHistory", func(tx paneldb.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO assistant_history(id,user_id,updated_at_ns,title,entries)
 VALUES(?,?,MAX(?,COALESCE((SELECT MAX(updated_at_ns)+1 FROM assistant_history WHERE user_id=?),0)),?,?)
 ON CONFLICT(id) DO UPDATE SET updated_at_ns=excluded.updated_at_ns,title=excluded.title,entries=excluded.entries
 WHERE assistant_history.user_id=excluded.user_id`, v.ID, userID, v.UpdatedAt.UnixNano(), userID, v.Title, v.Entries); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `DELETE FROM assistant_history WHERE user_id=? AND id IN (
 SELECT id FROM assistant_history WHERE user_id=? ORDER BY updated_at_ns DESC,id DESC LIMIT -1 OFFSET 100
 ) RETURNING id`, userID, userID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			pruned = append(pruned, id)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return pruned, nil
}

func (s *Store) ListAssistantHistory(ctx context.Context, userID int64) ([]AssistantHistory, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,updated_at_ns,title FROM assistant_history WHERE user_id=? ORDER BY updated_at_ns DESC,id DESC LIMIT 100`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []AssistantHistory
	for rows.Next() {
		var v AssistantHistory
		var updated int64
		if err := rows.Scan(&v.ID, &updated, &v.Title); err != nil {
			return nil, err
		}
		v.UpdatedAt = time.Unix(0, updated).UTC()
		result = append(result, v)
	}
	return result, rows.Err()
}

func (s *Store) AssistantHistory(ctx context.Context, userID int64, id string) (AssistantHistory, error) {
	v := AssistantHistory{ID: id}
	var updated int64
	err := s.db.QueryRowContext(ctx, `SELECT updated_at_ns,title,entries FROM assistant_history WHERE user_id=? AND id=?`, userID, id).
		Scan(&updated, &v.Title, &v.Entries)
	v.UpdatedAt = time.Unix(0, updated).UTC()
	return v, err
}

func (s *Store) DeleteAssistantHistory(ctx context.Context, userID int64, sessionID, id string) (bool, error) {
	res, err := s.sql.Exec(ctx, "DeleteAssistantHistory", `DELETE FROM assistant_history WHERE user_id=? AND id=? AND EXISTS(
 SELECT 1 FROM sessions ss LEFT JOIN user_login_state st ON st.user_id=ss.user_id WHERE ss.id=? AND ss.user_id=assistant_history.user_id
 AND ss.revoked=0 AND ss.expires_at>unixepoch() AND st.locked_password_hash IS NULL)`, userID, id, sessionID)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n != 0, err
}
