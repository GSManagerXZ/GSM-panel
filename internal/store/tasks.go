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

const taskHistoryLimit = 100

// u 是任务所属账号；任务编号与列表顺序一致，不随状态更新而改变。
const taskHistoryFloor = `(SELECT id FROM panel_tasks WHERE owner_id = u.id ORDER BY id DESC LIMIT 1 OFFSET ?)`

var (
	ErrTaskNotFound      = errors.New("任务不存在")
	ErrTaskStateChanged  = errors.New("任务状态已变化，或进度不能倒退")
	ErrTaskOwnerInactive = errors.New("创建面板任务失败：账号不存在或已封禁")
)

type Task struct {
	ID               int64
	OwnerID          int64
	Username         string
	Type             string
	Title            string
	Status           string
	Progress         int
	Message          string
	Error            string
	CreatedAt        time.Time
	UpdatedAt        time.Time
	StartedAt        *time.Time
	FinishedAt       *time.Time
	ReleaseSupported bool
	NodeUnresponsive bool

	// 只随实时通知携带；编号小于此值的同账号任务不再显示。
	RetainedFromID int64
	Removed        bool
}

const taskColumns = `t.id,t.owner_id,u.username,t.task_type,t.title,t.status,t.progress,t.message,t.error,
 t.created_at_ns,t.updated_at_ns,t.started_at_ns,t.finished_at_ns,
 EXISTS(SELECT 1 FROM panel_task_links l JOIN panel_task_release_candidates a ON a.external_key=l.external_key WHERE l.task_id=t.id),
 t.status IN ('queued','running') AND EXISTS(
  SELECT 1 FROM panel_task_links l JOIN panel_steam_operations d ON d.id=substr(l.external_key,instr(l.external_key,':')+1)
  WHERE l.task_id=t.id AND substr(l.external_key,1,instr(l.external_key,':')-1) IN ('steam','minecraft')
    AND d.status IN ('pending','running','savingInstance') AND d.mirrored_revision=d.revision
    AND json_type(CAST(d.data AS TEXT),'$.nodeUnresponsive')='true')`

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
	err := s.sql.Write(ctx, "CreateTask", func(tx paneldb.Tx) error {
		err := tx.QueryRowContext(ctx, `INSERT INTO panel_tasks(owner_id, task_type, title, status, created_at_ns, updated_at_ns)
SELECT u.id, ?, ?, 'queued', ?, ? FROM users u
WHERE u.id = ? AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id = u.id AND locked_password_hash IS NOT NULL)
RETURNING id, (SELECT username FROM users WHERE id = panel_tasks.owner_id) AS username`, taskType, title, now.UnixNano(), now.UnixNano(), ownerID).Scan(&task.ID, &task.Username)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrTaskOwnerInactive
		}
		if err != nil {
			return fmt.Errorf("保存面板任务失败：%w", err)
		}
		return pruneTaskHistory(ctx, tx, ownerID)
	})
	if err != nil {
		return Task{}, err
	}
	s.emitTask(ctx, task)
	return task, nil
}

func (s *Store) StartTask(ctx context.Context, id int64) error {
	if id < 1 {
		return fmt.Errorf("开始面板任务失败：任务编号必须为正整数")
	}
	now := time.Now().UTC().UnixNano()
	err := s.updateTask(ctx, id, false, `UPDATE panel_tasks SET status = 'running', started_at_ns = ?, updated_at_ns = ?, error = ''
WHERE id = ? AND status = 'queued'`, now, now, id)
	if err == nil {
		s.notifyTaskByID(ctx, id)
	}
	return err
}

func (s *Store) UpdateTaskProgress(ctx context.Context, id int64, progress int, message string) error {
	if id < 1 || progress < 0 || progress > 99 {
		return fmt.Errorf("更新面板任务进度失败：任务编号须为正整数，进度须为 0 到 99")
	}
	if !validTaskValue(message, 512) {
		return fmt.Errorf("更新面板任务进度失败：状态说明不能超过 512 个字符")
	}
	wouldChange := func(q interface {
		QueryRowContext(context.Context, string, ...any) *sql.Row
	}) (bool, error) {
		var status, currentMessage string
		var currentProgress int
		err := q.QueryRowContext(ctx, `SELECT status, progress, message FROM panel_tasks WHERE id = ?`, id).Scan(&status, &currentProgress, &currentMessage)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return false, ErrTaskNotFound
		case err != nil:
			return false, fmt.Errorf("读取面板任务进度失败：%w", err)
		case status != "running" || currentProgress > progress:
			return false, ErrTaskStateChanged
		default:
			return currentProgress != progress || currentMessage != message, nil
		}
	}
	if change, err := wouldChange(s.db); err != nil || !change {
		return err
	}
	changed := false
	err := s.sql.Write(ctx, "UpdateTaskProgress", func(tx paneldb.Tx) error {
		var err error
		changed, err = wouldChange(tx)
		if err != nil || !changed {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE panel_tasks SET progress = ?, message = ?, updated_at_ns = ? WHERE id = ?`, progress, message, time.Now().UnixNano(), id)
		return err
	})
	if err == nil && changed {
		s.notifyTaskByID(ctx, id)
	}
	return err
}

func (s *Store) CompleteTask(ctx context.Context, id int64, message string) error {
	if id < 1 || !validTaskValue(message, 512) {
		return fmt.Errorf("完成面板任务失败：任务编号须为正整数，状态说明不能超过 512 个字符")
	}
	now := time.Now().UTC().UnixNano()
	err := s.updateTask(ctx, id, true, `UPDATE panel_tasks SET status = 'succeeded', progress = 100, message = COALESCE(NULLIF(?, ''), message), error = '', updated_at_ns = ?, finished_at_ns = ?
WHERE id = ? AND status = 'running'`, message, now, now, id)
	if err == nil {
		s.notifyTaskByID(ctx, id)
	}
	return err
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
	err := s.updateTask(ctx, id, true, `UPDATE panel_tasks SET status = ?, message = COALESCE(NULLIF(?, ''), message), error = ?, updated_at_ns = ?, finished_at_ns = ?
WHERE id = ? AND status IN ('queued', 'running')`, status, message, failure, now, now, id)
	if err == nil {
		s.notifyTaskByID(ctx, id)
	}
	return err
}

func (s *Store) InterruptUnfinishedTasks(ctx context.Context) error {
	return s.sql.Write(ctx, "InterruptUnfinishedTasks", func(tx paneldb.Tx) error {
		now := time.Now().UTC().UnixNano()
		_, err := tx.ExecContext(ctx, `UPDATE panel_tasks SET status = 'interrupted', error = '面板重启时任务尚未结束，执行结果不确定', updated_at_ns = ?, finished_at_ns = ?
WHERE status IN ('queued', 'running')
 AND NOT EXISTS (SELECT 1 FROM panel_task_links l WHERE l.task_id = panel_tasks.id)`, now, now)
		if err != nil {
			return fmt.Errorf("恢复未完成面板任务状态失败：%w", err)
		}
		return pruneTaskHistory(ctx, tx, 0)
	})
}

func pruneTaskHistory(ctx context.Context, tx paneldb.Tx, ownerID int64) error {
	args := []any{taskHistoryLimit - 1}
	filter := ""
	if ownerID != 0 {
		filter = " WHERE u.id = ?"
		args = append(args, ownerID)
	}
	// 在途任务即使不再显示，也要保留执行、进度写入和对账所需的状态。
	expired := `WITH cutoffs AS MATERIALIZED (
 SELECT u.id, ` + taskHistoryFloor + ` AS first_id FROM users u` + filter + `
), expired_tasks AS (
 SELECT t.id, t.owner_id FROM cutoffs c JOIN panel_tasks t ON t.owner_id = c.id AND t.id < c.first_id
 WHERE t.status IN ('succeeded', 'failed', 'interrupted')
) `
	if _, err := tx.ExecContext(ctx, expired+`INSERT INTO panel_task_retired_links(external_key, owner_id)
 SELECT l.external_key, e.owner_id FROM expired_tasks e JOIN panel_task_links l ON l.task_id = e.id WHERE 1
 ON CONFLICT(external_key) DO NOTHING`, args...); err != nil {
		return fmt.Errorf("保存已清理任务的去重标记失败：%w", err)
	}
	if _, err := tx.ExecContext(ctx, expired+`DELETE FROM panel_tasks WHERE id IN (SELECT id FROM expired_tasks)`, args...); err != nil {
		return fmt.Errorf("清理超过保留上限的面板任务失败：%w", err)
	}
	return nil
}

// ExternalTaskUpdate 描述由面板各业务子系统（实例操作、文件任务、节点升级、面板升级等）同步到统一异步任务表的状态。
type ExternalTaskUpdate struct {
	ExternalKey string
	OwnerID     int64
	TaskType    string
	Title       string
	Status      string
	Progress    int
	Message     string
	Error       string
}

// SubscribeTasks 订阅面板异步任务的实时变更通知；返回的取消函数可安全重复调用。
func (s *Store) SubscribeTasks() (<-chan Task, func()) {
	ch := make(chan Task, 64)
	s.taskSubMu.Lock()
	if s.taskSubs == nil {
		s.taskSubs = make(map[chan Task]struct{})
	}
	s.taskSubs[ch] = struct{}{}
	s.taskSubMu.Unlock()
	return ch, func() {
		s.taskSubMu.Lock()
		if _, ok := s.taskSubs[ch]; ok {
			delete(s.taskSubs, ch)
			close(ch)
		}
		s.taskSubMu.Unlock()
	}
}

// 调用方持有 taskSubMu；无法完整发送后只能从持久快照恢复。
func (s *Store) closeTaskSubscriptions() {
	for ch := range s.taskSubs {
		close(ch)
		delete(s.taskSubs, ch)
	}
}

func (s *Store) emitTask(ctx context.Context, task Task) {
	if task.ID < 1 {
		return
	}
	s.taskSubMu.Lock()
	defer s.taskSubMu.Unlock()
	if len(s.taskSubs) == 0 {
		return
	}
	if !task.Removed {
		readCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		current, err := s.GetTask(readCtx, task.ID)
		if err != nil {
			if !errors.Is(err, ErrTaskNotFound) {
				s.closeTaskSubscriptions()
			}
			return
		}
		task = current
		var firstID sql.NullInt64
		err = s.db.QueryRowContext(readCtx, `SELECT `+taskHistoryFloor+` FROM users u WHERE u.id = ?
 AND EXISTS (SELECT 1 FROM panel_tasks WHERE id = ? AND owner_id = u.id)`, taskHistoryLimit-1, task.OwnerID, task.ID).Scan(&firstID)
		if err != nil || task.ID < firstID.Int64 {
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				s.closeTaskSubscriptions()
			}
			return
		}
		task.RetainedFromID = firstID.Int64
	}
	for ch := range s.taskSubs {
		select {
		case ch <- task:
		default:
			// 不静默丢掉恢复、终态或移除通知；断开后以新快照重新对账。
			delete(s.taskSubs, ch)
			close(ch)
		}
	}
}

func (s *Store) notifyTaskByID(ctx context.Context, id int64) {
	s.emitTask(ctx, Task{ID: id})
}

func (s *Store) GetTask(ctx context.Context, id int64) (Task, error) {
	if id < 1 {
		return Task{}, ErrTaskNotFound
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM panel_tasks t JOIN users u ON u.id = t.owner_id WHERE t.id = ?`, id)
	task, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Task{}, ErrTaskNotFound
	}
	return task, err
}

// RemoveTask 只删除任务中心记录；外部业务仍可更新原回执。
func (s *Store) RemoveTask(ctx context.Context, actor User, id int64) (Task, error) {
	task := Task{ID: id, Removed: true}
	err := s.sql.Write(ctx, "RemoveTask", func(tx paneldb.Tx) error {
		err := tx.QueryRowContext(ctx, `SELECT owner_id, title FROM panel_tasks
 WHERE id = ? AND (owner_id = ? OR ? = 'admin')`, id, actor.ID, actor.Role).Scan(&task.OwnerID, &task.Title)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrTaskNotFound
		}
		if err != nil {
			return fmt.Errorf("读取待移除任务失败：%w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_task_retired_links(external_key, owner_id)
 SELECT external_key, ? FROM panel_task_links WHERE task_id = ?
 ON CONFLICT(external_key) DO NOTHING`, task.OwnerID, id); err != nil {
			return fmt.Errorf("保存已移除任务的去重标记失败：%w", err)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM panel_tasks WHERE id = ?`, id); err != nil {
			return fmt.Errorf("删除面板任务记录失败：%w", err)
		}
		return nil
	})
	if err != nil {
		return Task{}, err
	}
	s.emitTask(ctx, task)
	return task, nil
}

// SyncExternalTask 将外部持久化异步操作幂等同步到 panel_tasks，并实时广播变更。
func (s *Store) SyncExternalTask(ctx context.Context, update ExternalTaskUpdate) (Task, error) {
	return s.syncExternalTask(ctx, update, nil)
}

func (s *Store) syncExternalTask(ctx context.Context, update ExternalTaskUpdate, saveSource func(paneldb.Tx) error) (Task, error) {
	return s.syncExternalTaskHooked(ctx, update, saveSource, nil)
}

// syncExternalTaskHooked 与 syncExternalTask 相同，仅多一个 beforeBeginTx 钩子：
// 在真正 BeginTx（BEGIN IMMEDIATE 取写锁）紧前调用，供并发回归测试把另一连接的
// 写入精确插进「同步即将取锁」的窗口；只有显式传入钩子的调用路径会触发，生产恒为 nil。
func (s *Store) syncExternalTaskHooked(ctx context.Context, update ExternalTaskUpdate, saveSource func(paneldb.Tx) error, beforeBeginTx func()) (Task, error) {
	var save func(paneldb.Tx) (bool, error)
	if saveSource != nil {
		save = func(tx paneldb.Tx) (bool, error) { return true, saveSource(tx) }
	}
	return s.syncExternalTaskWithSource(ctx, update, save, beforeBeginTx)
}

// saveSource 可在只需提交源记录时跳过任务卡，例如完整发行升级的面板子请求。
func (s *Store) syncExternalTaskWithSource(ctx context.Context, update ExternalTaskUpdate, saveSource func(paneldb.Tx) (bool, error), beforeBeginTx func()) (Task, error) {
	key := strings.TrimSpace(update.ExternalKey)
	if key == "" {
		return Task{}, fmt.Errorf("同步异步任务失败：缺少外部任务键")
	}
	if !validTaskType(update.TaskType) {
		return Task{}, fmt.Errorf("同步异步任务失败：任务类型无效 %q", update.TaskType)
	}
	status := update.Status
	switch status {
	case "queued", "running", "succeeded", "failed", "interrupted":
	default:
		return Task{}, fmt.Errorf("同步异步任务失败：任务状态无效 %q", status)
	}
	title := sanitizeTaskText(update.Title, 256)
	if title == "" {
		title = "异步任务"
	}
	message := sanitizeTaskText(update.Message, 512)
	errText := sanitizeTaskText(update.Error, 1024)
	progress := update.Progress
	if progress < 0 {
		progress = 0
	}
	if status == "succeeded" {
		progress = 100
		errText = ""
	} else if (status == "queued" || status == "running") && progress > 99 {
		progress = 99
	} else if progress > 100 {
		progress = 100
	}
	terminal := status == "succeeded" || status == "failed" || status == "interrupted"
	releasable := isReleaseKey(key)
	mayRegress := strings.HasPrefix(key, "steam:") || strings.HasPrefix(key, "minecraft:") || strings.HasPrefix(key, "environment:")
	unchanged := func(current Task) bool {
		return current.Title == title && current.Status == status && current.Error == errText &&
			(current.Progress == progress || !mayRegress && status != "succeeded" && progress < current.Progress) &&
			(message == "" || current.Message == message)
	}
	if saveSource == nil && beforeBeginTx == nil {
		// 只有不负责来源回执的同步，才可在读侧确认重复快照后跳过写锁。
		current, err := scanTask(s.db.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM panel_tasks t
 JOIN panel_task_links l ON l.task_id=t.id JOIN users u ON u.id=t.owner_id WHERE l.external_key=?1
 AND (?2=0 OR NOT EXISTS(SELECT 1 FROM panel_task_releases WHERE external_key=?1))`, key, releasable))
		if err == nil && unchanged(current) {
			return current, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return Task{}, fmt.Errorf("读取外部异步任务快照失败：%w", err)
		}
	}

	if beforeBeginTx != nil {
		beforeBeginTx()
	}
	var task Task
	changed := false
	err := s.sql.Write(ctx, "SyncExternalTask", func(tx paneldb.Tx) error {

		// 来源写入与任务卡更新同事务提交，已过保留期的任务也不能丢失来源回执。
		if saveSource != nil {
			if syncCard, err := saveSource(tx); err != nil || !syncCard {
				return err
			}
		}

		now := time.Now().UTC().UnixNano()
		var taskID int64
		err := tx.QueryRowContext(ctx, `SELECT task_id FROM panel_task_links WHERE external_key = ?1
 UNION ALL SELECT 0 FROM panel_task_retired_links WHERE external_key = ?1 LIMIT 1`, key).Scan(&taskID)
		created := errors.Is(err, sql.ErrNoRows)
		if releasable && (created || err == nil && taskID > 0) {
			var released bool
			if checkErr := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_task_releases WHERE external_key=?)`, key).Scan(&released); checkErr != nil {
				return checkErr
			}
			if released {
				return nil
			}
		}
		switch {
		case err == nil && taskID == 0:
			// 任务卡片已清理，业务回执仍须正常更新和提交。
			return nil
		case created:
			ownerID, ok, err := resolveTaskOwner(ctx, tx, update.OwnerID)
			if err != nil {
				return err
			}
			if !ok {
				return nil
			}
			var startedAt, finishedAt any
			if status != "queued" {
				startedAt = now
			}
			if terminal {
				finishedAt = now
			}
			err = tx.QueryRowContext(ctx, `INSERT INTO panel_tasks(owner_id, task_type, title, status, progress, message, error, created_at_ns, updated_at_ns, started_at_ns, finished_at_ns)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
				ownerID, update.TaskType, title, status, progress, message, errText, now, now, startedAt, finishedAt).Scan(&taskID)
			if err != nil {
				return fmt.Errorf("写入外部异步任务失败：%w", err)
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_task_links(external_key, task_id) VALUES(?, ?)`, key, taskID); err != nil {
				return fmt.Errorf("关联外部异步任务失败：%w", err)
			}
		case err != nil:
			return fmt.Errorf("查询外部异步任务关联失败：%w", err)
		default:
			var curTitle, curStatus, curMsg, curErr string
			var curProgress int
			var curStarted, curFinished sql.NullInt64
			err = tx.QueryRowContext(ctx, `SELECT title, status, progress, message, error, started_at_ns, finished_at_ns FROM panel_tasks WHERE id = ?`, taskID).
				Scan(&curTitle, &curStatus, &curProgress, &curMsg, &curErr, &curStarted, &curFinished)
			if err != nil {
				return fmt.Errorf("读取已有外部异步任务失败：%w", err)
			}
			if unchanged(Task{Title: curTitle, Status: curStatus, Progress: curProgress, Message: curMsg, Error: curErr}) {
				task, err = scanTask(tx.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM panel_tasks t JOIN users u ON u.id = t.owner_id WHERE t.id = ?`, taskID))
				return err
			}
			// 游戏部署和环境安装的总量只代表当前阶段；下一阶段可能没有可信总量。
			if status != "succeeded" && progress < curProgress && !mayRegress {
				progress = curProgress
			}
			if message == "" {
				message = curMsg
			}
			var startedAt any
			if curStarted.Valid {
				startedAt = curStarted.Int64
			} else if status != "queued" {
				startedAt = now
			}
			var finishedAt any
			if terminal {
				if curFinished.Valid && curStatus == status {
					finishedAt = curFinished.Int64
				} else {
					finishedAt = now
				}
			}
			if _, err := tx.ExecContext(ctx, `UPDATE panel_tasks SET title = ?, status = ?, progress = ?, message = ?, error = ?, updated_at_ns = ?, started_at_ns = ?, finished_at_ns = ? WHERE id = ?`,
				title, status, progress, message, errText, now, startedAt, finishedAt, taskID); err != nil {
				return fmt.Errorf("更新外部异步任务失败：%w", err)
			}
		}

		task, err = scanTask(tx.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM panel_tasks t JOIN users u ON u.id = t.owner_id WHERE t.id = ?`, taskID))
		if err != nil {
			return fmt.Errorf("读取同步后的异步任务失败：%w", err)
		}
		if created || terminal {
			if err := pruneTaskHistory(ctx, tx, task.OwnerID); err != nil {
				return err
			}
		}
		changed = true
		return nil
	})
	if err != nil {
		return Task{}, err
	}
	if changed {
		s.emitTask(ctx, task)
	}
	return task, nil
}

func resolveTaskOwner(ctx context.Context, tx paneldb.Tx, ownerID int64) (int64, bool, error) {
	if ownerID >= 1 {
		var exists int64
		err := tx.QueryRowContext(ctx, `SELECT id FROM users WHERE id = ?`, ownerID).Scan(&exists)
		if err == nil {
			return exists, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return 0, false, err
		}
	}
	var adminID int64
	err := tx.QueryRowContext(ctx, `SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1`).Scan(&adminID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return adminID, true, nil
}

func sanitizeTaskText(value string, maxRunes int) string {
	value = strings.TrimSpace(strings.ReplaceAll(value, "\x00", ""))
	if value == "" {
		return ""
	}
	if !utf8.ValidString(value) {
		value = strings.ToValidUTF8(value, "")
	}
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	return string(runes[:maxRunes])
}

func (s *Store) ListTasks(ctx context.Context, ownerID, before int64, limit int) ([]Task, error) {
	if ownerID < 0 || before < 0 || limit < 1 || limit > 101 {
		return nil, fmt.Errorf("查询面板任务失败：用户编号、游标或查询条数无效")
	}
	query := `SELECT ` + taskColumns + ` FROM panel_tasks t JOIN users u ON u.id = t.owner_id WHERE t.id >= COALESCE(` + taskHistoryFloor + `, 0)`
	args := []any{taskHistoryLimit - 1}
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

func (s *Store) updateTask(ctx context.Context, id int64, terminal bool, query string, args ...any) error {
	return s.sql.Write(ctx, "UpdateTask", func(tx paneldb.Tx) error {
		result, err := tx.ExecContext(ctx, query, args...)
		if err != nil {
			return fmt.Errorf("更新面板任务失败：%w", err)
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return fmt.Errorf("核对面板任务更新结果失败：%w", err)
		}
		if affected == 1 {
			if terminal {
				var ownerID int64
				if err := tx.QueryRowContext(ctx, "SELECT owner_id FROM panel_tasks WHERE id = ?", id).Scan(&ownerID); err != nil {
					return fmt.Errorf("核对已结束任务的所属账号失败：%w", err)
				}
				if err := pruneTaskHistory(ctx, tx, ownerID); err != nil {
					return err
				}
			}
			return nil
		}
		var exists int
		if err := tx.QueryRowContext(ctx, "SELECT 1 FROM panel_tasks WHERE id = ?", id).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
			return ErrTaskNotFound
		} else if err != nil {
			return fmt.Errorf("核对面板任务状态失败：%w", err)
		}
		return ErrTaskStateChanged
	})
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
		&task.Message, &task.Error, &createdAt, &updatedAt, &startedAt, &finishedAt, &task.ReleaseSupported, &task.NodeUnresponsive); err != nil {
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
