package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

func TestNodeDisplayHostSharesVersionedPortPool(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	first, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	node := Node{ID: "address-node", Name: "节点", DisplayHost: "original.example.test"}
	if err := first.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	initial, _, _, err := first.NodePortPool(ctx, node.ID)
	if err != nil || initial.DisplayHost != node.DisplayHost || initial.TCP == nil || initial.UDP == nil {
		t.Fatal("登记即复用版本化地址存储", initial, err)
	}
	node.DisplayHost = "new.example.test"
	initial.TCP = []ports.Range{{Start: 40100, End: 40102}}
	gate, err := testWritePool(t, first).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Rollback()
	ready := make(chan struct{}, 2)
	accessDone, poolDone := make(chan error, 1), make(chan error, 1)
	go func() {
		ready <- struct{}{}
		accessDone <- first.UpdateNodeAccess(ctx, node, true)
	}()
	go func() {
		ready <- struct{}{}
		_, _, _, err := second.SetPortPool(ctx, node.ID, initial)
		poolDone <- err
	}()
	<-ready
	<-ready
	if err := gate.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-accessDone; err != nil {
		t.Fatal(err)
	}
	poolErr := <-poolDone
	if poolErr != nil && !errors.Is(poolErr, ports.ErrConflict) {
		t.Fatal(poolErr)
	}
	got, err := first.Node(ctx, node.ID)
	if err != nil || got.DisplayHost != node.DisplayHost {
		t.Fatal("旧端口池写入覆盖了对外地址", got, err)
	}
	pool, _, _, err := second.NodePortPool(ctx, node.ID)
	if err != nil || pool.DisplayHost != node.DisplayHost || poolErr == nil && len(pool.TCP) != 1 {
		t.Fatal("并发保存丢失已确认的端口范围或地址", pool, err)
	}
	node.DisplayHost = ""
	if err := first.UpdateNode(ctx, node); err != nil {
		t.Fatal(err)
	}
	if got, err = first.Node(ctx, node.ID); err != nil || got.DisplayHost == "" {
		t.Fatal("省略地址时应保留原值", got, err)
	}
	if err := first.UpdateNodeAccess(ctx, node, true); err != nil {
		t.Fatal(err)
	}
	if got, err = first.Node(ctx, node.ID); err != nil || got.DisplayHost != "" {
		t.Fatal("明确传空字符串时清除地址", got, err)
	}
}
