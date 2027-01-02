package instances

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var ErrCloneConnectivity = errors.New("跨节点克隆连通性检测未通过")

type CloneConnectivityInput struct {
	NodeID string `json:"nodeId"`
}

type CloneConnectivityView struct {
	Reachable    bool   `json:"reachable"`
	SourceNodeID string `json:"sourceNodeId"`
	TargetNodeID string `json:"targetNodeId"`
}

type cloneTicketGateway interface {
	CloneDownloadTicket(context.Context, string, string, string) (string, string, error)
}

func (s *Service) CheckCloneConnectivity(ctx context.Context, a Actor, id string, in CloneConnectivityInput) (CloneConnectivityView, error) {
	r, err := s.authorized(ctx, a, id, true)
	if err != nil {
		return CloneConnectivityView{}, err
	}
	if in.NodeID == "" {
		return CloneConnectivityView{}, catalogInvalid("请先选择克隆目标节点")
	}
	if r.Deleting || r.RemoteID == "" {
		return CloneConnectivityView{}, fmt.Errorf("%w：源实例正在删除或尚未核实定义", ErrConflict)
	}
	source, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		return CloneConnectivityView{}, err
	}
	target := source
	if in.NodeID != source.ID {
		target, err = s.db.Node(ctx, in.NodeID)
		if err != nil {
			return CloneConnectivityView{}, err
		}
	}
	srcCaps, err := s.wire.Capabilities(ctx, source.ID)
	if err != nil {
		return CloneConnectivityView{}, err
	}
	if source.ID == target.ID {
		if problem := srcCaps.CloneDirectoryProblem(); problem != "" {
			return CloneConnectivityView{}, catalogInvalid(problem)
		}
	} else {
		targetCaps, err := s.wire.Capabilities(ctx, target.ID)
		if err != nil {
			return CloneConnectivityView{}, err
		}
		if err := s.probeClonePeer(ctx, a, source, target, srcCaps, targetCaps); err != nil {
			return CloneConnectivityView{}, err
		}
	}
	return CloneConnectivityView{Reachable: true, SourceNodeID: source.ID, TargetNodeID: target.ID}, a.check(true)
}

func cloneTransferProblem(source, target instancewire.Caps) error {
	if !source.DirectoryBinding || !source.SupportsAction(instancewire.Files, instancewire.CloneExportSubmit, false) ||
		!source.SupportsAction(instancewire.Files, instancewire.CloneExportTask, true) {
		return catalogInvalid("源节点不支持跨节点克隆导出；请更新并启用文件管理组件，再检测连通性")
	}
	if !target.DirectoryBinding || !target.SupportsAction(instancewire.Files, instancewire.CloneDirectoryProbe, false) ||
		!target.SupportsAction(instancewire.Files, instancewire.CloneImportSubmit, false) ||
		!target.SupportsAction(instancewire.Files, instancewire.CloneImportTask, true) {
		return catalogInvalid("目标节点不支持跨节点克隆导入；请更新并启用文件管理组件，再检测连通性")
	}
	return nil
}

func (s *Service) probeClonePeer(ctx context.Context, a Actor, source, target store.Node, srcCaps, targetCaps instancewire.Caps) error {
	if err := cloneTransferProblem(srcCaps, targetCaps); err != nil {
		return err
	}
	wire, ok := s.wire.(cloneTicketGateway)
	if !ok {
		return catalogInvalid("面板未启用跨节点克隆传输")
	}
	if err := a.check(true); err != nil {
		return err
	}
	var secret [16]byte
	rand.Read(secret[:])
	nonce := hex.EncodeToString(secret[:])
	call, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	address, fingerprint, err := wire.CloneDownloadTicket(call, source.ID, source.Registration, "gsm-clone-probe:"+nonce)
	if err != nil {
		return fmt.Errorf("%w：源节点「%s」未返回可用的文件传输票据；请核对源节点接入地址和文件服务，再重新检测", ErrCloneConnectivity, source.Name)
	}
	if err := a.check(true); err != nil {
		return err
	}
	input := map[string]any{"nodeId": target.ID, "sourceNodeId": source.ID, "url": address, "nonce": nonce}
	if fingerprint != "" {
		input["certificateSha256"] = fingerprint
	}
	out, err := s.wire.Call(call, target.ID, instancewire.Files, instancewire.CloneDirectoryProbe, operationID(), input)
	if err != nil {
		return fmt.Errorf("%w：目标节点「%s」检测源节点「%s」%s失败：%s", ErrCloneConnectivity, target.Name, source.Name, cloneProbeOrigin(address), cloneProbeFailure(address, err))
	}
	if out["reachable"] != true || !instancewire.MatchesDirectoryNode(target.ID, str(out, "nodeId")) ||
		!instancewire.MatchesDirectoryNode(source.ID, str(out, "sourceNodeId")) {
		return fmt.Errorf("%w：目标节点「%s」未返回与源节点「%s」%s匹配的连通性回执；请核对源地址和所选目标节点后重新检测", ErrCloneConnectivity, target.Name, source.Name, cloneProbeOrigin(address))
	}
	return nil
}

func cloneProbeOrigin(address string) string {
	u, err := url.Parse(address)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return "（" + u.Scheme + "://" + u.Host + "）"
}

func cloneProbeFailure(address string, err error) string {
	// 识别现有 Agent 的错误阶段，不回显可能携带票据或凭据的 RPC 原文。
	st := status.Convert(err)
	message := st.Message()
	switch {
	case strings.HasPrefix(message, "连接源节点失败，"), strings.HasPrefix(message, "从目标连接源节点超时，"),
		strings.HasPrefix(message, "连接源节点超时，"):
		if u, e := url.Parse(address); e == nil {
			host := u.Hostname()
			ip, _ := netip.ParseAddr(host)
			if ip.Unmap().IsLoopback() || strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") {
				return "探测使用了回环地址，目标机器会连到自己；请在源节点的「编辑接入信息」填写目标可达的对外显示地址，并确认源 Agent 在对应网卡上监听，再重新检测"
			}
		}
		return "目标节点无法连通源 Agent；请核对对外显示地址、接入端口、源 Agent 的实际监听地址和防火墙，再重新检测"
	case strings.HasPrefix(message, "源节点 TLS 握手失败，"), strings.HasPrefix(message, "初始化源节点证书校验失败，"),
		strings.HasPrefix(message, "源节点 TLS 主机名无效，"), strings.HasPrefix(message, "证书指纹或传输协议不符，"):
		return "源节点 TLS 或证书校验失败；请核对源节点的接入协议与证书指纹，未登记指纹时请核对目标节点的证书信任和访问主机名，再重新检测"
	case strings.HasPrefix(message, "预检响应不是指定源节点，"), strings.HasPrefix(message, "跨节点克隆的节点身份不匹配，"):
		return "探测返回的节点身份不符；请核对源节点对外显示地址是否指向正确的 Agent，并重新选择目标后检测"
	case strings.HasPrefix(message, "文件执行器不支持跨节点克隆，"):
		return "目标节点文件执行器不支持跨节点克隆；请同批更新目标文件管理插件及文件执行器，再重新检测"
	case strings.HasPrefix(message, "文件访问不可用："), strings.HasPrefix(message, "系统或文件执行器拒绝访问："):
		return "目标节点无法访问文件服务；请核对目标节点文件管理组件及目录授权，再重新检测"
	case strings.HasPrefix(message, "源节点传输返回 HTTP "):
		code, _, _ := strings.Cut(strings.TrimPrefix(message, "源节点传输返回 HTTP "), "，")
		if n, e := strconv.Atoi(code); e == nil && n >= 100 && n <= 599 {
			return fmt.Sprintf("源地址返回 HTTP %d，未取得有效的探测响应；请核对源 Agent 的文件服务和代理路由，再重新检测", n)
		}
	case strings.HasPrefix(message, "源传输连接中断或 HTTP 响应不完整，"), strings.HasPrefix(message, "源节点传输编码或长度与回执不符，"):
		return "源地址未返回完整的探测响应；请核对源 Agent 的文件服务和代理路由，再重新检测"
	case st.Code() == codes.DeadlineExceeded || errors.Is(err, context.DeadlineExceeded):
		return "未及时收到目标节点的检测回执；请核对两端网络与文件服务，再重新检测"
	}
	return "未取得目标节点的有效检测结果；请确认目标节点在线、文件管理组件可用后重新检测"
}
