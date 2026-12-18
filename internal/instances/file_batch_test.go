package instances

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestInstanceFileBatchInputBoundaries(t *testing.T) {
	base := FileOperationInput{RequestID: uuid.NewString(), Action: "extract", Items: []FileBatchItem{{Path: "備份.tar.gz", Format: "tar.gz"}}}
	params, task, err := base.params()
	if err != nil || !task || params["operation"] != "batch" || params["items"].([]any)[0].(map[string]any)["target"] != "" {
		t.Fatal(params, task, err)
	}
	base.Decisions = []FileBatchDecision{{Index: new(0), Path: "world/data", Revision: "original", Action: "skip"}}
	if _, _, err = base.params(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*FileOperationInput){
		func(in *FileOperationInput) { in.Preview = true },
		func(in *FileOperationInput) { in.Items = nil },
		func(in *FileOperationInput) { in.Items = []FileBatchItem{} },
		func(in *FileOperationInput) { in.Path = "legacy" },
		func(in *FileOperationInput) { in.Items[0].Target = "different" },
		func(in *FileOperationInput) { in.Decisions[0].Index = nil },
		func(in *FileOperationInput) { in.Decisions[0].Path = "../escape" },
		func(in *FileOperationInput) { in.Decisions[0].Revision = strings.Repeat("x", 257) },
		func(in *FileOperationInput) { in.Decisions = append(in.Decisions, in.Decisions[0]) },
	} {
		in := base
		in.Items = []FileBatchItem{base.Items[0]}
		in.Decisions = []FileBatchDecision{base.Decisions[0]}
		change(&in)
		if _, _, err := in.params(); !errors.Is(err, ErrInvalid) {
			t.Fatal(in, err)
		}
	}
	upload := FileOperationInput{RequestID: base.RequestID, Action: "upload", Preview: true, Items: []FileBatchItem{
		{Path: "files", Kind: "directory"}, {Path: "files/file", Kind: "file"},
	}}
	if _, ok, err := upload.params(); err != nil || !ok {
		t.Fatal(ok, err)
	}
	upload.Preview = false
	if _, _, err := upload.params(); !errors.Is(err, ErrInvalid) {
		t.Fatal("上传文件不能走目录准备任务", err)
	}
	upload.Items = upload.Items[:1]
	if _, ok, err := upload.params(); err != nil || !ok {
		t.Fatal(ok, err)
	}
}

func TestInstanceFileBatchCapabilitiesAndVersionedUploadStayOnOriginalNode(t *testing.T) {
	s, w, actor, _, first, binding := fileFixture(t)
	ctx := t.Context()
	wantedNode := first.NodeID
	batch := float64(0)
	w.call = func(action, _ string, p map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "batchVersion": batch, "nodeId": wantedNode, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": wantedNode, "binding": binding}, nil
		case fileAction:
			if p["operation"] == "list" {
				return map[string]any{"entries": []any{}}, nil
			}
		}
		t.Fatal("不应派发写操作", action, p)
		return nil, nil
	}
	check := func(r Record) {
		t.Helper()
		page, err := s.ListFiles(ctx, actor, r.ID, "", "", "")
		if err != nil || page.BatchVersion != int(batch) {
			t.Fatal(page, err)
		}
		_, err = s.FileOperation(ctx, actor, r.ID, FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Action: "copy", Items: []FileBatchItem{{Path: "a", Target: "b"}}})
		if !errors.Is(err, ErrConflict) {
			t.Fatal("旧节点不能派发批次", err)
		}
		in := FileTransferInput{Direction: "upload", Path: "world/state", ScopeVersion: page.ScopeVersion, Revision: "preflight"}
		if _, err := s.IssueFileTransfer(ctx, actor, r.ID, in, false); !errors.Is(err, ErrConflict) {
			t.Fatal("旧节点不能签发替换票据", err)
		}
		batch = 1
		page, err = s.ListFiles(ctx, actor, r.ID, "", "", "")
		if err != nil || page.BatchVersion != 1 || page.ScopeVersion != in.ScopeVersion {
			t.Fatal("识别能力不能改变目录证明", page, err)
		}
		calls := 0
		w.transfer = func(node, path string, bound map[string]any, upload, secure bool, now, _ time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
			calls++
			if node != r.NodeID || path != in.Path || !reflect.DeepEqual(bound, binding) || !upload || secure || rate != 0 || revision != in.Revision {
				t.Fatal(node, path, bound, upload, secure, rate, revision)
			}
			return instancewire.FileTicket{ID: "transfer", URL: "http://node.test/opaque", ExpiresAt: now.Add(time.Minute)}, nil
		}
		if ticket, err := s.IssueFileTransfer(ctx, actor, r.ID, in, false); err != nil || ticket.ID == "" || calls != 1 {
			t.Fatal(ticket, err, calls)
		}
		in.Direction = "download"
		if _, err := s.IssueFileTransfer(ctx, actor, r.ID, in, false); !errors.Is(err, ErrInvalid) || calls != 1 {
			t.Fatal("下载不能携带替换版本", err, calls)
		}
	}
	check(first)
	second := first
	second.ID, second.NodeID = uuid.NewString(), uuid.NewString()
	if err := s.db.AddNode(ctx, store.Node{ID: second.NodeID, Name: "节点乙"}, s.now()); err != nil {
		t.Fatal(err)
	}
	if err := s.put(ctx, second); err != nil {
		t.Fatal(err)
	}
	batch, wantedNode = 0, second.NodeID
	check(second)
}

func TestInstanceFileBatchIncompleteReceiptNeverReportsSuccess(t *testing.T) {
	for _, results := range []any{nil, []any{}, []any{
		map[string]any{"index": float64(0), "status": "completed"},
		map[string]any{"index": float64(0), "status": "skipped"},
	}} {
		r := fileReceipt{FileOperationView: FileOperationView{Status: opCompleted}, BatchCount: 2}
		r.readBatchResult(map[string]any{"results": results})
		if r.Status != opReview || len(r.Results) != 0 {
			t.Fatal(r)
		}
	}
}
