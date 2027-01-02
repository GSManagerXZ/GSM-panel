package instances

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// 实例事件策略与运行状态；事实以节点提供方的同步回执为准。
type CrashRestartPolicy struct {
	Enabled             bool   `json:"enabled"`
	Condition           string `json:"condition"`
	DelaySeconds        int    `json:"delaySeconds"`
	MaxRetries          int    `json:"maxRetries"`
	StableWindowSeconds int    `json:"stableWindowSeconds"`
}
type AutoStartPolicy struct {
	Enabled      bool `json:"enabled"`
	DelaySeconds int  `json:"delaySeconds"`
}
type EventPolicy struct {
	CrashRestart CrashRestartPolicy `json:"crashRestart"`
	AutoStart    AutoStartPolicy    `json:"autoStart"`
}
type EventRecord struct {
	Kind     string  `json:"kind"`
	AtMs     int64   `json:"atMs"`
	Outcome  string  `json:"outcome"`
	Attempt  *int    `json:"attempt"`
	ExitCode *int64  `json:"exitCode"`
	Signal   *string `json:"signal"`
	Message  string  `json:"message"`
}
type EventRuntimeState struct {
	CrashRetries      int          `json:"crashRetries"`
	CircuitOpen       bool         `json:"circuitOpen"`
	CircuitReason     *string      `json:"circuitReason"`
	PendingRestartAtMs *int64      `json:"pendingRestartAtMs"`
	LastEvent         *EventRecord `json:"lastEvent"`
}
type EventsView struct {
	InstanceID        string            `json:"instanceId"`
	Version           int64             `json:"version"`
	Supported         bool              `json:"supported"`
	UnsupportedReason string            `json:"unsupportedReason,omitempty"`
	Events            EventPolicy       `json:"events"`
	EventState        EventRuntimeState `json:"eventState"`
}
type EventsInput struct {
	Version      int64       `json:"version"`
	Events       EventPolicy `json:"events"`
	ResetCircuit bool        `json:"resetCircuit"`
}

func eventsInvalid(message string) error { return fmt.Errorf("%w：%s", ErrInvalid, message) }

// 事件策略随 Agent 自启或崩溃自动拉起进程；参数范围必须完整声明，不隐式补默认值。
func (in EventPolicy) validate() error {
	switch in.CrashRestart.Condition {
	case "on_failure", "always":
	default:
		return eventsInvalid("崩溃重启 condition 仅允许 on_failure 或 always")
	}
	if in.CrashRestart.DelaySeconds < 1 || in.CrashRestart.DelaySeconds > 300 {
		return eventsInvalid("崩溃重启 delaySeconds 须在 1 到 300 秒之间")
	}
	if in.CrashRestart.MaxRetries < 0 || in.CrashRestart.MaxRetries > 20 {
		return eventsInvalid("崩溃重启 maxRetries 须在 0 到 20 之间")
	}
	if in.CrashRestart.StableWindowSeconds < 10 || in.CrashRestart.StableWindowSeconds > 3600 {
		return eventsInvalid("崩溃重启 stableWindowSeconds 须在 10 到 3600 秒之间")
	}
	if in.AutoStart.DelaySeconds < 0 || in.AutoStart.DelaySeconds > 300 {
		return eventsInvalid("自启动 delaySeconds 须在 0 到 300 秒之间")
	}
	return nil
}

// eventsPayload 把策略编码成提供方动作输入；数字经 JSON 归一，避免 structpb 拒绝自定义结构。
func eventsPayload(events EventPolicy) (map[string]any, error) {
	b, err := json.Marshal(events)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	return out, json.Unmarshal(b, &out)
}

// decodeEvents 核对回执归属并解码；回执不含策略或实例不符时不能当作结果发布。
func decodeEvents(r Record, out map[string]any) (EventPolicy, EventRuntimeState, error) {
	b, err := json.Marshal(out)
	if err != nil {
		return EventPolicy{}, EventRuntimeState{}, err
	}
	var reply struct {
		InstanceID string            `json:"instanceId"`
		Events     EventPolicy       `json:"events"`
		EventState EventRuntimeState `json:"eventState"`
	}
	if err = json.Unmarshal(b, &reply); err != nil {
		return EventPolicy{}, EventRuntimeState{}, err
	}
	if reply.InstanceID != r.RemoteID {
		return EventPolicy{}, EventRuntimeState{}, fmt.Errorf("%w：节点返回的实例编号不符", ErrConflict)
	}
	return reply.Events, reply.EventState, nil
}

func (s *Service) GetEvents(ctx context.Context, actor Actor, id string) (EventsView, error) {
	r, err := s.authorized(ctx, actor, id, false)
	if err != nil {
		return EventsView{}, err
	}
	if r.RemoteID == "" {
		return EventsView{}, ErrConflict
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return EventsView{}, err
	}
	if !caps.ByMode[r.Mode].Events {
		return EventsView{InstanceID: r.ID, Version: r.Version, Supported: false,
			UnsupportedReason: "当前节点插件或原生 Runner 版本不支持事件管理，请升级并重载对应插件"}, nil
	}
	out, err := s.wire.Call(call, r.NodeID, r.Provider, "instance.events.get", operationID(), map[string]any{"instanceId": r.RemoteID})
	if err != nil {
		return EventsView{}, err
	}
	events, state, err := decodeEvents(r, out)
	if err != nil {
		return EventsView{}, err
	}
	return EventsView{InstanceID: r.ID, Version: r.Version, Supported: true, Events: events, EventState: state}, nil
}

func (s *Service) SaveEvents(ctx context.Context, actor Actor, id string, in EventsInput) (EventsView, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, actor, id, false)
	if err != nil {
		return EventsView{}, err
	}
	if r.Deleting || r.RemoteID == "" || r.Version != in.Version {
		return EventsView{}, ErrConflict
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return EventsView{}, err
	}
	if expiredAt(r, s.now()) && (in.Events.CrashRestart.Enabled || in.Events.AutoStart.Enabled) {
		return EventsView{}, fmt.Errorf("%w：实例已到期，禁止开启自动重启或自启动", ErrConflict)
	}
	if err = in.Events.validate(); err != nil {
		return EventsView{}, err
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return EventsView{}, err
	}
	if !caps.ByMode[r.Mode].Events {
		return EventsView{}, fmt.Errorf("%w：当前节点插件版本不支持事件管理，请升级对应插件后重试", ErrConflict)
	}
	if err = actor.check(false); err != nil {
		return EventsView{}, err
	}
	payload, err := eventsPayload(in.Events)
	if err != nil {
		return EventsView{}, err
	}
	out, err := s.wire.Call(call, r.NodeID, r.Provider, "instance.events.save", operationID(),
		map[string]any{"instanceId": r.RemoteID, "events": payload, "resetCircuit": in.ResetCircuit})
	if err != nil {
		// 保存结果未核实也要留审计线索；不保存请求正文。
		s.record(ctx, actor, "updateInstanceEvents", "修改实例事件策略："+r.Name, r.ID, "failed")
		return EventsView{}, err
	}
	events, state, err := decodeEvents(r, out)
	if err != nil {
		s.record(ctx, actor, "updateInstanceEvents", "修改实例事件策略："+r.Name, r.ID, "failed")
		return EventsView{}, err
	}
	r.Version++
	if err = s.update(ctx, r); err != nil {
		return EventsView{}, err
	}
	s.record(ctx, actor, "updateInstanceEvents", "修改实例事件策略："+r.Name, r.ID, "succeeded")
	return EventsView{InstanceID: r.ID, Version: r.Version, Supported: true, Events: events, EventState: state}, nil
}
