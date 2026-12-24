package store

import (
	"path/filepath"
	"testing"
)

func TestAssistantDockVisibilityDefaultsAndPersistsPerUser(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	ctx := t.Context()
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	member, err := s.CreateUser("member", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.CreateUser("other", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	check := func(s *Store, userID int64, want bool) {
		t.Helper()
		got, err := s.AssistantDockVisible(ctx, userID)
		if err != nil || got != want {
			t.Fatalf("用户 %d 的助手入口显示 = %v，期望 %v，错误 %v", userID, got, want, err)
		}
	}
	check(s, member.ID, true)
	check(s, other.ID, true)
	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, true); err != nil || changed {
		t.Fatalf("默认开启时重复开启不应写库：changed=%v err=%v", changed, err)
	}
	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, false); err != nil || !changed {
		t.Fatalf("关闭入口失败：changed=%v err=%v", changed, err)
	}
	check(s, member.ID, false)
	check(s, other.ID, true)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	check(s, member.ID, false)
	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, false); err != nil || changed {
		t.Fatalf("关闭状态重复关闭不应写库：changed=%v err=%v", changed, err)
	}
	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, true); err != nil || !changed {
		t.Fatalf("重新开启入口失败：changed=%v err=%v", changed, err)
	}
	check(s, member.ID, true)
}
