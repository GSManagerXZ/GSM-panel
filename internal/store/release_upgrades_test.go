package store

import (
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestReleaseUpgradeOccupancyAcrossConnections(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close() })
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Close() })
	const username, password, node = "release-admin", "testing-release-password", "node-release"
	owner, err := a.CreateUser(username, password, "admin")
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := a.Login(username, password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	session, err := a.InstanceSessionID(ctx, token, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.AddNode(ctx, Node{ID: node, Name: "测试节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	first := ReleaseUpgrade{ID: strings.Repeat("a", 32), OwnerID: owner.ID, Username: username, Session: session, Phase: "plugins", PanelSelected: true,
		Payload: []byte(`{"archive":"同批"}`), CreatedAtNS: now.UnixNano()}
	second := first
	second.ID = strings.Repeat("b", 32)
	makeChild := func(id string) ReleaseChild {
		return ReleaseChild{NodeID: node, Batch: NodeUpgradeBatch{ID: id, OwnerID: owner.ID, CreatedAt: now, TargetOS: "windows", TargetArch: "x86_64",
			InspectionID: "test-inspection", ArchiveSHA256: strings.Repeat("c", 64), Size: 50, PluginID: "demo.echo", SignatureStatus: "verified"}}
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for i, row := range []ReleaseUpgrade{first, second} {
		wg.Go(func() {
			<-start
			active := []*Store{a, b}[i]
			results <- active.InsertReleaseUpgrade(ctx, row, []string{node}, []ReleaseChild{makeChild("child-" + row.ID)}, now.Add(time.Minute))
		})
	}
	close(start)
	wg.Wait()
	close(results)
	wins := 0
	for err := range results {
		if err == nil {
			wins++
		} else if !errors.Is(err, ErrNodeUpgradeConflict) {
			t.Fatal(err)
		}
	}
	if wins != 1 {
		t.Fatalf("必须只接受一份确认，实际 %d", wins)
	}
	rows, err := b.ActiveReleaseUpgrades(ctx)
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	r := rows[0]
	children, err := a.ReleaseChildren(ctx, r.ID)
	if err != nil || len(children) != 1 || children[0].Batch.ReleaseSession != session {
		t.Fatal(children, err)
	}
	if err := b.AdvanceReleaseUpgrade(ctx, r, "panelReady", "不能提前交接", nil, time.Time{}, nil); !errors.Is(err, ErrNodeUpgradeConflict) {
		t.Fatal("正在等待节点上传时不能越过回执屏障", err)
	}
	old := makeChild("legacy-child")
	if err := b.InsertNodeUpgrade(ctx, old.Batch, []string{node}, nil, nil, now.Add(time.Minute)); !errors.Is(err, ErrNodeUpgradeConflict) {
		t.Fatal(err)
	}
	p := PanelUpgrade{ID: strings.Repeat("f", 32), OwnerID: owner.ID, Username: username, ArchiveSHA256: old.Batch.ArchiveSHA256, Version: "1.0.0", SubmittedAtNS: now.UnixNano()}
	if ok, err := b.ReservePanelUpgrade(ctx, p); err != nil || ok {
		t.Fatal("旧面板入口不得抢占父批次", ok, err)
	}
	target := children[0].Target
	target.Status = "updated"
	if ok, err := a.SaveNodeUpgradeTarget(ctx, target); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if err := b.InsertNodeUpgrade(ctx, old.Batch, []string{node}, nil, nil, now.Add(time.Minute)); !errors.Is(err, ErrNodeUpgradeConflict) {
		t.Fatal("子项成功后到面板交接前仍须占用同一节点", err)
	}
	if _, err := a.sql.Exec(ctx, "TestFixture", `CREATE TRIGGER test_release_task_failure BEFORE INSERT ON panel_tasks BEGIN SELECT RAISE(ABORT,'测试任务卡写入失败'); END`); err != nil {
		t.Fatal(err)
	}
	mirror := ExternalTaskUpdate{ExternalKey: "release-upgrade:" + r.ID, OwnerID: owner.ID, TaskType: "release-upgrade.apply", Title: "完整发行包升级", Status: "running", Progress: 20}
	if _, err := a.SyncExternalTask(ctx, mirror); err == nil {
		t.Fatal("应模拟任务卡写入失败")
	}
	if err := b.AdvanceReleaseUpgrade(ctx, r, "panelReady", "原回执已核对", nil, time.Time{}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := a.sql.Exec(ctx, "TestFixture", `DROP TRIGGER test_release_task_failure`); err != nil {
		t.Fatal(err)
	}
	firstCard, err := a.SyncExternalTask(ctx, mirror)
	if err != nil {
		t.Fatal(err)
	}
	if sameCard, err := b.SyncExternalTask(ctx, mirror); err != nil || sameCard.ID != firstCard.ID {
		t.Fatal("原批次任务卡须收敛到同一个编号", sameCard, err)
	}
	if err := a.AdvanceReleaseUpgrade(ctx, r, "panelReady", "重复推进", nil, time.Time{}, nil); !errors.Is(err, ErrNodeUpgradeConflict) {
		t.Fatal(err)
	}
	r, err = b.ReleaseUpgrade(ctx, r.ID, owner.ID)
	if err != nil || r.Phase != "panelReady" {
		t.Fatal(r, err)
	}
	if err := b.AdvanceReleaseUpgrade(ctx, r, "panelHandoff", "独立更新器待回执", nil, time.Time{}, &p); err != nil {
		t.Fatal(err)
	}
	if err := a.AdvanceReleaseUpgrade(ctx, r, "panelHandoff", "不能重复交接", nil, time.Time{}, &p); !errors.Is(err, ErrNodeUpgradeConflict) {
		t.Fatal(err)
	}
	stored, err := b.PendingPanelUpgrade(ctx)
	if err != nil || stored.ID != p.ID || stored.ArchiveSHA256 != p.ArchiveSHA256 {
		t.Fatal(stored, err)
	}
}

func TestReleaseSessionRevocationBlocksDispatch(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	const password = "testing-release-revocation"
	u, err := s.CreateUser("release-owner", password, "admin")
	if err != nil {
		t.Fatal(err)
	}
	_, cookie, err := s.Login(u.Username, password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	session, err := s.InstanceSessionID(ctx, cookie, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.AddNode(ctx, Node{ID: "node", Name: "节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	r := ReleaseUpgrade{ID: "release-id", OwnerID: u.ID, Username: u.Username, Session: session, Phase: "plugins", Payload: []byte(`{}`)}
	b := NodeUpgradeBatch{ID: "child", OwnerID: u.ID, CreatedAt: time.Now(), InspectionID: "inspection", ArchiveSHA256: strings.Repeat("f", 64), Size: 42,
		PluginID: "demo.echo", SignatureStatus: "verified"}
	if err := s.InsertReleaseUpgrade(ctx, r, []string{"node"}, []ReleaseChild{{Batch: b, NodeID: "node"}}, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", `UPDATE sessions SET revoked=1 WHERE id=?`, session); err != nil {
		t.Fatal(err)
	}
	rows, err := s.ReleaseChildren(ctx, r.ID)
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	target := rows[0].Target
	target.Status, target.UploadKey = "uploading", "no-dispatch"
	if ok, err := s.ClaimNodeUpgradeDispatch(ctx, target); err != nil || ok {
		t.Fatal("原会话撤销后不得领票或派发", ok, err)
	}
}
