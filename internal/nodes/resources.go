package nodes

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

const (
	monitorPlugin = "node.monitor"
	monitorAction = "node.resources.get"
)

type ResourceView struct {
	State     string          `json:"state"`
	SampledAt *time.Time      `json:"sampledAt"`
	Sample    *resourceSample `json:"sample"`
}

type ResourceHistory struct {
	From        time.Time                 `json:"from"`
	To          time.Time                 `json:"to"`
	StepSeconds int                       `json:"stepSeconds"`
	Points      []store.NodeResourcePoint `json:"points"`
}

type resourcePoll struct {
	client   *agentclient.Client
	boot     string
	state    string
	backoff  time.Duration
	next     time.Time
	latest   resourceReading
	reading  resourceReading
	recorded time.Time
}

func (s *Service) Resources(ctx context.Context, id string) (ResourceView, error) {
	defer s.lock(id)()
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return ResourceView{}, err
	}
	c := s.state(id)
	out := ResourceView{State: "waiting"}
	if c.registration == n.Registration && c.resources.latest.sample != nil {
		out.Sample, out.SampledAt = c.resources.latest.sample, new(c.resources.latest.at.UTC())
	}
	switch {
	case n.Maintenance:
		out.State = "maintenance"
	case c.info == nil || c.registration != "" && c.registration != n.Registration:
		out.State = "offline"
	case c.registration == n.Registration && c.resources.client == c.client && c.resources.boot == c.info.GetBootId() && c.resources.state != "":
		out.State = c.resources.state
		if (out.State == "available" || out.State == "partial") && time.Since(c.resources.latest.at) > resourceMaxAge {
			out.State = "stale"
		}
	}
	return out, nil
}

func (s *Service) ResourceHistory(ctx context.Context, id string) (ResourceHistory, error) {
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return ResourceHistory{}, err
	}
	from, to := store.NodeResourceWindow(time.Now())
	points, err := s.db.NodeResourceMinutes(ctx, id, n.Registration, from, to)
	return ResourceHistory{From: from, To: to, StepSeconds: 60, Points: points}, err
}

type resourceTarget struct {
	client *agentclient.Client
	boot   string
}

// 由节点轮询每轮对同一登记最多启动一次；获取连接时持节点锁，RPC 不占该锁。
func (c *connection) resourceTarget(now time.Time) resourceTarget {
	boot := c.info.GetBootId()
	if c.client == nil || boot == "" || (c.client == c.resources.client && c.resources.boot == boot && now.Before(c.resources.next)) {
		return resourceTarget{}
	}
	return resourceTarget{client: c.client, boot: boot}
}

func (s *Service) collectResources(ctx context.Context, n store.Node, target resourceTarget) {
	if target.client == nil || ctx.Err() != nil {
		return
	}
	call, cancel := context.WithTimeout(ctx, 3*time.Second)
	reading := target.read(call, n.ID)
	cancel()
	s.acceptResources(ctx, n, target, reading)
}

func (target resourceTarget) read(ctx context.Context, id string) resourceReading {
	failure := resourceReading{state: "failed"}
	c := target.client
	list, err := c.Node.ListCapabilities(ctx, &emptypb.Empty{})
	if status.Code(err) == codes.Unimplemented {
		return resourceReading{state: "unsupported"}
	}
	if err != nil || list == nil {
		return failure
	}
	var plugin *pb.Capability
	for _, p := range list.GetPlugins() {
		if p.GetPluginId() == monitorPlugin {
			if plugin != nil {
				return failure
			}
			plugin = p
		}
	}
	if plugin == nil {
		if c.Plugins == nil {
			return resourceReading{state: "unsupported"}
		}
		inventory, err := c.Plugins.ListPlugins(ctx, &emptypb.Empty{})
		if err != nil || inventory.GetBootId() != target.boot {
			return failure
		}
		if installedByID(inventory, monitorPlugin) != nil {
			return resourceReading{state: "notReady"}
		}
		return resourceReading{state: "unsupported"}
	}
	if plugin.GetGeneration() == 0 || plugin.GetPluginVersion() == "" || c.Invoke == nil || !slices.ContainsFunc(plugin.GetActions(), func(a *pb.Action) bool {
		return a.GetName() == monitorAction && !a.GetAsynchronous()
	}) {
		return resourceReading{state: "unsupported"}
	}
	req := &pb.InvokeRequest{RequestId: uuid.NewString(), PluginId: monitorPlugin, Action: monitorAction, Input: &structpb.Struct{}}
	reply, err := c.Invoke.Invoke(ctx, req)
	received := time.Now()
	if st := status.Convert(err); st != nil && (st.Code() == codes.NotFound || st.Code() == codes.Unavailable && st.Message() == "plugin is not ready; call not dispatched") {
		return resourceReading{state: "notReady"}
	}
	if err != nil || reply.GetRequestId() != req.RequestId || reply.GetTask() != nil || reply.GetGeneration() != plugin.GetGeneration() || reply.GetPluginVersion() != plugin.GetPluginVersion() {
		return failure
	}
	// 重启可复用插件数字代次，必须用这条连接在调用后再核对节点及启动编号。
	if info, err := readIdentity(ctx, c, id); err != nil || info.GetBootId() != target.boot {
		return failure
	}
	return decodeResource(reply, received)
}

func (s *Service) acceptResources(ctx context.Context, n store.Node, target resourceTarget, r resourceReading) {
	defer s.lock(n.ID)()
	value, ok := s.connections.Load(n.ID)
	if !ok || ctx.Err() != nil {
		return
	}
	c := value.(*connection)
	fresh, err := s.db.Node(ctx, n.ID)
	if err != nil || fresh.Maintenance || fresh.Registration != n.Registration || c.registration != n.Registration || c.client != target.client || c.info.GetBootId() != target.boot {
		return
	}
	p := &c.resources
	if p.client != target.client || p.boot != target.boot {
		p.client, p.boot, p.state, p.backoff = target.client, target.boot, "waiting", 0
		p.reading = resourceReading{}
	}
	now := time.Now()
	previous := p.reading
	if r.pluginGeneration != 0 && r.pluginGeneration < previous.pluginGeneration {
		r = resourceReading{state: "stale"}
	} else if r.generation != uuid.Nil && r.generation == previous.generation && r.sequence <= previous.sequence {
		if r.sequence == previous.sequence && r.state != "stale" && (previous.state == "waiting" || now.Sub(previous.at) <= resourceMaxAge) {
			// 重复读到同一个快照不延长它的寿命，也不替换历史。
			r.state = previous.state
		} else {
			r.state = "stale"
		}
		r.sample = nil
	} else if r.generation != uuid.Nil && (r.state == "waiting" || r.sample != nil) {
		p.reading = r
	}
	p.state = r.state
	switch r.state {
	case "unsupported", "notReady":
		p.backoff = 15 * time.Second
	case "failed", "stale":
		p.backoff = min(max(5*time.Second, 2*p.backoff), time.Minute)
	default:
		p.backoff = 0
	}
	p.next = now.Add(p.backoff)
	if r.sample == nil || now.Sub(r.at) > resourceMaxAge {
		return
	}
	p.latest = r
	point := r.sample.point(r.at)
	if !point.At.After(p.recorded) || !resourcePointPresent(point) {
		return
	}
	if err := s.db.SaveNodeResourceMinute(ctx, n.ID, n.Registration, point); err != nil {
		slog.Error("保存节点资源历史失败；后续采样将继续", "node", n.ID, "error", err)
	} else {
		p.recorded = point.At
	}
}
