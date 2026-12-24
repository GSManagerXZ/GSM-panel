package store

import (
	"context"
	"database/sql"
)

const userPreferencesSchema = `
CREATE TABLE IF NOT EXISTS user_preferences (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 assistant_dock_visible INTEGER NOT NULL DEFAULT 1 CHECK (assistant_dock_visible IN (0, 1))
);
`

// AssistantDockVisible 未保存过偏好时默认开启右下角常驻入口。
func (s *Store) AssistantDockVisible(ctx context.Context, userID int64) (bool, error) {
	return readAssistantDockVisible(ctx, s.db, userID)
}

// SetAssistantDockVisible 原子保存本人偏好，并只在实际值变化时返回 changed。
func (s *Store) SetAssistantDockVisible(ctx context.Context, userID int64, visible bool) (changed bool, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	current, err := readAssistantDockVisible(ctx, tx, userID)
	if err != nil {
		return false, err
	}
	if current == visible {
		return false, nil
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO user_preferences(user_id,assistant_dock_visible) VALUES(?,?)
ON CONFLICT(user_id) DO UPDATE SET assistant_dock_visible=excluded.assistant_dock_visible`, userID, visible); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

type preferenceQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readAssistantDockVisible(ctx context.Context, q preferenceQueryer, userID int64) (bool, error) {
	var visible bool
	err := q.QueryRowContext(ctx, `SELECT COALESCE((SELECT assistant_dock_visible FROM user_preferences WHERE user_id=?), 1)`, userID).Scan(&visible)
	return visible, err
}
