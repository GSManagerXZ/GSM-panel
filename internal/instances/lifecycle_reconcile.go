package instances

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"reflect"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func snapshotScope(p instancewire.Snapshot) [32]byte {
	b, _ := json.Marshal([]any{p.Name, p.Mode, snapshotDirectories(p)})
	return sha256.Sum256(b)
}

func (s *Service) verifyDeleteScope(ctx context.Context, r Record, op operationRecord, p instancewire.Snapshot) error {
	if !validSnapshotDirectoryData(p) || op.ScopeDigest != snapshotScope(p) {
		return fmt.Errorf("%w：节点工作目录或挂载已于确认后变化，未删除实例定义", ErrConflict)
	}
	caps, err := s.wire.Capabilities(ctx, r.NodeID)
	if err != nil {
		return err
	}
	if r.Provider == instancewire.Native && !caps.SupportsAction(r.Provider, purgeNative, true) {
		return fmt.Errorf("%w：原生运行方不支持清理此实例的本地日志，未清理", ErrConflict)
	}
	if len(op.Bindings) == 0 {
		return nil
	}
	refs, err := s.freshDirectoryReferences(ctx, r, caps)
	if err != nil {
		return err
	}
	for i, binding := range op.Bindings {
		if err := s.verifyDirectoryAgainst(ctx, r, op.Steps[i].Target, binding, refs, caps); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) freshDirectoryReferences(ctx context.Context, r Record, caps instancewire.Caps) ([]Directory, error) {
	return s.freshDirectoryReferencesFrom(ctx, s.wire, r, caps)
}

func (s *Service) freshDirectoryReferencesFrom(ctx context.Context, wire Gateway, r Record, caps instancewire.Caps) ([]Directory, error) {
	refs, err := s.directoryReferences(ctx, r)
	if err != nil {
		return nil, err
	}
	if !caps.InventoryKnown() {
		return nil, fmt.Errorf("%w：无法核实同节点全部实例提供方，未清理目录", ErrConflict)
	}
	for _, provider := range []string{instancewire.Native, instancewire.Docker} {
		if !caps.HasProvider(provider) {
			continue
		}
		if !caps.SupportsAction(provider, "instance.list", false) {
			return nil, fmt.Errorf("%w：同节点的 %s 无可用实例清单，未清理目录", ErrConflict, provider)
		}
		items, err := wire.List(ctx, r.NodeID, provider)
		if err != nil {
			return nil, err
		}
		for _, p := range items {
			if provider == r.Provider && p.ID == r.RemoteID {
				continue
			}
			if !validSnapshotDirectoryData(p) {
				return nil, fmt.Errorf("%w：同节点实例 %s 的工作目录或挂载范围无法核实", ErrConflict, p.ID)
			}
			refs = append(refs, snapshotDirectories(p)...)
		}
	}
	return refs, nil
}

func (s *Service) bindExistingDirectory(ctx context.Context, node, path string) (map[string]any, error) {
	out, err := s.wire.Call(ctx, node, instancewire.Files, "file.resolveDirectory", operationID(), map[string]any{"path": path, "view": "host"})
	if err != nil {
		return nil, err
	}
	b, ok := out["binding"].(map[string]any)
	proof, _ := b["proof"].(map[string]any)
	if !ok || !instancewire.MatchesDirectoryNode(node, str(out, "nodeId")) || str(b, "hostPath") == "" || str(proof, "identity") == "" {
		return nil, fmt.Errorf("%w：目录绑定回执无法核实", ErrConflict)
	}
	return b, nil
}

func (s *Service) resolveReference(ctx context.Context, r Record, ref Directory) (Directory, error) {
	if ref.Path == "" {
		return ref, nil
	}
	b, err := s.bindExistingDirectory(ctx, r.NodeID, ref.Path)
	if err != nil {
		return ref, err
	}
	return Directory{Path: str(b, "hostPath"), Binding: b}, nil
}

func (s *Service) verifyDirectoryAgainst(ctx context.Context, r Record, target string, binding map[string]any, refs []Directory, caps instancewire.Caps) error {
	if !caps.DirectoryBinding || caps.DirectoryGeneration != str(binding, "generation") {
		return fmt.Errorf("%w：目录 %q 的文件授权已变化或条件清理不可用", ErrConflict, target)
	}
	expected := Directory{Path: target, Owned: true, Binding: binding}
	cur, err := s.bindExistingDirectory(ctx, r.NodeID, target)
	if err != nil && instancewire.NotDispatched(err) {
		return err
	}
	if err != nil || !validBinding(expected) || !reflect.DeepEqual(binding, cur) {
		return fmt.Errorf("%w：目录 %q 的原对象、路径或文件授权无法核实，不清理", ErrConflict, target)
	}
	for _, ref := range refs {
		if ref.Path == "" {
			continue
		}
		if !directoryShared(expected, []Directory{ref}) {
			// 不把另一个实例使用的短路径、别名或不可解析路径当作独占证明。
			ref, err = s.resolveReference(ctx, r, ref)
			if err != nil && instancewire.NotDispatched(err) {
				return err
			}
			if err != nil {
				return fmt.Errorf("%w：其他实例引用的路径 %q 未能排除目录别名，不清理 %q", ErrConflict, ref.Path, target)
			}
			if !directoryShared(expected, []Directory{ref}) {
				continue
			}
		}
		return fmt.Errorf("%w：目录 %q 已与其他实例共享，不清理", ErrConflict, target)
	}
	return nil
}

func (s *Service) verifyDirectory(ctx context.Context, r Record, op operationRecord, i int, caps instancewire.Caps) error {
	refs, err := s.freshDirectoryReferences(ctx, r, caps)
	if err != nil {
		return err
	}
	return s.verifyDirectoryAgainst(ctx, r, op.Steps[i].Target, op.Bindings[i], refs, caps)
}

func receivedStep(op operationRecord, i int, result map[string]any) bool {
	action := op.Steps[i].Action
	if action == removeBound {
		return instancewire.MatchesDirectoryNode(op.NodeID, str(result, "nodeId")) && reflect.DeepEqual(op.Bindings[i], result["expected"]) && countAtLeast(result, "removed", 1)
	}
	if str(result, "instanceId") != op.RemoteID {
		return false
	}
	switch action {
	case deleteNative, deleteDockerKeep:
		return truth(result, "deleted")
	case deleteDockerOwned:
		_, containerKnown := result["containerRemoved"].(bool)
		return containerKnown && truth(result, "deleted") && countAtLeast(result, "journalDirectoriesRemoved", 0)
	case purgeNative:
		return countAtLeast(result, "logFilesRemoved", 0)
	case startAction:
		p, err := instancewire.DecodeSnapshot(op.Provider, result)
		run, _ := result["run"].(map[string]any)
		return err == nil && p.RunID != "" && p.RunID != op.RunID && p.Revision == op.RemoteRevision &&
			(p.State == "running" && str(run, "state") == "running" || stoppedState(p.State) && stoppedState(str(run, "state")))
	case nativeStopAction, directStopAction:
		p, err := instancewire.DecodeSnapshot(op.Provider, result)
		if err != nil || !stoppedState(p.State) || p.RunID == "" || p.RunID != op.RunID || p.RunMode != op.RunMode {
			return false
		}
		if action == directStopAction && op.Provider == instancewire.Native {
			// 原生 instance.stop 只返回退出快照，不带 stopMode。
			return true
		}
		mode := str(result, "stopMode")
		return mode == "forced" || mode == "exited"
	}
	return false
}

func countAtLeast(data map[string]any, key string, min float64) bool {
	v, ok := data[key].(float64)
	return ok && v >= min && v < 1<<53 && math.Trunc(v) == v
}

func (s *Service) finishDeletion(ctx context.Context, op *operationRecord) error {
	// 与节点清单观察串行，避免迟到的旧快照重新登记刚释放的 Docker 端口。
	defer s.lock("dirs:" + op.NodeID)()
	r, err := s.load(ctx, op.InstanceID)
	if err != nil {
		return err
	}
	if !r.Deleting || r.NodeID != op.NodeID || r.Provider != op.Provider || r.RemoteID != op.RemoteID || len(op.Steps) == 0 || nextStep(*op) != -1 {
		return fmt.Errorf("%w：删除清单或原关联无法核实，不释放实例记录", ErrConflict)
	}
	numbers, err := s.db.NodePortNumbers(ctx, portTarget(r))
	if err != nil {
		return err
	}
	op.Status, op.Message, op.UpdatedAt = opCompleted, "已逐项核实清理范围并解除面板分配", s.now().UTC()
	b, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if err = s.db.FinishInstanceDeletion(ctx, op.ID, r.ID, r.NodeID, r.Provider, r.RemoteID, b); err != nil {
		return err
	}
	s.syncOperationTask(ctx, *op)
	s.changed()
	s.writeLifecycleAudit(ctx, op, "finishInstanceDeletion", deletionAuditLabel(op, "结束删除实例"), op.Status)
	s.portAudit(ctx, catalogOperationActor(*op), op, "releaseInstancePorts", "删除后释放实例端口", op.Status, numbers)
	return nil
}
