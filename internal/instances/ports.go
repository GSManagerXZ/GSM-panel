package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type PortPreviewInput struct {
	Config      map[string]any `json:"config"`
	InstanceID  string         `json:"instanceId,omitempty"`
	Version     int64          `json:"version,omitempty"`
	PortChanges []ports.Change `json:"portChanges,omitempty"`
}

func portError(err error) error {
	switch {
	case errors.Is(err, ports.ErrInvalid):
		return fmt.Errorf("%w：%s", ErrInvalid, err)
	case errors.Is(err, ports.ErrConflict):
		return fmt.Errorf("%w：%s", ErrConflict, err)
	}
	return err
}

func portTarget(r Record) store.PortTarget {
	return store.PortTarget{Node: r.NodeID, ID: r.ID, Name: r.Name, Remote: r.RemoteID, Provider: r.Provider}
}

func savedPorts(r Record) ports.Saved {
	if r.Ports != nil {
		return *r.Ports
	}
	return ports.Saved{}
}

func (s *Service) NodePortPool(ctx context.Context, a Actor, node string) (p ports.Pool, err error) {
	if err = a.check(true); err != nil {
		return
	}
	p, _, _, err = s.db.NodePortPool(ctx, node)
	if err == nil {
		err = a.check(true)
	}
	return
}

func (s *Service) SetNodePortPool(ctx context.Context, a Actor, node string, in ports.Pool) (ports.Pool, error) {
	if err := a.check(true); err != nil {
		return ports.Pool{}, err
	}
	in, err := in.Normalize()
	if err != nil {
		return ports.Pool{}, portError(err)
	}
	before, _, _, err := s.db.NodePortPool(ctx, node)
	if err != nil {
		return ports.Pool{}, err
	}
	if before.Version != in.Version {
		return ports.Pool{}, portError(ports.Conflict("节点端口池版本已变化；请刷新设置后重试"))
	}
	// 新配置可能覆盖此前不在池内的 Docker 映射，先用同一稳定节点身份读取已有定义。
	if !slices.Equal(before.TCP, in.TCP) || !slices.Equal(before.UDP, in.UDP) {
		defer s.lock("dirs:" + node)()
		if err := s.observeNodeDockerPorts(ctx, a, node); err != nil {
			return ports.Pool{}, err
		}
	}
	if err := a.check(true); err != nil {
		return ports.Pool{}, err
	}
	old, out, name, err := s.db.SetPortPool(ctx, node, in)
	if err != nil {
		return ports.Pool{}, portError(err)
	}
	if !slices.Equal(old.TCP, out.TCP) || !slices.Equal(old.UDP, out.UDP) {
		s.record(ctx, a, "setNodePortPool", "设置节点端口池：「"+name+"」", node, "success")
	}
	if old.DisplayHost != out.DisplayHost {
		s.record(ctx, a, "setNodeDisplayAddress", "设置节点对外显示地址：「"+name+"」", node, "success")
	}
	return out, nil
}

func (s *Service) observeNodeDockerPorts(ctx context.Context, a Actor, node string) error {
	if s.wire == nil {
		return nil
	}
	caps, err := s.wire.Capabilities(ctx, node)
	if err != nil || !caps.SupportsAction("process.docker", "instance.list", false) {
		return nil
	}
	if err := a.check(true); err != nil {
		return err
	}
	snaps, err := s.wire.List(ctx, node, "process.docker")
	if err != nil {
		return nil
	} // 已知配置保留；不宣称能发现失联节点或宿主上的全部占用。
	for _, snap := range snaps {
		if !catalogRemoteID(snap.ID) || snap.Mode != "docker" {
			continue
		}
		if err := s.observeDockerPorts(ctx, Record{NodeID: node, Provider: "process.docker", RemoteID: snap.ID, Name: snap.Name}, snap); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) observeDockerPorts(ctx context.Context, r Record, snap instancewire.Snapshot) error {
	if snap.Mode != "docker" {
		return nil
	}
	return s.db.ObserveDockerPorts(ctx, portTarget(r), ports.DockerBindings(snap.Config))
}

func (s *Service) NodePorts(ctx context.Context, a Actor, node string, page, pageSize int) (ports.Page, error) {
	if err := a.check(true); err != nil {
		return ports.Page{}, err
	}
	if page == 0 {
		page = 1
	}
	if pageSize == 0 {
		pageSize = 50
	}
	if page < 1 || pageSize < 1 || pageSize > 100 {
		return ports.Page{}, catalogInvalid("端口页码须为正整数，每页数量须为 1–100")
	}
	snapshot, err := s.db.PortSnapshot(ctx, node)
	if err != nil {
		return ports.Page{}, err
	}
	online := false
	if s.wire != nil && !snapshot.Maintenance {
		for _, claims := range snapshot.Claims {
			if slices.ContainsFunc(claims, func(c store.PortClaim) bool { return c.Status == "" && c.ID != "" }) {
				caps, err := s.wire.Capabilities(ctx, node)
				online = err == nil && caps.SupportsAction("process.docker", "instance.list", false)
				break
			}
		}
	}
	if err := a.check(true); err != nil {
		return ports.Page{}, err
	}
	return snapshot.Page(page, pageSize, online), nil
}

func (s *Service) PreviewPorts(ctx context.Context, a Actor, node string, in PortPreviewInput) (ports.Preview, error) {
	if err := a.check(true); err != nil {
		return ports.Preview{}, err
	}
	mode := catalogString(in.Config, "mode")
	if catalogProvider(mode) == "" {
		return ports.Preview{}, catalogInvalid("请提供包含有效 mode 的实例配置")
	}
	r := Record{NodeID: node}
	if in.InstanceID != "" {
		defer s.lock(in.InstanceID)()
		var err error
		r, err = s.authorized(ctx, a, in.InstanceID, true)
		if err != nil {
			return ports.Preview{}, err
		}
		if r.NodeID != node || r.Version != in.Version || r.Deleting || r.Provider != catalogProvider(mode) {
			return ports.Preview{}, ErrConflict
		}
		if err := s.ensureInstanceIdle(ctx, r.ID); err != nil {
			return ports.Preview{}, err
		}
	} else if len(in.PortChanges) != 0 || in.Version != 0 {
		return ports.Preview{}, catalogInvalid("修改现有分配时请同时提供实例编号和版本")
	}
	snapshot, err := s.db.PortSnapshot(ctx, node)
	if err != nil {
		return ports.Preview{}, err
	}
	plan, err := ports.Build(in.Config, snapshot.Pool, snapshot.Blocked(portTarget(r)), savedPorts(r), in.PortChanges)
	if err != nil {
		return ports.Preview{}, portError(err)
	}
	if _, err = catalogCommandForAgent(mode, plan.Config); err != nil {
		return ports.Preview{}, err
	}
	return plan.Preview, a.check(true)
}

func portConfigView(r Record, agent map[string]any) map[string]any {
	view := catalogCommandForView(agent)
	p := r.Ports
	if p == nil || agent == nil || p.Digest == "" {
		return view
	}
	if digest, err := catalogConfigDigest(r.Mode, agent); err != nil || digest != p.Digest {
		return view
	}
	if p.Template != nil {
		view["startCommand"] = *p.Template
	}
	if rows, ok := agent["ports"].([]any); ok && len(p.Auto) > 0 {
		out := make([]any, 0, len(rows))
		for _, raw := range rows {
			row, ok := raw.(map[string]any)
			if ok && slices.ContainsFunc(p.Auto, func(m ports.Mapping) bool { return ports.IsMapping(row, m) }) {
				row = maps.Clone(row)
				row["autoHostPort"] = true
				raw = row
			}
			out = append(out, raw)
		}
		view["ports"] = out
	}
	return view
}

func (s *Service) setPortConnections(ctx context.Context, r Record, v *View, admin bool) error {
	if r.Ports == nil || len(r.Ports.Assignments) == 0 {
		return nil
	}
	pool, _, endpoint, err := s.db.NodePortPool(ctx, r.NodeID)
	if err != nil {
		return err
	}
	host, panelHost := ports.ConnectionHost(pool.DisplayHost, endpoint)
	for _, a := range r.Ports.Assignments {
		v.Connections = append(v.Connections, ports.Connection{Port: a.Port, Protocols: a.Protocols, Host: host, PanelHost: panelHost, Purpose: a.Purpose, Split: a.Split})
	}
	if admin {
		v.PortAssignments = r.Ports.Assignments
	}
	return nil
}

func (s *Service) reserveCatalogPorts(ctx context.Context, op *operationRecord, r *Record, newPreset string, config map[string]any, changes []ports.Change, validate func(map[string]any) (map[string]any, error)) (map[string]any, error) {
	var agent map[string]any
	op.UpdatedAt = s.now().UTC()
	err := s.db.ReserveCatalogOperation(ctx, portTarget(*r), op.ID, op.Version, newPreset, func(snapshot store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		old := savedPorts(*r)
		plan, err := ports.Build(config, snapshot.Pool, snapshot.Blocked(portTarget(*r)), old, changes)
		if err != nil {
			return nil, nil, err
		}
		agent, err = validate(plan.Config)
		if err != nil {
			return nil, nil, err
		}
		if len(plan.Assignments) > 0 || len(old.Assignments) > 0 {
			r.Ports = &plan.Saved
			op.PortAdded, op.PortUpdated, op.PortReleased = portDiff(old.Assignments, plan.Assignments)
		}
		b, err := json.Marshal(op)
		return b, plan.Assignments, err
	})
	if err != nil {
		return nil, portError(err)
	}
	s.syncOperationTask(ctx, *op)
	return agent, nil
}

func portDiff(old, next []ports.Assignment) (added, updated, released []int) {
	for _, p := range next {
		i := slices.IndexFunc(old, func(a ports.Assignment) bool { return p.Port == a.Port })
		if i < 0 {
			added = append(added, p.Port)
		} else if a := old[i]; a.Purpose != p.Purpose || a.Split != p.Split || !slices.Equal(p.Protocols, a.Protocols) || !slices.Equal(p.Variables, a.Variables) {
			updated = append(updated, p.Port)
		}
	}
	for _, p := range old {
		if !slices.ContainsFunc(next, func(a ports.Assignment) bool { return p.Port == a.Port }) {
			released = append(released, p.Port)
		}
	}
	return
}

func (s *Service) portAudit(ctx context.Context, a Actor, op *operationRecord, code, label, status string, numbers []int) {
	if len(numbers) == 0 {
		return
	}
	list := make([]string, 0, len(numbers))
	for _, n := range numbers {
		list = append(list, strconv.Itoa(n))
	}
	s.record(ctx, a, code, label+"：「"+op.NodeName+" / "+op.Name+"」端口 "+strings.Join(list, ", "), op.NodeID+"/"+op.InstanceID+"/"+op.ID, status)
}
