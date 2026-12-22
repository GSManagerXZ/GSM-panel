package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func registerLocalNode(cfg config.Config, input io.Reader, output, diagnostics io.Writer) error {
	const maxInput = 16 * 1024
	raw, err := io.ReadAll(io.LimitReader(input, maxInput+1))
	if err != nil {
		return errors.New("无法读取安装器提供的节点接入信息")
	}
	var request struct {
		ID     string `json:"nodeId"`
		BootID string `json:"bootId"`
		nodes.Input
	}
	if len(raw) > maxInput || json.Unmarshal(raw, &request) != nil {
		return errors.New("安装器提供的节点接入信息格式或大小无效")
	}

	db, err := store.Open(cfg.DatabasePath())
	if err != nil {
		return err
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	started := time.Now()
	n, added, err := nodes.New(db).AddLocal(ctx, request.ID, request.BootID, request.Input)
	if err != nil {
		return fmt.Errorf("登记本机节点失败：%w", err)
	}
	if !added {
		_, err = fmt.Fprintf(output, "本机节点已登记，编号 %s。\n", n.ID)
		return err
	}

	label := "登记节点：「" + n.Name + "」"
	if n.SwitchedToMulti {
		label += "（自动切换到多节点模式）"
	}
	history, err := audit.Open(filepath.Join(cfg.DataDir, "audit.sqlite"), time.Duration(cfg.AuditRetentionDays)*24*time.Hour)
	if err == nil {
		defer history.Close()
		err = history.Record(ctx, audit.Entry{
			OccurredAt: started, Username: "本机安装器", Transport: "internal",
			Operation: "addNode", OperationLabel: label,
			TargetID: n.ID, Outcome: "success", DurationMS: time.Since(started).Milliseconds(),
		})
	}
	if err != nil {
		fmt.Fprintln(diagnostics, "本机节点已登记，写入面板操作记录失败。")
	}
	_, err = fmt.Fprintf(output, "已向面板登记本机节点，编号 %s。\n", n.ID)
	return err
}
