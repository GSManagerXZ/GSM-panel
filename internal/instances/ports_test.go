package instances

import (
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestInstancePortsCreateContentionAndUnknownReplay(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	ctx := t.Context()
	p := ports.Pool{TCP: []ports.Range{{Start: 9830, End: 9830}}, UDP: []ports.Range{{Start: 9830, End: 9830}}}
	if _, err := s.SetNodePortPool(ctx, a, in.NodeID, p); err != nil {
		t.Fatal(err)
	}
	in.Config = map[string]any{"mode": "native", "startCommand": `"server path" '' "two {gsm_port1}" {gsm_port1} '$HOME'`}
	entered, release := make(chan map[string]any, 2), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	w.call = func(_, _ string, body map[string]any) (map[string]any, error) {
		entered <- body
		<-release
		return nil, status.Error(codes.Unavailable, "未收到回执")
	}
	type result struct {
		op  OperationView
		err error
	}
	done := make(chan result, 1)
	go func() { op, err := s.Create(ctx, a, in); done <- result{op, err} }()
	select {
	case body := <-entered:
		cfg := body["config"].(map[string]any)
		if cfg["program"] != "server path" || !reflect.DeepEqual(cfg["args"], []any{"", "two 9830", "9830", "$HOME"}) {
			t.Fatal(cfg)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("未派发首个保存")
	}
	// 不共用 Service 的实例锁。第一条仍在 RPC 时，第二条能完成 SQLite 读写并冲突。
	sibling := New(s.db, w, nil, nil)
	got, err := sibling.NodePorts(ctx, a, in.NodeID, 1, 10)
	if err != nil || len(got.Items) != 1 || got.Items[0].Status != ports.Reserved {
		t.Fatal(got, err)
	}
	second := in
	second.RequestID = uuid.NewString()
	second.Config = map[string]any{"mode": "native", "startCommand": "server {gsm_port2_udp}"}
	other := make(chan result, 1)
	go func() { op, err := sibling.Create(ctx, a, second); other <- result{op, err} }()
	select {
	case res := <-other:
		if !errors.Is(res.err, ErrConflict) {
			t.Fatal(res)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("节点 RPC 阻塞了第二次 SQLite 判定")
	}
	close(release)
	first := <-done
	if first.err != nil || first.op.Status != opReview {
		t.Fatal(first)
	}
	reopened := New(s.db, w, nil, nil)
	if err := reopened.catalogRecover(ctx, ""); err != nil {
		t.Fatal(err)
	}
	got, err = reopened.NodePorts(ctx, a, in.NodeID, 1, 10)
	if err != nil || got.Items[0].Status != ports.NeedsReview || got.Items[0].OperationID != in.RequestID {
		t.Fatal(got, err)
	}
	if op, err := reopened.Create(ctx, a, in); err != nil || op.ID != first.op.ID || op.Status != opReview || len(entered) != 0 {
		t.Fatal(op, err)
	}
}

func TestInstancePortsEditPublishRecoverAndDelete(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "port-audit.sqlite"), 1000*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	p := ports.Pool{TCP: []ports.Range{{Start: 5200, End: 5203}}, DisplayHost: "games.example.test"}
	if _, err := s.SetNodePortPool(ctx, a, in.NodeID, p); err != nil {
		t.Fatal(err)
	}
	in.Config = map[string]any{"mode": "native", "startCommand": "server '{gsm_port1_tcp}'"}
	w.call = func(_, _ string, body map[string]any) (map[string]any, error) {
		return catalogReply(w.saveID, 1, body), nil
	}
	created, err := s.Create(ctx, a, in)
	if err != nil || created.Status != opCompleted {
		t.Fatal(created, err)
	}
	r, err := s.load(ctx, created.InstanceID)
	if err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: in.Name, Mode: "native", Revision: 1, State: "stopped", Config: map[string]any{"mode": "native", "program": "server", "args": []any{"5200"}, "cwd": in.WorkDir}}
	view, err := s.Detail(ctx, a, r.ID)
	if err != nil || view.Config["startCommand"] != in.Config["startCommand"] || len(view.Connections) != 1 || view.Connections[0].Host != "games.example.test" {
		t.Fatal(view, err)
	}
	edit := EditInput{Version: r.Version, Name: r.Name, WorkDir: r.WorkDir, Config: in.Config}
	w.call = func(_, _ string, body map[string]any) (map[string]any, error) {
		return catalogReply(w.saveID, 2, body), nil
	}
	kept, err := s.Edit(ctx, a, r.ID, edit)
	if err != nil || kept.Status != opCompleted {
		t.Fatal(kept, err)
	}
	r, err = s.load(ctx, r.ID)
	if err != nil || len(r.Ports.Assignments) != 1 || r.Ports.Assignments[0].Port != 5200 {
		t.Fatal(r, err)
	}
	w.snap.Revision = 2
	edit.Version = r.Version
	purpose := "查询"
	edit.PortChanges = []ports.Change{{Port: 5200, ReplacementPort: new(5201), Purpose: &purpose}}
	w.call = func(_, _ string, _ map[string]any) (map[string]any, error) {
		return nil, status.Error(codes.InvalidArgument, "确定拒绝")
	}
	failed, err := s.Edit(ctx, a, r.ID, edit)
	if err != nil || failed.Status != opFailed {
		t.Fatal(failed, err)
	}
	assertRows := func(one, two string) {
		t.Helper()
		page, err := s.NodePorts(ctx, a, in.NodeID, 1, 10)
		if err != nil || len(page.Items) != 4 || page.Items[0].Status != one || page.Items[1].Status != two {
			t.Fatal(page, err)
		}
	}
	assertRows(ports.Assigned, ports.Available)
	var expected map[string]any
	w.call = func(_, _ string, body map[string]any) (map[string]any, error) {
		expected = body["config"].(map[string]any)
		return nil, status.Error(codes.Unavailable, "回执断开")
	}
	unknown, err := s.Edit(ctx, a, r.ID, edit)
	if err != nil || unknown.Status != opReview {
		t.Fatal(unknown, err)
	}
	assertRows(ports.Assigned, ports.NeedsReview)
	r, err = s.load(ctx, r.ID)
	if err != nil || r.Ports.Assignments[0].Port != 5200 {
		t.Fatal(r, err)
	}
	op, err := s.readOperation(ctx, unknown.ID)
	if err != nil {
		t.Fatal(err)
	}
	w.snap.Revision, w.snap.Config = 3, expected
	confirmed, ok, err := s.catalogReconcileEdit(ctx, r, w.snap, w.c, op)
	if err != nil || !ok || confirmed.Ports.Assignments[0].Port != 5201 || confirmed.Ports.Assignments[0].Purpose != purpose {
		t.Fatal(confirmed, ok, err)
	}
	assertRows(ports.Available, ports.Assigned)
	deleteOp := s.newOperation(a, confirmed, "delete", false)
	confirmed.Deleting = true
	if err := s.update(ctx, confirmed); err != nil {
		t.Fatal(err)
	}
	deleteOp.Steps = []OperationStepView{{Action: "instance.delete", Status: opPending}}
	if err := s.writeOperation(ctx, &deleteOp, true); err != nil {
		t.Fatal(err)
	}
	if err := s.finishDeletion(ctx, &deleteOp); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	assertRows(ports.Available, ports.Assigned)
	deleteOp.Steps[0].Status = opCompleted
	if err := s.finishDeletion(ctx, &deleteOp); err != nil {
		t.Fatal(err)
	}
	assertRows(ports.Available, ports.Available)
	entries, err := history.List(ctx, 0, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	allocations, updates, releases := 0, 0, 0
	for _, row := range entries {
		if row.Operation == "allocateInstancePorts" && row.Outcome == opCompleted {
			allocations++
		}
		if row.Operation == "updateInstancePortAssignments" && row.Outcome == opCompleted {
			updates++
		}
		if row.Operation == "releaseInstancePorts" && row.Outcome == opCompleted {
			releases++
		}
		if strings.Contains(row.OperationLabel, "{gsm_port") || strings.Contains(row.OperationLabel, "games.example.test") {
			t.Fatal("审计保存了正文", row)
		}
	}
	if allocations != 2 || updates != 1 || releases != 2 {
		t.Fatal(allocations, updates, releases, entries)
	}
}

func TestInstancePortsDockerBindingFailureRetainsCause(t *testing.T) {
	s, _, a, in := catalogFixture(t)
	ctx := t.Context()
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Docker, RemoteID: uuid.NewString(), Name: in.Name, Version: 1}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	op := s.newOperation(a, r, "start", false)
	op.Status = opRunning
	op.Steps = []OperationStepView{{Action: startAction, Status: opRunning, TaskID: uuid.NewString()}}
	if err := s.writeOperation(ctx, &op, true); err != nil {
		t.Fatal(err)
	}
	engine := "driver failed programming external connectivity: Bind for 0.0.0.0:5200 failed: port is already allocated; runtimeArgs=not-for-panel"
	if err := s.applyPolled(ctx, op, 0, instancewire.TaskResult{State: "failed", Message: engine}, powerUnobserved); err != nil {
		t.Fatal(err)
	}
	view, err := s.Operation(ctx, a, op.ID)
	if err != nil || view.Status != opFailed || !strings.Contains(view.Message, "port is already allocated") || strings.Contains(view.Message, "runtimeArgs") {
		t.Fatal(view, err)
	}
	if operationTaskDiagnostic(instancewire.Native, startAction, "port is already allocated") != "" || operationTaskDiagnostic(instancewire.Docker, directStopAction, "port is already allocated") != "" {
		t.Fatal("不应为非 Docker 启动构造宿主绑定原因")
	}
}

func TestInstancePortsAuditFailureDoesNotRejectSuccess(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := history.Close(); err != nil {
		t.Fatal(err)
	}
	s.history = history
	if _, err := s.SetNodePortPool(ctx, a, in.NodeID, ports.Pool{TCP: []ports.Range{{Start: 3200, End: 3200}}}); err != nil {
		t.Fatal(err)
	}
	in.Config = map[string]any{"mode": "native", "startCommand": "srv {gsm_port1_tcp}"}
	calls := 0
	w.call = func(_, _ string, body map[string]any) (map[string]any, error) {
		calls++
		return catalogReply(w.saveID, 1, body), nil
	}
	first, err := s.Create(ctx, a, in)
	if err != nil || first.Status != opCompleted {
		t.Fatal(first, err)
	}
	if second, err := s.Create(ctx, a, in); err != nil || second.ID != first.ID || calls != 1 {
		t.Fatal(second, err, calls)
	}
	if page, err := s.NodePorts(ctx, a, in.NodeID, 1, 10); err != nil || len(page.Items) != 1 || page.Items[0].Status != ports.Assigned {
		t.Fatal(page, err)
	}
}
