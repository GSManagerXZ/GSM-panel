package instances

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestCatalogEditUnknownReconcilesOnlyExactDefinition(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	original := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: "旧名称", Mode: "native", Version: 7, Revision: 4, WorkDir: "/games/old", StopInput: "old\n", Directories: []Directory{{Path: "/games/old", Owned: true}}}
	if err := s.put(t.Context(), original); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: w.saveID, Name: original.Name, State: "stopped", Mode: "native", Revision: 4,
		Config: map[string]any{"mode": "native", "cpuCores": []any{float64(0)}, "managedStdin": true}}
	edit := EditInput{Version: 7, Name: "新名称", WorkDir: "/games/new", StopInput: new("quit\n"), Restart: true, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--new"}}}
	calls := 0
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		calls++
		if action != "instance.save" || input["instanceId"] != original.RemoteID {
			t.Fatal("不应派发其他动作", action, input)
		}
		op, err := s.readOperation(t.Context(), key)
		if err != nil || op.PayloadDigest == "" || op.RemoteRevision != 4 || op.Status != opRunning {
			t.Fatal(op, err)
		}
		raw, err := s.db.InstanceOperation(t.Context(), key)
		if err != nil || strings.Contains(string(raw), "new-program") || strings.Contains(string(raw), "--new") {
			t.Fatal("日志不能保存原配置", err)
		}
		return nil, status.Error(codes.Unavailable, "回执丢失")
	}
	started, err := s.Edit(t.Context(), a, original.ID, edit)
	if err != nil || started.Status != opReview {
		t.Fatal(started, err)
	}
	if _, err = s.Edit(t.Context(), a, original.ID, edit); !errors.Is(err, ErrConflict) {
		t.Fatal("未知期间不能再次编辑", err)
	}
	newer := original
	newer.Version = 10
	newer.Revision = 5 // 模拟其他观察已保存同版本快照，但没有完成原编辑的面板字段。
	newer.Name = edit.Name
	newer.MemberIDs = []int64{77}
	expiry := s.now().Add(time.Hour)
	newer.ExpiresAt = &expiry
	if err := s.put(t.Context(), newer); err != nil {
		t.Fatal(err)
	}
	matching := instancewire.Snapshot{ID: original.RemoteID, Name: edit.Name, Mode: "pty", State: "stopped", Revision: 5, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--new"}, "cwd": "/games/new", "recordLogs": true}}
	for name, other := range map[string]instancewire.Snapshot{
		"远端编号":    {ID: uuid.NewString(), Name: matching.Name, Mode: matching.Mode, Revision: 5, Config: matching.Config},
		"同名不同参数":  {ID: matching.ID, Name: matching.Name, Mode: matching.Mode, Revision: 5, Config: map[string]any{"mode": "pty", "program": "new-program", "args": []any{"--different"}, "cwd": "/games/new", "recordLogs": true}},
		"超出预期版本":  {ID: matching.ID, Name: matching.Name, Mode: matching.Mode, Revision: 6, Config: matching.Config},
		"同配置不同名称": {ID: matching.ID, Name: "另外的名称", Mode: matching.Mode, Revision: 5, Config: matching.Config},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := s.catalogListObservation(t.Context(), a, newer, catalogObservation{snapshot: other, version: newer.Version}, w.c); err != nil {
				t.Fatal(err)
			}
			op, err := s.readOperation(t.Context(), started.ID)
			if err != nil || op.Status != opReview {
				t.Fatal(op, err)
			}
		})
	}
	result, err := s.catalogListObservation(t.Context(), a, newer, catalogObservation{snapshot: matching, version: newer.Version}, w.c)
	if err != nil || result.Version != 11 || result.Mode != "pty" || result.StopInput != *edit.StopInput || result.WorkDir != edit.WorkDir || len(result.Directories) != 2 || !result.Directories[0].Owned || result.Directories[1].Owned || !result.ExpiresAt.Equal(expiry) || len(result.MemberIDs) != 1 || result.MemberIDs[0] != 77 {
		t.Fatal(result, err)
	}
	op, err := s.readOperation(t.Context(), started.ID)
	if err != nil || op.Status != opCompleted || calls != 1 || !strings.Contains(op.Message, "未自动重启") {
		t.Fatal(op, err, calls)
	}
}

func TestCatalogEditUncertainDirectoryDoesNotBlockFollowingEdit(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name, Version: 1, Revision: 1}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "native", State: "stopped", Revision: 1}
	w.c.DirectoryBinding, w.c.DirectoryGeneration = true, "root"
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		if action != "file.createBoundDirectory" {
			t.Fatal("保存尚未派发", action)
		}
		return nil, status.Error(codes.Unavailable, "未知是否建目录")
	}
	result, err := s.Edit(t.Context(), a, r.ID, EditInput{Version: 1, Name: r.Name, WorkDir: in.WorkDir, CreateDirectory: true, Config: in.Config})
	if err != nil || result.Status != opFailed || len(result.Steps) != 2 || result.Steps[0].Status != opReview || result.Steps[1].Status != opFailed || !strings.Contains(result.Message, "未派发实例保存") {
		t.Fatal(result, err)
	}
	w.c.DirectoryBinding = false
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "instance.save" {
			t.Fatal(action)
		}
		return catalogReply(r.RemoteID, 2, input), nil
	}
	next, err := s.Edit(t.Context(), a, r.ID, EditInput{Version: 1, Name: r.Name, WorkDir: "/other", Config: in.Config})
	if err != nil || next.Status != opCompleted {
		t.Fatal(next, err)
	}
}

func TestCatalogRecoverDirectoryOnlyUnknownDoesNotDispatch(t *testing.T) {
	s, _, actor, in := catalogFixture(t)
	rec := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: uuid.NewString()}
	op := s.newOperation(actor, rec, "edit", false)
	op.Status = opReview
	op.Steps = []OperationStepView{{Action: "file.createBoundDirectory", Status: opReview, Target: in.WorkDir, RequestID: uuid.NewString()}, {Action: "instance.save", Status: opPending, RequestID: op.ID}}
	if err := s.writeOperation(t.Context(), &op, true); err != nil {
		t.Fatal(err)
	}
	restarted := New(s.db, nil, nil, nil)
	if err := restarted.catalogRecover(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	got, err := restarted.readOperation(t.Context(), op.ID)
	if err != nil || got.Status != opFailed || got.Steps[0].Status != opReview || got.Steps[0].RequestID != op.Steps[0].RequestID || got.Steps[0].Target != in.WorkDir || got.Steps[1].Status != opFailed {
		t.Fatal(got, err)
	}
}

func TestCatalogConfigDigestNormalizesWireDefaultsNotEnvironment(t *testing.T) {
	before := map[string]any{"mode": "docker", "image": "local:1", "env": map[string]any{"SECRET": "prior"}, "mounts": []any{map[string]any{"source": "/host", "target": "/data"}}, "ports": []any{map[string]any{"hostPort": float64(53), "containerPort": float64(53), "protocol": "tcp"}}}
	after := map[string]any{"mode": "docker", "image": "local:1", "args": []any{}, "networkMode": "bridge", "cpuCores": []any{}, "env": map[string]any{"SECRET": "prior"}, "mounts": []any{map[string]any{"source": "/host", "target": "/data", "readOnly": false}}, "ports": []any{map[string]any{"hostPort": float64(53), "containerPort": float64(53)}}}
	a, err := catalogConfigDigest("docker", before)
	b, err2 := catalogConfigDigest("docker", after)
	if err != nil || err2 != nil || a != b {
		t.Fatal("Agent 默认值不应导致冲突", err, err2)
	}
	after["env"].(map[string]any)["SECRET"] = "changed"
	changed, err := catalogConfigDigest("docker", after)
	if err != nil || changed == a || strings.Contains(changed, "changed") {
		t.Fatal("摘要必须纳入环境值变化且不能包含明文", err)
	}
}
