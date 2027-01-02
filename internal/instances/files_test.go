package instances

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type filesTestGateway struct {
	*catalogTestWire
	task        func(node, plugin, action, request, task string) (instancewire.TaskResult, error)
	transfer    func(string, string, map[string]any, bool, bool, time.Time, time.Time, uint64, string) (instancewire.FileTicket, error)
	transferGet func(string, string) (*pb.TransferStatus, error)
}

func (g filesTestGateway) Task(_ context.Context, node, plugin, action, request, task string) (instancewire.TaskResult, error) {
	return g.task(node, plugin, action, request, task)
}
func (g filesTestGateway) CreateFileTransfer(_ context.Context, node, p string, b map[string]any, up, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
	return g.transfer(node, p, b, up, secure, now, until, rate, revision)
}
func (g filesTestGateway) FileTransferStatus(_ context.Context, node, id string) (*pb.TransferStatus, error) {
	return g.transferGet(node, id)
}

func fileFixture(t *testing.T) (*Service, *filesTestGateway, Actor, string, Record, map[string]any) {
	t.Helper()
	s, w, _, in := catalogFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	s.now = func() time.Time { return now }
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "authorized"
	u, err := s.db.CreateUser("普通用户", "fixture-password-1", "user")
	if err != nil {
		t.Fatal(err)
	}
	user, token, err := s.db.Login(u.Username, "fixture-password-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	session, err := s.db.InstanceSessionID(t.Context(), token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	a := Actor{User: user, SessionID: session, Recheck: func() error { _, err := s.db.Session(token); return err }}
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, NodeName: "节点甲", Provider: instancewire.Native, RemoteID: w.saveID, Name: "实例甲", WorkDir: in.WorkDir, MemberIDs: []int64{u.ID}, ExpiresAt: new(now.Add(15 * time.Minute))}
	binding := map[string]any{"hostPath": in.WorkDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}
	r.Directories = []Directory{{Path: r.WorkDir, Binding: binding}}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Mode: "native", Config: map[string]any{"cwd": r.WorkDir}}
	gw := &filesTestGateway{catalogTestWire: w}
	s.wire = gw
	return s, gw, a, token, r, binding
}

func TestInstanceFileDeletionRequiresMatchingKindAndTextIsLimited(t *testing.T) {
	in := FileOperationInput{RequestID: uuid.NewString(), Action: "delete", Path: "data"}
	if _, _, err := in.params(); !errors.Is(err, ErrInvalid) {
		t.Fatal("删除应确认条目种类", err)
	}
	in.Kind = "file"
	if p, task, err := in.params(); err != nil || task || p["kind"] != "file" {
		t.Fatal(p, task, err)
	}
	in.Kind = "directory"
	if p, task, err := in.params(); err != nil || !task || p["kind"] != "directory" {
		t.Fatal(p, task, err)
	}
	in = FileOperationInput{RequestID: uuid.NewString(), Action: "writeText", Path: "a.ini", Revision: "rev", Text: new(strings.Repeat("x", maxText))}
	if _, _, err := in.params(); err != nil {
		t.Fatal(err)
	}
	*in.Text += "x"
	if _, _, err := in.params(); !errors.Is(err, ErrInvalid) {
		t.Fatal("超限文本必须拒绝", err)
	}
}

func TestInstanceFileAuthorizationAndMetadata(t *testing.T) {
	s, w, a, _, r, bind := fileFixture(t)
	scopedCalls := 0
	w.call = func(action, _ string, params map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			if params["path"] != r.WorkDir || params["view"] != "host" {
				t.Fatal(params)
			}
			return map[string]any{"nodeId": r.NodeID, "binding": bind}, nil
		case fileAction:
			scopedCalls++
			if !reflect.DeepEqual(params["scope"], bind) {
				t.Fatal(params)
			}
			if params["operation"] == "readText" {
				return map[string]any{"text": "原文", "revision": "v1"}, nil
			}
			return map[string]any{"entries": []any{map[string]any{"name": "settings.ini", "kind": "file", "size": "18446744073709551615", "modifiedAt": "2026-12-09T00:00:00Z", "path": "/secret/settings.ini"}}}, nil
		}
		t.Fatal(action)
		return nil, nil
	}
	ctx := t.Context()
	for _, p := range []string{"../other", "a/../other", "/etc", `C:\file`, `a\b`, "a//b", "a/", "a:stream", "nul\x00"} {
		if _, err := s.ListFiles(ctx, a, r.ID, p, "", ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("越界路径应拒绝：%q %v", p, err)
		}
	}
	page, err := s.ListFiles(ctx, a, r.ID, "", "", "")
	if err != nil || page.ScopeVersion == "" || len(page.Entries) != 1 || page.Entries[0].Size != "18446744073709551615" || page.Entries[0].ModifiedMS == nil {
		t.Fatal(page, err)
	}
	if _, err := s.ReadFileText(ctx, a, r.ID, "settings.ini", "stale"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	text, err := s.ReadFileText(ctx, a, r.ID, "settings.ini", page.ScopeVersion)
	if err != nil || text.Text != "原文" || text.Revision != "v1" {
		t.Fatal(text, err)
	}
	other := Record{ID: uuid.NewString(), NodeID: r.NodeID, Provider: r.Provider, RemoteID: uuid.NewString(), WorkDir: r.WorkDir + "/shared"}
	if err := s.put(ctx, other); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListFiles(ctx, a, r.ID, "", "", ""); !errors.Is(err, ErrConflict) {
		t.Fatal("不得允许访问未被分配实例的重叠目录", err)
	}
	r.MemberIDs = nil
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListFiles(ctx, a, r.ID, "", "", ""); !errors.Is(err, ErrNotFound) || scopedCalls != 2 {
		t.Fatal("撤权后不得向 Agent 读取", scopedCalls, err)
	}
}

func TestInstanceFileUnknownCopyReconcilesOriginalTaskAndAudits(t *testing.T) {
	s, w, a, _, r, binding := fileFixture(t)
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { history.Close() })
	s.history = history
	id := uuid.NewString()
	var dispatched int
	w.call = func(action, key string, _ map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			dispatched++
			if key != id {
				t.Fatal(key)
			}
			return nil, status.Error(codes.Unavailable, "节点回执丢失，包含不应透出的私有路径")
		}
		t.Fatal(action)
		return nil, nil
	}
	w.task = func(node, plugin, action, key, task string) (instancewire.TaskResult, error) {
		if node != r.NodeID || plugin != instancewire.Files || action != fileTask || key != id || task != "" {
			t.Fatal(node, plugin, action, key, task)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: "node-id"}, nil
	}
	ctx := t.Context()
	in := FileOperationInput{RequestID: id, ScopeVersion: (fileScope{binding: binding}).version(r.ID), Action: "copy", Path: "a.cfg", Target: "backups/a.cfg"}
	if v, err := s.FileOperation(ctx, a, r.ID, in); err != nil || v.Status != opReview || v.ID != id || strings.Contains(v.Message, "私有路径") {
		t.Fatal(v, err)
	}
	if v, err := s.FileOperation(ctx, a, r.ID, in); err != nil || v.Status != opReview || dispatched != 1 {
		t.Fatal(v, err, dispatched)
	}
	in.Target = "another.cfg"
	if _, err := s.FileOperation(ctx, a, r.ID, in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err := s.FileOperationStatus(ctx, a, uuid.NewString(), id); !errors.Is(err, ErrNotFound) {
		t.Fatal("其他实例不可读原文件任务", err)
	}
	for range 2 {
		if v, err := s.FileOperationStatus(ctx, a, r.ID, id); err != nil || v.Status != opCompleted || dispatched != 1 {
			t.Fatal(v, err, dispatched)
		}
	}
	rows, err := history.List(ctx, 0, 0, 10)
	if err != nil || len(rows) != 2 || rows[0].Operation != "copyInstanceFile" || rows[0].Outcome != "结果：completed" || !strings.Contains(rows[0].OperationLabel, r.Name) {
		t.Fatal(rows, err)
	}
}

func TestInstanceFileMoveAcceptsSyncAndAsyncReceipts(t *testing.T) {
	s, w, a, _, r, binding := fileFixture(t)
	ctx := t.Context()
	calls, checks := 0, 0
	var directoryRequest string
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			calls++
			if m["operation"] != "move" || m["target"] != "new/"+str(m, "path") {
				t.Fatal(m)
			}
			if m["path"] == "directory" {
				directoryRequest = key
				return map[string]any{"taskId": "node-move-task"}, nil
			}
			return map[string]any{}, nil
		}
		t.Fatalf("非预期的节点操作：%s", action)
		return nil, nil
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		checks++
		if node != r.NodeID || plugin != instancewire.Files || action != fileTask || request != directoryRequest || task != "node-move-task" {
			t.Fatal(node, plugin, action, request, task)
		}
		return instancewire.TaskResult{State: "succeeded", TaskID: task}, nil
	}
	for _, path := range []string{"file.cfg", "directory"} {
		in := FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: (fileScope{binding: binding}).version(r.ID), Action: "move", Path: path, Target: "new/" + path}
		want := opCompleted
		if path == "directory" {
			want = opPending
		}
		for range 2 {
			if v, err := s.FileOperation(ctx, a, r.ID, in); err != nil || v.ID != in.RequestID || v.Status != want {
				t.Fatal(v, err)
			}
		}
		if v, err := s.FileOperationStatus(ctx, a, r.ID, in.RequestID); err != nil || v.Status != opCompleted {
			t.Fatal(v, err)
		}
	}
	if calls != 2 || checks != 1 {
		t.Fatal("同步不轮询、异步仅核对原号，均不重复派发", calls, checks)
	}
}

func TestInstanceFilePollingDoesNotDeferBackgroundCheck(t *testing.T) {
	s, w, a, _, record, _ := fileFixture(t)
	ctx := t.Context()
	r := newFileReceipt(a, instanceFileTarget(record), uuid.NewString(), "extract")
	r.TaskID, r.Status, r.Message, r.CheckTask, r.TrackTask = "original-task", opRunning, "节点正在处理原文件任务", true, true
	now := s.now()
	if added, err := s.addFileReceipt(ctx, r, now.Add(time.Hour), &now); err != nil || !added {
		t.Fatal(added, err)
	}
	w.task = func(_, _, _ string, requestID, taskID string) (instancewire.TaskResult, error) {
		if requestID != r.ID || taskID != r.TaskID {
			t.Fatal("只可核对原操作", requestID, taskID)
		}
		return instancewire.TaskResult{State: "running", TaskID: r.TaskID}, nil
	}
	for range 2 {
		if got, err := s.FileOperationStatus(ctx, a, record.ID, r.ID); err != nil || got.Status != opRunning {
			t.Fatal(got, err)
		}
	}
	if due, err := s.db.DueInstanceFileReceipts(ctx, now); err != nil || len(due) != 1 {
		t.Fatal("前台查询应保留原后台检查时刻", len(due), err)
	}
	s.observeFileTask(ctx, r, true)
	if due, err := s.db.DueInstanceFileReceipts(ctx, now); err != nil || len(due) != 0 {
		t.Fatal("后台完成核对后应安排下一次检查", len(due), err)
	}
	w.task = func(_, _, _, _, taskID string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded", TaskID: taskID}, nil
	}
	if got, err := s.FileOperationStatus(ctx, a, record.ID, r.ID); err != nil || got.Status != opCompleted {
		t.Fatal(got, err)
	}
	if final, err := s.readFileReceipt(ctx, r.ID); err != nil || final.Status != opCompleted || final.CheckTask {
		t.Fatal("读到终态仍须持久化原回执", final, err)
	}
}

func TestInstanceFileRepairUsesStoredOutcomeWithoutContactingNode(t *testing.T) {
	s, _, a, _, record, _ := fileFixture(t)
	ctx := t.Context()
	for _, tc := range []struct {
		outcome, want string
		checkTask     bool
	}{
		{opCompleted, "succeeded", false},
		{opFailed, "failed", false},
		{opRunning, "running", true},
	} {
		r := newFileReceipt(a, instanceFileTarget(record), uuid.NewString(), "archive")
		r.Status, r.TrackTask, r.CheckTask, r.FilePath = opRunning, true, tc.checkTask, "versions"
		task, err := s.db.SyncExternalTask(ctx, *fileOperationTaskUpdate(r))
		if err != nil {
			t.Fatal(err)
		}
		// 重建旧版遗留的差异：回执已经写好，但卡片仍是 50%。
		r.Status = tc.outcome
		if added, err := s.addFileReceipt(ctx, r, s.now().Add(time.Hour), s.nextFileTaskCheck(r)); err != nil || !added {
			t.Fatal(added, err)
		}
		if err := s.repairFileOperationTasks(ctx); err != nil {
			t.Fatal(err)
		}
		got, err := s.db.GetTask(ctx, task.ID)
		if err != nil || got.Status != tc.want || (tc.want == "succeeded" && got.Progress != 100) {
			t.Fatal(got, err)
		}
	}
}

func TestInstanceFileTransferNeverRenewsRevokedSession(t *testing.T) {
	t.Run("browser", func(t *testing.T) { testRevokedTransferCredential(t, false) })
	t.Run("mcp", func(t *testing.T) { testRevokedTransferCredential(t, true) })
}

func testRevokedTransferCredential(t *testing.T, mcp bool) {
	s, w, a, token, r, binding := fileFixture(t)
	var key store.APIKey
	if mcp {
		var err error
		key, err = s.db.CreateAPIKey(a.User.ID, token, "mcp")
		if err != nil {
			t.Fatal(err)
		}
		a.SessionID, err = s.db.InstanceAPIKeyID(t.Context(), key.Key, a.User.ID)
		if err != nil {
			t.Fatal(err)
		}
		a.Recheck = func() error { return s.db.CheckInstanceSession(t.Context(), a.SessionID, a.User.ID) }
		r.ExpiresAt = nil
		if err := s.put(t.Context(), r); err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	var renewed, revoked int
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case "file.instanceTransferRenew":
			renewed++
		case "file.instanceTransferRevoke":
			revoked++
		default:
			t.Fatal(action)
		}
		return map[string]any{}, nil
	}
	if _, _, err := s.db.SetNodeUserFileDownloadLimit(ctx, r.NodeID, 512); err != nil {
		t.Fatal(err)
	}
	w.transfer = func(node, p string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		expected := now.Add(fileAPIKeyTransferLimit)
		if r.ExpiresAt != nil {
			expected = *r.ExpiresAt
		}
		if node != r.NodeID || p != "x.dat" || !upload || secure || rate != 0 || !reflect.DeepEqual(scope, binding) || !until.Equal(expected) {
			t.Fatal(node, p, upload, secure, rate, scope, until, expected)
		}
		return instancewire.FileTicket{ID: "direct-id", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		if node != r.NodeID || id != "direct-id" {
			t.Fatal(node, id)
		}
		if revoked > 0 {
			return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_FAILED, Error: "实例传输已撤销"}, nil
		}
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_IN_PROGRESS, BytesTransferred: 44}, nil
	}
	view, err := s.IssueFileTransfer(ctx, a, r.ID, FileTransferInput{Path: "x.dat", Direction: "upload", ScopeVersion: (fileScope{binding: binding}).version(r.ID)}, false)
	if err != nil || view.ID == "direct-id" || !fileUUID(view.ID) {
		t.Fatal(view, err)
	}
	data, err := s.db.InstanceFileReceipt(ctx, view.ID, s.now())
	if err != nil || strings.Contains(string(data), view.URL) || strings.Contains(string(data), token) {
		t.Fatal("回执必须不含原始票据或登录令牌", err)
	}
	if st, err := s.TransferStatus(ctx, a, r.ID, view.ID); err != nil || st.Status != opRunning || st.BytesTransferred != "44" {
		t.Fatal(st, err)
	}
	s.renewFileTransfer(ctx, view.ID)
	if renewed != 1 || revoked != 0 {
		t.Fatal(renewed, revoked)
	}
	if mcp {
		if _, err := s.db.RevokeAPIKey(a.User.ID, key.ID); err != nil {
			t.Fatal(err)
		}
	} else if err := s.db.RevokeSession(token); err != nil {
		t.Fatal(err)
	}
	s.renewFileTransfer(ctx, view.ID)
	if renewed != 1 || revoked != 1 {
		t.Fatal(renewed, revoked)
	}
	got, err := s.readFileReceipt(ctx, view.ID)
	if err != nil || got.TransferState == nil || !strings.Contains(got.TransferState.Message, "已撤销") {
		t.Fatal("撤销后须报告真实原因", got.TransferState, err)
	}
	if _, err := s.TransferStatus(ctx, a, r.ID, view.ID); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatal(err)
	}
}
