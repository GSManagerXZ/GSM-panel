package paneldb

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	sqlite3 "modernc.org/sqlite/lib"
)

func TestWriteSerializesAndCancelsQueueWithoutBlockingReaders(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	writer, reader, err := Open(path, func(tx Tx) error {
		_, err := tx.Exec(`CREATE TABLE counter (n INTEGER); INSERT INTO counter VALUES (0)`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	defer reader.Close()
	if _, err := reader.Exec(`PRAGMA query_only(OFF); UPDATE counter SET n=10`); ErrorCode(err)&0xff != sqlite3.SQLITE_READONLY {
		t.Fatalf("只读池即使关闭 query_only 也必须拒绝写入：%v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	entered, release, first := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		first <- writer.Write(ctx, "First", func(tx Tx) error {
			if _, err := tx.Exec(`UPDATE counter SET n=1`); err != nil {
				return err
			}
			close(entered)
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
	}()
	select {
	case <-entered:
	case err := <-first:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	var n int
	if err := reader.QueryRowContext(ctx, `SELECT n FROM counter`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("未提交的写入不应阻塞或被读到：%d，%v", n, err)
	}
	queued, cancelQueue := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancelQueue()
	called := false
	if err := writer.Write(queued, "Cancelled", func(Tx) error { called = true; return nil }); !errors.Is(err, context.DeadlineExceeded) || called {
		t.Fatalf("排队取消后不能运行回调：%t，%v", called, err)
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Exec(ctx, "Increment", `UPDATE counter SET n=n+1`); err != nil {
		t.Fatal(err)
	}
	if err := reader.QueryRowContext(ctx, `SELECT n FROM counter`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("后续写入应见到已提交的值：%d，%v", n, err)
	}
}

func TestWriteRollbackAfterRealCommitFailure(t *testing.T) {
	writer, reader, err := Open(filepath.Join(t.TempDir(), "audit.sqlite"), func(tx Tx) error {
		_, err := tx.Exec(`CREATE TABLE parents(id INTEGER PRIMARY KEY);
 CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	defer reader.Close()
	ctx := t.Context()
	if result, err := writer.Exec(ctx, "BadChild", `INSERT INTO children VALUES (1)`); err == nil || result != nil {
		t.Fatalf("提交失败时不能返回成功结果：%v，%v", result, err)
	}
	var count int
	if err := reader.QueryRow(`SELECT count(*) FROM children`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("提交失败后数据未回滚：%d，%v", count, err)
	}
	if _, err := writer.Exec(ctx, "ValidFamily", `INSERT INTO parents VALUES (1); INSERT INTO children VALUES (1)`); err != nil {
		t.Fatalf("提交失败后写连接不可复用：%v", err)
	}
}

func TestJournalFallsBackWhenAnotherReaderPreventsWAL(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	foreign, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath())
	if err != nil {
		t.Fatal(err)
	}
	defer foreign.Close()
	if _, err := foreign.Exec(`CREATE TABLE fixture (n INTEGER); INSERT INTO fixture VALUES (1)`); err != nil {
		t.Fatal(err)
	}
	tx, err := foreign.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var n int
	if err := tx.QueryRow(`SELECT n FROM fixture`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	dsn := "file:" + (&url.URL{Path: path}).EscapedPath()
	pool, err := sql.Open("sqlite", dsn+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	writer := &DB{write: pool, name: "legacy.sqlite"}
	defer writer.Close()
	writer.tryWAL(ctx)
	reader, err := sql.Open("sqlite", dsn+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var mode string
	if err := reader.QueryRow(`PRAGMA journal_mode`).Scan(&mode); err != nil || mode != "delete" {
		t.Fatalf("WAL 切换失败后应沿用原模式：%q，%v", mode, err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Exec(ctx, "WriteInFallback", `UPDATE fixture SET n=n+1`); err != nil {
		t.Fatal(err)
	}
}
