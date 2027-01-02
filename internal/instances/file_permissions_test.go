package instances

import (
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestFilePermissionsParameters(t *testing.T) {
	for _, tt := range []struct {
		name, kind       string
		file, directory  *string
		recursive, valid bool
	}{
		{"普通文件可撤销全部普通权限", "file", new("000"), nil, false, true},
		{"非递归目录", "directory", nil, new("755"), false, true},
		{"递归只改文件", "directory", new("640"), nil, true, true},
		{"递归分别设置", "directory", new("640"), new("750"), true, true},
		{"不能递归文件", "file", new("700"), nil, true, false},
		{"不能省略两种权限", "directory", nil, nil, true, false},
		{"不接受特殊位", "file", new("4755"), nil, false, false},
		{"不接受非八进制", "file", new("789"), nil, false, false},
		{"不能混入另一类型", "directory", new("640"), new("750"), false, false},
		{"不接受其他类型", "other", new("700"), nil, false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			in := FileOperationInput{RequestID: uuid.NewString(), Action: "setPermissions", Path: "entry", Kind: tt.kind, Revision: "rev", FileMode: tt.file, DirectoryMode: tt.directory, Recursive: &tt.recursive}
			p, task, err := in.params()
			if tt.valid {
				if err != nil || task != tt.recursive || p["operation"] != in.Action || p["kind"] != in.Kind || p["revision"] != in.Revision {
					t.Fatal(p, task, err)
				}
			} else if !errors.Is(err, ErrInvalid) {
				t.Fatal(p, task, err)
			}
		})
	}
	in := FileOperationInput{RequestID: uuid.NewString(), Action: "setPermissions", Path: "entry", Kind: "file", FileMode: new("750")}
	if _, _, err := in.params(); !errors.Is(err, ErrInvalid) {
		t.Fatal("缺少原修订必须拒绝", err)
	}
	in.Action = "delete"
	if _, _, err := in.params(); !errors.Is(err, ErrInvalid) {
		t.Fatal("权限字段不能混入其他动作", err)
	}
}

func TestInstanceFilePermissionsOriginalReceiptAndAudit(t *testing.T) {
	s, w, a, _, r, binding := fileFixture(t)
	ctx := t.Context()
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = history.Close() })
	s.history = history
	id := uuid.NewString()
	var dispatched atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	w.call = func(action, key string, p map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux", "permissionsVersion": float64(1)}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			if p["operation"] == "list" {
				return map[string]any{"entries": []any{map[string]any{"name": "scripts", "kind": "directory", "size": "0", "revision": "v1", "mode": "770"}}}, nil
			}
			if key != id || p["operation"] != "setPermissions" || p["path"] != "scripts" || p["revision"] != "v1" || p["recursive"] != true || p["fileMode"] != "640" || p["directoryMode"] != "750" {
				return nil, status.Error(codes.InvalidArgument, "传到节点的权限参数不符")
			}
			if dispatched.Add(1) == 1 {
				close(entered)
				<-release
			}
			return nil, status.Error(codes.Unavailable, "模拟递归受理后断线")
		}
		return nil, status.Error(codes.InvalidArgument, "意外的节点操作")
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if node != r.NodeID || plugin != instancewire.Files || action != fileTask || request != id || task != "" {
			t.Fatal(node, plugin, action, request, task)
		}
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true, TaskID: "node-permissions", Message: "权限递归可能部分完成：/private/path"}, nil
	}
	page, err := s.ListFiles(ctx, a, r.ID, "", "", "")
	if err != nil || page.PermissionsVersion != 1 || len(page.Entries) != 1 || page.Entries[0].Mode != "770" {
		t.Fatal(page, err)
	}
	if rows, err := history.List(ctx, 0, 0, 10); err != nil || len(rows) != 0 {
		t.Fatal("读目录不记操作审计", rows, err)
	}
	in := FileOperationInput{RequestID: id, ScopeVersion: page.ScopeVersion, Action: "setPermissions", Path: page.Entries[0].Name, Kind: "directory", Revision: page.Entries[0].Revision, Recursive: new(true), FileMode: new("640"), DirectoryMode: new("750")}
	protected := in
	protected.RequestID, protected.Path = uuid.NewString(), "world/.gsm-mc-saves"
	if _, err := s.FileOperation(ctx, a, r.ID, protected); !errors.Is(err, ErrConflict) {
		t.Fatal("受管存档须拒绝", err)
	}
	type result struct {
		view FileOperationView
		err  error
	}
	results := make(chan result, 2)
	submit := func() {
		v, err := s.FileOperation(ctx, a, r.ID, in)
		results <- result{v, err}
	}
	go submit()
	select {
	case <-entered:
	case first := <-results:
		t.Fatal("递归派发未进入节点写入", first)
	case <-time.After(5 * time.Second):
		t.Fatal("等待节点权限派发超时")
	}
	second := make(chan struct{})
	go func() { close(second); submit() }()
	<-second
	close(release)
	for range 2 {
		got := <-results
		if got.err != nil || got.view.ID != id || got.view.Status != opReview {
			t.Fatal(got)
		}
	}
	if dispatched.Load() != 1 {
		t.Fatal("同编号的并发提交不得重派", dispatched.Load())
	}
	v, err := s.FileOperationStatus(ctx, a, r.ID, id)
	if err != nil || v.Status != opReview || !strings.Contains(v.Message, "部分生效") || strings.Contains(v.Message, "/private/") {
		t.Fatal(v, err)
	}
	rows, err := history.List(ctx, 0, 0, 10)
	if err != nil || len(rows) != 2 || rows[0].Operation != "setFilePermissions" || rows[0].Outcome != "结果：needsReview" || !strings.Contains(rows[0].OperationLabel, "scripts") {
		t.Fatal(rows, err)
	}
}

func TestTemplateFilePermissionsUsesSelectedNodeAndCapability(t *testing.T) {
	s, w, a, node, dirs, row, _ := templateFileFixture(t)
	var support bool
	w.call = func(action, key string, p map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			out := templateProbe(node.ID)
			if support {
				out["permissionsVersion"] = float64(1)
			}
			return out, nil
		case "file.resolveDirectory":
			return templateDirsReply(dirs, action, key, p)
		case fileAction:
			if p["operation"] == "list" {
				return map[string]any{"entries": []any{map[string]any{"name": "start.sh", "kind": "file", "size": "0", "revision": "v1", "mode": "660"}}}, nil
			}
			if support && p["operation"] == "setPermissions" && p["fileMode"] == "770" && p["revision"] == "v1" {
				return map[string]any{}, nil
			}
		}
		t.Fatalf("不能在能力不匹配时派发：%s %v", action, p)
		return nil, nil
	}
	ctx := t.Context()
	page, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", "")
	if err != nil || page.PermissionsVersion != 0 || len(page.Entries) != 1 || page.Entries[0].Mode != "" {
		t.Fatal(page, err)
	}
	in := FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Action: "setPermissions", Path: "start.sh", Kind: "file", Revision: "v1", FileMode: new("770")}
	if _, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, in); !errors.Is(err, ErrConflict) {
		t.Fatal("旧节点不能派发", err)
	}
	support = true
	if _, err := s.TemplateFileOperation(ctx, a, uuid.NewString(), row.ID, in); !errors.Is(err, ErrNotFound) {
		t.Fatal("其他节点不得操作模板", err)
	}
	if got, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, in); err != nil || got.Status != opCompleted {
		t.Fatal(got, err)
	}
	if _, _, err := s.db.SetPanelNodeMode(ctx, store.SingleNode); err != nil {
		t.Fatal(err)
	}
	in.RequestID = uuid.NewString()
	if _, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, in); !errors.Is(err, ErrConflict) {
		t.Fatal("正式单节点不应开放模板权限编辑", err)
	}
	win := fileScope{os: "windows"}
	win.readCapabilities(map[string]any{"permissionsVersion": float64(1)})
	if win.permissionsVersion != 0 {
		t.Fatal("Windows 即使回错能力也不应开放")
	}
}
