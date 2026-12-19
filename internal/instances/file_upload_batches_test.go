package instances

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestFileUploadBatchFileLimitAndExtractionTargets(t *testing.T) {
	in := FileUploadBatchInput{RequestID: uuid.NewString(), DirectoryRequestIDs: []string{uuid.NewString()}}
	for i := range 100 {
		in.Paths = append(in.Paths, fmt.Sprintf("data/%d", i))
	}
	if err := in.validate(); err != nil {
		t.Fatal(err)
	}
	in.Paths = append(in.Paths, "data/too-many")
	if err := in.validate(); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "压缩") {
		t.Fatal(err)
	}
	for _, target := range []string{"", "known/nested"} {
		operation := FileOperationInput{RequestID: uuid.NewString(), Action: "extract", Path: "test.zip", Target: target, Format: "zip"}
		if params, _, err := operation.params(); err != nil || params["target"] != target {
			t.Fatal(params, err)
		}
		operation.Path, operation.Target, operation.Format = "", "", ""
		operation.Items = []FileBatchItem{{Path: "a.zip", Target: target, Format: "zip"}, {Path: "b.zip", Target: target, Format: "zip"}}
		if _, _, err := operation.params(); err != nil {
			t.Fatal(target, err)
		}
		operation.Action, operation.Items[0].Format, operation.Items[1].Format = "move", "", ""
		if _, _, err := operation.params(); !errors.Is(err, ErrInvalid) {
			t.Fatal("移动不能共用目标", target, err)
		}
	}
}

func TestFileUploadBatchKeepsOneCardAcrossConcurrentIssuanceAndClose(t *testing.T) {
	s, wire, a, _, r, binding := fileFixture(t)
	other := New(s.db, wire, nil, nil)
	other.now = s.now
	ctx := t.Context()
	dirID := uuid.NewString()
	wire.call = func(action, id string, params map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "batchVersion": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			if id != dirID || params["action"] != "upload" || params["batchId"] != nil {
				t.Error("节点只应收到原目录请求", id, params)
			}
			return map[string]any{"taskId": "node-dir"}, nil
		default:
			return nil, fmt.Errorf("未知节点动作 %s", action)
		}
	}
	wire.task = func(_, _, _, _, id string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{TaskID: id, State: "succeeded", Result: map[string]any{"results": []any{map[string]any{"index": float64(0), "status": "completed"}}}}, nil
	}
	input := FileUploadBatchInput{RequestID: uuid.NewString(), ScopeVersion: (fileScope{binding: binding}).version(r.ID),
		Paths: []string{"mods/a.jar", "mods/b.jar"}, DirectoryRequestIDs: []string{dirID}}
	if mode, err := s.db.PanelNodeMode(ctx); err != nil || mode.Mode != store.SingleNode || mode.SingleNodeID != r.NodeID {
		t.Fatal(mode, err)
	}
	if view, err := s.CreateFileUploadBatch(ctx, a, r.ID, input); err != nil || view.ID != input.RequestID || view.Status != opPending {
		t.Fatal(view, err)
	}
	if err := s.db.AddNode(ctx, store.Node{ID: uuid.NewString(), Name: "另一个节点", Endpoint: "http://other.invalid"}, s.now()); err != nil {
		t.Fatal(err)
	}
	if mode, err := s.db.PanelNodeMode(ctx); err != nil || mode.Mode != store.MultiNode || mode.NodeCount != 2 {
		t.Fatal(mode, err)
	}
	cards, err := s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].Type != "instance-file.upload-batch" {
		t.Fatal(cards, err)
	}
	cardID := cards[0].ID
	if _, err := s.FileOperation(ctx, a, r.ID, FileOperationInput{RequestID: dirID, ScopeVersion: input.ScopeVersion, BatchID: input.RequestID,
		Action: "upload", Items: []FileBatchItem{{Path: "mods", Kind: "directory"}}}); err != nil {
		t.Fatal(err)
	}
	if view, err := s.FileOperationStatus(ctx, a, r.ID, dirID); err != nil || view.Status != opCompleted {
		t.Fatal(view, err)
	}

	entered, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	var calls atomic.Int32
	wire.transfer = func(node, path string, _ map[string]any, _ bool, _ bool, now, _ time.Time, _ uint64, _ string) (instancewire.FileTicket, error) {
		if calls.Add(1) != 1 || node != r.NodeID || path != input.Paths[0] {
			return instancewire.FileTicket{}, errors.New("重复或错目标签票")
		}
		close(entered)
		<-release
		return instancewire.FileTicket{ID: "node-ticket", URL: "http://node.test/ticket", ExpiresAt: now.Add(time.Minute)}, nil
	}
	wire.transferGet = func(_, _ string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{State: pb.TransferState_TRANSFER_STATE_COMPLETE, BytesTransferred: 4}, nil
	}
	first := FileTransferInput{Path: input.Paths[0], Direction: "upload", BatchID: input.RequestID, ScopeVersion: input.ScopeVersion}
	type result struct {
		ticket FileTransferTicket
		err    error
	}
	finished := make(chan result, 1)
	go func() {
		ticket, err := s.IssueFileTransfer(ctx, a, r.ID, first, false)
		finished <- result{ticket, err}
	}()
	select {
	case <-entered:
	case got := <-finished:
		t.Fatalf("未进入原签票：%+v", got)
	case <-time.After(5 * time.Second):
		t.Fatal("等待原签票超时")
	}
	if _, err := other.IssueFileTransfer(ctx, a, r.ID, first, false); !errors.Is(err, ErrConflict) {
		t.Fatal("第二个服务不能再次签票", err)
	}
	if view, err := other.FinishFileUploadBatch(ctx, a, r.ID, input.RequestID); err != nil || view.Status != opRunning || !*view.BatchClosed {
		t.Fatal(view, err)
	}
	second := first
	second.Path = input.Paths[1]
	if _, err := other.IssueFileTransfer(ctx, a, r.ID, second, false); !errors.Is(err, ErrConflict) {
		t.Fatal("已关闭的批次不能新增子项", err)
	}
	unblock()
	got := <-finished
	if got.err != nil || !fileUUID(got.ticket.ID) || calls.Load() != 1 {
		t.Fatal(got, calls.Load())
	}
	if original, err := other.TransferStatus(ctx, a, r.ID, got.ticket.ID); err != nil || original.Status != opCompleted {
		t.Fatal(original, err)
	}
	view, err := other.FileOperationStatus(ctx, a, r.ID, input.RequestID)
	if err != nil || view.Status != opFailed || len(view.Uploads) != 2 || view.Uploads[0].ID != got.ticket.ID || view.Uploads[0].Status != opCompleted || view.Uploads[1].Status != "notSubmitted" {
		t.Fatal(view, err)
	}
	cards, err = s.db.ListTasks(ctx, a.User.ID, 0, 10)
	if err != nil || len(cards) != 1 || cards[0].ID != cardID || cards[0].Status != "failed" {
		t.Fatal(cards, err)
	}
}
