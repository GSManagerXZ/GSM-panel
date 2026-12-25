package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func TestNodeResourceMigrationKeepsOldNodeAndUnlimitedDefault(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, seedErr := legacy.Exec(`CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES(1);` + nodeSchema +
		`INSERT INTO panel_nodes(id,name,endpoint,token) VALUES('legacy','旧节点','http://node.test','fixture');`)
	closeErr := legacy.Close()
	if seedErr != nil || closeErr != nil {
		t.Fatal(seedErr, closeErr)
	}
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	n, err := db.Node(t.Context(), "legacy")
	if err != nil || n.Name != "旧节点" || n.Registration == "" || n.Token != "fixture" {
		t.Fatal(n, err)
	}
	if v, err := db.NodeUserFileDownloadLimit(t.Context(), n.ID); err != nil || v != 0 {
		t.Fatal(v, err)
	}
}

func TestNodeResourceHistoryWindowDedupAndRetention(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	now := time.Date(2026, 12, 13, 13, 36, 59, 0, time.FixedZone("fixture", 8*3600))
	from, to := NodeResourceWindow(now)
	if to.Sub(from) != 24*time.Hour || to.Location() != time.UTC || to != now.UTC().Truncate(time.Minute).Add(time.Minute) {
		t.Fatal(from, to)
	}
	if err := db.AddNode(ctx, Node{ID: "a"}, now); err != nil {
		t.Fatal(err)
	}
	a, err := db.Node(ctx, "a")
	if err != nil {
		t.Fatal(err)
	}
	for _, at := range []time.Time{from.Add(-time.Minute), from, from.Add(2 * time.Minute), to.Add(-time.Minute), to} {
		p := NodeResourcePoint{At: at, SendBytesPerSecond: new("0"), WriteBytesPerSecond: new("9007199254740993")}
		if err := db.SaveNodeResourceMinute(ctx, a.ID, a.Registration, p); err != nil {
			t.Fatal(err)
		}
		p.SendBytesPerSecond = new("2")
		if err := db.SaveNodeResourceMinute(ctx, a.ID, a.Registration, p); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.PruneNodeResourceMinutes(ctx, from); err != nil {
		t.Fatal(err)
	}
	other, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	p, err := other.NodeResourceMinutes(ctx, a.ID, a.Registration, from.Add(-time.Minute), to)
	if err != nil || len(p) != 3 || p[0].At != from || p[1].At != from.Add(2*time.Minute) || p[2].At != to.Add(-time.Minute) || p[0].ReadBytesPerSecond != nil || *p[0].SendBytesPerSecond != "0" || *p[0].WriteBytesPerSecond != "9007199254740993" {
		t.Fatal(p, err)
	}
	if err := other.RemoveNode(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if err := other.AddNode(ctx, Node{ID: a.ID}, now); err != nil {
		t.Fatal(err)
	}
	if err := db.SaveNodeResourceMinute(ctx, a.ID, a.Registration, NodeResourcePoint{At: from}); err != nil {
		t.Fatal(err)
	}
	var rows int
	if err := db.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM panel_node_resource_minutes`).Scan(&rows); err != nil || rows != 0 {
		t.Fatal("解除登记后旧历史或旧回执仍在库中", rows, err)
	}
}

func TestNodeDownloadSettingMigrationAndReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, seedErr := legacy.Exec(nodeSchema + `
 INSERT INTO panel_nodes(id,name,endpoint,token) VALUES('a','节点甲','http://a.test','fixture'),('b','节点乙','http://b.test','fixture');
 CREATE TABLE panel_file_download_settings (id INTEGER PRIMARY KEY, user_limit_kibps INTEGER NOT NULL);
 INSERT INTO panel_file_download_settings VALUES(1,100);`)
	if closeErr := legacy.Close(); seedErr != nil || closeErr != nil {
		t.Fatal(seedErr, closeErr)
	}
	ctx := t.Context()
	check := func(s *Store, node string, want int64) {
		t.Helper()
		if v, err := s.NodeUserFileDownloadLimit(ctx, node); err != nil || v != want {
			t.Fatalf("节点 %s 的限速 = %d，期望 %d：%v", node, v, want, err)
		}
	}
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	check(a, "a", 100)
	check(a, "b", 100)
	if name, changed, err := a.SetNodeUserFileDownloadLimit(ctx, "a", 0); err != nil || !changed || name != "节点甲" {
		t.Fatal(name, changed, err)
	}
	if err := a.AddNode(ctx, Node{ID: "new"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := a.RemoveNode(ctx, "b"); err != nil {
		t.Fatal(err)
	}
	if err := a.AddNode(ctx, Node{ID: "b"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	for _, id := range []string{"a", "b", "new"} {
		check(b, id, 0)
	}
	var old int64
	if err := b.db.QueryRowContext(ctx, `SELECT user_limit_kibps FROM panel_file_download_settings WHERE id=1`).Scan(&old); err != nil || old != 100 {
		t.Fatal("回退用的旧设置未保留", old, err)
	}
}

func TestNodeDownloadSettingConcurrentWriters(t *testing.T) {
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
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := a.AddNode(ctx, Node{ID: "a"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, changed, err := a.SetNodeUserFileDownloadLimit(ctx, "a", 0); err != nil || changed {
		t.Fatal(changed, err)
	}
	first, err := testWritePool(t, a).BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Rollback()
	if _, err := first.ExecContext(ctx, `UPDATE panel_nodes SET user_file_download_limit_kibps=123 WHERE id='a'`); err != nil {
		t.Fatal(err)
	}
	if v, err := b.NodeUserFileDownloadLimit(ctx, "a"); err != nil || v != 0 {
		t.Fatal("读者看到了未提交的设置", v, err)
	}
	type result struct {
		changed bool
		err     error
	}
	started, finished := make(chan struct{}), make(chan result, 1)
	go func() {
		close(started)
		_, changed, err := b.SetNodeUserFileDownloadLimit(ctx, "a", 123)
		finished <- result{changed, err}
	}()
	<-started
	select {
	case r := <-finished:
		t.Fatal("原事务提交前，第二个写入必须等待写锁", r)
	case <-time.After(50 * time.Millisecond):
	}
	if err := first.Commit(); err != nil {
		t.Fatal(err)
	}
	if r := <-finished; r.changed || r.err != nil {
		t.Fatal("同一个已提交值不应被再次记作变动", r)
	}
	if v, err := b.NodeUserFileDownloadLimit(ctx, "a"); err != nil || v != 123 {
		t.Fatal(v, err)
	}
	if _, err := a.sql.Exec(ctx, "TestFixture", `ALTER TABLE panel_nodes DROP COLUMN user_file_download_limit_kibps`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.NodeUserFileDownloadLimit(ctx, "a"); err == nil {
		t.Fatal("设置无法读取时不能按默认值成功返回")
	}
}
