package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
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

func TestPageBackgroundURLValidationAndPerUserPersistence(t *testing.T) {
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

	// 默认值为空字符串，且与助手入口默认开启互不干扰
	prefs, err := s.UserPreferences(ctx, member.ID)
	if err != nil || !prefs.AssistantDockVisible || prefs.PageBackgroundURL != "" {
		t.Fatalf("新用户默认偏好异常：%+v err=%v", prefs, err)
	}
	if changed, saved, err := s.SetPageBackgroundURL(ctx, member.ID, "   "); err != nil || changed || saved != "" {
		t.Fatalf("默认背景时重复清空不应写库：changed=%v saved=%q err=%v", changed, saved, err)
	}

	// 放行合规的公网 HTTPS、内置栗次元及局域网 HTTP 图片地址
	for _, valid := range []string{
		"https://t.alcy.cc/ycy",
		"  https://t.alcy.cc/mikuz  ",
		"http://192.168.10.20:8080/wallpapers/bg.webp?v=2#center",
		"http://localhost:3000/bg.png",
	} {
		normalized, err := NormalizePageBackgroundURL(valid)
		if err != nil || normalized != strings.TrimSpace(valid) {
			t.Fatalf("应放行合法地址 %q：got=%q err=%v", valid, normalized, err)
		}
	}

	// 拦截危险协议、内嵌凭据、控制字符/空白、相对路径及超长地址
	tooLong := "https://t.alcy.cc/" + strings.Repeat("a", MaxPageBackgroundURLLength)
	for _, invalid := range []string{
		"javascript:alert(1)",
		"data:image/png;base64,AAAA",
		"file:///etc/passwd",
		"ftp://example.com/bg.jpg",
		"https://user:pass@example.com/bg.jpg",
		"https://user@example.com/bg.jpg",
		"https://example.com/a b.jpg",
		"https://example.com/a\nb.jpg",
		"https://example.com/a\x00b.jpg",
		"/backgrounds/local.jpg",
		"https://",
		"https://example.com:99999/bg.jpg",
		tooLong,
	} {
		if _, err := NormalizePageBackgroundURL(invalid); !errors.Is(err, ErrInvalidPageBackgroundURL) {
			t.Fatalf("应拦截非法地址 %q，实际 err=%v", invalid, err)
		}
	}

	// 写入后仅作用于当前用户，并保留同用户的助手入口偏好
	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, false); err != nil || !changed {
		t.Fatalf("关闭助手入口失败：changed=%v err=%v", changed, err)
	}
	changed, saved, err := s.SetPageBackgroundURL(ctx, member.ID, "  https://t.alcy.cc/pc  ")
	if err != nil || !changed || saved != "https://t.alcy.cc/pc" {
		t.Fatalf("保存页面背景失败：changed=%v saved=%q err=%v", changed, saved, err)
	}
	if changed, saved, err := s.SetPageBackgroundURL(ctx, member.ID, "https://t.alcy.cc/pc"); err != nil || changed || saved != "https://t.alcy.cc/pc" {
		t.Fatalf("相同地址幂等保存不应重复写库：changed=%v saved=%q err=%v", changed, saved, err)
	}
	prefs, err = s.UserPreferences(ctx, member.ID)
	if err != nil || prefs.AssistantDockVisible || prefs.PageBackgroundURL != "https://t.alcy.cc/pc" {
		t.Fatalf("更新背景不应覆盖助手入口偏好：%+v err=%v", prefs, err)
	}
	otherPrefs, err := s.UserPreferences(ctx, other.ID)
	if err != nil || !otherPrefs.AssistantDockVisible || otherPrefs.PageBackgroundURL != "" {
		t.Fatalf("修改本人背景不应影响其他用户：%+v err=%v", otherPrefs, err)
	}

	// 重启数据库后仍保持生效，且再改助手入口不清空页面背景
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	if changed, err := s.SetAssistantDockVisible(ctx, member.ID, true); err != nil || !changed {
		t.Fatalf("重启后重新开启助手入口失败：changed=%v err=%v", changed, err)
	}
	prefs, err = s.UserPreferences(ctx, member.ID)
	if err != nil || !prefs.AssistantDockVisible || prefs.PageBackgroundURL != "https://t.alcy.cc/pc" {
		t.Fatalf("重启后页面背景应保留：%+v err=%v", prefs, err)
	}

	// 传空字符串恢复默认背景
	if changed, saved, err := s.SetPageBackgroundURL(ctx, member.ID, ""); err != nil || !changed || saved != "" {
		t.Fatalf("恢复默认背景失败：changed=%v saved=%q err=%v", changed, saved, err)
	}
	if got, err := s.PageBackgroundURL(ctx, member.ID); err != nil || got != "" {
		t.Fatalf("恢复默认后背景应为空：got=%q err=%v", got, err)
	}
}

func TestUserPreferencesMigratesLegacyTableWithoutPageBackgroundColumn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	ctx := t.Context()
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	member, err := s.CreateUser("legacy_member", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetAssistantDockVisible(ctx, member.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// 模拟旧库：user_preferences 表只有 user_id 与 assistant_dock_visible 两列
	rawDB, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`ALTER TABLE user_preferences DROP COLUMN page_background_url`); err != nil {
		rawDB.Close()
		t.Fatal(err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatal(err)
	}

	// 重新打开应自动补齐 page_background_url 列，并保留既有 assistant_dock_visible
	s, err = Open(path)
	if err != nil {
		t.Fatalf("旧库迁移失败：%v", err)
	}
	defer s.Close()

	prefs, err := s.UserPreferences(ctx, member.ID)
	if err != nil || prefs.AssistantDockVisible || prefs.PageBackgroundURL != "" {
		t.Fatalf("迁移后偏好异常：%+v err=%v", prefs, err)
	}
	if changed, saved, err := s.SetPageBackgroundURL(ctx, member.ID, "https://t.alcy.cc/ycy"); err != nil || !changed || saved != "https://t.alcy.cc/ycy" {
		t.Fatalf("迁移后写入背景失败：changed=%v saved=%q err=%v", changed, saved, err)
	}
}
