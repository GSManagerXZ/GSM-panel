package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestEnvironmentTaskProjectionRejectsStaleConcurrentWriter(t *testing.T) {
	ctx := t.Context()
	p := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := a.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := a.AddNode(ctx, Node{ID: "node-1"}, now); err != nil {
		t.Fatal(err)
	}
	n, err := a.Node(ctx, "node-1")
	if err != nil {
		t.Fatal(err)
	}
	op := EnvironmentOperation{ID: "operation-1", NodeID: n.ID, Registration: n.Registration, OwnerID: 1, Target: "java:azul:21:ga", Revision: 1, Data: []byte(`{"phase":"pending"}`)}
	if err := a.ClaimEnvironment(ctx, op, now); err != nil {
		t.Fatal(err)
	}
	update := ExternalTaskUpdate{ExternalKey: "environment:" + op.ID, OwnerID: op.OwnerID, TaskType: "environment.java", Title: "安装 JDK", Status: "queued", Message: "等待"}
	if err := a.SyncEnvironmentTask(ctx, op, update); err != nil {
		t.Fatal(err)
	}
	// 后台已经读到旧回执时，另一连接持有真正的 SQLite 写锁并写入新终态。
	tx, err := testWritePool(t, b).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE panel_environment_ops SET data=?,terminal=1,revision=2 WHERE id=?`, []byte(`{"phase":"succeeded"}`), op.ID); err != nil {
		t.Fatal(err)
	}
	entered, done := make(chan struct{}), make(chan error, 1)
	go func() { close(entered); done <- a.SyncEnvironmentTask(ctx, op, update) }()
	<-entered
	select {
	case err := <-done:
		t.Fatalf("另一连接持有写锁，旧卡片同步不应结束: %v", err)
	default:
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrEnvironmentClaim) {
		t.Fatalf("旧回执污染卡片: %v", err)
	}
	current, err := b.EnvironmentOperation(ctx, op.ID)
	if err != nil || !current.Terminal || string(current.Data) != `{"phase":"succeeded"}` {
		t.Fatal(current, err)
	}
	update.Status, update.Message = "succeeded", "节点完成"
	if err := a.SyncEnvironmentTask(ctx, current, update); err != nil {
		t.Fatal(err)
	}
	cards, err := a.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Status != "succeeded" || cards[0].Progress != 100 {
		t.Fatal(cards, err)
	}
}
