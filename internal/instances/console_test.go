package instances

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type consoleWire struct {
	*catalogTestWire
	wait   time.Duration
	read   func(string, uint64) (instancewire.TerminalOutputPage, error)
	send   func(string, string) (uint64, error)
	submit func(string, string, map[string]any) (string, error)
	task   func(string, string, string) (instancewire.TaskResult, error)
}

func (w *consoleWire) ReadTerminalOutput(_ context.Context, _, _, _, run string, after uint64, wait time.Duration) (instancewire.TerminalOutputPage, error) {
	w.wait = wait
	return w.read(run, after)
}
func (w *consoleWire) SendTerminalCommand(_ context.Context, _, _, _, run, text string) (uint64, error) {
	return w.send(run, text)
}
func (w *consoleWire) Submit(_ context.Context, _, _, action, key string, in map[string]any) (string, error) {
	return w.submit(action, key, in)
}
func (w *consoleWire) Task(_ context.Context, _, _, action, key, id string) (instancewire.TaskResult, error) {
	return w.task(action, key, id)
}

func consoleFixture(t *testing.T, mode string) (*Service, *consoleWire, Actor, Record) {
	t.Helper()
	s, base, a, in := catalogFixture(t)
	a.User.Role = "user"
	s.now = time.Now
	history, err := audit.Open(filepath.Join(t.TempDir(), "console.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { history.Close() })
	s.history = history
	w := &consoleWire{catalogTestWire: base}
	s.wire = w
	r := Record{ID: operationID(), Name: "游戏", NodeID: in.NodeID, Provider: catalogProvider(mode), RemoteID: w.saveID, Mode: mode, MemberIDs: []int64{a.User.ID}}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, State: "running", Mode: mode, RunMode: mode, RunID: operationID(), Terminal: mode != "native", RunManagedStdin: mode == "native"}
	w.c.ByMode[mode] = instancewire.ModeCaps{ManagedStdin: mode == "native", SendCommand: true}
	return s, w, a, r
}

func TestGetTerminalOutputUsesRunAndRechecksAssignment(t *testing.T) {
	s, w, a, r := consoleFixture(t, "docker")
	ctx := t.Context()
	revoke := false
	w.read = func(run string, after uint64) (instancewire.TerminalOutputPage, error) {
		if run != w.snap.RunID {
			t.Fatal(run)
		}
		if after > 1 {
			return instancewire.TerminalOutputPage{}, status.Error(codes.InvalidArgument, "游标超出")
		}
		if revoke {
			r.MemberIDs = nil
			if err := s.update(ctx, r); err != nil {
				t.Fatal(err)
			}
		}
		return instancewire.TerminalOutputPage{NextAfterSequence: "1", Chunks: []instancewire.TerminalOutputChunk{{Sequence: "1", Data: []byte("hello")}}}, nil
	}
	for _, state := range []string{"running", "stopped"} {
		w.snap.State = state
		page, err := s.GetTerminalOutput(ctx, a, r.ID, "", "", 0)
		if err != nil || page.RunID != w.snap.RunID || page.Mode != "docker" || len(page.Chunks) != 1 {
			t.Fatal(page, err)
		}
	}
	for _, q := range [][2]string{{"", "0"}, {w.snap.RunID, "2"}, {w.snap.RunID, "-1"}, {"bad", ""}} {
		if _, err := s.GetTerminalOutput(ctx, a, r.ID, q[0], q[1], 0); !errors.Is(err, ErrInvalid) {
			t.Fatal(q, err)
		}
	}
	revoke = true
	for range 2 {
		page, err := s.GetTerminalOutput(ctx, a, r.ID, w.snap.RunID, "1", 0)
		if !errors.Is(err, ErrNotFound) || len(page.Chunks) != 0 {
			t.Fatal(page, err)
		}
	}
	if entries, err := s.history.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestGetTerminalOutputStoppedPTYAndNative(t *testing.T) {
	s, w, a, r := consoleFixture(t, "pty")
	w.snap.State = "stopped"
	w.read = func(string, uint64) (instancewire.TerminalOutputPage, error) {
		return instancewire.TerminalOutputPage{}, status.Error(codes.FailedPrecondition, "run is not active")
	}
	if _, err := s.GetTerminalOutput(t.Context(), a, r.ID, "", "", 0); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	w.snap.RunMode = "native"
	if _, err := s.GetTerminalOutput(t.Context(), a, r.ID, "", "", 0); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "getInstanceLogs") {
		t.Fatal(err)
	}
}

func TestSendConsoleCommandTerminalAudit(t *testing.T) {
	for _, mode := range []string{"docker", "pty"} {
		t.Run(mode, func(t *testing.T) {
			s, w, a, r := consoleFixture(t, mode)
			ctx := t.Context()
			const secret = "say 私密正文"
			calls := 0
			w.send = func(run, text string) (uint64, error) {
				calls++
				if run != w.snap.RunID || text != secret {
					t.Fatal("派发参数不符")
				}
				if calls == 2 {
					return 0, errors.New(secret)
				}
				return 1, nil
			}
			for _, delivery := range []string{"accepted", "needsReview"} {
				out, err := s.SendConsoleCommand(ctx, a, r.ID, ConsoleInput{Text: secret})
				if err != nil || out.Delivery != delivery || !catalogRemoteID(out.RequestID) || out.RunID != w.snap.RunID || out.Mode != mode || (out.BytesWritten == len(secret)+1) != (delivery == "accepted") {
					t.Fatal(out, err)
				}
				entries, err := s.history.List(ctx, 0, 0, 10)
				if err != nil || len(entries) != calls {
					t.Fatal(entries, err)
				}
				entry, err := s.history.Get(ctx, entries[0].ID, 0)
				if err != nil || entry.Operation != "sendInstanceConsoleCommand" || entry.Outcome != delivery || entry.OperationLabel != "向实例发送控制台命令：「游戏」" || entry.TargetID != strings.Join([]string{r.NodeID, r.ID, out.RunID, out.RequestID}, "/") || strings.Contains(fmt.Sprint(entry), secret) {
					t.Fatal(entry, err)
				}
			}
			if calls != 2 {
				t.Fatal(calls)
			}
		})
	}
}

func TestSendConsoleCommandRejectsBeforeDispatch(t *testing.T) {
	s, w, a, r := consoleFixture(t, "native")
	ctx := t.Context()
	check := func(in ConsoleInput, want error) {
		t.Helper()
		if _, err := s.SendConsoleCommand(ctx, a, r.ID, in); !errors.Is(err, want) {
			t.Fatal(err)
		}
	}
	for _, text := range []string{"", "a\nb", "a\rb", "a\x00b", strings.Repeat("字", 1366), string([]byte{255})} {
		check(ConsoleInput{Text: text}, ErrInvalid)
	}
	check(ConsoleInput{Text: "x", RequestID: new("bad")}, ErrInvalid)
	check(ConsoleInput{Text: "x", RunID: new(operationID())}, ErrConflict)
	in := ConsoleInput{Text: "x"}
	w.snap.RunManagedStdin = false
	check(in, ErrConflict)
	w.snap.RunManagedStdin = true
	w.snap.State = "stopped"
	check(in, ErrConflict)
	w.snap.State = "running"
	if err := s.db.SetNodeMaintenance(ctx, r.NodeID, true); err != nil {
		t.Fatal(err)
	}
	check(in, store.ErrNodeMaintenance)
	a.User.Role = "admin"
	r.Deleting = true
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	check(in, ErrConflict)
}

func TestSendConsoleCommandNativeDelivery(t *testing.T) {
	s, w, a, r := consoleFixture(t, "native")
	in := ConsoleInput{Text: "^c", RunID: &w.snap.RunID}
	calls := 0
	w.submit = func(action, key string, payload map[string]any) (string, error) {
		calls++
		if action != "instance.sendCommand" || key != *in.RequestID || payload["instanceId"] != r.RemoteID || payload["runId"] != w.snap.RunID || payload["text"] != in.Text {
			t.Fatal("提交参数不符")
		}
		return "task", nil
	}
	for i, delivery := range []string{"written", "partial", "not_written", "disconnect"} {
		in.RequestID = new(operationID())
		polls := 0
		w.task = func(action, key, id string) (instancewire.TaskResult, error) {
			polls++
			if action != "instance.sendCommand" || key != *in.RequestID || id != "task" {
				t.Fatal(action, key, id)
			}
			if delivery == "disconnect" {
				return instancewire.TaskResult{}, errors.New(in.Text)
			}
			if polls == 1 {
				return instancewire.TaskResult{State: "running"}, nil
			}
			n := map[string]float64{"written": 3, "partial": 1, "not_written": 0}[delivery]
			return instancewire.TaskResult{State: "succeeded", Result: map[string]any{"instanceId": r.RemoteID, "runId": w.snap.RunID, "delivery": delivery, "bytesWritten": n}}, nil
		}
		out, err := s.SendConsoleCommand(t.Context(), a, r.ID, in)
		if calls != i+1 || out.RequestID != *in.RequestID {
			t.Fatal(calls, out)
		}
		switch delivery {
		case "written":
			if err != nil || out.Delivery != "accepted" || out.BytesWritten != 3 {
				t.Fatal(out, err)
			}
		case "not_written":
			if !errors.Is(err, ErrConflict) || strings.Contains(err.Error(), in.Text) {
				t.Fatal(err)
			}
		default:
			if err != nil || out.Delivery != "needsReview" || out.BytesWritten != 0 {
				t.Fatal(out, err)
			}
		}
	}
}

func TestTerminalOutputHistoricalPTYAfterNativeRestart(t *testing.T) {
	s, w, a, r := consoleFixture(t, "native")
	r.RunID, r.RunMode = w.snap.RunID, "native"
	if err := s.update(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	old := operationID()
	calls := 0
	w.read = func(run string, after uint64) (instancewire.TerminalOutputPage, error) {
		calls++
		if run != old || after != 3 {
			t.Fatal(run, after)
		}
		if calls == 1 {
			return instancewire.TerminalOutputPage{}, status.Error(codes.FailedPrecondition, "run is not active")
		}
		return instancewire.TerminalOutputPage{}, nil
	}
	if _, err := s.GetTerminalOutput(t.Context(), a, r.ID, old, "3", 2000); !errors.Is(err, ErrConflict) || calls != 1 || w.wait != 2*time.Second {
		t.Fatal(err, calls, w.wait)
	}
	if page, err := s.GetTerminalOutput(t.Context(), a, r.ID, old, "3", 0); err != nil || page.Mode != "pty" || page.RunID != old {
		t.Fatal(page, err)
	}
	for _, q := range [][2]string{{r.RunID, "0"}, {"", ""}} {
		if _, err := s.GetTerminalOutput(t.Context(), a, r.ID, q[0], q[1], 0); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
	for _, ms := range []int{-1, 99, 4001} {
		if _, err := s.GetTerminalOutput(t.Context(), a, r.ID, old, "3", ms); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatal(calls)
	}
}

type capturingConsoleWire struct {
	*consoleWire
	capture func() instancewire.TerminalCommandCapture
}

func (w *capturingConsoleWire) SendTerminalCommandWithOutput(context.Context, string, string, string, string, string, time.Duration) (instancewire.TerminalCommandCapture, error) {
	return w.capture(), nil
}

func TestSendConsoleCommandRechecksAssignmentAfterCapture(t *testing.T) {
	s, w, a, r := consoleFixture(t, "docker")
	ctx := t.Context()
	in := ConsoleInput{Text: "say test"}
	revoke := false
	s.wire = &capturingConsoleWire{w, func() instancewire.TerminalCommandCapture {
		if revoke {
			r.MemberIDs = nil
			if err := s.update(ctx, r); err != nil {
				t.Fatal(err)
			}
		}
		return instancewire.TerminalCommandCapture{
			AcceptedInputID: 1, NextAfterSequence: "8", OutputTruncated: true, Exited: true, ExitCode: new(int32(1)),
			Chunks: []instancewire.TerminalOutputChunk{{Sequence: "8", Data: []byte("hello")}},
		}
	}}
	for _, revoke = range []bool{false, true} {
		out, err := s.SendConsoleCommand(ctx, a, r.ID, in)
		if err != nil || out.Delivery != "accepted" || out.BytesWritten != len(in.Text)+1 {
			t.Fatal(out, err)
		}
		if revoke {
			if len(out.Chunks) != 0 || out.NextAfterSequence != "" || out.OutputTruncated || out.Exited || out.ExitCode != nil {
				t.Fatalf("撤权后仍返回终端输出 %+v", out)
			}
		} else if len(out.Chunks) != 1 || out.NextAfterSequence != "8" || !out.OutputTruncated || !out.Exited || out.ExitCode == nil {
			t.Fatalf("有效成员未收到终端输出 %+v", out)
		}
	}
}
