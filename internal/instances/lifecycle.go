package instances

import (
	"context"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

const (
	startAction      = "instance.start"
	nativeStopAction = "instance.stopGracefully"
	directStopAction = "instance.stop"
	forceAction      = "instance.forceStop"
)

func expiredAt(r Record, t time.Time) bool { return r.ExpiresAt != nil && !t.Before(*r.ExpiresAt) }
func stoppedState(state string) bool       { return state == "stopped" || state == "exited" }
func stoppingAction(action string) bool {
	return action == nativeStopAction || action == directStopAction
}

func gracefulStopAction(provider, action string) bool {
	return action == nativeStopAction || provider == instancewire.Docker && action == directStopAction
}

func (s *Service) freshInstance(ctx context.Context, r Record) (instancewire.Snapshot, error) {
	if r.RemoteID == "" {
		return instancewire.Snapshot{}, fmt.Errorf("%w：实例定义尚未核实", ErrConflict)
	}
	p, err := s.wire.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
	if err != nil {
		return p, err
	}
	if p.ID != r.RemoteID {
		return p, fmt.Errorf("%w：节点返回的实例编号不符", ErrConflict)
	}
	return p, nil
}

func stopAction(provider string) string {
	if provider == instancewire.Docker {
		return directStopAction
	}
	return nativeStopAction
}

func addStep(op *operationRecord, action, target string) int {
	op.Steps = append(op.Steps, OperationStepView{Action: action, Target: target, Status: opPending, RequestID: operationID()})
	return len(op.Steps) - 1
}

func bindPower(op *operationRecord, r Record, p instancewire.Snapshot) {
	op.RunID, op.RunMode, op.RemoteRevision = p.RunID, p.RunMode, p.Revision
	op.StopInput = ""
	if p.RunMode == "pty" || p.RunMode == "docker" && r.Provider == instancewire.Docker {
		op.StopInput = r.StopInput
	}
}

func (s *Service) Power(ctx context.Context, a Actor, id, action string) (OperationView, error) {
	return s.power(ctx, a, id, action, nil)
}

type PowerTarget struct {
	NodeID, RunID     string
	Version, Revision int64
}

// PowerConfirmed 在原实例锁下，核对人工看到的目标和最新的规划结果。
func (s *Service) PowerConfirmed(ctx context.Context, a Actor, id, action string, target PowerTarget) (OperationView, error) {
	return s.power(ctx, a, id, action, &target)
}

func (s *Service) power(ctx context.Context, a Actor, id, action string, target *PowerTarget) (OperationView, error) {
	if !isPower(action) {
		return OperationView{}, fmt.Errorf("%w：不支持此电源动作", ErrInvalid)
	}
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return OperationView{}, err
	}
	if target != nil && (target.NodeID != r.NodeID || target.Version != r.Version) {
		return OperationView{}, fmt.Errorf("%w：实例节点或配置版本已变化，未提交电源操作", ErrConflict)
	}
	if action == "forceStop" {
		return s.forcePower(ctx, a, r, target)
	}
	op, err := s.planPower(ctx, a, r, action, false)
	if err != nil {
		return OperationView{}, err
	}
	if target != nil && (target.RunID != op.RunID || target.Revision != op.RemoteRevision) {
		return OperationView{}, fmt.Errorf("%w：实例运行代次或节点配置已变化，未提交电源操作", ErrConflict)
	}
	return s.acceptOperation(ctx, a, r, op)
}

// 调用方已持有实例锁；只有得到可信的保存回执才可调用。
func (s *Service) restartSaved(ctx context.Context, a Actor, r Record) (OperationView, error) {
	return s.queuePower(ctx, a, r, "restart", true)
}

func (s *Service) queuePower(ctx context.Context, a Actor, r Record, action string, saved bool) (OperationView, error) {
	op, err := s.planPower(ctx, a, r, action, saved)
	if err != nil {
		return OperationView{}, err
	}
	return s.acceptOperation(ctx, a, r, op)
}

// 调用方持有实例锁；准备操作只读取节点，不派发。
func (s *Service) planPower(ctx context.Context, a Actor, r Record, action string, saved bool) (operationRecord, error) {
	if r.Deleting {
		return operationRecord{}, fmt.Errorf("%w：正在确认删除，不能再改变电源", ErrConflict)
	}
	if err := s.ensureInstanceIdle(ctx, r.ID); err != nil {
		return operationRecord{}, err
	}
	if (action == "start" || action == "restart") && expiredAt(r, s.now()) {
		return operationRecord{}, fmt.Errorf("%w：实例已到期，禁止开启或重启", ErrConflict)
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if action == "start" || action == "restart" {
		if err := s.checkStorageWrite(call, r); err != nil {
			return operationRecord{}, err
		}
	}
	p, err := s.freshInstance(call, r)
	if err != nil {
		return operationRecord{}, err
	}
	if saved && p.Revision != r.Revision {
		return operationRecord{}, fmt.Errorf("%w：保存的配置版本已变化", ErrConflict)
	}
	if saved && r.Provider == instancewire.Native && str(p.Config, "environmentId") != "" {
		caps, err := s.wire.Capabilities(ctx, r.NodeID)
		if err != nil {
			return operationRecord{}, catalogInvalid("无法确认原生 Runner 的 JDK 能力，保留当前运行")
		}
		if err := s.checkLaunchEnvironment(ctx, r, caps, p); err != nil {
			return operationRecord{}, err
		}
	}
	op := s.newOperation(a, r, action, false)
	op.Name = p.Name
	bindPower(&op, r, p)
	if action == "start" || (saved || a.Scheduled && action == "restart") && stoppedState(p.State) {
		if !stoppedState(p.State) {
			return operationRecord{}, fmt.Errorf("%w：未确认实例已停止", ErrConflict)
		}
		addStep(&op, startAction, "")
	} else {
		if p.State != "running" || p.RunID == "" {
			return operationRecord{}, fmt.Errorf("%w：无法确认可停止的原运行代次", ErrConflict)
		}
		step := stopAction(r.Provider)
		if !a.Scheduled && action == "stop" && r.Provider == instancewire.Native && op.RunMode == "pty" && op.StopInput == "" {
			step = directStopAction
		}
		addStep(&op, step, "")
		if action == "restart" {
			addStep(&op, startAction, "")
		}
	}
	return op, nil
}

func (s *Service) acceptOperation(ctx context.Context, a Actor, r Record, op operationRecord) (OperationView, error) {
	if err := a.check(op.Action == "delete"); err != nil {
		return OperationView{}, err
	}
	if (op.Action == "start" || op.Action == "restart") && expiredAt(r, s.now()) {
		return OperationView{}, fmt.Errorf("%w：实例已到期，禁止开启或重启", ErrConflict)
	}
	if err := s.enqueueOperation(ctx, &op); err != nil {
		return OperationView{}, err
	}
	return op.view(a), nil
}

func liveStop(op operationRecord) *OperationStepView {
	if !opLive(op.Status) {
		return nil
	}
	for i := range op.Steps {
		step := &op.Steps[i]
		if gracefulStopAction(op.Provider, step.Action) && (step.Status == opRunning || step.Status == opReview) && step.RequestID != "" && op.RunID != "" {
			return step
		}
	}
	return nil
}

func (s *Service) planForcePower(ctx context.Context, a Actor, r Record) (operationRecord, error) {
	ops, err := s.operations(ctx, r.ID, true)
	if err != nil {
		return operationRecord{}, err
	}
	var original *operationRecord
	for i, op := range ops {
		if op.Action == "forceStop" {
			return operationRecord{}, fmt.Errorf("%w：已为原运行提交立即终止，请核对原操作", ErrConflict)
		}
		if liveStop(op) != nil {
			original = &ops[i]
		}
	}
	if original == nil {
		return operationRecord{}, fmt.Errorf("%w：没有可核对的原停止任务，不会立即终止", ErrConflict)
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	if err != nil {
		return operationRecord{}, err
	}
	if p.State != "stopping" || p.RunID != original.RunID || p.RunMode != original.RunMode {
		return operationRecord{}, fmt.Errorf("%w：原运行已变化或不在等待正常停止", ErrConflict)
	}
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return operationRecord{}, err
	}
	if !caps.CanForceStopRun(p.RunMode) {
		return operationRecord{}, fmt.Errorf("%w：当前运行方不支持立即终止原运行", ErrConflict)
	}
	op := s.newOperation(a, r, "forceStop", false)
	op.Name = p.Name
	bindPower(&op, r, p)
	op.OriginalOperationID = original.ID
	addStep(&op, forceAction, "")
	return op, nil
}

func (s *Service) forcePower(ctx context.Context, a Actor, r Record, target *PowerTarget) (OperationView, error) {
	op, err := s.planForcePower(ctx, a, r)
	if err != nil {
		return OperationView{}, err
	}
	if target != nil && (target.RunID != op.RunID || target.Revision != op.RemoteRevision) {
		return OperationView{}, fmt.Errorf("%w：实例运行代次或节点配置已变化，未提交立即终止", ErrConflict)
	}
	if err := a.check(false); err != nil {
		return OperationView{}, err
	}
	if a.User.Role != "admin" && expiredAt(r, s.now()) {
		return OperationView{}, ErrNotFound
	}
	if err := s.enqueueOperation(ctx, &op); err != nil {
		return OperationView{}, err
	}
	// 不等待正常停止任务或调度轮次；节点按原 runId 原子核对。
	dispatch, done := context.WithTimeout(ctx, 6*time.Second)
	defer done()
	if err := s.dispatchStep(dispatch, &op, 0); err != nil {
		s.lifecycleDiagnostic(ctx, "保存立即终止回执失败，将按原操作核查", err)
	}
	return op.view(a), nil
}
