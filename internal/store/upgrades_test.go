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
