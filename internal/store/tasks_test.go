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

func TestFileReceiptAndExternalTaskRollBackTogether(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	now := time.Now()
	if added, err := data.AddInstanceFileReceipt(ctx, "original", now.Add(time.Hour), &now, []byte("running")); err != nil || !added {
		t.Fatal(added, err)
	}
	update := ExternalTaskUpdate{ExternalKey: "instance-file-op:original", TaskType: "instance-file.archive", Title: "压缩文件", Status: "running", Progress: 50}
	original, err := data.SyncExternalTask(ctx, update)
	if err != nil {
		t.Fatal(err)
	}
	events, stop := data.SubscribeTasks()
	defer stop()
	// 注入任务表写入失败，确保已经执行的回执 UPDATE 也回滚。
	if _, err := data.db.ExecContext(ctx, `CREATE TRIGGER reject_task_update BEFORE UPDATE ON panel_tasks BEGIN SELECT RAISE(ABORT, 'test failure'); END`); err != nil {
		t.Fatal(err)
	}
	update.Status = "succeeded"
	if err := data.UpdateInstanceFileReceipt(ctx, "original", nil, []byte("completed"), &update); err == nil {
		t.Fatal("任务表写入失败未返回错误")
	}
	due, err := data.DueInstanceFileReceipts(ctx, now)
	if err != nil || len(due) != 1 || string(due[0]) != "running" {
		t.Fatal(due, err)
	}
	if got, err := data.GetTask(ctx, original.ID); err != nil || got.Status != "running" || got.Progress != 50 {
		t.Fatal(got, err)
	}
	select {
	case event := <-events:
		t.Fatal("回滚不得发送状态事件", event)
	default:
	}
	if _, err := data.db.ExecContext(ctx, `DROP TRIGGER reject_task_update`); err != nil {
		t.Fatal(err)
	}
	if err := data.UpdateInstanceFileReceipt(ctx, "original", nil, []byte("completed"), &update); err != nil {
		t.Fatal(err)
	}
	if b, err := data.InstanceFileReceipt(ctx, "original", now); err != nil || string(b) != "completed" {
		t.Fatal(string(b), err)
	}
	select {
	case event := <-events:
		if event.ID != original.ID || event.Status != "succeeded" || event.Progress != 100 {
			t.Fatal(event)
		}
	default:
		t.Fatal("事务提交后未发送终态")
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

func TestSyncExternalTaskBroadcastAndRestartPersistence(t *testing.T) {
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

	updates, unsub := data.SubscribeTasks()
	defer unsub()

	// 外部任务首次入库并推进，自动推送实时事件，且进度不倒退
	t1, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{
		ExternalKey: "instance-op:op-1",
		OwnerID:     admin.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：MC Java",
		Status:      "queued",
		Progress:    10,
		Message:     "等待派发",
	})
	if err != nil || t1.Status != "queued" || t1.Progress != 10 {
		t.Fatalf("同步外部排队任务失败：task=%+v err=%v", t1, err)
	}
	select {
	case ev := <-updates:
		if ev.ID != t1.ID || ev.Status != "queued" {
			t.Fatalf("实时事件不匹配：%+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("未收到新建外部任务的实时广播")
	}

	// 自动任务（OwnerID=0）应自动归属首个管理员
	autoTask, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{
		ExternalKey: "instance-op:auto-expire-1",
		OwnerID:     0,
		TaskType:    "instance.expire",
		Title:       "实例到期停机：MC Java",
		Status:      "running",
		Progress:    40,
		Message:     "正在停止",
	})
	if err != nil || autoTask.OwnerID != admin.ID || autoTask.Status != "running" {
		t.Fatalf("自动任务归属失败：task=%+v err=%v", autoTask, err)
	}
	<-updates

	// 推进进度，重复无变化同步不产生冗余事件
	t2, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{
		ExternalKey: "instance-op:op-1",
		OwnerID:     admin.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：MC Java",
		Status:      "running",
		Progress:    60,
		Message:     "节点执行中",
	})
	if err != nil || t2.ID != t1.ID || t2.Progress != 60 || t2.StartedAt == nil {
		t.Fatalf("推进外部任务失败：task=%+v err=%v", t2, err)
	}
	<-updates

	if _, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{
		ExternalKey: "instance-op:op-1",
		OwnerID:     admin.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：MC Java",
		Status:      "running",
		Progress:    30, // 不允许倒退，保持 60，故无变更不重发事件
		Message:     "节点执行中",
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case extra := <-updates:
		t.Fatalf("无变化同步不应推送冗余事件：%+v", extra)
	default:
	}

	// 普通内存任务在重启时被标记为 interrupted，但外部持久核对任务保持原状态继续核对
	runnerTask, err := data.CreateTask(ctx, admin.ID, "system-upgrade.inspection", "分析离线升级包")
	if err != nil {
		t.Fatal(err)
	}
	<-updates
	if err := data.InterruptUnfinishedTasks(ctx); err != nil {
		t.Fatal(err)
	}
	gotRunner, err := data.GetTask(ctx, runnerTask.ID)
	if err != nil || gotRunner.Status != "interrupted" {
		t.Fatalf("内存任务重启后应中断：%+v err=%v", gotRunner, err)
	}
	gotExternal, err := data.GetTask(ctx, t1.ID)
	if err != nil || gotExternal.Status != "running" {
		t.Fatalf("外部持久任务重启后不应被误中断：%+v err=%v", gotExternal, err)
	}

	// 完成外部任务
	done, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{
		ExternalKey: "instance-op:op-1",
		OwnerID:     admin.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：MC Java",
		Status:      "succeeded",
		Progress:    100,
		Message:     "启动完成",
	})
	if err != nil || done.Status != "succeeded" || done.Progress != 100 || done.FinishedAt == nil {
		t.Fatalf("完成外部任务失败：%+v err=%v", done, err)
	}
	select {
	case ev := <-updates:
		if ev.ID != t1.ID || ev.Status != "succeeded" || ev.Progress != 100 {
			t.Fatalf("完成实时事件不匹配：%+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("未收到外部任务完成广播")
	}
	_ = data.Close()
}
