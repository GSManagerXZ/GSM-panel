package nodeupgrade

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/protobuf/types/known/emptypb"
)

func (s *Service) panelPolicy(ctx context.Context, verdict, key, componentID string) (int64, string) {
	if reason := s.deployment.Mode().UpgradeBlockReason(); reason != "" {
		return 0, reason
	}
	trusted := s.signing.TrustedKeyID()
	switch verdict {
	case "verified":
		if trusted == "" || trusted != key {
			return 0, "发行签名不符合面板当前受信公钥，请重新预检"
		}
	case "absent":
		if componentID == agentComponentID || componentID == FileBundleID {
			return 0, "Agent 本体及特权文件组件必须有受信发行签名"
		}
		p := s.signing.Policy(ctx)
		if !p.AllowUnsigned || key != "" {
			return 0, p.UnavailableMessage()
		}
		return p.Revision, ""
	case "invalid":
		return 0, "发行签名无效，不能按无签名包安装"
	case "untrusted":
		return 0, "发行签名不属于面板受信的发行者，不能按无签名包安装"
	case "trust_unavailable":
		return 0, "无法核实面板发行公钥，请使用已配置发行公钥的面板"
	default:
		return 0, "缺少独立验签记录，请重新上传预检并确认；原批次不再派发"
	}
	return 0, ""
}

func nodePolicyReason(p *agentv1.PackagePolicy, expectedKey, verdict, componentID string) string {
	if p.GetContainerManaged() {
		if componentID == agentComponentID {
			return "容器节点的 Agent 本体随镜像更新，不能从网页更新本体"
		}
		if componentID == filePluginID || slices.Contains(multiplePlugins(componentID), filePluginID) {
			return "容器节点的文件插件不能单独更新，必须与文件执行器成对更新"
		}
	}
	if p.GetOfflineOnly() {
		return "目标节点仅支持离线覆盖更新，请使用该节点本机安装入口。"
	}
	plugin := p.GetPluginSigning()
	if plugin.GetVersion() != systemupgrade.PluginSigningProtocol {
		return "节点未报告插件签名强制能力，请从节点本机安装入口更新"
	}
	if !isDigest(expectedKey) || plugin.GetTrustedKeyId() != expectedKey {
		return "节点与面板的受信发行公钥不一致"
	}
	if componentID == agentComponentID && (!plugin.GetCoreUpdateSupported() || !p.GetSupportsAgentUpdate()) {
		return "节点缺少支持发行验签的独立更新执行器，请从节点的本机安装入口补齐"
	}
	if verdict == "verified" {
		return ""
	}
	if verdict != "absent" || componentID == agentComponentID || componentID == FileBundleID {
		return "此组件必须具有受信发行签名"
	}
	if plugin.GetUnsignedLocked() {
		return "由于环境安全因素，此节点已禁用未签名插件安装。"
	}
	if !plugin.GetAllowUnsigned() {
		return "目标节点未开启未签名插件安装；仅可从节点本机安装入口开启"
	}
	return ""
}

func (s *Service) batchPolicyReason(ctx context.Context, b store.NodeUpgradeBatch) string {
	r, reason := s.panelPolicy(ctx, b.SignatureStatus, b.SigningKeyID, effectiveComponent(b.PluginID))
	if reason == "" && r != b.PolicyRevision {
		return "未签名插件授权已变化，请重新上传预检并确认"
	}
	return reason
}

func (s *Service) dispatchPolicyReason(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch) (string, error) {
	if reason := s.batchPolicyReason(ctx, b); reason != "" {
		return reason, nil
	}
	p, err := c.Packages.GetPolicy(ctx, &emptypb.Empty{})
	if err != nil {
		return "", err
	}
	if reason := s.batchPolicyReason(ctx, b); reason != "" {
		return reason, nil
	}
	componentID := effectiveComponent(b.PluginID)
	if reason := nodePolicyReason(p, s.signing.TrustedKeyID(), b.SignatureStatus, componentID); reason != "" {
		return reason, nil
	}
	if componentID == FileBundleID {
		for _, digest := range p.GetTrustedFileBundleSha256() {
			if digest == b.ArchiveSHA256 {
				return "", nil
			}
		}
		return "节点已不认可原文件组件包的整包摘要，未提交更新", nil
	}
	return "", nil
}

func (s *Service) claimDispatch(ctx context.Context, b store.NodeUpgradeBatch, t *store.NodeUpgradeTarget) error {
	if reason := s.batchPolicyReason(ctx, b); reason != "" {
		return fmt.Errorf("%w：%s", ErrConflict, reason)
	}
	ok, err := s.db.ClaimNodeUpgradeDispatch(ctx, *t)
	if err != nil {
		return err
	}
	if !ok {
		return ErrConflict
	}
	t.Revision++
	return nil
}

// 认领后才做最后一次网络核对，避免在 SQLite 写事务中等待 RPC。
func (s *Service) checkClaimedPolicy(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) (bool, error) {
	reason, err := s.dispatchPolicyReason(ctx, c, b)
	if err != nil {
		reason = "无法核实节点当前包维护策略，未向下一阶段交付；请核对原批次。"
	}
	if reason == "" {
		if err := s.releaseSession(ctx, b); err != nil {
			if !errors.Is(err, store.ErrSessionNotFound) {
				return false, err
			}
			reason = "原浏览器会话已失效，未提交下一阶段"
		}
	}
	if reason == "" {
		return true, nil
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
	defer cancel()
	if err := s.finish(persist, t, "notSubmitted", reason); err != nil {
		return false, err
	}
	return false, fmt.Errorf("%w：%s", ErrConflict, reason)
}
