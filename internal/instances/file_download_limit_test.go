package instances

import (
	"errors"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestNodeDownloadPolicyForBrowserMCPAndOverlappingSave(t *testing.T) {
	s, w, ordinary, token, r, binding := fileFixture(t)
	ctx := t.Context()
	replyNode := r.NodeID
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": replyNode, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": replyNode, "binding": binding}, nil
		default:
			return nil, errors.New("不应向节点发送额外操作")
		}
	}
	input := func(record Record) FileTransferInput {
		return FileTransferInput{Path: "world.dat", Direction: "download", ScopeVersion: (fileScope{binding: binding}).version(record.ID)}
	}
	issued := func(now time.Time) instancewire.FileTicket {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}
	}
	check := func(record Record, actor Actor, want uint64, rejection error) {
		t.Helper()
		replyNode = record.NodeID
		calls := 0
		w.transfer = func(node, _ string, _ map[string]any, upload, _ bool, now, _ time.Time, rate uint64, _ string) (instancewire.FileTicket, error) {
			calls++
			if node != record.NodeID || upload || rate != want {
				t.Errorf("节点 %s 收到速率 %d，期望节点 %s 收到 %d", node, rate, record.NodeID, want)
			}
			return issued(now), rejection
		}
		out, err := s.IssueFileTransfer(ctx, actor, record.ID, input(record), false)
		if calls != 1 || rejection == nil && (err != nil || out.ID == "") || rejection != nil && (!errors.Is(err, ErrConflict) || out.ID != "") {
			t.Fatal(calls, out, err)
		}
	}
	check(r, ordinary, 0, nil)
	if _, _, err := s.db.SetNodeUserFileDownloadLimit(ctx, r.NodeID, 100); err != nil {
		t.Fatal(err)
	}
	got := make(chan uint64, 1)
	release := make(chan struct{})
	done := make(chan error, 1)
	w.transfer = func(_, _ string, _ map[string]any, _, _ bool, now, _ time.Time, rate uint64, _ string) (instancewire.FileTicket, error) {
		got <- rate
		<-release
		return issued(now), nil
	}
	go func() { _, err := s.IssueFileTransfer(ctx, ordinary, r.ID, input(r), false); done <- err }()
	select {
	case rate := <-got:
		_, _, err := s.db.SetNodeUserFileDownloadLimit(ctx, r.NodeID, 256)
		close(release)
		issueErr := <-done
		if err != nil || issueErr != nil || rate != 100*1024 {
			t.Fatal(rate, err, issueErr)
		}
	case err := <-done:
		close(release)
		t.Fatal("旧票未到达节点", err)
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("等待票据进入节点超时")
	}
	check(r, ordinary, 256*1024, nil)
	other := r
	other.ID, other.NodeID = uuid.NewString(), uuid.NewString()
	if err := s.db.AddNode(ctx, store.Node{ID: other.NodeID, Name: "节点乙"}, s.now()); err != nil {
		t.Fatal(err)
	}
	if err := s.put(ctx, other); err != nil {
		t.Fatal(err)
	}
	check(other, ordinary, 0, nil)
	if _, _, err := s.db.SetNodeUserFileDownloadLimit(ctx, other.NodeID, 42); err != nil {
		t.Fatal(err)
	}
	check(other, ordinary, 42*1024, nil)
	key, err := s.db.CreateAPIKey(ordinary.User.ID, token, "mcp")
	if err != nil {
		t.Fatal(err)
	}
	mcp := ordinary
	mcp.SessionID, err = s.db.InstanceAPIKeyID(ctx, key.Key, mcp.User.ID)
	if err != nil {
		t.Fatal(err)
	}
	mcp.Recheck = func() error { return s.db.CheckInstanceSession(ctx, mcp.SessionID, mcp.User.ID) }
	check(r, mcp, 256*1024, nil)
	check(other, mcp, 42*1024, nil)
	check(r, mcp, 256*1024, instancewire.ErrFileDownloadRateUnsupported)
	const password = "fixture-admin-password"
	if _, err := s.db.CreateUser("admin", password, "admin"); err != nil {
		t.Fatal(err)
	}
	admin, session, err := s.db.Login("admin", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	id, err := s.db.InstanceSessionID(ctx, session, admin.ID)
	if err != nil {
		t.Fatal(err)
	}
	check(r, Actor{User: admin, SessionID: id, Recheck: func() error { return s.db.CheckInstanceSession(ctx, id, admin.ID) }}, 0, nil)
}
