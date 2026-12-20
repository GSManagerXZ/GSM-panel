package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/chinatime"
)

func TestPanelLogAuthorizationAndDownload(t *testing.T) {
	f := newDownloadFixture(t)
	const logs = "/api/v1/logs"
	day := chinatime.DateOnly(time.Now())
	const body = "{\"message\":\"面板日志\"}\n"
	if _, err := io.WriteString(f.app.RunLog, body); err != nil {
		t.Fatal(err)
	}
	key, err := f.app.Store.CreateAPIKey(f.admin.ID, f.adminSession, "test")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{logs, logs + "/" + day, "/api/v1/audit/export"} {
		r := downloadRequest(path, "")
		r.Header.Set("Authorization", "Bearer "+key.Key)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		if w.Code != 401 {
			t.Fatalf("%s 接受 Bearer：%d", path, w.Code)
		}
		f.get(t, path, f.userSession, 403)
	}
	res := f.get(t, logs, f.adminSession, 200)
	var list api.PanelLogPage
	if err := json.Unmarshal(res.Body.Bytes(), &list); err != nil || len(list.Items) != 1 || list.Items[0].Date != day || list.Items[0].Size != int64(len(body)) {
		t.Fatalf("日志列表 = %+v, %v", list, err)
	}
	f.get(t, logs+"/2026-02-30", f.adminSession, 400)
	f.get(t, logs+"/1970-01-01", f.adminSession, 404)
	res = f.get(t, logs+"/"+day, f.adminSession, 200)
	h := res.Result().Header
	if res.Body.String() != body || h.Get("Content-Length") != fmt.Sprint(len(body)) || h.Get("Cache-Control") != "no-store" || !strings.Contains(h.Get("Content-Disposition"), "panel-"+day+".log") || !strings.HasPrefix(h.Get("Content-Type"), "text/plain") {
		t.Fatalf("日志附件错误：%+v %s", h, res.Body)
	}
	entries, err := f.app.Audit.List(context.Background(), 0, 0, 1)
	if err != nil || len(entries) != 1 {
		t.Fatalf("下载审计读取失败：%+v, %v", entries, err)
	}
	entry, err := f.app.Audit.Get(context.Background(), entries[0].ID, f.admin.ID)
	if err != nil || entry.Operation != "downloadPanelLog" || entry.OperationLabel != "下载面板日志（"+day+"）" || entry.TargetID != day || entry.Outcome != "success" {
		t.Fatalf("下载操作审计 = %+v, %v", entry, err)
	}
}

type interruptedWriter struct {
	*httptest.ResponseRecorder
	write    func([]byte) (int, error)
	flushErr error
	deadline time.Time
}

func (w *interruptedWriter) Write(b []byte) (int, error) {
	if w.write != nil {
		return w.write(b)
	}
	return w.ResponseRecorder.Write(b)
}
func (w *interruptedWriter) FlushError() error                   { return w.flushErr }
func (w *interruptedWriter) SetWriteDeadline(at time.Time) error { w.deadline = at; return nil }

func TestInterruptedDownloadAudit(t *testing.T) {
	f := newDownloadFixture(t)
	day := chinatime.DateOnly(time.Now())
	if _, err := io.WriteString(f.app.RunLog, "content"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, outcome string }{{"short", "failure"}, {"write timeout", "failure"}, {"flush timeout", "failure"}, {"disconnect", "cancelled"}} {
		t.Run(tc.name, func(t *testing.T) {
			response := &interruptedWriter{ResponseRecorder: httptest.NewRecorder()}
			request := downloadRequest("/api/v1/logs/"+day, f.adminSession)
			ctx, cancel := context.WithCancel(request.Context())
			defer cancel()
			switch tc.name {
			case "short":
				response.write = func(b []byte) (int, error) { return response.ResponseRecorder.Write(b[:1]) }
			case "write timeout":
				response.write = func(b []byte) (int, error) { return len(b), os.ErrDeadlineExceeded }
			case "flush timeout":
				response.flushErr = os.ErrDeadlineExceeded
			case "disconnect":
				response.write = func([]byte) (int, error) { cancel(); return 0, io.ErrClosedPipe }
			}
			f.router.ServeHTTP(response, request.WithContext(ctx))
			if response.deadline.IsZero() || response.Header().Get("Content-Length") != "7" {
				t.Fatalf("附件时限或声明长度不一致：%s %v", response.deadline, response.Header())
			}
			entries, err := f.app.Audit.List(context.Background(), 0, 0, 1)
			if err != nil || len(entries) != 1 || entries[0].Operation != "downloadPanelLog" || entries[0].OperationLabel != "下载面板日志（"+day+"）" || entries[0].Outcome != tc.outcome {
				t.Fatalf("中断审计 = %+v, %v", entries, err)
			}
		})
	}
}

func TestStageAuditBoundsBeforeAttachment(t *testing.T) {
	f := newDownloadFixture(t)
	ctx := context.Background()
	for range 104 {
		if err := f.app.Audit.Record(ctx, audit.Entry{Operation: "find", OperationLabel: "查询记录"}); err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := f.app.Audit.Snapshot(ctx, audit.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.app.Audit.Record(ctx, audit.Entry{Operation: "after-snapshot", OperationLabel: "快照后操作"}); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if _, err := f.app.stageAudit(ctx, &buf, snapshot, 1000); !errors.Is(err, errAuditExportTooLarge) || buf.Len() > 1000 {
		t.Fatalf("导出暂存未限制大小：%d %v", buf.Len(), err)
	}
	buf.Reset()
	size, err := f.app.stageAudit(ctx, &buf, snapshot, auditExportLimit)
	if err != nil || int64(buf.Len()) != size || bytes.Count(buf.Bytes(), []byte{'\n'}) != 104 || bytes.Contains(buf.Bytes(), []byte("after-snapshot")) {
		t.Fatalf("快照范围或分批读取错误：%d %v", size, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := f.app.stageAudit(cancelled, io.Discard, snapshot, auditExportLimit); !errors.Is(err, context.Canceled) {
		t.Fatalf("取消导出返回：%v", err)
	}
}
