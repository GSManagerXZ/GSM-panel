package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
)

func TestSubmitReleaseUpgradeBindsOuterAndSignedInner(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	ctx := t.Context()
	f.app.Nodes = nodes.New(f.app.Store)
	f.app.PluginSigning = systemupgrade.NewPluginSigning(f.app.Store, fixtureReleasePublic, "")
	fake := &signingRouteAgent{os: "windows", trustedKey: f.app.PluginSigning.TrustedKeyID()}
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		n, err := f.app.Store.Node(ctx, id)
		if err != nil {
			return err
		}
		return run(n, &agentclient.Client{Plugins: fake, Packages: fake, Tasks: fake})
	}, f.app.PluginSigning, f.app.Deployment)
	if err := f.app.Store.AddNode(ctx, store.Node{ID: "node-windows", Name: "Windows 节点", Endpoint: "https://node.test"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	inspection, file, err := f.app.SystemUpgrade.NewArchive()
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.app.SystemUpgrade.Create(inspection, f.admin.ID); err != nil {
		t.Fatal(err)
	}
	outerSHA := strings.Repeat("a", 64)
	part := systemupgrade.ArchiveSlice{Offset: 30, Size: 60, SHA256: strings.Repeat("b", 64)}
	component := []systemupgrade.Component{{ID: "gsm-agent", Kind: "agent", Version: "0.8.0"}, {ID: "demo.echo", Kind: "plugin", Version: "1.0.0"}}
	if err := f.app.SystemUpgrade.Finish(inspection, "succeeded", "", "", &systemupgrade.Result{ArchiveSHA256: outerSHA, ArchiveSize: 200,
		TargetOS: "windows", TargetArch: "x86_64", ManifestVersion: 3, NodeComponents: component,
		NodeSignatureStatus: "verified", NodeSigningKeyID: fake.trustedKey, Panel: &systemupgrade.Panel{Version: "0.1.9"},
		Distribution: &systemupgrade.Distribution{Main: part}}); err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/system-upgrade/inspections/" + inspection
	var opts releaseOptions
	w := f.get(t, base+"/release-options", f.adminSession, http.StatusOK)
	if err := json.Unmarshal(w.Body.Bytes(), &opts); err != nil || len(opts.Nodes) != 1 || len(opts.Nodes[0].Plugins) != 1 ||
		!opts.Nodes[0].Plugins[0].Eligible || opts.Nodes[0].Plugins[0].Default || opts.Nodes[0].Plugins[0].Operation != "install" || opts.Main != part {
		t.Fatalf("只可手动选择的新增插件或内包信息不正确：%s %v", w.Body, err)
	}
	const id = "7223723df0a54821b0a93d82b90c9fa0"
	request := func(session, hash, snapshot, origin string, want int) {
		t.Helper()
		body, err := json.Marshal(releaseConfirmation{ConfirmationID: id, ArchiveSHA256: hash, Nodes: []releaseNodeSelection{{"node-windows", []releaseChoice{{"demo.echo", snapshot}}}}})
		if err != nil {
			t.Fatal(err)
		}
		req := systemUpgradeRequest(http.MethodPost, session, "application/json", strings.NewReader(string(body)))
		req.URL.Path = base + "/release"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		out := systemUpgradeServe(f, req)
		if out.Code != want {
			t.Fatalf("确认状态：期望 %d，实际 %d %s", want, out.Code, out.Body)
		}
	}
	snapshot := opts.Nodes[0].Plugins[0].Snapshot
	request(f.adminSession, outerSHA, snapshot, "http://other.test", http.StatusForbidden)
	request(f.userSession, outerSHA, snapshot, "", http.StatusForbidden)
	request(f.adminSession, part.SHA256, snapshot, "", http.StatusBadRequest)
	request(f.adminSession, outerSHA, strings.Repeat("e", 64), "", http.StatusConflict)
	request(f.adminSession, outerSHA, snapshot, "", http.StatusAccepted)
	request(f.adminSession, outerSHA, snapshot, "", http.StatusAccepted)
	rows, err := f.app.Store.ReleaseChildren(ctx, id)
	if err != nil || len(rows) != 1 || rows[0].Batch.ArchiveSHA256 != part.SHA256 || rows[0].Batch.Size != part.Size || !rows[0].Target.Install {
		t.Fatal("节点回执须绑定签名内包的准确字节和原安装意图", rows, err)
	}
	readTask := func() store.Task {
		t.Helper()
		tasks, err := f.app.Store.ListTasks(ctx, f.admin.ID, 0, 10)
		if err != nil || len(tasks) != 1 || tasks[0].Type != "release-upgrade.apply" {
			t.Fatalf("未找到唯一的完整包任务卡：%v %v", tasks, err)
		}
		return tasks[0]
	}
	initial := readTask()
	if initial.Message != releaseAwaitingBrowser {
		t.Fatalf("待领票说明不符：%s", initial.Message)
	}
	target := rows[0].Target
	target.Status, target.UploadID = "uploading", strings.Repeat("d", 32)
	if ok, err := f.app.Store.SaveNodeUpgradeTarget(ctx, target); err != nil || !ok {
		t.Fatal("无法保存已签票、未核对归档的夹具", ok, err)
	}
	response := f.get(t, "/api/v1/system-upgrade/releases/"+id, f.adminSession, http.StatusOK)
	var receipt releaseReceipt
	if err := json.Unmarshal(response.Body.Bytes(), &receipt); err != nil || receipt.Status != "pending" || !strings.Contains(receipt.Message, "尚未核实完整归档") || !strings.Contains(receipt.Message, "不要重传") {
		t.Fatalf("原回执须显示等待上传核对，不得误报应用：%s (%v)", response.Body, err)
	}
	if task := readTask(); task.Message != initial.Message {
		t.Fatal("GET 原回执不得改任务卡", task)
	}
	f.app.ReconcileReleaseUpgrades(ctx)
	if task := readTask(); task.ID != initial.ID || task.Status != "running" || task.Progress != 20 || task.Message != receipt.Message {
		t.Fatal("原任务卡未同步上传阶段，或把未封存的上传当作进展", task)
	}
}

func TestReleaseNeverHandsOffPanelOnPartialOrUnknownNodeResult(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	ctx := t.Context()
	const id = "cf071de66ec648b782192a351c0c4911"
	part := systemupgrade.ArchiveSlice{Offset: 100, Size: 150, SHA256: strings.Repeat("a", 64)}
	plan := releasePlan{InspectionID: strings.Repeat("b", 32), ArchiveSHA256: strings.Repeat("c", 64), Size: 400,
		Main: part, Panel: &releasePanelPlan{Version: "0.1.9"}}
	nodes := []string{"node-a", "node-b"}
	for _, node := range nodes {
		if err := f.app.Store.AddNode(ctx, store.Node{ID: node, Name: node}, time.Now()); err != nil {
			t.Fatal(err)
		}
		plan.Steps = append(plan.Steps, releaseStepPlan{Kind: "plugins", Name: node, ComponentIDs: []string{"demo.echo"},
			Child: store.ReleaseChild{NodeID: node, Batch: store.NodeUpgradeBatch{ID: nodeupgrade.ReleaseChildID(id, "plugins", node),
				InspectionID: plan.InspectionID, ArchiveSHA256: part.SHA256, Size: part.Size, TargetOS: "windows", TargetArch: "x86_64", PluginID: "demo.echo", SignatureStatus: "verified", CreatedAt: time.Now()}}})
	}
	encoded, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	session, err := f.app.Store.InstanceSessionID(ctx, f.adminSession, f.admin.ID)
	if err != nil {
		t.Fatal(err)
	}
	r := store.ReleaseUpgrade{ID: id, OwnerID: f.admin.ID, Username: f.admin.Username, Session: session, Phase: "plugins", PanelSelected: true,
		Payload: encoded, CreatedAtNS: time.Now().UnixNano()}
	if err := f.app.Store.InsertReleaseUpgrade(ctx, r, nodes, plan.children("plugins"), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	get := "/api/v1/system-upgrade/releases/" + id
	assertStatus := func(status, first, second, panel string) {
		t.Helper()
		resp := f.get(t, get, f.adminSession, http.StatusOK)
		var out releaseReceipt
		if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil || out.Status != status || len(out.Steps) != 2 || out.Steps[0].Status != first || out.Steps[1].Status != second || out.Panel == nil || out.Panel.Status != panel {
			t.Fatalf("原号回执不符：%s %v", resp.Body, err)
		}
		if strings.Contains(resp.Body.String(), session) {
			t.Fatal("回执暴露原浏览器会话行号")
		}
		if _, err := f.app.Store.PendingPanelUpgrade(ctx); !errors.Is(err, sql.ErrNoRows) {
			t.Fatal("不可提前交接面板", err)
		}
	}
	setStatus := func(node, status string) {
		t.Helper()
		row, ok, err := f.app.Store.NodeUpgradeTargetRow(ctx, nodeupgrade.ReleaseChildID(id, "plugins", node), node)
		if err != nil || !ok {
			t.Fatal(row, ok, err)
		}
		target := row.Target
		target.Status = status
		if ok, err := f.app.Store.SaveNodeUpgradeTarget(ctx, target); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	assertStatus("pending", "pending", "pending", "waiting")
	entries, err := f.app.Audit.List(ctx, f.admin.ID, 0, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("仅查询原编号不记业务审计：%v %v", entries, err)
	}
	setStatus("node-a", "updated")
	setStatus("node-b", "needsReview")
	f.app.ReconcileReleaseUpgrades(ctx)
	assertStatus("needsReview", "updated", "needsReview", "waiting")
	setStatus("node-b", "rolledBack")
	for range 3 {
		f.app.ReconcileReleaseUpgrades(ctx)
	}
	assertStatus("failed", "updated", "rolledBack", "notSubmitted")
	entries, err = f.app.Audit.List(ctx, f.admin.ID, 0, 10)
	if err != nil || len(entries) != 2 || entries[0].Operation != "finishReleaseUpgrade" || entries[1].Operation != "submitReleaseUpgrade" {
		t.Fatalf("仅需一次确认和一次真实终态：%v %v", entries, err)
	}
	f.get(t, get, f.userSession, http.StatusForbidden)
}

func TestReleasePluginSuccessUnlocksOnlyOriginalFileStage(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	ctx := t.Context()
	const id, node = "ff18417b941a46d9bb3d201620005d48", "linux-node"
	if err := f.app.Store.AddNode(ctx, store.Node{ID: node, Name: "Linux 节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	main := systemupgrade.ArchiveSlice{Offset: 100, Size: 150, SHA256: strings.Repeat("a", 64)}
	files := systemupgrade.ArchiveSlice{Offset: 300, Size: 90, SHA256: strings.Repeat("b", 64)}
	plan := releasePlan{InspectionID: strings.Repeat("c", 32), ArchiveSHA256: strings.Repeat("d", 64), Size: 400,
		Main: main, Files: &files, Panel: &releasePanelPlan{Version: "0.1.9"}}
	now := time.Now()
	for _, p := range []struct {
		kind, plugin string
		part         systemupgrade.ArchiveSlice
		ids          []string
	}{
		{"plugins", "demo.echo", main, []string{"demo.echo"}},
		{"fileComponents", nodeupgrade.FileBundleID, files, []string{"file.manager", "gsm-file-executor"}},
	} {
		plan.Steps = append(plan.Steps, releaseStepPlan{Kind: p.kind, Name: "Linux 节点", ComponentIDs: p.ids,
			Child: store.ReleaseChild{NodeID: node, Batch: store.NodeUpgradeBatch{ID: nodeupgrade.ReleaseChildID(id, p.kind, node),
				InspectionID: plan.InspectionID, ArchiveSHA256: p.part.SHA256, Size: p.part.Size, TargetOS: "linux", TargetArch: "x86_64",
				PluginID: p.plugin, SignatureStatus: "verified", CreatedAt: now}}})
	}
	data, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	session, err := f.app.Store.InstanceSessionID(ctx, f.adminSession, f.admin.ID)
	if err != nil {
		t.Fatal(err)
	}
	r := store.ReleaseUpgrade{ID: id, OwnerID: f.admin.ID, Username: f.admin.Username, Session: session, Phase: "plugins", PanelSelected: true,
		Payload: data, CreatedAtNS: now.UnixNano()}
	if err := f.app.Store.InsertReleaseUpgrade(ctx, r, []string{node}, plan.children("plugins"), now.Add(10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	get := func(kind string, want bool) store.NodeUpgradeRow {
		t.Helper()
		row, ok, err := f.app.Store.NodeUpgradeTargetRow(ctx, nodeupgrade.ReleaseChildID(id, kind, node), node)
		if err != nil || ok != want {
			t.Fatalf("%s 原子批次存在=%t 期望 %t：%v", kind, ok, want, err)
		}
		return row
	}
	complete := func(row store.NodeUpgradeRow) {
		t.Helper()
		row.Target.Status = "alreadyCurrent"
		if ok, err := f.app.Store.SaveNodeUpgradeTarget(ctx, row.Target); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	f.app.ReconcileReleaseUpgrades(ctx)
	get("fileComponents", false)
	complete(get("plugins", true))
	f.app.ReconcileReleaseUpgrades(ctx)
	f.app.ReconcileReleaseUpgrades(ctx)
	combo := get("fileComponents", true)
	if combo.Batch.ArchiveSHA256 != files.SHA256 || combo.Batch.Size != files.Size || combo.Target.Status != "pending" {
		t.Fatal("第二阶段须等待原签名组合", combo)
	}
	if row, err := f.app.Store.ReleaseUpgrade(ctx, id, f.admin.ID); err != nil || row.Phase != "files" {
		t.Fatal(row, err)
	}
	complete(combo)
	f.app.ReconcileReleaseUpgrades(ctx)
	if row, err := f.app.Store.ReleaseUpgrade(ctx, id, f.admin.ID); err != nil || row.Phase != "panelReady" {
		t.Fatal(row, err)
	}
	if rows, err := f.app.Store.ReleaseChildren(ctx, id); err != nil || len(rows) != 2 {
		t.Fatal("重复对账不能多建子项", rows, err)
	}
}
