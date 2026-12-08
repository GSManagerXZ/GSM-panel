package agentclient

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"

	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

func TestValidate(t *testing.T) {
	for _, endpoint := range []string{"http://localhost", "http://127.0.0.1:4941/", "https://example.test", "https://[::1]", "http://[::1]:80"} {
		if err := Validate(endpoint, "az09-._~+/==", ""); err != nil {
			t.Errorf("合法端点 %s：%v", endpoint, err)
		}
	}
	for _, endpoint := range []string{"localhost:4941", "ftp://host", "http:///host", "http://host:", "http://host:0", "http://host:65536", "http://host/path", "http://host/%2f", "http://host?", "http://host#", "http://user@host", "http://[host]", "http://2001:db8::1", "http://host:1:2", "http://host\\name"} {
		if err := Validate(endpoint, "token", ""); err == nil {
			t.Errorf("接受了非法端点 %s", endpoint)
		}
	}
	for _, token := range []string{"", "=", "abc=def", "abc def", "abc\r\ndef", "非ASCII"} {
		if err := Validate("https://host", token, ""); err == nil {
			t.Error("接受了非法节点令牌")
		}
	}
	if Validate("https://host", "token", strings.Repeat("AA", 32)) != nil ||
		Validate("https://host", "token", strings.Repeat("gg", 32)) == nil ||
		Validate("http://host", "token", strings.Repeat("aa", 32)) == nil {
		t.Error("证书指纹校验不符合契约")
	}
	if err := Validate("http://example.test/?token=secret-marker", "token", ""); err == nil || strings.Contains(err.Error(), "secret-marker") {
		t.Error("配置校验错误未脱敏")
	}
}

const testToken = "local_test-bearer=="

type testNode struct {
	agentv1.UnimplementedNodeServiceServer
}

func (testNode) GetNodeInfo(ctx context.Context, _ *emptypb.Empty) (*agentv1.NodeInfo, error) {
	values := metadata.ValueFromIncomingContext(ctx, "authorization")
	if len(values) != 1 || values[0] != "Bearer "+testToken {
		return nil, status.Error(codes.Unauthenticated, "未收到正确的节点认证头")
	}
	return &agentv1.NodeInfo{NodeId: "test-node"}, nil
}

type observedListener struct {
	net.Listener
	accepted chan net.Conn
}

func (l observedListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err == nil {
		l.accepted <- conn
	}
	return conn, err
}

func serveNode(t *testing.T, opts ...grpc.ServerOption) (string, <-chan net.Conn) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	observed := observedListener{l, make(chan net.Conn, 16)}
	server := grpc.NewServer(opts...)
	agentv1.RegisterNodeServiceServer(server, testNode{})
	go func() { _ = server.Serve(observed) }()
	t.Cleanup(server.Stop)
	return l.Addr().String(), observed.accepted
}

func nodeInfo(t *testing.T, c *Client) (*agentv1.NodeInfo, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return c.Node.GetNodeInfo(ctx, &emptypb.Empty{})
}

func mustDial(t *testing.T, endpoint, fingerprint string) *Client {
	t.Helper()
	c, err := Dial(endpoint, testToken, fingerprint)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestPlaintextBearerAndNoSocketReplacement(t *testing.T) {
	address, accepted := serveNode(t)
	endpoint := "http://" + address
	c := mustDial(t, endpoint, "")
	if info, err := nodeInfo(t, c); err != nil || info.GetNodeId() != "test-node" {
		t.Fatalf("首次 RPC 没有通过明文 HTTP/2 和认证：%v", err)
	}
	if err := (<-accepted).Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := nodeInfo(t, c); status.Code(err) != codes.Unavailable {
		t.Fatalf("断线后原 Client 未立即拒绝 RPC：%v", err)
	}
	select {
	case <-accepted:
		t.Fatal("原 Client 断线后建立了另一个 socket")
	default:
	}
	if info, err := nodeInfo(t, mustDial(t, endpoint, "")); err != nil || info.GetNodeId() != "test-node" {
		t.Fatalf("重新创建的 Client 无法核对身份：%v", err)
	}
}

func fixtureCertificate(t *testing.T) (tls.Certificate, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "agent.test"},
		DNSNames: []string{"agent.test"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(der)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, hex.EncodeToString(digest[:])
}

func TestTLSLeafFingerprint(t *testing.T) {
	cert, pin := fixtureCertificate(t)
	address, _ := serveNode(t, grpc.Creds(credentials.NewTLS(&tls.Config{Certificates: []tls.Certificate{cert}})))
	endpoint := "https://" + address
	if info, err := nodeInfo(t, mustDial(t, endpoint, strings.ToUpper(pin))); err != nil || info.GetNodeId() != "test-node" {
		t.Fatalf("未接受正确指纹的自签名证书：%v", err)
	}
	for _, tc := range []struct{ name, fingerprint string }{
		{"wrong-pin", strings.Repeat("00", 32)}, {"system-trust", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := nodeInfo(t, mustDial(t, endpoint, tc.fingerprint)); status.Code(err) != codes.Unavailable {
				t.Fatalf("未拒绝不匹配或不受信证书：%v", err)
			}
		})
	}
}

func TestTLSRequiresALPNAndHandshakeSignature(t *testing.T) {
	cert, pin := fixtureCertificate(t)
	wrong, _ := fixtureCertificate(t)
	for _, tc := range []struct {
		name string
		cfg  *tls.Config
	}{
		{"no-alpn", &tls.Config{Certificates: []tls.Certificate{cert}}},
		{"wrong-key", &tls.Config{NextProtos: []string{"h2"}, Certificates: []tls.Certificate{{Certificate: cert.Certificate, PrivateKey: wrong.PrivateKey}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			go func() {
				server, err := listener.Accept()
				if err == nil {
					defer server.Close()
					_ = tls.Server(server, tc.cfg).HandshakeContext(ctx)
				}
			}()
			cfg := tlsConfig(pin)
			cfg.ServerName = "agent.test"
			client, err := (&net.Dialer{}).DialContext(ctx, "tcp", listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			err = tls.Client(client, cfg).HandshakeContext(ctx)
			if err == nil || ctx.Err() != nil {
				t.Fatalf("握手未按要求立即拒绝：%v", err)
			}
		})
	}
}
