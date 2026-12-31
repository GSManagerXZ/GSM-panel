package store

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func scheduleStoreFixture(t *testing.T) (*Store, string, time.Time) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "schedule.sqlite")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	now := time.Date(2300, 1, 1, 0, 0, 0, 12345, time.UTC)
	ctx := t.Context()
	if _, err := s.sql.Exec(ctx, "TestFixture", `INSERT INTO users(id,username,password_hash,role,created_at) VALUES(1,'owner','fixture','user',0),(2,'admin','fixture','admin',0)`); err != nil {
		t.Fatal(err)
	}
	if err := s.AddNode(ctx, Node{ID: "node", Name: "节点"}, now); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveInstance(ctx, "instance", "node", "process.native", "remote", []byte(`{"Version":1,"MemberIDs":[1]}`)); err != nil {
		t.Fatal(err)
	}
	return s, path, now
}

func storeScheduleRule(id string, now time.Time) InstanceSchedule {
	count := int64(2)
	return InstanceSchedule{ID: id, InstanceID: "instance", NodeID: "node", OwnerID: 1, OwnerRole: "user", Name: id,
		RequestID: "req-" + id, PayloadDigest: "body-" + id, Status: "active", NextAt: &now, Remaining: &count,
		CreatedAt: now.Add(-time.Hour), UpdatedAt: now.Add(-time.Hour), Data: []byte(`{"rule":{}}`)}
}

func storeScheduleClaim(plan InstanceSchedule, suffix string, now time.Time) InstanceScheduleClaim {
	next := now.Add(time.Second)
	return InstanceScheduleClaim{Plan: plan, NextAt: &next,
		Run:  InstanceScheduleRun{ID: "run-" + suffix, Status: "running", UpdatedAt: now, Data: []byte(`{"steps":[{"requestId":"original-request","taskId":"original-task"}]}`)},
		Skip: InstanceScheduleRun{ID: "skip-" + suffix, Data: []byte(`{"message":"未派发"}`)}}
}

func storeSchedulePower(r InstanceScheduleRun, id, action, step, parent string, intent bool) InstancePowerBatchOperation {
	status, stepStatus := "pending", "pending"
	if intent {
		status, stepStatus = "running", "needsReview"
	}
	data := []byte(fmt.Sprintf(`{"id":%q,"instanceId":%q,"NodeID":%q,"Provider":"process.native","RemoteID":"remote","RunID":"generation","RunMode":"native","ScheduleRunID":%q,"OriginalOperationID":%q,"action":%q,"status":%q,"steps":[{"action":%q,"status":%q,"requestId":%q}]}`,
		id, r.InstanceID, r.NodeID, r.ID, parent, action, status, step, stepStatus, "request-"+id))
	return InstancePowerBatchOperation{ID: id, NodeID: r.NodeID, InstanceID: r.InstanceID, Data: data}
}

func mustCreateSchedule(t *testing.T, s *Store, plan InstanceSchedule) InstanceSchedule {
	t.Helper()
	p, created, err := s.CreateInstanceSchedule(t.Context(), plan)
	if err != nil || !created || p.Version != 1 {
		t.Fatalf("创建失败：%+v %v %v", p, created, err)
	}
	return p
}

func TestInstanceScheduleClaimConcurrentSameTrigger(t *testing.T) {
	s, path, now := scheduleStoreFixture(t)
	other, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	p := mustCreateSchedule(t, s, storeScheduleRule("plan", now))
	ctx := t.Context()
	if due, err := other.DueInstanceSchedules(ctx, now.Add(-time.Nanosecond), 2); err != nil || len(due) != 0 {
		t.Fatalf("不得把同秒内未来的点提前认领：%+v %v", due, err)
	}
	writer, err := testWritePool(t, s).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	if _, err := writer.ExecContext(ctx, `UPDATE panel_instances SET data=data WHERE id='instance'`); err != nil {
		t.Fatal(err)
	}

	ready := make(chan struct{}, 2)
	result := make(chan error, 2)
	for i, db := range []*Store{s, other} {
		go func() {
			ready <- struct{}{}
			_, err := db.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, fmt.Sprint(i), now))
			result <- err
		}()
	}
	<-ready
	<-ready
	select {
	case err := <-result:
		t.Fatalf("独立连接应等待原写事务，提前返回：%v", err)
	case <-time.After(120 * time.Millisecond):
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	first, second := <-result, <-result
	if !(first == nil && errors.Is(second, ErrInstanceScheduleConflict) || second == nil && errors.Is(first, ErrInstanceScheduleConflict)) {
		t.Fatalf("同个触发点须恰好认领一次：%v / %v", first, second)
	}
	runs, err := s.InstanceScheduleRuns(ctx, p.InstanceID, p.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != "running" || !runs[0].TriggerAt.Equal(now) {
		t.Fatalf("原触发点及回执应只留一条：%+v %v", runs, err)
	}
	got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID)
	if err != nil || got.Remaining == nil || *got.Remaining != 1 || got.NextAt == nil || !got.NextAt.Equal(now.Add(time.Second)) {
		t.Fatalf("次数和时点应只推进一次：%+v %v", got, err)
	}
}

func TestInstanceScheduleQuotaIdempotencyAndCAS(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("p", now))
	same := p
	same.ID = "another-id"
	if got, created, err := s.CreateInstanceSchedule(ctx, same); err != nil || created || got.ID != p.ID {
		t.Fatalf("幂等请求应返回原记录：%+v %v %v", got, created, err)
	}
	same.OwnerID, same.OwnerRole = 2, "admin"
	if _, _, err := s.CreateInstanceSchedule(ctx, same); !errors.Is(err, ErrInstanceScheduleRequest) {
		t.Fatalf("不同账号不能用相同请求号和摘要取得他人的原规则：%v", err)
	}
	same.OwnerID, same.OwnerRole, same.PayloadDigest = p.OwnerID, p.OwnerRole, "new"
	if _, _, err := s.CreateInstanceSchedule(ctx, same); !errors.Is(err, ErrInstanceScheduleRequest) {
		t.Fatalf("同编号不能覆盖原规则：%v", err)
	}
	name := storeScheduleRule("another-id", now)
	name.Name = " P "
	if _, _, err := s.CreateInstanceSchedule(ctx, name); !errors.Is(err, ErrInstanceScheduleName) {
		t.Fatalf("未结束重名应拒绝：%v", err)
	}
	for i := 0; i < 7; i++ {
		mustCreateSchedule(t, s, storeScheduleRule(fmt.Sprintf("p-%d", i), now))
	}
	if _, _, err := s.CreateInstanceSchedule(ctx, storeScheduleRule("ninth", now)); !errors.Is(err, ErrInstanceScheduleLimit) {
		t.Fatalf("第九条应拒绝：%v", err)
	}
	edited := p
	edited.Data = []byte(`{"rule":{"edited":true}}`)
	if err := s.UpdateInstanceSchedule(ctx, edited); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateInstanceSchedule(ctx, p); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("旧版本不能覆盖编辑：%v", err)
	}
	if err := s.DeleteInstanceSchedule(ctx, p.InstanceID, p.ID, p.Version, now); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("旧版本不能删除新规则：%v", err)
	}
	got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID)
	if err != nil || got.Version != 2 || !bytes.Equal(got.Data, edited.Data) {
		t.Fatalf("旧写入不能覆盖新数据：%+v %v", got, err)
	}
	if err := s.DeleteInstanceSchedule(ctx, p.InstanceID, p.ID, got.Version, now); err != nil {
		t.Fatal(err)
	}
	mustCreateSchedule(t, s, name)
}

func TestInstanceScheduleDispatchAuthAndStickyRevocation(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("plan", now))
	in := storeScheduleClaim(p, "authorization", now)
	run, err := s.ClaimInstanceSchedule(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	admin := storeScheduleRule("admin-plan", now)
	admin.OwnerID, admin.OwnerRole = 2, "admin"
	mustCreateSchedule(t, s, admin)
	for i, members := range [][]int64{{}, {1}} {
		update := InstanceAssignmentUpdate{Version: int64(i + 1), MemberIDs: members}
		if _, err := s.UpdateInstanceAndInvalidateSchedules(ctx, "instance", "node", "process.native", "remote", update, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SaveInstanceScheduleDispatch(ctx, run); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("重新分配也不能恢复未派发的旧规则：%v", err)
	}
	got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID)
	if err != nil || got.Status != "paused" || got.NextAt != nil || *got.Remaining != 1 {
		t.Fatalf("普通成员计划应暂停，不能再扣次数：%+v %v", got, err)
	}
	if got, err := s.InstanceSchedule(ctx, admin.InstanceID, admin.ID); err != nil || got.Status != "active" || got.Version != 1 {
		t.Fatalf("分配变化不能禁用管理员计划：%+v %v", got, err)
	}
	p = mustCreateSchedule(t, s, storeScheduleRule("ban-roundtrip", now))
	if err := s.BanUser(2, p.OwnerID); err != nil {
		t.Fatal(err)
	}
	if err := s.UnbanUser(2, p.OwnerID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, "banned", now)); !errors.Is(err, ErrInstanceScheduleAuthorization) {
		t.Fatalf("封禁后再解禁也不能自行恢复：%v", err)
	}
	if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != "paused" || *got.Remaining != 2 {
		t.Fatalf("封禁计划应暂停且原次数不变：%+v %v", got, err)
	}
}

func TestUpdateInstanceAssignmentPreservesConcurrentFieldsAndChecksVersion(t *testing.T) {
	s, path, now := scheduleStoreFixture(t)
	other, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Close() })
	ctx := t.Context()
	// 模拟管理员读取分配记录后，另一连接先记下 Minecraft 版本。
	if err := s.RememberMinecraftModVersion(ctx, "instance", "1.21.4"); err != nil {
		t.Fatal(err)
	}
	expiry := now.Add(time.Hour).UTC()
	assigned := InstanceAssignmentUpdate{Version: 1, MemberIDs: []int64{2}, UpdateExpiry: true, ExpiresAt: &expiry, AutoDelete: true, DeleteAfterDays: 7}
	raw, err := other.UpdateInstanceAndInvalidateSchedules(ctx, "instance", "node", "process.native", "remote", assigned, now)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Version, DeleteAfterDays int64
		MemberIDs                []int64
		ExpiresAt                *time.Time
		AutoDelete               bool
		MinecraftModVersion      string
	}
	if err != nil || json.Unmarshal(raw, &got) != nil {
		t.Fatal(err, string(raw))
	}
	if got.Version != 2 || len(got.MemberIDs) != 1 || got.MemberIDs[0] != 2 || got.ExpiresAt == nil || !got.ExpiresAt.Equal(expiry) ||
		!got.AutoDelete || got.DeleteAfterDays != 7 || got.MinecraftModVersion != "1.21.4" {
		t.Fatalf("分配只应更新分配字段并保留并发版本记录：%+v %s", got, raw)
	}
	// 旧记录以同一原版本再次回写必须失败，不能覆盖新分配。
	stale := InstanceAssignmentUpdate{Version: 1, MemberIDs: []int64{1}}
	if _, err := s.UpdateInstanceAndInvalidateSchedules(ctx, "instance", "node", "process.native", "remote", stale, now); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("陈旧版本回写应失败：%v", err)
	}
	raw, err = s.Instance(ctx, "instance")
	if err != nil || json.Unmarshal(raw, &got) != nil {
		t.Fatal(err, string(raw))
	}
	if got.Version != 2 || len(got.MemberIDs) != 1 || got.MemberIDs[0] != 2 || !got.AutoDelete || got.MinecraftModVersion != "1.21.4" {
		t.Fatalf("陈旧回写不得改变实例记录：%+v %s", got, raw)
	}
	if err := s.RememberMinecraftModVersion(ctx, "instance", "1.21.5"); err != nil {
		t.Fatal(err)
	}
	raw, err = other.UpdateInstanceAndInvalidateSchedules(ctx, "instance", "node", "process.native", "remote", InstanceAssignmentUpdate{Version: 2, UpdateExpiry: true}, now)
	if err != nil || json.Unmarshal(raw, &got) != nil || got.Version != 3 || got.ExpiresAt != nil || got.AutoDelete || !slices.Equal(got.MemberIDs, []int64{2}) || got.MinecraftModVersion != "1.21.5" {
		t.Fatal("只改到期时间不能覆盖成员或新模组版本", string(raw), err)
	}
}

func TestInstanceScheduleBusySkipAndDurableDetach(t *testing.T) {
	for _, removeNode := range []bool{false, true} {
		t.Run(fmt.Sprint(removeNode), func(t *testing.T) {
			s, _, now := scheduleStoreFixture(t)
			ctx := t.Context()
			p := mustCreateSchedule(t, s, storeScheduleRule("p", now))
			q := mustCreateSchedule(t, s, storeScheduleRule("q", now))
			if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "running", []byte(`{}`), true); err != nil {
				t.Fatal(err)
			}
			skip, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(q, "busy", now))
			if err != nil || skip.Status != "skipped" {
				t.Fatalf("在途手动电源应跳过：%+v %v", skip, err)
			}
			if got, err := s.InstanceSchedule(ctx, q.InstanceID, q.ID); err != nil || *got.Remaining != 2 {
				t.Fatalf("跳过不能消耗执行次数：%+v %v", got, err)
			}
			if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "completed", []byte(`{}`), false); err != nil {
				t.Fatal(err)
			}
			r, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, "detach", now))
			if err != nil || r.Status != "running" {
				t.Fatalf("应成功建立执行：%+v %v", r, err)
			}
			op := storeSchedulePower(r, "child", "start", "instance.start", "", false)
			stale := r
			stale.Revision++
			if err := s.SaveInstanceSchedulePower(ctx, stale, op); !errors.Is(err, ErrInstanceScheduleConflict) {
				t.Fatalf("过期执行修订不应新增子操作：%v", err)
			}
			if err := s.SaveInstanceSchedulePower(ctx, r, op); err != nil {
				t.Fatal(err)
			}
			r, err = s.InstanceScheduleRun(ctx, r.ID)
			if err != nil || r.Revision != 2 || r.OperationID != op.ID {
				t.Fatalf("子操作及运行关联应原子成功：%+v %v", r, err)
			}
			if removeNode {
				if err := s.RemoveNode(ctx, p.NodeID); err != nil {
					t.Fatal(err)
				}
				if err := s.AddNode(ctx, Node{ID: p.NodeID, Name: "新登记"}, now); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := s.WriteInstanceOperation(ctx, "delete", p.NodeID, p.InstanceID, "running", []byte(`{}`), true); err != nil {
					t.Fatal(err)
				}
				if err := s.FinishInstanceDeletion(ctx, "delete", p.InstanceID, p.NodeID, "process.native", "remote", []byte(`{}`)); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != "detached" || got.NextAt != nil {
				t.Fatalf("脱离后不能继续排程：%+v %v", got, err)
			}
			if got, err := s.InstanceScheduleRun(ctx, r.ID); err != nil || got.Status != "needsReview" || got.OperationID != op.ID || !bytes.Equal(got.Data, r.Data) {
				t.Fatalf("脱离后保留原编号、不推断成功：%+v %v", got, err)
			}
			if live, err := s.ActiveInstanceScheduleRuns(ctx); err != nil || len(live) != 0 {
				t.Fatalf("旧运行不得在重新登记后恢复跟踪：%+v %v", live, err)
			}
			r.Status = "completed"
			if err := s.UpdateInstanceScheduleRun(ctx, r); !errors.Is(err, ErrInstanceScheduleConflict) {
				t.Fatalf("迟到回执不得冲掉已脱离记录：%v", err)
			}
		})
	}
}

func TestInstanceScheduleChildPowerSerializesWithManualOperation(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("power", now))
	r, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, "power", now))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "running", []byte(`{}`), true); err != nil {
		t.Fatal(err)
	}
	stop := storeSchedulePower(r, "stop", "stop", "instance.stop", "", false)
	if err := s.SaveInstanceSchedulePower(ctx, r, stop); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("认领后新增的人工电源产生冲突时，不能保存子操作：%v", err)
	}
	if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "completed", []byte(`{}`), false); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveInstanceSchedulePower(ctx, r, stop); err != nil {
		t.Fatal(err)
	}
	r, err = s.InstanceScheduleRun(ctx, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	stopIntent := storeSchedulePower(r, "stop", "stop", "instance.stop", "", true)
	if err := s.WriteScheduledInstanceOperationIntent(ctx, r.ID, stopIntent, now); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteScheduledInstanceOperationIntent(ctx, r.ID, stopIntent, now); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("原派发意图已写入，不得重复认领同一步骤：%v", err)
	}
	forced := storeSchedulePower(r, "force", "forceStop", "instance.forceStop", "manual", false)
	if err := s.SaveInstanceSchedulePower(ctx, r, forced); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("不能借用其它操作进行计划强停：%v", err)
	}
	forced = storeSchedulePower(r, "force", "forceStop", "instance.forceStop", "stop", false)
	if err := s.SaveInstanceSchedulePower(ctx, r, forced); err != nil {
		t.Fatalf("允许为该执行的原停止创建强停子操作：%v", err)
	}
	forceIntent := storeSchedulePower(r, "force", "forceStop", "instance.forceStop", "stop", true)
	if err := s.SetNodeMaintenance(ctx, r.NodeID, true); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteScheduledInstanceOperationIntent(ctx, r.ID, forceIntent, now); !errors.Is(err, ErrNodeMaintenance) {
		t.Fatalf("排队后的维护必须阻止节点派发：%v", err)
	}
	if b, err := s.InstanceOperation(ctx, forced.ID); err != nil || !bytes.Equal(b, forced.Data) {
		t.Fatalf("未提交的意图不能覆盖原排队记录：%s %v", b, err)
	}
	if err := s.SetNodeMaintenance(ctx, r.NodeID, false); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteScheduledInstanceOperationIntent(ctx, r.ID, forceIntent, now); err != nil {
		t.Fatal(err)
	}
}

func TestInstanceScheduleQueuedPowerDoesNotDispatchAfterAuthorizationChange(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("power-auth", now))
	r, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, "power-auth", now))
	if err != nil {
		t.Fatal(err)
	}
	op := storeSchedulePower(r, "start", "start", "instance.start", "", false)
	if err := s.SaveInstanceSchedulePower(ctx, r, op); err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(2, p.OwnerID); err != nil {
		t.Fatal(err)
	}
	if err := s.UnbanUser(2, p.OwnerID); err != nil {
		t.Fatal(err)
	}
	intent := storeSchedulePower(r, "start", "start", "instance.start", "", true)
	if err := s.WriteScheduledInstanceOperationIntent(ctx, r.ID, intent, now); !errors.Is(err, ErrInstanceScheduleAuthorization) {
		t.Fatalf("排队后经历封禁的旧规则不得派发：%v", err)
	}
	if b, err := s.InstanceOperation(ctx, op.ID); err != nil || !bytes.Equal(b, op.Data) {
		t.Fatalf("权限拒绝不能保存为已派发：%s %v", b, err)
	}
}

func TestInstanceScheduleExhaustedRunStillCountsUntilTerminal(t *testing.T) {
	for _, once := range []bool{false, true} {
		t.Run(fmt.Sprint(once), func(t *testing.T) {
			s, _, now := scheduleStoreFixture(t)
			ctx := t.Context()
			plan := storeScheduleRule("last", now)
			if !once {
				*plan.Remaining = 1
			}
			p := mustCreateSchedule(t, s, plan)
			for i := range 7 {
				mustCreateSchedule(t, s, storeScheduleRule(fmt.Sprintf("other-%d", i), now))
			}
			claim := storeScheduleClaim(p, "last", now)
			if once {
				claim.NextAt = nil
			}
			r, err := s.ClaimInstanceSchedule(ctx, claim)
			if err != nil {
				t.Fatal(err)
			}
			if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != "active" || got.NextAt != nil {
				t.Fatalf("最后一轮在途，仅退出到期扫描，仍是未结束计划：%+v %v", got, err)
			}
			if due, err := s.DueInstanceSchedules(ctx, now, 20); err != nil || len(due) != 7 {
				t.Fatalf("不得再次认领最后一轮的计划：%+v %v", due, err)
			}
			if _, _, err := s.CreateInstanceSchedule(ctx, storeScheduleRule("ninth", now)); !errors.Is(err, ErrInstanceScheduleLimit) {
				t.Fatalf("在途计划不能提前释放配额：%v", err)
			}
			newPlan := storeScheduleRule("different-id", now)
			newPlan.Name = plan.Name
			if _, _, err := s.CreateInstanceSchedule(ctx, newPlan); !errors.Is(err, ErrInstanceScheduleName) {
				t.Fatalf("在途计划不能提前释放名称：%v", err)
			}
			r.Status = "needsReview"
			if err := s.UpdateInstanceScheduleRun(ctx, r); err != nil {
				t.Fatal(err)
			}
			if err := s.CompleteExhaustedInstanceSchedules(ctx, now); err != nil {
				t.Fatal(err)
			}
			if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != "active" {
				t.Fatalf("待核查执行不是终态：%+v %v", got, err)
			}
			r, err = s.InstanceScheduleRun(ctx, r.ID)
			if err != nil {
				t.Fatal(err)
			}
			r.Status = "failed"
			if err := s.UpdateInstanceScheduleRun(ctx, r); err != nil {
				t.Fatal(err)
			}
			if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != "completed" {
				t.Fatalf("终态后才标记计划结束：%+v %v", got, err)
			}
			mustCreateSchedule(t, s, newPlan)
		})
	}
}

func TestInstanceScheduleFinishRollback(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("atomic", now))
	in := storeScheduleClaim(p, "last", now)
	in.NextAt = nil
	r, err := s.ClaimInstanceSchedule(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	// 让第二次写入失败，验证执行状态与 revision 都不能提前提交。
	if _, err := s.sql.Exec(ctx, "TestFixture", `CREATE TRIGGER reject_finish BEFORE UPDATE OF status ON panel_instance_schedules
 WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'reject finish'); END`); err != nil {
		t.Fatal(err)
	}
	r.Status = "completed"
	if err := s.UpdateInstanceScheduleRun(ctx, r); err == nil {
		t.Fatal("计划收尾失败却提交了执行终态")
	}
	if got, err := s.InstanceScheduleRun(ctx, r.ID); err != nil || got.Status != "running" || got.Revision != r.Revision {
		t.Fatalf("执行记录没有回滚：%+v %v", got, err)
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", "DROP TRIGGER reject_finish"); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateInstanceScheduleRun(ctx, r); err != nil {
		t.Fatal(err)
	}
}

func TestInstanceScheduleConcurrentFinish(t *testing.T) {
	s, path, now := scheduleStoreFixture(t)
	other, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("race", now))
	in := storeScheduleClaim(p, "race", now)
	in.NextAt = nil
	r, err := s.ClaimInstanceSchedule(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	// 暂时占住写锁，让两个恢复任务争用同一 revision。此时只读快照仍应能读取原状态。
	writer, err := testWritePool(t, s).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	r.Status = "completed"
	ready := make(chan struct{}, 2)
	results := make(chan error, 2)
	for _, db := range []*Store{s, other} {
		go func() {
			ready <- struct{}{}
			results <- db.UpdateInstanceScheduleRun(ctx, r)
		}()
	}
	<-ready
	<-ready
	rows, err := other.InstanceScheduleSummaries(ctx, p.InstanceID, nil)
	if err != nil || len(rows) != 1 || rows[0].Plan.Status != "active" || rows[0].LastRun == nil || rows[0].LastRun.Status != "running" {
		t.Fatalf("提交前应能读取原计划与执行：%+v %v", rows, err)
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	first, second := <-results, <-results
	if !(first == nil && errors.Is(second, ErrInstanceScheduleConflict) || second == nil && errors.Is(first, ErrInstanceScheduleConflict)) {
		t.Fatalf("终态只能提交一次：%v / %v", first, second)
	}
	rows, err = other.InstanceScheduleSummaries(ctx, p.InstanceID, &p.ID)
	if err != nil || len(rows) != 1 || rows[0].LastRun == nil {
		t.Fatal(rows, err)
	}
	plan, run := rows[0].Plan, rows[0].LastRun
	if run.Status != "completed" || run.Revision != r.Revision+1 || plan.Status != "completed" || plan.Remaining == nil || *plan.Remaining != 1 {
		t.Fatalf("执行与计划应同时结束且只扣一次：%+v %+v", plan, run)
	}
}

func TestInstanceScheduleFinishBoundaries(t *testing.T) {
	for _, tc := range []struct{ name, status, want string }{
		{"skip", "skipped", "completed"},
		{"review", "needsReview", "completed"},
		{"edited", "completed", "active"},
		{"recurring", "completed", "active"},
		{"legacy", "completed", "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _, now := scheduleStoreFixture(t)
			ctx := t.Context()
			p := mustCreateSchedule(t, s, storeScheduleRule("last", now))
			in := storeScheduleClaim(p, tc.name, now)
			in.Offline = tc.name == "skip"
			if tc.name != "recurring" {
				in.NextAt = nil
			}
			r, err := s.ClaimInstanceSchedule(ctx, in)
			if err != nil {
				t.Fatal(err)
			}
			switch tc.name {
			case "skip":
				if r.Status != "skipped" {
					t.Fatal(r)
				}
			case "legacy":
				// 旧版本可能在写回执行终态后退出，保留启动恢复路径。
				if _, err := s.sql.Exec(ctx, "TestFixture", "UPDATE panel_instance_schedule_runs SET status='completed' WHERE id=?", r.ID); err != nil {
					t.Fatal(err)
				}
				if err := s.CompleteExhaustedInstanceSchedules(ctx, now); err != nil {
					t.Fatal(err)
				}
			default:
				if tc.name == "edited" {
					p.NextAt = nil
					if err := s.UpdateInstanceSchedule(ctx, p); err != nil {
						t.Fatal(err)
					}
				}
				r.Status = tc.status
				if r.Status == "needsReview" {
					r.Data = []byte(`{"finishedAt":"2300-01-01T00:00:00Z"}`)
				}
				if err := s.UpdateInstanceScheduleRun(ctx, r); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := s.InstanceSchedule(ctx, p.InstanceID, p.ID); err != nil || got.Status != tc.want {
				t.Fatal(got, err)
			}
		})
	}
}

func TestInstanceScheduleDirectDispatchBusyDoesNotPersistIntent(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	p := mustCreateSchedule(t, s, storeScheduleRule("command", now))
	r, err := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(p, "command", now))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "needsReview", []byte(`{}`), true); err != nil {
		t.Fatal(err)
	}
	intent := r
	intent.Data = []byte(`{"steps":[{"requestId":"new-intent","status":"dispatching"}]}`)
	if err := s.SaveInstanceScheduleDispatch(ctx, intent); !errors.Is(err, ErrInstanceScheduleBusy) {
		t.Fatalf("已有未结电源操作时不能写入普通派发意图：%v", err)
	}
	if got, err := s.InstanceScheduleRun(ctx, r.ID); err != nil || got.Revision != r.Revision || !bytes.Equal(got.Data, r.Data) {
		t.Fatalf("拒绝派发不能覆盖原执行记录：%+v %v", got, err)
	}
	if err := s.WriteInstanceOperation(ctx, "manual", p.NodeID, p.InstanceID, "completed", []byte(`{}`), false); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveInstanceScheduleDispatch(ctx, intent); err != nil {
		t.Fatalf("操作真正终态后允许保存派发意图：%v", err)
	}
}

func TestInstanceScheduleTerminalRetention(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	candidate := storeScheduleRule("retention", now)
	candidate.Remaining = nil
	p := mustCreateSchedule(t, s, candidate)
	for i := 0; i < 105; i++ {
		in := storeScheduleClaim(p, fmt.Sprint(i), now)
		in.Offline = i != 0
		if _, err := s.ClaimInstanceSchedule(ctx, in); err != nil {
			t.Fatal(err)
		}
		p.NextAt = in.NextAt
		now = *in.NextAt
	}
	runs, err := s.InstanceScheduleRuns(ctx, p.InstanceID, p.ID)
	if err != nil || len(runs) != 101 || runs[0].ID != "skip-104" || runs[99].ID != "skip-5" || runs[100].ID != "run-0" {
		t.Fatalf("正常只保留 100 条终态及全部在途：共 %d，%v", len(runs), err)
	}
	rows, err := s.InstanceScheduleSummaries(ctx, p.InstanceID, &p.ID)
	if err != nil || len(rows) != 1 || rows[0].LastRun == nil || rows[0].LastRun.ID != runs[0].ID {
		t.Fatalf("摘要与执行记录的最新一项应一致：%+v %v", rows, err)
	}
	r := runs[100]
	r.Status = "needsReview"
	if err := s.UpdateInstanceScheduleRun(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateInstanceScheduleRun(ctx, r); !errors.Is(err, ErrInstanceScheduleConflict) {
		t.Fatalf("旧 revision 不得覆盖新结果：%v", err)
	}
}
