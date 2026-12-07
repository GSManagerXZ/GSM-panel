package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/tasks"
)

type boundedResponseWriter struct{ http.ResponseWriter }

func (boundedResponseWriter) SetReadDeadline(time.Time) error  { return nil }
func (boundedResponseWriter) SetWriteDeadline(time.Time) error { return nil }

type observedReader struct {
	reader  io.Reader
	read    func()
	didRead bool
}

func (r *observedReader) Read(p []byte) (int, error) {
	if !r.didRead {
		r.didRead = true
		if r.read != nil {
			r.read()
		}
	}
	return r.reader.Read(p)
}

func systemUpgradeArchive(t *testing.T) []byte {
	t.Helper()
	payload := []byte("inert fixture payload")
	digest := sha256.Sum256(payload)
	manifest, err := json.Marshal(map[string]any{
		"formatVersion": 1,
		"os":            "windows",
		"arch":          "x86_64",
		"components": []any{map[string]any{
			"id": "gsm-agent", "kind": "agent", "version": "0.1.0", "path": "bin/gsm-agent.exe",
			"dependencies": []any{}, "files": []any{map[string]any{"path": "bin/gsm-agent.exe", "sha256": hex.EncodeToString(digest[:])}},
		}},
		"files": []any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for name, content := range map[string][]byte{"bin/gsm-agent.exe": payload, "release-manifest.json": manifest} {
		header := &zip.FileHeader{Name: name, CreatorVersion: 20, ReaderVersion: 20, Method: zip.Store,
			CRC32: crc32.ChecksumIEEE(content), CompressedSize64: uint64(len(content)), UncompressedSize64: uint64(len(content))}
		header.SetMode(0o644)
		file, err := archive.CreateRaw(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func systemUpgradeMultipart(t *testing.T, content []byte) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("archive", "../../client-name-is-ignored.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return &body, writer.FormDataContentType()
}

func enableSystemUpgrade(t *testing.T, f *downloadFixture) func() {
	t.Helper()
	manager, err := systemupgrade.OpenManager(filepath.Join(t.TempDir(), "system-upgrade"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	runner := tasks.NewRunner(ctx, f.app.Store, f.app.Audit, slog.New(slog.DiscardHandler))
	f.app.SystemUpgrade, f.app.Tasks, f.app.Version = manager, runner, "0.1.7"
	return func() {
		defer cancel()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutdownCancel()
		if err := runner.Shutdown(shutdownCtx); err != nil {
			t.Errorf("等待系统升级任务结束失败：%v", err)
		}
	}
}

func systemUpgradeRequest(method, session, contentType string, body io.Reader) *http.Request {
	request := httptest.NewRequest(method, "/api/v1/system-upgrade/inspections", body)
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("Origin", "http://panel.test")
	request.Host = "panel.test"
	if session != "" {
		request.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	}
	return request
}

func systemUpgradeServe(f downloadFixture, request *http.Request) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	f.router.ServeHTTP(boundedResponseWriter{ResponseWriter: response}, request)
	return response
}

func TestSystemUpgradeUploadAuthorizationAndInspection(t *testing.T) {
	f := newDownloadFixture(t)
	cleanup := enableSystemUpgrade(t, &f)
	defer cleanup()
	content, contentType := systemUpgradeMultipart(t, systemUpgradeArchive(t))

	for _, test := range []struct {
		name, session, origin string
		status                int
	}{
		{name: "跨源管理员", session: f.adminSession, origin: "https://foreign.test", status: http.StatusForbidden},
		{name: "普通用户", session: f.userSession, origin: "http://panel.test", status: http.StatusForbidden},
		{name: "仅Bearer", origin: "http://panel.test", status: http.StatusUnauthorized},
	} {
		t.Run(test.name, func(t *testing.T) {
			reader := &observedReader{reader: bytes.NewReader(content.Bytes())}
			request := systemUpgradeRequest(http.MethodPost, test.session, contentType, reader)
			request.Header.Set("Origin", test.origin)
			if test.name == "仅Bearer" {
				key, err := f.app.Store.CreateAPIKey(f.admin.ID, f.adminSession, "test")
				if err != nil {
					t.Fatal(err)
				}
				request.Header.Set("Authorization", "Bearer "+key.Key)
			}
			response := systemUpgradeServe(f, request)
			if response.Code != test.status || reader.didRead {
				t.Fatalf("上传鉴权 = %d, bodyRead=%t，期望 %d 且不读取 body：%s", response.Code, reader.didRead, test.status, response.Body)
			}
		})
	}

	body, contentType := systemUpgradeMultipart(t, systemUpgradeArchive(t))
	response := systemUpgradeServe(f, systemUpgradeRequest(http.MethodPost, f.adminSession, contentType, body))
	if response.Code != http.StatusAccepted {
		t.Fatalf("上传并入队状态 = %d：%s", response.Code, response.Body)
	}
	var accepted api.SystemUpgradeInspectionAccepted
	if err := json.Unmarshal(response.Body.Bytes(), &accepted); err != nil || accepted.TaskId < 1 || len(accepted.InspectionId) != 32 {
		t.Fatalf("上传回执无效：%+v，%v", accepted, err)
	}
	otherAdmin, err := f.app.Store.CreateUser("other-admin", "fixture-test-password", "admin")
	if err != nil {
		t.Fatal(err)
	}
	_, otherSession, err := f.app.Store.Login(otherAdmin.Username, "fixture-test-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	var inspection api.SystemUpgradeInspection
	for {
		request := downloadRequest("/api/v1/system-upgrade/inspections/"+accepted.InspectionId, f.adminSession)
		result := httptest.NewRecorder()
		f.router.ServeHTTP(result, request)
		if result.Code != http.StatusOK {
			t.Fatalf("读取预检状态 = %d：%s", result.Code, result.Body)
		}
		if err := json.Unmarshal(result.Body.Bytes(), &inspection); err != nil {
			t.Fatal(err)
		}
		if inspection.Status == api.TaskStatusSucceeded || inspection.Status == api.TaskStatusFailed || inspection.Status == api.TaskStatusInterrupted {
			break
		}
		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("预检任务未在时限内结束：%+v", inspection)
		}
	}
	if inspection.Status != api.TaskStatusSucceeded || inspection.Error != nil || inspection.Result == nil || !inspection.Result.Upgradeable || inspection.Result.TargetOS != "windows" || len(inspection.Result.NodeComponents) != 1 {
		items, _ := f.app.Store.ListTasks(t.Context(), f.admin.ID, 0, 10)
		reason := ""
		if inspection.Error != nil {
			reason = *inspection.Error
		}
		t.Fatalf("离线包预览结果不符：%+v，原因=%s，任务=%+v", inspection, reason, items)
	}
	otherRead := downloadRequest("/api/v1/system-upgrade/inspections/"+accepted.InspectionId, otherSession)
	otherResponse := httptest.NewRecorder()
	f.router.ServeHTTP(otherResponse, otherRead)
	if otherResponse.Code != http.StatusNotFound {
		t.Fatalf("其他管理员读取预检应为 404：%d %s", otherResponse.Code, otherResponse.Body)
	}
	entries, err := f.app.Audit.List(context.Background(), f.admin.ID, 0, 10)
	if err != nil || len(entries) != 2 {
		t.Fatalf("只应记录提交与终态两条业务审计：%+v，%v", entries, err)
	}
	seen := make(map[string]bool)
	for _, entry := range entries {
		detail, detailErr := f.app.Audit.Get(t.Context(), entry.ID, f.admin.ID)
		seen[entry.Operation] = detailErr == nil && detail.TargetID == accepted.InspectionId && strings.Contains(entry.OperationLabel, accepted.InspectionId)
	}
	if !seen["submitUpgradeInspection"] || !seen["finishUpgradeInspection"] || seen["submitPanelTask"] {
		t.Fatalf("系统升级业务审计不符：%+v", entries)
	}
	if _, err := os.Stat(f.app.SystemUpgrade.ArchivePath(accepted.InspectionId)); !os.IsNotExist(err) {
		t.Fatalf("终态后暂存归档应已删除：%v", err)
	}
}

func TestSystemUpgradeRechecksSessionAfterUpload(t *testing.T) {
	f := newDownloadFixture(t)
	cleanup := enableSystemUpgrade(t, &f)
	defer cleanup()
	body, contentType := systemUpgradeMultipart(t, systemUpgradeArchive(t))
	reader := &observedReader{reader: bytes.NewReader(body.Bytes()), read: func() {
		if err := f.app.Store.RevokeSession(f.adminSession); err != nil {
			t.Errorf("撤销上传中的会话失败：%v", err)
		}
	}}
	response := systemUpgradeServe(f, systemUpgradeRequest(http.MethodPost, f.adminSession, contentType, reader))
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("上传结束时会话失效应拒绝入队：%d %s", response.Code, response.Body)
	}
	items, err := f.app.Store.ListTasks(t.Context(), f.admin.ID, 0, 10)
	if err != nil || len(items) != 0 {
		t.Fatalf("失效会话不应产生面板任务：%+v，%v", items, err)
	}
	entries, err := f.app.Audit.List(t.Context(), f.admin.ID, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("未入队上传不应产生业务审计：%+v，%v", entries, err)
	}
}

func TestSystemUpgradeRejectsAdditionalMultipartPart(t *testing.T) {
	f := newDownloadFixture(t)
	cleanup := enableSystemUpgrade(t, &f)
	defer cleanup()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("archive", "fixture.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write(systemUpgradeArchive(t)); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("extra", "not permitted"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	response := systemUpgradeServe(f, systemUpgradeRequest(http.MethodPost, f.adminSession, writer.FormDataContentType(), &body))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("额外 multipart 字段应被拒绝：%d %s", response.Code, response.Body)
	}
	items, err := f.app.Store.ListTasks(t.Context(), f.admin.ID, 0, 10)
	if err != nil || len(items) != 0 {
		t.Fatalf("拒绝额外字段后不应入队：%+v，%v", items, err)
	}
}
