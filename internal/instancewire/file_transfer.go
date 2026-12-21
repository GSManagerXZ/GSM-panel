package instancewire

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/protobuf/types/known/emptypb"
)

var (
	ErrFileMixedContent            = errors.New("HTTPS 面板不能向 HTTP 节点直传；请在节点设置启用面板代理，或使用 HTTPS 节点端点")
	ErrFileDownloadRateUnsupported = errors.New("未能确认节点支持实例下载限速，未签发票据；请检查节点连接或更新文件管理组件后重试")
)

type FileTicket struct {
	ID        string
	URL       string
	ExpiresAt time.Time
	Proxy     *FileProxyTarget
}

// FileProxyTarget 保留签票时已经核实的登记和 TLS 身份，不持有节点令牌。
type FileProxyTarget struct {
	Registration, Endpoint, Fingerprint string
	PanelDownloadLimitKiBps             int64
}

func (s *Service) CreateFileTransfer(ctx context.Context, node, path string, bound map[string]any, upload, securePanel bool, now, until time.Time, bytesPerSecond uint64, revision string) (FileTicket, error) {
	if revision != "" && !upload {
		return FileTicket{}, errors.New("仅上传替换可以指定目标文件版本")
	}
	return s.CreateLimitedFileTransfer(ctx, node, path, bound, upload, securePanel, now, until, bytesPerSecond, 0, revision)
}
func (s *Service) CreateLimitedFileTransfer(ctx context.Context, node, path string, bound map[string]any, upload, securePanel bool, now, until time.Time, bytesPerSecond, maxBytes uint64, revision string) (FileTicket, error) {
	fields := map[string]any{"scope": bound, "path": path, "expiresAt": until.Unix()}
	if revision != "" {
		fields["revision"] = revision
	}
	if maxBytes > 0 {
		fields["maxBytes"] = maxBytes
	}
	envelope, err := json.Marshal(fields)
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
		proxy := n.FileProxyEnabled()
		if securePanel && !proxy && strings.HasPrefix(n.Endpoint, "http://") {
			return ErrFileMixedContent
		}
		ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		if !upload && bytesPerSecond != 0 {
			generation, _ := bound["generation"].(string)
			if !supportsFileDownloadRate(ctx, c, node, generation) {
				return ErrFileDownloadRateUnsupported
			}
			req.MaxBytesPerSecond = &bytesPerSecond
		}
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
		if proxy {
			ticket.Proxy = &FileProxyTarget{Registration: n.Registration, Endpoint: n.Endpoint, Fingerprint: n.Fingerprint, PanelDownloadLimitKiBps: n.PanelDownloadLimitKiBps}
		}
		return nil
	})
	return ticket, err
}

func supportsFileDownloadRate(ctx context.Context, c *agentclient.Client, node, generation string) bool {
	if generation == "" || c.Node == nil || c.Invoke == nil || c.Transfers == nil {
		return false
	}
	info, err := c.Node.GetNodeInfo(ctx, &emptypb.Empty{})
	if err != nil || info.GetNodeId() != node || info.GetApiMajor() != 1 || info.GetApiMinor() < 6 {
		return false
	}
	caps, err := c.Node.ListCapabilities(ctx, &emptypb.Empty{})
	if err != nil {
		return false
	}
	const stream = "/gsm.agent.v1.FileTransferService"
	var files *pb.Capability
	for _, p := range caps.GetPlugins() {
		if slices.Contains(p.GetStreamingMethods(), stream) {
			if files != nil || p.GetPluginId() != Files || p.GetGeneration() == 0 {
				return false
			}
			files = p
		}
	}
	for _, name := range []string{"file.instanceCapabilities", "file.instanceTransferRenew", "file.instanceTransferRevoke"} {
		if !slices.ContainsFunc(files.GetActions(), func(a *pb.Action) bool { return a.GetName() == name && !a.GetAsynchronous() }) {
			return false
		}
	}
	// 在即将签票的同一连接复核文件插件和目录授权代次，不能只信版本号或旧探测结果。
	req, err := request(Files, "file.instanceCapabilities", newRequestID(), nil)
	if err != nil {
		return false
	}
	reply, err := invoke(ctx, c, req)
	if err != nil || reply.GetTask() != nil || reply.GetGeneration() != files.GetGeneration() || reply.GetPluginVersion() != files.GetPluginVersion() {
		return false
	}
	fields := reply.GetOutput().GetFields()
	return fields["version"].GetNumberValue() == 1 && fields["generation"].GetStringValue() == generation && MatchesDirectoryNode(node, fields["nodeId"].GetStringValue())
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
