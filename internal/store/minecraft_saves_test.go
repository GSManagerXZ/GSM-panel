package store

import (
	"errors"
	"sync"
	"testing"
	"time"
)

func saveFixtureOp(id string) SaveOp {
	return SaveOp{SaveView: SaveView{ID: id, RequestID: "req-" + id, SaveID: "item-" + id, Kind: "backup", Phase: "waiting", Status: "queued", Revision: 1}, InstanceID: "instance", NodeID: "node", Library: "library", Edition: "java", ActorID: 1}
}
func TestSaveConcurrentWriters(t *testing.T) {
	s, path, _ := scheduleStoreFixture(t)
	other, e := Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	ctx := t.Context()
	b, e := s.BackupLimit(ctx, "instance")
	if e != nil || b.Max != 10 || b.Version != 1 {
		t.Fatal(b, e)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for id, db := range map[string]*Store{"a": s, "b": other} {
		wg.Go(func() { results <- db.AddSaveOp(ctx, saveFixtureOp(id)) })
	}
	wg.Wait()
	a, bErr := <-results, <-results
	if (a == nil) == (bErr == nil) || !errors.Is(errors.Join(a, bErr), ErrSaveConflict) {
		t.Fatal(a, bErr)
	}
	if _, e = s.SetBackupLimit(ctx, "", new(int64(3)), 1); e != nil {
		t.Fatal(e)
	}
	if _, e = other.SetBackupLimit(ctx, "", new(int64(4)), 1); !errors.Is(e, ErrSaveConflict) {
		t.Fatal(e)
	}
	b, e = other.SetBackupLimit(ctx, "instance", new(int64(1)), 2)
	if e != nil || b.Max != 1 {
		t.Fatal(e, b)
	}
	b, e = s.SetBackupLimit(ctx, "instance", nil, b.Version)
	if e != nil || b.Max != 3 || b.Override != nil {
		t.Fatal(e, b)
	}
}
func TestSaveRotationAndGuard(t *testing.T) {
	s, _, _ := scheduleStoreFixture(t)
	ctx := t.Context()
	if _, e := s.SetBackupLimit(ctx, "", new(int64(1)), 1); e != nil {
		t.Fatal(e)
	}
	for _, src := range []string{"manual", "import", "switchGuard", "scheduled"} {
		o := saveFixtureOp(src)
		if src == "import" {
			o.Kind = "import"
		}
		if src == "switchGuard" {
			o.Kind = "activate"
			o.SaveID = "item-manual"
		}
		if src == "scheduled" {
			o.RunID = "run"
		}
		if e := s.AddSaveOp(ctx, o); e != nil {
			t.Fatal(e)
		}
		o.Status = "succeeded"
		if e := s.CommitSave(ctx, o, &MCSave{ID: "item-" + src, Source: src}, "", src == "switchGuard"); e != nil {
			t.Fatal(e)
		}
		if e := s.CommitSave(ctx, o, nil, "item-import", false); !errors.Is(e, ErrSaveConflict) {
			t.Fatal("stale receipt", e)
		}
	}
	var full *BackupFull
	if e := s.AddSaveOp(ctx, saveFixtureOp("extra")); !errors.As(e, &full) || full.Used != 1 || full.Max != 1 {
		t.Fatal(e)
	}
	items, e := s.Saves(ctx, "instance")
	if e != nil || len(items) != 4 {
		t.Fatal(items, e)
	}
	for _, x := range items {
		if (x.Source == "manual") != (x.State == "retiring") {
			t.Fatal(x)
		}
	}
	_, _, _, active, _, e := s.SaveLibrary(ctx, "instance")
	if e != nil || active != "" {
		t.Fatal(active, e)
	}
}
func TestScheduleBackupIntentIsAtomic(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	plan := mustCreateSchedule(t, s, storeScheduleRule("schedule", now))
	run, e := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(plan, "backup", now))
	if e != nil {
		t.Fatal(e)
	}
	o := saveFixtureOp("backup")
	o.RunID = run.ID
	stale := run
	stale.Revision++
	if e = s.SaveInstanceScheduleBackup(ctx, stale, o); !errors.Is(e, ErrInstanceScheduleConflict) {
		t.Fatal(e)
	}
	if busy, e := s.SaveBusy(ctx, "instance"); e != nil || busy {
		t.Fatal(busy, e)
	}
	if e = s.SaveInstanceScheduleBackup(ctx, run, o); e != nil {
		t.Fatal(e)
	}
	saved, e := s.InstanceScheduleRun(ctx, run.ID)
	if e != nil || saved.OperationID != "" || saved.Revision != run.Revision+1 {
		t.Fatal(saved, e)
	}
	if e = s.SaveInstanceScheduleBackup(ctx, saved, o); e == nil {
		t.Fatal("duplicate intent")
	}
}

func TestSaveBackupLimitVersionIsMonotonicAcrossInherit(t *testing.T) {
	s, _, _ := scheduleStoreFixture(t)
	ctx := t.Context()
	b, e := s.BackupLimit(ctx, "instance")
	if e != nil || b.Version != 1 {
		t.Fatal(b, e)
	}
	b, e = s.SetBackupLimit(ctx, "instance", new(int64(5)), b.Version)
	if e != nil || b.Override == nil || *b.Override != 5 || b.Version <= 1 {
		t.Fatal(b, e)
	}
	old := b.Version
	b, e = s.SetBackupLimit(ctx, "instance", nil, b.Version)
	if e != nil || b.Override != nil || b.Max != 10 || b.Version <= old {
		t.Fatal("恢复继承必须保留覆盖行并递增代次", b, e)
	}
	stale := old
	b, e = s.SetBackupLimit(ctx, "instance", new(int64(2)), stale)
	if !errors.Is(e, ErrSaveConflict) {
		t.Fatalf("旧覆盖版本在继承后必须 409：%+v %v", b, e)
	}
	b, e = s.SetBackupLimit(ctx, "instance", new(int64(2)), b.Version)
	if e != nil || b.Override == nil || *b.Override != 2 {
		t.Fatal(b, e)
	}
	var rows int
	if e = s.db.QueryRowContext(ctx, `SELECT count(*) FROM mc_save_overrides WHERE instance_id='instance'`).Scan(&rows); e != nil || rows != 1 {
		t.Fatal("恢复继承后仍须保留单实例覆盖行", rows, e)
	}
}

// BLOCKER ⑦：普通导入派发意图必须在同一事务内原子复核发起人授权：
// 账号被封禁/角色变化、会话登出、实例撤权或到期都拒绝派发 normalize。
func TestSaveBeginImportTaskRechecksAuthorization(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	deadline := int64(4102444800) // 远期 unix 秒
	// run 先落库一条排队中的普通导入，再调用 BeginSaveTask 模拟派发意图写事务；
	// 结束后释放单写者占位，便于后续用例。
	run := func(id string, mutate func(SaveOp) SaveOp) error {
		o := saveFixtureOp(id)
		o.Kind, o.Role = "import", "user"
		if mutate != nil {
			o = mutate(o)
		}
		if e := s.AddSaveOp(ctx, o); e != nil {
			t.Fatal(e)
		}
		e := s.BeginSaveTask(ctx, o, now)
		if _, u := s.sql.Exec(ctx, "TestFixture", `UPDATE mc_save_ops SET status='failed', phase='failed' WHERE id=?`, id); u != nil {
			t.Fatal(u)
		}
		return e
	}
	if e := run("ok-plain", nil); e != nil {
		t.Fatalf("合法普通导入必须可派发：%v", e)
	}
	// 发起人被封禁。
	if e := s.BanUser(2, 1); e != nil {
		t.Fatal(e)
	}
	if e := run("banned", nil); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("发起人被封禁必须拒绝派发：%v", e)
	}
	if e := s.UnbanUser(2, 1); e != nil {
		t.Fatal(e)
	}
	// 会话不存在。
	if e := run("no-session", func(o SaveOp) SaveOp { o.Session = "no-such-session"; return o }); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("会话不存在必须拒绝派发：%v", e)
	}
	// 有效会话可派发。
	if _, e := s.sql.Exec(ctx, "TestFixture", `INSERT INTO sessions(id,token_hash,user_id,expires_at,revoked,created_at) VALUES('sess-live', x'0011', 1, ?, 0, 0)`, deadline); e != nil {
		t.Fatal(e)
	}
	if e := run("live-session", func(o SaveOp) SaveOp { o.Session = "sess-live"; return o }); e != nil {
		t.Fatalf("有效会话必须可派发：%v", e)
	}
	// 会话被撤销（登出）。
	if _, e := s.sql.Exec(ctx, "TestFixture", `UPDATE sessions SET revoked=1 WHERE id='sess-live'`); e != nil {
		t.Fatal(e)
	}
	if e := run("revoked-session", func(o SaveOp) SaveOp { o.Session = "sess-live"; return o }); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("会话撤销后必须拒绝派发：%v", e)
	}
	// API Key 撤销同样拒绝。
	if _, e := s.sql.Exec(ctx, "TestFixture", `INSERT INTO api_keys(id,user_id,name,key_hash,revoked,created_at) VALUES('key-1', 1, 'mcp', x'0022', 0, 0)`); e != nil {
		t.Fatal(e)
	}
	if e := run("live-key", func(o SaveOp) SaveOp { o.Session = "key:key-1"; return o }); e != nil {
		t.Fatalf("有效 API Key 必须可派发：%v", e)
	}
	if _, e := s.sql.Exec(ctx, "TestFixture", `UPDATE api_keys SET revoked=1 WHERE id='key-1'`); e != nil {
		t.Fatal(e)
	}
	if e := run("revoked-key", func(o SaveOp) SaveOp { o.Session = "key:key-1"; return o }); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("API Key 撤销后必须拒绝派发：%v", e)
	}
	// 角色变化。
	if _, e := s.sql.Exec(ctx, "TestFixture", `UPDATE users SET role='admin' WHERE id=1`); e != nil {
		t.Fatal(e)
	}
	if e := run("role-changed", nil); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("发起人角色变化必须拒绝派发：%v", e)
	}
	if _, e := s.sql.Exec(ctx, "TestFixture", `UPDATE users SET role='user' WHERE id=1`); e != nil {
		t.Fatal(e)
	}
	// 撤销实例授权（移出成员）。
	if e := s.UpdateInstance(ctx, "instance", "node", "process.native", "remote", []byte(`{"MemberIDs":[2]}`)); e != nil {
		t.Fatal(e)
	}
	if e := run("membership-revoked", nil); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("撤销实例授权必须拒绝派发：%v", e)
	}
	// 恢复成员但实例已到期。
	expired := now.Add(-time.Second)
	if e := s.UpdateInstance(ctx, "instance", "node", "process.native", "remote", []byte(`{"MemberIDs":[1],"ExpiresAt":"`+expired.UTC().Format("2006-01-02T15:04:05Z")+`"}`)); e != nil {
		t.Fatal(e)
	}
	if e := run("expired", nil); !errors.Is(e, ErrSaveAuthorization) {
		t.Fatalf("实例到期必须拒绝派发：%v", e)
	}
	// 管理员不受成员名单或到期限制。
	if e := run("admin-ok", func(o SaveOp) SaveOp { o.ActorID, o.Role = 2, "admin"; return o }); e != nil {
		t.Fatalf("管理员普通导入必须可派发：%v", e)
	}
	// 非 import 类型不在本复核范围（封禁的 backup 由 runner saveActor 兜底）。
	if e := s.BanUser(2, 1); e != nil {
		t.Fatal(e)
	}
	backup := saveFixtureOp("backup-skipped")
	if e := s.AddSaveOp(ctx, backup); e != nil {
		t.Fatal(e)
	}
	if e := s.BeginSaveTask(ctx, backup, now); e != nil {
		t.Fatalf("backup 不应触发导入授权复核：%v", e)
	}
}

func TestSaveGetStrictInstanceOwnership(t *testing.T) {
	s, _, _ := scheduleStoreFixture(t)
	ctx := t.Context()
	if e := s.SaveInstance(ctx, "other-instance", "node", "process.native", "remote-2", []byte(`{}`)); e != nil {
		t.Fatal(e)
	}
	a := saveFixtureOp("a")
	b := saveFixtureOp("b")
	b.InstanceID = "other-instance"
	if e := s.AddSaveOp(ctx, a); e != nil {
		t.Fatal(e)
	}
	if e := s.AddSaveOp(ctx, b); e != nil {
		t.Fatal(e)
	}
	got, e := s.GetSaveOp(ctx, "instance", "a")
	if e != nil || got.ID != "a" || got.InstanceID != "instance" {
		t.Fatal(got, e)
	}
	if _, e = s.GetSaveOp(ctx, "instance", "b"); !errors.Is(e, ErrSaveNotFound) {
		t.Fatal("不得从其他实例读取操作回执", e)
	}
	if _, e = s.GetSaveOp(ctx, "other-instance", "a"); !errors.Is(e, ErrSaveNotFound) {
		t.Fatal("不得跨实例读取操作回执", e)
	}
}

func TestSaveInstanceScheduleIntentChecksAuthorizationAndExpiry(t *testing.T) {
	s, _, now := scheduleStoreFixture(t)
	ctx := t.Context()
	plan := mustCreateSchedule(t, s, storeScheduleRule("plan", now))
	run, e := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(plan, "1", now))
	if e != nil {
		t.Fatal(e)
	}
	if e = s.BanUser(2, plan.OwnerID); e != nil {
		t.Fatal(e)
	}
	if e = s.UnbanUser(2, plan.OwnerID); e != nil {
		t.Fatal(e)
	}
	o := saveFixtureOp("ban-roundtrip")
	o.RunID = run.ID
	if e = s.SaveInstanceScheduleBackup(ctx, run, o); !errors.Is(e, ErrInstanceScheduleAuthorization) {
		t.Fatalf("封禁再解禁后旧代次计划不能继续派发：%v", e)
	}
	p, e := s.InstanceSchedule(ctx, plan.InstanceID, plan.ID)
	if e != nil || p.Status != "paused" {
		t.Fatalf("授权失效应暂停计划：%+v %v", p, e)
	}

	admin := storeScheduleRule("admin-plan", now)
	admin.OwnerID, admin.OwnerRole = 2, "admin"
	adminPlan := mustCreateSchedule(t, s, admin)
	adminRun, e := s.ClaimInstanceSchedule(ctx, storeScheduleClaim(adminPlan, "admin", now))
	if e != nil {
		t.Fatal(e)
	}
	expired := now.Add(-time.Second)
	data := []byte(`{"MemberIDs":[1],"ExpiresAt":"` + expired.Format("2006-01-02T15:04:05Z") + `"}`)
	if e = s.UpdateInstance(ctx, "instance", "node", "process.native", "remote", data); e != nil {
		t.Fatal(e)
	}
	adminOp := saveFixtureOp("admin-expired")
	adminOp.RunID = adminRun.ID
	adminOp.ActorID = 2
	adminOp.Role = "admin"
	if e = s.SaveInstanceScheduleBackup(ctx, adminRun, adminOp); !errors.Is(e, ErrInstanceScheduleAuthorization) {
		t.Fatalf("管理员计划排队期间实例到期也不能继续备份：%v", e)
	}
	p, e = s.InstanceSchedule(ctx, adminPlan.InstanceID, adminPlan.ID)
	if e != nil || p.Status != "paused" {
		t.Fatalf("实例到期应暂停管理员计划：%+v %v", p, e)
	}
}
