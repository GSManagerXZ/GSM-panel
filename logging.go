package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync/atomic"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/runlog"
)

type logOutput struct {
	file        io.Writer
	nextWarning atomic.Int64
}

func (out *logOutput) Write(p []byte) (int, error) {
	// slog 不返回写入错误，另留一条有节流的标准错误诊断。
	if _, err := out.file.Write(p); err != nil {
		now := time.Now().Unix()
		if next := out.nextWarning.Load(); now >= next && out.nextWarning.CompareAndSwap(next, now+60) {
			fmt.Fprintf(os.Stderr, "写入面板运行日志失败，将继续尝试：%v\n", err)
		}
	}
	return os.Stdout.Write(p)
}

func newLogger(file io.Writer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(&logOutput{file: file}, &slog.HandlerOptions{
		ReplaceAttr: func(groups []string, attr slog.Attr) slog.Attr {
			if len(groups) == 0 && attr.Key == slog.TimeKey {
				return slog.Time(attr.Key, attr.Value.Time().UTC())
			}
			return attr
		},
	}))
}

func prunePanelHistory(ctx context.Context, history *audit.Store, logs *runlog.Writer, logger *slog.Logger) {
	pruneCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := history.Prune(pruneCtx); err != nil && ctx.Err() == nil {
		logger.Warn("清理过期操作审计失败，将定期重试", "error", err)
	}
	if err := logs.Prune(); err != nil {
		logger.Warn("清理过期运行日志失败，将定期重试", "error", err)
	}
}
