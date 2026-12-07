package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

var (
	ErrTaskNotFound      = errors.New("任务不存在")
	ErrTaskStateChanged  = errors.New("任务状态已变化，或进度不能倒退")
	ErrTaskOwnerInactive = errors.New("创建面板任务失败：账号不存在或已封禁")
)

type Task struct {
	ID         int64
	OwnerID    int64
	Username   string
	Type       string
	Title      string
	Status     string
	Progress   int
	Message    string
	Error      string
	CreatedAt  time.Time
	UpdatedAt  time.Time
	StartedAt  *time.Time
	FinishedAt *time.Time
}

func (s *Store) CreateTask(ctx context.Context, ownerID int64, taskType, title string) (Task, error) {
	if ownerID < 1 {
		return Task{}, fmt.Errorf("创建面板任务失败：账号编号必须为正整数")
	}
	if !validTaskType(taskType) {
		return Task{}, fmt.Errorf("创建面板任务失败：任务类型须为 1 到 64 个小写字母、数字、点、下划线或连字符")
	}
	if !validTaskText(title, 256) {
		return Task{}, fmt.Errorf("创建面板任务失败：任务标题不能为空且不能超过 256 个字符")
	}
	now := time.Now().UTC()
	title = strings.TrimSpace(title)
	task := Task{OwnerID: ownerID, Type: taskType, Title: title, Status: "queued", CreatedAt: now, UpdatedAt: now}
	err := s.db.QueryRowContext(ctx, `INSERT INTO panel_tasks(owner_id, task_type, title, status, created_at_ns, updated_at_ns)
SELECT u.id, ?, ?, 'queued', ?, ? FROM users u
WHERE u.id = ? AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = u.id AND locked_password_hash IS NOT NULL)
RETURNING id, (SELECT username FROM users WHERE id = panel_tasks.owner_id) AS username`, taskType, title, now.UnixNano(), now.UnixNano(), ownerID).Scan(&task.ID, &task.Username)
	if errors.Is(err, sql.ErrNoRows) {
		return Task{}, ErrTaskOwnerInactive
	}
	if err != nil {
		return Task{}, fmt.Errorf("保存面板任务失败：%w", err)
	}
	return task, nil
}

func (s *Store) StartTask(ctx context.Context, id int64) error {
	if id < 1 {
		return fmt.Errorf("开始面板任务失败：任务编号必须为正整数")
	}
	now := time.Now().UTC().UnixNano()
	return s.updateTask(ctx, id, `UPDATE panel_tasks SET status = 'running', started_at_ns = ?, updated_at_ns = ?, error = ''
WHERE id = ? AND status = 'queued'`, now, now, id)
}

func (s *Store) UpdateTaskProgress(ctx context.Context, id int64, progress int, message string) error {
	if id < 1 || progress < 0 || progress > 99 {
		return fmt.Errorf("更新面板任务进度失败：任务编号须为正整数，进度须为 0 到 99")
	}
	if !validTaskValue(message, 512) {
		return fmt.Errorf("更新面板任务进度失败：状态说明不能超过 512 个字符")
	}
	now := time.Now().UTC().UnixNano()
	return s.updateTask(ctx, id, `UPDATE panel_tasks SET progress = ?, message = ?, updated_at_ns = ?
WHERE id = ? AND status = 'running' AND progress <= ?`, progress, message, now, id, progress)
}

func (s *Store) CompleteTask(ctx context.Context, id int64, message string) error {
	if id < 1 || !validTaskValue(message, 512) {
		return fmt.Errorf("完成面板任务失败：任务编号须为正整数，状态说明不能超过 512 个字符")
	}
	now := time.Now().UTC().UnixNano()
	return s.updateTask(ctx, id, `UPDATE panel_tasks SET status = 'succeeded', progress = 100, message = COALESCE(NULLIF(?, ''), message), error = '', updated_at_ns = ?, finished_at_ns = ?
WHERE id = ? AND status = 'running'`, message, now, now, id)
}

func (s *Store) FailTask(ctx context.Context, id int64, message, failure string) error {
	if id < 1 || !validTaskValue(message, 512) || !validTaskText(failure, 1024) {
		return fmt.Errorf("结束面板任务失败：任务编号须为正整数，状态说明最多 512 个字符且失败原因最多 1024 个字符并且不能为空")
	}
	return s.endUnfinishedTask(ctx, id, "failed", message, failure)
}

func (s *Store) InterruptTask(ctx context.Context, id int64, reason string) error {
	if id < 1 || !validTaskText(reason, 1024) {
		return fmt.Errorf("中断面板任务失败：任务编号须为正整数，中断原因须为 1 到 1024 个字符")
	}
	return s.endUnfinishedTask(ctx, id, "interrupted", "", reason)
}

func (s *Store) endUnfinishedTask(ctx context.Context, id int64, status, message, failure string) error {
	now := time.Now().UTC().UnixNano()
	return s.updateTask(ctx, id, `UPDATE panel_tasks SET status = ?, message = COALESCE(NULLIF(?, ''), message), error = ?, updated_at_ns = ?, finished_at_ns = ?
WHERE id = ? AND status IN ('queued', 'running')`, status, message, failure, now, now, id)
}

func (s *Store) InterruptUnfinishedTasks(ctx context.Context) error {
	now := time.Now().UTC().UnixNano()
	_, err := s.db.ExecContext(ctx, `UPDATE panel_tasks SET status = 'interrupted', error = '面板重启时任务尚未结束，执行结果不确定', updated_at_ns = ?, finished_at_ns = ?
WHERE status IN ('queued', 'running')`, now, now)
	if err != nil {
		return fmt.Errorf("恢复未完成面板任务状态失败：%w", err)
	}
	return nil
}

func (s *Store) ListTasks(ctx context.Context, ownerID, before int64, limit int) ([]Task, error) {
	if ownerID < 0 || before < 0 || limit < 1 || limit > 101 {
		return nil, fmt.Errorf("查询面板任务失败：用户编号、游标或查询条数无效")
	}
	query := `SELECT t.id, t.owner_id, u.username, t.task_type, t.title, t.status, t.progress, t.message, t.error,
 t.created_at_ns, t.updated_at_ns, t.started_at_ns, t.finished_at_ns
FROM panel_tasks t JOIN users u ON u.id = t.owner_id WHERE 1 = 1`
	args := make([]any, 0, 3)
	if ownerID != 0 {
		query += ` AND t.owner_id = ?`
		args = append(args, ownerID)
	}
	if before != 0 {
		query += ` AND t.id < ?`
		args = append(args, before)
	}
	query += ` ORDER BY t.id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("查询面板任务失败：%w", err)
	}
	defer rows.Close()
	tasks := make([]Task, 0, limit)
	for rows.Next() {
		task, err := scanTask(rows)
		if err != nil {
			return nil, fmt.Errorf("读取面板任务失败：%w", err)
		}
		tasks = append(tasks, task)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历面板任务失败：%w", err)
	}
	return tasks, nil
}

func (s *Store) updateTask(ctx context.Context, id int64, query string, args ...any) error {
	result, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("更新面板任务失败：%w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("核对面板任务更新结果失败：%w", err)
	}
	if affected == 1 {
		return nil
	}
	var exists int
	if err := s.db.QueryRowContext(ctx, "SELECT 1 FROM panel_tasks WHERE id = ?", id).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return ErrTaskNotFound
	} else if err != nil {
		return fmt.Errorf("核对面板任务状态失败：%w", err)
	}
	return ErrTaskStateChanged
}

func validTaskType(value string) bool {
	if len(value) == 0 || len(value) > 64 {
		return false
	}
	for _, char := range value {
		if !(char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || char == '.' || char == '_' || char == '-') {
			return false
		}
	}
	return true
}

func validTaskText(value string, maxRunes int) bool {
	return strings.TrimSpace(value) != "" && validTaskValue(value, maxRunes)
}

func validTaskValue(value string, maxRunes int) bool {
	return !strings.ContainsRune(value, 0) && utf8.ValidString(value) && utf8.RuneCountInString(value) <= maxRunes
}

func scanTask(row interface{ Scan(...any) error }) (Task, error) {
	var task Task
	var createdAt, updatedAt int64
	var startedAt, finishedAt sql.NullInt64
	if err := row.Scan(&task.ID, &task.OwnerID, &task.Username, &task.Type, &task.Title, &task.Status, &task.Progress,
		&task.Message, &task.Error, &createdAt, &updatedAt, &startedAt, &finishedAt); err != nil {
		return Task{}, err
	}
	task.CreatedAt = time.Unix(0, createdAt).UTC()
	task.UpdatedAt = time.Unix(0, updatedAt).UTC()
	if startedAt.Valid {
		value := time.Unix(0, startedAt.Int64).UTC()
		task.StartedAt = &value
	}
	if finishedAt.Valid {
		value := time.Unix(0, finishedAt.Int64).UTC()
		task.FinishedAt = &value
	}
	return task, nil
}
