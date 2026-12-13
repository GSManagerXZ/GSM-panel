package nodes

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

const resourceBody = `{"state":"sampled","sampleGeneration":"34ec3a1d-fcfa-4145-868b-d219390902df","sequence":"9007199254740993","ageMs":10,
 "cpu":{"model":"测试 CPU","usagePercent":0,"cores":[{"id":"0","usagePercent":12.5},{"id":"1","usagePercent":null}]},
 "memory":{"totalBytes":"9007199254740994","availableBytes":"9007199254740993","usedBytes":"1","modules":null},
 "network":{"receiveBytesPerSecond":"0","sendBytesPerSecond":"9007199254740993"},
 "disk":{"readBytesPerSecond":null,"writeBytesPerSecond":null},"issues":["夹具内部路径和错误不应公开"]}`

func resourceReply(t *testing.T, body string) *pb.InvokeReply {
	t.Helper()
	out := new(structpb.Struct)
	if err := protojson.Unmarshal([]byte(body), out); err != nil {
		t.Fatal(err)
	}
	return &pb.InvokeReply{Output: out, Generation: 3, PluginVersion: "0.1.0"}
}

func TestResourceDecodePreservesResetsZeroAndLargeNumbers(t *testing.T) {
	now := time.Now()
	partial := decodeResource(resourceReply(t, resourceBody), now)
	if partial.state != "partial" || partial.sequence != 9007199254740993 || !partial.at.Equal(now.Add(-10*time.Millisecond)) {
		t.Fatal(partial)
	}
	s := partial.sample
	if len(s.CPU.Cores) != 2 || s.CPU.Cores[1].UsagePercent != nil || *s.Memory.UsedBytes != "1" || *s.Network.Receive != "0" || s.Disk.Read != nil || s.Memory.Modules != nil {
		t.Fatal(s)
	}
	windows := strings.NewReplacer(`"modules":null`, `"modules":[{"partNumber":"DDR5 R1","type":"DDR5","speedMTs":5600,"capacityBytes":"17179869184","serialNumber":"must-not-leave"}]`, `"readBytesPerSecond":null`, `"readBytesPerSecond":"200"`, `"writeBytesPerSecond":null`, `"writeBytesPerSecond":"0"`, `"issues":["夹具内部路径和错误不应公开"]`, `"issues":[]`).Replace(resourceBody)
	ok := decodeResource(resourceReply(t, windows), now)
	raw, err := json.Marshal(ok.sample)
	if ok.state != "available" || len(ok.sample.Memory.Modules) != 1 || !strings.Contains(string(raw), "DDR5 R1") || strings.Contains(string(raw), "must-not-leave") || err != nil {
		t.Fatal(ok.state, string(raw), err)
	}
	for _, tc := range []struct{ field, value, state string }{
		{`"ageMs":10`, `"ageMs":110000`, "stale"}, {`"ageMs":10`, `"ageMs":-1`, "failed"},
		{`"sequence":"9007199254740993"`, `"sequence":"0"`, "failed"}, {`"usagePercent":0`, `"usagePercent":101`, "partial"},
	} {
		if got := decodeResource(resourceReply(t, strings.Replace(resourceBody, tc.field, tc.value, 1)), now); got.state != tc.state {
			t.Fatal(tc, got)
		}
	}
}

type monitorNodeStub struct {
	pb.NodeServiceClient
	boot string
	caps []*pb.Capability
}

func (n *monitorNodeStub) GetNodeInfo(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.NodeInfo, error) {
	return &pb.NodeInfo{NodeId: "metrics-node", BootId: n.boot, ApiMajor: 1}, nil
}

func (n *monitorNodeStub) ListCapabilities(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{Plugins: n.caps}, nil
}

type monitorInvokeStub func(context.Context, *pb.InvokeRequest) (*pb.InvokeReply, error)

func (i monitorInvokeStub) Invoke(ctx context.Context, r *pb.InvokeRequest, _ ...grpc.CallOption) (*pb.InvokeReply, error) {
	return i(ctx, r)
}

type monitorInventoryStub struct {
	pb.PluginManagementServiceClient
	inventory *pb.PluginInventory
}

func (p monitorInventoryStub) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	return p.inventory, nil
}

func TestResourcePollDiscardsLateReplyAcrossReregistration(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	other, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	id := "metrics-node"
	if err := db.AddNode(ctx, store.Node{ID: id}, time.Now()); err != nil {
		t.Fatal(err)
	}
	n, err := db.Node(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	s := New(db)
	node := &monitorNodeStub{boot: "boot-a", caps: []*pb.Capability{{PluginId: monitorPlugin, PluginVersion: "0.1.0", Generation: 3, Actions: []*pb.Action{{Name: monitorAction}}}}}
	arrived := make(chan struct{})
	release := make(chan struct{})
	client := &agentclient.Client{Node: node, Invoke: monitorInvokeStub(func(ctx context.Context, req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		if req.PluginId != monitorPlugin || req.Action != monitorAction || req.Input == nil || len(req.Input.GetFields()) != 0 {
			t.Error(req)
		}
		close(arrived)
		select {
		case <-release:
			r := resourceReply(t, resourceBody)
			r.RequestId = req.RequestId
			return r, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})}
	c := s.state(id)
	c.registration, c.client, c.info = n.Registration, client, &pb.NodeInfo{NodeId: id, BootId: node.boot}
	target := c.resourceTarget(time.Now())
	prior := decodeResource(resourceReply(t, resourceBody), time.Now())
	s.acceptResources(ctx, n, target, prior)
	if live, err := s.Resources(ctx, id); err != nil || live.State != "partial" || live.SampledAt == nil {
		t.Fatal(live, err)
	}
	duplicate := prior
	duplicate.at = time.Now()
	s.acceptResources(ctx, n, target, duplicate)
	late := duplicate
	late.sequence--
	s.acceptResources(ctx, n, target, late)
	if live, err := s.Resources(ctx, id); err != nil || live.State != "stale" || !live.SampledAt.Equal(prior.at) {
		t.Fatal("不能用重复或乱序的回执刷新采样时间", live, err)
	}
	if history, err := New(other).ResourceHistory(ctx, id); err != nil || len(history.Points) != 1 || history.Points[0].ReadBytesPerSecond != nil {
		t.Fatal(history, err)
	}
	if err := other.SetNodeMaintenance(ctx, id, true); err != nil {
		t.Fatal(err)
	}
	if live, err := s.Resources(ctx, id); err != nil || live.State != "maintenance" || live.Sample == nil {
		t.Fatal(live, err)
	}
	if err := other.SetNodeMaintenance(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { defer close(done); s.collectResources(ctx, n, target) }()
	select {
	case <-arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("监控查询没有进入可控节点")
	}
	removeErr := other.RemoveNode(ctx, id)
	addErr := other.AddNode(ctx, store.Node{ID: id}, time.Now())
	close(release)
	<-done
	fresh, err := other.Node(ctx, id)
	if removeErr != nil || addErr != nil || err != nil || fresh.Registration == n.Registration {
		t.Fatal(removeErr, addErr, err, fresh.Registration)
	}
	if live, err := s.Resources(ctx, id); err != nil || live.Sample != nil || live.State != "offline" {
		t.Fatal(live, err)
	}
	if history, err := s.ResourceHistory(ctx, id); err != nil || len(history.Points) != 0 {
		t.Fatal(history, err)
	}
}

func TestResourceDiscoveryAndBootGuards(t *testing.T) {
	n := &monitorNodeStub{boot: "new-boot"}
	client := &agentclient.Client{Node: n, Plugins: monitorInventoryStub{inventory: &pb.PluginInventory{BootId: "old-boot"}}}
	target := resourceTarget{client: client, boot: "old-boot"}
	if r := target.read(t.Context(), "metrics-node"); r.state != "unsupported" {
		t.Fatal(r)
	}
	client.Plugins = monitorInventoryStub{inventory: &pb.PluginInventory{BootId: "old-boot", Installed: []*pb.InstalledPlugin{{Metadata: &pb.PluginMetadata{PluginId: monitorPlugin}}}}}
	if r := target.read(t.Context(), "metrics-node"); r.state != "notReady" {
		t.Fatal(r)
	}
	n.caps = []*pb.Capability{{PluginId: monitorPlugin, PluginVersion: "0.1.0", Generation: 3, Actions: []*pb.Action{{Name: monitorAction}}}}
	client.Invoke = monitorInvokeStub(func(_ context.Context, req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		r := resourceReply(t, resourceBody)
		r.RequestId = req.RequestId
		return r, nil
	})
	if r := target.read(t.Context(), "metrics-node"); r.state != "failed" || r.sample != nil {
		t.Fatal(r)
	}
	target.boot = n.boot
	if r := target.read(t.Context(), "metrics-node"); r.state != "partial" || r.sample == nil {
		t.Fatal(r)
	}
}
