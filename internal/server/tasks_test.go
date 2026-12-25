package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/coder/websocket"
)

func TestTaskListDefaultsToCreatorAndRestrictsAllScope(t *testing.T) {
	f := newDownloadFixture(t)
	create := func(actor store.User) store.Task {
		t.Helper()
		task, err := f.app.Store.CreateTask(t.Context(), actor.ID, "test.task", "测试任务")
		if err != nil {
			t.Fatal(err)
		}
		return task
	}
	userTask, adminTask := create(f.user), create(f.admin)
	const path = "/api/v1/tasks"
	list := func(query, session string) api.TaskPage {
		t.Helper()
		var page api.TaskPage
		if err := json.Unmarshal(f.get(t, path+query, session, 200).Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	for _, tc := range []struct {
		query, session string
		want           store.Task
	}{
		{"", f.userSession, userTask},
		{fmt.Sprintf("?scope=mine&ownerId=%d", f.admin.ID), f.userSession, userTask},
		{"", f.adminSession, adminTask},
		{fmt.Sprintf("?scope=all&before=%d", adminTask.ID), f.adminSession, userTask},
	} {
		page := list(tc.query, tc.session)
		if len(page.Items) != 1 || page.Items[0].Id != tc.want.ID || page.Items[0].OwnerId != tc.want.OwnerID || page.Items[0].Username != tc.want.Username || page.NextBefore != nil {
			t.Fatalf("%q 返回了不正确的任务页：%+v", tc.query, page)
		}
	}
	page := list("?scope=all&limit=1", f.adminSession)
	if len(page.Items) != 1 || page.Items[0].Id != adminTask.ID || page.NextBefore == nil || *page.NextBefore != adminTask.ID {
		t.Fatalf("全局任务分页错误：%+v", page)
	}
	if page := list("?before=1", f.userSession); page.Items == nil || len(page.Items) != 0 {
		t.Fatalf("空任务页必须返回空数组：%+v", page)
	}
	f.get(t, path+"?scope=all", f.userSession, 403)
	f.get(t, path+"?scope=other", f.adminSession, 400)
	f.get(t, path+"?before=0", f.adminSession, 400)
	f.get(t, path+"?limit=101", f.adminSession, 400)
	f.get(t, path, "", 401)
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 100)
	if err != nil || len(entries) != 0 {
		t.Fatalf("只读任务列表不得新增审计：%+v，%v", entries, err)
	}
}

func TestTaskStreamPushesRealtimeUpdatesWithRoleIsolation(t *testing.T) {
	f := newDownloadFixture(t)
	var retainedFromID int64
	for i := range 100 {
		task, err := f.app.Store.CreateTask(t.Context(), f.user.ID, "test.task", "测试任务")
		if err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			retainedFromID = task.ID
		}
	}
	srv := httptest.NewServer(f.router)
	defer srv.Close()

	// 普通用户禁止订阅 scope=all
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/tasks/stream?scope=all", nil)
	req.Header.Set("Origin", srv.URL)
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.userSession})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("普通用户订阅 all 应返回 403，实际 %d", resp.StatusCode)
	}

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/tasks/stream?scope=mine"
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		Subprotocols: []string{tasksStreamProtocol},
		HTTPHeader: http.Header{
			"Origin": {srv.URL},
			"Cookie": {sessionCookie + "=" + f.userSession},
		},
	})
	if err != nil {
		t.Fatalf("建立任务实时流失败：%v", err)
	}
	defer conn.CloseNow()

	// 首帧应为 snapshot
	_, raw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("读取初始快照失败：%v", err)
	}
	var snap taskStreamFrame
	if err := json.Unmarshal(raw, &snap); err != nil || snap.Type != "snapshot" {
		t.Fatalf("首帧不是 snapshot：raw=%s err=%v", raw, err)
	}

	// 管理员的任务不应推给普通用户的 mine 订阅
	if _, err := f.app.Store.SyncExternalTask(t.Context(), store.ExternalTaskUpdate{
		ExternalKey: "admin-op-1",
		OwnerID:     f.admin.ID,
		TaskType:    "panel-upgrade.apply",
		Title:       "应用面板升级：0.2.0",
		Status:      "running",
		Progress:    50,
	}); err != nil {
		t.Fatal(err)
	}

	// 普通用户自己的任务应立即实时推送
	userTask, err := f.app.Store.SyncExternalTask(t.Context(), store.ExternalTaskUpdate{
		ExternalKey: "user-op-1",
		OwnerID:     f.user.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：我的服",
		Status:      "running",
		Progress:    40,
		Message:     "节点执行中",
	})
	if err != nil {
		t.Fatal(err)
	}

	_, raw, err = conn.Read(ctx)
	if err != nil {
		t.Fatalf("读取实时推送帧失败：%v", err)
	}
	var frame taskStreamFrame
	if err := json.Unmarshal(raw, &frame); err != nil || frame.Type != "task" || frame.Task == nil {
		t.Fatalf("实时推送帧格式错误：raw=%s err=%v", raw, err)
	}
	if frame.Task.Id != userTask.ID || frame.Task.OwnerId != f.user.ID || frame.Task.Status != "running" || frame.RetainedFromID != retainedFromID {
		t.Fatalf("收到了错误的任务、状态或保留边界：%s", raw)
	}
	var page api.TaskPage
	if err := json.Unmarshal(f.get(t, "/api/v1/tasks?limit=100", f.userSession, 200).Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 100 || page.Items[99].Id != retainedFromID || page.NextBefore != nil {
		t.Fatalf("REST 与实时流的保留边界不一致：数量 %d，游标 %v", len(page.Items), page.NextBefore)
	}

	// 完成状态也应立即推送
	if _, err := f.app.Store.SyncExternalTask(t.Context(), store.ExternalTaskUpdate{
		ExternalKey: "user-op-1",
		OwnerID:     f.user.ID,
		TaskType:    "instance.start",
		Title:       "启动实例：我的服",
		Status:      "succeeded",
		Progress:    100,
		Message:     "已完成",
	}); err != nil {
		t.Fatal(err)
	}
	_, raw, err = conn.Read(ctx)
	if err != nil {
		t.Fatalf("读取完成推送帧失败：%v", err)
	}
	frame = taskStreamFrame{}
	if err := json.Unmarshal(raw, &frame); err != nil || frame.Type != "task" || frame.Task == nil || frame.Task.Status != "succeeded" || frame.Task.Progress != 100 {
		t.Fatalf("任务完成实时推送不匹配：raw=%s err=%v", raw, err)
	}

	// 只读订阅不写操作审计
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 100)
	if err != nil || len(entries) != 0 {
		t.Fatalf("只读任务实时流不得新增审计：%+v，%v", entries, err)
	}
	// 删除不可见的任务不应向此订阅推送，删除本人任务则按原编号推送。
	adminTasks, err := f.app.Store.ListTasks(ctx, f.admin.ID, 0, 1)
	if err != nil || len(adminTasks) != 1 {
		t.Fatal(adminTasks, err)
	}
	if _, err := f.app.Store.RemoveTask(ctx, f.admin, adminTasks[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.app.Store.RemoveTask(ctx, f.admin, userTask.ID); err != nil {
		t.Fatal(err)
	}
	_, raw, err = conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	frame = taskStreamFrame{}
	if err := json.Unmarshal(raw, &frame); err != nil || frame.Type != "removed" || frame.TaskID != userTask.ID || frame.Task != nil {
		t.Fatalf("实时移除帧错误：%s，%v", raw, err)
	}

	emptyConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		Subprotocols: []string{tasksStreamProtocol},
		HTTPHeader:   http.Header{"Origin": {srv.URL}, "Cookie": {sessionCookie + "=" + f.adminSession}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer emptyConn.CloseNow()
	_, raw, err = emptyConn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	snap = taskStreamFrame{}
	if err := json.Unmarshal(raw, &snap); err != nil || snap.Type != "snapshot" || snap.Items == nil || len(snap.Items) != 0 {
		t.Fatalf("移除最后一条任务后，重连应收到空数组快照：%s，%v", raw, err)
	}
}

func TestTaskSessionReadsDuringWriteAndReconnectsWithOriginalCookie(t *testing.T) {
	f := newDownloadFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	db, err := sql.Open("sqlite", f.databasePath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	second, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	exec := func(stmt string) {
		t.Helper()
		if _, err := second.ExecContext(ctx, stmt); err != nil {
			t.Fatal(stmt, err)
		}
	}
	task, err := f.app.Store.CreateTask(ctx, f.user.ID, "test.task", "核对原任务")
	if err != nil {
		t.Fatal(err)
	}
	exec(`BEGIN IMMEDIATE`)
	defer second.ExecContext(context.Background(), `ROLLBACK`)
	exec(`UPDATE panel_tasks SET progress=10 WHERE task_type='test.task'`)
	for _, path := range []string{"/api/v1/tasks?scope=mine&limit=50", "/api/v1/status"} {
		if response := f.get(t, path, f.userSession, http.StatusOK); len(response.Result().Cookies()) != 0 {
			t.Fatal("并发写入不应更换会话 Cookie", response.Result().Cookies())
		}
	}
	exec(`ROLLBACK`)

	srv := httptest.NewServer(f.router)
	defer srv.Close()
	dial := func() *websocket.Conn {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/api/v1/tasks/stream", &websocket.DialOptions{
			Subprotocols: []string{tasksStreamProtocol},
			HTTPHeader:   http.Header{"Origin": {srv.URL}, "Cookie": {sessionCookie + "=" + f.userSession}},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		return conn
	}
	read := func(conn *websocket.Conn) taskStreamFrame {
		t.Helper()
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var frame taskStreamFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatal(err)
		}
		return frame
	}
	conn := dial()
	if snap := read(conn); snap.Type != "snapshot" || len(snap.Items) != 1 || snap.Items[0].Id != task.ID {
		t.Fatal(snap)
	}
	// 可恢复的读取错误不等于会话被撤销；临时移开表，不修改会话内容。
	exec(`ALTER TABLE sessions RENAME TO sessions_fixture`)
	if response := f.get(t, "/api/v1/tasks", f.userSession, http.StatusInternalServerError); len(response.Result().Cookies()) != 0 {
		t.Fatal("读取异常不应清除 Cookie")
	}
	if frame := read(conn); frame.Type != "error" || frame.Code != "sessionUnavailable" {
		t.Fatal(frame)
	}
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatal(err)
	}
	exec(`ALTER TABLE sessions_fixture RENAME TO sessions`)
	if err := f.app.Store.StartTask(ctx, task.ID); err != nil {
		t.Fatal(err)
	}
	conn = dial()
	if snap := read(conn); snap.Type != "snapshot" || len(snap.Items) != 1 || snap.Items[0].Id != task.ID || snap.Items[0].Status != "running" {
		t.Fatal(snap)
	}
	if err := f.app.Store.RevokeSession(f.userSession); err != nil {
		t.Fatal(err)
	}
	if frame := read(conn); frame.Type != "error" || frame.Code != "sessionExpired" {
		t.Fatal(frame)
	}
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal(err)
	}
	if response := f.get(t, "/api/v1/tasks", f.userSession, http.StatusUnauthorized); len(response.Result().Cookies()) != 1 || response.Result().Cookies()[0].MaxAge >= 0 {
		t.Fatal("明确撤销后应清除 Cookie")
	}
}

func TestTaskStreamAcceptsExactPublicOrigin(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.HTTPS = true
	f.app.PublicOrigin = "https://[2001:db8::1]:8443"
	srv := httptest.NewServer(f.router)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/tasks/stream"
	for _, tc := range []struct {
		origin string
		status int
	}{
		{"https://[2001:db8::1]", http.StatusForbidden},
		{"http://[2001:db8::1]:8443", http.StatusForbidden},
		{f.app.PublicOrigin, http.StatusSwitchingProtocols},
	} {
		conn, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			Subprotocols: []string{tasksStreamProtocol},
			HTTPHeader: http.Header{
				"Origin": {tc.origin},
				"Cookie": {sessionCookie + "=" + f.userSession},
			},
		})
		if conn != nil {
			conn.CloseNow()
		}
		if resp == nil || resp.StatusCode != tc.status {
			t.Errorf("来源 %s 的握手状态不符：%v，%v", tc.origin, resp, err)
		}
		if resp != nil && resp.Body != nil {
			resp.Body.Close()
		}
	}
}

func TestForceCancelTaskChecksConfirmationAndOwnership(t *testing.T) {
	f := newDownloadFixture(t)
	create := func(actor store.User) store.Task {
		t.Helper()
		task, err := f.app.Store.CreateTask(t.Context(), actor.ID, "test.task", "待清理任务")
		if err != nil {
			t.Fatal(err)
		}
		return task
	}
	adminTask, own, other := create(f.admin), create(f.user), create(f.user)
	const origin = "http://example.com"
	const confirmed = `{"confirmedBug":true}`
	for _, tc := range []struct {
		id                int64
		session, from, in string
		want              int
	}{
		{own.ID, "", origin, confirmed, 401},
		{own.ID, f.userSession, "https://other.example", confirmed, 403},
		{own.ID, f.userSession, origin, `{}`, 400},
		{own.ID, f.userSession, origin, `{"confirmedBug":false}`, 400},
		{own.ID, f.userSession, origin, `{"confirmedBug":"true"}`, 400},
		{0, f.userSession, origin, confirmed, 400},
		{adminTask.ID, f.userSession, origin, confirmed, 404},
		{own.ID, f.userSession, origin, confirmed, 204},
		{own.ID, f.userSession, origin, confirmed, 404},
		{other.ID, f.adminSession, origin, confirmed, 204},
	} {
		path := fmt.Sprintf("/api/v1/tasks/%d/force-cancel", tc.id)
		request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(tc.in))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Origin", tc.from)
		if tc.session != "" {
			request.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.session})
		}
		response := httptest.NewRecorder()
		f.router.ServeHTTP(response, request)
		if response.Code != tc.want || tc.want == 204 && response.Body.Len() != 0 {
			t.Fatalf("任务 %d：状态=%d，期望=%d，正文=%s", tc.id, response.Code, tc.want, response.Body)
		}
	}
	var page api.TaskPage
	if err := json.Unmarshal(f.get(t, "/api/v1/tasks?scope=all", f.adminSession, 200).Body.Bytes(), &page); err != nil || len(page.Items) != 1 || page.Items[0].Id != adminTask.ID {
		t.Fatal(page, err)
	}
	entries, err := f.app.Audit.List(t.Context(), 0, 0, 100)
	if err != nil || len(entries) != 2 {
		t.Fatalf("应只审计两次成功的移除：%+v，%v", entries, err)
	}
	for i, want := range []struct{ actor, task int64 }{{f.admin.ID, other.ID}, {f.user.ID, own.ID}} {
		entry, err := f.app.Audit.Get(t.Context(), entries[i].ID, want.actor)
		if err != nil || entry.UserID != want.actor || entry.Operation != "forceCancelTask" ||
			entry.TargetID != fmt.Sprint(want.task) || entry.Outcome != "success" || entry.Status != 204 ||
			entry.OperationLabel != "强制取消面板任务：「待清理任务」" {
			t.Fatal(entry, err)
		}
	}
}
