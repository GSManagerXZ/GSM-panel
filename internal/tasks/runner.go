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
func (r *Runner) Submit(ctx context.Context, actor store.User, taskType, title string, work Work) (store.Task, error) {
	if work == nil {
		return store.Task{}, errors.New("提交面板任务失败：未提供任务执行函数")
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
	go r.execute(task, work)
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

func (r *Runner) execute(task store.Task, work Work) {
	defer r.release()
	r.record(task, "submitPanelTask", "提交面板异步任务", "success", task.CreatedAt)
	started := time.Now()
	var cancelled, panicked bool
	err := r.data.StartTask(r.ctx, task.ID)
	startFailed := err != nil
	if startFailed {
		cancelled = r.ctx.Err() != nil
		if !cancelled {
			r.logger.Error("开始面板任务失败", "taskId", task.ID, "error", err)
		}
	} else {
		err, panicked = runWork(r.ctx, work, func(progress int, message string) error {
			return r.data.UpdateTaskProgress(r.ctx, task.ID, progress, message)
		})
		cancelled = err != nil && r.ctx.Err() != nil
		if panicked {
			r.logger.Error("执行面板任务时发生异常", "taskId", task.ID)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	outcome, label := "success", "完成面板异步任务"
	switch {
	case panicked || cancelled:
		outcome, label = "failure", "面板异步任务结果不确定"
		err = r.data.InterruptTask(ctx, task.ID, "任务执行中断，结果不确定；请先核对业务结果再决定是否重试")
	case startFailed:
		outcome, label = "failure", "面板异步任务未开始"
		err = r.data.FailTask(ctx, task.ID, "", "无法保存任务开始状态，任务未执行，可稍后重试")
	case err != nil:
		outcome, label = "failure", "面板异步任务失败"
		err = r.data.FailTask(ctx, task.ID, "", "任务执行失败，请在对应功能核对结果后再决定是否重试")
	default:
		err = r.data.CompleteTask(ctx, task.ID, "")
	}
	if err != nil {
		r.logger.Error("保存面板任务终态失败", "taskId", task.ID, "error", err)
		outcome, label = "failure", "面板异步任务终态未能保存"
	}
	r.record(task, "finishPanelTask", label, outcome, started)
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

func (r *Runner) record(task store.Task, code, label, outcome string, started time.Time) {
	if r.history == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := r.history.Record(ctx, audit.Entry{
		OccurredAt: started.UTC(), UserID: task.OwnerID, Username: task.Username,
		Operation: code, OperationLabel: label + "：「" + task.Title + "」", TargetID: strconv.FormatInt(task.ID, 10),
		Outcome: outcome, Transport: "internal", DurationMS: time.Since(started).Milliseconds(),
	}); err != nil {
		r.logger.Error("保存面板任务操作审计失败", "operation", code, "taskId", task.ID, "error", err)
	}
}
