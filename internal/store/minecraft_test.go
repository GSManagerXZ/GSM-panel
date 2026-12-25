package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

func TestMinecraftPortReservationInterleavesWithOrdinaryInstance(t *testing.T) {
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
	if err := a.AddNode(ctx, Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	target := PortTarget{Node: "node", ID: "mc-instance", Name: "Minecraft", Remote: "mc-remote", Provider: "process.docker"}
	other := PortTarget{Node: target.Node, ID: "other"}
	row := SteamRow{ID: "deploy", NodeID: target.Node, InstanceID: target.ID, DirectoryKey: "/servers/mc", Status: "pending", Revision: 1, OwnerID: 1}
	wanted := []ports.Assignment{{Port: 25565, Protocols: []string{"tcp"}}}
	inside, release := make(chan struct{}), make(chan struct{})
	mcDone := make(chan error, 1)
	go func() {
		mcDone <- a.ReserveSteamPorts(ctx, &row, target, func(PortSnapshot) ([]byte, []ports.Assignment, error) {
			close(inside)
			<-release
			return []byte(`{"action":"minecraftInstall"}`), wanted, nil
		})
	}()
	<-inside
	reserveOther := func() error {
		return b.ReserveCatalogOperation(ctx, other, "other-op", 1, "", func(snapshot PortSnapshot) ([]byte, []ports.Assignment, error) {
			if snapshot.Blocked(other)[25565] {
				return nil, nil, ports.Conflict("原预留占用")
			}
			return []byte(`{}`), wanted, nil
		})
	}
	entered, done := make(chan struct{}), make(chan error, 1)
	go func() { close(entered); done <- reserveOther() }()
	<-entered
	select {
	case err := <-done:
		close(release)
		if mcErr := <-mcDone; mcErr != nil {
			t.Fatal(mcErr)
		}
		t.Fatal("实例创建不能越过正在写入的部署事务", err)
	default:
		close(release)
	}
	if err := <-mcDone; err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ports.ErrConflict) {
		t.Fatal("并发操作未观察到 Minecraft 预留", err)
	}
	row.Status = "needsReview"
	if ok, err := a.UpdateSteamOperation(ctx, row); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if err := reserveOther(); !errors.Is(err, ports.ErrConflict) {
		t.Fatal("未知回执不能释放预留", err)
	}
	row.Status = "failed"
	if ok, err := a.UpdateSteamOperation(ctx, row); err != nil || ok {
		t.Fatal("过期回执不能释放预留", ok, err)
	}
	row.Revision++
	if ok, err := a.UpdateSteamOperation(ctx, row); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if err := reserveOther(); err != nil {
		t.Fatal("确定失败后应释放预留", err)
	}
}

func TestMinecraftDeploymentClaimAndTaskProjectionAcrossConnections(t *testing.T) {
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
	if err := a.CreateAdmin("admin", "minecraft-test-long"); err != nil {
		t.Fatal(err)
	}
	for _, node := range []string{"one", "two"} {
		if err := a.AddNode(ctx, Node{ID: node}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	current, err := a.Node(ctx, "one")
	if err != nil {
		t.Fatal(err)
	}
	row := SteamRow{ID: "minecraft", NodeID: current.ID, InstanceID: "future-instance", DirectoryKey: "/servers/mc", Status: "pending", OwnerID: 1, Revision: 1, Registration: current.Registration, Data: []byte(`{"phase":"pending","action":"minecraftInstall"}`)}
	stale := row
	stale.ID, stale.Registration = "old-registration", "does-not-match"
	if err := a.InsertSteamOperation(ctx, stale, nil, ""); !errors.Is(err, ErrDeploymentNodeChanged) {
		t.Fatal("旧登记认领了新节点", err)
	}
	steam := SteamRow{ID: "steam", NodeID: row.NodeID, DirectoryKey: row.DirectoryKey + "/child", Status: "pending", OwnerID: 1, Revision: 1, Data: []byte(`{"phase":"pending","action":"install"}`)}
	// 两个独立数据库连接竞争同节点祖孙目录，先提交的一方决定结果。
	tx, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO panel_steam_operations (`+steamFields+`) VALUES (?,?,?,?,?,?,1,?)`, row.ID, row.NodeID, row.OwnerID, row.InstanceID, row.DirectoryKey, row.Status, row.Data); err != nil {
		t.Fatal(err)
	}
	entered, done := make(chan struct{}), make(chan error, 1)
	go func() { close(entered); done <- b.InsertSteamOperation(ctx, steam, nil, "") }()
	<-entered
	select {
	case err := <-done:
		t.Fatal("另一个连接持有 SQLite 写锁时不应抢先认领", err)
	default:
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrSteamBusy) {
		t.Fatal("同节点部署目录竞争未被判定为冲突", err)
	}
	steam.NodeID = "two"
	if err := b.InsertSteamOperation(ctx, steam, nil, ""); err != nil {
		t.Fatal("同名目录在另一节点应独立", err)
	}
	if got, err := a.SteamCreating(ctx, row.NodeID, row.InstanceID); err != nil || !got {
		t.Fatal("待登记的 Minecraft 实例不能当作外部实例导入", got, err)
	}
	oldUpdate := ExternalTaskUpdate{ExternalKey: "minecraft:" + row.ID, TaskType: "minecraft.install", OwnerID: row.OwnerID, Title: "部署 Minecraft Java", Status: "queued"}
	if err := a.SyncSteamTask(ctx, row, oldUpdate); err != nil {
		t.Fatal(err)
	}
	final := row
	final.Data = []byte(`{"phase":"succeeded","action":"minecraftInstall"}`)
	final.Status = "succeeded"
	if ok, err := b.UpdateSteamOperation(ctx, final); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if err := a.SyncSteamTask(ctx, row, oldUpdate); !errors.Is(err, ErrSteamBusy) {
		t.Fatal("旧卡片回执覆盖了新终态", err)
	}
	final.Revision++
	oldUpdate.Status = "succeeded"
	if err := a.SyncSteamTask(ctx, final, oldUpdate); err != nil {
		t.Fatal(err)
	}
	cards, err := b.ListTasks(ctx, 1, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Status != "succeeded" {
		t.Fatal(cards, err)
	}
}
