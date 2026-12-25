package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestPanelNodeModeLifecycle(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	check := func(want PanelNodeMode) {
		t.Helper()
		if got, err := db.PanelNodeMode(ctx); err != nil || got != want {
			t.Fatalf("模式快照 %+v，预期 %+v，错误 %v", got, want, err)
		}
	}
	check(PanelNodeMode{Mode: MultiNode})
	if _, _, err := db.SetPanelNodeMode(ctx, SingleNode); !errors.Is(err, ErrSingleNodeCount) {
		t.Fatal(err)
	}
	local := Node{ID: "local", Name: "安装器登记"}
	if switched, err := db.RegisterNode(ctx, local, time.Now(), true); err != nil || switched {
		t.Fatal(switched, err)
	}
	local.Name = "管理员修改名称"
	if err := db.UpdateNode(ctx, local); err != nil {
		t.Fatal(err)
	}
	if err := db.SetNodeMaintenance(ctx, local.ID, true); err != nil {
		t.Fatal(err)
	}
	check(PanelNodeMode{Mode: SingleNode, NodeCount: 1, SingleNodeID: local.ID, LocalNodeID: local.ID})
	if switched, err := db.RegisterNode(ctx, Node{ID: "remote"}, time.Now(), false); err != nil || !switched {
		t.Fatal(switched, err)
	}
	check(PanelNodeMode{Mode: MultiNode, NodeCount: 2, LocalNodeID: local.ID})
	if _, _, err := db.SetPanelNodeMode(ctx, SingleNode); !errors.Is(err, ErrSingleNodeCount) {
		t.Fatal(err)
	}
	if err := db.RemoveNode(ctx, local.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	check(PanelNodeMode{Mode: MultiNode, NodeCount: 1})
	if got, changed, err := db.SetPanelNodeMode(ctx, SingleNode); err != nil || !changed || got.SingleNodeID != "remote" {
		t.Fatal(got, changed, err)
	}
	if _, changed, err := db.SetPanelNodeMode(ctx, SingleNode); err != nil || changed {
		t.Fatal(changed, err)
	}
	if _, changed, err := db.SetPanelNodeMode(ctx, MultiNode); err != nil || !changed {
		t.Fatal(changed, err)
	}
	check(PanelNodeMode{Mode: MultiNode, NodeCount: 1})
}

func TestPanelNodeModeLegacyMigration(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	old, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.sql.Exec(ctx, "TestFixture", `DROP TABLE panel_node_mode;
 INSERT INTO panel_nodes(id,name,endpoint,token) VALUES ('a','本机节点','',''),('b','另一个节点','','')`); err != nil {
		t.Fatal(err)
	}
	next, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	if err := next.RemoveNode(ctx, "b"); err != nil {
		t.Fatal(err)
	}
	if got, err := next.PanelNodeMode(ctx); err != nil || got != (PanelNodeMode{Mode: MultiNode, NodeCount: 1}) {
		t.Fatal(got, err)
	}
	var version int
	if err := next.db.QueryRowContext(ctx, `SELECT version FROM schema_version`).Scan(&version); err != nil || version != 1 {
		t.Fatal(version, err)
	}
}

func TestMultiNodeAdminBootstrapRollsBack(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.sql.Exec(t.Context(), "TestFixture", `CREATE TRIGGER reject_pin BEFORE UPDATE OF multi ON panel_node_mode
 BEGIN SELECT RAISE(ABORT, 'fixture'); END`); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateMultiNodeAdmin("fixture", "bootstrap-fixture-password"); err == nil {
		t.Fatal("模式写入失败时不应报告初始化成功")
	}
	if initialized, err := db.Initialized(); err != nil || initialized {
		t.Fatalf("事务未撤销管理员：%v（%v）", initialized, err)
	}
}

func TestMultiNodeAdminBootstrapConcurrent(t *testing.T) {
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
	gate, err := testWritePool(t, first).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Rollback()
	const password = "bootstrap-fixture-password"
	ready := make(chan struct{}, 2)
	legacy, multi := make(chan error, 1), make(chan error, 1)
	go func() {
		ready <- struct{}{}
		legacy <- first.CreateAdmin("legacy", password)
	}()
	go func() {
		ready <- struct{}{}
		multi <- second.CreateMultiNodeAdmin("multi", password)
	}()
	<-ready
	<-ready
	if err := gate.Commit(); err != nil {
		t.Fatal(err)
	}
	legacyErr, multiErr := <-legacy, <-multi
	var wantMode, wantAdmin string
	switch {
	case legacyErr == nil && errors.Is(multiErr, ErrAlreadyInitialized):
		wantMode, wantAdmin = SingleNode, "legacy"
	case multiErr == nil && errors.Is(legacyErr, ErrAlreadyInitialized):
		wantMode, wantAdmin = MultiNode, "multi"
	default:
		t.Fatalf("两路初始化必须恰有一路提交：%v / %v", legacyErr, multiErr)
	}
	if _, err := first.RegisterNode(ctx, Node{ID: "remote"}, time.Now(), false); err != nil {
		t.Fatal(err)
	}
	if mode, err := second.PanelNodeMode(ctx); err != nil || mode.Mode != wantMode {
		t.Fatalf("节点模式必须对应真正写入的管理员：%+v（%v）", mode, err)
	}
	if _, _, err := first.Login(wantAdmin, password, time.Minute); err != nil {
		t.Fatal(err)
	}
}

func TestPanelNodeModeConcurrentEnrollment(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "shared.sqlite")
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
	if err := a.AddNode(ctx, Node{ID: "existing"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := a.SetPanelNodeMode(ctx, MultiNode); err != nil {
		t.Fatal(err)
	}
	// 两个调用在不同连接争用同一写锁，最终状态必须等价于任一串行顺序。
	gate, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Rollback()
	ready := make(chan struct{}, 2)
	type result struct {
		changed bool
		err     error
	}
	addition, switchToSingle := make(chan result, 1), make(chan result, 1)
	go func() {
		ready <- struct{}{}
		changed, err := a.RegisterNode(ctx, Node{ID: "new"}, time.Now(), false)
		addition <- result{changed, err}
	}()
	go func() {
		ready <- struct{}{}
		_, changed, err := b.SetPanelNodeMode(ctx, SingleNode)
		switchToSingle <- result{changed, err}
	}()
	<-ready
	<-ready
	if err := gate.Commit(); err != nil {
		t.Fatal(err)
	}
	add, switched := <-addition, <-switchToSingle
	if add.err != nil || !(switched.err == nil && switched.changed && add.changed || errors.Is(switched.err, ErrSingleNodeCount) && !switched.changed && !add.changed) {
		t.Fatal(add, switched)
	}
	if err := a.RemoveNode(ctx, "new"); err != nil {
		t.Fatal(err)
	}
	if got, err := b.PanelNodeMode(ctx); err != nil || got != (PanelNodeMode{Mode: MultiNode, NodeCount: 1}) {
		t.Fatal(got, err)
	}
	// 只比较隐式网络默认值；同一变更不会拒绝用户明确指定的网络。
	row := SteamRow{ID: "deployment", NodeID: "existing", Status: "pending", Data: []byte(`{"action":"install"}`)}
	if err := b.InsertSteamOperation(ctx, row, nil, SingleNode); !errors.Is(err, ErrSteamNodeModeChanged) {
		t.Fatal(err)
	}
	if _, err := b.SteamOperation(ctx, row.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("过期默认值不应保存操作", err)
	}
	if err := b.InsertSteamOperation(ctx, row, nil, ""); err != nil {
		t.Fatal(err)
	}
}
