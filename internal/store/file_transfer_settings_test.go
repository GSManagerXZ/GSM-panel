package store

import (
	"path/filepath"
	"testing"
	"time"
)

func TestFileProxyDefaultUsesRegisteredAddressOnly(t *testing.T) {
	for endpoint, want := range map[string]bool{
		"https://192.168.10.66:2080": true, "http://10.0.0.1": true, "https://172.31.255.1": true,
		"https://127.0.0.1": true, "http://169.254.2.3": true, "https://[::1]": true,
		"https://[fc00::1]": true, "https://[fe80::1]": true, "https://[::ffff:192.168.1.1]": true,
		"https://localhost.": true, "https://game-server/": true, "https://node.LOCAL.": true, "https://node.home.arpa": true,
		"https://8.8.8.8": false, "https://172.32.0.1": false, "https://[2606:4700::1111]": false,
		"https://game.example.com": false, "https://node.local.example.com": false, "": false, "http://0.0.0.0": false, "https://[::]": false,
	} {
		if got := (Node{Endpoint: endpoint}).FileProxyEnabled(); got != want {
			t.Errorf("%s 代理默认值 = %v，期望 %v", endpoint, got, want)
		}
	}
}

func TestNodeFileProxySettingsPersistAndFollowRegistration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	ctx := t.Context()
	open := func() *Store {
		t.Helper()
		s, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = s.Close() })
		return s
	}
	s := open()
	n := Node{ID: "old", Name: "局域网节点", Endpoint: "https://node.local"}
	if err := s.AddNode(ctx, n, time.Now()); err != nil {
		t.Fatal(err)
	}
	// 模拟升级前已存在节点、但尚没有文件代理设置表的数据库。
	if _, err := s.sql.Exec(ctx, "TestFixture", `DROP TABLE panel_node_file_transfer`); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	check := func(s *Store, enabled bool, limit int64) {
		t.Helper()
		got, err := s.Node(ctx, n.ID)
		if err != nil || got.FileProxyEnabled() != enabled || got.PanelDownloadLimitKiBps != limit {
			t.Fatalf("节点 %s 设置 = %v / %d，错误 %v", n.ID, got.FileProxyEnabled(), got.PanelDownloadLimitKiBps, err)
		}
	}
	check(s, true, 0)
	if _, _, err := s.SetNodeUserFileDownloadLimit(ctx, n.ID, 777); err != nil {
		t.Fatal(err)
	}
	if name, changed, err := s.SetNodeFileTransferSettings(ctx, n.ID, false, 256); err != nil || !changed || name != n.Name {
		t.Fatal(name, changed, err)
	}
	check(open(), false, 256)
	if rate, err := s.NodeUserFileDownloadLimit(ctx, n.ID); err != nil || rate != 777 {
		t.Fatal(rate, err)
	}
	if err := s.RemoveNode(ctx, n.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.AddNode(ctx, n, time.Now()); err != nil {
		t.Fatal(err)
	}
	check(s, true, 0)
}
