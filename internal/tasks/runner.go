package tasks

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const concurrentTasks = 4

var (
	ErrBusy     = errors.New("提交面板任务失败：任务执行繁忙，请稍后重试")
	ErrStopping = errors.New("提交面板任务失败：面板正在停止，请在面板恢复后重试")
)

type Report func(progress int, message string) error

// Work 使用面板生命周期上下文；可展示的阶段说明只能通过 Report 写入，不直接展示原始错误。
type Work func(ctx context.Context, report Report) error

type AuditEvents struct {
	SubmitCode  string
	SubmitLabel string
	FinishCode  string
	FinishLabel string
	TargetID    string
}

type SubmitOption struct {
	Audit      *AuditEvents
	OnAccepted func(store.Task)
	OnFinish   func(status, safeError string)
}

type Runner struct {
	ctx     context.Context
	cancel  context.CancelFunc
	data    *store.Store
	history *audit.Store
	logger  *slog.Logger
	slots   chan struct{}
	mu      sync.Mutex
	stopped bool
	active  sync.WaitGroup
	done    chan struct{}
}

func NewRunner(ctx context.Context, data *store.Store, history *audit.Store, logger *slog.Logger) *Runner {
	ctx, cancel := context.WithCancel(ctx)
	return &Runner{ctx: ctx, cancel: cancel, data: data, history: history, logger: logger,
		slots: make(chan struct{}, concurrentTasks), done: make(chan struct{})}
}

// Submit 只供已经核对操作者及业务权限的面板功能调用。接收后不再依赖请求连接。
func (r *Runner) Submit(ctx context.Context, actor store.User, taskType, title string, work Work, options ...SubmitOption) (store.Task, error) {
	if work == nil {
		return store.Task{}, errors.New("提交面板任务失败：未提供任务执行函数")
	}
	if len(options) > 1 {
		return store.Task{}, errors.New("提交面板任务失败：提交选项最多只能提供一组")
	}
	var option SubmitOption
	if len(options) == 1 {
		option = options[0]
	}
	if events := option.Audit; events != nil && (events.SubmitCode == "" || events.SubmitLabel == "" || events.FinishCode == "" || events.FinishLabel == "" || events.TargetID == "") {
		return store.Task{}, errors.New("提交面板任务失败：业务审计事件信息不完整")
	}
	if err := ctx.Err(); err != nil {
		return store.Task{}, err
	}
	r.mu.Lock()
	if r.stopped || r.ctx.Err() != nil {
		r.mu.Unlock()
		return store.Task{}, ErrStopping
	}
	select {
	case r.slots <- struct{}{}:
		r.active.Add(1)
	default:
		r.mu.Unlock()
		return store.Task{}, ErrBusy
	}
	r.mu.Unlock()

	// 一旦进入提交阶段，不让请求断连打断已提交记录与执行函数的交接。
	submitCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	task, err := r.data.CreateTask(submitCtx, actor.ID, taskType, title)
	cancel()
	if err != nil {
		r.release()
		return store.Task{}, err
	}
	if option.OnAccepted != nil {
		option.OnAccepted(task)
	}
	go r.execute(task, work, option)
	return task, nil
}

func (r *Runner) Shutdown(ctx context.Context) error {
	r.mu.Lock()
	if !r.stopped {
		r.stopped = true
		r.cancel()
		go func() {
			r.active.Wait()
			close(r.done)
		}()
	}
	r.mu.Unlock()
	select {
	case <-r.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *Runner) release() {
	<-r.slots
	r.active.Done()
}

func (r *Runner) execute(task store.Task, work Work, option SubmitOption) {
	defer r.release()
	started := time.Now()
	submitCode, submitLabel, finishCode, finishLabel := "submitPanelTask", "提交面板异步任务", "finishPanelTask", "完成面板异步任务"
	targetID, appendTitle := strconv.FormatInt(task.ID, 10), true
	if option.Audit != nil {
		submitCode, submitLabel = option.Audit.SubmitCode, option.Audit.SubmitLabel
		finishCode, finishLabel = option.Audit.FinishCode, option.Audit.FinishLabel
		targetID, appendTitle = option.Audit.TargetID, false
	}
	r.record(task, submitCode, submitLabel, "success", started, targetID, appendTitle)

	var cancelled, panicked bool
	err := r.data.StartTask(r.ctx, task.ID)
	// 已受理的工作可继续执行，任务卡片可能在开始前就被强制移除。
	if errors.Is(err, store.ErrTaskNotFound) {
		err = nil
	}
	startFailed := err != nil
	if startFailed {
		cancelled = r.ctx.Err() != nil
		if !cancelled {
			r.logger.Error("开始面板任务失败", "taskId", task.ID, "error", err)
		}
	} else {
		err, panicked = runWork(r.ctx, work, func(progress int, message string) error {
			err := r.data.UpdateTaskProgress(r.ctx, task.ID, progress, message)
			if errors.Is(err, store.ErrTaskNotFound) {
				return nil
			}
			return err
		})
		cancelled = err != nil && r.ctx.Err() != nil
		if panicked {
			r.logger.Error("执行面板任务时发生异常", "taskId", task.ID)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	status, outcome, safeError := "succeeded", "success", ""
	switch {
	case panicked || cancelled:
		status, outcome = "interrupted", "cancelled"
		safeError = "任务执行中断，结果不确定；请先核对业务状态后再决定是否重试"
		err = r.data.InterruptTask(ctx, task.ID, safeError)
	case startFailed:
		status, outcome = "failed", "failure"
		safeError = "任务未能开始，未执行分析；可稍后重试"
		err = r.data.FailTask(ctx, task.ID, "", safeError)
	case err != nil:
		status, outcome = "failed", "failure"
		safeError = "任务执行失败，请核对预检状态后再决定是否重试"
		err = r.data.FailTask(ctx, task.ID, "", safeError)
	default:
		err = r.data.CompleteTask(ctx, task.ID, "")
	}
	if err != nil && !errors.Is(err, store.ErrTaskNotFound) {
		r.logger.Error("保存面板任务终态失败", "taskId", task.ID, "error", err)
		status, outcome = "failed", "failure"
		safeError = "任务终态保存失败；请查询任务状态后再决定是否重试"
	}
	if option.Audit == nil {
		if status == "interrupted" {
			finishLabel = "面板异步任务结果不确定"
		} else if status == "failed" {
			finishLabel = "面板异步任务失败"
		}
	}
	r.record(task, finishCode, finishLabel, outcome, started, targetID, appendTitle)
	if option.OnFinish != nil {
		option.OnFinish(status, safeError)
	}
}

func runWork(ctx context.Context, work Work, report Report) (err error, panicked bool) {
	defer func() {
		if recover() != nil {
			panicked = true
		}
	}()
	err = work(ctx, report)
	return
}

func (r *Runner) record(task store.Task, code, label, outcome string, started time.Time, targetID string, appendTitle bool) {
	if r.history == nil {
		return
	}
	if appendTitle {
		label += "：「" + task.Title + "」"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := r.history.Record(ctx, audit.Entry{
		OccurredAt: started.UTC(), UserID: task.OwnerID, Username: task.Username,
		Operation: code, OperationLabel: label, TargetID: targetID,
		Outcome: outcome, Transport: "internal", DurationMS: time.Since(started).Milliseconds(),
	}); err != nil {
		r.logger.Error("保存面板任务操作审计失败", "operation", code, "taskId", task.ID, "error", err)
	}
}
