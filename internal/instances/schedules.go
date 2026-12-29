package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const (
	maxInstanceSchedules = 8
	maxScheduleActions   = 10
	maxScheduleTextBytes = 4095
)

type ScheduleAction struct {
	Mode    string `json:"mode,omitempty"`
	Type    string `json:"type"`
	DelayMs int64  `json:"delayMs,omitempty"`
	Text    string `json:"text,omitempty"`
}

func (a *ScheduleAction) UnmarshalJSON(data []byte) error {
	type raw ScheduleAction
	var value raw
	if e := json.Unmarshal(data, &value); e != nil {
		return e
	}
	var fields map[string]json.RawMessage
	if e := json.Unmarshal(data, &fields); e != nil {
		return e
	}
	for k, v := range fields {
		switch k {
		case "type":
		case "mode":
			if value.Type != "backup" || string(v) == "null" || value.Mode == "" {
				return ErrInvalid
			}
		case "text", "delayMs":
			if value.Type == "backup" {
				return ErrInvalid
			}
		default:
			return ErrInvalid
		}
	}
	*a = ScheduleAction(value)
	return nil
}
func (a ScheduleAction) MarshalJSON() ([]byte, error) {
	if a.Type == "delay" {
		return json.Marshal(struct {
			Type    string `json:"type"`
			DelayMs int64  `json:"delayMs"`
		}{a.Type, a.DelayMs})
	}
	type action ScheduleAction
	return json.Marshal(action(a))
}

type ScheduleActionCapability struct {
	Supported    bool     `json:"supported"`
	Reason       string   `json:"reason,omitempty"`
	AllowedModes []string `json:"allowedModes,omitempty"`
}

type ScheduleCapabilities struct {
	Actions map[string]ScheduleActionCapability `json:"actions"`
}

type SchedulePayload struct {
	Name          string           `json:"name"`
	Rule          ScheduleRule     `json:"rule"`
	RemainingRuns *int64           `json:"remainingRuns"`
	Actions       []ScheduleAction `json:"actions"`
}

type CreateScheduleInput struct {
	RequestID string `json:"requestId"`
	SchedulePayload
}

type UpdateScheduleInput struct {
	Version int64 `json:"version"`
	SchedulePayload
}

type DeleteScheduleInput struct {
	Version int64 `json:"version"`
}

type ScheduleRunStep struct {
	SaveOperationID string     `json:"saveOperationId,omitempty"`
	SaveID          string     `json:"saveId,omitempty"`
	Index           int        `json:"index"`
	Type            string     `json:"type"`
	Status          string     `json:"status"`
	Message         string     `json:"message"`
	RequestID       string     `json:"requestId,omitempty"`
	TaskID          string     `json:"taskId,omitempty"`
	OperationID     string     `json:"operationId,omitempty"`
	StartedAt       *time.Time `json:"startedAt,omitempty"`
	FinishedAt      *time.Time `json:"finishedAt,omitempty"`
	ResumeAt        *time.Time `json:"resumeAt,omitempty"`
}

type ScheduleRunView struct {
	ID          string            `json:"id"`
	ScheduleID  string            `json:"scheduleId"`
	ScheduledAt time.Time         `json:"scheduledAt"`
	Status      string            `json:"status"`
	Message     string            `json:"message"`
	StartedAt   *time.Time        `json:"startedAt"`
	FinishedAt  *time.Time        `json:"finishedAt"`
	Steps       []ScheduleRunStep `json:"steps"`
}

type ScheduleView struct {
	ID            string           `json:"id"`
	InstanceID    string           `json:"instanceId"`
	Version       int64            `json:"version"`
	Name          string           `json:"name"`
	Rule          ScheduleRule     `json:"rule"`
	RemainingRuns *int64           `json:"remainingRuns"`
	Actions       []ScheduleAction `json:"actions"`
	Status        string           `json:"status"`
	PauseReason   string           `json:"pauseReason"`
	NextRunAt     *time.Time       `json:"nextRunAt"`
	LastRun       *ScheduleRunView `json:"lastRun"`
	CreatedAt     time.Time        `json:"createdAt"`
	UpdatedAt     time.Time        `json:"updatedAt"`
}

type ScheduleListView struct {
	InstanceID   string               `json:"instanceId"`
	MaxActive    int                  `json:"maxActive"`
	MaxSteps     int                  `json:"maxSteps"`
	Capabilities ScheduleCapabilities `json:"capabilities"`
	Schedules    []ScheduleView       `json:"schedules"`
}

type ScheduleRunsView struct {
	ScheduleID string            `json:"scheduleId"`
	Runs       []ScheduleRunView `json:"runs"`
}

type scheduleRecord struct {
	ScheduleView
	DirectoryBackup *BackupPresetRef `json:"directoryBackup,omitempty"`
	Anchor          time.Time        `json:"anchor"`
	PayloadDigest   string           `json:"payloadDigest"`
	OwnerID         int64            `json:"ownerId"`
	OwnerRole       string           `json:"ownerRole"`
	OwnerName       string           `json:"ownerName"`
}

type scheduleRunRecord struct {
	ScheduleRunView
	InstanceID, NodeID, Provider, RemoteID, Name, RunID, RunMode string
	ScheduleVersion                                              int64
	OwnerID                                                      int64
	OwnerName                                                    string
	UpdatedAt                                                    time.Time
	OwnerRole                                                    string
	Actions                                                      []ScheduleAction
	DirectoryBackup                                              *BackupPresetRef `json:"directoryBackup,omitempty"`
	Cursor                                                       int
}

type scheduleObservation struct {
	caps     instancewire.Caps
	snapshot *instancewire.Snapshot
	reason   string
}

func scheduleError(message string) error { return fmt.Errorf("%w：%s", ErrInvalid, message) }

func validateSchedulePayload(input SchedulePayload, now time.Time) (SchedulePayload, error) {
	input.Name = strings.TrimSpace(input.Name)
	if !utf8.ValidString(input.Name) || utf8.RuneCountInString(input.Name) < 1 || utf8.RuneCountInString(input.Name) > 64 || len(input.Name) > 256 {
		return SchedulePayload{}, scheduleError("任务名称须为 1 到 64 个字符")
	}
	if err := input.Rule.Validate(now); err != nil {
		return SchedulePayload{}, err
	}
	if input.RemainingRuns != nil && (*input.RemainingRuns < 1 || *input.RemainingRuns > 9_007_199_254_740_991) {
		return SchedulePayload{}, scheduleError("重复次数必须是可精确表示的正整数；不限次数请留空")
	}
	if len(input.Actions) < 1 || len(input.Actions) > maxScheduleActions {
		return SchedulePayload{}, scheduleError("每个任务必须包含 1 到 10 个动作")
	}
	for i := range input.Actions {
		action := &input.Actions[i]
		if action.Type != "backup" && action.Mode != "" {
			return SchedulePayload{}, scheduleError("只有备份动作可指定模式")
		}
		switch action.Type {
		case "backup":
			if action.Mode == "" {
				action.Mode = "stopped"
			}
			if action.Text != "" || action.DelayMs != 0 || !validSaveMode("java", action.Mode) {
				return SchedulePayload{}, scheduleError("备份动作仅接受有效的备份模式")
			}
		case "delay":
			if action.DelayMs < 0 || action.DelayMs > math.MaxInt64/int64(time.Millisecond) || action.Text != "" {
				return SchedulePayload{}, scheduleError(fmt.Sprintf("第 %d 步延迟须为可表示的非负整数毫秒", i+1))
			}
		case "command":
			if !utf8.ValidString(action.Text) || len(action.Text) == 0 || len(action.Text) > maxScheduleTextBytes || strings.ContainsAny(action.Text, "\x00\r\n") || action.DelayMs != 0 {
				return SchedulePayload{}, scheduleError(fmt.Sprintf("第 %d 步命令须为 1 到 %d 字节的单行 UTF-8 文本，不得包含 NUL 或换行", i+1, maxScheduleTextBytes))
			}
		case "stop", "start", "restart", "kill":
			if action.DelayMs != 0 || action.Text != "" {
				return SchedulePayload{}, scheduleError(fmt.Sprintf("第 %d 步电源动作不能包含其他参数", i+1))
			}
		default:
			return SchedulePayload{}, scheduleError(fmt.Sprintf("第 %d 步动作类型无效", i+1))
		}
	}
	return input, nil
}

func scheduleDigest(ownerID int64, ownerRole string, input SchedulePayload) (string, error) {
	payload, err := json.Marshal(struct {
		OwnerID   int64
		OwnerRole string
		Payload   SchedulePayload
	}{ownerID, ownerRole, input})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(payload)
	return hex.EncodeToString(digest[:]), nil
}

func scheduleViewFromRow(row store.InstanceSchedule) (scheduleRecord, error) {
	var record scheduleRecord
	if err := json.Unmarshal(row.Data, &record); err != nil {
		return record, fmt.Errorf("读取定时任务规则失败：%w", err)
	}
	record.ID, record.InstanceID, record.Version, record.Name = row.ID, row.InstanceID, row.Version, row.Name
	record.OwnerID, record.OwnerRole = row.OwnerID, row.OwnerRole
	record.Status, record.NextRunAt = scheduleViewStatus(row.Status), row.NextAt
	record.RemainingRuns, record.CreatedAt, record.UpdatedAt = row.Remaining, row.CreatedAt, row.UpdatedAt
	if record.Actions == nil {
		record.Actions = []ScheduleAction{}
	}
	return record, nil
}

func scheduleViewStatus(status string) string {
	if status == "completed" {
		return "exhausted"
	}
	return status
}

func scheduleViewToData(record scheduleRecord) ([]byte, error) { return json.Marshal(record) }

func scheduleRunFromRow(row store.InstanceScheduleRun) (scheduleRunRecord, error) {
	var record scheduleRunRecord
	if err := json.Unmarshal(row.Data, &record); err != nil {
		return record, fmt.Errorf("读取定时任务执行记录失败：%w", err)
	}
	record.ID, record.ScheduleID, record.ScheduledAt = row.ID, row.ScheduleID, row.TriggerAt
	record.Status, record.ScheduleVersion, record.UpdatedAt = row.Status, row.ScheduleVersion, row.UpdatedAt
	if record.Steps == nil {
		record.Steps = []ScheduleRunStep{}
	}
	if record.Actions == nil {
		record.Actions = []ScheduleAction{}
	}
	return record, nil
}

func scheduleRunToRow(record scheduleRunRecord, revision int64, operationID string) (store.InstanceScheduleRun, error) {
	data, err := json.Marshal(record)
	if err != nil {
		return store.InstanceScheduleRun{}, err
	}
	return store.InstanceScheduleRun{ID: record.ID, ScheduleID: record.ScheduleID, InstanceID: record.InstanceID, NodeID: record.NodeID,
		Status: record.Status, ScheduleVersion: record.ScheduleVersion, Revision: revision, TriggerAt: record.ScheduledAt, UpdatedAt: record.UpdatedAt, OperationID: operationID, Data: data}, nil
}

func scheduleRunView(record scheduleRunRecord) ScheduleRunView {
	view := record.ScheduleRunView
	view.Steps = append(make([]ScheduleRunStep, 0, len(record.Steps)), record.Steps...)
	for i := range view.Steps {
		view.Steps[i].ResumeAt = nil
	}
	return view
}

func (s *Service) scheduleObservation(ctx context.Context, record Record) scheduleObservation {
	result := scheduleObservation{reason: "节点失联或能力暂不可核实"}
	if s.wire == nil {
		return result
	}
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, record.NodeID)
	if err != nil {
		result.reason = scheduleNodeReason(err)
		return result
	}
	result.caps = caps
	snapshot, err := s.wire.Get(call, record.NodeID, record.Provider, record.RemoteID)
	if err != nil {
		result.reason = scheduleNodeReason(err)
		return result
	}
	if snapshot.ID != record.RemoteID || snapshot.Mode != record.Mode {
		result.reason = "节点返回的实例身份或运行方式不符，不能使用动作能力"
		return result
	}
	result.snapshot = &snapshot
	result.reason = ""
	return result
}

func scheduleNodeReason(err error) string {
	if strings.Contains(err.Error(), "维护") {
		return "节点由本面板维护下线，无法核实动作能力"
	}
	return "节点失联或暂不能核实动作能力；可查看、刷新和删除既有计划"
}

func (s *Service) scheduleCapabilities(record Record, observation scheduleObservation, backupKind string) ScheduleCapabilities {
	actions := map[string]ScheduleActionCapability{}
	set := func(name string, ok bool, reason string) {
		if ok {
			actions[name] = ScheduleActionCapability{Supported: true}
		} else {
			actions[name] = ScheduleActionCapability{Supported: false, Reason: reason}
		}
	}
	set("delay", true, "")
	edition, _, _ := minecraftSavePreset(record.GamePresetID)
	reason := "当前预设未声明存档备份"
	switch backupKind {
	case "minecraft":
		reason = observation.caps.MinecraftSavesProblem()
	case store.DirectoryBackupEdition:
		reason = observation.caps.DirectoryBackupsProblem()
	}
	if reason == "" && observation.snapshot == nil {
		reason = observation.reason
	}
	actions["backup"] = ScheduleActionCapability{Supported: reason == "", Reason: reason, AllowedModes: backupModes(edition)}
	if observation.snapshot == nil {
		for _, action := range []string{"command", "stop", "start", "restart", "kill"} {
			set(action, false, observation.reason)
		}
		return ScheduleCapabilities{Actions: actions}
	}
	caps, snap := observation.caps, *observation.snapshot
	mode := caps.ByMode[record.Mode]
	if snap.RunMode != "" && !stoppedState(snap.State) {
		mode = caps.ByMode[snap.RunMode]
	}
	plugin := record.Provider
	canStart := caps.SupportsAction(plugin, "instance.start", true)
	set("start", canStart, plugin+" 未声明异步 instance.start，不能开启实例")
	canStop := mode.GracefulStop && (record.Provider != instancewire.Docker || record.StopInput == "" || mode.StopInput)
	stopReason := "当前节点或 Runner 未确认正常停止或配置的停止命令能力"
	set("stop", canStop, stopReason)
	set("restart", canStart && (stoppedState(snap.State) || canStop), "当前节点未确认启动或正常停止能力")
	kill := mode.Kill && caps.SupportsAction(plugin, "instance.kill", true)
	if !kill {
		set("kill", false, plugin+" 或当前 Runner 未提供异步 instance.kill；正常停止等待中的实例可按原 instance.forceStop 核对")
	} else {
		set("kill", true, "")
	}
	command := false
	commandReason := "当前运行方式没有可核实的输入通道"
	switch {
	case record.Provider == instancewire.Native && record.Mode == "native":
		configured, _ := snap.Config["managedStdin"].(bool)
		command = mode.ManagedStdin && mode.SendCommand && (configured || snap.RunManagedStdin)
		if !mode.ManagedStdin || !mode.SendCommand {
			commandReason = "当前原生 Runner 未确认受管 stdin 能力；请升级兼容插件/Runner，并在编辑实例中启用后重新启动"
		} else if !configured && !snap.RunManagedStdin {
			commandReason = "当前原生运行未启用受管 stdin；请在编辑实例启用并重新启动"
		}
	case record.Mode == "pty" || record.Provider == instancewire.Docker:
		command = mode.Terminal && mode.SendCommand
		if !command {
			commandReason = "当前运行方式未提供已核实的主终端输入流"
		}
	}
	set("command", command, commandReason)
	return ScheduleCapabilities{Actions: actions}
}

func (s *Service) ListSchedules(ctx context.Context, actor Actor, instanceID string) (ScheduleListView, error) {
	record, err := s.authorized(ctx, actor, instanceID, false)
	if err != nil {
		return ScheduleListView{}, err
	}
	observation := s.scheduleObservation(ctx, record)
	backupKind, _, err := s.backupDefinition(ctx, record)
	if err != nil {
		return ScheduleListView{}, err
	}
	rows, err := s.db.InstanceScheduleSummaries(ctx, instanceID, nil)
	if err != nil {
		return ScheduleListView{}, err
	}
	views := make([]ScheduleView, 0, len(rows))
	for _, row := range rows {
		view, err := scheduleSummaryView(row)
		if err != nil {
			return ScheduleListView{}, err
		}
		views = append(views, view)
	}
	if _, err := s.authorized(ctx, actor, instanceID, false); err != nil {
		return ScheduleListView{}, err
	}
	return ScheduleListView{InstanceID: instanceID, MaxActive: maxInstanceSchedules, MaxSteps: maxScheduleActions,
		Capabilities: s.scheduleCapabilities(record, observation, backupKind), Schedules: views}, nil
}

func (s *Service) GetSchedule(ctx context.Context, actor Actor, instanceID, scheduleID string) (ScheduleView, error) {
	if _, err := s.authorized(ctx, actor, instanceID, false); err != nil {
		return ScheduleView{}, err
	}
	rows, err := s.db.InstanceScheduleSummaries(ctx, instanceID, &scheduleID)
	if err != nil {
		return ScheduleView{}, err
	}
	if len(rows) == 0 {
		return ScheduleView{}, ErrNotFound
	}
	view, err := scheduleSummaryView(rows[0])
	if err != nil {
		return ScheduleView{}, err
	}
	if _, err := s.authorized(ctx, actor, instanceID, false); err != nil {
		return ScheduleView{}, err
	}
	return view, nil
}

func scheduleSummaryView(row store.InstanceScheduleSummary) (ScheduleView, error) {
	plan, err := scheduleViewFromRow(row.Plan)
	if err != nil {
		return ScheduleView{}, err
	}
	if row.LastRun != nil {
		run, err := scheduleRunFromRow(*row.LastRun)
		if err != nil {
			return ScheduleView{}, err
		}
		view := scheduleRunView(run)
		plan.LastRun = &view
	}
	if plan.Status == "paused" {
		plan.PauseReason = "原授权已失效或实例已到期；请由仍有权的用户核对并重新保存计划"
	}
	return plan.ScheduleView, nil
}

func (s *Service) schedulePayload(ctx context.Context, record Record, payload SchedulePayload, now time.Time) (SchedulePayload, *BackupPresetRef, error) {
	validated, err := validateSchedulePayload(payload, now)
	if err != nil {
		return SchedulePayload{}, nil, err
	}
	observation := s.scheduleObservation(ctx, record)
	backupKind, preset, err := s.backupDefinition(ctx, record)
	if err != nil {
		return SchedulePayload{}, nil, err
	}
	capabilities := s.scheduleCapabilities(record, observation, backupKind)
	var ref *BackupPresetRef
	for i, action := range validated.Actions {
		if action.Type == "backup" && !slices.Contains(capabilities.Actions["backup"].AllowedModes, action.Mode) {
			return SchedulePayload{}, nil, scheduleError("当前存档来源不支持该备份模式；只有 Minecraft Java 可使用尽力热备")
		}
		capability, ok := capabilities.Actions[action.Type]
		if !ok || !capability.Supported {
			reason := "节点能力当前不可用"
			if ok && capability.Reason != "" {
				reason = capability.Reason
			}
			return SchedulePayload{}, nil, fmt.Errorf("%w：第 %d 步%s不可用：%s", ErrConflict, i+1, scheduleActionLabel(action.Type), reason)
		}
		if action.Type == "backup" && backupKind == store.DirectoryBackupEdition {
			ref = &BackupPresetRef{preset.ID, preset.Revision}
		}
	}
	return validated, ref, nil
}

func scheduleActionLabel(action string) string {
	return map[string]string{"backup": "备份存档", "delay": "延迟", "command": "发送命令", "stop": "停止实例", "start": "开启实例", "restart": "重启实例", "kill": "终止实例"}[action]
}

func (s *Service) CreateSchedule(ctx context.Context, actor Actor, instanceID string, input CreateScheduleInput) (ScheduleView, error) {
	requestID, err := uuid.Parse(input.RequestID)
	if err != nil || requestID == uuid.Nil || input.RequestID != requestID.String() {
		return ScheduleView{}, scheduleError("requestId 必须是有效 UUID")
	}
	defer s.lock(instanceID)()
	record, err := s.authorized(ctx, actor, instanceID, false)
	if err != nil {
		return ScheduleView{}, err
	}
	input.Name = strings.TrimSpace(input.Name)
	digest, err := scheduleDigest(actor.User.ID, actor.User.Role, input.SchedulePayload)
	if err != nil {
		return ScheduleView{}, err
	}
	prior, err := s.db.InstanceScheduleByRequest(ctx, instanceID, input.RequestID, digest, actor.User.ID)
	if err == nil {
		return s.GetSchedule(ctx, actor, instanceID, prior.ID)
	}
	if !errors.Is(err, store.ErrInstanceScheduleNotFound) {
		return ScheduleView{}, err
	}
	if record.RemoteID == "" || record.Deleting || expiredAt(record, s.now()) {
		return ScheduleView{}, fmt.Errorf("%w：实例未完整核实、正在删除或已到期，不能新建定时任务", ErrConflict)
	}
	payload, directoryBackup, err := s.schedulePayload(ctx, record, input.SchedulePayload, s.now().UTC())
	if err != nil {
		return ScheduleView{}, err
	}
	now := s.now().UTC()
	anchor := now
	next, err := payload.Rule.Next(now, &anchor)
	if err != nil || next.IsZero() {
		if err != nil {
			return ScheduleView{}, err
		}
		return ScheduleView{}, scheduleError("规则没有未来触发时点")
	}
	id := uuid.NewString()
	view := ScheduleView{ID: id, InstanceID: instanceID, Version: 1, Name: payload.Name, Rule: payload.Rule, RemainingRuns: payload.RemainingRuns,
		Actions: payload.Actions, Status: "active", PauseReason: "", NextRunAt: &next, LastRun: nil, CreatedAt: now, UpdatedAt: now}
	stored := scheduleRecord{ScheduleView: view, DirectoryBackup: directoryBackup, Anchor: anchor, PayloadDigest: digest, OwnerID: actor.User.ID, OwnerRole: actor.User.Role, OwnerName: actor.User.Username}
	data, err := scheduleViewToData(stored)
	if err != nil {
		return ScheduleView{}, err
	}
	row := store.InstanceSchedule{ID: id, InstanceID: instanceID, NodeID: record.NodeID, OwnerID: actor.User.ID, OwnerRole: actor.User.Role,
		Name: payload.Name, NameKey: strings.ToLower(payload.Name), RequestID: input.RequestID, PayloadDigest: digest, Status: "active", Version: 1,
		NextAt: &next, Remaining: payload.RemainingRuns, CreatedAt: now, UpdatedAt: now, Data: data}
	if err := actor.check(false); err != nil {
		return ScheduleView{}, err
	}
	created, fresh, err := s.db.CreateInstanceSchedule(ctx, row)
	if errors.Is(err, store.ErrInstanceScheduleLimit) || errors.Is(err, store.ErrInstanceScheduleName) || errors.Is(err, store.ErrInstanceScheduleRequest) {
		return ScheduleView{}, fmt.Errorf("%w：%s", ErrConflict, err.Error())
	}
	if err != nil {
		return ScheduleView{}, err
	}
	if fresh {
		s.record(ctx, actor, "createInstanceSchedule", "创建实例定时任务：「"+record.Name+" / "+payload.Name+"」", instanceID+"/"+id, "success")
	}
	result, err := scheduleViewFromRow(created)
	if err != nil {
		return ScheduleView{}, err
	}
	return result.ScheduleView, nil
}

func (s *Service) UpdateSchedule(ctx context.Context, actor Actor, instanceID, scheduleID string, input UpdateScheduleInput) (ScheduleView, error) {
	defer s.lock(instanceID)()
	record, err := s.authorized(ctx, actor, instanceID, false)
	if err != nil {
		return ScheduleView{}, err
	}
	if record.Deleting || expiredAt(record, s.now()) {
		return ScheduleView{}, fmt.Errorf("%w：实例正在删除或已到期，不能更新定时任务", ErrConflict)
	}
	row, err := s.db.InstanceSchedule(ctx, instanceID, scheduleID)
	if err != nil {
		return ScheduleView{}, err
	}
	if row.Version != input.Version || row.Status == "deleted" || row.Status == "detached" {
		return ScheduleView{}, store.ErrInstanceScheduleConflict
	}
	payload, directoryBackup, err := s.schedulePayload(ctx, record, input.SchedulePayload, s.now().UTC())
	if err != nil {
		return ScheduleView{}, err
	}
	now := s.now().UTC()
	anchor := now
	next, err := payload.Rule.Next(now, &anchor)
	if err != nil || next.IsZero() {
		if err != nil {
			return ScheduleView{}, err
		}
		return ScheduleView{}, scheduleError("规则没有未来触发时点")
	}
	view := ScheduleView{ID: row.ID, InstanceID: instanceID, Version: row.Version + 1, Name: payload.Name, Rule: payload.Rule,
		RemainingRuns: payload.RemainingRuns, Actions: payload.Actions, Status: "active", PauseReason: "", NextRunAt: &next,
		LastRun: nil, CreatedAt: row.CreatedAt, UpdatedAt: now}
	stored := scheduleRecord{ScheduleView: view, DirectoryBackup: directoryBackup, Anchor: anchor, OwnerID: actor.User.ID, OwnerRole: actor.User.Role, OwnerName: actor.User.Username}
	data, err := scheduleViewToData(stored)
	if err != nil {
		return ScheduleView{}, err
	}
	row.OwnerID, row.OwnerRole, row.Name, row.NameKey = actor.User.ID, actor.User.Role, payload.Name, strings.ToLower(payload.Name)
	row.Status, row.Version, row.NextAt, row.Remaining, row.UpdatedAt, row.Data = "active", input.Version, &next, payload.RemainingRuns, now, data
	if err := actor.check(false); err != nil {
		return ScheduleView{}, err
	}
	if err := s.db.UpdateInstanceSchedule(ctx, row); errors.Is(err, store.ErrInstanceScheduleName) || errors.Is(err, store.ErrInstanceScheduleLimit) {
		return ScheduleView{}, fmt.Errorf("%w：%s", ErrConflict, err.Error())
	} else if err != nil {
		return ScheduleView{}, err
	}
	updated, err := s.db.InstanceSchedule(ctx, instanceID, scheduleID)
	if err != nil {
		return ScheduleView{}, err
	}
	result, err := scheduleViewFromRow(updated)
	if err != nil {
		return ScheduleView{}, err
	}
	s.record(ctx, actor, "updateInstanceSchedule", "修改实例定时任务：「"+record.Name+" / "+payload.Name+"」", instanceID+"/"+scheduleID, "success")
	return result.ScheduleView, nil
}

func (s *Service) DeleteSchedule(ctx context.Context, actor Actor, instanceID, scheduleID string, input DeleteScheduleInput) error {
	defer s.lock(instanceID)()
	record, err := s.authorized(ctx, actor, instanceID, false)
	if err != nil {
		return err
	}
	row, err := s.db.InstanceSchedule(ctx, instanceID, scheduleID)
	if err != nil {
		return err
	}
	if row.Version != input.Version || row.Status == "deleted" || row.Status == "detached" {
		return store.ErrInstanceScheduleConflict
	}
	if err := actor.check(false); err != nil {
		return err
	}
	if err := s.db.DeleteInstanceSchedule(ctx, instanceID, scheduleID, input.Version, s.now().UTC()); err != nil {
		return err
	}
	s.record(ctx, actor, "deleteInstanceSchedule", "删除实例定时任务：「"+record.Name+" / "+row.Name+"」", instanceID+"/"+scheduleID, "success")
	return nil
}

func (s *Service) ScheduleRuns(ctx context.Context, actor Actor, instanceID, scheduleID string) (ScheduleRunsView, error) {
	if _, err := s.authorized(ctx, actor, instanceID, false); err != nil {
		return ScheduleRunsView{}, err
	}
	plan, err := s.db.InstanceSchedule(ctx, instanceID, scheduleID)
	if err != nil || plan.Status == "deleted" || plan.Status == "detached" {
		if errors.Is(err, store.ErrInstanceScheduleNotFound) || err == nil {
			return ScheduleRunsView{}, ErrNotFound
		}
		return ScheduleRunsView{}, err
	}
	rows, err := s.db.InstanceScheduleRuns(ctx, instanceID, scheduleID)
	if err != nil {
		return ScheduleRunsView{}, err
	}
	view := ScheduleRunsView{ScheduleID: scheduleID, Runs: make([]ScheduleRunView, 0, len(rows))}
	for _, row := range rows {
		run, err := scheduleRunFromRow(row)
		if err != nil {
			return ScheduleRunsView{}, err
		}
		view.Runs = append(view.Runs, scheduleRunView(run))
	}
	if _, err := s.authorized(ctx, actor, instanceID, false); err != nil {
		return ScheduleRunsView{}, err
	}
	return view, nil
}
