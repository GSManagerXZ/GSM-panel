package store

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// 可选旧版测试程序读取同一主库，检查实际旧认证实现能否接收两类账号的凭据。
func TestAccountStateAcrossRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	legacy := os.Getenv("GSM_PANEL_LEGACY_STORE_TEST")
	if legacy != "" {
		cmd := exec.Command(legacy, "-test.run=^TestSeedRollbackFixture$", "-test.v")
		cmd.Env = append(os.Environ(), "FIXTURE_DB="+path)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("旧版主库初始化夹具失败：%v\n%s", err, out)
		}
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if legacy == "" {
		if err := s.CreateAdmin("admin", oldTestPassword); err != nil {
			t.Fatal(err)
		}
	}
	admin, adminCookie, err := s.Login("admin", oldTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminKey, err := s.CreateAPIKey(admin.ID, adminCookie, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	user, err := s.CreateUser("sample", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	_, userCookie, err := s.Login("sample", oldTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	userKey, err := s.CreateAPIKey(user.ID, userCookie, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(admin.ID, user.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.ResetUserPassword(admin.ID, user.ID, newTestPassword); err != nil {
		t.Fatal(err)
	}
	var hash string
	var version int
	if err := s.db.QueryRow(`SELECT password_hash, (SELECT version FROM schema_version) FROM users WHERE id = ?`, user.ID).Scan(&hash, &version); err != nil {
		t.Fatal(err)
	}
	if hash != lockedPassword || version != 1 {
		t.Fatal("封禁未保持旧版不可验证的凭据或兼容数据库版本")
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if legacy != "" {
		cmd := exec.Command(legacy, "-test.run=^TestReadRollbackFixture$", "-test.v")
		cmd.Env = append(os.Environ(), "FIXTURE_DB="+path, "FIXTURE_ADMIN_COOKIE="+adminCookie,
			"FIXTURE_ADMIN_KEY="+adminKey.Key, "FIXTURE_USER_COOKIE="+userCookie, "FIXTURE_USER_KEY="+userKey.Key)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("旧版主库回退测试失败：%v\n%s", err, out)
		} else {
			t.Logf("旧版主库回退测试：\n%s", out)
		}
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Login("sample", newTestPassword, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("重新打开数据库后封禁状态丢失：%v", err)
	}
	if _, err := s.Session(adminCookie); err != nil {
		t.Fatalf("未受影响的管理员会话无效：%v", err)
	}
	if _, err := s.APIKey(adminKey.Key); err != nil {
		t.Fatalf("未受影响的管理员 Key 无效：%v", err)
	}
	if err := s.UnbanUser(admin.ID, user.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Login("sample", newTestPassword, time.Hour); err != nil {
		t.Fatalf("解禁未恢复封禁期间设置的密码：%v", err)
	}
	if _, err := s.Session(userCookie); !errors.Is(err, ErrSessionNotFound) {
		t.Fatal("解禁恢复了旧会话")
	}
	if _, err := s.APIKey(userKey.Key); !errors.Is(err, ErrKeyNotFound) {
		t.Fatal("解禁恢复了旧 Key")
	}
}
