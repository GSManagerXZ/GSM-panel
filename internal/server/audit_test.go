package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/runlog"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

type downloadFixture struct {
	app                       *Server
	router                    *gin.Engine
	admin, user               store.User
	adminSession, userSession string
	databasePath              string
}

func newDownloadFixture(t *testing.T) downloadFixture {
	t.Helper()
	dir := t.TempDir()
	databasePath := filepath.Join(dir, "panel.sqlite")
	data, err := store.Open(databasePath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = data.Close() })
	history, err := audit.Open(filepath.Join(dir, "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	logs, err := runlog.Open(filepath.Join(dir, "logs"), 2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = logs.Close() })
	const password = "fixture-test-password"
	if err := data.CreateAdmin("admin", password); err != nil {
		t.Fatal(err)
	}
	if _, err := data.CreateUser("user", password, "user"); err != nil {
		t.Fatal(err)
	}
	admin, adminSession, err := data.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	user, userSession, err := data.Login("user", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	app := &Server{Store: data, Audit: history, RunLog: logs, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	api.RegisterHandlers(router, app)
	return downloadFixture{app, router, admin, user, adminSession, userSession, databasePath}
}

func downloadRequest(path, session string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, path, nil)
	if session != "" {
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	}
	return r
}

func (f downloadFixture) get(t *testing.T, path, session string, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, downloadRequest(path, session))
	if w.Code != want {
		t.Fatalf("GET %s 状态 = %d，期望 %d：%s", path, w.Code, want, w.Body)
	}
	return w
}

func TestMyAuditAndExportRoutes(t *testing.T) {
	f := newDownloadFixture(t)
	from := time.Now().UTC().Truncate(time.Second).Add(-time.Minute)
	to := from.Add(time.Second)
	for _, entry := range []audit.Entry{
		{OccurredAt: from.Add(-time.Nanosecond), UserID: f.user.ID, Operation: "before", OperationLabel: "时间范围外"},
		{OccurredAt: from, UserID: f.user.ID, Operation: "boundary", OperationLabel: "边界操作", TargetID: "verified"},
		{OccurredAt: from, UserID: f.admin.ID, Operation: "admin", OperationLabel: "管理员操作"},
		{OccurredAt: from, Operation: "anonymous", OperationLabel: "未认证操作"},
		{OccurredAt: to, UserID: f.user.ID, Operation: "after", OperationLabel: "结束边界操作"},
		{OccurredAt: from.Add(-48 * time.Hour), UserID: f.user.ID, Operation: "expired", OperationLabel: "过期操作"},
	} {
		if err := f.app.Audit.Record(context.Background(), entry); err != nil {
			t.Fatal(err)
		}
	}
	path := "/api/v1/me/audit"
	var page api.AuditPage
	response := f.get(t, fmt.Sprintf("%s?userId=%d&limit=1", path, f.admin.ID), f.userSession, 200)
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].Id != 5 || page.NextBefore == nil || *page.NextBefore != 5 {
		t.Fatalf("本人列表越权或分页异常：%+v", page)
	}
	response = f.get(t, path+"?before=5", f.userSession, 200)
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 2 || page.Items[0].Id != 2 || page.Items[1].Id != 1 {
		t.Fatalf("本人列表第二页异常：%+v", page)
	}
	f.get(t, path+"/2", f.userSession, 200)
	f.get(t, path+"/2", f.adminSession, 404)
	f.get(t, path+"/3", f.userSession, 404)
	f.get(t, path+"/4", f.adminSession, 404)
	f.get(t, path+"/6", f.userSession, 404)
	f.get(t, "/api/v1/audit/4", f.adminSession, 200)
	entries, err := f.app.Audit.List(context.Background(), 0, 0, 100)
	if err != nil || len(entries) != 5 {
		t.Fatalf("列表和详情不得自记：%+v, %v", entries, err)
	}

	query := url.Values{"from": {from.In(time.FixedZone("offset", 3600)).Format(time.RFC3339)}, "to": {to.Format(time.RFC3339)}, "userId": {fmt.Sprint(f.user.ID)}}.Encode()
	response = f.get(t, "/api/v1/audit?"+query, f.adminSession, 200)
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].Id != 2 {
		t.Fatalf("审计范围异常：%+v", page)
	}
	f.get(t, "/api/v1/audit/export?"+query, f.userSession, 403)
	f.get(t, "/api/v1/audit/export?from="+url.QueryEscape(to.Format(time.RFC3339))+"&to="+url.QueryEscape(from.Format(time.RFC3339)), f.adminSession, 400)
	response = f.get(t, "/api/v1/audit/export?"+query, f.adminSession, 200)
	if h := response.Result().Header; h.Get("Content-Type") != "application/x-ndjson" || h.Get("Cache-Control") != "no-store" || h.Get("Content-Length") != fmt.Sprint(response.Body.Len()) {
		t.Fatalf("导出响应头：%+v", h)
	}
	decoder := json.NewDecoder(response.Body)
	var detail api.AuditDetail
	if err := decoder.Decode(&detail); err != nil || detail.Request.Id != 2 || detail.TargetId == nil || *detail.TargetId != "verified" {
		t.Fatalf("附件中的审计详情 = %+v, %v", detail, err)
	}
	if err := decoder.Decode(&detail); err != io.EOF {
		t.Fatalf("导出出现多余记录：%v", err)
	}
	entries, err = f.app.Audit.List(context.Background(), 0, 0, 1)
	if err != nil || len(entries) != 1 || entries[0].UserID != f.admin.ID || entries[0].Operation != "exportAudit" || entries[0].OperationLabel != "导出操作审计（筛选用户：「user」）" || entries[0].Outcome != "success" {
		t.Fatalf("导出审计异常：%+v, %v", entries, err)
	}
}
