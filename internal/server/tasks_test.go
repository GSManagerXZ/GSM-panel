package server

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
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
