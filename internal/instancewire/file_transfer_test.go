package instancewire

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
)

type fileTransferStub struct {
	pb.FileTransferServiceClient
	create func(*pb.CreateTransferRequest) (*pb.TransferAccess, error)
}

func (f fileTransferStub) CreateTransfer(_ context.Context, req *pb.CreateTransferRequest, _ ...grpc.CallOption) (*pb.TransferAccess, error) {
	return f.create(req)
}

func TestInstanceFileTransferWireScopeAndMixedContent(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	end := now.Add(30 * time.Second)
	id := strings.Repeat("a", 32)
	endpoint := "http://node.example.com"
	calls := 0
	wantRevision := ""
	c := &agentclient.Client{Transfers: fileTransferStub{create: func(req *pb.CreateTransferRequest) (*pb.TransferAccess, error) {
		calls++
		if req.GetDirection() != pb.TransferDirection_TRANSFER_DIRECTION_UPLOAD || req.GetOverwrite() {
			t.Fatal("实例上传不得静默覆盖")
		}
		encoded, found := strings.CutPrefix(req.GetPath(), "./gsm-instance-v1:")
		data, err := base64.RawURLEncoding.DecodeString(encoded)
		var envelope struct {
			Scope     map[string]any `json:"scope"`
			Path      string         `json:"path"`
			ExpiresAt int64          `json:"expiresAt"`
			Revision  string         `json:"revision"`
		}
		if !found || err != nil || json.Unmarshal(data, &envelope) != nil || envelope.Scope["generation"] != "g1" || envelope.Path != "地图/world.dat" || envelope.ExpiresAt != end.Unix() || envelope.Revision != wantRevision {
			t.Fatalf("节点收到的直传作用域不完整：%+v", envelope)
		}
		return &pb.TransferAccess{TransferId: id, HttpsUrl: endpoint + "/gsm/file-transfer/" + id + "/" + strings.Repeat("b", 32), ExpiresAtUnixSeconds: end.Unix()}, nil
	}}}
	s := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{Endpoint: endpoint, Registration: "test-registration", PanelDownloadLimitKiBps: 128}, c)
	})
	scope := map[string]any{"generation": "g1"}
	if _, err := s.CreateFileTransfer(t.Context(), "node", "地图/world.dat", scope, true, true, now, end, 0, ""); !errors.Is(err, ErrFileMixedContent) || calls != 0 {
		t.Fatal("不能从 HTTPS 面板降级到 HTTP 节点签票", err, calls)
	}
	if got, err := s.CreateFileTransfer(t.Context(), "node", "地图/world.dat", scope, true, false, now, end, 0, ""); err != nil || got.ID != id || got.Proxy != nil || calls != 1 {
		t.Fatal(got, err, calls)
	}
	endpoint = "http://node.local"
	wantRevision = "预检版本"
	if got, err := s.CreateFileTransfer(t.Context(), "node", "地图/world.dat", scope, true, true, now, end, 0, wantRevision); err != nil || got.ID != id || got.Proxy == nil || got.Proxy.Registration != "test-registration" || got.Proxy.PanelDownloadLimitKiBps != 128 || calls != 2 {
		t.Fatal("HTTPS 浏览器只访问面板，面板可经明确配置的 HTTP 访问内网节点", got, err, calls)
	}
}

type rateNodeStub struct {
	nodeStub
	info *pb.NodeInfo
}

func (s rateNodeStub) GetNodeInfo(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.NodeInfo, error) {
	return s.info, nil
}

func TestLimitedDownloadRequiresConfirmedNodeAndSendsExactRate(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	end := now.Add(30 * time.Second)
	id := strings.Repeat("a", 32)
	plugin := &pb.Capability{PluginId: Files, PluginVersion: "0.2.0", Generation: 2,
		StreamingMethods: []string{"/gsm.agent.v1.FileTransferService"}, Actions: []*pb.Action{{Name: "file.instanceCapabilities"}, {Name: "file.instanceTransferRenew"}, {Name: "file.instanceTransferRevoke"}}}
	n := rateNodeStub{nodeStub: nodeStub{caps: []*pb.Capability{plugin}}, info: &pb.NodeInfo{NodeId: "node", ApiMajor: 1, ApiMinor: 6}}
	probe := `{"version":1,"nodeId":"node","generation":"bound"}`
	var sent []*pb.CreateTransferRequest
	c := &agentclient.Client{Node: n, Invoke: pluginStub(func(req *pb.InvokeRequest) (*pb.InvokeReply, error) {
		if req.GetPluginId() != Files || req.GetAction() != "file.instanceCapabilities" || len(req.GetInput().GetFields()) != 0 {
			t.Fatal(req)
		}
		return &pb.InvokeReply{RequestId: req.RequestId, Generation: 2, PluginVersion: "0.2.0", Output: fields(t, probe)}, nil
	}), Transfers: fileTransferStub{create: func(req *pb.CreateTransferRequest) (*pb.TransferAccess, error) {
		sent = append(sent, req)
		return &pb.TransferAccess{TransferId: id, HttpsUrl: "http://node.local/gsm/file-transfer/" + id + "/" + strings.Repeat("b", 32), ExpiresAtUnixSeconds: end.Unix()}, nil
	}}}
	s := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{Endpoint: "http://node.local"}, c)
	})
	issue := func(rate uint64) error {
		_, err := s.CreateFileTransfer(t.Context(), "node", "world.dat", map[string]any{"generation": "bound"}, false, false, now, end, rate, "")
		return err
	}
	rate := uint64(store.MaxUserFileDownloadLimitKiBps) * 1024
	if err := issue(rate); err != nil || len(sent) != 1 || sent[0].GetMaxBytesPerSecond() != rate {
		t.Fatal(sent, err)
	}
	probe = `{"version":1,"nodeId":"node","generation":"changed"}`
	if err := issue(rate); !errors.Is(err, ErrFileDownloadRateUnsupported) || len(sent) != 1 {
		t.Fatal("授权代次变化须拒绝", sent, err)
	}
	n.info.ApiMinor = 5
	if err := issue(rate); !errors.Is(err, ErrFileDownloadRateUnsupported) || len(sent) != 1 {
		t.Fatal("旧 API 须拒绝", sent, err)
	}
	n.info.ApiMinor = 6
	plugin.Actions = plugin.Actions[:2]
	if err := issue(rate); !errors.Is(err, ErrFileDownloadRateUnsupported) || len(sent) != 1 {
		t.Fatal("缺少撤销能力须拒绝", sent, err)
	}
	if err := issue(0); err != nil || len(sent) != 2 || sent[1].MaxBytesPerSecond != nil {
		t.Fatal("不限速不传限速字段", sent, err)
	}
}

func TestInstanceFileTicketRequiresVerifiedAuthorityAndOpaquePath(t *testing.T) {
	id, secret := strings.Repeat("a", 32), strings.Repeat("b", 32)
	p := "/gsm/file-transfer/" + id + "/" + secret
	for _, tc := range []struct {
		base, ticket string
		ok           bool
	}{
		{"https://node.local", "https://node.local:443" + p, true},
		{"http://[::1]:4941", "http://[::1]:4941" + p, true},
		{"https://node.local", "http://node.local" + p, false},
		{"https://node.local", "https://other.local" + p, false},
		{"https://node.local", "https://node.local:8080" + p, false},
		{"https://node.local", "https://node.local" + p + "?x", false},
		{"https://node.local", "https://node.local" + p + "/", false},
		{"https://node.local", "https://node.local@other.local" + p, false},
		{"https://node.local", "https://node.local" + strings.Replace(p, id, secret, 1), false},
	} {
		if got := validFileTicketURL(tc.base, tc.ticket, id); got != tc.ok {
			t.Errorf("%s 到 %s 检查 = %v，应为 %v", tc.base, tc.ticket, got, tc.ok)
		}
	}
}

func TestSaveTransferCarriesHardLimitInScopedEnvelope(t *testing.T) {
	now := time.Now()
	const path = ".gsm-mc-saves/txn/00000000-0000-4000-8000-000000000001/in.zip"
	called := false
	c := &agentclient.Client{Transfers: fileTransferStub{create: func(r *pb.CreateTransferRequest) (*pb.TransferAccess, error) {
		called = true
		raw, e := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(r.Path, "./gsm-instance-v1:"))
		var envelope struct {
			MaxBytes uint64
			Path     string
		}
		if e != nil || json.Unmarshal(raw, &envelope) != nil || envelope.MaxBytes != 8<<30 || envelope.Path != path || r.Overwrite {
			t.Fatal(envelope, e)
		}
		return nil, errors.New("end probe")
	}}}
	s := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{Endpoint: "http://node.local"}, c)
	})
	_, _ = s.CreateLimitedFileTransfer(t.Context(), "node", path, map[string]any{"generation": "g"}, true, false, now, now.Add(time.Minute), 0, 8<<30, "")
	if !called {
		t.Fatal("missing transfer")
	}
}
