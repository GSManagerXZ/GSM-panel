package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestMinecraftModClaimAndMirrorAcrossConnections(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := a.CreateAdmin("admin", "minecraft-panel-fixture"); err != nil {
		t.Fatal(err)
	}
	if err := a.AddNode(ctx, Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	node, err := a.Node(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	if err := a.SaveInstance(ctx, "instance", node.ID, "process.native", "remote", []byte(`{"Version":1,"Deleting":false}`)); err != nil {
		t.Fatal(err)
	}
	row := MinecraftModRow{ID: "original", InstanceID: "instance", NodeID: node.ID, Registration: node.Registration,
		OwnerID: 1, Revision: 1, Status: "queued", Data: []byte(`{"status":"queued"}`)}
	duplicate := row
	duplicate.ID = "different-request"
	tx, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO panel_minecraft_mod_operations (`+minecraftModFields+`) VALUES(?,?,?,?,?,?,1,?)`,
		row.ID, row.NodeID, row.Registration, row.InstanceID, row.OwnerID, row.Status, row.Data); err != nil {
		t.Fatal(err)
	}
	started, done := make(chan struct{}), make(chan error, 1)
	go func() { close(started); done <- b.ClaimMinecraftMod(ctx, duplicate, "process.native", "remote", 1) }()
	<-started
	select {
	case err := <-done:
		t.Fatal("另一写连接不应先于占用事务结束", err)
	default:
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrMinecraftModConflict) {
		t.Fatal("同实例的新请求抢占了原安装", err)
	}
	card := ExternalTaskUpdate{ExternalKey: "minecraft-mod:original", OwnerID: 1, TaskType: "minecraft.mod.install", Title: "安装 Minecraft 模组", Status: "queued"}
	if err := a.SyncMinecraftModTask(ctx, row, card); err != nil {
		t.Fatal(err)
	}
	final := row
	final.Status, final.Data = "installed", []byte(`{"status":"installed"}`)
	if err := b.UpdateMinecraftMod(ctx, final); err != nil {
		t.Fatal(err)
	}
	if err := a.SyncMinecraftModTask(ctx, row, card); !errors.Is(err, ErrMinecraftModConflict) {
		t.Fatal("迟到的镜像覆盖了原操作终态", err)
	}
	final.Revision++
	card.Status = "succeeded"
	for range 2 {
		if err := a.SyncMinecraftModTask(ctx, final, card); err != nil {
			t.Fatal(err)
		}
	}
	got, err := b.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(got) != 1 || got[0].Status != "succeeded" {
		t.Fatal(got, err)
	}
	if err := a.UpdateInstance(ctx, "instance", node.ID, "process.native", "remote", []byte(`{"Version":2}`)); err != nil {
		t.Fatal(err)
	}
	if err := b.ClaimMinecraftMod(ctx, duplicate, "process.native", "remote", 1); !errors.Is(err, ErrMinecraftModConflict) {
		t.Fatal("编辑后不能用旧实例版本认领", err)
	}
	if err := b.ClaimMinecraftMod(ctx, duplicate, "process.native", "remote", 2); err != nil {
		t.Fatal("已核实终态后应允许版本匹配的新操作", err)
	}
}
