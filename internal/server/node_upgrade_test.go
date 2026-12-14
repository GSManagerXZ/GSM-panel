package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/emptypb"
)

type signingRouteAgent struct {
	pb.PluginManagementServiceClient
	pb.PackageServiceClient
	pb.TaskServiceClient
	os, trustedKey, digest string
}

func (a *signingRouteAgent) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PluginInventory, error) {
	out := &pb.PluginInventory{NodeTarget: &pb.PluginTarget{Os: a.os, Arch: "x86_64"}}
	if a.os == "linux" {
		out.Installed = []*pb.InstalledPlugin{{Metadata: &pb.PluginMetadata{PluginId: "file.manager"}, PackageDigest: a.digest}}
	}
	return out, nil
}

func (a *signingRouteAgent) GetPolicy(context.Context, *emptypb.Empty, ...grpc.CallOption) (*pb.PackagePolicy, error) {
	return &pb.PackagePolicy{MaxArchiveBytes: 100, TrustedFileBundleSha256: []string{a.digest}, PluginSigning: &pb.PluginSigningPolicy{Version: 1, TrustedKeyId: a.trustedKey}}, nil
}

func TestNodePluginUpgradeRoutesBindInspectedComponent(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	f.app.Nodes = nodes.New(f.app.Store)
	f.app.PluginSigning = systemupgrade.NewPluginSigning(f.app.Store, fixtureReleasePublic, "")
	const plugin = "file.manager"
	digest := strings.Repeat("e", 64)
	fake := &signingRouteAgent{trustedKey: f.app.PluginSigning.TrustedKeyID(), digest: digest}
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		n, err := f.app.Store.Node(ctx, id)
		if err != nil {
			return err
		}
		return run(n, &agentclient.Client{Plugins: fake, Packages: fake, Tasks: fake})
	}, f.app.PluginSigning, f.app.Deployment)
	if err := f.app.Store.AddNode(t.Context(), store.Node{ID: "node-fixture", Name: "测试节点", Endpoint: "https://node.test", Token: "fixture-token"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		id, os, choice string
		rejected       bool
	}{
		{"linux-single", "linux", plugin, true},
		{"linux-combo", "linux", nodeupgrade.FileBundleID, false},
		{"windows", "windows", plugin, false},
	} {
		id, file, err := f.app.SystemUpgrade.NewArchive()
		if err != nil {
			t.Fatal(err)
		}
		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.app.SystemUpgrade.Create(id, f.admin.ID); err != nil {
			t.Fatal(err)
		}
		var auxiliary []systemupgrade.Component
		if tc.os == "linux" {
			auxiliary = []systemupgrade.Component{{ID: "gsm-file-executor", Kind: "fileExecutor"}}
		}
		fake.os = tc.os
		result := &systemupgrade.Result{ArchiveSHA256: digest, ArchiveSize: 42, TargetOS: tc.os, TargetArch: "x86_64", ManifestVersion: 2, NodeComponents: []systemupgrade.Component{{ID: plugin, Kind: "plugin"}}, AuxiliaryComponents: auxiliary,
			NodeSignatureStatus: "verified", NodeSigningKeyID: fake.trustedKey}
		if err := f.app.SystemUpgrade.Finish(id, "succeeded", "", "", result); err != nil {
			t.Fatal(err)
		}
		base := "/api/v1/system-upgrade/inspections/" + id
		path := base + "/node-targets?componentId=" + url.QueryEscape(tc.choice)
		if err := f.app.Store.SetNodeMaintenance(t.Context(), "node-fixture", true); err != nil {
			t.Fatal(err)
		}
		options := systemUpgradeServe(f, downloadRequest(path, f.adminSession))
		if tc.rejected {
			if options.Code != http.StatusBadRequest || !strings.Contains(options.Body.String(), "组合更新") {
				t.Fatalf("执行器包查询选点：%d %s", options.Code, options.Body)
			}
		} else {
			var out nodeupgrade.TargetOptions
			if options.Code != http.StatusOK || json.Unmarshal(options.Body.Bytes(), &out) != nil || out.ComponentID != tc.choice || len(out.Targets) != 1 || out.Targets[0].Eligible {
				t.Fatalf("独立插件包查询选点：%d %s", options.Code, options.Body)
			}
		}
		if err := f.app.Store.SetNodeMaintenance(t.Context(), "node-fixture", false); err != nil {
			t.Fatal(err)
		}
		install, operation := "", ""
		if tc.os == "windows" {
			install, operation = `,"installNodeIds":["node-fixture"]`, "install"
		}
		body := `{"confirmationId":"route-confirmation-` + tc.id + `","archiveSha256":"` + digest + `","componentId":"` + tc.choice + `","nodeIds":["node-fixture"]` + install + `}`
		req := systemUpgradeRequest(http.MethodPost, f.adminSession, "application/json", strings.NewReader(body))
		req.URL.Path = base + "/node-applications"
		got := systemUpgradeServe(f, req)
		if tc.rejected {
			if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "组合更新") {
				t.Fatalf("执行器包确认：%d %s", got.Code, got.Body)
			}
			continue
		}
		var batch nodeupgrade.Batch
		if got.Code != http.StatusAccepted || json.Unmarshal(got.Body.Bytes(), &batch) != nil || batch.ComponentID != tc.choice || len(batch.Targets) != 1 || batch.Targets[0].Status != "pending" || batch.Targets[0].Operation != operation {
			t.Fatalf("组件包确认：%d %s", got.Code, got.Body)
		}
		rows, err := f.app.Store.NodeUpgradeBatches(t.Context(), f.admin.ID, batch.ID)
		if err != nil || len(rows) != 1 {
			t.Fatal(rows, err)
		}
		target := rows[0].Target
		target.Status = "notSubmitted"
		if ok, err := f.app.Store.SaveNodeUpgradeTarget(t.Context(), target); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
}

func TestOriginalInstanceFilesArchives(t *testing.T) {
	base := os.Getenv("GSM_INSTANCE_FILES_RELEASE_DIR")
	if base == "" {
		t.Skip("未指定本次原始文件组件归档目录")
	}
	for _, tc := range []struct {
		os, file, digest string
		combo            bool
	}{
		{"windows", "gsm-agent-windows-x86_64.zip", "9c024e7c54c25e0f72264b08c689611afe5fa5309c10aea237b985384ec5c7c8", false},
		{"linux", "gsm-agent-linux-x86_64.tar.gz", "e8e44589ac1efda4546d48058ee9c5ddcabe0f55b8098d3fd1fd74cccc31e224", true},
	} {
		t.Run(tc.os, func(t *testing.T) {
			file, err := os.Open(filepath.Join(base, tc.os, tc.file))
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			result, err := systemupgrade.Analyze(t.Context(), file, info.Size(), systemupgrade.Target{})
			if err != nil {
				t.Fatal(err)
			}
			got := nodeInspection(systemupgrade.Inspection{Result: &result})
			if got.ArchiveSha256 != tc.digest || got.TargetOS != tc.os || got.TargetArch != "x86_64" || got.HasAgent ||
				got.HasFileExecutor != tc.combo || got.HasFileBundle != tc.combo || len(got.PluginIDs) != 1 || got.PluginIDs[0] != "file.manager" {
				t.Fatalf("原始归档分类不一致：%+v", got)
			}
		})
	}
}
