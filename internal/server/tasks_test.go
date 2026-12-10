package server

import (
	"context"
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
}
