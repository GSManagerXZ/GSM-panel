package audit

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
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
	sql       *paneldb.DB
	retention time.Duration
}

func Open(path string, retention time.Duration) (*Store, error) {
	if retention <= 0 {
		return nil, fmt.Errorf("打开审计数据库失败：保留期必须大于零")
	}
	if path == "" {
		return nil, fmt.Errorf("打开审计数据库失败：未指定数据库路径")
	}
	writer, reader, err := paneldb.Open(path, initSchema)
	if err != nil {
		return nil, fmt.Errorf("打开审计数据库失败：%w", err)
	}
	return &Store{db: reader, sql: writer, retention: retention}, nil
}

func (s *Store) Close() error { return errors.Join(s.db.Close(), s.sql.Close()) }

func initSchema(tx paneldb.Tx) error {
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
	operation := "Record"
	if once {
		operation = "RecordOnce"
	}
	_, err := s.sql.Exec(ctx, operation, query, args...)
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

func (s *Store) List(ctx context.Context, userID, before int64, limit int) ([]Entry, error) {
	return s.ListFiltered(ctx, Filter{UserID: userID}, before, limit)
}

func (s *Store) ListFiltered(ctx context.Context, filter Filter, before int64, limit int) ([]Entry, error) {
	if limit < 1 || limit > 101 {
		return nil, fmt.Errorf("查询审计记录失败：单次查询条数必须在 1 至 101 之间")
	}
	entries := make([]Entry, 0, limit)
	err := s.visit(ctx, filter, before, limit, func(entry Entry) error {
		entries = append(entries, entry)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return entries, nil
}

// VisitSnapshot 用一次 SELECT 固定导出快照；调用方仅暂存到本地，不向客户端传输。
func (s *Store) VisitSnapshot(ctx context.Context, filter Filter, visit func(Entry) error) error {
	return s.visit(ctx, filter, 0, 0, visit)
}

func (s *Store) visit(ctx context.Context, filter Filter, before int64, limit int, visit func(Entry) error) error {
	from := s.cutoff()
	if filter.From != nil {
		from = max(from, filter.From.UnixNano())
	}
	target := `''`
	if limit == 0 {
		target = `target_id`
	}
	query := `SELECT ` + entryColumns + `, ` + target + ` FROM entries WHERE occurred_at_ns >= ? AND operation_label <> ''`
	args := []any{from}
	if filter.To != nil {
		query += ` AND occurred_at_ns < ?`
		args = append(args, filter.To.UnixNano())
	}
	if filter.UserID != 0 {
		query += ` AND user_id = ?`
		args = append(args, filter.UserID)
	}
	if before != 0 {
		query += ` AND id < ?`
		args = append(args, before)
	}
	query += ` ORDER BY id DESC`
	if limit != 0 {
		query += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("查询审计记录失败：%w", err)
	}
	defer rows.Close()
	for rows.Next() {
		entry, err := scanEntry(rows)
		if err != nil {
			return fmt.Errorf("读取审计记录失败：%w", err)
		}
		if err := visit(entry); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("遍历审计记录失败：%w", err)
	}
	return ctx.Err()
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
	if _, err := s.sql.Exec(ctx, "Prune", `DELETE FROM entries WHERE occurred_at_ns < ?`, s.cutoff()); err != nil {
		return fmt.Errorf("清理过期审计记录失败：%w", err)
	}
	return nil
}
