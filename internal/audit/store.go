package audit

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

const (
	applicationID = 0x47534155 // GSAU
	schemaVersion = 1
	entryColumns  = `id, occurred_at_ns, user_id, username, requester_ip, operation, operation_label, transport, method, route, status, duration_ms, outcome`
)

type Entry struct {
	ID             int64
	OccurredAt     time.Time
	UserID         int64
	Username       string
	RequesterIP    string
	Operation      string
	OperationLabel string
	Transport      string
	Method         string
	Route          string
	Status         int
	DurationMS     int64
	Outcome        string
	TargetID       string
}

type Store struct {
	db        *sql.DB
	retention time.Duration
}

func Open(path string, retention time.Duration) (*Store, error) {
	if retention <= 0 {
		return nil, fmt.Errorf("打开审计数据库失败：保留期必须大于零")
	}
	if path == "" {
		return nil, fmt.Errorf("打开审计数据库失败：未指定数据库路径")
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("解析审计数据库路径失败：%w", err)
	}
	// Windows 原样路径中的问号和文件名中的 URI 特殊字符必须按路径编码。
	dsn := "file:" + (&url.URL{Path: path}).EscapedPath() + "?_pragma=busy_timeout(5000)&_pragma=secure_delete(ON)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开审计数据库 %q 失败：%w", path, err)
	}
	db.SetMaxOpenConns(1)
	if err := initSchema(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("初始化审计数据库 %q 失败：%w", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("设置审计数据库文件权限失败：%w", err)
	}
	return &Store{db: db, retention: retention}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func initSchema(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("开始审计库迁移事务失败：%w", err)
	}
	defer tx.Rollback()

	var appID, version int
	if err := tx.QueryRow(`PRAGMA application_id`).Scan(&appID); err != nil {
		return fmt.Errorf("读取审计库标识失败：%w", err)
	}
	if err := tx.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return fmt.Errorf("读取审计库版本失败：%w", err)
	}
	switch {
	case appID == applicationID && version == schemaVersion:
		var labelColumn int
		if err := tx.QueryRow(`SELECT count(*) FROM pragma_table_info('entries') WHERE name = 'operation_label'`).Scan(&labelColumn); err != nil {
			return fmt.Errorf("检查审计库事件字段失败：%w", err)
		}
		if labelColumn == 0 {
			// 只加列且保留默认值，旧程序仍可打开数据库和写入请求记录。
			if _, err := tx.Exec(`ALTER TABLE entries ADD COLUMN operation_label TEXT NOT NULL DEFAULT ''`); err != nil {
				return fmt.Errorf("新增审计库事件字段失败：%w", err)
			}
			return tx.Commit()
		}
		return nil
	case appID != 0 && appID != applicationID:
		return fmt.Errorf("数据库标识不匹配，不是面板审计库")
	case version != 0 || appID != 0:
		return fmt.Errorf("不支持审计库版本 %d，当前仅支持版本 %d", version, schemaVersion)
	}

	var objects int
	if err := tx.QueryRow(`SELECT count(*) FROM sqlite_schema`).Scan(&objects); err != nil {
		return fmt.Errorf("识别已有数据库结构失败：%w", err)
	}
	if objects != 0 {
		return fmt.Errorf("已有数据库未标记为面板审计库，不进行初始化")
	}
	// 清理旧记录后不能复用 ID，否则已发出的游标或详情链接可能指向新记录。
	if _, err := tx.Exec(`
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
 target_id TEXT NOT NULL DEFAULT '',
 operation_label TEXT NOT NULL DEFAULT ''
);
CREATE INDEX entries_user_id ON entries(user_id, id);
CREATE INDEX entries_occurred_at ON entries(occurred_at_ns);
`); err != nil {
		return fmt.Errorf("创建审计表和索引失败：%w", err)
	}
	if _, err := tx.Exec(fmt.Sprintf(`PRAGMA application_id = %d; PRAGMA user_version = %d`, applicationID, schemaVersion)); err != nil {
		return fmt.Errorf("写入审计库标识和版本失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交审计库迁移失败：%w", err)
	}
	return nil
}

func (s *Store) Record(ctx context.Context, entry Entry) error {
	return s.record(ctx, entry, false)
}

// RecordOnce is for durable transitions with a stable, non-reused target ID.
func (s *Store) RecordOnce(ctx context.Context, entry Entry) error {
	if entry.TargetID == "" {
		return fmt.Errorf("写入幂等审计记录失败：缺少目标编号")
	}
	return s.record(ctx, entry, true)
}

func (s *Store) record(ctx context.Context, entry Entry, once bool) error {
	occurredAt := entry.OccurredAt
	if occurredAt.IsZero() {
		occurredAt = time.Now()
	}
	occurredAtNS := occurredAt.UnixNano()
	if !time.Unix(0, occurredAtNS).Equal(occurredAt) {
		return fmt.Errorf("写入审计记录失败：发生时间超出可存储范围")
	}
	query := `INSERT INTO entries
 (occurred_at_ns, user_id, username, requester_ip, operation, operation_label, transport, method, route, status, duration_ms, outcome, target_id)
 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`
	args := []any{occurredAtNS, entry.UserID, entry.Username, entry.RequesterIP, entry.Operation, entry.OperationLabel, entry.Transport,
		entry.Method, entry.Route, entry.Status, entry.DurationMS, entry.Outcome, entry.TargetID}
	if once {
		query += ` WHERE NOT EXISTS (SELECT 1 FROM entries WHERE operation=? AND target_id=?)`
		args = append(args, entry.Operation, entry.TargetID)
	}
	_, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("写入审计记录失败：%w", err)
	}
	return nil
}

type Filter struct {
	UserID   int64
	From, To *time.Time
}

func (f Filter) Valid() bool {
	for _, bound := range []*time.Time{f.From, f.To} {
		if bound != nil && !time.Unix(0, bound.UnixNano()).Equal(*bound) {
			return false
		}
	}
	return f.From == nil || f.To == nil || f.From.Before(*f.To)
}

// Snapshot 固定导出的留存起点和记录上界，各批独立读取。
type Snapshot struct {
	Filter
	cutoff, maxID int64
}

func (s *Store) Snapshot(ctx context.Context, filter Filter) (Snapshot, error) {
	snapshot := Snapshot{Filter: filter, cutoff: s.cutoff()}
	err := s.db.QueryRowContext(ctx, `SELECT coalesce(max(id), 0) FROM entries`).Scan(&snapshot.maxID)
	if err != nil {
		return Snapshot{}, fmt.Errorf("读取审计记录导出上界失败：%w", err)
	}
	return snapshot, nil
}

func (s *Store) List(ctx context.Context, userID, before int64, limit int) ([]Entry, error) {
	return s.ListFiltered(ctx, Filter{UserID: userID}, before, limit)
}

func (s *Store) ListFiltered(ctx context.Context, filter Filter, before int64, limit int) ([]Entry, error) {
	return s.list(ctx, Snapshot{Filter: filter, cutoff: s.cutoff()}, before, limit, false)
}

func (s *Store) ListSnapshot(ctx context.Context, snapshot Snapshot, before int64, limit int) ([]Entry, error) {
	return s.list(ctx, snapshot, before, limit, true)
}

func (s *Store) list(ctx context.Context, snapshot Snapshot, before int64, limit int, detail bool) ([]Entry, error) {
	if limit < 1 || limit > 101 {
		return nil, fmt.Errorf("查询审计记录失败：单次查询条数必须在 1 至 101 之间")
	}
	from := snapshot.cutoff
	if snapshot.From != nil {
		from = max(from, snapshot.From.UnixNano())
	}
	target := `''`
	if detail {
		target = `target_id`
	}
	query := `SELECT ` + entryColumns + `, ` + target + ` FROM entries WHERE occurred_at_ns >= ? AND operation_label <> ''`
	args := []any{from}
	if snapshot.To != nil {
		query += ` AND occurred_at_ns < ?`
		args = append(args, snapshot.To.UnixNano())
	}
	if snapshot.UserID != 0 {
		query += ` AND user_id = ?`
		args = append(args, snapshot.UserID)
	}
	if detail {
		query += ` AND id <= ?`
		args = append(args, snapshot.maxID)
	}
	if before != 0 {
		query += ` AND id < ?`
		args = append(args, before)
	}
	query += ` ORDER BY id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("查询审计记录失败：%w", err)
	}
	defer rows.Close()
	entries := make([]Entry, 0, limit)
	for rows.Next() {
		entry, err := scanEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("读取审计记录失败：%w", err)
		}
		entries = append(entries, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历审计记录失败：%w", err)
	}
	return entries, nil
}

func (s *Store) Get(ctx context.Context, id, userID int64) (Entry, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+entryColumns+`, target_id FROM entries
 WHERE id = ? AND occurred_at_ns >= ? AND operation_label <> '' AND (? = 0 OR user_id = ?)`, id, s.cutoff(), userID, userID)
	entry, err := scanEntry(row)
	if err != nil && err != sql.ErrNoRows {
		return Entry{}, fmt.Errorf("读取审计记录详情失败：%w", err)
	}
	return entry, err
}

func scanEntry(row interface{ Scan(...any) error }) (Entry, error) {
	var entry Entry
	var occurredAtNS int64
	if err := row.Scan(&entry.ID, &occurredAtNS, &entry.UserID, &entry.Username, &entry.RequesterIP,
		&entry.Operation, &entry.OperationLabel, &entry.Transport, &entry.Method, &entry.Route, &entry.Status, &entry.DurationMS,
		&entry.Outcome, &entry.TargetID); err != nil {
		return Entry{}, err
	}
	entry.OccurredAt = time.Unix(0, occurredAtNS).UTC()
	return entry, nil
}

func (s *Store) cutoff() int64 { return time.Now().Add(-s.retention).UnixNano() }

func (s *Store) Prune(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM entries WHERE occurred_at_ns < ?`, s.cutoff()); err != nil {
		return fmt.Errorf("清理过期审计记录失败：%w", err)
	}
	return nil
}
