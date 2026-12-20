package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func resetAdminPassword(cfg config.Config, input io.Reader, output, diagnostics io.Writer, readPassword func() ([]byte, error)) error {
	db, err := store.Open(cfg.DatabasePath())
	if err != nil {
		return err
	}
	defer db.Close()

	fmt.Fprintln(output, "选择要重置密码的超级管理账号：")
	admins := make(map[int64]string)
	const pageSize = 100
	for before := int64(0); ; {
		page, err := db.ListUsers("admin", before, pageSize)
		if err != nil {
			return fmt.Errorf("读取超级管理名单失败：%w", err)
		}
		for _, account := range page {
			admins[account.ID] = account.Username
			fmt.Fprintf(output, "  %d. %s\n", account.ID, strconv.Quote(account.Username))
		}
		if len(page) < pageSize {
			break
		}
		before = page[len(page)-1].ID
	}
	if len(admins) == 0 {
		fmt.Fprintln(output, "没有已初始化的超级管理账号。")
		return nil
	}
	reader := bufio.NewReader(input)
	var id int64
	var username string
	for {
		fmt.Fprint(output, "输入对应账号编号（回车取消）：")
		line, err := reader.ReadString('\n')
		if errors.Is(err, io.EOF) {
			fmt.Fprintln(output, "已取消密码重置。")
			return nil
		}
		if err != nil {
			return fmt.Errorf("读取账号编号失败：%w", err)
		}
		line = strings.TrimSpace(line)
		if line == "" {
			fmt.Fprintln(output, "已取消密码重置。")
			return nil
		}
		var ok bool
		if id, err = strconv.ParseInt(line, 10, 64); err == nil {
			username, ok = admins[id]
		}
		if ok {
			break
		}
		fmt.Fprintln(output, "请选择名单中的账号编号。")
	}

	for {
		fmt.Fprintf(output, "为 %s 输入新密码（12 到 128 个字符，输入显示为星号，回车取消）：", strconv.Quote(username))
		password, err := readPassword()
		fmt.Fprintln(output)
		if err != nil {
			clear(password)
			return fmt.Errorf("读取新密码失败：%w", err)
		}
		if len(password) == 0 {
			fmt.Fprintln(output, "已取消密码重置。")
			return nil
		}
		if err := store.ValidatePassword(string(password)); err != nil {
			clear(password)
			fmt.Fprintln(output, err)
			continue
		}

		fmt.Fprint(output, "再次输入新密码确认（输入显示为星号，回车取消）：")
		confirmation, err := readPassword()
		fmt.Fprintln(output)
		matches := bytes.Equal(password, confirmation)
		empty := len(confirmation) == 0
		clear(confirmation)
		if err != nil {
			clear(password)
			return fmt.Errorf("读取密码确认失败：%w", err)
		}
		if empty {
			clear(password)
			fmt.Fprintln(output, "已取消密码重置。")
			return nil
		}
		if !matches {
			clear(password)
			fmt.Fprintln(output, "两次输入的密码不一致，请重新输入。")
			continue
		}

		started := time.Now()
		err = db.ResetAdminPassword(id, string(password))
		clear(password)
		recordLocalAdminPasswordReset(cfg, diagnostics, id, username, started, err)
		if err != nil {
			return fmt.Errorf("重置超级管理密码失败：%w", err)
		}
		fmt.Fprintf(output, "已重置 %s 的密码，原浏览器会话已失效。\n", strconv.Quote(username))
		return nil
	}
}

func recordLocalAdminPasswordReset(cfg config.Config, diagnostics io.Writer, id int64, username string, started time.Time, resetErr error) {
	history, err := audit.Open(filepath.Join(cfg.DataDir, "audit.sqlite"), time.Duration(cfg.AuditRetentionDays)*24*time.Hour)
	if err == nil {
		defer history.Close()
		outcome := "success"
		if resetErr != nil {
			outcome = "failure"
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		err = history.Record(ctx, audit.Entry{
			OccurredAt: started, Username: "本机安装器", Transport: "internal",
			Operation: "resetLocalAdminPassword", OperationLabel: "本机安装器重置超级管理密码：「" + username + "」",
			TargetID: strconv.FormatInt(id, 10), Outcome: outcome, DurationMS: time.Since(started).Milliseconds(),
		})
	}
	if err != nil {
		fmt.Fprintln(diagnostics, "写入面板密码重置操作记录失败。")
	}
}
