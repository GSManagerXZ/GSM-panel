package store

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestTunnelClaimsAndReceiptsUseOneCommit(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	a, e := Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer a.Close()
	b, e := Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if e = a.AddNode(ctx, Node{ID: "original-node", Name: "原节点"}, time.Now()); e != nil {
		t.Fatal(e)
	}
	n, e := a.Node(ctx, "original-node")
	if e != nil {
		t.Fatal(e)
	}
	newOp := func(id string) TunnelOperation {
		return TunnelOperation{ID: id, NodeID: n.ID, Registration: n.Registration, InstanceID: "instance", OwnerID: 1, Fingerprint: id, Data: []byte("pending")}
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	inserted := [2]bool{}
	errs := [2]error{}
	for i, s := range []*Store{a, b} {
		wg.Go(func() {
			<-start
			inserted[i], errs[i] = s.BeginTunnelOperation(ctx, newOp("create"), []TunnelBinding{{ID: "proxy", Data: []byte(`{}`)}}, "", false)
		})
	}
	close(start)
	wg.Wait()
	if errs[0] != nil || errs[1] != nil || inserted[0] == inserted[1] {
		t.Fatalf("同一请求必须只有一个提交方：%v %v", inserted, errs)
	}
	r, e := a.TunnelOperation(ctx, "create")
	if e != nil {
		t.Fatal(e)
	}
	if ok, e := b.BeginTunnelOperation(ctx, newOp("close-while-pending"), nil, "proxy", false); ok || !errors.Is(e, ErrTunnelConflict) {
		t.Fatalf("在途锁未生效：%v %v", ok, e)
	}
	if ok, e := a.SaveTunnelOperation(ctx, r, []byte("running"), false, nil); !ok || e != nil {
		t.Fatalf("保存新回执：%v %v", ok, e)
	}
	if ok, e := b.SaveTunnelOperation(ctx, r, []byte("obsolete"), true, []TunnelBindingChange{{ID: "proxy", Remove: true}}); ok || e != nil {
		t.Fatalf("过期回执不应改表：%v %v", ok, e)
	}
	if v, e := b.TunnelBinding(ctx, "proxy"); e != nil || !v.Guarded || v.LockOp != "create" {
		t.Fatalf("旧写入破坏绑定：%+v %v", v, e)
	}
	r, e = b.TunnelOperation(ctx, "create")
	if e != nil {
		t.Fatal(e)
	}
	if ok, e := b.SaveTunnelOperation(ctx, r, []byte("succeeded"), true, []TunnelBindingChange{{ID: "proxy", Guarded: true}}); !ok || e != nil {
		t.Fatalf("完成新回执：%v %v", ok, e)
	}
	if ok, e := a.BeginTunnelOperation(ctx, newOp("close"), nil, "proxy", false); !ok || e != nil {
		t.Fatalf("结束后未释放原操作锁：%v %v", ok, e)
	}
}

func TestTunnelPublicHostRequiresOriginalRegistrationAndRevision(t *testing.T) {
	s, e := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	ctx := t.Context()
	n := Node{ID: "test-node", Registration: "accepted-registration"}
	if e = s.RememberTunnelHost(ctx, n, "frp", "target-id", "accepted-revision", "2001:db8::5"); e != nil {
		t.Fatal(e)
	}
	for _, caseInfo := range []struct{ reg, rev, want string }{{n.Registration, "accepted-revision", "2001:db8::5"}, {n.Registration, "new-revision", ""}, {"new-registration", "accepted-revision", ""}} {
		if h, e := s.TunnelPublicHost(ctx, n.ID, caseInfo.reg, "frp", "target-id", caseInfo.rev); e != nil || h != caseInfo.want {
			t.Fatalf("公开地址必须关联原登记和修订：%q %v", h, e)
		}
	}
}
