package nodeupgrade

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	rpcTimeout         = 8 * time.Second
	unsubmittedWindow  = 30 * time.Minute
	applyReviewWindow  = 15 * time.Minute
	mixedContentReason = "HTTPS 面板不能向 HTTP 节点直传；请启用面板代理或使用 HTTPS 节点端点"
	transportProxy     = "proxy"
	transportDirect    = "direct"
)

func uploadTransport(n store.Node, securePanel bool) (string, string) {
	if n.FileProxyEnabled() {
		return transportProxy, ""
	}
	if securePanel && endpointScheme(n.Endpoint) == "http" {
		return "", mixedContentReason
	}
	return transportDirect, ""
}

func keySegment(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}
func isDigest(s string) bool { return isLowerHex(s, 64) }

func isLowerHex(s string, length int) bool {
	if len(s) != length {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func endpointScheme(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return u.Scheme
}

func port(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if u.Scheme == "https" {
		return "443"
	}
	return "80"
}

func ticketFrom(endpoint string, r *agentv1.TransferAccess, now time.Time) (Ticket, bool) {
	if r == nil || !isLowerHex(r.GetTransferId(), 32) {
		return Ticket{}, false
	}
	raw := r.GetHttpsUrl()
	u, e1 := url.Parse(raw)
	base, e2 := url.Parse(endpoint)
	if e1 != nil || e2 != nil || u.Opaque != "" || u.User != nil || u.ForceQuery || u.RawQuery != "" || strings.ContainsAny(raw, "?#\\%") ||
		(u.Scheme != "https" && u.Scheme != "http") || base.Scheme != u.Scheme || u.Hostname() == "" || !strings.EqualFold(base.Hostname(), u.Hostname()) || port(base) != port(u) {
		return Ticket{}, false
	}
	prefix := "/gsm/package-upload/" + r.GetTransferId() + "/"
	if !strings.HasPrefix(u.Path, prefix) || !isLowerHex(strings.TrimPrefix(u.Path, prefix), 32) {
		return Ticket{}, false
	}
	expires := time.Unix(r.GetExpiresAtUnixSeconds(), 0).UTC()
	if !expires.After(now) || expires.After(now.Add(unsubmittedWindow)) {
		return Ticket{}, false
	}
	return Ticket{UploadID: r.GetTransferId(), URL: raw, ExpiresAt: expires}, true
}

func (s *Service) Ticket(ctx context.Context, actor store.User, session, batchID, nodeID string, securePanel bool) (Ticket, error) {
	if err := s.admin(actor.ID); err != nil {
		return Ticket{}, err
	}
	row, err := s.target(ctx, actor.ID, batchID, nodeID)
	if err != nil {
		return Ticket{}, err
	}
	if row.Target.Status != "pending" || !s.now().Before(row.Target.Deadline) {
		return Ticket{}, ErrConflict
	}
	if row.Batch.ReleaseID != "" && (session != row.Batch.ReleaseSession || s.releaseSession(ctx, row.Batch) != nil) {
		return Ticket{}, store.ErrSessionNotFound
	}
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	var ticket Ticket
	entered := false
	err = s.access(call, nodeID, func(node store.Node, c *agentclient.Client) error {
		entered = true
		if err := s.admin(actor.ID); err != nil {
			return err
		}
		fresh, err := s.target(call, actor.ID, batchID, nodeID)
		if err != nil {
			return err
		}
		t, b := fresh.Target, fresh.Batch
		if t.Status != "pending" || !s.now().Before(t.Deadline) {
			return ErrConflict
		}
		transport, reason := uploadTransport(node, securePanel)
		if reason != "" {
			return fmt.Errorf("%w：%s", ErrConflict, reason)
		}
		i := Inspection{ArchiveSha256: b.ArchiveSHA256, Size: b.Size, TargetOS: b.TargetOS, TargetArch: b.TargetArch, SigningKeyID: b.SigningKeyID, SignatureStatus: b.SignatureStatus}
		var selected TargetOption
		reason = s.batchPolicyReason(call, b)
		if reason == "" {
			reason = s.checkPolicy(call, c, i, effectiveComponent(b.PluginID), &selected)
		}
		if reason == "" {
			reason, err = releaseBaselineReason(call, c, b, node.Registration)
			if err != nil {
				return err
			}
		}
		if reason == "" && (!slices.Equal(selected.InstallComponentIDs, t.InstallComponentIDs) ||
			(len(multiplePlugins(b.PluginID)) == 0 && (selected.Operation == operationInstall) != t.Install)) {
			reason = "插件安装状态与原确认不符，未提交。请刷新节点选择后重新确认"
		}
		if reason != "" {
			if err := s.finish(call, t, "notSubmitted", reason); err != nil {
				return err
			}
			s.notify()
			return fmt.Errorf("%w：%s", ErrConflict, reason)
		}
		if err := s.admin(actor.ID); err != nil {
			return err
		}
		if transport == transportProxy {
			if err := s.checkProxySession(call, actor.ID, session); err != nil {
				return err
			}
		}
		t.Status, t.UploadKey, t.Deadline = "uploading", randomKey(), s.now().Add(unsubmittedWindow)
		if err := s.claimDispatch(call, b, &t); err != nil {
			return err
		}
		if ok, err := s.checkClaimedPolicy(call, c, b, t); !ok {
			if err != nil {
				return err
			}
			return ErrConflict
		}
		if err := s.releaseSession(call, b); err != nil {
			return err
		}
		dst, err := c.Packages.BeginUpload(call, &agentv1.BeginPackageUploadRequest{RequestId: t.UploadKey, Size: uint64(b.Size), ArchiveSha256: &b.ArchiveSHA256})
		persist, done := context.WithTimeout(context.WithoutCancel(call), rpcTimeout)
		defer done()
		if err != nil {
			label := "上传票据签发结果不明，未向浏览器交付，未提交安装或升级"
			if definitiveRejection(err) {
				label = "节点拒绝签发上传票据，未提交安装或升级"
			}
			_ = s.finish(persist, t, "notSubmitted", label)
			s.record(persist, b.OwnerID, b.Username, "issueNodeUpgradeTicket", "签发上传票据 / "+targetOperationLabel(b, t), auditTarget(b, t), "failed", 409)
			s.notify()
			return fmt.Errorf("%w：%s", ErrConflict, label)
		}
		if ok, err := s.checkClaimedPolicy(persist, c, b, t); !ok {
			if err != nil {
				return err
			}
			return ErrConflict
		}
		var ok bool
		ticket, ok = ticketFrom(node.Endpoint, dst, s.now())
		if !ok {
			_ = s.finish(persist, t, "notSubmitted", "节点返回的上传票据已过期或不属于认证端点，未提交安装或升级")
			s.record(persist, b.OwnerID, b.Username, "issueNodeUpgradeTicket", "签发上传票据 / "+targetOperationLabel(b, t), auditTarget(b, t), "invalid", 409)
			s.notify()
			return ErrConflict
		}
		t.UploadID, t.Deadline = ticket.UploadID, ticket.ExpiresAt.Add(15*time.Minute)
		if err := s.save(persist, &t); err != nil {
			return err
		}
		ticket.Transport = transport
		if transport == transportProxy {
			if err := s.checkProxySession(persist, actor.ID, session); err != nil {
				return err
			}
			s.rememberUploadProxy(node, session, b.ID, ticket)
			ticket.URL = uploadProxyPath(b.ID, node.ID, ticket.UploadID)
		}
		s.record(persist, b.OwnerID, b.Username, "issueNodeUpgradeTicket", "签发上传票据 / "+targetOperationLabel(b, t), auditTarget(b, t), "issued", 200)
		return nil
	})
	if err != nil {
		if !entered {
			err = fmt.Errorf("%w：%s", ErrConflict, accessReason(err))
		}
		return Ticket{}, err
	}
	s.notify()
	if !ticket.ExpiresAt.After(s.now()) {
		return Ticket{}, ErrConflict
	}
	return ticket, nil
}

func (s *Service) Uploaded(ctx context.Context, actor store.User, batchID, nodeID string) (Batch, error) {
	if err := s.admin(actor.ID); err != nil {
		return Batch{}, err
	}
	if _, err := s.target(ctx, actor.ID, batchID, nodeID); err != nil {
		return Batch{}, err
	}
	s.notify()
	return s.get(ctx, actor.ID, batchID)
}

func (s *Service) save(ctx context.Context, t *store.NodeUpgradeTarget) error {
	ok, err := s.db.SaveNodeUpgradeTarget(ctx, *t)
	if err != nil {
		return err
	}
	if !ok {
		return ErrConflict
	}
	t.Revision++
	s.syncTargetByKey(ctx, t.BatchID, t.NodeID)
	return nil
}
func (s *Service) finish(ctx context.Context, t store.NodeUpgradeTarget, state, message string) error {
	t.Status, t.Message = state, message
	return s.save(ctx, &t)
}

func definitiveRejection(err error) bool {
	switch status.Code(err) {
	case codes.InvalidArgument, codes.Unauthenticated, codes.PermissionDenied, codes.FailedPrecondition, codes.Unimplemented, codes.ResourceExhausted:
		return true
	}
	return false
}
