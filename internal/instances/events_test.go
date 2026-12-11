package instances

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type eventsWire struct {
	Gateway
	caps instancewire.Caps
	call func(action, key string, input map[string]any) (map[string]any, error)
}

func (w *eventsWire) Capabilities(context.Context, string) (instancewire.Caps, error) { return w.caps, nil }
func (w *eventsWire) Call(_ context.Context, _, _, action, key string, in map[string]any) (map[string]any, error) {
	return w.call(action, key, in)
}

func eventsCaps(events bool) instancewire.Caps {
	return instancewire.Caps{ByMode: map[string]instancewire.ModeCaps{
		"native": {Events: events}, "pty": {}, "docker": {}}}
}

func eventsReply(remote string) map[string]any {
	return map[string]any{"instanceId": remote, "events": map[string]any{
		"crashRestart": map[string]any{"enabled": true, "condition": "on_failure", "delaySeconds": float64(3),
			"maxRetries": float64(3), "stableWindowSeconds": float64(60)},
		"autoStart": map[string]any{"enabled": false, "delaySeconds": float64(0)},
	}, "eventState": map[string]any{"crashRetries": float64(0), "circuitOpen": false,
		"circuitReason": nil, "pendingRestartAtMs": nil, "lastEvent": nil}}
}

func newEvents(t *testing.T, events bool) (*Service, *eventsWire, Record, Actor, Actor, Actor) {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	now := time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC)
	if err = db.AddNode(t.Context(), store.Node{ID: "node", Name: "节点"}, now); err != nil {
		t.Fatal(err)
	}
	if _, err = db.CreateUser("player", "events-test-password", "user"); err != nil {
		t.Fatal(err)
	}
	member, _, err := db.Login("player", "events-test-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.CreateUser("other", "events-test-password", "user"); err != nil {
		t.Fatal(err)
	}
	outsider, _, err := db.Login("other", "events-test-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	r := Record{ID: "instance", NodeID: "node", NodeName: "节点", RemoteID: operationID(),
		Provider: instancewire.Native, Name: "实例", Version: 1, Mode: "native", MemberIDs: []int64{member.ID}}
	w := &eventsWire{caps: eventsCaps(events)}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return now }
	if err = s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	recheck := func() error { return nil }
	admin := Actor{User: store.User{ID: 1, Role: "admin", Username: "admin"}, Recheck: recheck}
	user := Actor{User: member, Recheck: recheck}
	other := Actor{User: outsider, Recheck: recheck}
	return s, w, r, admin, user, other
}

func TestInstanceEventsGetPermissions(t *testing.T) {
	s, w, r, admin, member, other := newEvents(t, true)
	ctx := t.Context()
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action != "instance.events.get" || in["instanceId"] != r.RemoteID || key == "" {
			t.Fatal(action, in)
		}
		return eventsReply(r.RemoteID), nil
	}
	view, err := s.GetEvents(ctx, admin, r.ID)
	if err != nil || !view.Supported || view.InstanceID != r.ID || view.Version != 1 ||
		!view.Events.CrashRestart.Enabled || view.Events.CrashRestart.Condition != "on_failure" || view.EventState.LastEvent != nil {
		t.Fatal(view, err)
	}
	if view, err = s.GetEvents(ctx, member, r.ID); err != nil || !view.Supported {
		t.Fatal("有效受配用户应可读", view, err)
	}
	if _, err = s.GetEvents(ctx, other, r.ID); err != ErrNotFound {
		t.Fatal("未受配用户应不可见", err)
	}
	// 已到期普通用户不可读。
	past := s.now().Add(-time.Minute)
	r.ExpiresAt = &past
	if err = s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err = s.GetEvents(ctx, member, r.ID); err != ErrNotFound {
		t.Fatal("已到期受配用户应不可见", err)
	}
	if view, err = s.GetEvents(ctx, admin, r.ID); err != nil || !view.Supported {
		t.Fatal("管理员可处理到期实例", view, err)
	}
}

func TestInstanceEventsSaveLifecycle(t *testing.T) {
	s, w, r, admin, member, other := newEvents(t, true)
	ctx := t.Context()
	var saved map[string]any
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action != "instance.events.save" || in["instanceId"] != r.RemoteID || in["resetCircuit"] != false {
			t.Fatal(action, in)
		}
		saved = in
		return eventsReply(r.RemoteID), nil
	}
	in := EventsInput{Version: 1, Events: EventPolicy{CrashRestart: CrashRestartPolicy{
		Enabled: true, Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}}}
	view, err := s.SaveEvents(ctx, member, r.ID, in)
	if err != nil || view.Version != 2 || !view.Supported || !view.Events.CrashRestart.Enabled {
		t.Fatal("受配用户应可保存", view, err)
	}
	if saved == nil || saved["events"] == nil {
		t.Fatal("未按契约提交 events 字段", saved)
	}
	after, err := s.load(ctx, r.ID)
	if err != nil || after.Version != 2 {
		t.Fatal("保存后应递增面板版本", after.Version, err)
	}
	if _, err = s.SaveEvents(ctx, member, r.ID, EventsInput{Version: 1, Events: in.Events}); err != ErrConflict {
		t.Fatal("版本不匹配应拒绝", err)
	}
	after.Deleting = true
	if err = s.update(ctx, after); err != nil {
		t.Fatal(err)
	}
	if _, err = s.SaveEvents(ctx, admin, r.ID, EventsInput{Version: 2, Events: in.Events}); err != ErrConflict {
		t.Fatal("删除中应拒绝", err)
	}
	after.Deleting = false
	if err = s.update(ctx, after); err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string]EventPolicy{
		"condition":   {CrashRestart: CrashRestartPolicy{Condition: "always?", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}},
		"delay":       {CrashRestart: CrashRestartPolicy{Condition: "on_failure", DelaySeconds: 0, MaxRetries: 3, StableWindowSeconds: 60}},
		"retries":     {CrashRestart: CrashRestartPolicy{Condition: "on_failure", DelaySeconds: 3, MaxRetries: 21, StableWindowSeconds: 60}},
		"window":      {CrashRestart: CrashRestartPolicy{Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 9}},
		"autoStart":   {CrashRestart: CrashRestartPolicy{Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}, AutoStart: AutoStartPolicy{DelaySeconds: 301}},
		"condition空": {CrashRestart: CrashRestartPolicy{Enabled: true, DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}},
	} {
		if _, err = s.SaveEvents(ctx, admin, r.ID, EventsInput{Version: 2, Events: bad}); err == nil || !strings.Contains(err.Error(), ErrInvalid.Error()) {
			t.Fatal(name, err)
		}
	}
	if _, err = s.SaveEvents(ctx, other, r.ID, EventsInput{Version: 2, Events: in.Events}); err != ErrNotFound {
		t.Fatal("未受配用户不可保存", err)
	}
}

func TestInstanceEventsExpiredAndUnsupported(t *testing.T) {
	s, _, r, admin, _, _ := newEvents(t, false)
	ctx := t.Context()
	end := s.now().Add(-time.Minute)
	r.ExpiresAt = &end
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	on := EventPolicy{CrashRestart: CrashRestartPolicy{Enabled: true, Condition: "on_failure",
		DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}, AutoStart: AutoStartPolicy{Enabled: true}}
	if _, err := s.SaveEvents(ctx, admin, r.ID, EventsInput{Version: 1, Events: on}); err == nil ||
		!strings.Contains(err.Error(), "已到期") {
		t.Fatal("到期开启应拒绝", err)
	}
	off := EventPolicy{CrashRestart: CrashRestartPolicy{Condition: "on_failure",
		DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}}
	if _, err := s.SaveEvents(ctx, admin, r.ID, EventsInput{Version: 1, Events: off}); err == nil ||
		!strings.Contains(err.Error(), "不支持事件管理") {
		t.Fatal("旧节点保存应拒绝", err)
	}
	view, err := s.GetEvents(ctx, admin, r.ID)
	if err != nil || view.Supported || view.UnsupportedReason == "" || view.Version != 1 {
		t.Fatal("旧节点读取应返回 supported=false 及原因", view, err)
	}
}

func TestInstanceEventsAuditOnlyOnWrite(t *testing.T) {
	s, w, r, _, member, _ := newEvents(t, true)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		return eventsReply(r.RemoteID), nil
	}
	if _, err = s.GetEvents(ctx, member, r.ID); err != nil {
		t.Fatal(err)
	}
	in := EventsInput{Version: 1, Events: EventPolicy{CrashRestart: CrashRestartPolicy{
		Enabled: true, Condition: "on_failure", DelaySeconds: 3, MaxRetries: 3, StableWindowSeconds: 60}}}
	if _, err = s.SaveEvents(ctx, member, r.ID, in); err != nil {
		t.Fatal(err)
	}
	entries, err := history.List(ctx, 0, 0, 10)
	if err != nil || len(entries) != 1 {
		t.Fatalf("GET 不应审计，PUT 应恰好一条：%+v %v", entries, err)
	}
	if entries[0].Operation != "updateInstanceEvents" || entries[0].Outcome != "succeeded" ||
		!strings.Contains(entries[0].OperationLabel, r.Name) || entries[0].UserID != member.User.ID {
		t.Fatalf("审计记录不符：%+v", entries[0])
	}
	detail, err := history.Get(ctx, entries[0].ID, member.User.ID)
	if err != nil || detail.TargetID != r.ID {
		t.Fatalf("详情应包含目标实例：%+v %v", detail, err)
	}
}

func TestExpiryDisablesEventsWithoutBlockingStop(t *testing.T) {
	for name, failEvents := range map[string]bool{"关闭成功": false, "关闭失败": true} {
		t.Run(name, func(t *testing.T) {
			db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			now := time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC)
			if err = db.AddNode(t.Context(), store.Node{ID: "node", Name: "节点"}, now); err != nil {
				t.Fatal(err)
			}
			r := Record{ID: "instance", NodeID: "node", NodeName: "节点", RemoteID: operationID(),
				Provider: instancewire.Native, Name: "实例", Version: 1, Mode: "native"}
			w := &eventsWire{caps: eventsCaps(true), call: func(action, key string, in map[string]any) (map[string]any, error) {
				if action != "instance.events.save" || in["instanceId"] != r.RemoteID {
					t.Fatal(action, in)
				}
				events := in["events"].(map[string]any)
				if events["crashRestart"].(map[string]any)["enabled"] != false || events["autoStart"].(map[string]any)["enabled"] != false {
					t.Fatal(in)
				}
				if failEvents {
					return nil, context.DeadlineExceeded
				}
				return eventsReply(r.RemoteID), nil
			}}
			s := New(db, w, nil, nil)
			clock := now
			s.now = func() time.Time { return clock }
			if err = s.put(t.Context(), r); err != nil {
				t.Fatal(err)
			}
			end := now.Add(time.Second)
			r.ExpiresAt = &end
			if err = s.put(t.Context(), r); err != nil {
				t.Fatal(err)
			}
			clock = end
			if err = s.scheduleExpiry(t.Context(), r.ID); err != nil {
				t.Fatal(err)
			}
			ops, err := s.operations(t.Context(), r.ID, true)
			if err != nil || len(ops) != 1 || ops[0].Action != "expire" || len(ops[0].Steps) != 1 {
				t.Fatalf("关闭事件不得阻塞到期停机意图：%+v %v", ops, err)
			}
		})
	}
}
