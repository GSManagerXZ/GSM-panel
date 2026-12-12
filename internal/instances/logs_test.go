package instances

import (
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestInstanceLogsBindsLatestRunAndPaginatesWithoutAudit(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { history.Close() })
	s.history = history
	r := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Mode: "pty", MemberIDs: []int64{actor.User.ID}}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	actor.User.Role = "user"
	latest, older := operationID(), operationID()
	calls := 0
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		calls++
		if action != "instance.logs" || key == "" || input["instanceId"] != r.RemoteID {
			t.Fatal(action, key, input)
		}
		if calls == 1 {
			if len(input) != 1 {
				t.Fatal(input)
			}
			return map[string]any{"runs": []any{map[string]any{"runId": latest, "mode": "native"}, map[string]any{"runId": older, "mode": "native"}}}, nil
		}
		if input["runId"] != latest || input["limit"] != instanceLogPageBytes {
			t.Fatal(input)
		}
		wantAfter := "0"
		if calls == 3 {
			wantAfter = "9007199254740993"
		}
		if input["afterSeq"] != wantAfter {
			t.Fatal(input)
		}
		return logPageFixture(calls == 3), nil
	}
	page, err := s.GetLogs(ctx, actor, r.ID, "", "")
	if err != nil || page.RunID != latest || !page.HasMore || !page.Gap || page.DroppedChunks != "3" || len(page.Chunks) != 1 || string(page.Chunks[0].Data) != "日志" {
		t.Fatal(page, err)
	}
	page, err = s.GetLogs(ctx, actor, r.ID, latest, page.NextAfterSequence)
	if err != nil || page.RunID != latest || page.HasMore || !page.Complete || page.NextAfterSequence != "9007199254740993" || calls != 3 {
		t.Fatal(page, err, calls)
	}
	if entries, err := history.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestInstanceLogsDoesNotReturnDataAfterConcurrentRevocation(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	actor.User.Role = "user"
	r := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, MemberIDs: []int64{actor.User.ID}}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	w.call = func(string, string, map[string]any) (map[string]any, error) {
		close(entered)
		<-release
		return logPageFixture(false), nil
	}
	result := make(chan error, 1)
	go func() {
		page, err := s.GetLogs(ctx, actor, r.ID, operationID(), "0")
		if len(page.Chunks) > 0 {
			err = errors.New("返回了被撤权实例的日志")
		}
		result <- err
	}()
	select {
	case <-entered:
	case err := <-result:
		t.Fatalf("未进入节点读盘：%v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("未进入节点读盘")
	}
	r.MemberIDs = nil
	err := s.update(ctx, r)
	close(release)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := s.GetLogs(ctx, actor, r.ID, operationID(), "0"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}

func TestInstanceLogsDistinguishesNoRunFromOldNodeAndInvalidPage(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	id, runID := operationID(), operationID()
	if err := s.put(ctx, Record{ID: id, NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID}); err != nil {
		t.Fatal(err)
	}
	w.call = func(string, string, map[string]any) (map[string]any, error) {
		t.Fatal("无效游标或缺少代次不得调用节点")
		return nil, nil
	}
	for _, tc := range [][2]string{{runID, "18446744073709551616"}, {runID, "-1"}, {"", "2"}, {"另一个实例", ""}} {
		if _, err := s.GetLogs(ctx, actor, id, tc[0], tc[1]); !errors.Is(err, ErrInvalid) {
			t.Fatal(tc, err)
		}
	}
	w.call = func(string, string, map[string]any) (map[string]any, error) {
		return map[string]any{"runs": []any{}}, nil
	}
	page, err := s.GetLogs(ctx, actor, id, "", "")
	if err != nil || page.RunID != "" || !page.Complete || page.Chunks == nil || len(page.Chunks) != 0 {
		t.Fatal(page, err)
	}
	for _, tc := range []struct {
		err  error
		want error
	}{
		{status.Error(codes.NotFound, "没有该普通进程的日志运行代次"), ErrNotFound},
		{status.Error(codes.NotFound, "未注册动作"), ErrLogsUnavailable},
	} {
		w.call = func(string, string, map[string]any) (map[string]any, error) { return nil, tc.err }
		if _, err := s.GetLogs(ctx, actor, id, runID, "0"); !errors.Is(err, tc.want) {
			t.Fatal(err)
		}
	}
	bad := logPageFixture(false)
	bad["nextAfterSequence"] = "1"
	w.call = func(string, string, map[string]any) (map[string]any, error) { return bad, nil }
	if _, err := s.GetLogs(ctx, actor, id, runID, "0"); !errors.Is(err, ErrLogsUnavailable) {
		t.Fatal(err)
	}
}

func logPageFixture(complete bool) map[string]any {
	const sequence = "9007199254740993"
	chunks := []any{}
	if !complete {
		chunks = append(chunks, map[string]any{"sequence": sequence, "stream": "stderr", "dataBase64": "5pel5b+X"})
	}
	return map[string]any{"enabled": true, "complete": complete, "nextAfterSequence": sequence, "gap": !complete,
		"hasMore": !complete, "unavailable": false, "droppedChunks": "3", "chunks": chunks}
}

func TestNativeDetailAndEditLimitsRoundTripAndClear(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	w.c.ByMode["native"] = instancewire.ModeCaps{Limits: true, Resources: true}
	r := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Mode: "native", Name: in.Name, Version: 1, Revision: 1}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	w.snap, _ = instancewire.DecodeSnapshot(r.Provider, catalogReply(r.RemoteID, 1, map[string]any{"name": r.Name, "config": in.Config}))
	limits := map[string]any{"cpuMillicores": float64(1000), "memoryBytes": "268435456", "taskLimit": float64(25)}
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" || input["instanceId"] != r.RemoteID {
			t.Fatal(action, input)
		}
		config := input["config"].(map[string]any)
		if w.snap.Revision == 1 && !reflect.DeepEqual(config["limits"], limits) || w.snap.Revision == 2 && config["limits"] != nil {
			t.Fatal(input)
		}
		out := catalogReply(r.RemoteID, w.snap.Revision+1, input)
		w.snap, _ = instancewire.DecodeSnapshot(r.Provider, out)
		return out, nil
	}
	in.Config["limits"] = limits
	edit := EditInput{Version: r.Version, Name: r.Name, WorkDir: in.WorkDir, Config: in.Config}
	if op, err := s.Edit(ctx, actor, r.ID, edit); err != nil || op.Status != opCompleted {
		t.Fatal(op, err)
	}
	view, err := s.Detail(ctx, actor, r.ID)
	if err != nil || !view.Capabilities.Limits || !reflect.DeepEqual(view.Config["limits"], limits) {
		t.Fatal(view, err)
	}
	delete(in.Config, "limits")
	edit.Version = view.Version
	if op, err := s.Edit(ctx, actor, r.ID, edit); err != nil || op.Status != opCompleted {
		t.Fatal(op, err)
	}
	view, err = s.Detail(ctx, actor, r.ID)
	if err != nil || !view.Capabilities.Limits || view.Config["limits"] != nil {
		t.Fatal(view, err)
	}
	w.c.ByMode["native"] = instancewire.ModeCaps{}
	view, err = s.Detail(ctx, actor, r.ID)
	if err != nil || view.Capabilities.Limits {
		t.Fatal(view, err)
	}
}
