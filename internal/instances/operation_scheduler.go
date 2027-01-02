package instances

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Service) Run(ctx context.Context) {
	s.scheduleStartedAt = s.now().UTC()
	var files sync.WaitGroup
	files.Go(func() { s.runFileReceipts(ctx) })
	files.Go(func() { s.runSchedules(ctx) })
	files.Go(func() { s.runSteam(ctx) })
	files.Go(func() { s.runMinecraftMods(ctx) })
	files.Go(func() { s.runStorage(ctx) })
	files.Go(func() { s.runTemplateOperations(ctx) })
	defer files.Wait()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		wake := s.Changes()
		s.reconcileLifecycle(ctx)
		s.lifecycleDiagnosticIf(ctx, "读取需跟踪的实例电源批次失败", s.syncPowerBatchTasks(ctx))
		s.lifecycleDiagnosticIf(ctx, "读取需跟踪的实例删除批次失败", s.syncDeleteBatchTasks(ctx))
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-wake:
		}
	}
}

func (s *Service) lifecycleDiagnostic(ctx context.Context, message string, err error) {
	if ctx.Err() == nil && s.logger != nil {
		s.logger.Error(message, "error", err)
	}
}

func (s *Service) reconcileLifecycle(ctx context.Context) {
	rows, err := s.all(ctx)
	if err != nil {
		s.lifecycleDiagnostic(ctx, "读取实例调度记录失败", err)
		return
	}
	slots := make(chan struct{}, 8)
	var work sync.WaitGroup
	work.Go(func() { s.lifecycleDiagnosticIf(ctx, "恢复实例保存原记录失败", s.catalogRecover(ctx, "")) })
	for _, row := range rows {
		select {
		case <-ctx.Done():
			work.Wait()
			return
		case slots <- struct{}{}:
		}
		work.Go(func() { defer func() { <-slots }(); s.reconcileInstance(ctx, row.ID) })
	}
	work.Wait()
}

func (s *Service) reconcileInstance(ctx context.Context, id string) {
	ops, err := s.operations(ctx, id, true)
	if err != nil {
		s.lifecycleDiagnostic(ctx, "读取实例原操作失败", err)
		return
	}
	// 批次中的立即终止优先于轮询原停止任务，仍只作用于原运行代次。
	for _, op := range ops {
		if queuedBatchForce(op) {
			s.lifecycleDiagnosticIf(ctx, "派发批次中的立即终止失败", s.advanceOperation(ctx, op.ID, id))
		}
	}
	for _, op := range ops {
		if !queuedBatchForce(op) && (isPower(op.Action) || op.Action == "expire" || op.Action == "delete" || op.Action == "clone" || op.Action == storageStopAction) {
			s.lifecycleDiagnosticIf(ctx, "核对实例原操作失败", s.advanceOperation(ctx, op.ID, id))
		}
	}
	defer s.lock(id)()
	s.lifecycleDiagnosticIf(ctx, "核对实例到期策略失败", s.scheduleExpiry(ctx, id))
}

func queuedBatchForce(op operationRecord) bool {
	return op.PowerBatchID != "" && op.Action == "forceStop" && op.Status == opPending
}

func (s *Service) lifecycleDiagnosticIf(ctx context.Context, msg string, err error) {
	if err != nil && !errors.Is(err, ErrNotFound) {
		s.lifecycleDiagnostic(ctx, msg, err)
	}
}

func nextStep(op operationRecord) int {
	for i, st := range op.Steps {
		if st.Status != opCompleted && st.Status != stepPreserved {
			return i
		}
	}
	return -1
}

func (s *Service) advanceOperation(ctx context.Context, opID, id string) error {
	unlock := s.lock(id)
	op, err := s.readOperation(ctx, opID)
	if err != nil {
		unlock()
		return err
	}
	if !opLive(op.Status) || op.Frozen || op.CleanupRetryAt != nil && s.now().Before(*op.CleanupRetryAt) {
		unlock()
		return nil
	}
	if op.Action == "clone" {
		// 克隆有独立的步骤语义（复制任务、新实例发布与事件策略），走专属状态机。
		unlock()
		return s.advanceClone(ctx, opID, id)
	}
	i := nextStep(op)
	if i < 0 {
		defer unlock()
		if op.Action == "delete" {
			// 先有逐项完成的持久清单；最终状态和解除归属一并提交。
			return s.finishDeletion(ctx, &op)
		}
		return s.recordOperationState(ctx, &op, opCompleted, "已核实原操作结果")
	}
	step := op.Steps[i]
	if step.Status == opPending {
		defer unlock()
		return s.advancePending(ctx, &op, i)
	}
	if step.Action == forceAction {
		defer unlock()
		return s.reconcileForce(ctx, &op, i)
	}
	// 轮询原任务时不占实例锁，否则读回延迟会阻塞立即终止。
	unlock()
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if step.Action == deleteNative {
		rows, e := s.wire.List(call, op.NodeID, op.Provider)
		if e != nil {
			return nil
		}
		for _, r := range rows {
			if r.ID == op.RemoteID {
				return nil
			}
		}
		return s.applyPolled(ctx, op, i, instancewire.TaskResult{State: "succeeded", Result: map[string]any{"instanceId": op.RemoteID, "deleted": true}}, powerUnobserved)
	}
	plugin := stepPlugin(op, step)
	result, err := s.wire.Task(call, op.NodeID, plugin, step.Action, step.RequestID, step.TaskID)
	if err != nil {
		result = instancewire.TaskResult{State: "unknown"}
		if status.Code(err) == codes.NotFound {
			result.TaskID = step.TaskID
		}
	}
	if result.State == "unknown" && result.TaskID != "" && (stoppingAction(step.Action) || step.Action == startAction || step.Action == deleteDockerKeep || step.Action == deleteDockerOwned) {
		out, e := s.wire.Call(call, op.NodeID, plugin, "instance.operation", operationID(), map[string]any{"taskId": result.TaskID})
		if e == nil {
			result.State, result.Result = "succeeded", out
		}
	}
	observation := powerUnobserved
	if (isPower(op.Action) || op.Action == "expire" || op.Action == storageStopAction) && (result.State == "unknown" || result.State == "succeeded" && !receivedStep(op, i, result.Result)) {
		// 未取得任务编号时留出原提交窗口，避免在节点持久受理前收口。
		pastSubmit := step.TaskID != "" || !s.now().Before(op.UpdatedAt.Add(time.Minute))
		missing := status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) && pastSubmit
		terminal := result.TerminalUnknown || result.State == "succeeded" || missing
		// Docker 有未决控制时 instance.get 不报告退出；不能绕过节点保护。
		read, done := context.WithTimeout(ctx, 6*time.Second)
		p, e := s.wire.Get(read, op.NodeID, op.Provider, op.RemoteID)
		done()
		if e == nil && p.ID == op.RemoteID {
			switch {
			case (manualPower(op) || op.Action == storageStopAction) && stoppingAction(step.Action) && op.RunID != "" && p.RunID == op.RunID && p.RunMode == op.RunMode && stoppedState(p.State):
				observation = powerOriginalExited
			case terminal && (stoppedState(p.State) || p.State == "running" && p.RunID != ""):
				observation = powerStable
			}
		}
	}
	if observation == powerUnobserved && result.State == "unknown" &&
		(agentclient.TransportUnavailable(ctx, err) || errors.Is(err, nodes.ErrOffline) || errors.Is(err, store.ErrNodeMaintenance)) {
		result.State = "pollUnavailable"
	}
	return s.applyPolled(ctx, op, i, result, observation)
}

func (s *Service) advancePending(ctx context.Context, op *operationRecord, i int) error {
	r, err := s.load(ctx, op.InstanceID)
	if err != nil {
		return err
	}
	if r.NodeID != op.NodeID || r.Provider != op.Provider || r.RemoteID != op.RemoteID || r.RemoteID == "" {
		return s.rejectPending(ctx, op, i, r, "原实例所有者或实例编号已变化")
	}
	if op.ScheduleRunID != "" && op.CreatedAt.Before(s.scheduleStartedAt) {
		return s.rejectPending(ctx, op, i, r, "面板重启前该电源步骤尚未派发，恢复后不补发")
	}
	if op.Action == storageStopAction {
		if !op.Automatic || r.Deleting || op.RunID == "" {
			return s.rejectPending(ctx, op, i, r, "没有可核实的原磁盘超额停机对象，不会派发")
		}
	} else if op.Automatic {
		if !sameExpiry(*op, r) || !expiredAt(r, s.now()) || op.Action == "delete" && !deletionDue(r, s.now()) {
			return s.rejectPending(ctx, op, i, r, "到期策略已变化，取消未派发步骤")
		}
	} else {
		if err := s.actorCanDispatch(ctx, *op, r); err != nil {
			return s.rejectPending(ctx, op, i, r, "原会话、账号或实例授权已变化，不再派发")
		}
		if r.Version != op.Version && op.Action != "forceStop" {
			return s.rejectPending(ctx, op, i, r, "实例版本或分配已变化，不再派发")
		}
	}
	step := op.Steps[i]
	if op.Action == "delete" {
		defer s.lock("dirs:" + r.NodeID)()
		if !r.Deleting {
			if err = s.db.SetInstanceDeleting(ctx, op.ID, r.NodeID, r.ID, true); err != nil {
				return err
			}
			r.Deleting = true
			s.changed()
		}
	}
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	var launchSnapshot instancewire.Snapshot
	if isDefinitionStep(step.Action) || stoppingAction(step.Action) || step.Action == startAction || step.Action == forceAction {
		p, err := s.freshInstance(call, r)
		if err != nil {
			return s.awaitStep(ctx, op, i, "无法核实当前运行；节点失联、维护下线或运行方不可用，尚未派发")
		}
		if op.Action == "delete" && (p.Revision != op.RemoteRevision || !validSnapshotDirectoryData(p) || snapshotScope(p) != op.ScopeDigest) {
			return s.rejectPending(ctx, op, i, r, "实例定义、工作目录或挂载范围已变化，不再派发原删除步骤")
		}
		if op.Action == "restart" && p.Revision != op.RemoteRevision {
			return s.rejectPending(ctx, op, i, r, "已保存配置版本已变化，不再派发原重启步骤")
		}
		if op.Provider == instancewire.Native && (step.Action == startAction || op.Action == "restart" && stoppingAction(step.Action)) {
			launchSnapshot = p
		}
		switch {
		case step.Action == startAction:
			if expiredAt(r, s.now()) || !stoppedState(p.State) || p.RunID != op.RunID || p.Revision != op.RemoteRevision || op.StopMode == "forced" {
				return s.rejectPending(ctx, op, i, r, "已到期、原运行未确认正常退出，或当前代次/配置已变化，不再开启")
			}
		case step.Action == forceAction:
			parent, e := s.readOperation(ctx, op.OriginalOperationID)
			if e != nil || liveStop(parent) == nil || p.State != "stopping" || p.RunID != op.RunID || p.RunMode != op.RunMode {
				return s.rejectPending(ctx, op, i, r, "原运行或原停止等待状态已变化，不会强停")
			}
		case stoppingAction(step.Action):
			if op.Action == "expire" && op.RunID == "" {
				bindPower(op, r, p)
			}
			if stoppedState(p.State) && p.RunID == op.RunID {
				if op.Action == "expire" || op.Action == "delete" || op.Action == storageStopAction {
					return s.confirmStep(ctx, op, i, "已核实原运行已停止，无需再次提交停止")
				}
				return s.rejectPending(ctx, op, i, r, "原运行在派发前已退出，未执行停止或重启")
			}
			if p.State != "running" || p.RunID == "" || p.RunID != op.RunID || p.RunMode != op.RunMode {
				if op.Action == "expire" && op.Steps[i].TaskID == "" {
					op.RunID = ""
					return s.awaitStep(ctx, op, i, "到期，待停机：未确认活动运行的所有者、原停止或退出")
				}
				return s.rejectPending(ctx, op, i, r, "当前运行与原代次不符，或还不能确认可正常停止")
			}
		case isDefinitionStep(step.Action):
			if !stoppedState(p.State) || p.RunID != op.RunID || p.Revision != op.RemoteRevision {
				return s.rejectPending(ctx, op, i, r, "未核实原运行退出，或节点定义已被修改，不再删除")
			}
			if op.Thorough {
				if err := s.verifyDeleteScope(call, r, *op, p); err != nil {
					return s.scopeBlocked(ctx, op, i, r, err)
				}
			}
		}
	}
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return s.awaitStep(ctx, op, i, "节点或提供方当前不可用，尚未派发")
	}
	if err := s.checkLaunchEnvironment(call, r, caps, launchSnapshot); err != nil {
		return s.rejectPending(ctx, op, i, r, err.Error())
	}
	if op.Action == "delete" && op.Provider == instancewire.Docker && stoppingAction(step.Action) {
		definition := dockerDeleteAction(op.Thorough)
		if !caps.SupportsAction(op.Provider, definition, true) {
			return s.rejectPending(ctx, op, i, r, dockerDeleteCapabilityMessage(definition)+"；未派发停机或删除")
		}
	}
	if op.Provider == instancewire.Docker && step.Action == directStopAction && op.StopInput != "" && !caps.ByMode[op.RunMode].StopInput {
		msg := "当前 Docker 插件未确认支持已配置的停止命令，未发送命令或停机信号；请更新插件，或清空命令后重试"
		if op.Action == "expire" {
			return s.awaitStep(ctx, op, i, "到期，待停机："+msg)
		}
		return s.rejectPending(ctx, op, i, r, msg)
	}
	plugin := stepPlugin(*op, step)
	supported := caps.SupportsAction(plugin, step.Action, isTaskStep(step.Action))
	switch {
	case gracefulStopAction(op.Provider, step.Action):
		supported = caps.ByMode[op.RunMode].GracefulStop
	case step.Action == forceAction:
		supported = caps.CanForceStopRun(op.RunMode)
	case step.Action == removeBound:
		supported = caps.DirectoryBinding && caps.DirectoryGeneration == str(op.Bindings[i], "generation")
	}
	if !supported {
		if op.Action == "expire" {
			return s.awaitStep(ctx, op, i, "到期，待停机：当前运行方未提供正常停止，不会改用强制结束")
		}
		msg := fmt.Sprintf("节点未提供所需动作 %s / %s，未派发此步骤", plugin, step.Action)
		switch step.Action {
		case deleteDockerKeep, deleteDockerOwned:
			msg = dockerDeleteCapabilityMessage(step.Action) + "；未派发删除"
		case removeBound:
			msg = "节点未提供条件目录清理能力或原文件授权代次已变化，未派发目录清理"
		}
		if canRecheckCleanup(*op, i) {
			return s.awaitStep(ctx, op, i, msg)
		}
		return s.rejectPending(ctx, op, i, r, msg)
	}
	if step.Action == removeBound {
		if op.DirectoryCleanupRetry != nil {
			if err := s.verifyDeletedDefinition(call, *op); err != nil {
				return s.rejectPending(ctx, op, i, r, err.Error())
			}
		}
		if err := s.verifyDirectory(call, r, *op, i, caps); err != nil {
			return s.scopeBlocked(ctx, op, i, r, err)
		}
	}
	if op.Action == "start" || op.Action == "restart" {
		if expiredAt(r, s.now()) {
			return s.rejectPending(ctx, op, i, r, "实例已到期，不再派发启动或重启")
		}
		if err := s.checkStorageWrite(call, r); err != nil {
			return s.rejectPending(ctx, op, i, r, err.Error())
		}
	}
	if op.Action == storageStopAction {
		if op.Provider == instancewire.Docker && op.StopInput == "" {
			return s.rejectPending(ctx, op, i, r, "未配置 Docker 正常退出命令；保留磁盘配额锁定，未发送可能强杀的停止请求")
		}
		if err := s.verifyStorageStop(call, r, *op); err != nil {
			if errors.Is(err, ErrConflict) {
				return s.rejectPending(ctx, op, i, r, err.Error())
			}
			return s.awaitStep(ctx, op, i, "暂未核实原磁盘配额或节点回执，尚未派发自动停机")
		}
	}
	if op.Action == "delete" && isDefinitionStep(step.Action) {
		if err := s.retireStorage(call, r); err != nil {
			return s.awaitStep(ctx, op, i, "暂不能核实原磁盘配额已解除；保留原清单，不重发删除")
		}
	}
	if !op.Automatic {
		if err := s.actorCanDispatch(ctx, *op, r); err != nil {
			return s.rejectPending(ctx, op, i, r, "原会话或授权已失效，未派发")
		}
	}
	if call.Err() != nil {
		return s.awaitStep(ctx, op, i, "派发前核对已超时，尚未向节点提交本步骤")
	}
	cancel()
	// 预检和实际提交各有自己的预算；提交超时仍只按原键核对，不重发。
	dispatch, done := context.WithTimeout(ctx, 6*time.Second)
	defer done()
	return s.dispatchStep(dispatch, op, i)
}

func (s *Service) scopeBlocked(ctx context.Context, op *operationRecord, i int, r Record, err error) error {
	if errors.Is(err, ErrConflict) {
		if canRecheckCleanup(*op, i) {
			return s.awaitStep(ctx, op, i, err.Error())
		}
		return s.rejectPending(ctx, op, i, r, err.Error())
	}
	return s.awaitStep(ctx, op, i, "暂不能核实原目录或其他实例引用，未派发清理")
}

func isDefinitionStep(action string) bool {
	return action == deleteNative || action == deleteDockerKeep || action == deleteDockerOwned
}
func isTaskStep(action string) bool {
	return action != forceAction && action != deleteNative && action != removeBound
}
func stepPlugin(op operationRecord, st OperationStepView) string {
	if st.Action == removeBound {
		return instancewire.Files
	}
	return op.Provider
}

const maxPTYStopInput = 4096

func ptyStopInput(input string) string {
	if input == "" {
		return ""
	}
	input = strings.ReplaceAll(input, "\r\n", "\n")
	lines := strings.Split(input, "\n")
	var out strings.Builder
	for i, line := range lines {
		if line == "^C" {
			out.WriteByte(0x03)
		} else {
			line = strings.TrimSuffix(line, "\r")
			out.WriteString(line)
			if i < len(lines)-1 || !strings.HasSuffix(input, "\n") {
				out.WriteByte('\r')
			}
		}
	}
	return out.String()
}

func (s *Service) dispatchStep(ctx context.Context, op *operationRecord, i int) error {
	step := &op.Steps[i]
	plugin := stepPlugin(*op, *step)
	input := map[string]any{"instanceId": op.RemoteID}
	if stoppingAction(step.Action) || step.Action == forceAction {
		input["runId"] = op.RunID
	}
	if op.Action == storageStopAction && op.Provider == instancewire.Docker {
		input["gracefulOnly"] = true
	}
	if gracefulStopAction(op.Provider, step.Action) && op.StopInput != "" {
		text := ptyStopInput(op.StopInput)
		if len(text) > maxPTYStopInput {
			r, err := s.load(ctx, op.InstanceID)
			if err != nil {
				return err
			}
			return s.rejectPending(ctx, op, i, r, "停止命令加回车后超过 4096 字节，未派发；请缩短命令后重试")
		}
		input["stopInput"] = text
	}
	if step.Action == removeBound {
		input = map[string]any{"nodeId": op.NodeID, "expected": op.Bindings[i], "confirm": true}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// 提交前先落盘，崩溃或超时只能依据这个编号查证。
	step.Status, step.Message = opReview, "已写入原派发意图，尚未确认回执"
	op.CleanupRetryAt = nil
	op.Status, op.Message = opRunning, "正在核对原操作回执"
	var intentErr error
	if op.ScheduleRunID != "" {
		intentErr = s.writeScheduledOperationIntent(ctx, op)
	} else if op.SaveOperationID != "" {
		intentErr = s.writeSaveScheduleOperationIntent(ctx, op)
	} else {
		intentErr = s.writeOperation(ctx, op, false)
	}
	if intentErr != nil {
		switch {
		case op.SaveOperationID != "" && (errors.Is(intentErr, store.ErrGamePresetConflict) || errors.Is(intentErr, store.ErrSaveAuthorization) || errors.Is(intentErr, store.ErrSaveConflict)):
			message := "原备份预设、目录或授权已变化，本电源步骤未派发"
			step.Status, step.Message = opFailed, message
			return s.recordOperationState(ctx, op, opFailed, message)
		case errors.Is(intentErr, store.ErrInstanceScheduleBusy), errors.Is(intentErr, store.ErrInstanceScheduleAuthorization), errors.Is(intentErr, store.ErrInstanceScheduleConflict), errors.Is(intentErr, store.ErrNodeMaintenance):
			message := "定时任务或原运行状态已变化，本步骤未派发"
			if errors.Is(intentErr, store.ErrInstanceScheduleBusy) {
				message = "实例仍有未结束操作，本定时任务步骤未派发"
			} else if errors.Is(intentErr, store.ErrInstanceScheduleAuthorization) {
				message = "定时任务授权已失效，本步骤未派发；请核对计划"
			}
			step.Status, step.Message = opFailed, message
			return s.recordOperationState(ctx, op, opFailed, message)
		default:
			return intentErr
		}
	}
	var err error
	var out map[string]any
	var taskID string
	switch step.Action {
	case forceAction, deleteNative:
		out, err = s.wire.Call(ctx, op.NodeID, plugin, step.Action, step.RequestID, input)
	default:
		taskID, err = s.wire.Submit(ctx, op.NodeID, plugin, step.Action, step.RequestID, input)
	}
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err != nil {
		if instancewire.NotDispatched(err) && step.Action != forceAction {
			step.Status = opPending
			return s.awaitStep(persist, op, i, "节点确认未受理，等待重新核对节点、授权与策略")
		}
		if instancewire.DefiniteRejection(err) {
			step.Status = opPending
			r, e := s.load(persist, op.InstanceID)
			if e != nil {
				return e
			}
			return s.rejectPending(persist, op, i, r, fmt.Sprintf("节点明确拒绝原动作（%s），未自动重试", status.Code(err)))
		}
		return s.waitOperationReceipt(persist, op, i, "尚未收到回执；按原编号核对，不会重新派发")
	}
	switch step.Action {
	case forceAction:
		if !truth(out, "accepted") {
			return s.waitOperationReceipt(persist, op, i, "立即终止回执未确认；仅核对原停止任务，不会重发")
		}
		return s.setStepState(persist, op, i, opRunning, "原代次立即终止已受理，等待原停止任务证明退出")
	case deleteNative:
		if receivedStep(*op, i, out) {
			return s.confirmStep(persist, op, i, "已核实删除原实例定义")
		}
		return s.setStepState(persist, op, i, opReview, "删除定义回执不符；只查询原实例是否仍存在，不会重发")
	default:
		if taskID == "" {
			return s.waitOperationReceipt(persist, op, i, "未获任务编号；只按原提交编号查询，不会重发")
		}
		step.TaskID = taskID
		return s.setStepState(persist, op, i, opRunning, "已受理持久任务，等待核对原任务结果")
	}
}

func canRecheckCleanup(op operationRecord, i int) bool {
	step := op.Steps[i]
	if op.Action != "delete" || op.Frozen || step.Status != opPending || step.TaskID != "" ||
		(step.Action != purgeNative && step.Action != removeBound) {
		return false
	}
	for _, st := range op.Steps[:i] {
		if isDefinitionStep(st.Action) && st.Status == opCompleted {
			return true
		}
	}
	return false
}

const cleanupRetryInterval = 5 * time.Second

func (s *Service) awaitStep(ctx context.Context, op *operationRecord, i int, msg string) error {
	if op.ScheduleRunID != "" {
		return s.setStepState(ctx, op, i, opFailed, msg+"；本轮已结束，节点恢复后不补发")
	}
	if manualPower(*op) {
		return s.setStepState(ctx, op, i, opFailed, msg+"；本次操作结束，节点恢复后可以重新操作")
	}
	if canRecheckCleanup(*op, i) {
		msg += "；清理步骤尚未派发，保留关联并按原清单复核，不更换目标或授权"
		retryAt := s.now().UTC().Add(cleanupRetryInterval)
		op.CleanupRetryAt = &retryAt
		op.Steps[i].Message = msg
		return s.recordOperationState(ctx, op, opReview, msg)
	}
	return s.setStepState(ctx, op, i, opPending, msg)
}

func manualPower(op operationRecord) bool {
	return op.ScheduleRunID == "" && isPower(op.Action)
}

func (s *Service) waitOperationReceipt(ctx context.Context, op *operationRecord, i int, msg string) error {
	state := opReview
	if manualPower(*op) {
		state = opRunning
	}
	return s.setStepState(ctx, op, i, state, msg)
}

func (s *Service) setStepState(ctx context.Context, op *operationRecord, i int, state, msg string) error {
	st := &op.Steps[i]
	if st.Status == state && st.Message == msg && op.Status == state && op.Message == msg {
		return nil
	}
	st.Status, st.Message = state, msg
	return s.recordOperationState(ctx, op, state, msg)
}

func (s *Service) confirmStep(ctx context.Context, op *operationRecord, i int, msg string) error {
	if op.Steps[i].Status == opCompleted {
		return nil
	}
	op.Steps[i].Status, op.Steps[i].Message = opCompleted, msg
	op.Status, op.Message = opRunning, msg
	return s.writeOperation(ctx, op, false)
}

func deletionBegan(op operationRecord) bool {
	for _, step := range op.Steps {
		if (isDefinitionStep(step.Action) || step.Action == purgeNative || step.Action == removeBound) &&
			(step.Status == opRunning || step.Status == opReview || step.Status == opCompleted) {
			return true
		}
	}
	return false
}

func (s *Service) rejectPending(ctx context.Context, op *operationRecord, i int, r Record, msg string) error {
	if op.Action == "delete" && deletionBegan(*op) {
		op.Frozen = true
		return s.setStepState(ctx, op, i, opReview, msg+"；已保留尚未清理的对象与原任务编号")
	}
	if op.Action == "delete" && r.Deleting {
		if err := s.db.SetInstanceDeleting(ctx, op.ID, r.NodeID, r.ID, false); err != nil {
			return err
		}
		s.changed()
	}
	return s.setStepState(ctx, op, i, opFailed, msg)
}

func (s *Service) reconcileForce(ctx context.Context, op *operationRecord, i int) error {
	parent, err := s.readOperation(ctx, op.OriginalOperationID)
	if errors.Is(err, ErrNotFound) {
		return s.setStepState(ctx, op, i, opFailed, "原停止操作已无法查证，不能确认立即终止的结果；请刷新实例状态")
	}
	if err != nil {
		return err
	}
	if parent.RunID == op.RunID && parent.StopMode == "forced" {
		return s.confirmStep(ctx, op, i, "原停止任务已证明同代次被立即终止")
	}
	if parent.StopMode == "exited" || !opLive(parent.Status) {
		return s.setStepState(ctx, op, i, opFailed, "原停止任务未证实立即终止效果，不再发送强停")
	}
	return nil
}

type powerObservation int

const (
	powerUnobserved powerObservation = iota
	powerOriginalExited
	powerStable
)

func (s *Service) applyPolled(ctx context.Context, before operationRecord, i int, result instancewire.TaskResult, observation powerObservation) error {
	defer s.lock(before.InstanceID)()
	op, err := s.readOperation(ctx, before.ID)
	if err != nil {
		return err
	}
	if op.Frozen || !opLive(op.Status) || nextStep(op) != i || op.Steps[i] != before.Steps[i] {
		return nil
	}
	st := &op.Steps[i]
	if result.TaskID != "" && st.TaskID == "" {
		st.TaskID = result.TaskID
		if err := s.writeOperation(ctx, &op, false); err != nil {
			return err
		}
	}
	if observation != powerUnobserved {
		r, err := s.load(ctx, op.InstanceID)
		if err != nil {
			return err
		}
		if r.NodeID == op.NodeID && r.Provider == op.Provider && r.RemoteID == op.RemoteID {
			if observation == powerStable {
				return s.setStepState(ctx, &op, i, opFailed, "原任务已无法确认，节点已报告当前运行状态；未重发或继续后续步骤，请刷新后操作")
			}
			msg := "已核实节点报告原运行已退出；原停止任务回执未确认，未重发停止"
			if op.Action == "restart" {
				return s.setStepState(ctx, &op, i, opFailed, msg+"，已取消后续启动；可手动开启")
			}
			return s.setStepState(ctx, &op, i, opCompleted, msg)
		}
	}
	switch result.State {
	case "pollUnavailable":
		if op.Status == opReview {
			return nil
		}
		return s.setStepState(ctx, &op, i, opRunning, "节点暂不可达，继续按原任务编号查询，不会重新派发")
	case "running":
		return s.setStepState(ctx, &op, i, opRunning, "正在核对原持久任务，未视为完成")
	case "succeeded":
		if !receivedStep(op, i, result.Result) {
			return s.waitOperationReceipt(ctx, &op, i, "原任务回执与清单对象、原代次或退出结果不符，未继续操作")
		}
		if op.Action == storageStopAction && str(result.Result, "stopMode") != "exited" {
			return s.setStepState(ctx, &op, i, opFailed, "节点未证明正常退出；核对原任务与当前实例，不重新派发")
		}
		if stoppingAction(st.Action) {
			op.StopMode = str(result.Result, "stopMode")
		}
		if st.Action == startAction && (op.ScheduleRunID != "" || op.SaveOperationID != "") {
			snapshot, err := instancewire.DecodeSnapshot(op.Provider, result.Result)
			if err != nil || snapshot.RunID == "" || snapshot.RunMode == "" {
				return s.setStepState(ctx, &op, i, opReview, "原开启任务回执缺少可信的新运行代次，后续动作未派发")
			}
			op.ResultRunID, op.ResultRunMode = snapshot.RunID, snapshot.RunMode
		}
		return s.confirmStep(ctx, &op, i, "已核实原任务回执与目标")
	case "failed":
		if retry, err := s.deferUnstartedLogPurge(ctx, &op, i, result); retry || err != nil {
			return err
		}
		msg := operationTaskDiagnostic(op.Provider, st.Action, result.Message) + "原持久任务明确失败，未继续下一步；请结合原任务编号核对节点"
		keepRejected := st.Action == deleteDockerKeep && result.Message == dockerKeepRejected
		if op.Action == "delete" && !keepRejected && (isDefinitionStep(st.Action) || deletionBegan(op)) {
			op.Frozen = true
			return s.setStepState(ctx, &op, i, opReview, msg+"；可能部分清理，关联与剩余清单保留")
		}
		r, e := s.load(ctx, op.InstanceID)
		if e != nil {
			return e
		}
		if keepRejected {
			st.Status = opPending
		}
		return s.rejectPending(ctx, &op, i, r, msg)
	default:
		return s.waitOperationReceipt(ctx, &op, i, operationTaskDiagnostic(op.Provider, st.Action, result.Message)+"未取得原任务确定回执；继续按原编号核对，不会重发")
	}
}

const nativeLogsDraining = "实例日志采集尚未收尾，请等结束后重试"

func (s *Service) deferUnstartedLogPurge(ctx context.Context, op *operationRecord, i int, result instancewire.TaskResult) (bool, error) {
	st := &op.Steps[i]
	if op.Action != "delete" || op.Provider != instancewire.Native || st.Action != purgeNative || result.Cancelled ||
		result.Message != nativeLogsDraining || st.TaskID == "" || result.TaskID != st.TaskID || len(op.LogPurgeDeferrals) >= 12 {
		return false, nil
	}
	found := false
	for _, prior := range op.Steps[:i] {
		found = found || prior.Action == deleteNative && prior.Status == opCompleted
	}
	if !found {
		return false, nil
	}
	// 节点在删除任何日志前明确拒绝了这项子任务；保留旧回执，只重新安排这一子步骤。
	old := *st
	old.Status, old.Message = opFailed, nativeLogsDraining
	op.LogPurgeDeferrals = append(op.LogPurgeDeferrals, old)
	st.Status, st.TaskID, st.RequestID, st.Message = opPending, "", operationID(), nativeLogsDraining
	next := s.now().UTC().Add(cleanupRetryInterval)
	op.CleanupRetryAt = &next
	return true, s.recordOperationState(ctx, op, opRunning, "等待节点收尾原生实例日志；本次未清理日志，保留原删除编号")
}

func operationTaskDiagnostic(provider, action, message string) string {
	if action == removeBound && strings.Contains(message, "links and child mounts are not accessible") {
		return directoryBoundaryDiagnostic
	}
	if provider == instancewire.Docker && action == startAction {
		// 保留 Engine 真正报告的绑定原因，但不复制可能含参数、路径或凭据的原始错误正文。
		m := strings.ToLower(message)
		switch {
		case strings.Contains(m, "port is already allocated"):
			return "Docker Engine 报告宿主端口被占用（port is already allocated）。"
		case strings.Contains(m, "address already in use") && (strings.Contains(m, "bind") || strings.Contains(m, "listen")):
			return "Docker Engine 报告宿主端口无法绑定（address already in use）。"
		case strings.Contains(m, "failed to bind host port") && strings.Contains(m, "permission denied"):
			return "Docker Engine 拒绝绑定宿主端口（permission denied）。"
		case strings.Contains(m, "failed to bind host port"):
			return "Docker Engine 报告宿主端口绑定失败（failed to bind host port）。"
		}
	}
	return taskDiagnostic(message)
}

const dockerKeepRejected = "此实例已有容器或未决容器归属，无法保证保留可写层；未删除实例、容器或数据"

func taskDiagnostic(message string) string {
	// 节点底层错误可含运行参数或宿主路径，只显示已识别的原因，不复制原正文。
	switch {
	case message == nativeLogsDraining:
		return "节点报告日志采集尚未收尾，本次未删除日志。"
	case message == dockerKeepRejected:
		return "存在原容器或未决容器归属，无法保留可写层；未删除任何对象。"
	case strings.Contains(message, "等待原 Docker 运行代次退出超时"):
		return "等待原容器退出超时；未重发命令或自动强停，请核对游戏是否支持该命令。"
	case strings.Contains(message, "未确认停止命令完整写入原 Docker 主终端"), strings.Contains(message, "向原 Docker 主终端派发停止命令超时"):
		return "未确认停止命令完整写入原容器终端，未重发。"
	case strings.Contains(message, "Docker 主终端当前不可写"), strings.Contains(message, "未打开原 Docker 主终端"):
		return "原容器主终端不可写或连接失败，未发送停止命令；请检查容器状态。"
	case strings.Contains(message, "无法在原容器核实原运行代次退出"):
		return "未能核实原容器的运行代次已退出，未重发命令。"
	case strings.Contains(message, "未执行正常退出通知，也未发送立即终止"):
		return "该运行无法收到正常退出通知，且未被立即终止。"
	case strings.Contains(message, "未确认原运行退出"), strings.Contains(message, "Engine 未确认原代次退出"):
		return "节点未证实原代次已退出。"
	case strings.Contains(message, "已切换代次"), strings.Contains(message, "runId 与当前运行代次不符"):
		return "原运行代次已变化。"
	case strings.Contains(message, "挂载清单"), strings.Contains(message, "的数据归属无法核实"):
		return "节点无法确认容器挂载数据的归属。"
	case strings.Contains(message, "原目录路径、对象或文件授权已变化"):
		return "原目录对象或文件授权已变化。"
	case strings.Contains(message, "已确认删除") || strings.Contains(message, "容器尚待核对"):
		return "节点报告清理不完整，部分对象可能已移除。"
	}
	return ""
}
