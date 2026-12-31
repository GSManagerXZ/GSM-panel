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
	if err := s.ResetUserPassword(u.ID, newTestPassword); err != nil {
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
	if err := s.BanUser(u.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.createSession(u.ID, hash, generation, time.Hour); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("封禁前已校验的密码仍可签发会话：%v", err)
	}
	if err := s.BanUser(u.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.UnbanUser(u.ID); err != nil {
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

func TestUserChangesRollbackOnCredentialWriteFailure(t *testing.T) {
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
	key, err := s.CreateAPIKey(u.ID, cookie, "既有")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.sql.Exec(context.Background(), "TestFixture", `CREATE TRIGGER fail_key BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.BanUser(u.ID); err == nil {
		t.Fatal("撤销 Key 失败却报告封禁成功")
	}
	if _, err := s.APIKey(key.Key); err != nil {
		t.Fatalf("封禁回滚未保留 Key：%v", err)
	}
	if _, err := s.sql.Exec(context.Background(), "TestFixture", `CREATE TRIGGER fail_session BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.ResetUserPassword(u.ID, newTestPassword); err == nil {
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
