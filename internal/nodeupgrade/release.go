package nodeupgrade

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"golang.org/x/mod/semver"
	"google.golang.org/protobuf/types/known/emptypb"
)

var semverCore = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+]|$)`)

func IsKnownReleaseVersion(v string) bool { return semverCore.MatchString(v) && semver.IsValid("v"+v) }

func NewerReleaseVersion(next, now string) bool {
	return IsKnownReleaseVersion(next) && IsKnownReleaseVersion(now) && semver.Compare("v"+next, "v"+now) > 0
}

type ReleasePluginBaseline struct {
	ID, Version, Digest, CandidateDigest string
}

type ReleaseBaseline struct {
	Registration, AgentVersion string
	Plugins                    []ReleasePluginBaseline
}

type ReleasePluginOption struct {
	ID             string                `json:"id"`
	Version        string                `json:"version"`
	CurrentVersion string                `json:"currentVersion,omitempty"`
	Eligible       bool                  `json:"eligible"`
	Reason         string                `json:"reason,omitempty"`
	UpdateNotice   string                `json:"updateNotice,omitempty"`
	Operation      string                `json:"operation,omitempty"`
	Default        bool                  `json:"defaultSelected"`
	Snapshot       string                `json:"snapshot"`
	Baseline       ReleasePluginBaseline `json:"-"`
}

type ReleaseNodeOption struct {
	NodeID       string                `json:"nodeId"`
	Name         string                `json:"name"`
	OS           string                `json:"os,omitempty"`
	Arch         string                `json:"arch,omitempty"`
	AgentVersion string                `json:"agentVersion,omitempty"`
	Plugins      []ReleasePluginOption `json:"plugins"`
	Registration string                `json:"-"`
}

func SnapshotHash(value any) string {
	data, _ := json.Marshal(value)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *Service) ReleaseOptions(ctx context.Context, result systemupgrade.Result, main Inspection, bundle *Inspection, n store.Node, secure bool) (ReleaseNodeOption, error) {
	out := ReleaseNodeOption{NodeID: n.ID, Name: n.Name, Registration: n.Registration, Plugins: []ReleasePluginOption{}}
	for _, component := range result.NodeComponents {
		if component.Kind == "plugin" {
			out.Plugins = append(out.Plugins, ReleasePluginOption{ID: component.ID, Version: component.Version})
		}
	}
	disable := func(reason string) {
		for i := range out.Plugins {
			out.Plugins[i].Eligible, out.Plugins[i].Default, out.Plugins[i].Reason = false, false, reason
		}
	}
	if n.Maintenance {
		disable("节点已维护下线")
		return out, nil
	}
	busy, err := s.db.HasActiveNodeUpgrade(n.ID)
	if err != nil {
		return out, err
	}
	if busy {
		disable("节点有未结束或待核查的安装或升级批次")
		return out, nil
	}
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	err = s.access(call, n.ID, func(current store.Node, c *agentclient.Client) error {
		out.Name, out.Registration = current.Name, current.Registration
		if c.Plugins == nil || c.Packages == nil || c.Tasks == nil {
			disable("节点未提供包维护或任务查询接口")
			return nil
		}
		inv, err := c.Plugins.ListPlugins(call, &emptypb.Empty{})
		if err != nil || inv.GetNodeTarget() == nil {
			disable("无法核实节点平台与当前插件清单")
			return nil
		}
		out.OS, out.Arch, out.AgentVersion = inv.GetNodeTarget().GetOs(), inv.GetNodeTarget().GetArch(), inv.GetAgentVersion()
		p, policyErr := c.Packages.GetPolicy(call, &emptypb.Empty{})
		_, transportReason := uploadTransport(current, secure)
		for j := range out.Plugins {
			item := &out.Plugins[j]
			old := findInstalled(inv, item.ID)
			item.CurrentVersion = old.GetMetadata().GetVersion()
			item.Baseline = ReleasePluginBaseline{ID: item.ID, Version: item.CurrentVersion, Digest: old.GetPackageDigest(), CandidateDigest: result.PluginBuildSHA256(item.ID)}
			var t TargetOption
			t.OS, t.Arch, t.AgentVersion = out.OS, out.Arch, out.AgentVersion
			inspection, component := main, item.ID
			file := main.TargetOS == "linux" && item.ID == filePluginID
			switch {
			case out.OS != main.TargetOS || out.Arch != main.TargetArch:
				item.Reason = "发行包与节点操作系统或架构不匹配"
			case transportReason != "":
				item.Reason = transportReason
			case policyErr != nil || p == nil:
				item.Reason = "无法读取节点包维护策略"
			case file && bundle == nil:
				item.Reason = "此发行包未包含 Linux 文件组件组合；请用本机安装入口或独立组合包更新"
			default:
				if file {
					inspection, component = *bundle, FileBundleID
				}
				if inspection.SignatureStatus != "verified" {
					item.Reason = "完整发行包的节点归档未通过受信发行公钥验证"
				} else if err := validateInspection(inspection, component); err != nil {
					item.Reason = err.Error()
				} else if _, reason := s.panelPolicy(call, inspection.SignatureStatus, inspection.SigningKeyID, component); reason != "" {
					item.Reason = reason
				} else {
					item.Reason = s.inventoryPolicy(inv, p, inspection, component, &t)
				}
			}
			if item.Reason != "" {
				continue
			}
			item.Eligible, item.Operation, item.UpdateNotice = true, t.Operation, t.UpdateNotice
			preflightKnown := knownReleaseCompatibility(result.Requirements(item.ID), inv, old)
			item.Default = defaultReleasePlugin(*item, preflightKnown)
			if !preflightKnown {
				item.Reason = "无法确认版本或依赖兼容性，未默认选择；节点准备时会再次校验"
			}
			item.Snapshot = SnapshotHash([]any{result.ArchiveSHA256, current.ID, current.Registration, out.AgentVersion, item.Baseline, item.Operation})
		}
		return nil
	})
	if ctx.Err() != nil {
		return out, ctx.Err()
	}
	if err != nil {
		disable(accessReason(err))
	}
	return out, nil
}

func defaultReleasePlugin(item ReleasePluginOption, preflightKnown bool) bool {
	return item.Eligible && preflightKnown && item.Operation == operationUpgrade && isDigest(item.Baseline.Digest) &&
		isDigest(item.Baseline.CandidateDigest) && item.Baseline.Digest != item.Baseline.CandidateDigest && NewerReleaseVersion(item.Version, item.CurrentVersion)
}

func findInstalled(inv *agentv1.PluginInventory, id string) *agentv1.InstalledPlugin {
	for _, plugin := range inv.GetInstalled() {
		if plugin.GetMetadata().GetPluginId() == id {
			return plugin
		}
	}
	return nil
}

// 发行目录当前声明下界；不推断更复杂的 Rust semver 条件，留给节点终验。
func knownReleaseCompatibility(req systemupgrade.PluginRequirements, inv *agentv1.PluginInventory, current *agentv1.InstalledPlugin) bool {
	if req.IPCMajor == 0 || current != nil && current.GetMetadata().GetIpcMajor() != req.IPCMajor || !knownMeets(inv.GetAgentVersion(), req.Agent) {
		return false
	}
	for id, required := range req.Plugins {
		p := findInstalled(inv, id)
		if p == nil || p.GetUninstallPending() || !knownMeets(p.GetMetadata().GetVersion(), required) {
			return false
		}
	}
	return true
}

func knownMeets(version string, requirement *string) bool {
	if requirement == nil {
		return true
	}
	min, ok := strings.CutPrefix(*requirement, ">=")
	return ok && IsKnownReleaseVersion(min) && IsKnownReleaseVersion(version) &&
		(semver.Prerelease("v"+version) == "" || version == min) && semver.Compare("v"+version, "v"+min) >= 0
}

func ReleaseChildID(id, kind, node string) string {
	return "release-" + SnapshotHash([]string{id, kind, node})[:32]
}

func ReleaseUploadDeadline() time.Time { return time.Now().Add(unsubmittedWindow) }

func BuildReleaseChild(id, kind, inspectionID string, i Inspection, n ReleaseNodeOption, chosen []ReleasePluginOption, now time.Time) store.ReleaseChild {
	b := store.NodeUpgradeBatch{ID: ReleaseChildID(id, kind, n.NodeID), InspectionID: inspectionID,
		ArchiveSHA256: i.ArchiveSha256, Size: i.Size, TargetOS: i.TargetOS, TargetArch: i.TargetArch,
		SignatureStatus: i.SignatureStatus, SigningKeyID: i.SigningKeyID, CreatedAt: now}
	base := ReleaseBaseline{Registration: n.Registration, AgentVersion: n.AgentVersion}
	ids, install := []string{}, []string{}
	for _, item := range chosen {
		ids = append(ids, item.ID)
		base.Plugins = append(base.Plugins, item.Baseline)
		if item.Operation == operationInstall {
			install = append(install, item.ID)
		}
	}
	slices.Sort(ids)
	slices.Sort(install)
	b.PluginID = strings.Join(ids, "+")
	if kind == "fileComponents" {
		b.PluginID = FileBundleID
	}
	data, _ := json.Marshal(base)
	b.Baseline = string(data)
	out := store.ReleaseChild{Batch: b, NodeID: n.NodeID}
	if len(ids) == 1 {
		out.Install = len(install) == 1
	} else {
		out.InstallPlugins = install
	}
	return out
}

func (s *Service) releaseSession(ctx context.Context, b store.NodeUpgradeBatch) error {
	if b.ReleaseID == "" {
		return nil
	}
	if b.ReleaseSession == "" || store.IsInstanceAPIKeyID(b.ReleaseSession) {
		return store.ErrSessionNotFound
	}
	return s.db.CheckInstanceSession(ctx, b.ReleaseSession, b.OwnerID)
}

func readReleaseBaseline(b store.NodeUpgradeBatch) (ReleaseBaseline, bool) {
	var base ReleaseBaseline
	err := json.Unmarshal([]byte(b.Baseline), &base)
	return base, err == nil && base.Registration != "" && len(base.Plugins) > 0
}

func releaseBaselineReason(ctx context.Context, c *agentclient.Client, b store.NodeUpgradeBatch, registration string) (string, error) {
	if b.ReleaseID == "" {
		return "", nil
	}
	base, ok := readReleaseBaseline(b)
	if !ok || base.Registration != registration {
		return "原确认的节点登记已变化，未派发升级", nil
	}
	if c.Plugins == nil {
		return "节点不再提供插件清单，未派发升级", nil
	}
	inv, err := c.Plugins.ListPlugins(ctx, &emptypb.Empty{})
	if err != nil {
		return "", err
	}
	if inv.GetAgentVersion() != base.AgentVersion || inv.GetNodeTarget().GetOs() != b.TargetOS || inv.GetNodeTarget().GetArch() != b.TargetArch {
		return "节点的平台或 Agent 版本已变化，未派发升级", nil
	}
	for _, plugin := range base.Plugins {
		old := findInstalled(inv, plugin.ID)
		if old.GetMetadata().GetVersion() != plugin.Version || old.GetPackageDigest() != plugin.Digest || old.GetUninstallPending() || (old == nil) != (plugin.Digest == "") {
			return "所选插件的版本或构建与原确认不符，未派发升级", nil
		}
	}
	return "", nil
}
