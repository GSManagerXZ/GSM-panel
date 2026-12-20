package nodeupgrade

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	v1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

var hash = strings.Repeat("a", 64)

const testReleasePub = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
const testReleaseID = "21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"
const secret = "1234567890abcdef1234567890abcdef"
const uploadID = "0123456789abcdef0123456789abcdef"

type fakeNode struct {
	v1.PluginManagementServiceClient
	v1.PackageServiceClient
	v1.TaskServiceClient
	now                                         func() time.Time
	host, pluginID, os                          string
	uploadBase                                  string
	secondPluginID                              string
	secondPluginInstalled                       bool
	fileBundle                                  bool
	pluginAbsent, uninstallPending, badDigest   bool
	policy                                      *v1.PackagePolicy
	onPolicy                                    func()
	unsigned                                    bool
	upload                                      *v1.PackageUpload
	prepare, apply                              *v1.TaskStatus
	losePrepare, loseApply, loseTicket, offline bool
	tickets, prepares, applies                  int
}

func (n *fakeNode) ListPlugins(context.Context, *emptypb.Empty, ...grpc.CallOption) (*v1.PluginInventory, error) {
	os := n.os
	if os == "" {
		os = "linux"
	}
	inv := &v1.PluginInventory{NodeTarget: &v1.PluginTarget{Os: os, Arch: "x86_64"}, AgentVersion: "4.0.0"}
	if n.pluginID != "" && !n.pluginAbsent {
		digest := hash
		if n.badDigest {
			digest = ""
		}
		inv.Installed = []*v1.InstalledPlugin{{Metadata: &v1.PluginMetadata{PluginId: n.pluginID}, PackageDigest: digest, UninstallPending: n.uninstallPending}}
	}
	if n.secondPluginInstalled {
		inv.Installed = append(inv.Installed, &v1.InstalledPlugin{Metadata: &v1.PluginMetadata{PluginId: n.secondPluginID}, PackageDigest: hash})
	}
	return inv, nil
}
func (n *fakeNode) GetPolicy(context.Context, *emptypb.Empty, ...grpc.CallOption) (*v1.PackagePolicy, error) {
	if n.onPolicy != nil {
		n.onPolicy()
	}
	return n.policy, nil
}
func (n *fakeNode) BeginUpload(_ context.Context, r *v1.BeginPackageUploadRequest, _ ...grpc.CallOption) (*v1.TransferAccess, error) {
	n.tickets++
	if r.GetSize() != 42 || r.GetArchiveSha256() != hash || r.GetRequestId() == "" {
		return nil, status.Error(codes.InvalidArgument, "无效测试请求")
	}
	if n.loseTicket {
		return nil, status.Error(codes.Unavailable, secret)
	}
	base := n.uploadBase
	if base == "" {
		base = "https://" + n.host + ":443"
	}
	return &v1.TransferAccess{TransferId: uploadID, HttpsUrl: base + "/gsm/package-upload/" + uploadID + "/" + secret, ExpiresAtUnixSeconds: n.now().Add(time.Minute).Unix()}, nil
}
func (n *fakeNode) GetUpload(context.Context, *v1.TransferQuery, ...grpc.CallOption) (*v1.PackageUpload, error) {
	return n.upload, nil
}
func (n *fakeNode) Prepare(_ context.Context, r *v1.PreparePackageRequest, _ ...grpc.CallOption) (*v1.TaskStatus, error) {
	n.prepares++
	if r.GetUploadId() != uploadID || r.GetRequestId() == "" {
		return nil, status.Error(codes.InvalidArgument, "无效测试请求")
	}
	componentID, kind := agentComponentID, "agent"
	if n.pluginID != "" {
		componentID, kind = n.pluginID, "plugin"
	}
	selected := map[string]any{"id": componentID, "kind": kind, "selectable": true, "currentDigest": hash, "currentVersion": "1.0.0"}
	if kind == "plugin" && n.pluginAbsent {
		delete(selected, "currentDigest")
		selected["currentVersion"] = nil
	}
	components := []any{selected, map[string]any{"id": "unrelated", "kind": "plugin", "selectable": true}}
	if n.fileBundle {
		components[1] = map[string]any{"id": fileExecutorID, "kind": "fileExecutor", "selectable": true, "currentDigest": hash}
	}
	if n.secondPluginID != "" {
		second := map[string]any{"id": n.secondPluginID, "kind": "plugin", "selectable": true, "currentVersion": nil}
		if n.secondPluginInstalled {
			second["currentVersion"], second["currentDigest"] = "1.0.0", hash
		}
		components = append(components, second)
	}
	verdict, publisher := "verified", testReleaseID
	if n.unsigned {
		verdict, publisher = "absent", ""
	}
	n.prepare = &v1.TaskStatus{TaskId: "prepare-1", PluginId: taskOwner, Action: prepareAction, RequestId: r.GetRequestId(), State: v1.TaskState_TASK_STATE_SUCCEEDED, Output: object(map[string]any{"uploadId": uploadID, "archiveSha256": hash, "components": components, "signatureStatus": verdict, "publisherKeyId": publisher})}
	if n.losePrepare {
		return nil, status.Error(codes.Unavailable, secret)
	}
	return n.prepare, nil
}
func (n *fakeNode) Apply(_ context.Context, r *v1.ApplyPackageRequest, _ ...grpc.CallOption) (*v1.TaskStatus, error) {
	n.applies++
	componentID := agentComponentID
	if n.pluginID != "" {
		componentID = n.pluginID
	}
	ids, applied := []string{componentID}, []any{componentID}
	if n.fileBundle {
		ids, applied = []string{filePluginID, fileExecutorID}, []any{fileExecutorID, filePluginID}
	}
	if n.secondPluginID != "" {
		ids = append(ids, n.secondPluginID)
		slices.Sort(ids)
		applied = append(applied, n.secondPluginID)
	}
	if n.prepare == nil || r.GetPreparationTaskId() != n.prepare.GetTaskId() || r.GetArchiveSha256() != hash || !slices.Equal(r.GetComponentIds(), ids) {
		return nil, status.Error(codes.InvalidArgument, "无效测试请求")
	}
	n.apply = &v1.TaskStatus{TaskId: "apply-1", PluginId: taskOwner, Action: applyAction, RequestId: r.GetRequestId(), State: v1.TaskState_TASK_STATE_SUCCEEDED, Output: object(map[string]any{"archiveSha256": hash, "applied": applied, "agentRestarted": n.pluginID == "" || n.fileBundle})}
	if n.loseApply {
		return nil, status.Error(codes.Unavailable, secret)
	}
	return n.apply, nil
}
func (n *fakeNode) GetTask(_ context.Context, r *v1.GetTaskRequest, _ ...grpc.CallOption) (*v1.TaskStatus, error) {
	k := r.GetSubmissionKey()
	if k.GetPluginId() != taskOwner {
		return nil, status.Error(codes.NotFound, "归属错误")
	}
	var task *v1.TaskStatus
	switch k.GetAction() {
	case prepareAction:
		task = n.prepare
	case applyAction:
		task = n.apply
	}
	if task == nil || task.GetRequestId() != k.GetRequestId() {
		return nil, status.Error(codes.NotFound, "无原任务")
	}
	return task, nil
}
func object(v map[string]any) *structpb.Struct {
	s, err := structpb.NewStruct(v)
	if err != nil {
		panic(err)
	}
	return s
}
func sealed(digest string, state v1.TransferState) *v1.PackageUpload {
	size := uint64(42)
	return &v1.PackageUpload{Transfer: &v1.TransferStatus{TransferId: uploadID, State: state, BytesTransferred: size, TotalSize: &size}, ArchiveSha256: &digest}
}

type fixture struct {
	ctx                context.Context
	now                time.Time
	db                 *store.Store
	log                *audit.Store
	s                  *Service
	actor, other, user store.User
	nodes              map[string]*fakeNode
	locks              map[string]*sync.Mutex
}

func setup(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "panel.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	log, err := audit.Open(filepath.Join(dir, "audit.db"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { log.Close() })
	f := &fixture{ctx: context.Background(), now: time.Now().UTC(), db: db, log: log, nodes: map[string]*fakeNode{}, locks: map[string]*sync.Mutex{}}
	for _, u := range []struct {
		out        *store.User
		name, role string
	}{{&f.actor, "first", "admin"}, {&f.other, "other", "admin"}, {&f.user, "normal", "user"}} {
		v, err := db.CreateUser(u.name, "test-password-123", u.role)
		if err != nil {
			t.Fatal(err)
		}
		*u.out = store.User{ID: v.ID, Username: v.Username, Role: v.Role}
	}
	for _, id := range []string{"A", "B"} {
		host := strings.ToLower(id) + ".example.test"
		f.nodes[id] = &fakeNode{now: func() time.Time { return f.now }, host: host, policy: &v1.PackagePolicy{MaxArchiveBytes: 100, SupportsAgentUpdate: true, PluginSigning: &v1.PluginSigningPolicy{Version: 1, TrustedKeyId: testReleaseID, CoreUpdateSupported: true}}, upload: sealed(hash, v1.TransferState_TRANSFER_STATE_COMPLETE)}
		f.locks[id] = &sync.Mutex{}
		if err := db.AddNode(f.ctx, store.Node{ID: id, Name: "节点 " + id, Endpoint: "https://" + host, Token: "hidden-token"}, f.now); err != nil {
			t.Fatal(err)
		}
	}
	f.restart()
	return f
}
func (f *fixture) restart() {
	f.s = New(f.db, f.log, func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		if f.locks[id] != nil {
			f.locks[id].Lock()
			defer f.locks[id].Unlock()
		}
		n, err := f.db.Node(ctx, id)
		if err != nil {
			return err
		}
		if n.Maintenance {
			return store.ErrNodeMaintenance
		}
		fake := f.nodes[id]
		if fake == nil || fake.offline {
			return status.Error(codes.Unavailable, secret)
		}
		return run(n, &agentclient.Client{Plugins: fake, Packages: fake, Tasks: fake})
	}, systemupgrade.NewPluginSigning(f.db, testReleasePub, ""), nil)
	f.s.now = func() time.Time { return f.now }
}
func inspection() Inspection {
	return Inspection{ArchiveSha256: hash, Size: 42, TargetOS: "linux", TargetArch: "x86_64", SignatureStatus: "verified", SigningKeyID: testReleaseID, HasAgent: true}
}
func (f *fixture) create(id string, nodes ...string) (Batch, error) {
	return f.s.Create(f.ctx, f.actor, "original", CreateRequest{ConfirmationID: id, ArchiveSha256: hash, NodeIDs: nodes}, func(commit func(Inspection, []store.Node) error) error {
		all, err := f.db.Nodes(f.ctx)
		if err != nil {
			return err
		}
		return commit(inspection(), all)
	})
}
func (f *fixture) ticket(t *testing.T, batch, node string) {
	t.Helper()
	got, err := f.s.Ticket(f.ctx, f.actor, "", batch, node, false)
	if err != nil || got.UploadID != uploadID || !strings.Contains(got.URL, secret) {
		t.Fatalf("签票失败：%+v %v", got, err)
	}
}
func (f *fixture) target(t *testing.T, id, node, want string) Target {
	t.Helper()
	b, err := f.s.Get(f.ctx, f.actor, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range b.Targets {
		if v.NodeID == node {
			if v.Status != want || strings.Contains(v.Message, secret) {
				t.Fatalf("%s 状态 %+v，预期 %s", node, v, want)
			}
			return v
		}
	}
	t.Fatal("缺少目标", node)
	return Target{}
}

func TestNodeUpgradeOnlySelectedAndLostReplies(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-one"
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	a, b := f.nodes["A"], f.nodes["B"]
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "B", false); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := f.s.Get(f.ctx, f.other, batch); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if list, err := f.s.List(f.ctx, f.other); err != nil || len(list) != 0 {
		t.Fatal(list, err)
	}
	if _, err := f.s.List(f.ctx, f.user); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	if _, err := f.s.Create(f.ctx, f.actor, "original", CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, NodeIDs: []string{"A"}}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := f.create(batch, "B"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	a.losePrepare, a.loseApply = true, true
	f.ticket(t, batch, "A")
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", false); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	f.s.reconcile(f.ctx)
	if got := f.target(t, batch, "A", "preparing"); got.PrepareTaskID != "" {
		t.Fatal(got)
	}
	f.restart()
	f.s.reconcile(f.ctx)
	if got := f.target(t, batch, "A", "applying"); got.PrepareTaskID == "" || got.ApplyTaskID != "" {
		t.Fatal(got)
	}
	f.restart()
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	if got := f.target(t, batch, "A", "updated"); got.ApplyTaskID == "" {
		t.Fatal(got)
	}
	if a.tickets != 1 || a.prepares != 1 || a.applies != 1 || b.tickets != 0 || b.prepares != 0 || b.applies != 0 {
		t.Fatal("未选择节点被写入或出现重放")
	}
	events, err := f.log.List(f.ctx, f.actor.ID, 0, 20)
	if err != nil || len(events) != 3 {
		t.Fatalf("审计应只有确认、签票、终态：%+v %v", events, err)
	}
	for _, e := range events {
		if strings.Contains(e.TargetID+e.Outcome+e.OperationLabel+e.Route, secret+"") || strings.Contains(e.TargetID+e.Route, "https://") {
			t.Fatal("审计泄漏上传票据")
		}
	}
}

func TestNodePluginUpgradePinsComponentAndReconcilesOriginal(t *testing.T) {
	f := setup(t)
	const plugin, batch = "demo.echo", "confirmation-plugin"
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{plugin, "unrelated"}
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	a, b := f.nodes["A"], f.nodes["B"]
	a.pluginID, a.policy.SupportsAgentUpdate = plugin, false
	options, err := f.s.Targets(f.ctx, i, nodes, false, plugin)
	if err != nil || options.ComponentID != plugin || !options.Targets[0].Eligible || options.Targets[0].Operation != operationUpgrade || !options.Targets[1].Eligible || options.Targets[1].Operation != operationInstall {
		t.Fatal(options, err)
	}
	b.pluginID = plugin
	load := func(commit func(Inspection, []store.Node) error) error { return commit(i, nodes) }
	req := CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"A"}}
	if accepted, err := f.s.Create(f.ctx, f.actor, "original", req, load); err != nil || accepted.ComponentID != plugin {
		t.Fatal(accepted, err)
	}
	if _, err := f.s.Create(f.ctx, f.actor, "original", req, nil); err != nil {
		t.Fatal(err)
	}
	req.ComponentID = "unrelated"
	if _, err := f.s.Create(f.ctx, f.actor, "original", req, load); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "B", false); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	a.loseApply = true
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "applying")
	original := a.apply.Output
	a.apply.Output = object(map[string]any{"archiveSha256": hash, "applied": []any{"unrelated"}, "agentRestarted": false})
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "needsReview")
	a.apply.Output = original
	f.s.reconcile(f.ctx)
	if got := f.target(t, batch, "A", "updated"); got.ApplyTaskID == "" || !strings.Contains(got.Message, "未重启 Agent") {
		t.Fatal(got)
	}
	if a.tickets != 1 || a.prepares != 1 || a.applies != 1 || b.tickets+b.prepares+b.applies != 0 {
		t.Fatal("未选择节点被写入或出现重放")
	}
	entries, err := f.log.List(f.ctx, f.actor.ID, 0, 20)
	if err != nil || len(entries) != 3 || !slices.ContainsFunc(entries, func(e audit.Entry) bool {
		return e.Operation == "finishNodeUpgrade" && strings.Contains(e.OperationLabel, plugin)
	}) {
		t.Fatal(entries, err)
	}
}

func TestNodePluginBatchInstallsOnlyConfirmedMissingTargets(t *testing.T) {
	f := setup(t)
	const plugin, batch = "demo.echo", "confirmation-mixed-plugin"
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{plugin, "unrelated"}
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	a, b := f.nodes["A"], f.nodes["B"]
	a.pluginID, b.pluginID, b.pluginAbsent = plugin, plugin, true
	b.policy.SupportsAgentUpdate, b.loseApply = false, true
	options, err := f.s.Targets(f.ctx, i, nodes, false, plugin)
	if err != nil || len(options.Targets) != 2 || options.Targets[0].Operation != operationUpgrade || options.Targets[1].Operation != operationInstall {
		t.Fatal(options, err)
	}
	if events, err := f.log.List(f.ctx, f.actor.ID, 0, 20); err != nil || len(events) != 0 {
		t.Fatal("只读预检选点不应审计", events, err)
	}
	load := func(commit func(Inspection, []store.Node) error) error { return commit(i, nodes) }
	req := CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"B", "A"}, InstallNodeIDs: []string{"B"}}
	if _, err := f.s.Create(f.ctx, f.actor, "original", req, load); err != nil {
		t.Fatal(err)
	}
	f.restart()
	if got, err := f.s.Create(f.ctx, f.actor, "original", req, nil); err != nil || len(got.Targets) != 2 || got.Targets[0].Operation != "" || got.Targets[1].Operation != operationInstall {
		t.Fatal(got, err)
	}
	req.InstallNodeIDs = []string{"A"}
	if _, err := f.s.Create(f.ctx, f.actor, "original", req, nil); !errors.Is(err, ErrConflict) {
		t.Fatal("同编号不能更换安装节点", err)
	}
	for _, invalid := range [][]string{{"B", "B"}, {"C"}} {
		req.InstallNodeIDs = invalid
		if _, err := f.s.Create(f.ctx, f.actor, "original", req, nil); !errors.Is(err, ErrInvalid) {
			t.Fatal("安装子集必须互异且属于所选节点", err)
		}
	}
	f.ticket(t, batch, "A")
	f.ticket(t, batch, "B")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.restart()
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	if got := f.target(t, batch, "A", "updated"); got.Operation != "" || strings.Contains(got.Message, "已安装") {
		t.Fatal(got)
	}
	if got := f.target(t, batch, "B", "updated"); got.Operation != operationInstall || !strings.Contains(got.Message, "已安装") || got.ApplyTaskID == "" {
		t.Fatal(got)
	}
	if a.applies != 1 || b.applies != 1 {
		t.Fatal("安装和升级只应各提交一次")
	}
	events, err := f.log.List(f.ctx, f.actor.ID, 0, 20)
	index := slices.IndexFunc(events, func(e audit.Entry) bool {
		return e.Operation == "finishNodeUpgrade" && strings.Contains(e.OperationLabel, "安装：节点 B / "+plugin)
	})
	if err != nil || len(events) != 5 || index == -1 {
		t.Fatal(events, err)
	}
	detail, err := f.log.Get(f.ctx, events[index].ID, f.actor.ID)
	if err != nil || detail.TargetID != batch+"/B" || detail.Outcome != "updated" {
		t.Fatal(detail, err)
	}
}

func TestNodePluginIntentCannotChangeBeforeApplication(t *testing.T) {
	for _, install := range []bool{false, true} {
		for _, beforeTicket := range []bool{false, true} {
			name := "升级"
			if install {
				name = "安装"
			}
			stage := "节点准备前"
			if beforeTicket {
				stage = "签票前"
			}
			t.Run(name+"/"+stage, func(t *testing.T) {
				f := setup(t)
				const plugin, batch = "demo.echo", "confirmation-intent-changed"
				n := f.nodes["A"]
				n.pluginID, n.pluginAbsent = plugin, install
				i := inspection()
				i.HasAgent, i.PluginIDs = false, []string{plugin}
				req := CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"A"}}
				if install {
					req.InstallNodeIDs = []string{"A"}
				}
				nodes, err := f.db.Nodes(f.ctx)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.s.Create(f.ctx, f.actor, "original", req, func(commit func(Inspection, []store.Node) error) error { return commit(i, nodes) }); err != nil {
					t.Fatal(err)
				}
				if beforeTicket {
					n.pluginAbsent = !install
					if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", false); !errors.Is(err, ErrConflict) || n.tickets != 0 {
						t.Fatal("安装状态已变化，不应签票", err)
					}
					f.target(t, batch, "A", "notSubmitted")
				} else {
					f.ticket(t, batch, "A")
					n.pluginAbsent = !install
					f.s.reconcile(f.ctx)
					f.s.reconcile(f.ctx)
					f.target(t, batch, "A", "failed")
				}
				if n.applies != 0 {
					t.Fatal("安装状态已变化，不应应用")
				}
			})
		}
	}
}

func TestPluginInstallTargetsRequireKnownState(t *testing.T) {
	f := setup(t)
	i := inspection()
	i.HasAgent = false
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, pluginID, reason     string
		absent, pending, badDigest bool
	}{
		{"正在卸载", "demo.echo", "正在卸载", false, true, false},
		{"构建不明", "demo.echo", "无法核实", false, false, true},
		{"Linux 原生首装", "process.native", "本机安装入口", true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n := f.nodes["A"]
			n.pluginID, n.pluginAbsent, n.uninstallPending, n.badDigest = tc.pluginID, tc.absent, tc.pending, tc.badDigest
			i.PluginIDs = []string{tc.pluginID}
			got, err := f.s.Targets(f.ctx, i, nodes[:1], false, tc.pluginID)
			if err != nil || len(got.Targets) != 1 || got.Targets[0].Eligible || got.Targets[0].Operation != "" || !strings.Contains(got.Targets[0].Reason, tc.reason) {
				t.Fatal(got, err)
			}
		})
	}
}

func TestNodePluginUpgradeRejectsLocalOrUnselectedComponents(t *testing.T) {
	f := setup(t)
	const plugin = "file.manager"
	i := inspection()
	i.PluginIDs, i.HasFileExecutor, i.HasAgent = []string{plugin}, true, false
	for _, tc := range []struct {
		name, id, problem string
		inspection        Inspection
	}{
		{"本机执行器", plugin, "本机安装入口", i},
		{"未声明插件", "unknown.plugin", "不包含所选插件", i},
		{"Agent 混合包", plugin, "独立插件包", Inspection{ArchiveSha256: hash, Size: 42, TargetOS: "linux", TargetArch: "x86_64", HasAgent: true, PluginIDs: []string{plugin}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := f.s.Targets(f.ctx, tc.inspection, nil, false, tc.id); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tc.problem) {
				t.Fatal(err)
			}
			req := CreateRequest{ConfirmationID: "confirmation-rejected", ArchiveSha256: hash, ComponentID: tc.id, NodeIDs: []string{"A"}}
			if _, err := f.s.Create(f.ctx, f.actor, "original", req, func(commit func(Inspection, []store.Node) error) error {
				return commit(tc.inspection, nil)
			}); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tc.problem) {
				t.Fatal(err)
			}
		})
	}
	if batch, err := f.s.List(f.ctx, f.actor); err != nil || len(batch) != 0 {
		t.Fatal(batch, err)
	}
}

func TestPluginUpgradeRejectsNonmatchingReceipts(t *testing.T) {
	const plugin = "demo.echo"
	b := store.NodeUpgradeBatch{ArchiveSHA256: hash, PluginID: plugin, SignatureStatus: "verified", SigningKeyID: testReleaseID}
	target := store.NodeUpgradeTarget{UploadID: uploadID}
	selected := map[string]any{"id": plugin, "kind": "plugin", "selectable": true, "currentDigest": hash}
	for _, tc := range []struct {
		name       string
		components []any
		valid      bool
	}{
		{"正确插件", []any{selected}, true},
		{"缺少当前构建摘要", []any{map[string]any{"id": plugin, "kind": "plugin", "selectable": true}}, false},
		{"节点预检仍包含执行器", []any{selected, map[string]any{"kind": "fileExecutor"}}, false},
		{"节点预检仍包含 Agent", []any{selected, map[string]any{"id": agentComponentID, "kind": "agent"}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := &v1.TaskStatus{Output: object(map[string]any{"archiveSha256": hash, "uploadId": uploadID, "signatureStatus": "verified", "publisherKeyId": testReleaseID, "components": tc.components})}
			if validPreview(r, b, target) != tc.valid {
				t.Fatalf("接受性应为 %t", tc.valid)
			}
		})
	}
	target.Install = true
	for _, tc := range []struct {
		name    string
		preview map[string]any
		want    bool
	}{
		{"确认缺失", map[string]any{"id": plugin, "kind": "plugin", "selectable": true, "currentVersion": nil}, true},
		{"已有构建", selected, false},
		{"缺少状态", map[string]any{"id": plugin, "kind": "plugin", "selectable": true}, false},
		{"不可应用", map[string]any{"id": plugin, "kind": "plugin", "selectable": false, "currentVersion": nil}, false},
		{"摘要不明", map[string]any{"id": plugin, "kind": "plugin", "selectable": true, "currentVersion": nil, "currentDigest": ""}, false},
	} {
		r := &v1.TaskStatus{Output: object(map[string]any{"archiveSha256": hash, "uploadId": uploadID, "signatureStatus": "verified", "publisherKeyId": testReleaseID, "components": []any{tc.preview}})}
		if validPreview(r, b, target) != tc.want {
			t.Fatalf("%s 的接受性应为 %t", tc.name, tc.want)
		}
	}
	for _, reported := range []any{true, "false", nil, false} {
		r := &v1.TaskStatus{State: v1.TaskState_TASK_STATE_SUCCEEDED, Output: object(map[string]any{"archiveSha256": hash, "applied": []any{plugin}, "agentRestarted": reported})}
		state, _ := applyResult(r, hash, plugin)
		if (reported == false && state != "updated") || (reported != false && state != "needsReview") {
			t.Fatalf("agentRestarted=%v 不应产生状态 %s", reported, state)
		}
	}
}

func TestNodeUpgradeNodeFailuresAndSingleActiveUpgrade(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-two"
	if _, err := f.create(batch, "B", "A"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.create("confirmation-busy", "A"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.ticket(t, batch, "B")
	f.nodes["B"].upload = sealed(strings.Repeat("b", 64), v1.TransferState_TRANSFER_STATE_COMPLETE)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "B", "failed")
	f.s.reconcile(f.ctx)
	a := f.nodes["A"]
	a.offline = true
	f.now = f.now.Add(applyReviewWindow + time.Second)
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "applying")
	if active, err := f.db.HasActiveNodeUpgrade("A"); err != nil || !active {
		t.Fatal(active, err)
	}
	if _, err := f.create("confirmation-retry", "A"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	a.offline = false
	a.apply.State = v1.TaskState_TASK_STATE_FAILED
	a.apply.Output = object(map[string]any{"archiveSha256": hash, "applied": []any{}, "rolledBack": true})
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "rolledBack")
	if a.applies != 1 || f.nodes["B"].prepares != 0 || f.nodes["B"].applies != 0 {
		t.Fatal("节点任务未隔离")
	}
	if err := f.db.RemoveNode(f.ctx, "A"); err != nil {
		t.Fatal(err)
	}
}

func TestNodeUpgradeResolvesExpiredMissingApplyWithoutBlockingOtherNode(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-interrupted-apply"
	if _, err := f.create(batch, "A", "B"); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.ticket(t, batch, "B")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	a := f.nodes["A"]
	a.offline = true
	f.now = f.now.Add(applyReviewWindow + time.Second)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "applying")
	f.target(t, batch, "B", "updated")
	if active, err := f.db.HasActiveNodeUpgrade("A"); err != nil || !active {
		t.Fatal("离线不能推定应用已结束", active, err)
	}
	a.offline, a.apply = false, nil
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "failed")
	if active, err := f.db.HasActiveNodeUpgrade("A"); err != nil || active || a.applies != 1 || f.nodes["B"].applies != 1 {
		t.Fatal("应释放旧批次，且不得自动重发", active, err, a.applies)
	}
	if _, err := f.create("confirmation-after-missing-apply", "A"); err != nil {
		t.Fatal("可重新确认和预检", err)
	}
}

func TestOrdinaryPluginTerminalUnknownDoesNotLockNode(t *testing.T) {
	f := setup(t)
	const plugin, batch = "demo.echo", "confirmation-plugin-restart"
	a := f.nodes["A"]
	a.pluginID = plugin
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{plugin}
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	req := CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"A"}}
	if _, err := f.s.Create(f.ctx, f.actor, "original", req, func(commit func(Inspection, []store.Node) error) error { return commit(i, nodes) }); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	if a.apply == nil {
		t.Fatal("没有记录原应用")
	}
	a.apply.State, a.apply.Output = v1.TaskState_TASK_STATE_OUTCOME_UNKNOWN, nil
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "failed")
	if active, err := f.db.HasActiveNodeUpgrade("A"); err != nil || active || a.applies != 1 {
		t.Fatal(active, err, a.applies)
	}
}

func TestRemovedNodeStopsTrackingOriginalUpgrade(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-remove-node"
	if _, err := f.create(batch, "A", "B"); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "applying")
	if err := f.db.RemoveNode(f.ctx, "A"); err != nil {
		t.Fatal(err)
	}
	if got := f.target(t, batch, "A", "failed"); !strings.Contains(got.Message, "未核实远端结果") {
		t.Fatal(got)
	}
	f.target(t, batch, "B", "pending")
	node := store.Node{ID: "A", Name: "重新登记", Endpoint: "https://a.example.test", Token: "new-token"}
	if err := f.db.AddNode(f.ctx, node, f.now); err != nil {
		t.Fatal(err)
	}
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "failed")
	rows, err := f.db.NodeUpgradeBatches(f.ctx, f.actor.ID, batch)
	if err != nil || len(rows) != 2 || rows[0].Target.ApplyTaskID != "apply-1" || rows[0].Target.ApplyKey == "" || f.nodes["A"].applies != 1 {
		t.Fatalf("原回执未保留或升级被重新派发: %v", err)
	}
	if _, err := f.create("confirmation-new-registration", "A"); err != nil {
		t.Fatal("旧批次不应占用重新登记的节点", err)
	}
}

func TestNodeUpgradePolicyMaintenanceAndUnsubmitted(t *testing.T) {
	f := setup(t)
	a, b := f.nodes["A"], f.nodes["B"]
	b.policy.SupportsAgentUpdate = false
	nodes, _ := f.db.Nodes(f.ctx)
	result, err := f.s.Targets(f.ctx, inspection(), nodes, false, "")
	if err != nil || !result.Targets[0].Eligible || result.Targets[1].Eligible || !strings.Contains(result.Targets[1].Reason, "独立更新执行器") {
		t.Fatal(result, err)
	}
	wrong := inspection()
	wrong.TargetArch = "aarch64"
	if options, err := f.s.Targets(f.ctx, wrong, nodes, false, ""); err != nil || options.Targets[0].Eligible {
		t.Fatal(options, err)
	}
	b.policy.SupportsAgentUpdate = true
	current := b.policy.PluginSigning
	b.policy.PluginSigning = nil
	b.policy.AcceptsUnsignedArchives = true
	b.policy.TrustedKeyIds = []string{testReleaseID}
	if options, err := f.s.Targets(f.ctx, inspection(), nodes, false, ""); err != nil || options.Targets[1].Eligible || !strings.Contains(options.Targets[1].Reason, "强制能力") {
		t.Fatal(options, err)
	}
	b.policy.PluginSigning = current
	current.TrustedKeyId = hash
	if options, err := f.s.Targets(f.ctx, inspection(), nodes, false, ""); err != nil || options.Targets[1].Eligible || !strings.Contains(options.Targets[1].Reason, "不一致") {
		t.Fatal(options, err)
	}
	current.TrustedKeyId = testReleaseID
	if options, err := f.s.Targets(f.ctx, inspection(), nodes, false, ""); err != nil || !options.Targets[1].Eligible {
		t.Fatal(options, err)
	}
	noAgent := inspection()
	noAgent.HasAgent = false
	if _, err := f.s.Targets(f.ctx, noAgent, nodes, false, ""); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	const batch = "confirmation-three"
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	if err := f.db.SetNodeMaintenance(f.ctx, "A", true); err != nil {
		t.Fatal(err)
	}
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "notSubmitted")
	if a.applies != 0 {
		t.Fatal("维护后错误派发")
	}
	if err := f.db.SetNodeMaintenance(f.ctx, "A", false); err != nil {
		t.Fatal(err)
	}
	const noTicket = "confirmation-lost-ticket"
	if _, err := f.create(noTicket, "A"); err != nil {
		t.Fatal(err)
	}
	a.loseTicket = true
	if _, err := f.s.Ticket(f.ctx, f.actor, "", noTicket, "A", false); !errors.Is(err, ErrConflict) || strings.Contains(err.Error(), secret) {
		t.Fatal(err)
	}
	f.s.reconcile(f.ctx)
	f.target(t, noTicket, "A", "notSubmitted")
	if a.tickets != 2 || a.prepares != 1 {
		t.Fatal("签票不确定后被重放")
	}
	const untouched = "confirmation-no-browser"
	if _, err := f.create(untouched, "A"); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(unsubmittedWindow + time.Second)
	f.s.reconcile(f.ctx)
	f.target(t, untouched, "A", "notSubmitted")
}

func TestUnsignedPluginPolicyGatesTargetsAndRacingApply(t *testing.T) {
	f := setup(t)
	const plugin = "demo.echo"
	i := inspection()
	i.HasAgent, i.PluginIDs, i.SignatureStatus, i.SigningKeyID = false, []string{plugin}, "absent", ""
	a, b := f.nodes["A"], f.nodes["B"]
	a.pluginID, b.pluginID, a.unsigned = plugin, plugin, true
	a.policy.PluginSigning.AllowUnsigned = true
	b.policy.PluginSigning.AllowUnsigned, b.policy.PluginSigning.UnsignedLocked = true, true
	ns, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if out, err := f.s.Targets(f.ctx, i, ns, false, plugin); err != nil || out.Targets[0].Eligible || out.Targets[1].Eligible {
		t.Fatal(out, err)
	}
	_, session, err := f.db.Login(f.actor.Username, "test-password-123", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.db.SetPluginSigningPolicy(f.ctx, f.actor.ID, session, true, 0, testReleaseID); err != nil {
		t.Fatal(err)
	}
	if out, err := f.s.Targets(f.ctx, i, ns, false, plugin); err != nil || !out.Targets[0].Eligible || out.Targets[1].Eligible || !strings.Contains(out.Targets[1].Reason, "环境安全") {
		t.Fatal(out, err)
	}
	bad := i
	bad.SignatureStatus = "invalid"
	if out, err := f.s.Targets(f.ctx, bad, ns, false, plugin); err != nil || out.Targets[0].Eligible || !strings.Contains(out.Targets[0].Reason, "签名无效") {
		t.Fatal(out, err)
	}
	const batch = "unsigned-confirmation"
	if _, err := f.s.Create(f.ctx, f.actor, "preview", CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"A"}}, func(commit func(Inspection, []store.Node) error) error { return commit(i, ns) }); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "preparing")
	polled, resume, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	a.onPolicy = func() { close(polled); <-resume }
	go func() { defer close(done); f.s.reconcile(f.ctx) }()
	<-polled
	_, _, closeErr := f.db.SetPluginSigningPolicy(f.ctx, f.actor.ID, session, false, 0, testReleaseID)
	close(resume)
	<-done
	if closeErr != nil {
		t.Fatal(closeErr)
	}
	a.onPolicy = nil
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "notSubmitted")
	if a.prepares != 1 || a.applies != 0 {
		t.Fatal("关闭发生在策略探测与任务派发之间，必须拦截应用且不重发准备")
	}
	p, err := f.db.PluginSigningPolicy(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.db.SetPluginSigningPolicy(f.ctx, f.actor.ID, session, true, p.Revision, testReleaseID); err != nil {
		t.Fatal(err)
	}
	const freshBatch = "unsigned-confirmation-new"
	if _, err := f.s.Create(f.ctx, f.actor, "new-preview", CreateRequest{ConfirmationID: freshBatch, ArchiveSha256: hash, ComponentID: plugin, NodeIDs: []string{"A"}}, func(commit func(Inspection, []store.Node) error) error { return commit(i, ns) }); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, freshBatch, "A")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.target(t, freshBatch, "A", "updated")
	if a.prepares != 2 || a.applies != 1 {
		t.Fatal("双方授权后新确认应只成功提交一次")
	}
}

func TestStandardNodeGatesOnlyItsOwnTarget(t *testing.T) {
	f := setup(t)
	const batch = "standard-node-confirmation"
	if _, err := f.create(batch, "A", "B"); err != nil {
		t.Fatal(err)
	}
	f.nodes["A"].policy.OfflineOnly = true
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", false); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "离线覆盖") {
		t.Fatalf("旧批次不得为标准节点签票：%v", err)
	}
	f.target(t, batch, "A", "notSubmitted")
	if f.nodes["A"].tickets != 0 {
		t.Fatal("标准节点不应收到签票 RPC")
	}
	f.ticket(t, batch, "B")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "B", "updated")

	ns, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	out, err := f.s.Targets(f.ctx, inspection(), ns, false, "")
	if err != nil || len(out.Targets) != 2 || out.Targets[0].Eligible || !strings.Contains(out.Targets[0].Reason, "离线覆盖") || !out.Targets[1].Eligible {
		t.Fatal(out, err)
	}
	out, err = f.s.Targets(f.ctx, inspection(), ns[:1], false, "")
	if err != nil || len(out.Targets) != 1 || out.Targets[0].Eligible {
		t.Fatal(out, err)
	}
}

func TestStandardPanelActivationAfterClaimPreservesOriginalReceipt(t *testing.T) {
	f := setup(t)
	mode := systemupgrade.DeploymentPlugins
	f.s.deployment = func() systemupgrade.DeploymentMode { return mode }
	const batch = "standard-racing-confirmation"
	if _, err := f.create(batch, "A", "B"); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.ticket(t, batch, "B")
	f.s.reconcile(f.ctx)
	b, err := f.s.target(f.ctx, f.actor.ID, batch, "B")
	if err != nil || f.s.advance(f.ctx, b) != nil {
		t.Fatal("无法交接 B 的原应用请求", err)
	}
	a, err := f.s.target(f.ctx, f.actor.ID, batch, "A")
	if err != nil {
		t.Fatal(err)
	}
	polled, resume, result := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	reads := 0
	f.nodes["A"].onPolicy = func() {
		reads++
		if reads == 2 {
			close(polled)
			<-resume
		}
	}
	go func() { result <- f.s.advance(f.ctx, a) }()
	select {
	case <-polled:
	case err := <-result:
		t.Fatalf("未到达认领后的策略核对：%v", err)
	case <-time.After(rpcTimeout):
		close(resume)
		t.Fatal("等待认领后的策略核对超时")
	}
	claimed, err := f.s.target(f.ctx, f.actor.ID, batch, "A")
	mode = systemupgrade.DeploymentStandard
	close(resume)
	if advanceErr := <-result; !errors.Is(advanceErr, ErrConflict) || err != nil || claimed.Target.Status != "applying" {
		t.Fatal(claimed, err, advanceErr)
	}
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "notSubmitted")
	f.target(t, batch, "B", "updated")
	if f.nodes["A"].applies != 0 || f.nodes["B"].applies != 1 {
		t.Fatal("A 不得新派发，B 只可按原回执核对")
	}
	if _, err := f.create("standard-new-confirmation", "A"); !errors.Is(err, ErrConflict) {
		t.Fatalf("标准面板应阻止新批次：%v", err)
	}
}

func TestOldBatchKeepsReceiptsWithoutAuthorizingNewWrites(t *testing.T) {
	f := setup(t)
	const batch = "legacy-confirmation"
	old := store.NodeUpgradeBatch{ID: batch, OwnerID: f.actor.ID, InspectionID: "old", ArchiveSHA256: hash, Size: 42,
		TargetOS: "linux", TargetArch: "x86_64", SigningKeyID: testReleaseID, CreatedAt: f.now}
	if err := f.db.InsertNodeUpgrade(f.ctx, old, []string{"A", "B"}, nil, nil, f.now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	rows, err := f.db.NodeUpgradeBatches(f.ctx, f.actor.ID, batch)
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	alreadySent := rows[1].Target
	alreadySent.Status, alreadySent.ApplyKey, alreadySent.ApplyTaskID = "applying", "original-dispatch", "original-task"
	if ok, err := f.db.SaveNodeUpgradeTarget(f.ctx, alreadySent); err != nil || !ok {
		t.Fatal(ok, err)
	}
	f.nodes["B"].apply = &v1.TaskStatus{TaskId: alreadySent.ApplyTaskID, PluginId: taskOwner, Action: applyAction,
		RequestId: alreadySent.ApplyKey, State: v1.TaskState_TASK_STATE_SUCCEEDED,
		Output: object(map[string]any{"archiveSha256": hash, "applied": []any{agentComponentID}, "agentRestarted": true})}
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", false); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "notSubmitted")
	f.target(t, batch, "B", "updated")
	if f.nodes["A"].tickets != 0 || f.nodes["B"].applies != 0 {
		t.Fatal("历史批次发起了新写入")
	}
}

func TestNodeUpgradeSameBuildAndUntrustedTicket(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-same"
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.nodes["A"].apply.Output = object(map[string]any{"archiveSha256": hash, "alreadyCurrent": true, "applied": []any{}, "agentRestarted": false})
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "alreadyCurrent")
	base := "https://a.example.test"
	path := "/gsm/package-upload/" + uploadID + "/" + secret
	valid := &v1.TransferAccess{TransferId: uploadID, HttpsUrl: base + path, ExpiresAtUnixSeconds: f.now.Add(time.Minute).Unix()}
	if _, ok := ticketFrom(base, valid, f.now); !ok {
		t.Fatal("应接受合法票据")
	}
	for _, bad := range []string{"http://a.example.test" + path, "https://b.example.test" + path, "https://a.example.test:444" + path, "https://other@a.example.test" + path, base + path + "?", base + path + "#", base + path + "/extra", base + "/gsm/package-upload/" + uploadID + "/%2e%2e", base + "/gsm/package-upload/" + uploadID + "/" + strings.ToUpper(secret), base + "/gsm/package-upload/" + uploadID + "/" + secret[:31], base + "/gsm/package-upload/" + secret + "/" + secret} {
		if _, ok := ticketFrom(base, &v1.TransferAccess{TransferId: uploadID, HttpsUrl: bad, ExpiresAtUnixSeconds: valid.ExpiresAtUnixSeconds}, f.now); ok {
			t.Fatal("接受不可信票据", bad)
		}
	}
	for _, id := range []string{"id", strings.ToUpper(uploadID), uploadID[:31]} {
		if _, ok := ticketFrom(base, &v1.TransferAccess{TransferId: id, HttpsUrl: base + "/gsm/package-upload/" + id + "/" + secret, ExpiresAtUnixSeconds: valid.ExpiresAtUnixSeconds}, f.now); ok {
			t.Fatal("接受错误上传编号", id)
		}
	}
	if _, ok := ticketFrom(base, valid, time.Unix(valid.ExpiresAtUnixSeconds, 0)); ok {
		t.Fatal("接受过期票据")
	}
}

func TestNodeUpgradeMixedTransportDoesNotSign(t *testing.T) {
	f := setup(t)
	n, err := f.db.Node(f.ctx, "A")
	if err != nil {
		t.Fatal(err)
	}
	n.Endpoint = "http://a.example.test"
	if err := f.db.UpdateNode(f.ctx, n); err != nil {
		t.Fatal(err)
	}
	for _, secure := range []bool{true, false} {
		options, err := f.s.Targets(f.ctx, inspection(), []store.Node{n}, secure, "")
		if err != nil || options.Targets[0].Eligible == secure || secure && options.Targets[0].Reason != mixedContentReason {
			t.Fatal(options, err)
		}
	}
	const batch = "confirmation-mixed"
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", true); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), mixedContentReason) {
		t.Fatal(err)
	}
	f.target(t, batch, "A", "pending")
	if f.nodes["A"].tickets != 0 {
		t.Fatal("被拦截的节点仍然签票")
	}
}

func TestNodeUpgradeConfirmAuditSurvivesRequestCancellation(t *testing.T) {
	f := setup(t)
	const id = "confirmation-cancelled"
	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	b, err := f.s.Create(ctx, f.actor, "inspection", CreateRequest{ConfirmationID: id, ArchiveSha256: hash, NodeIDs: []string{"A"}}, func(commit func(Inspection, []store.Node) error) error {
		nodes, err := f.db.Nodes(ctx)
		if err != nil {
			return err
		}
		err = commit(inspection(), nodes)
		cancel()
		return err
	})
	if err != nil || b.ID != id {
		t.Fatal(b, err)
	}
	entries, err := f.log.List(f.ctx, f.actor.ID, 0, 10)
	if err != nil || len(entries) != 1 || entries[0].Operation != "submitNodeUpgrade" {
		t.Fatal(entries, err)
	}
	detail, err := f.log.Get(f.ctx, entries[0].ID, f.actor.ID)
	if err != nil || detail.TargetID != id {
		t.Fatal(detail, err)
	}
}

func TestNodeUpgradeConcurrentTicketAndMismatchedTask(t *testing.T) {
	f := setup(t)
	const batch = "confirmation-concurrent"
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Go(func() { _, err := f.s.Ticket(f.ctx, f.actor, "", batch, "A", false); results <- err })
	}
	wg.Wait()
	close(results)
	successes := 0
	for err := range results {
		if err == nil {
			successes++
		} else if !errors.Is(err, ErrConflict) {
			t.Fatal(err)
		}
	}
	a := f.nodes["A"]
	if successes != 1 || a.tickets != 1 {
		t.Fatal("同一目标重复签票")
	}
	f.s.reconcile(f.ctx)
	a.prepare.PluginId = "other-owner"
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "failed")
	if a.applies != 0 {
		t.Fatal("错误归属任务触发应用")
	}
}

func TestFileReleaseTargetsAndOriginalBatch(t *testing.T) {
	f := setup(t)
	a, b := f.nodes["A"], f.nodes["B"]
	a.pluginID, a.fileBundle = filePluginID, true
	b.pluginID, b.os, b.policy.SupportsAgentUpdate = filePluginID, "windows", false
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	linux := inspection()
	linux.HasAgent, linux.HasFileExecutor, linux.HasFileBundle, linux.PluginIDs = false, true, true, []string{filePluginID}
	options, err := f.s.Targets(f.ctx, linux, nodes, false, FileBundleID)
	if err != nil || options.Targets[0].Eligible || !strings.Contains(options.Targets[0].Reason, "本机安装入口") {
		t.Fatal(options, err)
	}
	a.policy.TrustedFileBundleSha256 = []string{strings.Repeat("b", 64)}
	options, err = f.s.Targets(f.ctx, linux, nodes, false, FileBundleID)
	if err != nil || options.Targets[0].Eligible || !strings.Contains(options.Targets[0].Reason, "整包摘要") {
		t.Fatal(options, err)
	}
	a.policy.TrustedFileBundleSha256 = []string{hash}
	options, err = f.s.Targets(f.ctx, linux, nodes, false, FileBundleID)
	if err != nil || !options.Targets[0].Eligible || options.Targets[1].Eligible || !strings.Contains(options.Targets[1].Reason, "不匹配") {
		t.Fatal(options, err)
	}
	windows := inspection()
	windows.HasAgent, windows.TargetOS, windows.PluginIDs = false, "windows", []string{filePluginID}
	options, err = f.s.Targets(f.ctx, windows, nodes, false, filePluginID)
	if err != nil || options.Targets[0].Eligible || !options.Targets[1].Eligible {
		t.Fatal(options, err)
	}
	if _, err := f.s.Targets(f.ctx, windows, nodes, false, FileBundleID); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Windows 不可确认 Linux 组合：%v", err)
	}
	if entries, err := f.log.List(f.ctx, f.actor.ID, 0, 20); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
	const batch = "confirmation-file-release"
	req := CreateRequest{ConfirmationID: batch, ArchiveSha256: hash, ComponentID: FileBundleID, NodeIDs: []string{"A"}}
	load := func(commit func(Inspection, []store.Node) error) error { return commit(linux, nodes) }
	if got, err := f.s.Create(f.ctx, f.actor, "original", req, load); err != nil || got.ComponentID != FileBundleID {
		t.Fatal(got, err)
	}
	a.loseApply = true
	f.ticket(t, batch, "A")
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	if a.apply == nil {
		t.Fatal("没有按两项精确组件提交应用")
	}
	a.offline = true
	f.now = f.now.Add(applyReviewWindow + time.Second)
	f.restart()
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "applying")
	a.offline = false
	original := a.apply.Output
	a.apply.Output = object(map[string]any{"archiveSha256": hash, "applied": []any{filePluginID}, "agentRestarted": true})
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "needsReview")
	a.apply.Output = original
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "updated")
	if a.tickets != 1 || a.prepares != 1 || a.applies != 1 || b.tickets+b.prepares+b.applies != 0 {
		t.Fatal("原请求被重放或未选节点被写入")
	}
	if entries, err := f.log.List(f.ctx, f.actor.ID, 0, 20); err != nil || len(entries) != 3 || !slices.ContainsFunc(entries, func(e audit.Entry) bool {
		return e.Operation == "finishNodeUpgrade" && strings.Contains(e.OperationLabel, FileBundleID)
	}) {
		t.Fatal(entries, err)
	}
	const windowsBatch = "confirmation-windows-file-release"
	req.ConfirmationID, req.ComponentID, req.NodeIDs = windowsBatch, filePluginID, []string{"B"}
	if got, err := f.s.Create(f.ctx, f.actor, "windows", req, func(commit func(Inspection, []store.Node) error) error {
		return commit(windows, nodes)
	}); err != nil || got.ComponentID != filePluginID {
		t.Fatal(got, err)
	}
	f.ticket(t, windowsBatch, "B")
	for range 3 {
		f.s.reconcile(f.ctx)
	}
	if got := f.target(t, windowsBatch, "B", "updated"); !strings.Contains(got.Message, "未重启 Agent") || a.applies != 1 || b.applies != 1 {
		t.Fatal(got, a.applies, b.applies)
	}
}

func TestFileBundleReceiptRequiresBothComponentsAndVerifiedRecovery(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state v1.TaskState
		out   map[string]any
		want  string
	}{
		{"两项相同", v1.TaskState_TASK_STATE_SUCCEEDED, map[string]any{"alreadyCurrent": true, "applied": []any{}, "agentRestarted": false}, "alreadyCurrent"},
		{"重复组件", v1.TaskState_TASK_STATE_SUCCEEDED, map[string]any{"applied": []any{filePluginID, filePluginID}, "agentRestarted": true}, "needsReview"},
		{"缺少重启事实", v1.TaskState_TASK_STATE_SUCCEEDED, map[string]any{"applied": []any{filePluginID, fileExecutorID}}, "needsReview"},
		{"两项恢复", v1.TaskState_TASK_STATE_FAILED, map[string]any{"rolledBack": true, "applied": []any{}, "agentRestarted": true}, "rolledBack"},
		{"执行前拒绝", v1.TaskState_TASK_STATE_FAILED, map[string]any{"noChange": true, "applied": []any{}, "agentRestarted": false}, "failed"},
		{"失败未核实", v1.TaskState_TASK_STATE_FAILED, map[string]any{"applied": []any{}, "agentRestarted": false}, "needsReview"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.out["archiveSha256"] = hash
			r := &v1.TaskStatus{State: tc.state, Output: object(tc.out)}
			if got, _ := applyResult(r, hash, FileBundleID); got != tc.want {
				t.Fatalf("状态 %q，预期 %q", got, tc.want)
			}
			if got, _ := applyResult(r, strings.Repeat("f", 64), FileBundleID); got != "needsReview" {
				t.Fatalf("摘要不符却得到 %s", got)
			}
		})
	}
}
