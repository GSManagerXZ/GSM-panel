package store

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

const oldTestPassword = "correct horse battery staple"
const newTestPassword = "new correct horse battery staple"

func TestResetAndBanInvalidatePendingCredentialWrites(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", oldTestPassword); err != nil {
		t.Fatal(err)
	}
	u, err := s.CreateUser("sample", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	_, oldCookie, err := s.Login(u.Username, oldTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := s.CreateAPIKey(u.ID, oldCookie, "既有")
	if err != nil {
		t.Fatal(err)
	}
	_, oldHash, oldGeneration, err := s.verifyLogin(u.Username, oldTestPassword)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ResetUserPassword(1, u.ID, newTestPassword); err != nil {
		t.Fatal(err)
	}
	if _, err := s.createSession(u.ID, oldHash, oldGeneration, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("重置前已校验的密码仍可签发会话：%v", err)
	}
	if _, err := s.Session(oldCookie); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("重置前会话未撤销：%v", err)
	}
	if _, err := s.APIKey(key.Key); err != nil {
		t.Fatalf("重置密码误撤销 API Key：%v", err)
	}
	_, cookie, err := s.Login(u.Username, newTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	_, hash, generation, err := s.verifyLogin(u.Username, newTestPassword)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.createSession(u.ID, hash, generation, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("封禁前已校验的密码仍可签发会话：%v", err)
	}
	if err := s.BanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.UnbanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.createSession(u.ID, hash, generation, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("封禁前的在途登录在恢复同一摘要后签发了会话：%v", err)
	}
	if _, err := s.CreateAPIKey(u.ID, cookie, "已撤销会话"); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("封禁前会话在解禁后仍可签发 API Key：%v", err)
	}
	if _, err := s.APIKey(key.Key); !errors.Is(err, ErrKeyNotFound) {
		t.Fatalf("已撤销的 API Key 在解禁后复活：%v", err)
	}
	if _, _, err := s.Login(u.Username, newTestPassword, time.Hour); err != nil {
		t.Fatalf("解禁后无法用当前密码登录：%v", err)
	}
}

func TestBannedAccountLoginReportsBanned(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", oldTestPassword); err != nil {
		t.Fatal(err)
	}
	u, err := s.CreateUser("blocked", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Login(u.Username, oldTestPassword, time.Hour); !errors.Is(err, ErrAccountBanned) {
		t.Fatalf("封禁账号用正确密码登录应提示封禁：%v", err)
	}
	if _, _, err := s.Login(u.Username, "wrong password value", time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("封禁账号用错误密码登录应仍提示凭据无效：%v", err)
	}
	if err := s.ResetUserPassword(1, u.ID, newTestPassword); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Login(u.Username, newTestPassword, time.Hour); !errors.Is(err, ErrAccountBanned) {
		t.Fatalf("封禁期间重置密码后登录应提示封禁：%v", err)
	}
	if err := s.UnbanUser(1, u.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Login(u.Username, newTestPassword, time.Hour); err != nil {
		t.Fatalf("解禁后无法用当前密码登录：%v", err)
	}
}

func TestUserChangesRollbackOnCredentialWriteFailure(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", oldTestPassword); err != nil {
		t.Fatal(err)
	}
	u, err := s.CreateUser("sample", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	_, cookie, err := s.Login(u.Username, oldTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := s.CreateAPIKey(u.ID, cookie, "既有")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.sql.Exec(context.Background(), "TestFixture", `CREATE TRIGGER fail_key BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(1, u.ID); err == nil {
		t.Fatal("撤销 Key 失败却报告封禁成功")
	}
	if _, err := s.APIKey(key.Key); err != nil {
		t.Fatalf("封禁回滚未保留 Key：%v", err)
	}
	if _, err := s.sql.Exec(context.Background(), "TestFixture", `CREATE TRIGGER fail_session BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.ResetUserPassword(1, u.ID, newTestPassword); err == nil {
		t.Fatal("撤销会话失败却报告密码重置成功")
	}
	if _, err := s.Session(cookie); err != nil {
		t.Fatalf("失败的封禁或重置未保留会话：%v", err)
	}
	if _, _, err := s.Login(u.Username, oldTestPassword, time.Hour); err != nil {
		t.Fatalf("失败的封禁或重置未保留旧密码：%v", err)
	}
}

func TestChangeOwnPasswordConcurrentCallsKeepWinner(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	u, err := s.CreateUser("sample", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	_, cookie, err := s.Login(u.Username, oldTestPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := s.CreateAPIKey(u.ID, cookie, "保留")
	if err != nil {
		t.Fatal(err)
	}
	replacements := []string{"first replacement password 123", "second replacement password 456"}
	errs := make([]error, len(replacements))
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, replacement := range replacements {
		wg.Add(1)
		go func(index int, password string) {
			defer wg.Done()
			<-start
			errs[index] = s.ChangeOwnPassword(u.ID, oldTestPassword, password)
		}(i, replacement)
	}
	close(start)
	wg.Wait()
	winner := -1
	for i, err := range errs {
		if err == nil {
			if winner != -1 {
				t.Fatal("同一当前密码的并发改密出现多个成功结果")
			}
			winner = i
			continue
		}
		if !errors.Is(err, ErrInvalidCurrentPassword) && !errors.Is(err, ErrPasswordChanged) {
			t.Fatalf("并发失败的请求返回了非预期错误：%v", err)
		}
	}
	if winner == -1 {
		t.Fatalf("并发改密没有成功结果：%v", errs)
	}
	if _, _, err := s.Login(u.Username, oldTestPassword, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("并发改密后旧密码仍可登录：%v", err)
	}
	if _, _, err := s.Login(u.Username, replacements[winner], time.Hour); err != nil {
		t.Fatalf("并发改密后无法用成功请求的新密码登录：%v", err)
	}
	if loser := 1 - winner; func() bool {
		_, _, err := s.Login(u.Username, replacements[loser], time.Hour)
		return err == nil
	}() {
		t.Fatal("并发改密后失败请求的新密码也可登录")
	}
	if _, err := s.Session(cookie); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("改密后旧会话未撤销：%v", err)
	}
	if _, err := s.APIKey(key.Key); err != nil {
		t.Fatalf("改密误撤销 API Key：%v", err)
	}
}

func TestAdminManagementRespectsPrimaryAdmin(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("root", oldTestPassword); err != nil {
		t.Fatal(err)
	}
	second, err := s.CreateUser("second-admin", oldTestPassword, "admin")
	if err != nil {
		t.Fatal(err)
	}
	third, err := s.CreateUser("third-admin", oldTestPassword, "admin")
	if err != nil {
		t.Fatal(err)
	}
	member, err := s.CreateUser("member", oldTestPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	const rootID = int64(1)

	users, err := s.ListUsers("", 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range users {
		if user.PrimaryAdmin != (user.ID == rootID) {
			t.Fatalf("账号 %d 的首位管理员标记错误：%+v", user.ID, user)
		}
	}

	for _, attempt := range []func() error{
		func() error { return s.BanUser(second.ID, rootID) },
		func() error { return s.UnbanUser(second.ID, rootID) },
		func() error { return s.ResetUserPassword(second.ID, rootID, newTestPassword) },
		func() error { return s.BanUser(third.ID, rootID) },
	} {
		if err := attempt(); !errors.Is(err, ErrPrimaryAdminProtected) {
			t.Fatalf("后续管理员管理首位管理员应被拒绝，实际=%v", err)
		}
	}
	if _, _, err := s.Login("root", oldTestPassword, time.Hour); err != nil {
		t.Fatalf("针对首位管理员的失败操作改变了账号：%v", err)
	}

	if err := s.BanUser(rootID, second.ID); err != nil {
		t.Fatalf("首位管理员应可封禁后续管理员：%v", err)
	}
	if err := s.UnbanUser(rootID, second.ID); err != nil {
		t.Fatalf("首位管理员应可解禁后续管理员：%v", err)
	}
	if err := s.ResetUserPassword(rootID, second.ID, newTestPassword); err != nil {
		t.Fatalf("首位管理员应可重置后续管理员密码：%v", err)
	}
	if _, _, err := s.Login("second-admin", newTestPassword, time.Hour); err != nil {
		t.Fatalf("首位管理员重置后的管理员密码不可登录：%v", err)
	}

	if err := s.BanUser(second.ID, third.ID); err != nil {
		t.Fatalf("后续管理员应可封禁其他后续管理员：%v", err)
	}
	if err := s.UnbanUser(second.ID, third.ID); err != nil {
		t.Fatalf("后续管理员应可解禁其他后续管理员：%v", err)
	}
	if err := s.ResetUserPassword(second.ID, third.ID, newTestPassword); err != nil {
		t.Fatalf("后续管理员应可重置其他后续管理员密码：%v", err)
	}
	if err := s.BanUser(second.ID, member.ID); err != nil {
		t.Fatalf("后续管理员应可封禁普通用户：%v", err)
	}
	if err := s.UnbanUser(second.ID, member.ID); err != nil {
		t.Fatalf("后续管理员应可解禁普通用户：%v", err)
	}

	if err := s.BanUser(second.ID, second.ID); !errors.Is(err, ErrCannotManageSelf) {
		t.Fatalf("管理员不应在用户管理中封禁本人，实际=%v", err)
	}
	if err := s.ResetUserPassword(rootID, rootID, newTestPassword); !errors.Is(err, ErrCannotManageSelf) {
		t.Fatalf("首位管理员不应在用户管理中重置本人密码，实际=%v", err)
	}
	if err := s.BanUser(member.ID, third.ID); !errors.Is(err, ErrAdminRequired) {
		t.Fatalf("普通用户不应调用管理员管理操作，实际=%v", err)
	}
}
