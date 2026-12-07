package store

import (
	"errors"
	"os"
	"testing"
)

// 将本夹具复制到旧版的 internal/store，再用 go test -c 生成回退验证程序。
func TestSeedRollbackFixture(t *testing.T) {
	s, err := Open(os.Getenv("FIXTURE_DB"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
}

func TestReadRollbackFixture(t *testing.T) {
	s, err := Open(os.Getenv("FIXTURE_DB"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if user, err := s.Authenticate("admin", "correct horse battery staple"); err != nil || user.Role != "admin" {
		t.Fatalf("旧版无法认证管理员：%v", err)
	}
	if _, err := s.Session(os.Getenv("FIXTURE_ADMIN_COOKIE")); err != nil {
		t.Fatalf("旧版无法读取未受影响的会话：%v", err)
	}
	if _, err := s.APIKey(os.Getenv("FIXTURE_ADMIN_KEY")); err != nil {
		t.Fatalf("旧版无法读取未受影响的 Key：%v", err)
	}
	for _, password := range []string{"correct horse battery staple", "new correct horse battery staple"} {
		if _, err := s.Authenticate("sample", password); !errors.Is(err, ErrInvalidCredentials) {
			t.Fatalf("旧版允许被封禁账号登录：%v", err)
		}
	}
	if _, err := s.Session(os.Getenv("FIXTURE_USER_COOKIE")); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("旧版允许已撤销会话：%v", err)
	}
	if _, err := s.APIKey(os.Getenv("FIXTURE_USER_KEY")); !errors.Is(err, ErrKeyNotFound) {
		t.Fatalf("旧版允许已撤销 Key：%v", err)
	}
}
