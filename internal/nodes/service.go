package nodes

import (
	"context"
	"errors"
	"hash/fnv"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

var (
	ErrInvalid    = errors.New("节点参数无效")
	ErrIdentity   = errors.New("接入地址返回的节点身份与已登记编号不一致；已拒绝后续操作")
	ErrOffline    = errors.New("节点连接失败")
	ErrUnverified = errors.New("节点请求回执未确认；请先刷新真实状态，不要直接重发")
)

const rpcTimeout = 6 * time.Second

type View struct {
	store.Node
	Status          string  `json:"status"`
	Reason          string  `json:"reason,omitempty"`
	BootID          string  `json:"bootId,omitempty"`
	AgentVersion    string  `json:"agentVersion,omitempty"`
	APIMajor        uint32  `json:"apiMajor,omitempty"`
	APIMinor        *uint32 `json:"apiMinor,omitempty"`
	OS              string  `json:"os,omitempty"`
	Arch            string  `json:"arch,omitempty"`
	SwitchedToMulti bool    `json:"-"`
}

type Input struct {
	Name              string  `json:"name"`
	Endpoint          string  `json:"endpoint"`
	Token             *string `json:"token"`
	Fingerprint       *string `json:"fingerprint"`
	DisplayHost       *string `json:"displayHost"`
	SteamCMDDirectory *string `json:"steamcmdDirectory"`
}

type connection struct {
	client       *agentclient.Client
	info         *pb.NodeInfo
	target       *pb.PluginTarget
	reason       string
	lastSeen     time.Time
	next         time.Time
	backoff      time.Duration
	registration string
	resources    resourcePoll
}

func (c *connection) bindRegistration(registration string) {
	if c.registration != registration {
		c.close()
		c.registration, c.resources = registration, resourcePoll{}
		c.reason, c.lastSeen, c.next, c.backoff = "", time.Time{}, time.Time{}, 0
	}
}

type Service struct {
	db          *store.Store
	dial        func(string, string, string) (*agentclient.Client, error)
	locks       [64]sync.Mutex
	connections sync.Map
}

func New(db *store.Store) *Service { return &Service{db: db, dial: agentclient.Dial} }

func (s *Service) lock(id string) func() {
	h := fnv.New32a()
	_, _ = h.Write([]byte(id))
	m := &s.locks[h.Sum32()%uint32(len(s.locks))]
	m.Lock()
	return m.Unlock
}

func (s *Service) state(id string) *connection {
	v, _ := s.connections.LoadOrStore(id, &connection{})
	return v.(*connection)
}

func (c *connection) close() {
	if c.client != nil {
		_ = c.client.Close()
		c.client = nil
	}
	c.info = nil
	c.target = nil
}

func nodeKey(s string) bool {
	return len(s) > 0 && len(s) <= 128 && strings.IndexFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	}) == -1
}

func checked(n store.Node, in Input) (store.Node, error) {
	n.Name, n.Endpoint = strings.TrimSpace(in.Name), strings.TrimSpace(in.Endpoint)
	if n.Name == "" || !utf8.ValidString(n.Name) || utf8.RuneCountInString(n.Name) > 64 || strings.IndexFunc(n.Name, unicode.IsControl) >= 0 {
		return n, errors.Join(ErrInvalid, errors.New("节点名称须为 1 到 64 个字符，不得包含控制字符"))
	}
	if in.Token != nil {
		n.Token = strings.TrimSpace(*in.Token)
	}
	if in.Fingerprint != nil {
		n.Fingerprint = strings.ToLower(strings.TrimSpace(*in.Fingerprint))
	}
	if in.DisplayHost != nil {
		host, err := ports.NormalizeHost(*in.DisplayHost)
		if err != nil {
			return n, errors.Join(ErrInvalid, err)
		}
		n.DisplayHost = host
	}
	if len(n.Endpoint) > 2048 || len(n.Token) > 8192 {
		return n, ErrInvalid
	}
	if err := agentclient.Validate(n.Endpoint, n.Token, n.Fingerprint); err != nil {
		return n, errors.Join(ErrInvalid, err)
	}
	return n, nil
}

func (s *Service) Add(ctx context.Context, in Input, authorize func() error) (View, error) {
	return s.add(ctx, in, "", "", authorize)
}

// AddLocal 由本机安装入口调用。重复登记同一节点时保留管理员的设置。
func (s *Service) AddLocal(ctx context.Context, id, bootID string, in Input) (View, bool, error) {
	if !nodeKey(id) || (bootID != "" && !nodeKey(bootID)) {
		return View{}, false, ErrInvalid
	}
	if n, err := s.db.Node(ctx, id); !errors.Is(err, store.ErrNodeNotFound) {
		return View{Node: n}, false, err
	}
	in.Name = "本机节点"
	v, err := s.add(ctx, in, id, bootID, func() error { return nil })
	if errors.Is(err, store.ErrNodeExists) {
		n, err := s.db.Node(ctx, id)
		return View{Node: n}, false, err
	}
	return v, err == nil, err
}

func (s *Service) add(ctx context.Context, in Input, expectedID, expectedBoot string, authorize func() error) (View, error) {
	if in.SteamCMDDirectory != nil {
		return View{}, errors.Join(ErrInvalid, errors.New("先登记节点并核对 Windows 平台，再配置 SteamCMD 目录"))
	}
	n, err := checked(store.Node{}, in)
	if err != nil {
		return View{}, err
	}
	c, err := s.dial(n.Endpoint, n.Token, n.Fingerprint)
	if err != nil {
		return View{}, ErrOffline
	}
	keep := false
	defer func() {
		if !keep {
			_ = c.Close()
		}
	}()
	info, err := readIdentity(ctx, c, expectedID)
	if err != nil {
		return View{}, err
	}
	if expectedBoot != "" && info.GetBootId() != expectedBoot {
		return View{}, errors.New("Agent 启动代次已变化；未写入登记，请重新核实节点就绪后重试")
	}
	n.ID = info.GetNodeId()
	defer s.lock(n.ID)()
	if err := authorize(); err != nil {
		return View{}, err
	}
	now := time.Now().UTC()
	switched, err := s.db.RegisterNode(ctx, n, now, expectedID != "")
	if err != nil {
		return View{}, err
	}
	n.LastSeenAt = &now
	if expectedID != "" {
		return View{Node: n, SwitchedToMulti: switched}, nil
	}
	state := s.state(n.ID)
	state.close()
	state.client, state.info = c, info
	state.lastSeen, state.next, state.reason, state.backoff = now, now, "", 0
	keep = true
	out := view(n, state)
	out.SwitchedToMulti = switched
	return out, nil
}

func (s *Service) Update(ctx context.Context, id string, in Input, authorize func() error) (View, error) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return View{}, err
	}
	next, err := checked(n, in)
	if err != nil {
		return View{}, err
	}
	state := s.state(id)
	state.bindRegistration(n.Registration)
	setSteamDirectory := func(c *connection) error {
		if in.SteamCMDDirectory == nil {
			return nil
		}
		if c.target.GetOs() != "windows" {
			return errors.Join(ErrInvalid, errors.New("SteamCMD 目录只可在已核实的 Windows 节点设置；原值未更改"))
		}
		p := *in.SteamCMDDirectory
		if len(p) > 4096 || !utf8.ValidString(p) || strings.IndexFunc(p, unicode.IsControl) >= 0 {
			return errors.Join(ErrInvalid, errors.New("SteamCMD 目录过长或包含控制字符"))
		}
		next.SteamCMDDirectory = strings.TrimSpace(p)
		return nil
	}
	changed := next.Endpoint != n.Endpoint || next.Token != n.Token || next.Fingerprint != n.Fingerprint
	if changed {
		// 维护中的编辑绝不隐式拨号。恢复按钮只用先前已核实的接入信息。
		if n.Maintenance {
			return View{}, store.ErrNodeMaintenance
		}
		client, err := s.dial(next.Endpoint, next.Token, next.Fingerprint)
		if err != nil {
			return View{}, ErrOffline
		}
		info, err := readIdentity(ctx, client, id)
		if err != nil {
			_ = client.Close()
			return View{}, err
		}
		var target *pb.PluginTarget
		if in.SteamCMDDirectory != nil {
			target = readTarget(ctx, client, info)
			err = setSteamDirectory(&connection{target: target})
		}
		if err == nil {
			err = authorize()
		}
		if err == nil {
			err = s.db.UpdateNodeAccess(ctx, next, in.DisplayHost != nil)
		}
		if err != nil {
			_ = client.Close()
			return View{}, err
		}
		state.close()
		state.client, state.info, state.target = client, info, target
		s.observed(ctx, next, state)
	} else {
		if in.SteamCMDDirectory != nil {
			if err := s.refresh(ctx, n, state, true); err != nil {
				return View{}, err
			}
			if err := setSteamDirectory(state); err != nil {
				return View{}, err
			}
		}
		if err := authorize(); err != nil {
			return View{}, err
		}
		if err := s.db.UpdateNodeAccess(ctx, next, in.DisplayHost != nil); err != nil {
			return View{}, err
		}
	}
	return view(next, state), nil
}

func (s *Service) Remove(ctx context.Context, id string, authorize func() error) (store.Node, error) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return n, err
	}
	if err = authorize(); err != nil {
		return n, err
	}
	if err = s.db.RemoveNode(ctx, id); err != nil {
		return n, err
	}
	if c, ok := s.connections.LoadAndDelete(id); ok {
		c.(*connection).close()
	}
	return n, nil
}

func (s *Service) SetMaintenance(ctx context.Context, id string, maintenance bool, authorize func() error) (View, error) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return View{}, err
	}
	if err = authorize(); err != nil {
		return View{}, err
	}
	if err = s.db.SetNodeMaintenance(ctx, id, maintenance); err != nil {
		return View{}, err
	}
	n.Maintenance = maintenance
	state := s.state(id)
	state.close()
	state.next = time.Time{}
	state.backoff = 0
	if !maintenance {
		_ = s.refresh(ctx, n, state, true)
	}
	return view(n, state), nil
}

func (s *Service) Get(ctx context.Context, id string) (View, error) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return View{}, err
	}
	return view(n, s.state(id)), nil
}

func (s *Service) List(ctx context.Context) ([]View, error) {
	nodes, err := s.db.Nodes(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]View, 0, len(nodes))
	for _, n := range nodes {
		v, err := s.Get(ctx, n.ID)
		if errors.Is(err, store.ErrNodeNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func view(n store.Node, c *connection) View {
	v := View{Node: n, Status: "offline", Reason: c.reason}
	if !c.lastSeen.IsZero() {
		t := c.lastSeen
		v.LastSeenAt = &t
	}
	if n.Maintenance {
		v.Status = "maintenance"
		v.Reason = "本面板已断开，Agent 和游戏不受影响"
		return v
	}
	if c.info != nil {
		v.Status = "online"
		v.Reason = ""
		v.BootID = c.info.GetBootId()
		v.AgentVersion = c.info.GetAgentVersion()
		v.APIMajor = c.info.GetApiMajor()
		v.APIMinor = &c.info.ApiMinor
		v.OS = c.target.GetOs()
		v.Arch = c.target.GetArch()
	}
	if v.Status == "offline" && v.Reason == "" {
		v.Reason = "尚未连接到节点"
	}
	return v
}

func readIdentity(ctx context.Context, c *agentclient.Client, id string) (*pb.NodeInfo, error) {
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	info, err := c.Node.GetNodeInfo(call, &emptypb.Empty{})
	if err != nil {
		if agentclient.TransportUnavailable(ctx, err) {
			return nil, errors.Join(ErrOffline, agentclient.ErrUnresponsive)
		}
		return nil, rpcFailure(err, false)
	}
	if !nodeKey(info.GetNodeId()) || !nodeKey(info.GetBootId()) {
		return nil, errors.Join(ErrOffline, errors.New("Agent 返回的节点或启动编号无效"))
	}
	if id != "" && info.GetNodeId() != id {
		return nil, ErrIdentity
	}
	if info.GetApiMajor() != 1 {
		return nil, errors.Join(ErrOffline, errors.New("Agent API 主版本不兼容"))
	}
	return info, nil
}

func (s *Service) observed(ctx context.Context, n store.Node, c *connection) {
	c.lastSeen = time.Now().UTC()
	c.backoff = 0
	c.next = c.lastSeen.Add(15 * time.Second)
	c.reason = ""
	// 运行中的在线时间仍实时更新；持久记录按节点探测周期合并。
	if n.LastSeenAt == nil || c.lastSeen.Sub(*n.LastSeenAt) >= 5*time.Second {
		_ = s.db.ObserveNode(ctx, n.ID, c.lastSeen)
	}
}

func (s *Service) refresh(ctx context.Context, n store.Node, c *connection, checkTarget bool) error {
	if n.Maintenance {
		return store.ErrNodeMaintenance
	}
	c.bindRegistration(n.Registration)
	if c.client == nil {
		client, err := s.dial(n.Endpoint, n.Token, n.Fingerprint)
		if err != nil {
			c.failure(ErrOffline)
			return ErrOffline
		}
		c.client = client
	}
	info, err := readIdentity(ctx, c.client, n.ID)
	if err != nil {
		c.failure(err)
		return err
	}
	if c.info.GetBootId() != info.GetBootId() {
		c.target = nil
	}
	c.info = info
	s.observed(ctx, n, c)
	if checkTarget || c.target == nil {
		c.target = readTarget(ctx, c.client, info)
	}
	return nil
}

func readTarget(ctx context.Context, client *agentclient.Client, info *pb.NodeInfo) *pb.PluginTarget {
	if client.Plugins == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	inventory, err := client.Plugins.ListPlugins(ctx, &emptypb.Empty{})
	if err == nil && inventory.GetBootId() == info.GetBootId() {
		return inventory.GetNodeTarget()
	}
	return nil
}

func (c *connection) failure(err error) {
	c.close()
	c.reason = err.Error()
	if c.backoff == 0 {
		c.backoff = 5 * time.Second
	} else {
		c.backoff = min(2*c.backoff, time.Minute)
	}
	c.next = time.Now().Add(c.backoff)
}

// Access verifies the registered identity on the exact connection used by the callback.
func (s *Service) Access(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
	if a, ok := ctx.Value(fileAccessKey{}).(*fileAccess); ok {
		a.mu.Lock()
		n, c, err := a.lookup(ctx, s, id)
		a.mu.Unlock()
		if err != nil {
			return err
		}
		return run(n, c)
	}
	return s.access(ctx, id, func(n store.Node, c *connection) error { return run(n, c.client) })
}

func (s *Service) access(ctx context.Context, id string, run func(store.Node, *connection) error) error {
	defer s.lock(id)()
	if err := ctx.Err(); err != nil {
		return err
	}
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return err
	}
	if n.Maintenance {
		return store.ErrNodeMaintenance
	}
	c := s.state(id)
	if err := s.refresh(ctx, n, c, false); err != nil {
		return err
	}
	return run(n, c)
}

func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	defer s.connections.Range(func(k, v any) bool { defer s.lock(k.(string))(); v.(*connection).close(); return true })
	var pruned time.Time
	for {
		from, _ := store.NodeResourceWindow(time.Now())
		if from.After(pruned) && ctx.Err() == nil {
			if err := s.db.PruneNodeResourceMinutes(ctx, from); err != nil {
				slog.Error("清理过期节点资源历史失败；稍后重试", "error", err)
			} else {
				pruned = from
			}
		}
		if nodes, err := s.db.Nodes(ctx); err == nil {
			var wg sync.WaitGroup
			slots := make(chan struct{}, 8)
			for _, n := range nodes {
				if n.Maintenance || ctx.Err() != nil {
					continue
				}
				slots <- struct{}{}
				wg.Go(func() {
					defer func() { <-slots }()
					fresh, target := s.pollNode(ctx, n.ID)
					s.collectResources(ctx, fresh, target)
				})
			}
			wg.Wait()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) pollNode(ctx context.Context, id string) (store.Node, resourceTarget) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil || n.Maintenance {
		return n, resourceTarget{}
	}
	c := s.state(id)
	c.bindRegistration(n.Registration)
	if !time.Now().Before(c.next) {
		_ = s.refresh(ctx, n, c, true)
	}
	return n, c.resourceTarget(time.Now())
}

func rpcFailure(err error, write bool) error {
	switch status.Code(err) {
	case codes.Unimplemented:
		return errors.Join(ErrOffline, errors.New("该 Agent 版本未提供此操作"))
	case codes.Unauthenticated, codes.PermissionDenied:
		return errors.Join(ErrOffline, errors.New("Agent 拒绝认证；请检查接入令牌"))
	case codes.InvalidArgument:
		return errors.Join(ErrInvalid, errors.New("Agent 拒绝请求参数；请刷新后检查输入"))
	case codes.Aborted, codes.FailedPrecondition, codes.AlreadyExists:
		return ErrStale
	case codes.NotFound:
		return ErrPluginNotFound
	default:
		if write {
			return ErrUnverified
		}
		return errors.Join(ErrOffline, errors.New("请检查地址、网络、证书指纹或 Agent 状态"))
	}
}
