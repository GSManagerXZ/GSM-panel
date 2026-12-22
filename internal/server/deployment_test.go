package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

func TestStandardPanelBlocksOnlineWritesWithoutDisablingRuntime(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	mode := systemupgrade.DeploymentStandard
	f.app.Deployment = func() systemupgrade.DeploymentMode { return mode }
	f.app.WebReady = true
	f.app.Nodes = nodes.New(f.app.Store)
	f.app.PluginSigning = systemupgrade.NewPluginSigning(f.app.Store, fixtureReleasePublic, "")
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, f.app.Nodes.Access, f.app.PluginSigning, f.app.Deployment)

	const base = "/api/v1/system-upgrade"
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
	if err := f.app.SystemUpgrade.Finish(id, "succeeded", "", "", &systemupgrade.Result{ApplyAvailable: true}); err != nil {
		t.Fatal(err)
	}
	inspection := base + "/inspections/" + id
	history := base + "/node-applications"
	f.get(t, history, f.adminSession, http.StatusOK)
	out := f.get(t, inspection, f.adminSession, http.StatusOK)
	var preview api.SystemUpgradeInspection
	if err := json.Unmarshal(out.Body.Bytes(), &preview); err != nil || preview.Result == nil || preview.Result.ApplyAvailable ||
		preview.Result.ApplyUnavailableReason == nil || *preview.Result.ApplyUnavailableReason != systemupgrade.OfflineOnlyMessage {
		t.Fatalf("旧预检仍可读但不可应用：%s %v", out.Body, err)
	}
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPost, inspection + "/apply", ""},
		{http.MethodPost, inspection + "/node-applications", ""},
		{http.MethodPost, history + "/original-batch/nodes/node-a/ticket", ""},
		{http.MethodPost, history + "/original-batch/nodes/node-a/uploaded", ""},
		{http.MethodPost, base + "/plugin-signing-policy/enable-challenge", ""},
		{http.MethodPut, base + "/plugin-signing-policy", `{"allowUnsigned":true,"challengeId":"unused"}`},
		{http.MethodPost, "/api/v1/nodes/node-a/plugins/demo.echo/actions", `{"action":"uninstall"}`},
	} {
		r := systemUpgradeRequest(tc.method, f.adminSession, "application/json", strings.NewReader(tc.body))
		r.URL.Path = tc.path
		out := systemUpgradeServe(f, r)
		if out.Code != http.StatusForbidden || !strings.Contains(out.Body.String(), "离线覆盖更新") {
			t.Errorf("%s %s 未按标准模式拦截：%d %s", tc.method, tc.path, out.Code, out.Body)
		}
	}

	for _, test := range []struct {
		mode systemupgrade.DeploymentMode
		code int
	}{
		{systemupgrade.DeploymentStandard, http.StatusForbidden},
		{systemupgrade.DeploymentUnavailable, http.StatusServiceUnavailable},
	} {
		mode = test.mode
		out = f.get(t, "/api/v1/status", f.userSession, http.StatusOK)
		var status api.StatusResponse
		if err := json.Unmarshal(out.Body.Bytes(), &status); err != nil || string(status.DeploymentMode) != string(mode) ||
			!status.Ready || status.Components.Federation.Status != api.FederationStatusStatusReady {
			t.Fatalf("部署模式不得影响面板或联邦的就绪状态：%s %v", out.Body, err)
		}
		reader := &observedReader{reader: strings.NewReader("不应读取的正文")}
		r := systemUpgradeRequest(http.MethodPost, f.adminSession, "multipart/form-data; boundary=test", reader)
		out = systemUpgradeServe(f, r)
		if out.Code != test.code || reader.didRead {
			t.Errorf("模式 %s 在读取正文前应拒绝：%d %s", mode, out.Code, out.Body)
		}
	}
	mode = systemupgrade.DeploymentStandard
	if _, _, err := f.app.Store.SetPluginSigningPolicy(t.Context(), f.admin.ID, f.adminSession, true, 0, f.app.PluginSigning.TrustedKeyID()); err != nil {
		t.Fatal(err)
	}
	out = f.get(t, base+"/plugin-signing-policy", f.adminSession, http.StatusOK)
	var policy systemupgrade.PluginPolicy
	if err := json.Unmarshal(out.Body.Bytes(), &policy); err != nil || !policy.AllowUnsigned || policy.CanEnableUnsigned || policy.DisabledReason != "offlineOnly" {
		t.Fatalf("保留已保存例外供管理员关闭：%s %v", out.Body, err)
	}
	r := systemUpgradeRequest(http.MethodPut, f.adminSession, "application/json", strings.NewReader(`{"allowUnsigned":false}`))
	r.URL.Path = base + "/plugin-signing-policy"
	if out = systemUpgradeServe(f, r); out.Code != http.StatusOK || !strings.Contains(out.Body.String(), `"allowUnsigned":false`) {
		t.Fatalf("标准模式仍可关闭旧例外：%d %s", out.Code, out.Body)
	}
	mode = systemupgrade.DeploymentPlugins
	r = systemUpgradeRequest(http.MethodPost, f.adminSession, "text/plain", nil)
	if out = systemUpgradeServe(f, r); out.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("普通模式仍走原上传校验：%d %s", out.Code, out.Body)
	}
}

func TestImageManagedPanelBlocksOnlyPanelBinaryApply(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	f.app.ImageManaged = true
	const base = "/api/v1/system-upgrade"
	id, file, err := f.app.SystemUpgrade.NewArchive()
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	if err = f.app.SystemUpgrade.Create(id, f.admin.ID); err != nil {
		t.Fatal(err)
	}
	result := systemupgrade.Result{ApplyAvailable: true, Panel: &systemupgrade.Panel{Compatible: true},
		Distribution: &systemupgrade.Distribution{}}
	if err = f.app.SystemUpgrade.Finish(id, "succeeded", "", "", &result); err != nil {
		t.Fatal(err)
	}
	inspection := base + "/inspections/" + id
	out := f.get(t, inspection, f.adminSession, http.StatusOK)
	var preview api.SystemUpgradeInspection
	if err = json.Unmarshal(out.Body.Bytes(), &preview); err != nil || preview.Result == nil || preview.Result.ApplyAvailable ||
		preview.Result.ApplyUnavailableReason == nil || *preview.Result.ApplyUnavailableReason != panelImageUpdateReason {
		t.Fatalf("单包预检应明确说明面板随镜像更新：%s %v", out.Body, err)
	}
	opts, err := f.app.releaseOptions(t.Context(), id, result, []releaseNodeSelection{})
	if err != nil || opts.Panel.Available || opts.Panel.Default || opts.Panel.Snapshot != "" || opts.Panel.Reason != panelImageUpdateReason {
		t.Fatalf("完整包不能选中面板本体：%+v %v", opts.Panel, err)
	}
	r := systemUpgradeRequest(http.MethodPost, f.adminSession, "application/json", nil)
	r.URL.Path = inspection + "/apply"
	if out = systemUpgradeServe(f, r); out.Code != http.StatusForbidden || !strings.Contains(out.Body.String(), strconv.Quote(panelImageUpdateReason)) {
		t.Fatalf("直接提交面板本体写入应被拒绝：%d %s", out.Code, out.Body)
	}
	// 上传预检仍可用于远程节点，必须经过原本的格式校验，而不是被整套离线锁拦截。
	r = systemUpgradeRequest(http.MethodPost, f.adminSession, "text/plain", nil)
	if out = systemUpgradeServe(f, r); out.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("容器模式不应禁用包预检：%d %s", out.Code, out.Body)
	}
}
