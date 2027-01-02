package instances

import (
	"context"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// 只用于已核实的原代次停机状态：不转发终端控制，输出继续回放。
var ErrTerminalRunReadOnly = errors.New("原终端运行正在停止或已结束，不能发送终端控制")

// 客户端只能提交面板实例编号和期望代次，节点、插件及远端 ID 全部由本地关联解出。
type StreamTarget struct {
	NodeID, Provider, RemoteID, RunID, Name string
	ExpiresAt                               *time.Time
	TerminalReadOnly                        bool
}

func (s *Service) CheckAccess(ctx context.Context, a Actor, id string) error {
	_, err := s.StreamExpiry(ctx, a, id)
	return err
}

func (s *Service) CheckTerminalWriteAccess(ctx context.Context, a Actor, id string) error {
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return err
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return errors.Join(ErrTerminalRunReadOnly, err)
	}
	return nil
}
func (s *Service) StreamExpiry(ctx context.Context, a Actor, id string) (*time.Time, error) {
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return nil, err
	}
	if r.Deleting || r.RemoteID == "" {
		return nil, ErrConflict
	}
	n, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		return nil, err
	}
	if n.Maintenance {
		return nil, store.ErrNodeMaintenance
	}
	var deadline *time.Time
	if a.User.Role != "admin" {
		deadline = r.ExpiresAt
	}
	if a.SessionID != "" {
		until, err := s.db.InstanceSessionUntil(ctx, a.SessionID, a.User.ID)
		if err != nil {
			return nil, err
		}
		if !until.IsZero() && (deadline == nil || until.Before(*deadline)) {
			deadline = &until
		}
	}
	return deadline, nil
}
func (s *Service) StreamTarget(ctx context.Context, a Actor, id, runID, kind string) (StreamTarget, error) {
	var t StreamTarget
	if runID == "" || (kind != "terminal" && kind != "resources") {
		return t, ErrInvalid
	}
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return t, err
	}
	if r.Deleting || r.RemoteID == "" {
		return t, ErrConflict
	}
	snap, err := s.wire.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
	if err != nil {
		return t, err
	}
	terminalMode := snap.RunMode == "pty" || snap.RunMode == "docker"
	terminalReadOnly := kind == "terminal" && terminalMode && (snap.State == "stopped" || snap.State == "exited" || snap.State == "stopping" && !snap.Terminal)
	if snap.ID != r.RemoteID || snap.RunID != runID || (!terminalReadOnly && snap.State != "running" && snap.State != "stopping") {
		return t, errors.Join(ErrConflict, errors.New("当前运行代次与所选代次不一致，未连接"))
	}
	if kind == "terminal" && (!terminalMode || !snap.Terminal && !terminalReadOnly) || kind == "resources" && !(snap.RunMode == "native" || snap.RunMode == "docker") {
		return t, errors.Join(ErrConflict, errors.New("当前运行模式不支持此订阅"))
	}
	fresh, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return t, err
	}
	if fresh.Deleting || fresh.NodeID != r.NodeID || fresh.Provider != r.Provider || fresh.RemoteID != r.RemoteID {
		return t, ErrConflict
	}
	t = StreamTarget{NodeID: fresh.NodeID, Provider: fresh.Provider, RemoteID: fresh.RemoteID, RunID: snap.RunID, Name: fresh.Name, TerminalReadOnly: terminalReadOnly}
	if a.User.Role != "admin" {
		t.ExpiresAt = fresh.ExpiresAt
	}
	return t, nil
}
func (s *Service) RecordTerminal(ctx context.Context, a Actor, id, name, outcome string) {
	s.record(ctx, a, "useInstanceTerminal", "使用实例终端：「"+name+"」", id, outcome)
}
