package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

func TestPanelApplyOwnerAndDurableReceipt(t *testing.T) {
	if runtime.GOARCH != "amd64" || (runtime.GOOS != "windows" && runtime.GOOS != "linux") {
		t.Skip("受管升级仅发行 Windows/Linux x86_64")
	}
	f := newDownloadFixture(t)
	id, sha := strings.Repeat("1", 32), strings.Repeat("2", 64)
	post := "/api/v1/system-upgrade/inspections/" + id + "/apply"
	get := "/api/v1/system-upgrade/applications/" + id
	apply := func(session, origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, post, nil)
		r.Host = "panel.test"
		r.Header.Set("Origin", origin)
		if session != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		}
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		return w
	}
	if res := apply(f.adminSession, "http://foreign.test"); res.Code != 403 {
		t.Fatalf("拒绝异源确认：%d", res.Code)
	}
	if res := apply(f.userSession, "http://panel.test"); res.Code != 403 {
		t.Fatalf("拒绝普通用户确认：%d", res.Code)
	}
	if res := apply("", "http://panel.test"); res.Code != 401 {
		t.Fatalf("拒绝匿名确认：%d", res.Code)
	}
	f.get(t, get, f.adminSession, 404)
	record := store.PanelUpgrade{ID: id, ArchiveSHA256: sha, Version: "0.1.8", Status: "pending", OwnerID: f.admin.ID, Username: f.admin.Username, SubmittedAtNS: time.Now().UnixNano()}
	ok, err := f.app.Store.ReservePanelUpgrade(t.Context(), record)
	if err != nil || !ok {
		t.Fatalf("预留持久记录：%t %v", ok, err)
	}
	if res := apply(f.adminSession, "http://panel.test"); res.Code != 202 {
		t.Fatalf("同一编号应返回原记录：%d %s", res.Code, res.Body)
	}
	f.get(t, get, f.userSession, 403)
	other, err := f.app.Store.CreateUser("different-admin", "fixture-test-password", "admin")
	if err != nil {
		t.Fatal(err)
	}
	_, session, err := f.app.Store.Login(other.Username, "fixture-test-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	f.get(t, get, session, 404)

	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "results"), 0o700); err != nil {
		t.Fatal(err)
	}
	f.app.PanelUpdater, err = systemupgrade.OpenUpdater(dir)
	if err != nil {
		t.Fatal(err)
	}
	status := func(want string) {
		t.Helper()
		w := f.get(t, get, f.adminSession, 200)
		var item api.PanelUpgradeApplication
		if err := json.Unmarshal(w.Body.Bytes(), &item); err != nil || string(item.Status) != want || item.Id != id || item.ArchiveSha256 != sha {
			t.Fatalf("回执不符：%+v %v", item, err)
		}
	}
	writeReceipt := func(sha, status string) {
		t.Helper()
		receipt, err := json.Marshal(systemupgrade.Receipt{ID: id, ArchiveSHA256: sha, Status: status})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "results", id+".json"), receipt, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeReceipt(strings.Repeat("3", 64), "succeeded")
	f.app.ReconcilePanelUpgrade(t.Context())
	status("pending")
	writeReceipt(sha, "rolled_back")
	status("pending") // GET 不对账、不记审计。
	f.app.ReconcilePanelUpgrade(t.Context())
	f.app.ReconcilePanelUpgrade(t.Context())
	f.app.PanelUpdater = nil // 已对账数据无需执行器目录仍可查询。
	status("rolled_back")
	entries, err := f.app.Audit.List(t.Context(), f.admin.ID, 0, 10)
	if err != nil || len(entries) != 2 || entries[0].Operation != "finishPanelUpgrade" || entries[0].Outcome != "failure" || entries[1].Operation != "submitPanelUpgrade" {
		t.Fatalf("升级审计非一次提交和一次终态：%+v, %v", entries, err)
	}
}
