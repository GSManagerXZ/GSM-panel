package tasks

import (
	"context"
	"errors"
	"log/slog"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestRunnerUsesBusinessAuditEvents(t *testing.T) {
	dir := t.TempDir()
	data, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	history, err := audit.Open(filepath.Join(dir, "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	actor, err := data.CreateUser("worker", "fixture-test-password", "user")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	runner := NewRunner(ctx, data, history, slog.New(slog.DiscardHandler))
	defer runner.Shutdown(ctx)
	finished := make(chan string, 1)
	targetID := "0123456789abcdef0123456789abcdef"
	_, err = runner.Submit(ctx, actor.User, "system-upgrade.inspection", "分析离线升级包", func(context.Context, Report) error {
		return nil
	}, SubmitOption{
		Audit: &AuditEvents{
			SubmitCode: "submitUpgradeInspection", SubmitLabel: "提交系统升级包分析：「" + targetID + "」",
			FinishCode: "finishUpgradeInspection", FinishLabel: "完成系统升级包分析：「" + targetID + "」", TargetID: targetID,
		},
		OnFinish: func(status, _ string) { finished <- status },
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case status := <-finished:
		if status != "succeeded" {
			t.Fatalf("终态回调 = %s", status)
		}
	case <-ctx.Done():
		t.Fatal("任务没有完成")
	}
	if err := runner.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	entries, err := history.List(ctx, actor.ID, 0, 10)
	if err != nil || len(entries) != 2 {
		t.Fatalf("应只有两条业务审计：%+v，%v", entries, err)
	}
	codes := map[string]audit.Entry{}
	for _, entry := range entries {
		codes[entry.Operation] = entry
		detail, err := history.Get(ctx, entry.ID, actor.ID)
		if err != nil || detail.TargetID != targetID {
			t.Fatalf("审计目标编号错误：%+v，详情=%+v，%v", entry, detail, err)
		}
	}
	if codes["submitUpgradeInspection"].OperationLabel == "" || codes["finishUpgradeInspection"].OperationLabel == "" {
		t.Fatalf("缺少业务审计事件：%+v", codes)
	}
	if _, ok := codes["submitPanelTask"]; ok {
		t.Fatal("业务审计模式不得重复写入泛化任务审计")
	}
}

func TestRunnerKeepsAcceptedTaskAfterRequestCancellation(t *testing.T) {
	dir := t.TempDir()
	data, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	history, err := audit.Open(filepath.Join(dir, "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	actor, err := data.CreateUser("worker", "fixture-test-password", "user")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	runner := NewRunner(ctx, data, history, slog.New(slog.DiscardHandler))
	defer runner.Shutdown(ctx)
	request, disconnect := context.WithCancel(ctx)
	defer disconnect()
	release := make(chan struct{})
	reported := make(chan error, 1)
	task, err := runner.Submit(request, actor.User, "test.task", "导入测试存档", func(ctx context.Context, report Report) error {
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		err := report(50, "已校验存档")
		reported <- err
		return err
	})
	if err != nil || task.ID < 1 || task.Status != "queued" {
		t.Fatalf("异步提交未返回任务编号：%+v，%v", task, err)
	}
	disconnect()
	close(release)
	select {
	case err := <-reported:
		if err != nil {
			t.Fatalf("提交请求断开后仍应能更新进度：%v", err)
		}
	case <-ctx.Done():
		t.Fatal("任务未执行进度回调")
	}
	if err := runner.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	items, err := data.ListTasks(ctx, actor.ID, 0, 10)
	if err != nil || len(items) != 1 || items[0].Status != "succeeded" || items[0].Progress != 100 || items[0].Message != "已校验存档" {
		t.Fatalf("任务终态不正确：%+v，%v", items, err)
	}
	entries, err := history.List(ctx, actor.ID, 0, 10)
	if err != nil || len(entries) != 2 || entries[0].Operation != "finishPanelTask" || entries[1].Operation != "submitPanelTask" || entries[0].Outcome != "success" {
		t.Fatalf("任务操作审计不正确：%+v，%v", entries, err)
	}
	if _, err := runner.Submit(ctx, actor.User, "test.task", "不可提交", func(context.Context, Report) error { return nil }); !errors.Is(err, ErrStopping) {
		t.Fatalf("停止后不能再接受任务：%v", err)
	}
}

func TestRunnerKeepsWorkAndOriginalResultAfterTaskRemoval(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	actor, err := data.CreateUser("worker", "fixture-test-password", "user")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	runner := NewRunner(ctx, data, nil, slog.New(slog.DiscardHandler))
	defer runner.Shutdown(ctx)
	finished := make(chan string, 1)
	var removeErr error
	task, err := runner.Submit(ctx, actor.User, "test.task", "待执行任务", func(_ context.Context, report Report) error {
		return report(50, "执行中")
	}, SubmitOption{
		OnAccepted: func(task store.Task) { _, removeErr = data.RemoveTask(ctx, actor.User, task.ID) },
		OnFinish:   func(status, _ string) { finished <- status },
	})
	if err != nil || removeErr != nil {
		t.Fatal(err, removeErr)
	}
	select {
	case status := <-finished:
		if status != "succeeded" {
			t.Fatalf("移除任务卡不应改变业务结果：%s", status)
		}
	case <-ctx.Done():
		t.Fatal("任务未继续执行")
	}
	if _, err := data.GetTask(ctx, task.ID); !errors.Is(err, store.ErrTaskNotFound) {
		t.Fatal(err)
	}
}
