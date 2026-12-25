package store

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

func portTestStores(t *testing.T) (*Store, *Store) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	open := func() *Store {
		db, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.Close() })
		return db
	}
	a, b := open(), open()
	if err := a.AddNode(t.Context(), Node{ID: "port-test", Name: "测试节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	return a, b
}

func TestNodePortSchemaMigrationRetainsOldInstanceBytes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.sqlite")
	ctx := t.Context()
	old, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.sql.Exec(ctx, "TestFixture", `DROP TABLE panel_docker_port_bindings; DROP TABLE panel_port_claims; DROP TABLE panel_node_port_pools`); err != nil {
		t.Fatal(err)
	}
	if err := old.AddNode(ctx, Node{ID: "legacy", Name: "旧节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	data := []byte(`{"Version":42,"Mode":"docker","Name":"旧实例"}`)
	if err := old.SaveInstance(ctx, "legacy-instance", "legacy", "process.docker", "legacy-remote", data); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	next, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	if got, err := next.Instance(ctx, "legacy-instance"); err != nil || !reflect.DeepEqual(got, data) {
		t.Fatal(string(got), err)
	}
	if state, err := next.PortSnapshot(ctx, "legacy"); err != nil || state.Pool.Version != 0 || state.Page(1, 25, true).Total != 0 {
		t.Fatal(state, err)
	}
}

func TestNodePortConcurrentReserveAndShrink(t *testing.T) {
	a, b := portTestStores(t)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	pool := ports.Pool{TCP: []ports.Range{{Start: 91, End: 91}}, UDP: []ports.Range{{Start: 91, End: 91}}}
	if _, _, _, err := a.SetPortPool(ctx, "port-test", pool); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	prepare := func(db *Store, id, proto string, locked func()) error {
		target := PortTarget{Node: "port-test", ID: id, Name: id}
		return db.ReserveCatalogOperation(ctx, target, "op-"+id, 0, "", func(snapshot PortSnapshot) ([]byte, []ports.Assignment, error) {
			if locked != nil {
				locked()
			}
			plan, err := ports.Build(map[string]any{"startCommand": "srv {gsm_port1_" + proto + "}"}, snapshot.Pool, snapshot.Blocked(target), ports.Saved{}, nil)
			return []byte(`{}`), plan.Assignments, err
		})
	}
	one, two, resize := make(chan error, 1), make(chan error, 1), make(chan error, 1)
	go func() { one <- prepare(a, "one", "udp", func() { close(entered); <-release }) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	started := make(chan struct{}, 2)
	go func() { started <- struct{}{}; two <- prepare(b, "two", "tcp", nil) }()
	go func() {
		started <- struct{}{}
		_, _, _, err := b.SetPortPool(ctx, "port-test", ports.Pool{Version: 1})
		resize <- err
	}()
	<-started
	<-started
	select {
	case err := <-two:
		t.Fatalf("第二条写入先于原事务结束：%v", err)
	case err := <-resize:
		t.Fatalf("缩池先于原事务结束：%v", err)
	case <-time.After(40 * time.Millisecond):
	}
	close(release)
	if err := <-one; err != nil {
		t.Fatal(err)
	}
	if err := <-two; !errors.Is(err, ports.ErrConflict) {
		t.Fatal(err)
	}
	if err := <-resize; !errors.Is(err, ports.ErrConflict) {
		t.Fatal(err)
	}
	s, err := a.PortSnapshot(ctx, "port-test")
	if err != nil || s.Pool.Version != 1 || len(s.Claims[91]) != 1 || s.Claims[91][0].Status != ports.Reserved || s.Claims[91][0].ID != "one" {
		t.Fatal(s, err)
	}
}

func TestNodePortHoldAddedProtocolUntilEditResult(t *testing.T) {
	a, b := portTestStores(t)
	ctx := t.Context()
	target := PortTarget{Node: "port-test", ID: "instance-one", Name: "实例", Provider: "process.native"}
	pool := ports.Pool{TCP: []ports.Range{{Start: 80, End: 80}}, UDP: []ports.Range{{Start: 80, End: 80}}}
	if _, _, _, err := a.SetPortPool(ctx, target.Node, pool); err != nil {
		t.Fatal(err)
	}
	reserve := func(id string, version int64, a1 []ports.Assignment) error {
		return a.ReserveCatalogOperation(ctx, target, id, version, "", func(PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), a1, nil })
	}
	one := []ports.Assignment{{Port: 80, Protocols: []string{"tcp"}}}
	if err := reserve("create", 0, one); err != nil {
		t.Fatal(err)
	}
	target.Remote = "remote-one"
	if err := a.PublishCatalogPorts(ctx, "create", target, []byte(`{"Version":1}`), one, nil); err != nil {
		t.Fatal(err)
	}
	if err := a.EndCatalogPorts(ctx, "create", target.Node, target.ID, "completed", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	if err := reserve("edit", 1, []ports.Assignment{{Port: 80, Protocols: []string{"tcp", "udp"}}}); err != nil {
		t.Fatal(err)
	}
	pool.Version, pool.UDP = 1, nil
	if _, _, _, err := b.SetPortPool(ctx, target.Node, pool); !errors.Is(err, ports.ErrConflict) {
		t.Fatal(err)
	}
	if err := a.EndCatalogPorts(ctx, "edit", target.Node, target.ID, "needsReview", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	s, err := a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if item := s.Page(1, 10, true).Items[0]; item.Status != ports.NeedsReview || !reflect.DeepEqual(item.Protocols, []string{"tcp", "udp"}) {
		t.Fatal(item)
	}
	if err := a.EndCatalogPorts(ctx, "edit", target.Node, target.ID, "failed", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := b.SetPortPool(ctx, target.Node, pool); err != nil {
		t.Fatal(err)
	}
	s, err = a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if item := s.Page(1, 10, true).Items[0]; item.Status != ports.Assigned || !reflect.DeepEqual(item.Protocols, []string{"tcp"}) {
		t.Fatal(item)
	}
}

func TestNodePortLedgerPreservesLegacyDuplicatesAndDetachedClaims(t *testing.T) {
	a, _ := portTestStores(t)
	ctx := t.Context()
	target := PortTarget{Node: "port-test", ID: "first", Name: "原实例", Provider: "process.docker", Remote: "remote-a"}
	pool := ports.Pool{TCP: []ports.Range{{Start: 1, End: 65535}}}
	if _, _, _, err := a.SetPortPool(ctx, target.Node, pool); err != nil {
		t.Fatal(err)
	}
	if err := a.SaveInstance(ctx, target.ID, target.Node, target.Provider, target.Remote, []byte(`{"Version":1}`)); err != nil {
		t.Fatal(err)
	}
	if err := a.ObserveDockerPorts(ctx, target, map[int]ports.Mask{65535: ports.TCP}); err != nil {
		t.Fatal(err)
	}
	s, err := a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if page := s.Page(6554, 10, true); page.Total != 65535 || len(page.Items) != 5 || page.Items[4].Status != ports.Assigned || page.Items[4].InstanceID != target.ID {
		t.Fatal(page)
	}
	if page := s.Page(65535, 1, false); page.Items[0].Status != ports.NeedsReview {
		t.Fatal(page)
	}
	managed := []ports.Assignment{{Port: 65534, Protocols: []string{"tcp"}}}
	if err := a.ReserveCatalogOperation(ctx, target, "managed", 1, "", func(PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), managed, nil }); err != nil {
		t.Fatal(err)
	}
	if err := a.PublishCatalogPorts(ctx, "managed", target, []byte(`{"Version":1}`), managed, map[int]ports.Mask{65534: ports.TCP, 65535: ports.TCP}); err != nil {
		t.Fatal(err)
	}
	if err := a.EndCatalogPorts(ctx, "managed", target.Node, target.ID, "completed", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	s, err = a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if item := s.Page(65534, 1, false).Items[0]; item.Status != ports.Assigned || item.InstanceID != target.ID {
		t.Fatal(item)
	}
	other := target
	other.ID, other.Name, other.Remote = "second", "重复实例", "remote-b"
	if err := a.ObserveDockerPorts(ctx, other, map[int]ports.Mask{65535: ports.UDP}); err != nil {
		t.Fatal(err)
	}
	s, err = a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if item := s.Page(65535, 1, true).Items[0]; item.Status != ports.NeedsReview || item.InstanceID != "" || !reflect.DeepEqual(item.Protocols, []string{"tcp", "udp"}) {
		t.Fatal(item)
	}
	if err := a.ReserveCatalogOperation(ctx, target, "edit", 1, "", func(PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte(`{}`), []ports.Assignment{{Port: 123, Protocols: []string{"tcp"}}}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.RemoveNode(ctx, target.Node); err != nil {
		t.Fatal(err)
	}
	if err := a.AddNode(ctx, Node{ID: target.Node, Name: "重新登记"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	s, err = a.PortSnapshot(ctx, target.Node)
	if err != nil {
		t.Fatal(err)
	}
	if item := s.Page(123, 1, true).Items[0]; item.Status != ports.NeedsReview || !s.Blocked(PortTarget{})[123] {
		t.Fatal(item)
	}
}
