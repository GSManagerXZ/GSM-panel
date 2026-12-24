// Package tunnels 管理面板绑定、授权和持久回执；节点插件才执行穿透。
package tunnels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const plugin = "network.tunnel"
const frp = "frp"

var ErrTargetSaveUnconfirmed = errors.New("服务端配置结果未确认")

type Service struct {
	db        *store.Store
	instances *instances.Service
	wire      *instancewire.Service
	history   *audit.Store
	log       *slog.Logger
	locks     [64]sync.Mutex
}

func New(db *store.Store, i *instances.Service, w *instancewire.Service, h *audit.Store, l *slog.Logger) *Service {
	if l == nil {
		l = slog.Default()
	}
	return &Service{db: db, instances: i, wire: w, history: h, log: l}
}

type Provider struct {
	ProviderID     string   `json:"providerId"`
	Protocols      []string `json:"protocols"`
	RequiresClient bool     `json:"requiresClient"`
	RequiresTarget bool     `json:"requiresTarget"`
	Platforms      []string `json:"platforms"`
}

type Target struct {
	ProviderID            string `json:"providerId"`
	TargetID              string `json:"targetId"`
	Name                  string `json:"name"`
	ServerAddress         string `json:"serverAddress"`
	VerifiedServerAddress string `json:"verifiedServerAddress,omitempty"`
	ServerPort            int    `json:"serverPort"`
	TLSMode               string `json:"tlsMode"`
	Revision              string `json:"revision"`
	State                 string `json:"state"`
	Reason                string `json:"reason,omitempty"`
	Warning               string `json:"warning,omitempty"`
}

type Options struct {
	NodeID           string                  `json:"nodeId"`
	Providers        []Provider              `json:"providers"`
	Client           map[string]any          `json:"client,omitempty"`
	Targets          []Target                `json:"targets"`
	Issue            string                  `json:"issue,omitempty"`
	NodeAddress      string                  `json:"nodeAddress,omitempty"`
	LocalAddress     string                  `json:"localAddress,omitempty"`
	Ports            *[]instances.TunnelPort `json:"ports,omitempty"`
	CanUseCustomPort bool                    `json:"canUseCustomPort"`
}

type Tunnel struct {
	ID           string `json:"id"`
	InstanceID   string `json:"instanceId"`
	InstanceName string `json:"instanceName"`
	NodeID       string `json:"nodeId"`
	ProviderID   string `json:"providerId"`
	TargetID     string `json:"targetId"`
	TargetName   string `json:"targetName"`
	Protocol     string `json:"protocol"`
	LocalAddress string `json:"localAddress"`
	LocalPort    int    `json:"localPort"`
	PublicPort   int    `json:"publicPort"`
	PublicHost   string `json:"publicHost,omitempty"`
	Endpoint     string `json:"endpoint,omitempty"`
	Enabled      bool   `json:"enabled"`
	State        string `json:"state"`
	Reason       string `json:"reason,omitempty"`
	Revision     string `json:"revision,omitempty"`
	ObservedAt   string `json:"observedAt,omitempty"`
}

type mapping struct {
	TargetID       string `json:"targetId"`
	TargetRevision string `json:"targetRevision"`
	TunnelID       string `json:"tunnelId"`
	ProviderID     string `json:"providerId"`
	Protocol       string `json:"protocol"`
	LocalAddress   string `json:"localAddress"`
	LocalPort      int    `json:"localPort"`
	PublicPort     int    `json:"publicPort"`
	Enabled        bool   `json:"enabled"`
	Deleting       bool   `json:"deleting"`
	State          string `json:"state"`
	Reason         string `json:"reason"`
	Revision       string `json:"revision"`
	ObservedAt     string `json:"observedAt"`
	RequestID      string `json:"requestId"`
}

type inventory struct {
	Tunnels []mapping `json:"tunnels"`
	Deleted []struct {
		ProviderID   string `json:"providerId"`
		TargetID     string `json:"targetId"`
		TunnelID     string `json:"tunnelId"`
		RequestID    string `json:"requestId"`
		Deleted      bool   `json:"deleted"`
		LocalRevoked bool   `json:"localRevoked"`
	} `json:"deleted"`
}

func decode[T any](in any) (out T, err error) {
	b, err := json.Marshal(in)
	if err == nil {
		err = json.Unmarshal(b, &out)
	}
	return
}

func invalid(msg string) error  { return fmt.Errorf("%w：%s", instances.ErrInvalid, msg) }
func conflict(msg string) error { return fmt.Errorf("%w：%s", instances.ErrConflict, msg) }
func validPort(p int) bool      { return p > 0 && p <= 65535 }
func validID(s string) bool {
	v, e := uuid.Parse(s)
	return e == nil && v != uuid.Nil && s == v.String()
}
func validText(s string, max int) bool {
	return len(s) > 0 && len(s) <= max && strings.IndexFunc(s, unicode.IsControl) < 0
}
func authorize(a instances.Actor, admin bool) error {
	if a.User.ID <= 0 || a.Recheck == nil {
		return store.ErrSessionNotFound
	}
	if a.User.Role != "admin" && (admin || a.User.Role != "user") {
		return instances.ErrForbidden
	}
	return a.Recheck()
}

func (s *Service) call(ctx context.Context, n store.Node, action, id string, input map[string]any) (map[string]any, error) {
	if s.wire == nil {
		return nil, conflict("穿透插件连接不可用")
	}
	if id == "" {
		id = uuid.NewString()
	}
	return s.wire.ForRegistration(n.Registration).Call(ctx, n.ID, plugin, action, id, input)
}

func (s *Service) targets(ctx context.Context, n store.Node, provider string) ([]Target, error) {
	v, err := s.call(ctx, n, "tunnel.targets.list", "", map[string]any{"providerId": provider})
	if err != nil {
		return nil, err
	}
	targets, err := decode[[]Target](v["targets"])
	for i := range targets {
		// 编辑地址只认面板记录，不信任节点回传的同名字段。
		targets[i].VerifiedServerAddress = ""
	}
	return targets, err
}

func (s *Service) mappings(ctx context.Context, n store.Node, provider, id string) (inventory, error) {
	in := map[string]any{"providerId": provider}
	if id != "" {
		in["tunnelId"] = id
	}
	v, err := s.call(ctx, n, "tunnel.list", "", in)
	if err != nil {
		return inventory{}, err
	}
	return decode[inventory](v)
}

func (s *Service) NodeOptions(ctx context.Context, a instances.Actor, node string, browser bool) (Options, error) {
	if err := authorize(a, true); err != nil {
		return Options{}, err
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return Options{}, err
	}
	out := s.options(ctx, n, true)
	if browser && !a.ViaMCP && !store.IsInstanceAPIKeyID(a.SessionID) {
		for i := range out.Targets {
			t := &out.Targets[i]
			if t.ProviderID != frp || t.TargetID == "" || t.Revision == "" {
				continue
			}
			host, err := s.db.TunnelPublicHost(ctx, n.ID, n.Registration, t.ProviderID, t.TargetID, t.Revision)
			if err != nil {
				return Options{}, err
			}
			if maskedTunnelHostMatches(host, t.ServerAddress) {
				t.VerifiedServerAddress = host
			}
		}
	}
	return out, authorize(a, true)
}

func (s *Service) InstanceOptions(ctx context.Context, a instances.Actor, id string) (Options, error) {
	r, err := s.instances.TunnelInstance(ctx, a, id)
	if err != nil {
		return Options{}, err
	}
	n, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		return Options{}, err
	}
	out := s.options(ctx, n, a.User.Role == "admin")
	p := []instances.TunnelPort{}
	out.Ports = &p
	if r.RemoteID == "" || r.Deleting {
		out.Issue = "实例定义未核实或正在删除，暂不能创建穿透"
	} else if out.Issue == "" {
		var custom bool
		if p, custom, err = s.instances.TunnelPorts(ctx, r); err != nil {
			out.Issue = "未核实实例的本机端口，请刷新节点后重试"
			p = []instances.TunnelPort{}
		}
		out.CanUseCustomPort = custom && a.User.Role == "admin"
		out.LocalAddress = "127.0.0.1"
		if len(p) > 0 {
			out.LocalAddress = p[0].Address
		}
	}
	pool, _, _, e := s.db.NodePortPool(ctx, n.ID)
	if e != nil {
		return Options{}, e
	}
	out.NodeAddress, _ = ports.ConnectionHost(pool.DisplayHost, n.Endpoint)
	_, err = s.instances.TunnelInstance(ctx, a, id)
	return out, err
}

func (s *Service) options(ctx context.Context, n store.Node, admin bool) Options {
	out := Options{NodeID: n.ID, Providers: []Provider{}, Targets: []Target{}}
	v, err := s.call(ctx, n, "tunnel.providers.list", "", map[string]any{})
	if err != nil {
		out.Issue = "节点失联或穿透能力不可用，请刷新后核对"
		if s.wire != nil {
			if caps, e := s.wire.ForRegistration(n.Registration).Declarations(ctx, n.ID); e == nil {
				state, _ := caps.EnvironmentPluginState(plugin)
				switch state {
				case "notInstalled":
					out.Issue = "未安装内网穿透插件，请在节点插件管理中安装签名插件"
				case "disabled":
					out.Issue = "内网穿透插件未启用，请在节点插件管理中启用"
				case "incompatible":
					out.Issue = "内网穿透插件接口不兼容，请核对节点版本与已安装插件"
				default:
					out.Issue = "内网穿透插件未就绪，请核对节点插件及出站联网依赖"
				}
			}
		}
		return out
	}
	ps, e := decode[[]Provider](v["providers"])
	if e != nil || len(ps) == 0 {
		out.Issue = "未核实节点提供的穿透驱动"
		return out
	}
	out.Providers = ps
	if !containsProvider(ps, frp) {
		return out
	}
	client, e := s.call(ctx, n, "tunnel.client.get", "", map[string]any{"providerId": frp})
	if e != nil {
		out.Issue = "未核实 FRP 客户端状态，请刷新后重试"
		return out
	}
	if admin {
		out.Client = client
	} else {
		out.Client = map[string]any{"providerId": frp, "installed": client["installed"], "available": client["available"], "version": client["version"], "sha256": "", "cleanupPending": client["cleanupPending"], "release": nil, "lastCheck": nil}
	}
	t, e := s.targets(ctx, n, frp)
	if e != nil {
		out.Issue = "未核实 FRP 服务端配置，请稍后刷新"
		return out
	}
	if t != nil {
		out.Targets = t
	}
	return out
}

func containsProvider(items []Provider, id string) bool {
	for _, p := range items {
		if p.ProviderID == id {
			return true
		}
	}
	return false
}

func (s *Service) List(ctx context.Context, a instances.Actor, instance string) ([]Tunnel, error) {
	if err := authorize(a, instance == ""); err != nil {
		return nil, err
	}
	var r instances.Record
	var err error
	if instance != "" {
		r, err = s.instances.TunnelInstance(ctx, a, instance)
		if err != nil {
			return nil, err
		}
	}
	bindings, err := s.db.TunnelBindings(ctx, instance)
	if err != nil {
		return nil, err
	}
	type scope struct{ node, reg, provider string }
	type observations struct {
		tunnels map[string]mapping
		targets map[string]Target
		issue   string
	}
	seen := map[scope]observations{}
	names := map[string]string{}
	out := []Tunnel{}
	for _, b := range bindings {
		var v Tunnel
		if err := json.Unmarshal(b.Data, &v); err != nil {
			return nil, err
		}
		if instance != "" {
			if r.NodeID != b.NodeID {
				continue
			}
			v.InstanceName = r.Name
		} else {
			name, ok := names[b.InstanceID]
			if !ok {
				r, e := s.instances.TunnelInstance(ctx, a, b.InstanceID)
				switch {
				case e == nil:
					name = r.Name
				case errors.Is(e, instances.ErrNotFound):
					name = v.InstanceName + "（原实例已移除）"
				default:
					return nil, e
				}
				names[b.InstanceID] = name
			}
			v.InstanceName = name
		}
		k := scope{b.NodeID, b.Registration, v.ProviderID}
		o, ok := seen[k]
		if !ok {
			o = observations{tunnels: map[string]mapping{}, targets: map[string]Target{}}
			n, e := s.db.Node(ctx, b.NodeID)
			if e != nil || n.Registration != b.Registration {
				o.issue = "原节点登记已变更，未确认旧映射状态"
			} else {
				call, cancel := context.WithTimeout(ctx, 7*time.Second)
				m, e := s.mappings(call, n, v.ProviderID, "")
				if e != nil {
					o.issue = "节点失联或穿透插件不可用，未核实实际状态"
				} else {
					for _, item := range m.Tunnels {
						o.tunnels[item.TunnelID] = item
					}
					t, e := s.targets(call, n, v.ProviderID)
					if e == nil {
						for _, item := range t {
							o.targets[item.TargetID] = item
						}
					}
					if e != nil {
						o.issue = "未核实该隧道的服务端地址，请刷新后重试"
					}
				}
				cancel()
			}
			seen[k] = o
		}
		v.State, v.Reason = "unknown", o.issue
		targetRevision := ""
		if m, ok := o.tunnels[b.ID]; ok && sameMapping(v, m) {
			v.Revision, v.Enabled, v.State, v.Reason, v.ObservedAt = m.Revision, m.Enabled, m.State, m.Reason, m.ObservedAt
			targetRevision = m.TargetRevision
			if m.Deleting {
				v.State = "pending"
			}
		} else if b.LockOp != "" && o.issue == "" {
			v.State = "pending"
		} else if o.issue == "" {
			v.Reason = "节点没有可确认的映射，先核对原操作"
		}
		if t, ok := o.targets[v.TargetID]; ok {
			v.TargetName = t.Name
			if t.ProviderID == v.ProviderID && targetRevision != "" && t.Revision == targetRevision {
				host, e := s.db.TunnelPublicHost(ctx, b.NodeID, b.Registration, v.ProviderID, v.TargetID, t.Revision)
				if e != nil {
					return nil, e
				}
				v.PublicHost = host
				if v.State == "online" && v.Enabled && validPort(v.PublicPort) && host != "" {
					v.Endpoint = net.JoinHostPort(host, strconv.Itoa(v.PublicPort))
				}
				if v.State == "online" && host == "" {
					v.Reason = "已注册，但此配置没有经面板核实的公网主机，未生成进服地址"
				}
			}
		} else if v.State == "online" && o.issue != "" {
			v.Reason = o.issue
		}
		out = append(out, v)
	}
	if instance != "" {
		_, err = s.instances.TunnelInstance(ctx, a, instance)
	} else {
		err = authorize(a, true)
	}
	return out, err
}

func sameMapping(v Tunnel, m mapping) bool {
	return v.ID == m.TunnelID && v.ProviderID == m.ProviderID && v.TargetID == m.TargetID && v.LocalPort == m.LocalPort && v.PublicPort == m.PublicPort && v.LocalAddress == m.LocalAddress && v.Protocol == m.Protocol
}

type TargetInput struct {
	RequestID        string `json:"requestId"`
	ProviderID       string `json:"providerId"`
	TargetID         string `json:"targetId"`
	ExpectedRevision string `json:"expectedRevision"`
	Name             string `json:"name"`
	ServerAddress    string `json:"serverAddress"`
	ServerPort       int    `json:"serverPort"`
	TLSMode          string `json:"tlsMode"`
	ServerName       string `json:"serverName"`
	CAPEM            string `json:"caPem"`
	Token            string `json:"token"`
}

func maskedTunnelHostMatches(host, masked string) bool {
	return host != "" && masked == host[:1]+"***"
}

func (s *Service) SaveTarget(ctx context.Context, a instances.Actor, node string, in TargetInput) (Target, error) {
	if err := authorize(a, true); err != nil {
		return Target{}, err
	}
	host, hostErr := ports.NormalizeHost(in.ServerAddress)
	mode := in.TLSMode
	name := strings.TrimSpace(in.Name)
	if (in.TargetID == "") != (in.ExpectedRevision == "") {
		return Target{}, invalid("编辑服务端须同时提供原配置编号和修订；新增时不要填写这两项")
	}
	if !validID(in.RequestID) || in.ProviderID != frp || hostErr != nil || host == "" || !validPort(in.ServerPort) || !validText(name, 240) || len(in.Token) > 4096 || strings.IndexFunc(in.Token, unicode.IsControl) >= 0 || len(in.CAPEM) > 64*1024 ||
		(mode != "system" && mode != "customCa" && mode != "encryptionOnly") || (mode == "customCa") != (in.CAPEM != "") || in.TargetID != "" && !validText(in.TargetID, 128) || in.ExpectedRevision != "" && !validText(in.ExpectedRevision, 128) {
		return Target{}, invalid("服务端信息、TLS 选项或请求编号不符合要求")
	}
	if in.ServerName != "" {
		if name, e := ports.NormalizeHost(in.ServerName); e != nil || name == "" {
			return Target{}, invalid("TLS 服务端名称须为主机名或 IP")
		} else {
			in.ServerName = name
		}
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return Target{}, err
	}
	if s.wire == nil {
		return Target{}, conflict("未取得已核实的节点连接")
	}
	id := in.TargetID
	if id == "" {
		id = uuid.NewSHA1(uuid.MustParse(in.RequestID), []byte("target")).String()
	}
	payload := map[string]any{"providerId": frp, "targetId": id, "name": name, "serverAddress": host, "serverPort": in.ServerPort, "tlsMode": mode}
	for k, v := range map[string]string{"expectedRevision": in.ExpectedRevision, "token": in.Token, "caPem": in.CAPEM, "serverName": in.ServerName} {
		if v != "" {
			payload[k] = v
		}
	}
	if err := authorize(a, true); err != nil {
		return Target{}, err
	}
	v, err := s.wire.ForRegistration(n.Registration).SaveTunnelTarget(ctx, n.ID, in.RequestID, payload)
	if err != nil {
		if errors.Is(err, instancewire.ErrTunnelSecretTransport) {
			return Target{}, invalid(err.Error())
		}
		if errors.Is(err, instancewire.ErrRegistrationChanged) {
			return Target{}, conflict("原节点登记已变更，请重新选择节点并打开配置")
		}
		// 不转发可能携带配置片段的第三方故障文本。
		if instancewire.DefiniteRejection(err) {
			if in.TargetID != "" {
				return Target{}, conflict("节点拒绝编辑 Frps 配置，请刷新后重新打开；如果仍有隧道引用（包括已关闭的隧道），请另建配置或先移除关联隧道")
			}
			return Target{}, conflict("节点拒绝保存 Frps 配置，请核对连接信息后重试")
		}
		s.audit(ctx, a, "tunnel.target.save", "保存 FRP 服务端配置：「"+n.Name+"」", in.RequestID, "unknown")
		return Target{}, fmt.Errorf("%w，请刷新该节点的配置列表，不要更换请求编号重试", ErrTargetSaveUnconfirmed)
	}
	t, err := decode[Target](v)
	if err != nil || t.TargetID != id || t.ProviderID != frp || t.Revision == "" || t.Revision == in.ExpectedRevision || t.Name != name || t.ServerPort != in.ServerPort || t.TLSMode != mode || !maskedTunnelHostMatches(host, t.ServerAddress) {
		s.audit(ctx, a, "tunnel.target.save", "保存 FRP 服务端配置：「"+n.Name+"」", in.RequestID, "unknown")
		return Target{}, fmt.Errorf("%w：保存回执无法核实，请核对原服务端配置", ErrTargetSaveUnconfirmed)
	}
	if err := s.db.RememberTunnelHost(context.WithoutCancel(ctx), n, frp, id, t.Revision, host); err != nil {
		s.audit(ctx, a, "tunnel.target.save", "保存 FRP 服务端配置：「"+t.Name+"」", in.RequestID, "partial")
		return Target{}, fmt.Errorf("%w：节点配置已保存，但面板未能保存进服主机；请按原请求编号核对后重试保存", ErrTargetSaveUnconfirmed)
	}
	t.VerifiedServerAddress = ""
	s.audit(ctx, a, "tunnel.target.save", "保存 FRP 服务端配置：「"+t.Name+"」", in.RequestID, "success")
	return t, authorize(a, true)
}

func (s *Service) audit(ctx context.Context, a instances.Actor, code, label, id, outcome string) {
	if s.history == nil {
		return
	}
	transport := "rest"
	if a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID) {
		transport = "mcp"
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if err := s.history.Record(ctx, audit.Entry{OccurredAt: time.Now().UTC(), UserID: a.User.ID, Username: a.User.Username, RequesterIP: a.IP, Transport: transport, Operation: code, OperationLabel: label, TargetID: id, Outcome: outcome}); err != nil {
		s.log.Warn("穿透审计未保存", "operation", code, "error", err)
	}
}
