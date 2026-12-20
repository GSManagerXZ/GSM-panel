package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/chinatime"
	"github.com/GSManagerXZ/GSM-panel/internal/runlog"
	"github.com/gin-gonic/gin"
)

const (
	auditExportLimit       = 32 << 20
	downloadTimeout        = 2 * time.Minute
	downloadPrepareTimeout = 25 * time.Second
)

var errAuditExportTooLarge = errors.New("审计导出超过单次大小限制")

func (s *Server) ExportAudit(c *gin.Context, params api.ExportAuditParams) {
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	filter, ok := auditFilter(c, params.UserId, params.From, params.To)
	if !ok {
		return
	}
	started := time.Now()
	ctx, controller, cancel, err := beginDownload(c)
	defer cancel()
	if err != nil {
		s.downloadError(c, err)
		return
	}
	prepare, cancelPrepare := context.WithTimeout(ctx, downloadPrepareTimeout)
	defer cancelPrepare()
	snapshot, err := s.Audit.Snapshot(prepare, filter)
	if err != nil {
		s.downloadError(c, err)
		return
	}
	file, err := os.CreateTemp("", "gsm-audit-*.jsonl")
	if err != nil {
		s.downloadError(c, err)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	size, err := s.stageAudit(prepare, file, snapshot, auditExportLimit)
	if err != nil {
		s.downloadError(c, err)
		return
	}
	name := "panel-audit-" + chinatime.DateOnly(time.Now()) + ".jsonl"
	outcome := s.sendAttachment(c, ctx, controller, io.NewSectionReader(file, 0, size), name, "application/x-ndjson", size)
	label := "导出操作审计"
	target := ""
	if filter.UserID != 0 {
		target = strconv.FormatInt(filter.UserID, 10)
		if username, err := s.Store.UserName(filter.UserID); err == nil {
			label += "（筛选用户：「" + username + "」）"
		} else {
			label += "（筛选用户编号 " + target + "）"
		}
	}
	s.recordOperation(c, actor, started, "exportAudit", label, target, outcome)
}

func (s *Server) stageAudit(ctx context.Context, dst io.Writer, snapshot audit.Snapshot, maxBytes int64) (int64, error) {
	const batchSize = 100
	var size, before int64
	for {
		entries, err := s.Audit.ListSnapshot(ctx, snapshot, before, batchSize)
		if err != nil {
			return 0, err
		}
		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return 0, err
			}
			line, err := json.Marshal(auditDetail(entry))
			if err != nil {
				return 0, err
			}
			line = append(line, '\n')
			if int64(len(line)) > maxBytes-size {
				return 0, errAuditExportTooLarge
			}
			n, err := dst.Write(line)
			if err != nil {
				return 0, err
			}
			if n != len(line) {
				return 0, io.ErrShortWrite
			}
			size += int64(n)
			before = entry.ID
		}
		if len(entries) < batchSize {
			return size, ctx.Err()
		}
	}
}

func (s *Server) ListPanelLogs(c *gin.Context) {
	if _, ok := s.admin(c); !ok {
		return
	}
	if s.RunLog == nil {
		writeError(c, http.StatusServiceUnavailable, "读取面板日志列表失败：日志归档不可用，可重试")
		return
	}
	items, err := s.RunLog.List(c.Request.Context())
	if err != nil {
		s.downloadError(c, err)
		return
	}
	page := api.PanelLogPage{Items: make([]api.PanelLogEntry, 0, len(items))}
	for _, item := range items {
		page.Items = append(page.Items, api.PanelLogEntry{Date: item.Date, Size: item.Size})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, page)
}

func (s *Server) DownloadPanelLog(c *gin.Context, date string) {
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	if parsed, err := time.Parse(time.DateOnly, date); err != nil || parsed.Format(time.DateOnly) != date {
		s.downloadError(c, fs.ErrInvalid)
		return
	}
	started := time.Now()
	if s.RunLog == nil {
		writeError(c, http.StatusServiceUnavailable, "下载面板日志失败：日志归档不可用，可重试")
		return
	}
	ctx, controller, cancel, err := beginDownload(c)
	defer cancel()
	if err != nil {
		s.downloadError(c, err)
		return
	}
	file, size, err := s.RunLog.OpenDownload(ctx, date)
	if err != nil {
		s.downloadError(c, err)
		return
	}
	defer file.Close()
	outcome := s.sendAttachment(c, ctx, controller, file, "panel-"+date+".log", "text/plain; charset=utf-8", size)
	s.recordOperation(c, actor, started, "downloadPanelLog", "下载面板日志（"+date+"）", date, outcome)
}

func beginDownload(c *gin.Context) (context.Context, *http.ResponseController, context.CancelFunc, error) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), downloadTimeout)
	deadline, _ := ctx.Deadline()
	var writer http.ResponseWriter = c.Writer
	// Gin 的 Flush 没有错误返回，必须在提交响应头后直接检查底层 FlushError。
	for {
		wrapper, ok := writer.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		writer = wrapper.Unwrap()
	}
	controller := http.NewResponseController(writer)
	err := controller.SetWriteDeadline(deadline)
	if errors.Is(err, http.ErrNotSupported) {
		err = nil
	}
	return ctx, controller, cancel, err
}

type cancellableReader struct {
	ctx context.Context
	io.Reader
}

func (r cancellableReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func (s *Server) sendAttachment(c *gin.Context, ctx context.Context, controller *http.ResponseController, src io.Reader, name, mediaType string, size int64) string {
	if err := ctx.Err(); err != nil {
		s.downloadError(c, err)
		return downloadOutcome(err, c)
	}
	c.Header("Content-Type", mediaType)
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	c.Header("Content-Length", strconv.FormatInt(size, 10))
	c.Header("Cache-Control", "no-store")
	c.Status(http.StatusOK)
	c.Writer.WriteHeaderNow()

	written, err := io.Copy(c.Writer, io.LimitReader(cancellableReader{ctx, src}, size))
	if err == nil {
		err = ctx.Err()
	}
	if err == nil && written != size {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = controller.Flush()
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		s.downloadError(c, err)
		return downloadOutcome(err, c)
	}
	return "success"
}

func downloadOutcome(err error, c *gin.Context) string {
	if errors.Is(err, context.Canceled) || errors.Is(c.Request.Context().Err(), context.Canceled) {
		return "cancelled"
	}
	return "failure"
}

func (s *Server) downloadError(c *gin.Context, err error) {
	outcome := "failure"
	if errors.Is(err, context.Canceled) || errors.Is(c.Request.Context().Err(), context.Canceled) {
		outcome = "cancelled"
	}
	if c.Writer.Written() || outcome == "cancelled" {
		// 已承诺固定长度，不能再写 JSON 或将残缺正文改报为成功。
		if outcome == "failure" {
			s.Logger.Warn("附件传输未完成", "error", err)
		}
		return
	}
	switch {
	case errors.Is(err, errAuditExportTooLarge):
		writeError(c, http.StatusRequestEntityTooLarge, "审计导出超过单次 32 MiB 上限，请缩小时间范围后重试")
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, os.ErrDeadlineExceeded):
		writeError(c, http.StatusGatewayTimeout, "下载准备超时，请缩小范围或重试")
	case errors.Is(err, fs.ErrInvalid):
		writeError(c, http.StatusBadRequest, "日期必须是有效的 YYYY-MM-DD 北京时间日期，请修正后重试")
	case errors.Is(err, runlog.ErrChanged):
		writeError(c, http.StatusConflict, "文件或面板日志目录无法核对，请检查后重试")
	case errors.Is(err, fs.ErrNotExist):
		writeError(c, http.StatusNotFound, "所选日期的面板日志不存在或已过期")
	default:
		s.Logger.Error("读取面板日志或准备审计附件失败", "error", err)
		writeError(c, http.StatusInternalServerError, "无法读取面板日志或准备审计附件，可重试")
	}
}
