package audit

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

const testRetention = 7 * 24 * time.Hour

func openTestStore(t *testing.T, path string) *Store {
	t.Helper()
	s, err := Open(path, testRetention)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return s
}

func TestPersistenceAndSQLitePath(t *testing.T) {
	name := "审计 日志%#&.sqlite"
	if runtime.GOOS != "windows" {
		name = "审计 日志%#&?.sqlite"
	}
	path := filepath.Join(t.TempDir(), name)
	openPath := path
	if runtime.GOOS == "windows" {
		openPath = `\\?\` + path
		if strings.HasPrefix(path, `\\`) {
			openPath = `\\?\UNC\` + strings.TrimPrefix(path, `\\`)
		}
	}
	s := openTestStore(t, openPath)
	entry := Entry{
		OccurredAt: time.Now().UTC(), UserID: 7, Username: "test'admin", RequesterIP: "2001:db8::123",
		Operation: "readStatus", OperationLabel: "查询面板状态", Transport: "rest", Method: "GET", Route: "/api/status",
		Status: 200, DurationMS: 5, Outcome: "ok", TargetID: "test-key-id",
	}
	ctx := context.Background()
	if err := s.Record(ctx, entry); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	s = openTestStore(t, path)
	got, err := s.Get(ctx, 1, 7)
	entry.ID = 1
	if err != nil || got != entry {
		t.Fatalf("重开后的记录 = %+v, %v；期望 %+v", got, err, entry)
	}
	entries, err := s.List(ctx, 7, 0, 1)
	if err != nil || len(entries) != 1 || entries[0].TargetID != "" {
		t.Fatalf("列表不应返回目标编号：%+v, %v", entries, err)
	}
}

func TestListPaginationAndOwnership(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t, filepath.Join(t.TempDir(), "audit.sqlite"))
	for _, userID := range []int64{7, 0, 8, 7, 8, 7} {
		if err := s.Record(ctx, Entry{UserID: userID, OperationLabel: "显式操作"}); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		userID, before int64
		limit          int
		want           []int64
	}{
		{0, 0, 101, []int64{6, 5, 4, 3, 2, 1}},
		{7, 0, 2, []int64{6, 4}},
		{7, 4, 2, []int64{1}},
		{8, 6, 2, []int64{5, 3}},
		{9, 0, 2, []int64{}},
	} {
		entries, err := s.List(ctx, tc.userID, tc.before, tc.limit)
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]int64, 0, len(entries))
		for _, entry := range entries {
			ids = append(ids, entry.ID)
		}
		if !slices.Equal(ids, tc.want) {
			t.Fatalf("查询用户 %d、游标 %d = %v；期望 %v", tc.userID, tc.before, ids, tc.want)
		}
	}
	for _, tc := range []struct{ id, userID int64 }{{3, 7}, {2, 7}, {7, 0}} {
		if _, err := s.Get(ctx, tc.id, tc.userID); err != sql.ErrNoRows {
			t.Fatalf("读取用户 %d 的记录 %d：%v；期望 sql.ErrNoRows", tc.userID, tc.id, err)
		}
	}
	if entry, err := s.Get(ctx, 2, 0); err != nil || entry.UserID != 0 {
		t.Fatalf("不限制归属时读取匿名记录 = %+v, %v", entry, err)
	}
	for _, limit := range []int{-1, 0, 102} {
		if _, err := s.List(ctx, 0, 0, limit); err == nil {
			t.Fatalf("接受无效分页上限 %d", limit)
		}
	}
}

func TestExpirationAndPrune(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t, filepath.Join(t.TempDir(), "audit.sqlite"))
	for _, age := range []time.Duration{0, testRetention - time.Hour, testRetention + time.Hour} {
		if err := s.Record(ctx, Entry{UserID: 7, OperationLabel: "显式操作", OccurredAt: time.Now().Add(-age)}); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := s.List(ctx, 7, 0, 101)
	if err != nil || len(entries) != 2 || entries[0].ID != 2 || entries[1].ID != 1 {
		t.Fatalf("清理前的可见记录 = %+v, %v", entries, err)
	}
	if _, err := s.Get(ctx, 3, 7); err != sql.ErrNoRows {
		t.Fatalf("清理前读取过期记录：%v；期望 sql.ErrNoRows", err)
	}
	var count int
	if err := s.db.QueryRow(`SELECT count(*) FROM entries`).Scan(&count); err != nil || count != 3 {
		t.Fatalf("清理前物理记录数 = %d, %v；期望 3", count, err)
	}
	for range 2 {
		if err := s.Prune(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.db.QueryRow(`SELECT count(*) FROM entries`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("清理后物理记录数 = %d, %v；期望 2", count, err)
	}
	if err := s.Record(ctx, Entry{UserID: 7, OperationLabel: "新操作"}); err != nil {
		t.Fatal(err)
	}
	entries, err = s.List(ctx, 7, 0, 1)
	if err != nil || len(entries) != 1 || entries[0].ID != 4 {
		t.Fatalf("清理后新记录 ID 必须递增，查询结果 = %+v, %v", entries, err)
	}
}

func TestExportSnapshotDoesNotShiftDuringConcurrentWriteAndPrune(t *testing.T) {
	s := openTestStore(t, filepath.Join(t.TempDir(), "audit.sqlite"))
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	for range 3 {
		if err := s.Record(ctx, Entry{OperationLabel: "原记录"}); err != nil {
			t.Fatal(err)
		}
	}
	started, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	var ids []int64
	go func() {
		done <- s.VisitSnapshot(ctx, Filter{}, func(entry Entry) error {
			ids = append(ids, entry.ID)
			if len(ids) == 1 {
				close(started)
				select {
				case <-release:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		})
	}()
	select {
	case <-started:
	case err := <-done:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", `UPDATE entries SET occurred_at_ns=0 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if err := s.Prune(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Record(ctx, Entry{OperationLabel: "新记录"}); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; err != nil || !slices.Equal(ids, []int64{3, 2, 1}) {
		t.Fatalf("导出在新增和清理时必须保留原快照：%v，%v", ids, err)
	}
}

func TestLegacyRequestRecordsArePreservedButHidden(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(fmt.Sprintf(`
PRAGMA application_id = %d;
PRAGMA user_version = %d;
CREATE TABLE entries (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 occurred_at_ns INTEGER NOT NULL,
 user_id INTEGER NOT NULL,
 username TEXT NOT NULL,
 requester_ip TEXT NOT NULL,
 operation TEXT NOT NULL,
 transport TEXT NOT NULL,
 method TEXT NOT NULL,
 route TEXT NOT NULL,
 status INTEGER NOT NULL,
 duration_ms INTEGER NOT NULL,
 outcome TEXT NOT NULL,
 target_id TEXT NOT NULL DEFAULT ''
);
INSERT INTO entries (occurred_at_ns, user_id, username, requester_ip, operation, transport, method, route, status, duration_ms, outcome)
VALUES (%d, 9, 'legacy', '127.0.0.1', 'getStatus', 'rest', 'GET', '/api/v1/status', 200, 1, 'success');`, applicationID, schemaVersion, time.Now().UnixNano()))
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	s := openTestStore(t, path)
	entries, err := s.List(context.Background(), 0, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("历史请求记录不应出现在操作列表：%+v，%v", entries, err)
	}
	var count int
	if err := s.db.QueryRow(`SELECT count(*) FROM entries`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("迁移不应删除历史记录：count=%d，err=%v", count, err)
	}
	if err := s.Record(context.Background(), Entry{Operation: "createAPIKey", OperationLabel: "创建 API 令牌：「部署」"}); err != nil {
		t.Fatal(err)
	}
	entries, err = s.List(context.Background(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "createAPIKey" || entries[0].OperationLabel != "创建 API 令牌：「部署」" {
		t.Fatalf("新增显式操作没有显示：%+v，%v", entries, err)
	}
	if _, err := s.Get(context.Background(), 1, 0); err != sql.ErrNoRows {
		t.Fatalf("历史请求记录不应可作为操作详情读取：%v", err)
	}
}

func TestOpenRejectsForeignAndFutureSchemas(t *testing.T) {
	for _, tc := range []struct {
		name, setup, check string
		want               int
	}{
		{"other", `CREATE TABLE users (id INTEGER PRIMARY KEY)`, `SELECT count(*) FROM sqlite_schema`, 1},
		{"future", `PRAGMA application_id = 0x47534155; PRAGMA user_version = 2`, `PRAGMA user_version`, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "audit.sqlite")
			db, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(tc.setup); err != nil {
				t.Fatal(err)
			}
			if s, err := Open(path, testRetention); err == nil {
				_ = s.Close()
				t.Fatal("不应打开不兼容的数据库")
			}
			var got int
			if err := db.QueryRow(tc.check).Scan(&got); err != nil || got != tc.want {
				t.Fatalf("拒绝打开后不应改写原库，查询结果 = %d, %v；期望 %d", got, err, tc.want)
			}
		})
	}
}
