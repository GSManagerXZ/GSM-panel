package instances

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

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
		return fmt.Errorf("%w：源节点无法签发连通性检测票据；请检查源节点文件服务后重试", ErrConflict)
	}
	if err := a.check(true); err != nil {
		return err
	}
	input := map[string]any{"nodeId": target.ID, "sourceNodeId": source.ID, "url": address, "nonce": nonce}
	if fingerprint != "" {
		input["certificateSha256"] = fingerprint
	}
	out, err := s.wire.Call(call, target.ID, instancewire.Files, instancewire.CloneDirectoryProbe, operationID(), input)
	if err != nil || out["reachable"] != true || !instancewire.MatchesDirectoryNode(target.ID, str(out, "nodeId")) ||
		!instancewire.MatchesDirectoryNode(source.ID, str(out, "sourceNodeId")) {
		return fmt.Errorf("%w：目标节点「%s」无法确认连通源节点「%s」；请在源节点的接入信息中核对对外显示地址（留空使用接入地址）、Agent 端口和证书后重试", ErrConflict, target.Name, source.Name)
	}
	return nil
}
