package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

// 旧版认证不会读取封禁状态，但会拒绝非 Argon2id 的摘要。
const lockedPassword = "disabled"

type UserSummary struct {
	User
	CreatedAt    time.Time
	Banned       bool
	PrimaryAdmin bool
}

type APIKeySummary struct {
	ID, Name  string
	CreatedAt time.Time
	Revoked   bool
}

func ValidateUsername(username string) error {
	username = strings.TrimSpace(username)
	if username == "" || !utf8.ValidString(username) || utf8.RuneCountInString(username) > 64 {
		return ErrInvalidUsername
	}
	return nil
}

func ValidatePassword(password string) error {
	if !utf8.ValidString(password) || len(password) > 512 {
		return ErrInvalidPassword
	}
	if n := utf8.RuneCountInString(password); n < 12 || n > 128 {
		return ErrInvalidPassword
	}
	return nil
}

func (s *Store) ListUsers(role string, before int64, limit int) ([]UserSummary, error) {
	rows, err := s.db.Query(`SELECT u.id, u.username, u.role, u.created_at, st.locked_password_hash IS NOT NULL,
 COALESCE(u.id = (SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1), 0)
FROM users u LEFT JOIN user_login_state st ON st.user_id = u.id
WHERE (? = '' OR u.role = ?) AND (? = 0 OR u.id < ?) ORDER BY u.id DESC LIMIT ?`, role, role, before, before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var users []UserSummary
	for rows.Next() {
		var user UserSummary
		var created int64
		if err := rows.Scan(&user.ID, &user.Username, &user.Role, &created, &user.Banned, &user.PrimaryAdmin); err != nil {
			return nil, err
		}
		user.CreatedAt = time.Unix(created, 0).UTC()
		users = append(users, user)
	}
	return users, rows.Err()
}

func (s *Store) CreateUser(username, password, role string) (UserSummary, error) {
	username = strings.TrimSpace(username)
	if role != "admin" && role != "user" {
		return UserSummary{}, ErrInvalidRole
	}
	if err := ValidateUsername(username); err != nil {
		return UserSummary{}, err
	}
	if err := ValidatePassword(password); err != nil {
		return UserSummary{}, err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return UserSummary{}, fmt.Errorf("生成密码摘要失败：%w", err)
	}
	created := time.Now().UTC().Truncate(time.Second)
	user := UserSummary{User: User{Username: username, Role: role}, CreatedAt: created}
	err = s.sql.Write(context.Background(), "CreateUser", func(tx paneldb.Tx) error {
		err := tx.QueryRow(`INSERT INTO users(username, password_hash, role, created_at) VALUES (?, ?, ?, ?)
ON CONFLICT(username) DO NOTHING RETURNING id`, username, hash, role, created.Unix()).Scan(&user.ID)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUsernameTaken
		}
		return err
	})
	if err != nil {
		if errors.Is(err, ErrUsernameTaken) {
			return UserSummary{}, err
		}
		return user, err
	}
	return user, nil
}

func (s *Store) ResetUserPassword(actorID, id int64, password string) error {
	if err := ValidatePassword(password); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return fmt.Errorf("生成密码摘要失败：%w", err)
	}
	return s.changeUser("ResetUserPassword", actorID, id, func(tx paneldb.Tx) error {
		if _, err := tx.Exec(`UPDATE users SET password_hash = ? WHERE id = ?
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = ? AND locked_password_hash IS NOT NULL)`, hash, id, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE user_login_state SET locked_password_hash = ? WHERE user_id = ? AND locked_password_hash IS NOT NULL`, hash, id); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0`, id)
		return err
	})
}

// ChangeOwnPassword 校验当前密码后以条件更新写入新摘要，并在同一事务中撤销该账号的全部浏览器会话。
// 摘要校验与 Argon2 计算在写事务外完成；若期间密码已被其他请求修改，条件更新失败而不是覆盖新密码。
func (s *Store) ChangeOwnPassword(userID int64, currentPassword, newPassword string) error {
	if err := ValidatePassword(newPassword); err != nil {
		return err
	}
	var currentHash string
	err := s.db.QueryRow(`SELECT u.password_hash FROM users u LEFT JOIN user_login_state st ON st.user_id = u.id
 WHERE u.id = ? AND st.locked_password_hash IS NULL`, userID).Scan(&currentHash)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrInvalidCurrentPassword
	}
	if err != nil {
		return fmt.Errorf("读取当前密码摘要失败：%w", err)
	}
	if !verifyPassword(currentPassword, currentHash) {
		return ErrInvalidCurrentPassword
	}
	if newPassword == currentPassword {
		return ErrPasswordUnchanged
	}
	newHash, err := hashPassword(newPassword)
	if err != nil {
		return fmt.Errorf("生成密码摘要失败：%w", err)
	}
	return s.sql.Write(context.Background(), "ChangeOwnPassword", func(tx paneldb.Tx) error {
		result, err := tx.Exec(`UPDATE users SET password_hash = ?
 WHERE id = ? AND password_hash = ?
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = ? AND locked_password_hash IS NOT NULL)`,
			newHash, userID, currentHash, userID)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n != 1 {
			return ErrPasswordChanged
		}
		_, err = tx.Exec(`UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0`, userID)
		return err
	})
}

// RevokeOwnSessions 撤销该账号的全部浏览器会话；API Key 不受影响。
func (s *Store) RevokeOwnSessions(userID int64) error {
	_, err := s.sql.Exec(context.Background(), "RevokeOwnSessions", `UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0`, userID)
	return err
}

// ResetAdminPassword 供本机管理入口使用，写密码与撤销会话在同一事务中完成。
func (s *Store) ResetAdminPassword(id int64, password string) error {
	if err := ValidatePassword(password); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return fmt.Errorf("生成密码摘要失败：%w", err)
	}
	return s.sql.Write(context.Background(), "ResetAdminPassword", func(tx paneldb.Tx) error {
		var found int64
		err := tx.QueryRow(`UPDATE users SET password_hash = ? WHERE id = ? AND role = 'admin' RETURNING id`, hash, id).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUserNotFound
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0`, id); err != nil {
			return err
		}
		return nil
	})
}

func (s *Store) BanUser(actorID, id int64) error {
	return s.changeUser("BanUser", actorID, id, func(tx paneldb.Tx) error {
		if _, err := tx.Exec(`INSERT INTO user_login_state(user_id, locked_password_hash, generation)
 SELECT id, password_hash, 1 FROM users WHERE id = ?
 ON CONFLICT(user_id) DO UPDATE SET locked_password_hash = excluded.locked_password_hash, generation = user_login_state.generation + 1
 WHERE user_login_state.locked_password_hash IS NULL`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE users SET password_hash = ? WHERE id = ?`, lockedPassword, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0`, id); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE api_keys SET revoked = 1 WHERE user_id = ? AND revoked = 0`, id)
		return err
	})
}

func (s *Store) UnbanUser(actorID, id int64) error {
	return s.changeUser("UnbanUser", actorID, id, func(tx paneldb.Tx) error {
		if _, err := tx.Exec(`UPDATE users SET password_hash = COALESCE(
 (SELECT locked_password_hash FROM user_login_state WHERE user_id = ?), password_hash) WHERE id = ?`, id, id); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE user_login_state SET locked_password_hash = NULL WHERE user_id = ? AND locked_password_hash IS NOT NULL`, id)
		return err
	})
}

func (s *Store) changeUser(operation string, actorID, id int64, change func(paneldb.Tx) error) error {
	return s.sql.Write(context.Background(), operation, func(tx paneldb.Tx) error {
		// 写池事务在第一次读取前已取得写锁，避免读写凭据状态与另一写入竞态。
		var actorRole string
		err := tx.QueryRow(`SELECT role FROM users WHERE id = ?`, actorID).Scan(&actorRole)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAdminRequired
		}
		if err != nil {
			return err
		}
		if actorRole != "admin" {
			return ErrAdminRequired
		}
		if actorID == id {
			return ErrCannotManageSelf
		}
		var targetRole string
		err = tx.QueryRow(`SELECT role FROM users WHERE id = ?`, id).Scan(&targetRole)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUserNotFound
		}
		if err != nil {
			return err
		}
		if targetRole == "admin" {
			var primaryID int64
			if err := tx.QueryRow(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).Scan(&primaryID); err != nil {
				return err
			}
			if id == primaryID {
				return ErrPrimaryAdminProtected
			}
		}
		return change(tx)
	})
}

func (s *Store) UserAccount(id int64) (User, error) {
	var user User
	err := s.db.QueryRow(`SELECT id, username, role FROM users WHERE id = ?`, id).Scan(&user.ID, &user.Username, &user.Role)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrUserNotFound
	}
	return user, err
}

func (s *Store) UserName(id int64) (string, error) {
	user, err := s.UserAccount(id)
	return user.Username, err
}

func (s *Store) ListAPIKeys(userID int64) ([]APIKeySummary, error) {
	rows, err := s.db.Query(`SELECT id, name, created_at, revoked FROM api_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []APIKeySummary
	for rows.Next() {
		var key APIKeySummary
		var created int64
		if err := rows.Scan(&key.ID, &key.Name, &created, &key.Revoked); err != nil {
			return nil, err
		}
		key.CreatedAt = time.Unix(created, 0).UTC()
		keys = append(keys, key)
	}
	return keys, rows.Err()
}
