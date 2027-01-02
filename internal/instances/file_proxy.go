package instances

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

type fileProxyTicket struct{ instancewire.FileTicket }

type fileProxyUploadKey struct{ batch, registration, endpoint, fingerprint string }

type FileProxyClaim struct {
	Deadline       time.Time
	BytesPerSecond int64
	ticketURL      string
	fingerprint    string
	method         string
	uploads        *agentclient.FileUploadTransport
}

func (c FileProxyClaim) Open(ctx context.Context, body io.Reader, size int64) (*http.Response, error) {
	if c.uploads != nil && size > 0 {
		return c.uploads.Put(ctx, c.ticketURL, body, size)
	}
	return agentclient.RoundTripFile(ctx, c.ticketURL, c.fingerprint, c.method, body, size)
}

func (s *Service) fileUploadTransport(batch string, p *instancewire.FileProxyTarget) *agentclient.FileUploadTransport {
	key := fileProxyUploadKey{batch, p.Registration, p.Endpoint, p.Fingerprint}
	if value, ok := s.fileProxyUploads.Load(key); ok {
		return value.(*agentclient.FileUploadTransport)
	}
	transport := agentclient.NewFileUploadTransport(p.Fingerprint)
	if value, loaded := s.fileProxyUploads.LoadOrStore(key, transport); loaded {
		return value.(*agentclient.FileUploadTransport)
	}
	// 只保留短小文件波次；清除空闲连接不能中断正在发送的 PUT。
	time.AfterFunc(15*time.Second, func() {
		s.fileProxyUploads.CompareAndDelete(key, transport)
		transport.CloseIdleConnections()
	})
	return transport
}

func (s *Service) rememberFileProxyTicket(op string, ticket instancewire.FileTicket) {
	s.fileProxyTickets.Store(op, &fileProxyTicket{ticket})
	time.AfterFunc(ticket.ExpiresAt.Sub(s.now()), func() { s.fileProxyTickets.Delete(op) })
}

func (s *Service) ClaimFileProxy(ctx context.Context, a Actor, id, op, method string) (FileProxyClaim, error) {
	return s.claimFileProxy(ctx, a, fileRef{Kind: "instance", ID: id}, op, method)
}

func (s *Service) ClaimTemplateFileProxy(ctx context.Context, a Actor, node, id, op, method string) (FileProxyClaim, error) {
	return s.claimFileProxy(ctx, a, fileRef{Kind: "template", NodeID: node, ID: id}, op, method)
}

func (s *Service) claimFileProxy(ctx context.Context, a Actor, ref fileRef, op, method string) (FileProxyClaim, error) {
	var claim FileProxyClaim
	// 浏览器会话行号和 API Key 行号互不通用；票据只能由签发时绑定的同一凭据消费。
	if a.SessionID == "" {
		return claim, ErrNotFound
	}
	r, err := s.readFileReceipt(ctx, op)
	if err != nil {
		return claim, err
	}
	if !r.targets(ref) || r.ActorID != a.User.ID || r.Session != a.SessionID || r.TransferState == nil ||
		!(r.Action == "download" && method == http.MethodGet || r.Action == "upload" && method == http.MethodPut) {
		return claim, ErrNotFound
	}
	unavailable := fileConflict("该面板代理票据已使用、失效或不适用；请先核对原传输状态")
	value, ok := s.fileProxyTickets.Load(op)
	if !ok || transferFinished(r.TransferState.Status) {
		return claim, unavailable
	}
	ticket := value.(*fileProxyTicket)
	if ticket.ID != r.TransferID || !s.now().Before(ticket.ExpiresAt) {
		return claim, unavailable
	}
	if !s.fileTransferAuthorized(ctx, r) {
		return claim, fileConflict("会话或实例文件授权已变化，未开始代理传输；请重新核对访问权限")
	}
	p := ticket.Proxy
	n, err := s.db.Node(ctx, r.Node)
	if err != nil || n.Maintenance || p.Registration == "" || n.Registration != p.Registration || n.Endpoint != p.Endpoint || n.Fingerprint != p.Fingerprint {
		return claim, fileConflict("节点登记、接入配置或维护状态已变化，未开始代理传输；请先核对原编号")
	}
	if r.targetKind() == "template" && (r.Registration == "" || r.Registration != p.Registration) {
		return claim, fileConflict("模板票据的节点登记与签发时不符，未开始代理传输")
	}
	if !s.now().Before(ticket.ExpiresAt) || !s.fileProxyTickets.CompareAndDelete(op, ticket) {
		return claim, unavailable
	}
	claim = FileProxyClaim{Deadline: r.TransferUntil, ticketURL: ticket.URL, fingerprint: p.Fingerprint, method: method}
	if method == http.MethodPut && r.UploadBatchID != "" {
		claim.uploads = s.fileUploadTransport(r.UploadBatchID, p)
	}
	if r.Action == "download" && r.ActorRole == "user" {
		claim.BytesPerSecond = p.PanelDownloadLimitKiBps * 1024
	}
	return claim, nil
}
