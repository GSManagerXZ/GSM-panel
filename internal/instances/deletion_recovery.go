package instances

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const directoryBoundaryDiagnostic = "节点文件组件无法核实符号链接或子挂载边界，拒绝继续清理；请先核对原目录及节点任务。"
const directoryBoundaryBeforeWrite = "系统或文件执行器拒绝访问：links and child mounts are not accessible"

func deletionRecoveryStep(op operationRecord) int {
	if op.Action != "delete" || !op.Thorough || op.Automatic || op.DeleteBatchID != "" || op.DirectoryCleanupRetry != nil ||
		op.Provider != instancewire.Docker || op.Status != opReview || !op.Frozen {
		return -1
	}
	i := nextStep(op)
	if i < 0 {
		return -1
	}
	old := op.Steps[i]
	if old.Action != removeBound || old.Status != opReview || old.TaskID == "" || old.RequestID == "" || !strings.HasPrefix(old.Message, directoryBoundaryDiagnostic) {
		return -1
	}
	definitionRemoved := false
	for _, step := range op.Steps[:i] {
		definitionRemoved = definitionRemoved || step.Action == deleteDockerOwned && step.Status == opCompleted
	}
	for _, step := range op.Steps[i+1:] {
		if step.Status != stepPreserved {
			return -1
		}
	}
	if !definitionRemoved {
		return -1
	}
	return i
}

func (s *Service) previewDeletionRecovery(ctx context.Context, a Actor, r Record, thorough bool) (DeletePreview, error) {
	ops, err := s.operations(ctx, r.ID, true)
	if err != nil {
		return DeletePreview{}, err
	}
	if len(ops) != 1 || deletionRecoveryStep(ops[0]) < 0 || ops[0].ActorID != a.User.ID {
		return DeletePreview{}, ErrConflict
	}
	if !thorough {
		return DeletePreview{}, fmt.Errorf("%w：原任务已删除实例定义，勾选彻底删除后可重新预览剩余独占目录", ErrConflict)
	}
	op := ops[0]
	paths, digest, err := s.checkDeletionRecovery(ctx, a, r, op)
	if err != nil {
		return DeletePreview{}, err
	}
	return s.saveDeletionPreview(a, r, op.Name, true, op.ID, paths, digest), nil
}

func (s *Service) checkDeletionRecovery(ctx context.Context, a Actor, r Record, op operationRecord) ([]DeletePath, [32]byte, error) {
	empty := [32]byte{}
	i := deletionRecoveryStep(op)
	if i < 0 || op.ActorID != a.User.ID || op.InstanceID != r.ID || op.NodeID != r.NodeID ||
		op.Provider != r.Provider || op.RemoteID == "" || op.RemoteID != r.RemoteID || op.Version != r.Version {
		return nil, empty, fmt.Errorf("%w：原删除回执、节点身份或实例版本已变化，不能继续清理", ErrConflict)
	}
	if err := s.ensureInstanceIdleExcept(ctx, r.ID, op.ID); err != nil {
		return nil, empty, err
	}
	if err := s.checkTunnelsRevoked(ctx, r.ID); err != nil {
		return nil, empty, err
	}
	call, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	st := op.Steps[i]
	old, err := s.wire.Task(call, r.NodeID, instancewire.Files, st.Action, st.RequestID, st.TaskID)
	// 仅接受旧执行器在扫描阶段发出的完整错误。隔离后返回的错误是结果未知，不可重发。
	if err != nil || old.State != "failed" || old.Cancelled || old.TerminalUnknown || old.TaskID != st.TaskID || old.Message != directoryBoundaryBeforeWrite {
		return nil, empty, fmt.Errorf("%w：节点未证实原目录任务在写入前明确失败，不能继续清理", ErrConflict)
	}
	if err := s.verifyDeletedDefinition(call, op); err != nil {
		return nil, empty, err
	}
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return nil, empty, err
	}
	if err = s.verifyDirectory(call, r, op, i, caps); err != nil {
		return nil, empty, err
	}
	paths := []DeletePath{{Path: st.Target, Remove: true, Reason: "只清理原任务未删除的独占目录；实例定义已删除"}}
	for _, step := range op.Steps {
		if step.Status == stepPreserved {
			paths = append(paths, DeletePath{Path: step.Target, Reason: step.Message})
		}
	}
	b, err := json.Marshal([]any{op.ID, op.UpdatedAt, st, r.Version, r.MemberIDs, r.Directories, op.Bindings[i], paths})
	return paths, sha256.Sum256(b), err
}

func (s *Service) verifyDeletedDefinition(ctx context.Context, op operationRecord) error {
	_, err := s.wire.Get(ctx, op.NodeID, op.Provider, op.RemoteID)
	if status.Code(err) != codes.NotFound || instancewire.NotDispatched(err) || status.Convert(err).Message() != "实例不存在" {
		return fmt.Errorf("%w：节点未明确确认原实例定义仍不存在，未清理目录", ErrConflict)
	}
	return nil
}

func (s *Service) resumeDeletion(ctx context.Context, a Actor, r Record, confirmation deleteConfirmation) (OperationView, error) {
	op, err := s.readOperation(ctx, confirmation.view.ResumeOperationID)
	if err != nil {
		return OperationView{}, err
	}
	_, digest, err := s.checkDeletionRecovery(ctx, a, r, op)
	if err != nil {
		return OperationView{}, err
	}
	if digest != confirmation.digest {
		return OperationView{}, fmt.Errorf("%w：原操作或清理范围已变化，请重新预览", ErrConflict)
	}
	if _, err = s.confirmation(a, r.ID, confirmation.view.Token, true); err != nil {
		return OperationView{}, err
	}
	i := nextStep(op)
	old := op.Steps[i]
	op.DirectoryCleanupRetry = &old
	op.Steps[i] = OperationStepView{Action: old.Action, Target: old.Target, Status: opPending, RequestID: operationID()}
	op.SessionID, op.ViaMCP, op.ActorIP = a.SessionID, a.ViaMCP, a.IP
	op.Frozen, op.CleanupRetryAt = false, nil
	if err := s.recordOperationState(ctx, &op, opRunning, "已重新确认原目录清理范围；未重做实例定义删除"); err != nil {
		return OperationView{}, err
	}
	s.writeLifecycleAudit(ctx, &op, "resumeInstanceDeletion", "继续清理实例原目录", op.Status)
	s.changed()
	return op.view(a), nil
}
