// Package agentclient 负责到单个 Agent 节点的 gRPC 传输，不管理业务状态。
package agentclient

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"

	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
)

type Client struct {
	Node      agentv1.NodeServiceClient
	Plugins   agentv1.PluginManagementServiceClient
	Packages  agentv1.PackageServiceClient
	Tasks     agentv1.TaskServiceClient
	Invoke    agentv1.PluginServiceClient
	Terminal  agentv1.TerminalServiceClient
	Resources agentv1.ResourceServiceClient
	Transfers agentv1.FileTransferServiceClient
	conn      *grpc.ClientConn
}

// Dial 创建惰性连接；调用方须以带期限的 GetNodeInfo 确认连通、认证与节点身份。
// TCP 断开后不得复用此 Client；新建的 Client 必须重新核对节点身份。
func Dial(endpoint, token, fingerprint string) (*Client, error) {
	u, err := validate(endpoint, token, fingerprint)
	if err != nil {
		return nil, err
	}
	secure := u.Scheme == "https"
	port := u.Port()
	if port == "" {
		port = "80"
		if secure {
			port = "443"
		}
	}
	address := net.JoinHostPort(u.Hostname(), port)
	transport := insecure.NewCredentials()
	if secure {
		// grpc-go 从固定的 host:port authority 提取校验主机名与 TLS SNI。
		transport = credentials.NewTLS(tlsConfig(fingerprint))
	}

	// 禁止 gRPC 换 socket 后沿用上层在旧连接上确认的节点身份。
	var used atomic.Bool
	dialer := &net.Dialer{}
	conn, err := grpc.NewClient("passthrough:///"+address,
		grpc.WithAuthority(address), grpc.WithNoProxy(), grpc.WithDisableRetry(),
		grpc.WithTransportCredentials(transport),
		grpc.WithPerRPCCredentials(bearerCredentials{authorization: "Bearer " + token, secure: secure}),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			if used.Load() {
				return nil, errors.New("节点连接已断开，请重新建立连接并核对节点身份")
			}
			socket, err := dialer.DialContext(ctx, "tcp", address)
			if err != nil {
				return nil, err
			}
			if !used.CompareAndSwap(false, true) {
				_ = socket.Close()
				return nil, errors.New("节点连接已建立，不可更换底层连接")
			}
			return socket, nil
		}),
	)
	if err != nil {
		return nil, errors.New("无法初始化节点 gRPC 客户端，请检查接入配置")
	}
	return &Client{
		Node: agentv1.NewNodeServiceClient(conn), Plugins: agentv1.NewPluginManagementServiceClient(conn),
		Packages: agentv1.NewPackageServiceClient(conn), Tasks: agentv1.NewTaskServiceClient(conn),
		Invoke: agentv1.NewPluginServiceClient(conn), Terminal: agentv1.NewTerminalServiceClient(conn),
		Resources: agentv1.NewResourceServiceClient(conn), Transfers: agentv1.NewFileTransferServiceClient(conn), conn: conn,
	}, nil
}

func (c *Client) Close() error { return c.conn.Close() }

var ErrUnresponsive = errors.New("节点连接超时或中断")

// TransportUnavailable 区分 RPC 传输失败与服务端主动返回的 Unavailable。
func TransportUnavailable(ctx context.Context, err error) bool {
	if err == nil || ctx.Err() != nil {
		return false
	}
	if errors.Is(err, ErrUnresponsive) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	s := status.Convert(err)
	switch s.Code() {
	case codes.DeadlineExceeded:
		return true
	case codes.Unavailable:
		text := s.Message()
		return strings.HasPrefix(text, "connection error: desc = ") && !strings.Contains(text, "authentication handshake failed") ||
			strings.HasPrefix(text, "error reading from server: ") ||
			strings.HasPrefix(text, "closing transport due to: ") || text == "transport is closing"
	default:
		return false
	}
}

// Validate 只检查配置格式，不访问网络。
func Validate(endpoint, token, fingerprint string) error {
	_, err := validate(endpoint, token, fingerprint)
	return err
}

func validate(endpoint, token, fingerprint string) (*url.URL, error) {
	u, err := url.Parse(endpoint)
	invalid := errors.New("节点接入地址必须是 http:// 或 https:// 源地址，不得含用户信息、路径、查询或片段")
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		u.Hostname() == "" || (u.EscapedPath() != "" && u.EscapedPath() != "/") ||
		u.ForceQuery || u.RawQuery != "" || strings.Contains(endpoint, "#") {
		return nil, invalid
	}
	host := u.Hostname()
	authorityHost := host
	if strings.HasPrefix(u.Host, "[") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return nil, invalid
		}
		authorityHost = "[" + host + "]"
	} else {
		for _, ch := range host {
			if !asciiAlnum(ch) && !strings.ContainsRune(".-_", ch) {
				return nil, invalid
			}
		}
	}
	if u.Host != authorityHost {
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 || u.Host != authorityHost+":"+u.Port() {
			return nil, invalid
		}
	}
	if fingerprint != "" {
		if u.Scheme == "http" {
			return nil, errors.New("明文节点地址不可配置证书指纹，请使用对应的 HTTPS 接入地址")
		}
		if len(fingerprint) != sha256.Size*2 {
			return nil, errors.New("节点证书指纹必须是 64 位 SHA-256 十六进制字符串")
		}
		if _, err := hex.DecodeString(fingerprint); err != nil {
			return nil, errors.New("节点证书指纹必须是 64 位 SHA-256 十六进制字符串")
		}
	}
	unpadded := strings.TrimRight(token, "=")
	if unpadded == "" {
		return nil, errors.New("节点令牌不是有效的 Bearer 凭据")
	}
	for _, ch := range unpadded {
		if !asciiAlnum(ch) && !strings.ContainsRune("-._~+/", ch) {
			return nil, errors.New("节点令牌不是有效的 Bearer 凭据")
		}
	}
	return u, nil
}

func asciiAlnum(ch rune) bool {
	return ch >= '0' && ch <= '9' || ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z'
}

func tlsConfig(fingerprint string) *tls.Config {
	cfg := nodeTLSConfig(fingerprint, "h2")
	verify := cfg.VerifyConnection
	cfg.VerifyConnection = func(state tls.ConnectionState) error {
		if state.NegotiatedProtocol != "h2" {
			return errors.New("节点 TLS 未协商 HTTP/2")
		}
		return verify(state)
	}
	return cfg
}

func nodeTLSConfig(fingerprint, protocol string) *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12, NextProtos: []string{protocol},
		// 仅指纹模式替换系统证书链及主机名校验；crypto/tls 仍校验握手签名。
		InsecureSkipVerify: fingerprint != "",
		VerifyConnection: func(state tls.ConnectionState) error {
			if fingerprint == "" {
				return nil
			}
			pin, err := hex.DecodeString(fingerprint)
			if err == nil && len(state.PeerCertificates) != 0 {
				leaf := sha256.Sum256(state.PeerCertificates[0].Raw)
				if subtle.ConstantTimeCompare(leaf[:], pin) == 1 {
					return nil
				}
			}
			return errors.New("节点 TLS 证书与配置的 SHA-256 指纹不匹配")
		},
	}
}

type bearerCredentials struct {
	authorization string
	secure        bool
}

func (b bearerCredentials) GetRequestMetadata(context.Context, ...string) (map[string]string, error) {
	return map[string]string{"authorization": b.authorization}, nil
}

func (b bearerCredentials) RequireTransportSecurity() bool { return b.secure }
