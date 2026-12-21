package nodes

import (
	"context"
	"errors"
	"net"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
)

func TestFileAccessReusesOnlyOneVerifiedConnection(t *testing.T) {
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	m := &mockNode{}
	const id, token = "node-a", "fixture-token"
	m.id.Store(id)
	m.token.Store(token)
	gs := grpc.NewServer()
	pb.RegisterNodeServiceServer(gs, m)
	pb.RegisterPluginManagementServiceServer(gs, m)
	go gs.Serve(ln)
	t.Cleanup(gs.Stop)
	s := New(db)
	t.Cleanup(func() { s.state(id).close() })
	n := store.Node{ID: id, Name: "文件节点", Endpoint: "http://" + ln.Addr().String(), Token: token}
	if err := db.AddNode(ctx, n, time.Now().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	var first *agentclient.Client
	step := func(call context.Context, target string) error {
		return s.Access(call, target, func(_ store.Node, c *agentclient.Client) error {
			if first == nil {
				first = c
			} else if c != first {
				t.Fatal("一次操作不应换连接")
			}
			return nil
		})
	}
	for range 4 {
		if err := step(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if m.identityCalls.Load() != 4 {
		t.Fatal("未作用域化的相邻请求仍须各自核对", m.identityCalls.Load())
	}
	before, err := db.Node(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	scoped, check := WithFileAccess(ctx)
	for range 4 {
		if err := step(scoped, id); err != nil {
			t.Fatal(err)
		}
	}
	if err := check(); err != nil || m.identityCalls.Load() != 5 {
		t.Fatal("四步文件工作只应增加一次身份查询", m.identityCalls.Load(), err)
	}
	after, err := db.Node(ctx, id)
	if err != nil || before.LastSeenAt == nil || after.LastSeenAt == nil || !before.LastSeenAt.Equal(*after.LastSeenAt) {
		t.Fatal("短时间内的身份核对不应反复写入最近在线时间", err)
	}
	if err := step(scoped, "node-b"); !errors.Is(err, ErrIdentity) {
		t.Fatal("不得跨节点复用", err)
	}
	// 在同一次操作的两步之间，另一请求开启维护，随后恢复并建立新连接。
	maintenance := make(chan error, 1)
	go func() {
		_, err := s.SetMaintenance(ctx, id, true, func() error { return nil })
		maintenance <- err
	}()
	if err := <-maintenance; err != nil {
		t.Fatal(err)
	}
	if err := check(); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatal("不得交付维护前的结果", err)
	}
	if _, err := s.SetMaintenance(ctx, id, false, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := step(scoped, id); !errors.Is(err, ErrIdentity) {
		t.Fatal("旧操作不得跨连接续发", err)
	}
	newScope, _ := WithFileAccess(ctx)
	first = nil
	if err := step(newScope, id); err != nil {
		t.Fatal("新的操作必须仍可核对并执行", err)
	}
}
