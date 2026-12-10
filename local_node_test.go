package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

const localNodeTestToken = "synthetic-local-token"

type installerTestNode struct {
	pb.UnimplementedNodeServiceServer
}

func (installerTestNode) GetNodeInfo(ctx context.Context, _ *emptypb.Empty) (*pb.NodeInfo, error) {
	auth := metadata.ValueFromIncomingContext(ctx, "authorization")
	if len(auth) != 1 || auth[0] != "Bearer "+localNodeTestToken {
		return nil, status.Error(codes.Unauthenticated, "接入令牌无效")
	}
	return &pb.NodeInfo{NodeId: "installed-node", BootId: "boot-a", ApiMajor: 1}, nil
}

func TestRegisterLocalNode(t *testing.T) {
	fixture := httptest.NewTLSServer(nil)
	cert := fixture.TLS.Certificates[0]
	fixture.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	grpcServer := grpc.NewServer(grpc.Creds(credentials.NewServerTLSFromCert(&cert)))
	pb.RegisterNodeServiceServer(grpcServer, installerTestNode{})
	go func() { _ = grpcServer.Serve(listener) }()
	t.Cleanup(grpcServer.Stop)

	cfg := config.Config{DataDir: t.TempDir(), AuditRetentionDays: 7}
	endpoint := "https://" + listener.Addr().String()
	pin := fmt.Sprintf("%x", sha256.Sum256(cert.Certificate[0]))
	register := func(id, fingerprint string) (string, error) {
		t.Helper()
		var output, diagnostics bytes.Buffer
		payload := fmt.Sprintf(`{"nodeId":%q,"endpoint":%q,"token":%q,"fingerprint":%q}`, id, endpoint, localNodeTestToken, fingerprint)
		err := registerLocalNode(cfg, strings.NewReader(payload), &output, &diagnostics)
		if diagnostics.Len() != 0 || strings.Contains(output.String()+fmt.Sprint(err), localNodeTestToken) {
			t.Fatal("登记输出包含意外诊断或泄漏凭据")
		}
		return output.String(), err
	}
	if _, err := register("installed-node", strings.Repeat("0", 64)); !errors.Is(err, nodes.ErrOffline) {
		t.Fatalf("错误指纹：%v", err)
	}
	if _, err := register("other-node", pin); !errors.Is(err, nodes.ErrIdentity) {
		t.Fatalf("错误节点身份：%v", err)
	}
	if out, err := register("installed-node", pin); err != nil || !strings.Contains(out, "已向面板登记") {
		t.Fatalf("登记本机节点：%s %v", out, err)
	}

	db, err := store.Open(cfg.DatabasePath())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	registered, err := db.Nodes(t.Context())
	if err != nil || len(registered) != 1 || registered[0].ID != "installed-node" ||
		registered[0].Endpoint != endpoint || registered[0].Fingerprint != pin || registered[0].Token != localNodeTestToken {
		t.Fatalf("面板数据库中的登记与 Agent 不匹配：%v", err)
	}
	n := registered[0]
	n.Name = "管理员修改的名称"
	if err := db.UpdateNode(t.Context(), n); err != nil {
		t.Fatal(err)
	}
	if err := db.SetNodeMaintenance(t.Context(), n.ID, true); err != nil {
		t.Fatal(err)
	}
	grpcServer.Stop()
	if out, err := register(n.ID, pin); err != nil || !strings.Contains(out, "本机节点已登记") {
		t.Fatalf("重复登记：%s %v", out, err)
	}
	n, err = db.Node(t.Context(), n.ID)
	if err != nil || n.Name != "管理员修改的名称" || !n.Maintenance {
		t.Fatalf("重复登记未保留管理员设置：%v", err)
	}
	history, err := audit.Open(filepath.Join(cfg.DataDir, "audit.sqlite"), 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	entries, err := history.List(t.Context(), 0, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "addNode" ||
		entries[0].Username != "本机安装器" || entries[0].Outcome != "success" {
		t.Fatalf("应当只有一条安装器登记成功的审计记录：%v", err)
	}
}
