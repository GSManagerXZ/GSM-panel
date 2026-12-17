package nodeupgrade

import (
	"encoding/json"
	"strings"
	"testing"

	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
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
