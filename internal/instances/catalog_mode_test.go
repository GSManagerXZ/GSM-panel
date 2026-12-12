package instances

import (
	"errors"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func TestCatalogSwitchNativeToPTYSerializesAndKeepsRunningMode(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	s.now = func() time.Time { return time.Now().UTC() }
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { history.Close() })
	s.history = history
	ctx := t.Context()
	expiry := s.now().Add(time.Hour)
	original := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name,
		Mode: "native", State: "running", RunID: operationID(), RunMode: "native", WorkDir: in.WorkDir, Version: 2, Revision: 1,
		MemberIDs: []int64{77}, ExpiresAt: &expiry, MarketGameID: "steam:test", Directories: []Directory{{Path: in.WorkDir, Owned: true}}}
	if err := s.put(ctx, original); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: original.RemoteID, Name: original.Name, Mode: "native", State: "running", RunID: original.RunID, RunMode: "native", Revision: 1,
		Config: map[string]any{"mode": "native", "cpuCores": []any{float64(0)}, "managedStdin": true, "limits": map[string]any{"taskLimit": 3}, "stopOnStdinEof": true}}
	edit := EditInput{Version: original.Version, Name: original.Name, WorkDir: original.WorkDir, StopInput: new("quit"),
		Config: map[string]any{"mode": "pty", "startCommand": `server "argument with spaces"`}}
	entered, release := make(chan map[string]any, 2), make(chan struct{})
	releaseSave := sync.OnceFunc(func() { close(release) })
	defer releaseSave()
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			return nil, errors.New("不应调用其他节点动作")
		}
		entered <- input
		<-release
		reply := catalogReply(w.saveID, 2, input)
		// Runner 省略解除后的字段，但仍返回当前运行原样。
		reply["config"] = map[string]any{"mode": "pty", "program": "server", "args": []any{"argument with spaces"}, "cwd": in.WorkDir, "recordLogs": true}
		reply["state"] = "running"
		reply["run"] = map[string]any{"runId": original.RunID, "mode": "native", "state": "running"}
		w.snap, _ = instancewire.DecodeSnapshot(instancewire.Native, reply)
		return reply, nil
	}
	type result struct {
		view OperationView
		err  error
	}
	first, second := make(chan result, 1), make(chan result, 1)
	apply := func(out chan<- result) {
		v, err := s.Edit(ctx, actor, original.ID, edit)
		out <- result{v, err}
	}
	go apply(first)
	var input map[string]any
	select {
	case input = <-entered:
	case out := <-first:
		t.Fatalf("保存未派发：%+v", out)
	case <-time.After(5 * time.Second):
		t.Fatal("未收到本次保存")
	}
	want := map[string]any{"mode": "pty", "program": "server", "args": []any{"argument with spaces"}, "cwd": in.WorkDir, "cpuCores": []any{}, "managedStdin": false}
	if input["instanceId"] != original.RemoteID || !reflect.DeepEqual(input["config"], want) {
		t.Fatal(input)
	}
	go apply(second)
	for deadline := time.Now().Add(5 * time.Second); ; runtime.Gosched() {
		s.lockMu.Lock()
		waiting := s.locks[original.ID].refs == 2
		s.lockMu.Unlock()
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("同版本的第二次提交没有与首个请求交错")
		}
	}
	releaseSave()
	if out := <-first; out.err != nil || out.view.Status != opCompleted || out.view.InstanceID != original.ID {
		t.Fatal(out)
	}
	if out := <-second; !errors.Is(out.err, ErrConflict) || len(entered) != 0 {
		t.Fatal(out, "版本冲突不能再次派发")
	}
	got, err := s.load(ctx, original.ID)
	if err != nil || got.RemoteID != original.RemoteID || got.Provider != original.Provider || got.NodeID != original.NodeID || got.MarketGameID != original.MarketGameID || got.Mode != "pty" || got.Version != 3 || got.Revision != 2 ||
		got.WorkDir != original.WorkDir || !reflect.DeepEqual(got.Directories, original.Directories) || !slices.Equal(got.MemberIDs, original.MemberIDs) || got.ExpiresAt == nil || !expiry.Equal(*got.ExpiresAt) || got.StopInput != "quit" {
		t.Fatal(got, err)
	}
	view, err := s.Detail(ctx, actor, original.ID)
	if err != nil || view.Mode != "pty" || view.RunMode != "native" || view.RunID != original.RunID || view.Terminal || !view.Resources {
		t.Fatal(view, err)
	}
	rows, err := history.List(ctx, 0, 0, 20)
	if err != nil || len(rows) != 1 || rows[0].Operation != "editInstance" || rows[0].Outcome != opCompleted || rows[0].UserID != actor.User.ID ||
		!strings.Contains(rows[0].OperationLabel, original.Name) || strings.Contains(rows[0].OperationLabel, "quit") {
		t.Fatal(rows, err)
	}
}

func TestCatalogSwitchPTYToNativeRestartsOriginalPTY(t *testing.T) {
	s, w, actor, in := catalogFixture(t)
	ctx := t.Context()
	w.c.ByMode["native"] = instancewire.ModeCaps{ManagedStdin: true, Resources: true}
	original := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name,
		Mode: "pty", State: "running", RunID: operationID(), RunMode: "pty", WorkDir: in.WorkDir, Version: 1, Revision: 1, StopInput: "quit\n"}
	if err := s.put(ctx, original); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: original.RemoteID, Name: original.Name, Mode: "pty", State: "running", RunID: original.RunID, RunMode: "pty", Revision: 1, Terminal: true}
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		cfg := input["config"].(map[string]any)
		if action != "instance.save" || input["instanceId"] != original.RemoteID || cfg["mode"] != "native" || cfg["managedStdin"] != true {
			t.Fatal(action, input)
		}
		reply := catalogReply(w.saveID, 2, input)
		reply["state"] = "running"
		reply["run"] = map[string]any{"runId": original.RunID, "mode": "pty", "state": "running", "terminalCapable": true}
		w.snap, _ = instancewire.DecodeSnapshot(instancewire.Native, reply)
		return reply, nil
	}
	in.Config["managedStdin"] = true
	view, err := s.Edit(ctx, actor, original.ID, EditInput{Version: 1, Name: in.Name, WorkDir: in.WorkDir, Config: in.Config, Restart: true})
	if err != nil || view.Action != "restart" || !strings.Contains(view.Message, "配置已保存") {
		t.Fatal(view, err)
	}
	op, err := s.readOperation(ctx, view.ID)
	if err != nil || op.RunMode != "pty" || op.RunID != original.RunID || op.StopInput != original.StopInput || len(op.Steps) != 2 || op.Steps[0].Action != nativeStopAction || op.Steps[1].Action != startAction {
		t.Fatal(op, err)
	}
	got, err := s.load(ctx, original.ID)
	if err != nil || got.Mode != "native" || !got.Terminal || got.RunMode != "pty" || got.StopInput != original.StopInput {
		t.Fatal(got, err)
	}
	bindPower(&op, got, instancewire.Snapshot{RunMode: "native", RunID: operationID()})
	if op.StopInput != "" {
		t.Fatal("原 PTY 的命令不能发给新的普通进程")
	}
}

func TestCatalogSwitchModeRejectsUnsupportedTargets(t *testing.T) {
	for _, tc := range []struct{ from, to, provider string }{
		{"native", "pty", instancewire.Native}, // 节点未声明 PTY
		{"native", "docker", instancewire.Native},
		{"docker", "native", instancewire.Docker},
	} {
		t.Run(tc.from+"-"+tc.to, func(t *testing.T) {
			s, w, actor, in := catalogFixture(t)
			delete(w.c.ByMode, "pty")
			w.c.Modes = []string{"native", "docker"}
			r := Record{ID: operationID(), NodeID: in.NodeID, Provider: tc.provider, RemoteID: w.saveID, Name: in.Name, Mode: tc.from, Version: 1}
			if err := s.put(t.Context(), r); err != nil {
				t.Fatal(err)
			}
			in.Config["mode"] = tc.to
			edit := EditInput{Version: 1, Name: in.Name, WorkDir: in.WorkDir, Config: in.Config}
			ordinary := actor
			ordinary.User.Role = "user"
			if _, err := s.Edit(t.Context(), ordinary, r.ID, edit); !errors.Is(err, ErrForbidden) {
				t.Fatal(err)
			}
			if _, err := s.Edit(t.Context(), actor, r.ID, edit); !errors.Is(err, ErrInvalid) {
				t.Fatal(err)
			}
		})
	}
}
