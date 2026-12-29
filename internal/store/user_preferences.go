package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const MaxPageBackgroundURLLength = 2048

var ErrInvalidPageBackgroundURL = errors.New("背景图片地址无效")

const userPreferencesSchema = `
CREATE TABLE IF NOT EXISTS user_preferences (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 assistant_dock_visible INTEGER NOT NULL DEFAULT 1 CHECK (assistant_dock_visible IN (0, 1)),
 page_background_url TEXT NOT NULL DEFAULT ''
);
`

// UserPreferences 保存单个用户的个人界面偏好。
type UserPreferences struct {
	AssistantDockVisible bool
	PageBackgroundURL    string
}

func migrateUserPreferences(tx paneldb.Tx) error {
	var hasColumn bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_table_info('user_preferences') WHERE name='page_background_url')`).Scan(&hasColumn); err != nil {
		return err
	}
	if hasColumn {
		return nil
	}
	_, err := tx.Exec(`ALTER TABLE user_preferences ADD COLUMN page_background_url TEXT NOT NULL DEFAULT ''`)
	return err
}

// NormalizePageBackgroundURL 校验并规范化页面背景图片 URL。
// 空字符串表示恢复默认背景；非空仅接受不含内嵌凭据、不含空白或控制字符的 http/https 绝对地址。
func NormalizePageBackgroundURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if utf8.RuneCountInString(trimmed) > MaxPageBackgroundURLLength || len(trimmed) > MaxPageBackgroundURLLength {
		return "", fmt.Errorf("%w：长度不能超过 %d 个字符", ErrInvalidPageBackgroundURL, MaxPageBackgroundURLLength)
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", fmt.Errorf("%w：地址中不能包含空白或控制字符", ErrInvalidPageBackgroundURL)
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w：请填写合法的 http:// 或 https:// 图片地址", ErrInvalidPageBackgroundURL)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("%w：仅支持 http:// 或 https:// 协议的图片地址", ErrInvalidPageBackgroundURL)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("%w：地址中不能包含用户名或密码凭据", ErrInvalidPageBackgroundURL)
	}
	if parsed.Hostname() == "" {
		return "", fmt.Errorf("%w：缺少有效主机名", ErrInvalidPageBackgroundURL)
	}
	if portText := parsed.Port(); portText != "" {
		port, err := strconv.Atoi(portText)
		if err != nil || port < 1 || port > 65535 {
			return "", fmt.Errorf("%w：端口号无效", ErrInvalidPageBackgroundURL)
		}
	}
	return trimmed, nil
}

// UserPreferences 一次读取单个用户的全部界面偏好；未保存过时返回默认值。
func (s *Store) UserPreferences(ctx context.Context, userID int64) (UserPreferences, error) {
	return readUserPreferences(ctx, s.db, userID)
}

// AssistantDockVisible 未保存过偏好时默认开启右下角常驻入口。
func (s *Store) AssistantDockVisible(ctx context.Context, userID int64) (bool, error) {
	return readAssistantDockVisible(ctx, s.db, userID)
}

// PageBackgroundURL 未保存过偏好时默认返回空字符串（使用面板默认背景）。
func (s *Store) PageBackgroundURL(ctx context.Context, userID int64) (string, error) {
	return readPageBackgroundURL(ctx, s.db, userID)
}

// SetAssistantDockVisible 原子保存本人偏好，并只在实际值变化时返回 changed。
func (s *Store) SetAssistantDockVisible(ctx context.Context, userID int64, visible bool) (changed bool, err error) {
	changed = false
	err = s.sql.Write(ctx, "SetAssistantDockVisible", func(tx paneldb.Tx) error {
		current, err := readAssistantDockVisible(ctx, tx, userID)
		if err != nil {
			return err
		}
		if current == visible {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO user_preferences(user_id,assistant_dock_visible) VALUES(?,?)
ON CONFLICT(user_id) DO UPDATE SET assistant_dock_visible=excluded.assistant_dock_visible`, userID, visible); err != nil {
			return err
		}
		changed = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return changed, nil
}

// SetPageBackgroundURL 原子保存本人页面背景 URL，并只在实际值变化时返回 changed。
func (s *Store) SetPageBackgroundURL(ctx context.Context, userID int64, rawURL string) (changed bool, savedURL string, err error) {
	normalized, err := NormalizePageBackgroundURL(rawURL)
	if err != nil {
		return false, "", err
	}
	changed = false
	err = s.sql.Write(ctx, "SetPageBackgroundURL", func(tx paneldb.Tx) error {
		current, err := readPageBackgroundURL(ctx, tx, userID)
		if err != nil {
			return err
		}
		if current == normalized {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO user_preferences(user_id,page_background_url) VALUES(?,?)
ON CONFLICT(user_id) DO UPDATE SET page_background_url=excluded.page_background_url`, userID, normalized); err != nil {
			return err
		}
		changed = true
		return nil
	})
	if err != nil {
		return false, "", err
	}
	return changed, normalized, nil
}

type preferenceQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readUserPreferences(ctx context.Context, q preferenceQueryer, userID int64) (UserPreferences, error) {
	var prefs UserPreferences
	err := q.QueryRowContext(ctx, `SELECT
 COALESCE((SELECT assistant_dock_visible FROM user_preferences WHERE user_id=?), 1),
 COALESCE((SELECT page_background_url FROM user_preferences WHERE user_id=?), '')`, userID, userID).
		Scan(&prefs.AssistantDockVisible, &prefs.PageBackgroundURL)
	return prefs, err
}

func readAssistantDockVisible(ctx context.Context, q preferenceQueryer, userID int64) (bool, error) {
	var visible bool
	err := q.QueryRowContext(ctx, `SELECT COALESCE((SELECT assistant_dock_visible FROM user_preferences WHERE user_id=?), 1)`, userID).Scan(&visible)
	return visible, err
}

func readPageBackgroundURL(ctx context.Context, q preferenceQueryer, userID int64) (string, error) {
	var backgroundURL string
	err := q.QueryRowContext(ctx, `SELECT COALESCE((SELECT page_background_url FROM user_preferences WHERE user_id=?), '')`, userID).Scan(&backgroundURL)
	return backgroundURL, err
}
