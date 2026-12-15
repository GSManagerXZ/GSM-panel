package instances

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type accessWire struct {
	Gateway
	snapshot instancewire.Snapshot
	node     string
}

func (w *accessWire) Get(_ context.Context, node, _, _ string) (instancewire.Snapshot, error) {
	w.node = node
	return w.snapshot, nil
}
func TestStreamEndsAtEarlierSessionOrAssignment(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	const pass = "stream-test-password-1"
	if _, err = db.CreateUser("player", pass, "user"); err != nil {
		t.Fatal(err)
	}
	u, token, err := db.Login("player", pass, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := db.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	until, err := db.InstanceSessionUntil(ctx, sid, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.AddNode(ctx, store.Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	s := New(db, nil, nil, nil)
	actor := Actor{User: u, SessionID: sid, Recheck: func() error { _, err := db.Session(token); return err }}
	later := until.Add(time.Hour)
	r := Record{ID: "i", NodeID: "node", Provider: "process.native", RemoteID: "r", MemberIDs: []int64{u.ID}, ExpiresAt: &later}
	for _, offset := range []time.Duration{time.Hour, -time.Minute} {
		end := until.Add(offset)
		r.ExpiresAt = &end
		if err = s.put(ctx, r); err != nil {
			t.Fatal(err)
		}
		want := until
		if end.Before(want) {
			want = end
		}
		exp, e := s.StreamExpiry(ctx, actor, "i")
		if e != nil || exp == nil || !exp.Equal(want) {
			t.Fatalf("应以较早截止时刻为准: %v %v", exp, e)
		}
	}
	if err = db.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	if _, err = s.StreamExpiry(ctx, actor, "i"); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatal("注销立即撤销流", err)
	}
}
func TestStreamMembershipExpiryAndBoundRun(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	end := now.Add(time.Second)
	if err = db.AddNode(ctx, store.Node{ID: "node", Name: "节点"}, now); err != nil {
		t.Fatal(err)
	}
	w := &accessWire{snapshot: instancewire.Snapshot{ID: "uuid", State: "running", RunID: "r1", RunMode: "pty", Terminal: true}}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return now }
	r := Record{ID: "p", NodeID: "node", RemoteID: "uuid", Provider: "process.native", RunID: "old", RunMode: "native", MemberIDs: []int64{1, 2}, ExpiresAt: &end}
	if err = s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	a := Actor{User: store.User{ID: 1, Role: "user"}, Recheck: func() error { return nil }}
	b := a
	b.User.ID = 2
	c := a
	c.User.ID = 3
	target, err := s.StreamTarget(ctx, a, "p", "r1", "terminal")
	if err != nil || target.RemoteID != "uuid" || target.RunID != "r1" || target.TerminalReadOnly {
		t.Fatal("应使用已核实的运行而非旧观测", target, err)
	}
	if _, err = s.StreamTarget(ctx, a, "p", "r1", "resources"); !errors.Is(err, ErrConflict) {
		t.Fatal("PTY 不采样", err)
	}
	if _, err = s.StreamTarget(ctx, a, "p", "old", "terminal"); !errors.Is(err, ErrConflict) {
		t.Fatal("不能接回旧代次", err)
	}
	w.snapshot.Terminal = false
	for _, state := range []string{"stopping", "stopped", "exited"} {
		w.snapshot.State = state
		readOnly, err := s.StreamTarget(ctx, a, "p", "r1", "terminal")
		if err != nil || !readOnly.TerminalReadOnly || readOnly.NodeID != "node" || readOnly.RemoteID != "uuid" || readOnly.RunID != "r1" {
			t.Fatalf("%s：允许按原节点和代次回放，但不能控制：%v %v", state, readOnly, err)
		}
		if _, err := s.StreamTarget(ctx, a, "p", "old", "terminal"); !errors.Is(err, ErrConflict) {
			t.Fatalf("%s：不同运行代次不得进入只读收尾：%v", state, err)
		}
		if _, err := s.StreamTarget(ctx, c, "p", "r1", "terminal"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s：未授权用户不得接收只读终端：%v", state, err)
		}
	}
	if err = db.AddNode(ctx, store.Node{ID: "other", Name: "另一节点"}, now); err != nil {
		t.Fatal(err)
	}
	other := r
	other.ID, other.NodeID = "other-instance", "other"
	if err = s.put(ctx, other); err != nil {
		t.Fatal(err)
	}
	if target, err := s.StreamTarget(ctx, a, "other-instance", "r1", "terminal"); err != nil || target.NodeID != "other" || w.node != "other" || !target.TerminalReadOnly {
		t.Fatalf("多节点中相同远端编号仍须单独绑定登记节点：%v %v", target, err)
	}
	if err = s.CheckAccess(ctx, c, "p"); !errors.Is(err, ErrNotFound) {
		t.Fatal("其他用户不能访问", err)
	}
	watch := s.Changes()
	r.MemberIDs = []int64{2}
	if err = s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	s.NotifyAccessChange()
	select {
	case <-watch:
	default:
		t.Fatal("撤权未唤醒订阅")
	}
	if err = s.CheckAccess(ctx, a, "p"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err = s.CheckAccess(ctx, b, "p"); err != nil {
		t.Fatal("撤权不能影响其他受配用户", err)
	}
	if err = db.SetNodeMaintenance(ctx, "node", true); err != nil {
		t.Fatal(err)
	}
	if err = s.CheckAccess(ctx, b, "p"); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatal(err)
	}
	if err = db.SetNodeMaintenance(ctx, "node", false); err != nil {
		t.Fatal(err)
	}
	now = end
	if err = s.CheckAccess(ctx, b, "p"); !errors.Is(err, ErrNotFound) {
		t.Fatal("到点即禁止", err)
	}
	a.User.Role = "admin"
	if exp, err := s.StreamExpiry(ctx, a, "p"); err != nil || exp != nil {
		t.Fatal("管理员可处理到期实例", err)
	}
	a.Recheck = func() error { return store.ErrSessionNotFound }
	if err = s.CheckAccess(ctx, a, "p"); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatal("失效管理员会话应立即拒绝", err)
	}
}
