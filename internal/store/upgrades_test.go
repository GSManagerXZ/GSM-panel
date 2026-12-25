package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPanelUpgradePersistsAndSerializesAcrossReopen(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	owner, err := s.CreateUser("upgrade-admin", "test-upgrade-password", "admin")
	if err != nil {
		t.Fatal(err)
	}
	first := PanelUpgrade{ID: strings.Repeat("a", 32), Version: "0.1.8", ArchiveSHA256: strings.Repeat("b", 64), OwnerID: owner.ID, Username: owner.Username, SubmittedAtNS: time.Now().UnixNano()}
	second := first
	second.ID = strings.Repeat("c", 32)
	reserve := func(item PanelUpgrade, want bool) {
		t.Helper()
		if ok, err := s.ReservePanelUpgrade(ctx, item); err != nil || ok != want {
			t.Fatalf("持久预留 = %t, %v，期望 %t", ok, err, want)
		}
	}
	reserve(first, true)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	reserve(first, false)
	reserve(second, false)
	if err := s.FinishPanelUpgrade(ctx, first.ID, "rolled_back"); err != nil {
		t.Fatal(err)
	}
	reserve(second, true)
	item, err := s.PanelUpgrade(ctx, first.ID, owner.ID)
	if err != nil || item.Status != "rolled_back" || item.ArchiveSHA256 != first.ArchiveSHA256 {
		t.Fatalf("重开后丢失回退终态或原摘要：%+v, %v", item, err)
	}
	if _, err := s.PanelUpgrade(ctx, first.ID, owner.ID+1); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("异主回执可查询：%v", err)
	}
}

func TestPanelUpgradeReceiptAndCardCommitTogether(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", "test-upgrade-password"); err != nil {
		t.Fatal(err)
	}
	item := PanelUpgrade{ID: "prior-id", Version: "fixture", OwnerID: 1, Username: "admin", SubmittedAtNS: time.Now().UnixNano()}
	if ok, err := s.ReservePanelUpgrade(ctx, item); !ok || err != nil {
		t.Fatal(ok, err)
	}
	if err := s.SyncPendingPanelUpgradeTask(ctx, item); err != nil {
		t.Fatal(err)
	}
	before, err := s.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(before) != 1 || before[0].Status != "running" {
		t.Fatal(before, err)
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", `CREATE TRIGGER block_card BEFORE UPDATE ON panel_tasks
 BEGIN SELECT RAISE(ABORT, '测试任务卡写入失败'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.FinishPanelUpgrade(ctx, item.ID, "succeeded"); err == nil {
		t.Fatal("同事务任务卡写入失败时不能提交升级回执")
	}
	if pending, err := s.PendingPanelUpgrade(ctx); err != nil || pending.ID != item.ID || pending.Status != "pending" {
		t.Fatal(pending, err)
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", `DROP TRIGGER block_card`); err != nil {
		t.Fatal(err)
	}
	if err := s.FinishPanelUpgrade(ctx, item.ID, "succeeded"); err != nil {
		t.Fatal(err)
	}
	if err := s.SyncPendingPanelUpgradeTask(ctx, item); err != nil {
		t.Fatal(err)
	}
	if receipt, err := s.PanelUpgrade(ctx, item.ID, 1); err != nil || receipt.Status != "succeeded" {
		t.Fatal(receipt, err)
	}
	if after, err := s.ListTasks(ctx, 1, 0, 10); err != nil || len(after) != 1 || after[0].ID != before[0].ID || after[0].Status != "succeeded" {
		t.Fatal("旧投影不能覆盖原任务终态", after, err)
	}
}
