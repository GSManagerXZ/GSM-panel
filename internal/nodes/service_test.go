package nodes

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

type mockNode struct {
	pb.UnimplementedNodeServiceServer
	pb.UnimplementedPluginManagementServiceServer
	id            atomic.Value
	token         atomic.Value
	identityCalls atomic.Int32
	writes        atomic.Int32
	linux         atomic.Bool
	offlineOnly   atomic.Bool
}

func (m *mockNode) GetNodeInfo(ctx context.Context, _ *emptypb.Empty) (*pb.NodeInfo, error) {
	m.identityCalls.Add(1)
	md, _ := metadata.FromIncomingContext(ctx)
	v := md.Get("authorization")
	if len(v) != 1 || v[0] != "Bearer "+m.token.Load().(string) {
		return nil, status.Error(codes.Unauthenticated, "认证失败")
	}
	return &pb.NodeInfo{NodeId: m.id.Load().(string), BootId: "boot-a", AgentVersion: "1.0.0", ApiMajor: 1}, nil
}
func (m *mockNode) ListCapabilities(context.Context, *emptypb.Empty) (*pb.CapabilityList, error) {
	return &pb.CapabilityList{}, nil
}
func (m *mockNode) ListPlugins(context.Context, *emptypb.Empty) (*pb.PluginInventory, error) {
	if m.linux.Load() {
		return &pb.PluginInventory{BootId: "boot-a", NodeTarget: &pb.PluginTarget{Os: "linux", Arch: "x86_64"}}, nil
	}
	g := uint64(9007199254740999)
	return &pb.PluginInventory{BootId: "boot-a", NodeTarget: &pb.PluginTarget{Os: "windows", Arch: "x86_64"}, SupportsReload: true, SupportsConfigEdit: true, OfflineOnly: m.offlineOnly.Load(), Installed: []*pb.InstalledPlugin{{Metadata: &pb.PluginMetadata{PluginId: "fake.plugin", Name: "示例插件"}, WorkerGeneration: &g, HasEditableConfig: true}}}, nil
}
func (m *mockNode) ForceStopPlugin(_ context.Context, r *pb.ForceStopPluginRequest) (*pb.PluginMutationReply, error) {
	m.writes.Add(1)
	return &pb.PluginMutationReply{RequestId: r.RequestId, Applied: true}, nil
}
func (m *mockNode) SetPluginEnabled(_ context.Context, r *pb.SetPluginEnabledRequest) (*pb.PluginMutationReply, error) {
	if r.Enabled == nil {
		return nil, status.Error(codes.InvalidArgument, "缺少启用状态")
	}
	m.writes.Add(1)
	return &pb.PluginMutationReply{RequestId: r.RequestId, Applied: true}, nil
}
func (m *mockNode) ReloadPlugin(_ context.Context, r *pb.ReloadPluginRequest) (*pb.PluginMutationReply, error) {
	m.writes.Add(1)
	return &pb.PluginMutationReply{RequestId: r.RequestId, Applied: true}, nil
}
func (m *mockNode) SavePluginConfig(_ context.Context, r *pb.SavePluginConfigRequest) (*pb.SavePluginConfigReply, error) {
	if r.ExpectedRevision != "current" {
		return nil, status.Error(codes.FailedPrecondition, "版本冲突")
	}
	m.writes.Add(1)
	return &pb.SavePluginConfigReply{RequestId: r.RequestId, Outcome: pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_SAVED}, nil
}
func TestRegisteredIdentityMaintenanceAndPluginGuards(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	m := &mockNode{}
	m.id.Store("node-a")
	m.token.Store("test-token-original")
	gs := grpc.NewServer()
	pb.RegisterNodeServiceServer(gs, m)
	pb.RegisterPluginManagementServiceServer(gs, m)
	go gs.Serve(ln)
	t.Cleanup(gs.Stop)
	endpoint := "http://" + ln.Addr().String()
	s := New(db)
	permit := func() error { return nil }
	token := m.token.Load().(string)
	t.Cleanup(func() { s.connections.Range(func(_, v any) bool { v.(*connection).close(); return true }) })
	v, err := s.Add(ctx, Input{Name: "原节点", Endpoint: endpoint, Token: &token}, permit)
	if err != nil || v.Status != "online" {
		t.Fatalf("登记: %+v %v", v, err)
	}
	raw, err := json.Marshal(v)
	if err != nil || strings.Contains(string(raw), token) {
		t.Fatal("节点回显了令牌")
	}
	if _, err = s.Add(ctx, Input{Name: "重复节点", Endpoint: endpoint, Token: &token}, permit); !errors.Is(err, store.ErrNodeExists) {
		t.Fatalf("重复登记: %v", err)
	}
	list, err := s.Plugins(ctx, "node-a")
	if err != nil || !strings.Contains(string(list), `"capabilities":[]`) || !strings.Contains(string(list), `"workerGeneration":"9007199254740999"`) {
		t.Fatalf("清单: %s %v", list, err)
	}
	config := `{"example":1}`
	if _, _, err = s.SaveConfig(ctx, "node-a", "fake.plugin", SaveConfig{ExpectedRevision: "old", JSONText: &config}, permit); !errors.Is(err, ErrStale) {
		t.Fatalf("旧配置: %v", err)
	}
	if _, op, err := s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "install", ArchiveSHA256: strings.Repeat("a", 64), PackageDigest: strings.Repeat("b", 64)}, permit); !errors.Is(err, ErrPluginInstallEntry) || op.Attempted {
		t.Fatalf("旧候选写入口未被拦截: %v", err)
	}
	if _, _, err = s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "forceStop", BootID: "old-boot", Generation: "9007199254740999"}, permit); !errors.Is(err, ErrStale) || m.writes.Load() != 0 {
		t.Fatalf("旧代次执行了写操作: %v", err)
	}
	if r, _, err := s.SaveConfig(ctx, "node-a", "fake.plugin", SaveConfig{ExpectedRevision: "current", JSONText: &config}, permit); err != nil || r.Outcome != "saved" {
		t.Fatalf("配置保存: %+v %v", r, err)
	}
	if _, o, err := s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "forceStop", BootID: "boot-a", Generation: "9007199254740999"}, permit); err != nil || o.Result != "success" {
		t.Fatalf("强停当前代次: %v", err)
	}
	if _, _, err = s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "reload"}, permit); err != nil {
		t.Fatalf("无原位钩子的合法重载: %v", err)
	}
	m.id.Store("node-b")
	if _, _, err := s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "enable"}, permit); !errors.Is(err, ErrIdentity) || m.writes.Load() != 3 {
		t.Fatalf("身份变化未拦截: %v", err)
	}
	m.id.Store("node-a")
	m.offlineOnly.Store(true)
	list, err = s.Plugins(ctx, "node-a")
	if err != nil || !strings.Contains(string(list), `"offlineOnly":true`) {
		t.Fatalf("标准节点仍须返回安装清单：%s %v", list, err)
	}
	if _, op, err := s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: "uninstall"}, permit); !errors.Is(err, ErrPluginOfflineOnly) || op.Attempted {
		t.Fatalf("标准节点不得独立卸载：%v", err)
	}
	for _, action := range []string{"enable", "disable"} {
		if _, op, err := s.Mutate(ctx, "node-a", "fake.plugin", Action{Action: action}, permit); err != nil || op.Result != "success" {
			t.Fatalf("标准节点仍须允许 %s：%v", action, err)
		}
	}
	replacement := "test-token-rotated"
	dir := `D:\steamcmd`
	change := Input{Name: "原节点", Endpoint: endpoint, SteamCMDDirectory: &dir}
	m.linux.Store(true)
	if _, err = s.Update(ctx, "node-a", change, permit); !errors.Is(err, ErrInvalid) {
		t.Fatal("Linux 接受了 Windows 工具目录", err)
	}
	m.linux.Store(false)
	if v, err = s.Update(ctx, "node-a", change, permit); err != nil || v.SteamCMDDirectory != dir {
		t.Fatal("Windows 工具目录未保存", err)
	}
	m.token.Store(replacement)
	if _, err = s.Update(ctx, "node-a", Input{Name: "合法轮换", Endpoint: endpoint, Token: &replacement}, permit); err != nil {
		t.Fatalf("合法轮换: %v", err)
	}
	if v, err = s.SetMaintenance(ctx, "node-a", true, permit); err != nil || v.Status != "maintenance" {
		t.Fatalf("维护下线: %+v %v", v, err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	restarted := New(db)
	if _, err = restarted.Update(ctx, "node-a", change, permit); !errors.Is(err, store.ErrNodeMaintenance) {
		t.Fatal("维护中不应更新目录", err)
	}
	if saved, err := db.Node(ctx, "node-a"); err != nil || saved.SteamCMDDirectory != dir {
		t.Fatal("原工具目录丢失", err)
	}
	calls := m.identityCalls.Load()
	if err = restarted.Access(ctx, "node-a", func(store.Node, *agentclient.Client) error { t.Fatal("维护中意外拨号"); return nil }); !errors.Is(err, store.ErrNodeMaintenance) || calls != m.identityCalls.Load() {
		t.Fatalf("重启后维护意图丢失: %v", err)
	}
	if v, err = restarted.SetMaintenance(ctx, "node-a", false, permit); err != nil || v.Status != "online" {
		t.Fatalf("恢复: %+v %v", v, err)
	}
	if mode, err := db.PanelNodeMode(ctx); err != nil || mode.LocalNodeID != "" {
		t.Fatal("手工登记不能被当成本机", mode, err)
	}
	if _, err = restarted.Remove(ctx, "node-a", permit); err != nil {
		t.Fatal(err)
	}
	local := Input{Endpoint: endpoint, Token: &replacement}
	if _, added, err := restarted.AddLocal(ctx, "wrong-node", "", local); !errors.Is(err, ErrIdentity) || added {
		t.Fatal("安装器报告的身份与 Agent 不符，不能登记", added, err)
	}
	if got, added, err := restarted.AddLocal(ctx, "node-a", "", local); err != nil || !added || got.ID != "node-a" {
		t.Fatal(got, added, err)
	}
	if mode, err := db.PanelNodeMode(ctx); err != nil || mode.LocalNodeID != "node-a" || mode.SingleNodeID != "node-a" {
		t.Fatal("已核实的本机节点未持久登记", mode, err)
	}
	unexpectedAccess := func(store.Node, *agentclient.Client) error { t.Fatal("未验证连接不应运行回调"); return nil }
	m.token.Store("test-token-different")
	if err := restarted.Access(ctx, "node-a", unexpectedAccess); !errors.Is(err, ErrOffline) || agentclient.TransportUnavailable(ctx, err) {
		t.Fatal("认证失败不应标为节点无响应", err)
	}
	gs.Stop()
	if err := restarted.Access(ctx, "node-a", unexpectedAccess); !errors.Is(err, ErrOffline) || !agentclient.TransportUnavailable(ctx, err) {
		t.Fatal("真实连接中断应保留传输类别", err)
	}
}
