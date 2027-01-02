package instancewire

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// CloneDownloadTicket 只给目标节点使用。地址选定后只替换票据的源主机，不更改协议或端口。
func (s *Service) CloneDownloadTicket(ctx context.Context, source, registration, path string) (address, fingerprint string, err error) {
	err = s.onNode(ctx, source, func(n store.Node, c *agentclient.Client) error {
		if n.Registration != registration {
			return errors.New("源节点登记已变化")
		}
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		if c.Transfers == nil {
			return errors.New("源节点没有可用的文件传输服务")
		}
		granted, e := c.Transfers.CreateTransfer(call, &pb.CreateTransferRequest{RequestId: newRequestID(), Direction: pb.TransferDirection_TRANSFER_DIRECTION_DOWNLOAD, Path: path})
		if e != nil {
			return errors.New("源节点未签发克隆传输票据")
		}
		now := time.Now()
		expires := time.Unix(granted.GetExpiresAtUnixSeconds(), 0)
		if !validFileTicketURL(n.Endpoint, granted.GetHttpsUrl(), granted.GetTransferId()) || !expires.After(now) || expires.After(now.Add(2*time.Minute)) {
			return errors.New("源节点返回的克隆传输票据身份或期限不符")
		}
		address, e = cloneTicketAddress(n.Endpoint, n.DisplayHost, granted.GetHttpsUrl())
		fingerprint = n.Fingerprint
		return e
	})
	return address, fingerprint, err
}

func cloneTicketAddress(endpoint, display, ticket string) (string, error) {
	u, err := url.Parse(ticket)
	if err != nil {
		return "", errors.New("节点文件传输地址格式无效")
	}
	if display == "" {
		return u.String(), nil
	}
	registered, err := url.Parse(endpoint)
	if err != nil {
		return "", errors.New("节点接入地址格式无效")
	}
	if port := registered.Port(); port != "" {
		u.Host = net.JoinHostPort(display, port)
	} else if ip, err := netip.ParseAddr(display); err == nil && ip.Is6() {
		u.Host = "[" + display + "]"
	} else {
		u.Host = display
	}
	return u.String(), nil
}
