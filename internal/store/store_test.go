package store

import (
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// testWritePool 模拟另一个进程持有数据库写锁，不占用面板内部队列。
func testWritePool(t *testing.T, s *Store) *sql.DB {
	t.Helper()
	var path string
	if err := s.db.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&path); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestAdminSessionAndAPIKeyLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	initialized, err := store.Initialized()
	if err != nil || initialized {
		t.Fatalf("初始状态错误：initialized=%v err=%v", initialized, err)
	}
	if err := store.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	if err := store.CreateAdmin("second", "correct horse battery staple"); !errors.Is(err, ErrAlreadyInitialized) {
		t.Fatalf("重复初始化错误=%v", err)
	}
	user, token, err := store.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil || user.Role != "admin" {
		t.Fatalf("认证失败：user=%+v err=%v", user, err)
	}
	if _, _, err := store.Login("admin", "wrong password", time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("错误密码错误=%v", err)
	}
	var plaintext int
	if err := store.db.QueryRow("SELECT COUNT(*) FROM users WHERE password_hash = ?", "correct horse battery staple").Scan(&plaintext); err != nil || plaintext != 0 {
		t.Fatalf("密码明文存储：count=%d err=%v", plaintext, err)
	}
	if _, err := store.Session(token); err != nil {
		t.Fatalf("新会话不可读：%v", err)
	}
	key, err := store.CreateAPIKey(user.ID, token, strings.Repeat("键", 30))
	if err != nil {
		t.Fatalf("30 个汉字的 API Key 名称应有效：%v", err)
	}
	if _, err := store.APIKey(key.Key); err != nil {
		t.Fatalf("API Key 不可用：%v", err)
	}
	if name, err := store.RevokeAPIKey(user.ID, key.ID); err != nil || name != key.Name {
		t.Fatalf("撤销 API Key 未返回原名称：%q，%v", name, err)
	}
	if _, err := store.APIKey(key.Key); !errors.Is(err, ErrKeyNotFound) {
		t.Fatalf("撤销 API Key 仍可用：%v", err)
	}
	if err := store.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Session(token); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("撤销会话仍可用：%v", err)
	}
}

func TestSessionExpirySurvivesDatabaseReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	_, token, err := store.Login("admin", "correct horse battery staple", -time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.Session(token); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("过期会话仍可用：%v", err)
	}
}

func TestSessionDatabaseFailureIsNotReportedAsExpired(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	_, token, err := store.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.sql.Exec(t.Context(), "TestFixture", "DROP TABLE sessions"); err != nil {
		t.Fatal(err)
	}
	_, err = store.Session(token)
	if err == nil || errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("数据库错误被当成过期会话：%v", err)
	}
	_ = store.Close()
}

func TestSessionBusyInFallbackJournalModeIsRecoverable(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	data, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	actor, token, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.Close(); err != nil {
		t.Fatal(err)
	}
	// 用与生产相同的读取逻辑，但用较短超时模拟 WAL 未能启用的存储。
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?_pragma=busy_timeout(25)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	data = &Store{db: db}
	writer, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err := writer.ExecContext(ctx, `PRAGMA journal_mode=DELETE`); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.ExecContext(ctx, `BEGIN EXCLUSIVE`); err != nil {
		t.Fatal(err)
	}
	defer writer.ExecContext(ctx, `ROLLBACK`)
	if _, err := data.SessionContext(ctx, token); !errors.Is(err, ErrSessionUnavailable) || errors.Is(err, ErrSessionNotFound) || !IsSQLiteBusy(err) {
		t.Fatal("SQLite 忙不能当成无效会话", err)
	}
	if _, err := data.InstanceSessionID(ctx, token, actor.ID); !errors.Is(err, ErrSessionUnavailable) {
		t.Fatal("二次校验也应区分会话读取争用", err)
	}
	if _, err := writer.ExecContext(ctx, `ROLLBACK`); err != nil {
		t.Fatal(err)
	}
	if again, err := data.SessionContext(ctx, token); err != nil || again.ID != actor.ID {
		t.Fatal("数据库恢复后原会话不可用", again, err)
	}
}

func TestPasswordLimitsCountUnicodeCharacters(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.CreateAdmin("admin", strings.Repeat("界", 11)); err == nil {
		t.Fatal("11 个字符的密码应被拒绝")
	}
	if err := store.CreateAdmin("admin", strings.Repeat("界", 12)); err != nil {
		t.Fatalf("12 个字符的密码应被接受：%v", err)
	}
}

func TestOpenDatabaseWithURIPunctuation(t *testing.T) {
	name := "配置 # %2f"
	if runtime.GOOS != "windows" {
		name += " ?mode=ro"
	}
	dir := filepath.Join(t.TempDir(), name)
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "panel.sqlite")
	openPath := path
	if runtime.GOOS == "windows" {
		openPath = `\\?\` + path
		if strings.HasPrefix(path, `\\`) {
			openPath = `\\?\UNC\` + strings.TrimPrefix(path, `\\`)
		}
	}
	data, err := Open(openPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("没有打开指定的数据库文件：%v", err)
	}
}

func TestMigrationsAreIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	first, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	var version int
	if err := second.db.QueryRow("SELECT version FROM schema_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	if version != SchemaVersion {
		t.Fatalf("迁移版本=%d，期望=%d", version, SchemaVersion)
	}
	var taskTable int
	if err := second.db.QueryRow("SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'panel_tasks'").Scan(&taskTable); err != nil || taskTable != 1 {
		t.Fatalf("面板任务表缺失：count=%d err=%v", taskTable, err)
	}
	var rows int
	if err := second.db.QueryRow("SELECT COUNT(*) FROM schema_version").Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("迁移标记行数=%d err=%v", rows, err)
	}
}
