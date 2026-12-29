package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/google/uuid"
)

func TestGamePresetRESTAuthorizationIdempotencyAndAudit(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.GamePresets = gamepresets.New(f.app.Store)
	call := func(method, path, token, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if token != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		req.Header.Set("Origin", "http://example.com")
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	if w := call("GET", "/api/v1/game-presets", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("GET", "/api/v1/game-presets", f.userSession, ""); w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body)
	}
	body := `{"requestId":"` + uuid.NewString() + `","typeName":"测试","displayName":"本地测试","version":"1","files":[{"id":"main","path":"server.properties","parser":"properties"}]}`
	if w := call("POST", "/api/v1/game-presets/local", f.userSession, body); w.Code != http.StatusForbidden {
		t.Fatal(w.Code, w.Body)
	}
	w := call("POST", "/api/v1/game-presets/local", f.adminSession, body)
	if w.Code != http.StatusCreated {
		t.Fatal(w.Code, w.Body)
	}
	var p gamepresets.Preset
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil || !strings.HasPrefix(p.ID, "local:") {
		t.Fatal(p, err)
	}
	w = call("POST", "/api/v1/game-presets/local", f.adminSession, body)
	var repeated gamepresets.Preset
	if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &repeated) != nil || repeated.ID != p.ID {
		t.Fatal(w.Code, w.Body)
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "createLocalGamePreset" {
		t.Fatal(entries, err)
	}
}

func TestGamePresetPatchRESTCompatibilityAndAudit(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.GamePresets = gamepresets.New(f.app.Store)
	call := func(method, path, token, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if token != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		req.Header.Set("Origin", "http://example.com")
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		return w
	}
	createBody := `{"requestId":"` + uuid.NewString() + `","typeName":"测试","displayName":"本地测试","version":"1","backupDirectories":["world","saves/data"]}`
	w := call("POST", "/api/v1/game-presets/local", f.adminSession, createBody)
	if w.Code != http.StatusCreated {
		t.Fatal(w.Code, w.Body)
	}
	var preset gamepresets.Preset
	if err := json.Unmarshal(w.Body.Bytes(), &preset); err != nil || len(preset.Files) != 0 || len(preset.BackupDirectories) != 2 || preset.Revision != 1 {
		t.Fatalf("仅备份预设创建结果不符：%+v %v", preset, err)
	}
	base := "/api/v1/game-presets/local/" + preset.ID
	fileBody := `{"id":"main","path":"server.properties","parser":"properties"}`
	if w := call("PATCH", base, f.userSession, `{"expectedVersion":1,"files":[`+fileBody+`]}`); w.Code != http.StatusForbidden {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("PATCH", base, "", `{"expectedVersion":1,"files":[`+fileBody+`]}`); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code, w.Body)
	}
	w = call("PATCH", base, f.adminSession, `{"expectedVersion":1,"files":[`+fileBody+`]}`)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &preset); err != nil || preset.Revision != 2 || len(preset.Files) != 1 || len(preset.BackupDirectories) != 2 {
		t.Fatalf("PATCH 配置文件应保留备份目录：%+v %v", preset, err)
	}
	w = call("PATCH", base, f.adminSession, `{"expectedVersion":2,"backupDirectories":["world","saves/new"]}`)
	if err := json.Unmarshal(w.Body.Bytes(), &preset); w.Code != http.StatusOK || err != nil || preset.Revision != 3 || len(preset.Files) != 1 || len(preset.BackupDirectories) != 2 {
		t.Fatalf("PATCH 备份目录应保留配置文件：%d %+v %v", w.Code, preset, err)
	}
	for _, body := range []string{
		`{"expectedVersion":3,"files":null}`,
		`{"expectedVersion":3,"backupDirectories":null}`,
		`{"expectedVersion":3,"files":[],"unknown":true}`,
		`{"expectedVersion":3,"files":[{"id":"x","path":"a.json","parser":"json","unknown":true}]}`,
		`{"expectedVersion":3}`,
		`{"expectedVersion":3,"files":[],"backupDirectories":[]}`,
		`{"expectedVersion":3,"backupDirectories":["../escape"]}`,
		`{"expectedVersion":3,"backupDirectories":["world","world/nether"]}`,
		`{"expectedVersion":3,"backupDirectories":["CON"]}`,
		`{"expectedVersion":3,"backupDirectories":[".gsm-game-backups"]}`,
		`{"expectedVersion":3,"backupDirectories":["world*"]}`,
	} {
		if w := call("PATCH", base, f.adminSession, body); w.Code != http.StatusBadRequest {
			t.Fatalf("PATCH 应拒绝 %s：%d %s", body, w.Code, w.Body)
		}
	}
	w = call("PATCH", base, f.adminSession, `{"expectedVersion":1,"files":[`+fileBody+`]}`)
	var conflict struct {
		CurrentVersion int64 `json:"currentVersion"`
	}
	if w.Code != http.StatusConflict || json.Unmarshal(w.Body.Bytes(), &conflict) != nil || conflict.CurrentVersion != 3 {
		t.Fatalf("旧版本 PATCH 应返回 409 和当前版本：%d %s", w.Code, w.Body)
	}
	w = call("PUT", base, f.adminSession, `{"expectedVersion":3,"typeName":"测试","displayName":"本地测试","version":"2","files":[`+fileBody+`]}`)
	if err := json.Unmarshal(w.Body.Bytes(), &preset); w.Code != http.StatusOK || err != nil || preset.Revision != 4 || len(preset.Files) != 1 || len(preset.BackupDirectories) != 0 {
		t.Fatalf("旧 PUT 全量替换应清空未提交的备份目录：%d %+v %v", w.Code, preset, err)
	}
	w = call("PUT", base, f.adminSession, `{"expectedVersion":4,"typeName":"测试","displayName":"本地测试","version":"3","backupDirectories":["world"]}`)
	if err := json.Unmarshal(w.Body.Bytes(), &preset); w.Code != http.StatusOK || err != nil || preset.Revision != 5 || len(preset.Files) != 0 || len(preset.BackupDirectories) != 1 {
		t.Fatalf("PUT 应支持只保留备份目录：%d %+v %v", w.Code, preset, err)
	}
	if body := call("GET", "/api/v1/game-presets/"+preset.ID, f.userSession, "").Body.String(); !strings.Contains(body, `"backupDirectories":["world"]`) {
		t.Fatalf("普通用户读取不到备份目录：%s", body)
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 5 {
		t.Fatalf("只应记录成功的业务操作：%+v %v", entries, err)
	}
	var patched int
	for _, entry := range entries {
		if strings.Contains(entry.OperationLabel, "server.properties") || strings.Contains(entry.TargetID, "server.properties") {
			t.Fatal("审计不应保存请求正文", entry)
		}
		if entry.Operation == "patchLocalGamePreset" {
			patched++
			detail, err := f.app.Audit.Get(t.Context(), entry.ID, 0)
			if err != nil || detail.TargetID != preset.ID {
				t.Fatalf("PATCH 审计目标不正确：want=%q detail=%+v err=%v", preset.ID, detail, err)
			}
		}
	}
	if patched != 2 {
		t.Fatalf("应记录两次成功的 PATCH 审计：%+v", entries)
	}
}
