package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

func TestSlowTaskSubscriptionClosesInsteadOfDroppingTerminalUpdate(t *testing.T) {
	ctx := t.Context()
	db, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	task, err := db.CreateTask(ctx, 1, "test.task", "原任务")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.StartTask(ctx, task.ID); err != nil {
		t.Fatal(err)
	}
	updates, stop := db.SubscribeTasks()
	defer stop()
	for i := range cap(updates) {
		if err := db.UpdateTaskProgress(ctx, task.ID, i, "进行中"); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.CompleteTask(ctx, task.ID, "已完成"); err != nil {
		t.Fatal(err)
	}
	for range cap(updates) {
		select {
		case <-updates:
		default:
			t.Fatal("已提交的更新没有进入订阅队列")
		}
	}
	select {
	case _, open := <-updates:
		if open {
			t.Fatal("积压订阅未关闭")
		}
	default:
		t.Fatal("终态被静默丢弃")
	}
	if tasks, err := db.ListTasks(ctx, 1, 0, 2); err != nil || len(tasks) != 1 || tasks[0].ID != task.ID || tasks[0].Status != "succeeded" {
		t.Fatal("新快照没有取得同号终态", tasks, err)
	}
}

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
	if err := data.BanUser(admin.ID, user.ID); err != nil {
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

func TestTaskHistoryRetainsLatest100PerOwner(t *testing.T) {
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
	ctx := t.Context()
	create := func(owner int64) Task {
		t.Helper()
		task, err := data.CreateTask(ctx, owner, "test.task", "测试任务")
		if err != nil {
			t.Fatal(err)
		}
		return task
	}
	other := create(user.ID)
	local := create(1)
	if err := data.StartTask(ctx, local.ID); err != nil {
		t.Fatal(err)
	}
	file := ExternalTaskUpdate{ExternalKey: "instance-file-op:old", OwnerID: 1, TaskType: "instance-file.archive", Title: "压缩文件", Status: "running"}
	receipt, err := data.SyncExternalTask(ctx, file)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if added, err := data.AddInstanceFileReceipt(ctx, "old", now.Add(time.Hour), &now, []byte("running")); err != nil || !added {
		t.Fatal(added, err)
	}
	history := create(1)
	if err := data.FailTask(ctx, history.ID, "", "测试失败"); err != nil {
		t.Fatal(err)
	}
	var first Task
	for i := 0; i < 99; i++ {
		task := create(1)
		if i == 0 {
			first = task
		}
	}
	events, stop := data.SubscribeTasks()
	defer stop()
	latest, err := data.SyncExternalTask(ctx, ExternalTaskUpdate{ExternalKey: "new-op", OwnerID: 1, TaskType: "test.task", Title: "最新任务", Status: "succeeded"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-events:
		if event.ID != latest.ID || event.RetainedFromID != first.ID {
			t.Fatal("保留边界或任务编号不正确", event)
		}
	default:
		t.Fatal("未收到任务保留边界")
	}
	mine, err := data.ListTasks(ctx, 1, 0, 101)
	if err != nil || len(mine) != 100 || mine[0].ID != latest.ID || mine[99].ID != first.ID {
		t.Fatalf("仅保留按创建顺序的最近 100 条：数量 %d，错误 %v", len(mine), err)
	}
	all, err := data.ListTasks(ctx, 0, first.ID, 101)
	if err != nil || len(all) != 1 || all[0].ID != other.ID {
		t.Fatal("游标不应绕过单账号的保留边界，也不应淘汰其他账号的任务", all, err)
	}
	if _, err := data.GetTask(ctx, history.ID); !errors.Is(err, ErrTaskNotFound) {
		t.Fatal("超限的已终结记录应从数据库清理", err)
	}
	if err := data.UpdateTaskProgress(ctx, local.ID, 80, "旧任务继续执行"); err != nil {
		t.Fatal(err)
	}
	if err := data.CompleteTask(ctx, local.ID, ""); err != nil {
		t.Fatal(err)
	}
	file.Status = "succeeded"
	if err := data.UpdateInstanceFileReceipt(ctx, "old", nil, []byte("completed"), &file); err != nil {
		t.Fatal(err)
	}
	for _, task := range []Task{local, receipt} {
		if _, err := data.GetTask(ctx, task.ID); !errors.Is(err, ErrTaskNotFound) {
			t.Fatal("超限的在途任务应在终结后清理", task.ID, err)
		}
	}
	if err := data.UpdateInstanceFileReceipt(ctx, "old", nil, []byte("reconciled"), &file); err != nil {
		t.Fatal(err)
	}
	if b, err := data.InstanceFileReceipt(ctx, "old", now); err != nil || string(b) != "reconciled" {
		t.Fatal("不可因卡片清理而丢失原业务回执更新", string(b), err)
	}
	if task, err := data.SyncExternalTask(ctx, file); err != nil || task.ID != 0 {
		t.Fatal("重复同步不得重建已经清理的卡片", task, err)
	}
	select {
	case event := <-events:
		t.Fatal("已淘汰的任务不再推送", event)
	default:
	}
}

func TestUnchangedTaskProgressBypassesTheWriter(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	owner, err := s.CreateUser("owner", "test-task-password", "user")
	if err != nil {
		t.Fatal(err)
	}
	local, err := s.CreateTask(ctx, owner.ID, "test.task", "本地任务")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.StartTask(ctx, local.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateTaskProgress(ctx, local.ID, 50, "第一阶段"); err != nil {
		t.Fatal(err)
	}
	local, err = s.GetTask(ctx, local.ID)
	if err != nil {
		t.Fatal(err)
	}
	update := ExternalTaskUpdate{ExternalKey: "test:original", OwnerID: owner.ID, TaskType: "test.task", Title: "外部任务", Status: "running", Progress: 50, Message: "第一阶段"}
	external, err := s.SyncExternalTask(ctx, update)
	if err != nil {
		t.Fatal(err)
	}
	locker, err := testWritePool(t, s).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer locker.Rollback()
	events, stop := s.SubscribeTasks()
	defer stop()
	fast, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if err := s.UpdateTaskProgress(fast, local.ID, 50, "第一阶段"); err != nil {
		t.Fatal("重复本地进度不应等待写锁", err)
	}
	if got, err := s.SyncExternalTask(fast, update); err != nil || got.ID != external.ID || !got.UpdatedAt.Equal(external.UpdatedAt) {
		t.Fatal("重复外部快照不应等待写锁或刷新时间", got, err)
	}
	select {
	case event := <-events:
		t.Fatal("重复更新不应广播通知", event)
	default:
	}
	if err := locker.Rollback(); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetTask(ctx, local.ID); err != nil || !got.UpdatedAt.Equal(local.UpdatedAt) {
		t.Fatal("重复本地进度不应刷新时间", got, err)
	}
	if err := s.UpdateTaskProgress(ctx, local.ID, 50, "第二阶段"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetTask(ctx, local.ID); err != nil || got.Message != "第二阶段" {
		t.Fatal("进度相同但说明有变化仍要写入", got, err)
	}
	update.Status = "failed"
	if got, err := s.SyncExternalTask(ctx, update); err != nil || got.ID != external.ID || got.Status != "failed" {
		t.Fatal("进度相同但终态变化仍要写入", got, err)
	}
}

func TestTaskHistoryPrunedOnStartup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	data, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = data.Close() })
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	_, err = data.sql.Exec(ctx, "TestFixture", `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 101)
 INSERT INTO panel_tasks(owner_id, task_type, title, status, created_at_ns, updated_at_ns)
 SELECT 1, 'test.task', '存量任务', 'queued', n, n FROM seq`)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.Close(); err != nil {
		t.Fatal(err)
	}
	data, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := data.InterruptUnfinishedTasks(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := data.GetTask(ctx, 1); !errors.Is(err, ErrTaskNotFound) {
		t.Fatal("启动后应清理已过期的历史", err)
	}
	tasks, err := data.ListTasks(ctx, 1, 0, 101)
	if err != nil || len(tasks) != 100 || tasks[0].ID != 101 || tasks[99].ID != 2 || tasks[99].Status != "interrupted" {
		t.Fatalf("恢复后保留最新且已中断的 100 条：数量 %d，错误 %v", len(tasks), err)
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
	if _, err := data.sql.Exec(ctx, "TestFixture", `CREATE TRIGGER reject_task_update BEFORE UPDATE ON panel_tasks BEGIN SELECT RAISE(ABORT, 'test failure'); END`); err != nil {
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
	if _, err := data.sql.Exec(ctx, "TestFixture", `DROP TRIGGER reject_task_update`); err != nil {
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

func TestRemoveTaskRacesWithExternalReceiptAndPreventsResync(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	actor, err := data.CreateUser("worker", "correct horse battery staple", "user")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	now := time.Now()
	if added, err := data.AddInstanceFileReceipt(ctx, "original", now.Add(time.Hour), &now, []byte("running")); err != nil || !added {
		t.Fatal(added, err)
	}
	update := ExternalTaskUpdate{ExternalKey: "instance-file-op:original", OwnerID: actor.ID, TaskType: "instance-file.archive", Title: "压缩文件", Status: "running", Progress: 50}
	card, err := data.SyncExternalTask(ctx, update)
	if err != nil {
		t.Fatal(err)
	}
	events, stop := data.SubscribeTasks()
	defer stop()
	update.Status = "succeeded"
	writing, release := make(chan struct{}), make(chan struct{})
	synced := make(chan error, 1)
	go func() {
		_, err := data.syncExternalTask(ctx, update, func(tx paneldb.Tx) error {
			if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET renew_at=NULL, data=? WHERE id='original'`, []byte("completed")); err != nil {
				return err
			}
			close(writing)
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
		synced <- err
	}()
	select {
	case <-writing:
	case err := <-synced:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	removed := make(chan error, 1)
	go func() {
		_, err := data.RemoveTask(ctx, actor.User, card.ID)
		removed <- err
	}()
	select {
	case err := <-removed:
		t.Fatalf("原回执事务尚未提交，移除操作已返回：%v", err)
	case <-time.After(75 * time.Millisecond):
	}
	close(release)
	if err := <-synced; err != nil {
		t.Fatal(err)
	}
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	if got, err := data.InstanceFileReceipt(ctx, "original", now); err != nil || string(got) != "completed" {
		t.Fatal(string(got), err)
	}
	if err := data.UpdateInstanceFileReceipt(ctx, "original", nil, []byte("verified"), &update); err != nil {
		t.Fatal(err)
	}
	if got, err := data.InstanceFileReceipt(ctx, "original", now); err != nil || string(got) != "verified" {
		t.Fatal(string(got), err)
	}
	if items, err := data.ListTasks(ctx, actor.ID, 0, 10); err != nil || len(items) != 0 {
		t.Fatal(items, err)
	}
	if _, err := data.GetTask(ctx, card.ID); !errors.Is(err, ErrTaskNotFound) {
		t.Fatal(err)
	}
	if _, err := data.RemoveTask(ctx, actor.User, card.ID); !errors.Is(err, ErrTaskNotFound) {
		t.Fatal(err)
	}
	var last Task
	for len(events) > 0 {
		last = <-events
	}
	if !last.Removed || last.ID != card.ID || last.OwnerID != actor.ID {
		t.Fatalf("移除后不得再推送原任务状态：%+v", last)
	}
}

func TestSyncExternalTaskWaitsForConcurrentInstanceWrite(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	update := ExternalTaskUpdate{ExternalKey: "instance-power-batch:original", OwnerID: 1, TaskType: "instance.start.batch", Title: "批量启动实例", Status: "queued"}
	original, err := data.SyncExternalTask(ctx, update)
	if err != nil {
		t.Fatal(err)
	}

	// 保持另一连接的实例回执写事务，覆盖已有批次卡片的进度更新。
	writer, err := testWritePool(t, data).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	if _, err := writer.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES('op','node','instance','running','{}')`); err != nil {
		t.Fatal(err)
	}
	update.Status, update.Progress = "running", 50
	result := make(chan error, 1)
	go func() {
		_, err := data.SyncExternalTask(ctx, update)
		result <- err
	}()
	select {
	case err := <-result:
		t.Fatalf("原写事务提交前，任务同步应等待写锁，而不是提前返回：%v", err)
	case <-time.After(200 * time.Millisecond):
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatalf("取得写锁后应更新原任务：%v", err)
	}
	tasks, err := data.ListTasks(ctx, update.OwnerID, 0, 10)
	if err != nil || len(tasks) != 1 || tasks[0].ID != original.ID || tasks[0].Status != update.Status || tasks[0].Progress != update.Progress {
		t.Fatalf("应只有原任务且进度已更新：%+v，%v", tasks, err)
	}
}

func TestInstanceFileBatchReceiptAndCardWaitForConcurrentWriter(t *testing.T) {
	data, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	now := time.Now()
	if added, err := data.AddInstanceFileReceipt(ctx, "batch", now.Add(time.Hour), &now, []byte("original")); err != nil || !added {
		t.Fatal(added, err)
	}
	update := ExternalTaskUpdate{ExternalKey: "instance-file-op:batch", OwnerID: 1, TaskType: "instance-file.move", Title: "批量移动文件", Status: "queued"}
	if err := data.UpdateInstanceFileReceipt(ctx, "batch", &now, []byte("queued"), &update); err != nil {
		t.Fatal(err)
	}
	before, err := data.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(before) != 1 {
		t.Fatal(before, err)
	}
	writer, err := testWritePool(t, data).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	if _, err := writer.ExecContext(ctx, `INSERT INTO panel_instance_file_receipts(id,expires_at,data) VALUES('other',?,'other')`, now.Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	update.Status = "succeeded"
	done := make(chan error, 1)
	go func() { done <- data.UpdateInstanceFileReceipt(ctx, "batch", nil, []byte("completed"), &update) }()
	select {
	case err := <-done:
		t.Fatalf("批次回执应该等待另一连接持有的写锁：%v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if previous, err := data.InstanceFileReceipt(ctx, "batch", now); err != nil || string(previous) != "queued" {
		t.Fatal(string(previous), err)
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if completed, err := data.InstanceFileReceipt(ctx, "batch", now); err != nil || string(completed) != "completed" {
		t.Fatal(string(completed), err)
	}
	if other, err := data.InstanceFileReceipt(ctx, "other", now); err != nil || string(other) != "other" {
		t.Fatal(string(other), err)
	}
	if tasks, err := data.ListTasks(ctx, 1, 0, 10); err != nil || len(tasks) != 1 || tasks[0].ID != before[0].ID || tasks[0].Status != "succeeded" {
		t.Fatal(tasks, err)
	}
}

func TestInstanceUploadBatchMirrorRejectsStaleSnapshotAfterClose(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if err := a.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	b, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	now := time.Now()
	open := []byte(`{"UploadBatch":{"Closed":false},"status":"pending"}`)
	closed := []byte(`{"UploadBatch":{"Closed":true},"status":"pending"}`)
	if added, err := a.AddInstanceFileReceipt(ctx, "batch", now.Add(time.Hour), &now, open); err != nil || !added {
		t.Fatal(added, err)
	}
	if added, err := a.AddInstanceUploadChild(ctx, "original-file", now.Add(time.Hour), nil, []byte(`{"upload":"original"}`), "batch"); err != nil || !added {
		t.Fatal(added, err)
	}
	task := ExternalTaskUpdate{ExternalKey: "instance-file-op:batch", OwnerID: 1, TaskType: "instance-file.upload-batch", Title: "批量上传文件", Status: "queued"}
	if err := a.UpdateInstanceUploadBatch(ctx, "batch", open, open, &now, task); err != nil {
		t.Fatal(err)
	}
	before, err := a.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(before) != 1 {
		t.Fatal(before, err)
	}
	writer, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	if _, err := writer.ExecContext(ctx, `UPDATE panel_instance_file_receipts SET data=? WHERE id='batch'`, closed); err != nil {
		t.Fatal(err)
	}
	stale, done := task, make(chan error, 1)
	stale.Status = "running"
	go func() { done <- b.UpdateInstanceUploadBatch(ctx, "batch", open, open, &now, stale) }()
	select {
	case err := <-done:
		t.Fatalf("任务卡同步应等待关闭批次写入提交：%v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("陈旧快照不应重新打开批次", err)
	}
	if added, err := b.AddInstanceUploadChild(ctx, "late-file", now.Add(time.Hour), nil, []byte(`{}`), "batch"); err != nil || added {
		t.Fatal(added, err)
	}
	task.Status = "failed"
	if err := b.UpdateInstanceUploadBatch(ctx, "batch", closed, closed, nil, task); err != nil {
		t.Fatal(err)
	}
	if got, err := b.InstanceFileReceipt(ctx, "original-file", now); err != nil || string(got) != `{"upload":"original"}` {
		t.Fatal(string(got), err)
	}
	if after, err := a.ListTasks(ctx, 1, 0, 10); err != nil || len(after) != 1 || after[0].ID != before[0].ID || after[0].Status != "failed" {
		t.Fatal(after, err)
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
