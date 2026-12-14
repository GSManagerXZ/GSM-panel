package nodeupgrade

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const proxyReceiveWindow = 15 * time.Minute

func uploadProxyPath(batch, node, upload string) string {
	return "/api/v1/system-upgrade/node-applications/" + batch + "/nodes/" + node + "/upload-content/" + upload
}

type uploadProxyTicket struct {
	Ticket
	session, registration, endpoint, fingerprint string
}

func (s *Service) rememberUploadProxy(n store.Node, session, batch string, ticket Ticket) {
	key := uploadProxyPath(batch, n.ID, ticket.UploadID)
	entry := &uploadProxyTicket{Ticket: ticket, session: session, registration: n.Registration, endpoint: n.Endpoint, fingerprint: n.Fingerprint}
	s.proxyTickets.Store(key, entry)
	time.AfterFunc(ticket.ExpiresAt.Sub(s.now()), func() { s.proxyTickets.CompareAndDelete(key, entry) })
}

func (s *Service) checkProxySession(ctx context.Context, actor int64, session string) error {
	if session == "" || store.IsInstanceAPIKeyID(session) {
		return store.ErrSessionNotFound
	}
	return s.db.CheckInstanceSession(ctx, session, actor)
}

type UploadProxyClaim struct {
	Deadline         time.Time
	url, fingerprint string
	s                *Service
}

func (c UploadProxyClaim) Open(ctx context.Context, body io.Reader, size int64) (*http.Response, error) {
	defer c.s.notify()
	return agentclient.RoundTripFile(ctx, c.url, c.fingerprint, http.MethodPut, body, size)
}

func (s *Service) ClaimUploadProxy(ctx context.Context, actor store.User, session, batch, node, upload string, length int64) (UploadProxyClaim, error) {
	var claim UploadProxyClaim
	if !keySegment(batch) || !keySegment(node) || !isLowerHex(upload, 32) {
		return claim, ErrNotFound
	}
	if err := s.admin(actor.ID); err != nil {
		return claim, err
	}
	if err := s.checkProxySession(ctx, actor.ID, session); err != nil {
		return claim, err
	}
	row, err := s.target(ctx, actor.ID, batch, node)
	if err != nil {
		return claim, err
	}
	key := uploadProxyPath(batch, node, upload)
	value, ok := s.proxyTickets.Load(key)
	unavailable := fmt.Errorf("%w：本次面板代理票据已失效或已经使用，请核对原上传，不要直接重传", ErrConflict)
	if !ok || row.Target.Status != "uploading" || row.Target.UploadID != upload {
		return claim, unavailable
	}
	ticket := value.(*uploadProxyTicket)
	if ticket.session != session {
		return claim, ErrNotFound
	}
	if length != row.Batch.Size {
		return claim, fmt.Errorf("%w：上传长度须与原归档预检一致，未消费本次票据", ErrInvalid)
	}
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	err = s.access(call, node, func(n store.Node, c *agentclient.Client) error {
		if ticket.registration == "" || n.Registration != ticket.registration || n.Endpoint != ticket.endpoint || n.Fingerprint != ticket.fingerprint || !n.FileProxyEnabled() {
			return fmt.Errorf("%w：节点登记或代理设置已变化，未开始传输；请核对原批次", ErrConflict)
		}
		if c.Packages == nil {
			return unavailable
		}
		if reason, err := s.dispatchPolicyReason(call, c, row.Batch); err != nil {
			return fmt.Errorf("%w：无法核实节点包维护策略，未开始传输", ErrConflict)
		} else if reason != "" {
			return fmt.Errorf("%w：%s", ErrConflict, reason)
		}
		fresh, err := s.target(call, actor.ID, batch, node)
		if err != nil {
			return err
		}
		if err := s.checkProxySession(call, actor.ID, session); err != nil {
			return err
		}
		if reason := s.batchPolicyReason(call, row.Batch); reason != "" {
			return fmt.Errorf("%w：%s", ErrConflict, reason)
		}
		// 认领与受控节点连接使用同一把登记锁；流式传输不占锁或 SQLite 事务。
		now := s.now()
		if err := call.Err(); err != nil {
			return err
		}
		if fresh.Target.Status != "uploading" || fresh.Target.UploadID != upload || !now.Before(ticket.ExpiresAt) || !s.proxyTickets.CompareAndDelete(key, ticket) {
			return unavailable
		}
		claim = UploadProxyClaim{Deadline: fresh.Target.Deadline, url: ticket.URL, fingerprint: ticket.fingerprint, s: s}
		if deadline := now.Add(proxyReceiveWindow); deadline.Before(claim.Deadline) {
			claim.Deadline = deadline
		}
		return nil
	})
	return claim, err
}
