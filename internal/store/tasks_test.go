package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestTaskLifecycleAndOwnerFilteredPagination(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	user, err := data.CreateUser("worker", "correct horse battery staple", "user")
	if err != nil {
		t.Fatal(err)
	}
	admin, _, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	userTask, err := data.CreateTask(ctx, user.ID, "file.import", "导入存档")
	if err != nil {
		t.Fatal(err)
	}
	adminTask, err := data.CreateTask(ctx, admin.ID, "panel.backup", "备份配置")
	if err != nil {
		t.Fatal(err)
	}
	if userTask.Status != "queued" || userTask.Progress != 0 || userTask.StartedAt != nil {
		t.Fatalf("新任务初始状态错误：%+v", userTask)
	}
	if err := data.StartTask(ctx, userTask.ID); err != nil {
		t.Fatal(err)
	}
	if err := data.UpdateTaskProgress(ctx, userTask.ID, 35, "正在校验文件"); err != nil {
		t.Fatal(err)
	}
	if err := data.UpdateTaskProgress(ctx, userTask.ID, 20, "进度倒退"); !errors.Is(err, ErrTaskStateChanged) {
		t.Fatalf("进度倒退应被拒绝：%v", err)
	}
	if err := data.CompleteTask(ctx, userTask.ID, "导入完成"); err != nil {
		t.Fatal(err)
	}
	if err := data.CompleteTask(ctx, userTask.ID, "重复完成"); !errors.Is(err, ErrTaskStateChanged) {
		t.Fatalf("重复完成应被拒绝：%v", err)
	}
	if err := data.FailTask(ctx, adminTask.ID, "", "执行前检查失败"); err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateTask(ctx, 9999, "task", "无效用户"); !errors.Is(err, ErrTaskOwnerInactive) {
		t.Fatalf("不存在的任务创建者应被拒绝：%v", err)
	}
	if err := data.BanUser(user.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateTask(ctx, user.ID, "task", "封禁用户"); !errors.Is(err, ErrTaskOwnerInactive) {
		t.Fatalf("封禁账号不能提交任务：%v", err)
	}
	if _, err := data.CreateTask(ctx, user.ID, "Invalid Type", "无效任务类型"); err == nil {
		t.Fatal("无效任务类型应被拒绝")
	}

	own, err := data.ListTasks(ctx, user.ID, 0, 10)
	if err != nil || len(own) != 1 || own[0].ID != userTask.ID || own[0].Username != "worker" {
		t.Fatalf("用户任务隔离失败：tasks=%+v err=%v", own, err)
	}
	all, err := data.ListTasks(ctx, 0, 0, 10)
	if err != nil || len(all) != 2 || all[0].ID != adminTask.ID || all[1].ID != userTask.ID {
		t.Fatalf("全局任务排序错误：tasks=%+v err=%v", all, err)
	}
	if all[0].Username != "admin" || all[0].Status != "failed" || all[0].FinishedAt == nil || all[1].Progress != 100 || all[1].Status != "succeeded" {
		t.Fatalf("任务终态字段错误：%+v", all)
	}
	page, err := data.ListTasks(ctx, 0, 0, 1)
	if err != nil || len(page) != 1 || page[0].ID != adminTask.ID {
		t.Fatalf("第一页错误：tasks=%+v err=%v", page, err)
	}
	page, err = data.ListTasks(ctx, 0, page[0].ID, 1)
	if err != nil || len(page) != 1 || page[0].ID != userTask.ID {
		t.Fatalf("第二页错误：tasks=%+v err=%v", page, err)
	}
}

func TestUnfinishedTasksAreMarkedUnknownOnPanelStartup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	data, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	admin, _, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	_, err = data.CreateTask(ctx, admin.ID, "job.queued", "尚未开始")
	if err != nil {
		t.Fatal(err)
	}
	running, err := data.CreateTask(ctx, admin.ID, "job.running", "正在执行")
	if err != nil {
		t.Fatal(err)
	}
	if err := data.StartTask(ctx, running.ID); err != nil {
		t.Fatal(err)
	}
	if err := data.Close(); err != nil {
		t.Fatal(err)
	}

	data, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.InterruptUnfinishedTasks(ctx); err != nil {
		t.Fatal(err)
	}
	tasks, err := data.ListTasks(ctx, admin.ID, 0, 10)
	if err != nil || len(tasks) != 2 {
		t.Fatalf("读取恢复任务失败：tasks=%+v err=%v", tasks, err)
	}
	for _, task := range tasks {
		if task.Status != "interrupted" || task.FinishedAt == nil || task.Error == "" || !task.FinishedAt.Equal(task.UpdatedAt) {
			t.Fatalf("重启后任务未标记为结果不确定：%+v", task)
		}
	}
}

func TestCreateTaskValidatesTaskText(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	admin, _, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ taskType, title string }{{"task", " \t"}, {"x", string([]byte{0xff})}} {
		if _, err := data.CreateTask(context.Background(), admin.ID, test.taskType, test.title); err == nil {
			t.Fatalf("无效任务文本应被拒绝：%q / %q", test.taskType, test.title)
		}
	}
}
