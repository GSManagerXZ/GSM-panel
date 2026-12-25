package paneldb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// Tx 只供一次写入回调同步使用。连接、提交和回滚由 Write 管理。
type Tx interface {
	Exec(string, ...any) (sql.Result, error)
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	Query(string, ...any) (*sql.Rows, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRow(string, ...any) *sql.Row
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type transaction struct {
	Tx
	ctx context.Context
}

func (t transaction) Exec(query string, args ...any) (sql.Result, error) {
	return t.ExecContext(t.ctx, query, args...)
}

func (t transaction) Query(query string, args ...any) (*sql.Rows, error) {
	return t.QueryContext(t.ctx, query, args...)
}

func (t transaction) QueryRow(query string, args ...any) *sql.Row {
	return t.QueryRowContext(t.ctx, query, args...)
}

type DB struct {
	write *sql.DB
	name  string
}

// Open 先原子迁移，再尝试切换 WAL，最后打开物理只读连接池。
func Open(path string, migrate func(Tx) error) (*DB, *sql.DB, error) {
	if path == "" {
		return nil, nil, fmt.Errorf("未指定 SQLite 数据库路径")
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, nil, fmt.Errorf("解析 SQLite 数据库路径失败：%w", err)
	}
	dsn := "file:" + (&url.URL{Path: path}).EscapedPath() + "?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"
	writer, err := sql.Open("sqlite", dsn+"&_pragma=secure_delete(ON)&_txlock=immediate")
	if err != nil {
		return nil, nil, fmt.Errorf("打开 SQLite 数据库 %q 失败：%w", path, err)
	}
	writer.SetMaxOpenConns(1)
	db := &DB{write: writer, name: filepath.Base(path)}
	var reader *sql.DB
	success := false
	defer func() {
		if !success {
			_ = writer.Close()
			if reader != nil {
				_ = reader.Close()
			}
		}
	}()
	ctx := context.Background()
	if err := db.Write(ctx, "Migrate", migrate); err != nil {
		return nil, nil, fmt.Errorf("初始化 SQLite 数据库 %q 失败：%w", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, nil, fmt.Errorf("设置 SQLite 数据库文件权限失败：%w", err)
	}
	db.tryWAL(ctx)
	reader, err = sql.Open("sqlite", dsn+"&mode=ro&_pragma=query_only(ON)")
	if err == nil {
		err = reader.PingContext(ctx)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("打开 SQLite 只读连接失败：%w", err)
	}
	success = true
	return db, reader, nil
}

func (db *DB) Close() error { return db.write.Close() }

func (db *DB) tryWAL(ctx context.Context) {
	// 持久日志模式只能在事务外切换，不放入连接初始 PRAGMA，避免新连接争锁。
	var journal string
	if err := db.write.QueryRowContext(ctx, `PRAGMA journal_mode=WAL`).Scan(&journal); err != nil || !strings.EqualFold(journal, "wal") {
		slog.WarnContext(ctx, "SQLite 未能启用 WAL；继续沿用数据库的日志模式", "database", db.name, "mode", journal, "error", err)
	}
}

func ErrorCode(err error) int {
	var e *sqlite.Error
	if errors.As(err, &e) {
		return e.Code()
	}
	return 0
}

func IsBusy(err error) bool {
	code := ErrorCode(err) & 0xff // 扩展错误码保留低位主码。
	return code == sqlite3.SQLITE_BUSY || code == sqlite3.SQLITE_LOCKED
}

func (db *DB) Write(ctx context.Context, operation string, fn func(Tx) error) (err error) {
	started := time.Now()
	var queue, lock, body, commit time.Duration
	phase := "queue"
	defer func() {
		level := slog.LevelDebug
		if time.Since(started) >= 500*time.Millisecond || IsBusy(err) {
			level = slog.LevelWarn
		}
		slog.Log(ctx, level, "SQLite 写入耗时", "database", db.name, "operation", operation,
			"phase", phase, "queue", queue, "lock", lock, "body", body, "commit", commit,
			"failed", err != nil, "sqliteCode", ErrorCode(err))
	}()
	conn, err := db.write.Conn(ctx)
	queue = time.Since(started)
	if err != nil {
		return fmt.Errorf("等待 SQLite 写入 %s 失败：%w", operation, err)
	}
	defer conn.Close()
	phase = "lock"
	stage := time.Now()
	tx, err := conn.BeginTx(ctx, nil)
	lock = time.Since(stage)
	if err != nil {
		return fmt.Errorf("获取 SQLite 写锁 %s 失败：%w", operation, err)
	}
	defer tx.Rollback()
	if err := ctx.Err(); err != nil {
		return err
	}
	phase = "body"
	stage = time.Now()
	err = fn(transaction{Tx: tx, ctx: ctx})
	body = time.Since(stage)
	if err != nil {
		return err
	}
	phase = "commit"
	stage = time.Now()
	err = tx.Commit()
	commit = time.Since(stage)
	if err != nil {
		return fmt.Errorf("提交 SQLite 写入 %s 失败；请按原操作核对结果：%w", operation, err)
	}
	phase = "done"
	return nil
}

func (db *DB) Exec(ctx context.Context, operation, query string, args ...any) (sql.Result, error) {
	var result sql.Result
	err := db.Write(ctx, operation, func(tx Tx) error {
		var err error
		result, err = tx.ExecContext(ctx, query, args...)
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}
