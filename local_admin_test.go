package main

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestResetAdminCLIWhilePanelWrites(t *testing.T) {
	const childPath = "GSM_TEST_LOCAL_ADMIN_SQLITE_DIR"
	const original = "test-original-password"
	const replacement = "test-replacement-password"
	if dir := os.Getenv(childPath); dir != "" {
		var prompts int
		in := bufio.NewReader(os.Stdin)
		var out bytes.Buffer
		if err := resetAdminPassword(config.Config{DataDir: dir, AuditRetentionDays: 7}, strings.NewReader("1\n"), &out, os.Stderr, func() ([]byte, error) {
			prompts++
			if prompts == 2 {
				fmt.Println("ready")
				if _, err := in.ReadString('\n'); err != nil {
					return nil, err
				}
			}
			return []byte(replacement), nil
		}); err != nil || !strings.Contains(out.String(), "已重置") {
			t.Fatalf("维护子进程未完成：%v", err)
		}
		return
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "panel.sqlite")
	panel, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer panel.Close()
	if err := panel.CreateAdmin("admin", original); err != nil {
		t.Fatal(err)
	}
	_, token, err := panel.Login("admin", original, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestResetAdminCLIWhilePanelWrites$")
	cmd.Env = append(os.Environ(), childPath+"="+dir)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	ready := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		scanner.Scan()
		ready <- scanner.Text()
		for scanner.Scan() {
		}
		done <- cmd.Wait()
	}()
	joined := false
	defer func() {
		if !joined {
			cancel()
			<-done
		}
	}()
	select {
	case line := <-ready:
		if line != "ready" {
			t.Fatalf("子进程没有到达确认屏障：%q", line)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	lock, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	tx, err := lock.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO users(username,password_hash,role,created_at) VALUES('manual','fixture','user',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(stdin); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		joined = true
		t.Fatalf("竞争写入提交前维护进程不应结束：%v，%s", err, stderr.String())
	case <-time.After(250 * time.Millisecond):
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	err = <-done
	joined = true
	if err != nil {
		t.Fatalf("维护进程未能在写锁释放后完成：%v，%s", err, stderr.String())
	}
	if _, err := panel.Session(token); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatal("重置后原会话仍有效", err)
	}
	if _, _, err := panel.Login("admin", replacement, time.Minute); err != nil {
		t.Fatal("修改后的密码不可用", err)
	}
	if name, err := panel.UserName(2); err != nil || name != "manual" {
		t.Fatal("竞争写入不能被维护进程覆盖", name, err)
	}
}

func TestResetLocalAdminPassword(t *testing.T) {
	cfg := config.Config{DataDir: t.TempDir(), AuditRetentionDays: 7}
	db, err := store.Open(cfg.DatabasePath())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const oldPassword = "test-original-password"
	const newPassword = "测试用密码-test-replacement"
	first, err := db.CreateUser("first-admin", oldPassword, "admin")
	if err != nil {
		t.Fatal(err)
	}
	second, err := db.CreateUser("second-admin", oldPassword, "admin")
	if err != nil {
		t.Fatal(err)
	}
	ordinary, err := db.CreateUser("ordinary-fixture", oldPassword, "user")
	if err != nil {
		t.Fatal(err)
	}
	_, firstSession, err := db.Login(first.Username, oldPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	_, secondSession, err := db.Login(second.Username, oldPassword, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := db.CreateAPIKey(second.ID, secondSession, "test-cli")
	if err != nil {
		t.Fatal(err)
	}

	history, err := audit.Open(filepath.Join(cfg.DataDir, "audit.sqlite"), 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	var output, diagnostics bytes.Buffer
	err = resetAdminPassword(cfg, strings.NewReader(fmt.Sprintf("%d\n\n", ordinary.ID)), &output, &diagnostics, func() ([]byte, error) {
		t.Fatal("取消前不应询问密码")
		return nil, nil
	})
	if err != nil || !strings.Contains(output.String(), "已取消") || strings.Contains(output.String(), ordinary.Username) {
		t.Fatalf("只列管理员且允许取消：%v，%s", err, output.String())
	}
	if entries, err := history.List(t.Context(), 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatalf("取消和读取名单不应记审计：%v", err)
	}
	if err := db.ResetAdminPassword(ordinary.ID, newPassword); !errors.Is(err, store.ErrUserNotFound) {
		t.Fatalf("本机密码恢复操作应拒绝普通用户：%v", err)
	}

	output.Reset()
	passwords := []string{"short", newPassword, "different-password", newPassword, newPassword}
	err = resetAdminPassword(cfg, strings.NewReader(fmt.Sprintf("%d\n", second.ID)), &output, &diagnostics, func() ([]byte, error) {
		if len(passwords) == 0 {
			t.Fatal("意外增加了密码提示")
		}
		password := passwords[0]
		passwords = passwords[1:]
		return []byte(password), nil
	})
	if err != nil || len(passwords) != 0 || diagnostics.Len() != 0 ||
		!strings.Contains(output.String(), "不一致") || !strings.Contains(output.String(), "已重置") ||
		strings.Contains(output.String(), newPassword) ||
		strings.Count(output.String(), "选择要重置密码的超级管理账号") != 1 {
		t.Fatalf("确认或密码重置未按预期完成：%v", err)
	}
	if _, _, err := db.Login(second.Username, oldPassword, time.Hour); !errors.Is(err, store.ErrInvalidCredentials) {
		t.Fatalf("原密码仍有效：%v", err)
	}
	if _, _, err := db.Login(second.Username, newPassword, time.Hour); err != nil {
		t.Fatalf("新密码登录失败：%v", err)
	}
	if _, err := db.Session(secondSession); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("所选账号原会话仍可用：%v", err)
	}
	if _, err := db.Session(firstSession); err != nil {
		t.Fatalf("另一个管理员的会话受影响：%v", err)
	}
	if _, _, err := db.Login(first.Username, oldPassword, time.Hour); err != nil {
		t.Fatalf("另一个管理员的密码受影响：%v", err)
	}
	if _, err := db.APIKey(key.Key); err != nil {
		t.Fatalf("所选账号的 API Key 受影响：%v", err)
	}
	entries, err := history.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "resetLocalAdminPassword" ||
		entries[0].Username != "本机安装器" || entries[0].Outcome != "success" ||
		!strings.Contains(entries[0].OperationLabel, second.Username) ||
		strings.Contains(fmt.Sprint(entries), newPassword) {
		t.Fatalf("密码重置审计记录错误：%v", err)
	}
	entry, err := history.Get(t.Context(), entries[0].ID, 0)
	if err != nil || entry.TargetID != fmt.Sprint(second.ID) {
		t.Fatalf("密码重置审计目标错误：%v", err)
	}
}
