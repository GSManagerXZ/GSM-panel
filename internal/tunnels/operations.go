package tunnels

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type Operation struct {
	ID    string `json:"id"`
	Phase string `json:"phase"`
	Items []Item `json:"items"`
	Error string `json:"error,omitempty"`
}

type Item struct {
	TunnelID string            `json:"tunnelId,omitempty"`
	TaskID   string            `json:"taskId,omitempty"`
	Phase    string            `json:"phase"`
	Error    string            `json:"error,omitempty"`
	Output   map[string]any    `json:"output,omitempty"`
	Progress map[string]string `json:"progress,omitempty"`
}

type work struct {
	Item
	RequestID  string
	Attempted  bool
	PriorGuard bool
	Payload    map[string]any
}

type job struct {
	Action, Provider, Label, AuditCode string
	Actor                              instances.Actor
	MCP                                bool
	IP                                 string
	Rows                               []work
}

type ClientInput struct {
	RequestID       string `json:"requestId"`
	ProviderID      string `json:"providerId"`
	Action          string `json:"action"`
	ExpectedVersion string `json:"expectedVersion"`
	CandidateID     string `json:"candidateId"`
}

type VerifyInput struct {
	RequestID      string `json:"requestId"`
	ProviderID     string `json:"providerId"`
	TargetRevision string `json:"targetRevision"`
}

type CreateInput struct {
	RequestID      string      `json:"requestId"`
	ProviderID     string      `json:"providerId"`
	TargetID       string      `json:"targetId"`
	TargetRevision string      `json:"targetRevision"`
	Rows           []CreateRow `json:"rows"`
}

type CreateRow struct {
	Protocol   string `json:"protocol"`
	LocalPort  int    `json:"localPort"`
	PublicPort int    `json:"publicPort"`
}

type ManageInput struct {
	RequestID        string `json:"requestId"`
	Action           string `json:"action"`
	ExpectedRevision string `json:"expectedRevision"`
}

func (s *Service) Client(ctx context.Context, a instances.Actor, node string, in ClientInput) (Operation, error) {
	if err := authorize(a, true); err != nil {
		return Operation{}, err
	}
	if in.ProviderID != frp {
		return Operation{}, invalid("所选穿透驱动未注册")
	}
	p := map[string]any{"providerId": in.ProviderID}
	label := ""
	switch in.Action {
	case "install", "checkUpdate":
		if in.ExpectedVersion != "" || in.CandidateID != "" {
			return Operation{}, invalid("安装或检查更新不接收版本基线")
		}
		if in.Action == "install" {
			label = "安装 FRP 客户端"
		}
	case "update", "uninstall":
		if !validText(in.ExpectedVersion, 128) {
			return Operation{}, invalid("请核对当前客户端版本")
		}
		p["expectedVersion"] = in.ExpectedVersion
		if in.Action == "update" {
			if !validText(in.CandidateID, 128) {
				return Operation{}, invalid("请先检查最新候选版本")
			}
			p["candidateId"] = in.CandidateID
			label = "更新 FRP 客户端"
		} else {
			if in.CandidateID != "" {
				return Operation{}, invalid("卸载不接受候选版本")
			}
			label = "卸载 FRP 客户端"
		}
	default:
		return Operation{}, invalid("不支持该客户端维护动作")
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return Operation{}, err
	}
	action := "tunnel.client." + in.Action
	code := ""
	if label != "" {
		code = action
	}
	return s.submit(ctx, a, n, "", in.RequestID, in, job{Action: action, Provider: in.ProviderID, AuditCode: code, Label: label + "：「" + n.Name + "」", Rows: []work{{Payload: p}}}, nil, "", false)
}

func (s *Service) Verify(ctx context.Context, a instances.Actor, node, target string, in VerifyInput) (Operation, error) {
	if err := authorize(a, true); err != nil {
		return Operation{}, err
	}
	if in.ProviderID != frp || !validText(target, 128) || !validText(in.TargetRevision, 128) {
		return Operation{}, invalid("请核对穿透服务端及配置修订")
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return Operation{}, err
	}
	p := map[string]any{"providerId": in.ProviderID, "targetId": target, "targetRevision": in.TargetRevision}
	return s.submit(ctx, a, n, "", in.RequestID, p, job{Action: "tunnel.target.verify", Provider: in.ProviderID, Rows: []work{{Payload: p}}}, nil, "", false)
}

func (s *Service) Create(ctx context.Context, a instances.Actor, id string, in CreateInput) (out Operation, err error) {
	if !validID(in.RequestID) || in.ProviderID != frp || !validText(in.TargetID, 128) || !validText(in.TargetRevision, 128) || len(in.Rows) < 1 || len(in.Rows) > 16 {
		return out, invalid("请选择服务端，并提交 1 至 16 条端口映射和有效请求号")
	}
	public := map[struct {
		port     int
		protocol string
	}]bool{}
	for _, row := range in.Rows {
		key := struct {
			port     int
			protocol string
		}{row.PublicPort, row.Protocol}
		if !validPort(row.LocalPort) || !validPort(row.PublicPort) || row.Protocol != "tcp" && row.Protocol != "udp" || public[key] {
			return out, invalid("每条映射须填写有效端口与 TCP/UDP 协议，同协议的公网端口不得重复")
		}
		public[key] = true
	}
	err = s.instances.WithTunnelInstance(ctx, a, id, true, func(r instances.Record) error {
		n, e := s.db.Node(ctx, r.NodeID)
		if e != nil {
			return e
		}
		if found, prior, e := s.existing(ctx, a, n, id, in.RequestID, in); found {
			out = prior
			return e
		}
		ps, custom, e := s.instances.TunnelPorts(ctx, r)
		if e != nil {
			return e
		}
		targets, e := s.targets(ctx, n, in.ProviderID)
		if e != nil {
			return conflict("无法核实该实例节点的 FRP 服务端")
		}
		i := slices.IndexFunc(targets, func(t Target) bool {
			return t.ProviderID == in.ProviderID && t.TargetID == in.TargetID && t.Revision == in.TargetRevision
		})
		if i < 0 {
			return conflict("服务端不属于该实例节点，或配置修订已变化")
		}
		t := targets[i]
		j := job{Action: "tunnel.create", Provider: in.ProviderID, AuditCode: "tunnel.create", Label: "创建内网穿透：「" + r.Name + "」"}
		var bs []store.TunnelBinding
		for i, row := range in.Rows {
			address, e := targetAddress(ps, custom, a.User.Role == "admin", row.Protocol, row.LocalPort)
			if e != nil {
				return fmt.Errorf("第 %d 条映射：%w", i+1, e)
			}
			id := uuid.NewSHA1(uuid.MustParse(in.RequestID), fmt.Appendf(nil, "tunnel:%d", i)).String()
			v := Tunnel{ID: id, InstanceID: r.ID, InstanceName: r.Name, NodeID: n.ID, ProviderID: in.ProviderID, TargetID: t.TargetID, TargetName: t.Name, Protocol: row.Protocol, LocalAddress: address, LocalPort: row.LocalPort, PublicPort: row.PublicPort, Enabled: true, State: "pending"}
			b, e := json.Marshal(v)
			if e != nil {
				return e
			}
			bs = append(bs, store.TunnelBinding{ID: id, Data: b})
			j.Rows = append(j.Rows, work{Item: Item{TunnelID: id}, Payload: map[string]any{"providerId": v.ProviderID, "targetId": t.TargetID, "targetRevision": t.Revision, "tunnelId": id, "protocol": v.Protocol, "localAddress": address, "localPort": row.LocalPort, "publicPort": row.PublicPort}})
		}
		out, e = s.submit(ctx, a, n, id, in.RequestID, in, j, bs, "", false)
		return e
	})
	return
}

func targetAddress(options []instances.TunnelPort, custom, admin bool, protocol string, port int) (string, error) {
	address := ""
	for _, p := range options {
		if p.LocalPort != port || p.Protocol != protocol || !p.Verified && !admin {
			continue
		}
		if address != "" && p.Address != address {
			return "", invalid("同一宿主端口对应多个监听地址，无法确定目标")
		}
		address = p.Address
	}
	if address != "" {
		return address, nil
	}
	if custom && admin {
		return "127.0.0.1", nil
	}
	return "", invalid("该本机端口或协议未确认为此实例的发布端口")
}

func (s *Service) Manage(ctx context.Context, a instances.Actor, id string, in ManageInput) (out Operation, err error) {
	if !validID(id) || !validID(in.RequestID) || !validText(in.ExpectedRevision, 128) {
		return out, invalid("请提供原隧道、请求编号及最新修订")
	}
	var action, label string
	switch in.Action {
	case "enable":
		action = "tunnel.setEnabled"
		label = "开启内网穿透"
	case "disable":
		action = "tunnel.setEnabled"
		label = "关闭内网穿透"
	case "delete":
		action = "tunnel.delete"
		label = "删除内网穿透"
	default:
		return out, invalid("不支持该隧道操作")
	}
	b, err := s.db.TunnelBinding(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		r, e := s.db.TunnelOperation(ctx, in.RequestID)
		if e != nil || r.Fingerprint != fingerprint(r.NodeID, r.InstanceID, []any{id, in}) {
			return out, instances.ErrNotFound
		}
		return s.Operation(ctx, a, in.RequestID)
	}
	if err != nil {
		return out, err
	}
	run := func(r instances.Record) error {
		n, e := s.db.Node(ctx, r.NodeID)
		if e != nil {
			return e
		}
		if b.NodeID != n.ID || b.Registration != n.Registration {
			return conflict("原节点登记已变化，未向新节点提交操作")
		}
		intent := []any{id, in}
		if found, prior, e := s.existing(ctx, a, n, r.ID, in.RequestID, intent); found {
			out = prior
			return e
		}
		b, e = s.db.TunnelBinding(ctx, id)
		if errors.Is(e, sql.ErrNoRows) {
			return instances.ErrNotFound
		}
		if e != nil {
			return e
		}
		if b.LockOp != "" {
			return conflict("该隧道仍有未结束的操作，请先按原编号核对")
		}
		var v Tunnel
		if e = json.Unmarshal(b.Data, &v); e != nil {
			return e
		}
		current, e := s.mappings(ctx, n, v.ProviderID, id)
		if e != nil {
			return conflict("暂不能核实原隧道状态，请刷新后重试")
		}
		if len(current.Tunnels) != 1 || !sameMapping(v, current.Tunnels[0]) || current.Tunnels[0].Revision != in.ExpectedRevision || current.Tunnels[0].Deleting {
			return conflict("原隧道修订或状态已变化，请刷新后重试")
		}
		if in.Action == "enable" {
			ps, custom, e := s.instances.TunnelPorts(ctx, r)
			if e != nil {
				return e
			}
			address, e := targetAddress(ps, custom, a.User.Role == "admin", v.Protocol, v.LocalPort)
			if e != nil || address != v.LocalAddress {
				return conflict("原本机端口不再匹配此实例；请删除旧映射后重新创建")
			}
		}
		p := map[string]any{"providerId": v.ProviderID, "tunnelId": id, "expectedRevision": in.ExpectedRevision}
		if action == "tunnel.setEnabled" {
			p["enabled"] = in.Action == "enable"
		}
		j := job{Action: action, Provider: v.ProviderID, AuditCode: "tunnel." + in.Action, Label: label + "：「" + r.Name + "」", Rows: []work{{Item: Item{TunnelID: id}, Payload: p, PriorGuard: b.Guarded}}}
		out, e = s.submit(ctx, a, n, r.ID, in.RequestID, intent, j, nil, id, in.Action == "enable")
		return e
	}
	err = s.instances.WithTunnelInstance(ctx, a, b.InstanceID, in.Action == "enable", run)
	if errors.Is(err, instances.ErrNotFound) && a.User.Role == "admin" && in.Action == "delete" && !b.Guarded {
		// 实例已删除也允许管理员清理原节点上已经关闭的记录，不允许重新发布。
		err = run(instances.Record{ID: b.InstanceID, NodeID: b.NodeID, Name: "已删除实例"})
	}
	return
}

func fingerprint(node, instance string, input any) string {
	b, _ := json.Marshal([]any{node, instance, input})
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func (s *Service) existing(ctx context.Context, a instances.Actor, n store.Node, instance, id string, input any) (bool, Operation, error) {
	r, err := s.db.TunnelOperation(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, Operation{}, nil
	}
	if err != nil {
		return true, Operation{}, err
	}
	if r.Registration != n.Registration || r.OwnerID != a.User.ID || r.Fingerprint != fingerprint(n.ID, instance, input) {
		return true, Operation{}, store.ErrTunnelConflict
	}
	j, err := readJob(r)
	return true, j.view(id), err
}

func (s *Service) submit(ctx context.Context, a instances.Actor, n store.Node, instance, id string, input any, j job, create []store.TunnelBinding, manage string, enable bool) (Operation, error) {
	if !validID(id) {
		return Operation{}, invalid("请求编号须为有效 UUID")
	}
	u := uuid.MustParse(id)
	lock := &s.locks[u[0]%64]
	lock.Lock()
	defer lock.Unlock()
	if found, o, e := s.existing(ctx, a, n, instance, id, input); found {
		return o, e
	}
	if err := authorize(a, instance == ""); err != nil {
		return Operation{}, err
	}
	if s.wire == nil {
		return Operation{}, conflict("节点通道未就绪")
	}
	w := s.wire.ForRegistration(n.Registration)
	caps, err := w.Declarations(ctx, n.ID)
	if err != nil {
		return Operation{}, err
	}
	if !caps.SupportsAction(plugin, j.Action, true) {
		return Operation{}, conflict("请在该节点安装、启用或更新兼容的内网穿透插件")
	}
	if err := authorize(a, instance == ""); err != nil {
		return Operation{}, err
	}
	for i := range j.Rows {
		j.Rows[i].Phase = "pending"
		j.Rows[i].RequestID = uuid.NewSHA1(u, fmt.Appendf(nil, "task:%d", i)).String()
	}
	j.Actor = instances.Actor{User: a.User}
	j.MCP = a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID)
	j.IP = a.IP
	r := store.TunnelOperation{ID: id, NodeID: n.ID, Registration: n.Registration, InstanceID: instance, OwnerID: a.User.ID, Fingerprint: fingerprint(n.ID, instance, input)}
	r.Data, err = json.Marshal(j)
	if err != nil {
		return Operation{}, err
	}
	inserted, err := s.db.BeginTunnelOperation(ctx, r, create, manage, enable)
	if err != nil {
		return Operation{}, err
	}
	if !inserted {
		_, o, e := s.existing(ctx, a, n, instance, id, input)
		return o, e
	}
	if j.AuditCode != "" {
		s.audit(ctx, a, j.AuditCode, j.Label, id, "accepted")
	}
	// 每行先写「可能已派发」，再发节点 RPC；恢复只查询，不重放。
	for i := range j.Rows {
		x := &j.Rows[i]
		if err := authorize(a, instance == ""); err != nil || ctx.Err() != nil {
			break
		}
		x.Attempted = true
		if !s.recordJob(ctx, &r, j, nil) {
			break
		}
		task, e := w.Submit(ctx, n.ID, plugin, j.Action, x.RequestID, x.Payload)
		if e == nil {
			x.TaskID, x.Phase = task, "running"
		} else if instancewire.DefiniteRejection(e) {
			x.Phase, x.Error = "failed", "节点未受理此任务，请核对参数、插件能力与节点状态"
		} else {
			x.Phase, x.Error = "needsReview", "节点受理结果未知；请按原编号查证"
		}
		var changes []store.TunnelBindingChange
		if x.Phase == "failed" && x.TunnelID != "" {
			changes = append(changes, noChange(j.Action, *x))
		}
		if !s.recordJob(ctx, &r, j, changes) {
			break
		}
	}
	return j.view(id), nil
}

func noChange(action string, x work) store.TunnelBindingChange {
	return store.TunnelBindingChange{ID: x.TunnelID, Guarded: x.PriorGuard, Remove: action == "tunnel.create"}
}

func readJob(r store.TunnelOperation) (job, error) {
	var j job
	err := json.Unmarshal(r.Data, &j)
	return j, err
}
func terminal(phase string) bool {
	return phase == "succeeded" || phase == "failed" || phase == "cancelled"
}

func (j job) view(id string) Operation {
	o := Operation{ID: id, Items: make([]Item, 0, len(j.Rows)), Phase: "pending"}
	var succeeded, failed, cancelled, running, review int
	for _, x := range j.Rows {
		o.Items = append(o.Items, x.Item)
		switch x.Phase {
		case "succeeded":
			succeeded++
		case "failed":
			failed++
		case "cancelled":
			cancelled++
		case "needsReview":
			review++
		case "running":
			running++
		}
	}
	switch {
	case len(j.Rows) > 0 && succeeded == len(j.Rows):
		o.Phase = "succeeded"
	case len(j.Rows) > 0 && cancelled == len(j.Rows):
		o.Phase = "cancelled"
	case succeeded+failed+cancelled == len(j.Rows) && len(j.Rows) > 0:
		if succeeded > 0 {
			o.Phase = "partial"
		} else {
			o.Phase = "failed"
		}
	case review > 0:
		o.Phase = "needsReview"
		o.Error = "原操作具有效果未确认的条目；按此编号继续核对，不要重发"
	case running > 0:
		o.Phase = "running"
	}
	return o
}

func (s *Service) recordJob(ctx context.Context, r *store.TunnelOperation, j job, changes []store.TunnelBindingChange) bool {
	b, err := json.Marshal(j)
	if err != nil {
		return false
	}
	settled := true
	for _, x := range j.Rows {
		settled = settled && terminal(x.Phase)
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*time.Second)
	defer cancel()
	saved, err := s.db.SaveTunnelOperation(ctx, *r, b, settled, changes)
	if err != nil {
		s.log.Warn("保存穿透原回执失败", "id", r.ID, "error", err)
	}
	if saved {
		r.Data, r.Settled = b, settled
		if settled && j.AuditCode != "" {
			a := j.Actor
			a.ViaMCP, a.IP = j.MCP, j.IP
			phase := j.view(r.ID).Phase
			s.audit(ctx, a, j.AuditCode, j.Label, r.ID, phase)
		}
	}
	return saved
}

func (s *Service) Operation(ctx context.Context, a instances.Actor, id string) (Operation, error) {
	if !validID(id) {
		return Operation{}, instances.ErrNotFound
	}
	r, err := s.db.TunnelOperation(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return Operation{}, instances.ErrNotFound
	}
	if err != nil {
		return Operation{}, err
	}
	if r.InstanceID != "" {
		if _, err = s.instances.TunnelInstance(ctx, a, r.InstanceID); err != nil && !(a.User.Role == "admin" && errors.Is(err, instances.ErrNotFound) && authorize(a, true) == nil) {
			return Operation{}, err
		}
	} else {
		if err = authorize(a, true); err != nil {
			return Operation{}, err
		}
	}
	if a.User.Role != "admin" && r.OwnerID != a.User.ID {
		return Operation{}, instances.ErrNotFound
	}
	j, err := readJob(r)
	return j.view(id), err
}

func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	var after int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		ids, next, err := s.db.PendingTunnelOperations(ctx, after)
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("读取待核对穿透操作失败", "error", err)
			}
			continue
		}
		after = next
		var index int
		var wg sync.WaitGroup
		for index < len(ids) {
			end := min(index+4, len(ids))
			for _, id := range ids[index:end] {
				wg.Go(func() { s.reconcile(ctx, id) })
			}
			wg.Wait()
			index = end
		}
	}
}

func (s *Service) reconcile(ctx context.Context, id string) {
	u, e := uuid.Parse(id)
	if e != nil {
		return
	}
	lock := &s.locks[u[0]%64]
	if !lock.TryLock() {
		return
	}
	defer lock.Unlock()
	r, e := s.db.TunnelOperation(ctx, id)
	if e != nil || r.Settled {
		return
	}
	j, e := readJob(r)
	if e != nil {
		return
	}
	n, e := s.db.Node(ctx, r.NodeID)
	registered := e == nil && n.Registration == r.Registration
	var changes []store.TunnelBindingChange
	for i := range j.Rows {
		x := &j.Rows[i]
		if terminal(x.Phase) {
			continue
		}
		if !x.Attempted {
			x.Phase, x.Error = "failed", "面板未派发此条；核实后可单独重新提交"
			if x.TunnelID != "" {
				changes = append(changes, noChange(j.Action, *x))
			}
			continue
		}
		if !registered || s.wire == nil {
			x.Phase, x.Error = "needsReview", "未核实原节点登记，未转交或重发任务"
			continue
		}
		call, cancel := context.WithTimeout(ctx, 8*time.Second)
		result, err := s.wire.ForRegistration(n.Registration).Task(call, n.ID, plugin, j.Action, x.RequestID, x.TaskID)
		cancel()
		x.Progress = nil
		if err != nil {
			x.Phase, x.Error = "needsReview", "未取得原节点任务回执；重连后按原号查询"
			if !instancewire.NotDispatched(err) && status.Code(err) == codes.NotFound && x.TunnelID != "" {
				if change, ok := s.proveMapping(ctx, n, j, x); ok {
					changes = append(changes, change)
				}
			}
			continue
		}
		x.TaskID = result.TaskID
		x.Error = ""
		switch result.State {
		case "running":
			x.Phase = "running"
			if p := result.Progress; p != nil && p.GetPhase() != "" {
				x.Progress = map[string]string{"phase": p.GetPhase(), "bytesTransferred": strconv.FormatUint(p.GetBytesTransferred(), 10)}
				if p.TotalBytes != nil {
					x.Progress["totalBytes"] = strconv.FormatUint(*p.TotalBytes, 10)
				}
				if p.BytesPerSecond != nil {
					x.Progress["bytesPerSecond"] = strconv.FormatUint(*p.BytesPerSecond, 10)
				}
			}
		case "succeeded":
			x.Output = result.Result
			if x.TunnelID != "" {
				if change, ok := proveOutput(j.Action, x, result.Result); ok {
					changes = append(changes, change)
				} else {
					x.Phase, x.Error = "needsReview", "任务结束，但未核实此隧道的原变更回执"
				}
			} else {
				confirmMaintenance(j.Action, x, result.Result)
			}
		case "failed":
			x.Phase, x.Error = "failed", result.Message
			if x.Error == "" {
				x.Error = "节点确认操作失败"
			}
			if result.Cancelled {
				x.Phase = "cancelled"
			}
			if x.TunnelID != "" {
				if result.Cancelled || result.Queued {
					changes = append(changes, noChange(j.Action, *x))
				} else if change, ok := s.proveMapping(ctx, n, j, x); ok {
					changes = append(changes, change)
				} else {
					x.Phase, x.Error = "needsReview", "节点任务失败，但此映射的实际状态仍未核实"
					if m, err := s.mappings(ctx, n, j.Provider, x.TunnelID); err == nil && unchangedAfterRejection(j, *x, m) {
						x.Phase, x.Error = "failed", result.Message
						changes = append(changes, noChange(j.Action, *x))
					}
				}
			}
		default:
			x.Phase, x.Error = "needsReview", "节点任务结果未知，请查证原操作和实际状态"
			if x.TunnelID != "" {
				if change, ok := s.proveMapping(ctx, n, j, x); ok {
					changes = append(changes, change)
				}
			}
		}
	}
	b, _ := json.Marshal(j)
	if string(b) != string(r.Data) {
		s.recordJob(ctx, &r, j, changes)
	}
}

func unchangedAfterRejection(j job, x work, m inventory) bool {
	if j.Action == "tunnel.create" {
		return len(m.Tunnels) == 0 && len(m.Deleted) == 0
	}
	return len(m.Tunnels) == 1 && m.Tunnels[0].TunnelID == x.TunnelID && m.Tunnels[0].ProviderID == j.Provider && m.Tunnels[0].Revision == x.Payload["expectedRevision"] && m.Tunnels[0].RequestID != x.RequestID
}

func (s *Service) proveMapping(ctx context.Context, n store.Node, j job, x *work) (store.TunnelBindingChange, bool) {
	view, e := s.mappings(ctx, n, j.Provider, x.TunnelID)
	if e != nil {
		return store.TunnelBindingChange{}, false
	}
	if j.Action == "tunnel.delete" {
		for _, d := range view.Deleted {
			if d.ProviderID == j.Provider && d.TunnelID == x.TunnelID && d.RequestID == x.RequestID && d.Deleted && d.LocalRevoked {
				x.Phase, x.Error = "succeeded", ""
				x.Output = map[string]any{"localRevoked": true, "upstreamConfirmed": false}
				return store.TunnelBindingChange{ID: x.TunnelID, Remove: true}, true
			}
		}
	}
	for _, m := range view.Tunnels {
		if m.ProviderID == j.Provider && m.TunnelID == x.TunnelID && m.RequestID == x.RequestID {
			v, _ := decode[map[string]any](m)
			return proveOutput(j.Action, x, v)
		}
	}
	return store.TunnelBindingChange{}, false
}

func proveOutput(action string, x *work, out map[string]any) (store.TunnelBindingChange, bool) {
	uncertain := store.TunnelBindingChange{}
	if out["tunnelId"] != x.TunnelID || out["providerId"] != x.Payload["providerId"] || out["requestId"] != x.RequestID {
		return uncertain, false
	}
	change := store.TunnelBindingChange{ID: x.TunnelID}
	state, _ := out["state"].(string)
	reason, _ := out["reason"].(string)
	switch action {
	case "tunnel.delete":
		if out["deleted"] != true || out["localRevoked"] != true {
			return uncertain, false
		}
		change.Remove = true
	case "tunnel.create", "tunnel.setEnabled":
		enabled, ok := out["enabled"].(bool)
		if !ok || out["deleting"] == true || (action == "tunnel.create" && !enabled) || (action == "tunnel.setEnabled" && enabled != x.Payload["enabled"]) || state == "unknown" || state == "pending" || state == "" || !enabled && state != "disabled" {
			return uncertain, false
		}
		change.Guarded = enabled
		if enabled && state != "online" {
			if reason == "" {
				reason = "已保存映射，但上游尚未确认注册"
			}
			x.Phase, x.Error, x.Output = "failed", reason, out
			return change, true
		}
	default:
		return uncertain, false
	}
	x.Phase, x.Error, x.Output = "succeeded", "", out
	return change, true
}

func confirmMaintenance(action string, x *work, out map[string]any) {
	x.Phase = "succeeded"
	switch action {
	case "tunnel.target.verify":
		if out["state"] != "online" {
			x.Phase = "failed"
			x.Error, _ = out["reason"].(string)
			if x.Error == "" {
				x.Error = "服务端未确认登录"
			}
		}
	case "tunnel.client.install", "tunnel.client.update":
		if out["installed"] != true || out["available"] != true {
			x.Phase, x.Error = "needsReview", "节点未确认客户端已安装且可用"
		}
	case "tunnel.client.uninstall":
		if out["installed"] != false || out["cleanupPending"] != false {
			x.Phase, x.Error = "needsReview", "节点未确认客户端与待清理项均已移除"
		}
	case "tunnel.client.checkUpdate":
		if out["lastCheck"] == nil {
			x.Phase, x.Error = "needsReview", "节点未返回版本检查结果"
		}
	}
}
