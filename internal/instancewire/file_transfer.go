package instancewire

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

var ErrFileMixedContent = errors.New("HTTPS 面板不能向 HTTP 节点直传；请使用 HTTPS 节点端点")

type FileTicket struct {
	ID        string
	URL       string
	ExpiresAt time.Time
}

func (s *Service) CreateFileTransfer(ctx context.Context, node, path string, bound map[string]any, upload, securePanel bool, now, until time.Time) (FileTicket, error) {
	envelope, err := json.Marshal(map[string]any{"scope": bound, "path": path, "expiresAt": until.Unix()})
	if err != nil {
		return FileTicket{}, err
	}
	direction := pb.TransferDirection_TRANSFER_DIRECTION_DOWNLOAD
	if upload {
		direction = pb.TransferDirection_TRANSFER_DIRECTION_UPLOAD
	}
	req := &pb.CreateTransferRequest{RequestId: newRequestID(), Direction: direction, Path: "./gsm-instance-v1:" + base64.RawURLEncoding.EncodeToString(envelope)}
	var ticket FileTicket
	err = s.onNode(ctx, node, func(n store.Node, c *agentclient.Client) error {
		if securePanel && strings.HasPrefix(n.Endpoint, "http://") {
			return ErrFileMixedContent
		}
		ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		granted, err := c.Transfers.CreateTransfer(ctx, req)
		if err != nil {
			return err
		}
		id := granted.GetTransferId()
		expires := time.Unix(granted.GetExpiresAtUnixSeconds(), 0).UTC()
		if !validFileTicketURL(n.Endpoint, granted.GetHttpsUrl(), id) || !expires.After(now) || expires.After(until) || expires.After(now.Add(2*time.Minute)) {
			return errors.New("节点签发的直传票据不属于已认证端点或期限异常，未交付票据")
		}
		ticket = FileTicket{ID: id, URL: granted.GetHttpsUrl(), ExpiresAt: expires}
		return nil
	})
	return ticket, err
}

func (s *Service) FileTransferStatus(ctx context.Context, node, id string) (*pb.TransferStatus, error) {
	var state *pb.TransferStatus
	err := s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		var err error
		state, err = c.Transfers.GetTransferStatus(ctx, &pb.TransferQuery{TransferId: id})
		if err == nil && state.GetTransferId() != id {
			return errors.New("节点直传回执编号不符")
		}
		return err
	})
	return state, err
}

func key32(s string) bool {
	return len(s) == 32 && strings.Trim(s, "0123456789abcdef") == ""
}

func transferPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if u.Scheme == "https" {
		return "443"
	}
	return "80"
}

func validFileTicketURL(endpoint, value, id string) bool {
	if !key32(id) || strings.ContainsAny(value, "?#%\\") {
		return false
	}
	u, err := url.Parse(value)
	base, baseErr := url.Parse(endpoint)
	if err != nil || baseErr != nil || u.Opaque != "" || u.User != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.Scheme != base.Scheme || !strings.EqualFold(u.Hostname(), base.Hostname()) || transferPort(u) != transferPort(base) {
		return false
	}
	ticket, found := strings.CutPrefix(u.Path, "/gsm/file-transfer/"+id+"/")
	return found && key32(ticket)
}
