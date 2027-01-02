package instances

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

func frozenDockerDeletion(t *testing.T, multi bool) (*Service, *lifecycleWire, Record, Actor, operationRecord, *time.Time) {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	clock := time.Now().UTC()
	if err := db.AddNode(t.Context(), store.Node{ID: "node", Name: "节点"}, clock); err != nil {
		t.Fatal(err)
	}
	w := &lifecycleWire{}
	s := New(db, w, nil, nil)
	s.now = func() time.Time { return clock }
	a, _ := lifecycleAdmin(t, s)
	if multi {
		if _, _, err := s.db.SetPanelNodeMode(t.Context(), store.MultiNode); err != nil {
			t.Fatal(err)
		}
	}
	r := Record{ID: operationID(), NodeID: "node", NodeName: "节点", RemoteID: operationID(), Provider: instancewire.Docker, Name: "实例", Version: 1, Mode: "docker", WorkDir: "/srv/instances/target", Deleting: true}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	op := s.newOperation(a, r, "delete", false)
	op.Thorough, op.Frozen, op.Status = true, true, opReview
	addStep(&op, deleteDockerOwned, "")
	op.Steps[0].Status, op.Steps[0].TaskID = opCompleted, "docker-deleted"
	i := addStep(&op, removeBound, r.WorkDir)
	op.Steps[i].Status, op.Steps[i].TaskID, op.Steps[i].Message = opReview, "old-cleanup", directoryBoundaryDiagnostic
	binding := map[string]any{"hostPath": r.WorkDir, "filePath": "/target", "generation": "original-root", "canRemove": true, "proof": map[string]any{"identity": "old-inode", "birth": "old-birth"}}
	op.Bindings = map[int]map[string]any{i: binding}
	if err := s.writeOperation(t.Context(), &op, true); err != nil {
		t.Fatal(err)
	}
	w.getErr = status.Error(codes.NotFound, "实例不存在")
	client := &agentclient.Client{Node: cleanupCapsNode{}, Plugins: cleanupCapsInventory{}, Invoke: cleanupCapsInvoke(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		out, err := structpb.NewStruct(map[string]any{"nodeId": r.NodeID, "generation": "original-root", "bindingVersion": float64(1)})
		return &pb.InvokeReply{RequestId: req.GetRequestId(), Output: out}, err
	})}
	s.wire = cleanupGateway{lifecycleWire: w, caps: instancewire.New(func(_ context.Context, node string, fn func(store.Node, *agentclient.Client) error) error {
		if node != r.NodeID {
			t.Fatal(node)
		}
		return fn(store.Node{ID: r.NodeID}, client)
	})}
	w.call = func(action, key string, input map[string]any) (map[string]any, error) {
		if action != "file.resolveDirectory" || str(input, "path") != r.WorkDir {
			t.Fatal(action, input)
		}
		return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
	}
	w.task = func(action, key, id string) (instancewire.TaskResult, error) {
		if action != removeBound || id != "old-cleanup" || key != op.Steps[i].RequestID {
			t.Fatal(action, key, id)
		}
		return instancewire.TaskResult{State: "failed", TaskID: id, Message: directoryBoundaryBeforeWrite}, nil
	}
	return s, w, r, a, op, &clock
}

func TestResumeDockerDeletionPreservesOldReceipts(t *testing.T) {
	for _, tc := range []struct {
		name  string
		multi bool
	}{{"single", false}, {"multi", true}} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, r, a, op, now := frozenDockerDeletion(t, tc.multi)
			ctx := t.Context()
			history, err := audit.Open(filepath.Join(t.TempDir(), "history.sqlite"), 1000*24*time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			defer history.Close()
			s.history = history
			if _, err := s.PreviewDelete(ctx, a, r.ID, false); !errors.Is(err, ErrConflict) {
				t.Fatal("保留数据模式不能继续彻底删除", err)
			}
			v, err := s.PreviewDelete(ctx, a, r.ID, true)
			if err != nil || v.ResumeOperationID != op.ID || len(v.Paths) != 1 || !v.Paths[0].Remove || v.Paths[0].Path != r.WorkDir {
				t.Fatal(v, err)
			}
			if entries, err := history.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
				t.Fatal("预览不能写审计", entries, err)
			}
			*now = now.Add(deleteDelay)
			outcomes := make(chan error, 2)
			start := make(chan struct{})
			for range 2 {
				go func() {
					<-start
					v, err := s.Delete(ctx, a, r.ID, v.Token)
					if err == nil && (v.ID != op.ID || !reflect.DeepEqual(v.DirectoryCleanupRetry, &op.Steps[1])) {
						err = errors.New("原操作或旧节点步骤丢失")
					}
					outcomes <- err
				}()
			}
			close(start)
			first, second := <-outcomes, <-outcomes
			if !((first == nil && errors.Is(second, ErrConflict)) || (second == nil && errors.Is(first, ErrConflict))) {
				t.Fatal(first, second)
			}
			submits := 0
			var newKey string
			w.submit = func(action, key string, input map[string]any) (string, error) {
				submits++
				if action != removeBound || key == "" || key == op.Steps[1].RequestID || !reflect.DeepEqual(input["expected"], op.Bindings[1]) {
					t.Fatal(action, key, input)
				}
				newKey = key
				return "new-cleanup", nil
			}
			w.task = func(action, key, id string) (instancewire.TaskResult, error) {
				if action != removeBound || key != newKey || id != "new-cleanup" {
					t.Fatal(action, key, id)
				}
				return instancewire.TaskResult{TaskID: id, State: "succeeded", Result: map[string]any{"nodeId": r.NodeID, "expected": op.Bindings[1], "removed": float64(4)}}, nil
			}
			for range 3 {
				if err := s.advanceOperation(ctx, op.ID, r.ID); err != nil {
					t.Fatal(err)
				}
			}
			got, err := s.Operation(ctx, a, op.ID)
			if err != nil || got.Status != opCompleted || submits != 1 || got.Steps[0] != op.Steps[0] || !reflect.DeepEqual(got.DirectoryCleanupRetry, &op.Steps[1]) {
				t.Fatal(got, err, submits)
			}
			if _, err = s.load(ctx, r.ID); !errors.Is(err, ErrNotFound) {
				t.Fatal("完成后仍保留实例行", err)
			}
			entries, err := history.List(ctx, 0, 0, 10)
			if err != nil || len(entries) != 2 || entries[1].Operation != "resumeInstanceDeletion" {
				t.Fatal(entries, err)
			}
		})
	}
}

func TestResumeDockerDeletionRejectsUnknownAndReleaseRace(t *testing.T) {
	t.Run("部分清理不重发", func(t *testing.T) {
		s, w, r, a, _, _ := frozenDockerDeletion(t, false)
		w.task = func(_, _, id string) (instancewire.TaskResult, error) {
			return instancewire.TaskResult{TaskID: id, State: "failed", Message: "已确认删除 1 项；" + directoryBoundaryBeforeWrite}, nil
		}
		if _, err := s.PreviewDelete(t.Context(), a, r.ID, true); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "写入前") {
			t.Fatal(err)
		}
	})
	t.Run("解除占用与确认交错", func(t *testing.T) {
		s, w, r, a, op, now := frozenDockerDeletion(t, false)
		ctx := t.Context()
		v, err := s.PreviewDelete(ctx, a, r.ID, true)
		if err != nil {
			t.Fatal(err)
		}
		*now = now.Add(deleteDelay)
		originalRead := w.task
		entered, resume := make(chan struct{}), make(chan struct{})
		w.task = func(action, key, id string) (instancewire.TaskResult, error) {
			close(entered)
			<-resume
			return originalRead(action, key, id)
		}
		outcome := make(chan error, 1)
		go func() { _, err := s.Delete(ctx, a, r.ID, v.Token); outcome <- err }()
		<-entered
		_, _, changed, releaseErr := s.db.ReleaseTask(ctx, 0, "instance-op:"+op.ID)
		close(resume)
		if err := <-outcome; err == nil || releaseErr != nil || !changed {
			t.Fatal(err, releaseErr, changed)
		}
		got, err := s.readOperation(ctx, op.ID)
		if err != nil || got.Status != opFailed || got.DirectoryCleanupRetry != nil || got.Steps[1] != op.Steps[1] {
			t.Fatal(got, err)
		}
	})
}
