package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

func instanceTemplateFixture(t *testing.T) (*Store, *Store, Node, InstanceTemplateRow) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "templates.sqlite")
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	ctx := t.Context()
	if err := a.AddNode(ctx, Node{ID: "node", Name: "节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	n, err := a.Node(ctx, "node")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := a.SetPanelNodeMode(ctx, MultiNode); err != nil {
		t.Fatal(err)
	}
	r := InstanceTemplateRow{ID: "template", NodeID: n.ID, Registration: n.Registration, Name: "模板", WorkDir: "/srv/templates/template", Status: "ready", Version: 1, UpdatedAt: time.Now(), Data: []byte(`{}`)}
	create := InstanceTemplateOperationRow{ID: "seed", NodeID: n.ID, Registration: n.Registration, TemplateID: r.ID}
	if err := a.ReserveInstanceTemplateOperation(ctx, create, PortTarget{}, "", templateFixtureIntent); err != nil {
		t.Fatal(err)
	}
	if err := a.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: create, Status: "completed", Data: []byte(`{"status":"completed"}`), Publish: &r}); err != nil {
		t.Fatal(err)
	}
	return a, b, n, r
}

func templateFixtureIntent(PortSnapshot) ([]byte, []ports.Assignment, error) {
	return []byte(`{"templateId":"template","status":"pending"}`), nil, nil
}

func TestInstanceTemplateConcurrentCreateAndDelete(t *testing.T) {
	a, b, n, r := instanceTemplateFixture(t)
	ctx := t.Context()
	create := InstanceTemplateOperationRow{ID: "from-template", NodeID: n.ID, Registration: n.Registration, InstanceID: "instance", TemplateID: r.ID, TemplateVersion: r.Version}
	del := InstanceTemplateOperationRow{ID: "delete", NodeID: n.ID, Registration: n.Registration, TemplateID: r.ID, TemplateVersion: r.Version, Delete: true}
	target := PortTarget{Node: n.ID, ID: create.InstanceID, Provider: "process.native"}
	prepared, release, trying := make(chan struct{}), make(chan struct{}), make(chan struct{})
	created, deleted := make(chan error, 1), make(chan error, 1)
	go func() {
		created <- a.ReserveInstanceTemplateOperation(ctx, create, target, "", func(p PortSnapshot) ([]byte, []ports.Assignment, error) {
			close(prepared)
			<-release
			return templateFixtureIntent(p)
		})
	}()
	select {
	case <-prepared:
	case err := <-created:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("创建事务未进入预留阶段")
	}
	go func() {
		close(trying)
		deleted <- b.ReserveInstanceTemplateOperation(ctx, del, PortTarget{}, "", templateFixtureIntent)
	}()
	<-trying
	close(release)
	if err := <-created; err != nil {
		t.Fatal(err)
	}
	if err := <-deleted; !errors.Is(err, ErrInstanceTemplateBusy) {
		t.Fatalf("写竞争中删除必须让位于已经占用模板的创建：%v", err)
	}
	if _, err := b.InstanceTemplateLink(ctx, target.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("节点未确认前不能发布绑定：%v", err)
	}
	target.Remote = "remote"
	keep := []byte(`{"Name":"保留实例","Version":1}`)
	if err := a.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: create, Status: "completed", Data: []byte(`{"status":"completed"}`), Instance: target, InstanceData: keep}); err != nil {
		t.Fatal(err)
	}
	if link, err := b.InstanceTemplateLink(ctx, target.ID); err != nil || link.ID != r.ID || link.InstanceCount != 1 {
		t.Fatalf("创建成功要原子发布关联：%+v %v", link, err)
	}
	if err := b.ReserveInstanceTemplateOperation(ctx, del, PortTarget{}, "", templateFixtureIntent); err != nil {
		t.Fatal(err)
	}
	if link, err := a.InstanceTemplateLink(ctx, target.ID); err != nil || link.Status != "deleting" {
		t.Fatalf("模板删除受理不能先解绑：%+v %v", link, err)
	}
	if err := b.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: del, Status: "needsReview", Data: []byte(`{"status":"needsReview","templateId":"template"}`)}); err != nil {
		t.Fatal(err)
	}
	if link, err := a.InstanceTemplateLink(ctx, target.ID); err != nil || link.Status != "needsReview" {
		t.Fatalf("原目录未能核实不能解绑：%+v %v", link, err)
	}
	if err := b.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: del, Status: "completed", Data: []byte(`{"status":"completed"}`)}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.InstanceTemplateLink(ctx, target.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("已核实删除应解除绑定：%v", err)
	}
	if got, err := a.Instance(ctx, target.ID); err != nil || string(got) != string(keep) {
		t.Fatalf("删除模板破坏了实例：%s %v", got, err)
	}
}

func TestInstanceTemplateQueuedPromotionConsumesPreviewAtomically(t *testing.T) {
	a, b, n, r := instanceTemplateFixture(t)
	ctx := t.Context()
	const preview = "read-only-preview"
	if err := a.WriteInstanceOperation(ctx, preview, n.ID, "", "completed", []byte(`{"action":"previewInstanceTemplateMaintenance"}`), true); err != nil {
		t.Fatal(err)
	}
	rows := []InstanceTemplateOperationRow{
		{ID: "first", NodeID: n.ID, Registration: n.Registration, InstanceID: "instance", TemplateID: r.ID, TemplateVersion: r.Version, Promote: true, ConsumePreview: preview},
		{ID: "second", NodeID: n.ID, Registration: n.Registration, InstanceID: "instance", TemplateID: r.ID, TemplateVersion: r.Version, Promote: true, ConsumePreview: preview},
	}
	for _, row := range rows {
		raw := []byte(`{"templateId":"template","TemplateRequest":{}}`)
		if err := a.QueueInstanceTemplateOperation(ctx, row.ID, n.ID, n.Registration, raw); err != nil {
			t.Fatal(err)
		}
		if err := a.WriteInstanceOperation(ctx, row.ID, n.ID, "", "running", raw, false); err != nil {
			t.Fatal(err)
		}
	}
	inside, release, started := make(chan struct{}), make(chan struct{}), make(chan struct{})
	first, second := make(chan error, 1), make(chan error, 1)
	go func() {
		first <- a.ReserveInstanceTemplateOperation(ctx, rows[0], PortTarget{}, "", func(p PortSnapshot) ([]byte, []ports.Assignment, error) {
			close(inside)
			<-release
			return templateFixtureIntent(p)
		})
	}()
	select {
	case <-inside:
	case err := <-first:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("首个原请求没有取得写事务")
	}
	go func() {
		close(started)
		second <- b.ReserveInstanceTemplateOperation(ctx, rows[1], PortTarget{}, "", templateFixtureIntent)
	}()
	<-started
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if err := <-second; !errors.Is(err, ErrInstanceTemplateBusy) {
		t.Fatalf("竞争中只能晋升一个原请求：%v", err)
	}
	if err := a.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: rows[0], Status: "failed", Data: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if err := b.ReserveInstanceTemplateOperation(ctx, rows[1], PortTarget{}, "", templateFixtureIntent); !errors.Is(err, ErrInstanceTemplateBusy) {
		t.Fatalf("释放占用也不能再次消费原确认：%v", err)
	}
}

func TestInstanceTemplateReinstallClearsOnlyCurrentScope(t *testing.T) {
	s, _, n, trow := instanceTemplateFixture(t)
	ctx := t.Context()
	now := time.Now()
	if err := s.SaveInstance(ctx, "instance", n.ID, "process.native", "remote", []byte(`{"Name":"实例"}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.sql.Exec(ctx, "Fixture", `INSERT INTO mc_save_libraries(instance_id,library_id,edition,scope_digest,active_origin_id,revision) VALUES('instance','live','java','current','world',1);
 INSERT INTO mc_saves(instance_id,id,library_id,source,revision) VALUES('instance','live-save','live','manual',1),('instance','past-save','past','manual',1);
 INSERT INTO panel_directory_backups(instance_id,id,node_id,registration,scope_digest,source,name,note,created_at_utc,size_bytes,unpacked_bytes,sha256,state,revision)
 VALUES('instance','now','node',?,'current','manual','当前','','',0,0,'','ready',1),('instance','past','node',?,'past','manual','历史','','',0,0,'','ready',1)`, n.Registration, n.Registration); err != nil {
		t.Fatal(err)
	}
	for id, data := range map[string]string{
		"a": `{"Instance":"instance","Scope":"current","TransferState":{"status":"ready"}}`,
		"b": `{"Instance":"instance","Scope":"past","TransferState":{"status":"ready"}}`,
		"c": `{"Instance":"instance","TransferState":{"status":"ready"}}`,
	} {
		if ok, err := s.AddInstanceFileReceipt(ctx, id, now.Add(time.Hour), &now, []byte(data)); err != nil || !ok {
			t.Fatal(err)
		}
	}
	op := InstanceTemplateOperationRow{ID: "reinstall", NodeID: n.ID, Registration: n.Registration, InstanceID: "instance", TemplateID: trow.ID, TemplateVersion: trow.Version}
	if err := s.ReserveInstanceTemplateOperation(ctx, op, PortTarget{}, "", templateFixtureIntent); err != nil {
		t.Fatal(err)
	}
	// 正式单节点拒绝新请求，但此前已受理的节点回执能够完成其本地事务。
	if _, _, err := s.SetPanelNodeMode(ctx, SingleNode); err != nil {
		t.Fatal(err)
	}
	if err := s.ReserveInstanceTemplateOperation(ctx, InstanceTemplateOperationRow{ID: "new", NodeID: n.ID, Registration: n.Registration}, PortTarget{}, "", templateFixtureIntent); !errors.Is(err, ErrInstanceTemplateMode) {
		t.Fatalf("正式单节点放行新模板任务：%v", err)
	}
	if err := s.FinishInstanceTemplateOperation(ctx, InstanceTemplateFinish{Operation: op, Status: "completed", Data: []byte(`{"status":"completed"}`), RemovedBackupScope: "current", UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	checks := map[string]int{
		`SELECT count(*) FROM mc_saves WHERE id='past-save'`:                        1,
		`SELECT count(*) FROM mc_saves WHERE id='live-save'`:                        0,
		`SELECT count(*) FROM mc_save_libraries WHERE instance_id='instance'`:       0,
		`SELECT count(*) FROM panel_directory_backups WHERE scope_digest='current'`: 0,
		`SELECT count(*) FROM panel_directory_backups WHERE scope_digest='past'`:    1,
		`SELECT count(*) FROM panel_instance_file_receipts WHERE id IN ('a','c') AND renew_at IS NULL AND json_extract(CAST(data AS TEXT),'$.TransferState.status')='expired'`: 2,
		`SELECT count(*) FROM panel_instance_file_receipts WHERE id='b' AND renew_at IS NOT NULL`:                                                                              1,
	}
	for query, wanted := range checks {
		var got int
		if err := s.db.QueryRowContext(ctx, query).Scan(&got); err != nil || got != wanted {
			t.Errorf("重装作用域：%s = %d，预期 %d：%v", query, got, wanted, err)
		}
	}
}
