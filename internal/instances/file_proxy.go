package instances

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type fileProxyTicket struct{ instancewire.FileTicket }

type FileProxyClaim struct {
	Deadline       time.Time
	BytesPerSecond int64
	ticketURL      string
	fingerprint    string
	method         string
}

func (c FileProxyClaim) Open(ctx context.Context, body io.Reader, size int64) (*http.Response, error) {
	return agentclient.RoundTripFile(ctx, c.ticketURL, c.fingerprint, c.method, body, size)
}

func (s *Service) rememberFileProxyTicket(op string, ticket instancewire.FileTicket) {
	s.fileProxyTickets.Store(op, &fileProxyTicket{ticket})
	time.AfterFunc(ticket.ExpiresAt.Sub(s.now()), func() { s.fileProxyTickets.Delete(op) })
}

func (s *Service) ClaimFileProxy(ctx context.Context, a Actor, id, op, method string) (FileProxyClaim, error) {
	var claim FileProxyClaim
	if a.SessionID == "" || store.IsInstanceAPIKeyID(a.SessionID) {
		return claim, ErrNotFound
	}
	r, err := s.readFileReceipt(ctx, op)
	if err != nil {
		return claim, err
	}
	if r.Instance != id || r.ActorID != a.User.ID || r.Session != a.SessionID || r.TransferState == nil ||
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
	if !s.now().Before(ticket.ExpiresAt) || !s.fileProxyTickets.CompareAndDelete(op, ticket) {
		return claim, unavailable
	}
	claim = FileProxyClaim{Deadline: r.TransferUntil, ticketURL: ticket.URL, fingerprint: p.Fingerprint, method: method}
	if r.Action == "download" && r.ActorRole == "user" {
		claim.BytesPerSecond = p.PanelDownloadLimitKiBps * 1024
	}
	return claim, nil
}
