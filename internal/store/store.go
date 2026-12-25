package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

const SchemaVersion = 1
const dummyPasswordHash = "$argon2id$v=19$m=65536,t=3,p=2$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

var (
	ErrInvalidCredentials = errors.New("用户名或密码不正确")
	ErrSessionNotFound    = errors.New("会话无效或已过期")
	ErrSessionUnavailable = errors.New("会话数据库暂时繁忙")
	ErrKeyNotFound        = errors.New("API Key 不存在或不属于当前用户")
	ErrAlreadyInitialized = errors.New("面板已经初始化管理员")
	ErrUsernameTaken      = errors.New("用户名已存在，请换一个用户名")
	ErrInvalidUsername    = errors.New("用户名去除首尾空白后须为 1 到 64 个字符")
	ErrInvalidPassword    = errors.New("密码长度必须为 12 到 128 个字符")
	ErrInvalidRole        = errors.New("用户组必须是超级管理或普通用户")
	ErrOrdinaryUserOnly   = errors.New("只能修改普通用户账号")
	ErrUserNotFound       = errors.New("账号不存在")
)

type User struct {
	ID       int64
	Username string
	Role     string
}

type APIKey struct {
	ID   string
	Name string
	Key  string
}

type Store struct {
	db        *sql.DB
	taskSubMu sync.Mutex
	taskSubs  map[chan Task]struct{}
	// deleteBatchSyncBarrier 仅由并发回归测试经 SetDeleteBatchSyncBarrierForTest 设置，
	// 只挂在 SyncInstanceDeleteBatchTask 路径的 BeginTx 紧前钩子上；读写以
	// 「先设置后启动 goroutine、先 join 后清理」为序，测试与生产路径均无数据竞争。
	deleteBatchSyncBarrier func()
}

func Open(path string) (*Store, error) {
	// Windows 原样路径中的 ? 及文件名中的 URI 字符不能被当作连接参数。
	// 显式事务都有写入意图；先等待写锁，避免读后升级遇到 SQLITE_BUSY 而绕过 busy_timeout。
	dsn := "file:" + (&url.URL{Path: path}).EscapedPath() + "?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=secure_delete(ON)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开 SQLite 数据库 %q 失败：%w", path, err)
	}
	store := &Store{db: db}
	if err := store.migrate(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("初始化 SQLite 数据库 %q 失败：%w", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("设置 SQLite 数据库文件权限失败：%w", err)
	}
	// SQLite 按主库权限创建 sidecar；只切换一次持久 journal 模式，不在连接初始化时争锁。
	var journal string
	if err := db.QueryRow(`PRAGMA journal_mode=WAL`).Scan(&journal); err != nil || !strings.EqualFold(journal, "wal") {
		slog.Warn("面板 SQLite 未能启用 WAL；继续沿用数据库的日志模式", "mode", journal, "error", err)
	}
	return store, nil
}

func SQLiteErrorCode(err error) int {
	var e *sqlite.Error
	if errors.As(err, &e) {
		return e.Code()
	}
	return 0
}

func IsSQLiteBusy(err error) bool {
	code := SQLiteErrorCode(err) & 0xff // 扩展错误码保留低位主码。
	return code == sqlite3.SQLITE_BUSY || code == sqlite3.SQLITE_LOCKED
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	const schema = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 username TEXT NOT NULL UNIQUE,
 password_hash TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
 created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
 id TEXT PRIMARY KEY,
 token_hash BLOB NOT NULL UNIQUE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 expires_at INTEGER NOT NULL,
 revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_active ON sessions(token_hash, revoked, expires_at);
CREATE TABLE IF NOT EXISTS api_keys (
 id TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 name TEXT NOT NULL,
 key_hash BLOB NOT NULL UNIQUE,
 revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS api_keys_active ON api_keys(key_hash, revoked);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);
CREATE TABLE IF NOT EXISTS panel_tasks (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 task_type TEXT NOT NULL CHECK (length(task_type) BETWEEN 1 AND 64),
 title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
 status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')),
 progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
 message TEXT NOT NULL DEFAULT '',
 error TEXT NOT NULL DEFAULT '',
 created_at_ns INTEGER NOT NULL,
 updated_at_ns INTEGER NOT NULL,
 started_at_ns INTEGER,
 finished_at_ns INTEGER
);
CREATE INDEX IF NOT EXISTS panel_tasks_owner_id ON panel_tasks(owner_id, id);
CREATE TABLE IF NOT EXISTS panel_task_links (
 external_key TEXT PRIMARY KEY,
 task_id INTEGER NOT NULL UNIQUE REFERENCES panel_tasks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS panel_task_retired_links (
 external_key TEXT PRIMARY KEY,
 owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS panel_task_retired_links_owner ON panel_task_retired_links(owner_id);
CREATE TABLE IF NOT EXISTS panel_upgrades (
 id TEXT PRIMARY KEY,
 owner_id INTEGER NOT NULL REFERENCES users(id),
 username TEXT NOT NULL,
 archive_sha256 TEXT NOT NULL,
 version TEXT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'rolled_back', 'recovery_required')),
 submitted_at_ns INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_upgrades_one_pending ON panel_upgrades(status) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS user_login_state (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 locked_password_hash TEXT,
 generation INTEGER NOT NULL
);
`
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始 SQLite 迁移事务失败：%w", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(schema + nodeSchema + nodeResourcesSchema + nodeUpgradeSchema + releaseUpgradeSchema + pluginSigningSchema + instanceSchema + portSchema + gamePresetSchema + steamSchema + environmentSchema + minecraftModsSchema + taskReleaseSchema + minecraftSavesSchema + assistantSchema + tunnelSchema + userPreferencesSchema); err != nil {
		return fmt.Errorf("初始化 SQLite 表失败：%w", err)
	}
	var version int
	if err := tx.QueryRow("SELECT COALESCE(MAX(version), 0) FROM schema_version").Scan(&version); err != nil {
		return fmt.Errorf("读取 SQLite 迁移版本失败：%w", err)
	}
	if version > SchemaVersion {
		return fmt.Errorf("SQLite 数据库版本 %d 高于本面板支持的版本 %d", version, SchemaVersion)
	}
	if version == 0 {
		if _, err := tx.Exec("INSERT INTO schema_version(version) VALUES (?)", SchemaVersion); err != nil {
			return fmt.Errorf("写入 SQLite 迁移版本失败：%w", err)
		}
	}
	if err := migrateNodeFileDownloadSettings(tx); err != nil {
		return fmt.Errorf("迁移节点文件下载限速失败：%w", err)
	}
	if err := migrateMinecraftSaveOverrides(tx); err != nil {
		return fmt.Errorf("迁移 Minecraft 备份覆盖表失败：%w", err)
	}
	if _, err := tx.Exec("DELETE FROM schema_version WHERE rowid NOT IN (SELECT MIN(rowid) FROM schema_version)"); err != nil {
		return fmt.Errorf("清理重复的 SQLite 迁移标记失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交 SQLite 迁移失败：%w", err)
	}
	return nil
}

func (s *Store) Initialized() (bool, error) {
	var count int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM users").Scan(&count); err != nil {
		return false, fmt.Errorf("读取初始化状态失败：%w", err)
	}
	return count > 0, nil
}

func (s *Store) CreateAdmin(username, password string) error {
	return s.createAdmin(username, password, false)
}

func (s *Store) CreateMultiNodeAdmin(username, password string) error {
	return s.createAdmin(username, password, true)
}

func (s *Store) createAdmin(username, password string, pinMulti bool) error {
	username = strings.TrimSpace(username)
	if err := ValidateUsername(username); err != nil {
		return err
	}
	if err := ValidatePassword(password); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return fmt.Errorf("生成密码摘要失败：%w", err)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始初始化事务失败：%w", err)
	}
	defer tx.Rollback()
	var count int
	if err := tx.QueryRow("SELECT COUNT(*) FROM users").Scan(&count); err != nil {
		return fmt.Errorf("检查初始化状态失败：%w", err)
	}
	if count != 0 {
		return ErrAlreadyInitialized
	}
	if _, err := tx.Exec("INSERT INTO users(username, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)", username, hash, time.Now().Unix()); err != nil {
		return fmt.Errorf("保存管理员失败：%w", err)
	}
	if pinMulti {
		if _, err := tx.Exec("UPDATE panel_node_mode SET multi=1 WHERE id=1"); err != nil {
			return fmt.Errorf("保存多节点模式失败：%w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交管理员初始化失败：%w", err)
	}
	return nil
}

func (s *Store) Login(username, password string, ttl time.Duration) (User, string, error) {
	user, hash, generation, err := s.verifyLogin(username, password)
	if err != nil {
		return User{}, "", err
	}
	token, err := s.createSession(user.ID, hash, generation, ttl)
	if err != nil {
		return User{}, "", err
	}
	return user, token, nil
}

func (s *Store) verifyLogin(username, password string) (User, string, int64, error) {
	var user User
	var hash string
	var generation int64
	err := s.db.QueryRow(`SELECT u.id, u.username, u.role, u.password_hash, COALESCE(st.generation, 0)
FROM users u LEFT JOIN user_login_state st ON st.user_id = u.id
WHERE u.username = ? AND st.locked_password_hash IS NULL`, strings.TrimSpace(username)).Scan(&user.ID, &user.Username, &user.Role, &hash, &generation)
	if errors.Is(err, sql.ErrNoRows) {
		_ = verifyPassword(password, dummyPasswordHash)
		return User{}, "", 0, ErrInvalidCredentials
	}
	if err != nil {
		return User{}, "", 0, fmt.Errorf("读取用户失败：%w", err)
	}
	if !verifyPassword(password, hash) {
		return User{}, "", 0, ErrInvalidCredentials
	}
	return user, hash, generation, nil
}

func (s *Store) createSession(userID int64, verifiedHash string, generation int64, ttl time.Duration) (string, error) {
	token, err := randomToken(32)
	if err != nil {
		return "", fmt.Errorf("生成会话令牌失败：%w", err)
	}
	id, err := randomToken(16)
	if err != nil {
		return "", fmt.Errorf("生成会话编号失败：%w", err)
	}
	now := time.Now()
	// 核对已验证的摘要仍有效，防止重置密码后用旧验证结果写入新会话。
	result, err := s.db.Exec(`INSERT INTO sessions(id, token_hash, user_id, expires_at, created_at)
SELECT ?, ?, u.id, ?, ? FROM users u LEFT JOIN user_login_state st ON st.user_id = u.id
WHERE u.id = ? AND u.password_hash = ? AND st.locked_password_hash IS NULL AND COALESCE(st.generation, 0) = ?`, id, tokenHash(token), now.Add(ttl).Unix(), now.Unix(), userID, verifiedHash, generation)
	if err != nil {
		return "", fmt.Errorf("保存会话失败：%w", err)
	}
	if n, err := result.RowsAffected(); err != nil {
		return "", fmt.Errorf("核对会话写入结果失败：%w", err)
	} else if n != 1 {
		return "", ErrInvalidCredentials
	}
	return token, nil
}

func (s *Store) Session(token string) (User, error) {
	return s.SessionContext(context.Background(), token)
}

func (s *Store) SessionContext(ctx context.Context, token string) (User, error) {
	var user User
	var expires int64
	err := s.db.QueryRowContext(ctx, `SELECT u.id, u.username, u.role, s.expires_at
FROM sessions s JOIN users u ON u.id = s.user_id
WHERE s.token_hash = ? AND s.revoked = 0
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = u.id AND locked_password_hash IS NOT NULL)`, tokenHash(token)).Scan(&user.ID, &user.Username, &user.Role, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrSessionNotFound
	}
	if err != nil {
		if IsSQLiteBusy(err) {
			return User{}, fmt.Errorf("%w：%w", ErrSessionUnavailable, err)
		}
		return User{}, fmt.Errorf("读取会话失败：%w", err)
	}
	if time.Now().Unix() >= expires {
		_, _ = s.db.ExecContext(ctx, "UPDATE sessions SET revoked = 1 WHERE token_hash = ?", tokenHash(token))
		return User{}, ErrSessionNotFound
	}
	return user, nil
}

func (s *Store) RevokeSession(token string) error {
	if _, err := s.db.Exec("UPDATE sessions SET revoked = 1 WHERE token_hash = ?", tokenHash(token)); err != nil {
		return fmt.Errorf("撤销会话失败：%w", err)
	}
	return nil
}

func (s *Store) CreateAPIKey(userID int64, sessionToken, name string) (APIKey, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 64 || len(name) > 256 {
		return APIKey{}, fmt.Errorf("API Key 名称不能为空且不能超过 64 个字符")
	}
	id, err := randomToken(12)
	if err != nil {
		return APIKey{}, fmt.Errorf("生成 API Key 编号失败：%w", err)
	}
	key, err := randomToken(32)
	if err != nil {
		return APIKey{}, fmt.Errorf("生成 API Key 失败：%w", err)
	}
	now := time.Now().Unix()
	// 在写入时再次校验同一个会话，防止已撤销的会话在解禁后继续签发。
	result, err := s.db.Exec(`INSERT INTO api_keys(id, user_id, name, key_hash, created_at)
SELECT ?, user_id, ?, ?, ? FROM sessions
WHERE token_hash = ? AND user_id = ? AND revoked = 0 AND expires_at > ?
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = sessions.user_id AND locked_password_hash IS NOT NULL)`, id, name, tokenHash(key), now, tokenHash(sessionToken), userID, now)
	if err != nil {
		return APIKey{}, fmt.Errorf("保存 API Key 失败：%w", err)
	}
	if n, err := result.RowsAffected(); err != nil {
		return APIKey{}, fmt.Errorf("核对 API Key 写入结果失败：%w", err)
	} else if n != 1 {
		return APIKey{}, ErrSessionNotFound
	}
	return APIKey{ID: id, Name: name, Key: key}, nil
}

func (s *Store) RevokeAPIKey(userID int64, id string) (string, error) {
	var name string
	err := s.db.QueryRow(`UPDATE api_keys SET revoked = 1 WHERE id = ? AND user_id = ? AND revoked = 0 RETURNING name`, id, userID).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrKeyNotFound
	}
	if err != nil {
		return "", fmt.Errorf("撤销 API Key 失败：%w", err)
	}
	return name, nil
}

func (s *Store) APIKey(key string) (User, error) {
	var user User
	err := s.db.QueryRow(`SELECT u.id, u.username, u.role
FROM api_keys k JOIN users u ON u.id = k.user_id
WHERE k.key_hash = ? AND k.revoked = 0
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = u.id AND locked_password_hash IS NOT NULL)`, tokenHash(key)).Scan(&user.ID, &user.Username, &user.Role)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrKeyNotFound
	}
	if err != nil {
		return User{}, fmt.Errorf("读取 API Key 所属用户失败：%w", err)
	}
	return user, nil
}

func randomToken(bytes int) (string, error) {
	value := make([]byte, bytes)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}

func tokenHash(token string) []byte {
	hash := sha256.Sum256([]byte(token))
	return hash[:]
}

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, 3, 64*1024, 2, 32)
	return fmt.Sprintf("$argon2id$v=19$m=65536,t=3,p=2$%s$%s", base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

func verifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" || parts[2] != "v=19" || parts[3] != "m=65536,t=3,p=2" {
		return false
	}
	salt, err1 := base64.RawStdEncoding.DecodeString(parts[4])
	encodedKey, err2 := base64.RawStdEncoding.DecodeString(parts[5])
	if err1 != nil || err2 != nil || len(salt) != 16 || len(encodedKey) != 32 {
		return false
	}
	key := argon2.IDKey([]byte(password), salt, 3, 64*1024, 2, 32)
	return subtle.ConstantTimeCompare(key, encodedKey) == 1
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
