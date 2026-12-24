package nodeupgrade

import (
	"encoding/json"
	"strings"
	"testing"

	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/protobuf/types/known/structpb"
)

func TestReleaseStrictVersionDefaults(t *testing.T) {
	for _, tt := range []struct {
		next, current string
		want          bool
	}{
		{"1.10.0", "1.9.9", true}, {"2.0.0", "2.0.0-rc.2", true}, {"1.2.3+002", "1.2.3+001", false},
		{"0.9.9", "1.0.0", false}, {"2.1.0", "2.1", false}, {"2.1.0", "未知", false}, {"2.1.0", "2.1.00", false},
		{"2.1.1", "2.1.0-rc.01", false}, {"1.0.0-rc.11", "1.0.0-rc.2", true},
	} {
		if got := NewerReleaseVersion(tt.next, tt.current); got != tt.want {
			t.Errorf("%s > %s = %t", tt.next, tt.current, got)
		}
	}
}

func TestReleaseDefaultUsesEachNodesActualPlugin(t *testing.T) {
	for _, tc := range []struct {
		name, current, operation   string
		canPrepare, eligible, want bool
	}{
		{"较低版本已安装", "0.2.8", operationUpgrade, true, true, true},
		{"另一节点同版本不同构建", "0.2.9+local", operationUpgrade, true, true, false},
		{"另一节点更新", "0.3.0", operationUpgrade, true, true, false},
		{"未安装但可手动选", "", operationInstall, true, true, false},
		{"较低但未核实依赖", "0.2.8", operationUpgrade, false, true, false},
		{"较低但此平台不可选", "0.2.8", operationUpgrade, true, false, false},
	} {
		item := ReleasePluginOption{Version: "0.2.9", CurrentVersion: tc.current, Operation: tc.operation, Eligible: tc.eligible,
			Baseline: ReleasePluginBaseline{Digest: strings.Repeat("a", 64), CandidateDigest: strings.Repeat("b", 64)}}
		if got := defaultReleasePlugin(item, tc.canPrepare); got != tc.want {
			t.Errorf("%s：%t", tc.name, got)
		}
	}
}

func TestReleaseTrustedFullPreviewOnlyAppliesSelectedPlugin(t *testing.T) {
	digest := strings.Repeat("b", 64)
	i := Inspection{ArchiveSha256: digest, Size: 300, TargetOS: "linux", TargetArch: "x86_64", HasAgent: true, HasFileExecutor: true,
		PluginIDs: []string{"demo.echo", filePluginID}, SignatureStatus: "verified"}
	if validateInspection(i, "demo.echo") == nil {
		t.Fatal("旧混合包路径不得更新普通插件")
	}
	i.FullPlugins = true
	if err := validateInspection(i, "demo.echo"); err != nil {
		t.Fatal(err)
	}
	if validateInspection(i, filePluginID) == nil || validateInspection(i, FileBundleID) == nil {
		t.Fatal("Linux 文件插件不得绕过组合")
	}
	base, err := json.Marshal(ReleaseBaseline{Registration: "registration", AgentVersion: "1.0.0", Plugins: []ReleasePluginBaseline{{ID: "demo.echo", Version: "0.2.0", Digest: digest}}})
	if err != nil {
		t.Fatal(err)
	}
	b := store.NodeUpgradeBatch{ReleaseID: "release", Baseline: string(base), PluginID: "demo.echo", SignatureStatus: "verified", SigningKeyID: digest, ArchiveSHA256: digest}
	n := store.NodeUpgradeTarget{UploadID: "upload"}
	rows := []any{map[string]any{"id": agentComponentID, "kind": "agent"}, map[string]any{"id": fileExecutorID, "kind": "fileExecutor"},
		map[string]any{"id": "demo.echo", "kind": "plugin", "selectable": true, "currentVersion": "0.2.0", "currentDigest": digest}}
	preview := func() *agentv1.TaskStatus {
		status, err := structpb.NewStruct(map[string]any{"uploadId": n.UploadID, "archiveSha256": digest, "signatureStatus": "verified", "publisherKeyId": digest, "components": rows})
		if err != nil {
			t.Fatal(err)
		}
		return &agentv1.TaskStatus{Output: status}
	}
	if !validPreview(preview(), b, n) {
		t.Fatal("可信完整包应能仅更新普通插件")
	}
	legacy := b
	legacy.ReleaseID = ""
	if validPreview(preview(), legacy, n) {
		t.Fatal("旧插件单包路径不得接受混合组件回执")
	}
	rows[2].(map[string]any)["currentDigest"] = strings.Repeat("a", 64)
	if validPreview(preview(), b, n) {
		t.Fatal("不能在原确认的插件构建变化后应用")
	}
}

func TestContainerTargetsFollowEachNodesVerifiedPolicy(t *testing.T) {
	f := setup(t)
	const plugin = "demo.echo"
	a, b := f.nodes["A"], f.nodes["B"]
	a.policy.ContainerManaged = true
	a.policy.SupportsAgentUpdate = false
	a.policy.PluginSigning.CoreUpdateSupported = false
	a.pluginID, b.pluginID = plugin, plugin
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil || len(nodes) != 2 || nodes[0].ID != "A" || nodes[1].ID != "B" {
		t.Fatal(nodes, err)
	}
	got, err := f.s.Targets(f.ctx, inspection(), nodes, false, agentComponentID)
	if err != nil || got.Targets[0].Eligible || !strings.Contains(got.Targets[0].Reason, "随镜像更新") || !got.Targets[1].Eligible {
		t.Fatal(got, err)
	}
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{plugin}
	for _, selected := range [][]store.Node{nodes[:1], nodes} {
		got, err := f.s.Targets(f.ctx, i, selected, false, plugin)
		if err != nil || !got.Targets[0].Eligible || !strings.Contains(got.Targets[0].UpdateNotice, "换用不同镜像") {
			t.Fatal(got, err)
		}
		if len(got.Targets) == 2 && (!got.Targets[1].Eligible || got.Targets[1].UpdateNotice != "") {
			t.Fatal("同平台宿主节点不能套用容器更新提示", got)
		}
	}
	for _, component := range []string{filePluginID, plugin + "+" + filePluginID} {
		if reason := nodePolicyReason(a.policy, testReleaseID, "verified", component); !strings.Contains(reason, "成对更新") {
			t.Fatal(reason)
		}
	}
	if reason := nodePolicyReason(b.policy, testReleaseID, "verified", filePluginID); reason != "" {
		t.Fatal("旧宿主不受容器策略影响", reason)
	}
	a.pluginID, b.pluginID = filePluginID, filePluginID
	b.policy.TrustedFileBundleSha256 = []string{hash}
	i.HasFileExecutor, i.HasFileBundle, i.PluginIDs = true, true, []string{filePluginID}
	got, err = f.s.Targets(f.ctx, i, nodes, false, FileBundleID)
	if err != nil || got.Targets[0].Eligible || !strings.Contains(got.Targets[0].Reason, "随镜像成对更新") || !got.Targets[1].Eligible {
		t.Fatal(got, err)
	}
	for _, tc := range []struct {
		digest   string
		eligible bool
	}{
		{strings.Repeat("b", 64), false},
		{hash, true},
	} {
		a.policy.TrustedFileBundleSha256 = []string{tc.digest}
		for _, selected := range [][]store.Node{nodes[:1], nodes} {
			got, err := f.s.Targets(f.ctx, i, selected, false, FileBundleID)
			if err != nil || len(got.Targets) != len(selected) || got.Targets[0].Eligible != tc.eligible {
				t.Fatal(got, err)
			}
			if !tc.eligible && !strings.Contains(got.Targets[0].Reason, "整包摘要") {
				t.Fatal(got.Targets[0])
			}
			if len(got.Targets) == 2 && !got.Targets[1].Eligible {
				t.Fatal("容器节点的摘要不能影响另一台宿主节点", got.Targets[1])
			}
		}
	}
	result := systemupgrade.Result{NodeComponents: []systemupgrade.Component{{ID: plugin, Kind: "plugin"}}}
	main := inspection()
	main.FullPlugins, main.PluginIDs = true, []string{plugin}
	a.pluginID = plugin
	full, err := f.s.ReleaseOptions(f.ctx, result, main, nil, nodes[0], false)
	if err != nil || len(full.Plugins) != 1 || !full.Plugins[0].Eligible || !strings.Contains(full.Plugins[0].UpdateNotice, "换用不同镜像") {
		t.Fatal(full, err)
	}
	if history, err := f.log.List(f.ctx, 0, 0, 10); err != nil || len(history) != 0 {
		t.Fatal("只读目标预检不应产生业务审计", history, err)
	}
}
