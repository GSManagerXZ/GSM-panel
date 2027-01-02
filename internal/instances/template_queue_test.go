package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
)

type templateQueueCaps struct{ cloneCapsNode }

func (n templateQueueCaps) ListCapabilities(ctx context.Context, in *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	list, err := n.cloneCapsNode.ListCapabilities(ctx, in, opts...)
	if err != nil {
		return nil, err
	}
	for _, p := range list.Plugins {
		switch p.PluginId {
		case instancewire.Files:
			p.Actions = append(p.Actions, &pb.Action{Name: templateSyncSubmit}, &pb.Action{Name: "file.syncBoundDirectory", Asynchronous: true}, &pb.Action{Name: templateSyncRecheck})
		case instancewire.Native:
			for _, a := range p.Actions {
				if a.Name == "instance.save" {
					a.InputSchema.Fields["properties"].GetStructValue().Fields["createId"] = structpb.NewStructValue(&structpb.Struct{Fields: map[string]*structpb.Value{"type": structpb.NewStringValue("string"), "format": structpb.NewStringValue("uuid")}})
				}
			}
		}
	}
	return list, nil
}

type templateQueueGateway struct {
	cleanupGateway
	block func(context.Context)
}

func (w templateQueueGateway) Capabilities(ctx context.Context, node string) (instancewire.Caps, error) {
	if w.block != nil {
		w.block(ctx)
	}
	return w.cleanupGateway.Capabilities(ctx, node)
}

func (w templateQueueGateway) List(context.Context, string, string) ([]instancewire.Snapshot, error) {
	return []instancewire.Snapshot{w.snap}, nil
}

func templateQueueFixture(t *testing.T) (cloneFixture, templateQueueGateway) {
	t.Helper()
	f := newCloneFixture(t, false)
	templateMultiMode(t, f.s)
	caps := instancewire.New(func(_ context.Context, _ string, fn func(store.Node, *agentclient.Client) error) error {
		return fn(store.Node{ID: f.source.NodeID}, &agentclient.Client{Node: templateQueueCaps{}, Plugins: cloneCapsInventory{}, Invoke: cloneProbes(t)})
	})
	g := templateQueueGateway{cleanupGateway: cleanupGateway{lifecycleWire: f.wire, caps: caps}}
	od := f.wire.call
	f.wire.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case templateDirectoryCapabilities:
			return map[string]any{"nodeId": f.source.NodeID, "generation": cloneGeneration, "cloneRequireFiles": true, "syncBoundDirectoryVersion": float64(1)}, nil
		case fileAction:
			return map[string]any{"entries": []any{map[string]any{"name": "server.cfg", "kind": "file", "size": "3"}}}, nil
		}
		return od(action, key, in)
	}
	f.s.wire = g
	return f, g
}

func templateQueueSeedRoot(t *testing.T, f cloneFixture) (store.Node, Directory) {
	t.Helper()
	node, err := f.s.db.Node(t.Context(), f.source.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	path := "/srv/file/.gsm-instance-templates/node"
	root := Directory{Path: path, Binding: cloneHostBinding(path), Owned: true}
	raw, err := json.Marshal(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.db.SetInstanceTemplateRoot(t.Context(), node.ID, node.Registration, raw); err != nil {
		t.Fatal(err)
	}
	return node, root
}

func TestTemplateQueueReturnsOriginalWhilePreflightIsBlocked(t *testing.T) {
	f, gateway := templateQueueFixture(t)
	_, root := templateQueueSeedRoot(t, f)
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var unblock sync.Once
	defer unblock.Do(func() { close(release) })
	gateway.block = func(ctx context.Context) {
		once.Do(func() {
			close(entered)
			select {
			case <-release:
			case <-ctx.Done():
			}
		})
	}
	f.s.wire = gateway
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	in := TemplateNewInput{RequestID: operationID(), Name: "克隆模板"}
	v, err := f.s.CloneInstanceToTemplate(ctx, f.admin, f.source.ID, in)
	if err != nil || v.Status != opPending || v.ID != in.RequestID || f.knobs.submits != 0 {
		t.Fatalf("受理不应访问节点：%+v %v", v, err)
	}
	done := make(chan error, 1)
	go func() { done <- f.s.advanceTemplateRequest(ctx, in.RequestID) }()
	select {
	case <-entered:
	case err := <-done:
		t.Fatalf("预检没有进入节点操作：%v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	read := make(chan error, 1)
	go func() {
		v, err := f.s.Operation(ctx, f.admin, in.RequestID)
		if err == nil && v.Status == opRunning {
			v, err = f.s.CloneInstanceToTemplate(ctx, f.admin, f.source.ID, in)
			if err == nil && v.Status == opRunning && v.ID == in.RequestID {
				read <- nil
				return
			}
		}
		read <- errors.New("未即时取得运行中的原回执")
	}()
	select {
	case err := <-read:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("查询和幂等重试不应等待节点预检")
	}
	unblock.Do(func() { close(release) })
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, in.RequestID)
	if err != nil || op.TemplateRequest != nil || op.TemplatePlan == nil || op.TemplatePlan.To.Path != root.Path+"/"+in.RequestID {
		t.Fatalf("原号未晋升为文件任务：%+v %v", op.OperationView, err)
	}
	var runs sync.WaitGroup
	for range 2 {
		runs.Go(func() { _ = f.s.advanceTemplateOperation(ctx, op) })
	}
	runs.Wait()
	if f.knobs.submits != 1 {
		t.Fatalf("同一原任务派发 %d 次", f.knobs.submits)
	}
	if tasks, err := f.s.db.ListTasks(ctx, f.admin.User.ID, 0, 10); err != nil || len(tasks) != 1 ||
		!strings.Contains(tasks[0].Message, in.RequestID) || tasks[0].Type != "instance.template.cloneinstancetotemplate" {
		t.Fatalf("原请求应只产生一条任务卡：%+v %v", tasks, err)
	}
}

func TestTemplateQueueUpdatePreviewAndReinstall(t *testing.T) {
	f, _ := templateQueueFixture(t)
	node, root := templateQueueSeedRoot(t, f)
	tpl := operationID()
	from := Directory{Path: root.Path + "/" + tpl, Binding: cloneHostBinding(root.Path + "/" + tpl)}
	ctx := t.Context()
	blob, err := encodeTemplateData(from, TemplateSource{Kind: "empty"}, &TemplateSpec{Mode: "pty", Config: f.wire.snap.Config})
	if err != nil {
		t.Fatal(err)
	}
	row := store.InstanceTemplateRow{ID: tpl, NodeID: node.ID, Registration: node.Registration, Name: "维护模板", WorkDir: from.Path, Status: "ready", Version: 1, UpdatedAt: f.s.now(), Data: blob}
	r := f.source
	r.ID, r.RemoteID, r.WorkDir = operationID(), operationID(), "/srv/instances/linked"
	r.Directories = []Directory{{Path: r.WorkDir, Binding: cloneHostBinding(r.WorkDir), Owned: true}}
	seed := store.InstanceTemplateOperationRow{ID: operationID(), NodeID: node.ID, Registration: node.Registration, InstanceID: r.ID, TemplateID: tpl}
	if err := f.s.db.ReserveInstanceTemplateOperation(ctx, seed, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), nil, nil }); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.db.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: seed, Status: "completed", Data: []byte(`{}`), Publish: &row, Instance: portTarget(r), InstanceData: raw}); err != nil {
		t.Fatal(err)
	}
	f.wire.snap.ID, f.wire.snap.Config["cwd"] = r.RemoteID, r.WorkDir
	preview := TemplateMaintenancePreviewInput{RequestID: operationID(), Mode: "update"}
	if v, err := f.s.PreviewInstanceTemplateMaintenance(ctx, f.admin, r.ID, preview); err != nil || v.Status != opPending || v.TemplatePreview != nil {
		t.Fatal(v, err)
	}
	if err := f.s.advanceTemplateRequest(ctx, preview.RequestID); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.Operation(ctx, f.admin, preview.RequestID)
	if err != nil || got.Status != opCompleted || got.TemplatePreview == nil || got.TemplatePreview.WorkDir != r.WorkDir || f.knobs.submits != 0 {
		t.Fatal(got, err)
	}
	if logs, err := f.history.List(ctx, 0, 0, 10); err != nil || len(logs) != 0 {
		t.Fatal(logs, err)
	}
	other := f.admin
	other.SessionID = "other-session"
	update := TemplateConfirmInput{RequestID: operationID(), Mode: "update", Confirmation: got.TemplatePreview.Confirmation}
	forged := update
	forged.Confirmation = preview.RequestID + "." + operationID()
	if _, err := f.s.MaintainInstanceTemplate(ctx, f.admin, r.ID, forged); !errors.Is(err, ErrConflict) {
		t.Fatalf("操作原号不等于预览确认凭证：%v", err)
	}
	if _, err := f.s.MaintainInstanceTemplate(ctx, other, r.ID, update); !errors.Is(err, ErrConflict) {
		t.Fatalf("不得跨会话使用预览：%v", err)
	}
	if _, err := f.s.MaintainInstanceTemplate(ctx, f.admin, r.ID, update); err != nil {
		t.Fatal(err)
	}
	if err := f.s.advanceTemplateRequest(ctx, update.RequestID); err != nil {
		t.Fatal(err)
	}
	op, err := f.s.readOperation(ctx, update.RequestID)
	if err != nil || op.TemplatePlan == nil || op.TemplateRequest != nil || op.Status != opPending {
		t.Fatal(op.OperationView, err)
	}
	got, err = f.s.Operation(ctx, f.admin, preview.RequestID)
	if err != nil || got.TemplatePreview != nil {
		t.Fatal("已消费预览不能重用", got, err)
	}
	if err := f.s.finishTemplateOperation(ctx, &op, opFailed, "测试释放占用", false); err != nil {
		t.Fatal(err)
	}
	noPreview := TemplateConfirmInput{RequestID: operationID(), Mode: "reinstall", InstanceVersion: r.Version, TemplateVersion: row.Version}
	if _, err := f.s.MaintainInstanceTemplate(ctx, f.admin, r.ID, noPreview); !errors.Is(err, ErrInvalid) {
		t.Fatal("重装必须明确确认", err)
	}
	noPreview.Confirmed = true
	if _, err := f.s.MaintainInstanceTemplate(ctx, f.admin, r.ID, noPreview); err != nil {
		t.Fatal(err)
	}
	r.Version++
	if err := f.s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := f.s.advanceTemplateRequest(ctx, noPreview.RequestID); err != nil {
		t.Fatal(err)
	}
	got, err = f.s.Operation(ctx, f.admin, noPreview.RequestID)
	if err != nil || got.Status != opFailed || !strings.Contains(got.Message, "已变化") || f.knobs.submits != 0 {
		t.Fatal(got, err)
	}
	noPreview.RequestID, noPreview.InstanceVersion = operationID(), r.Version
	if _, err := f.s.MaintainInstanceTemplate(ctx, f.admin, r.ID, noPreview); err != nil {
		t.Fatal(err)
	}
	if err := f.s.advanceTemplateRequest(ctx, noPreview.RequestID); err != nil {
		t.Fatal(err)
	}
	op, err = f.s.readOperation(ctx, noPreview.RequestID)
	if err != nil || op.TemplatePlan == nil || op.TemplatePlan.BackupScope == "" || templateSyncInput(op)["mode"] != "replaceContents" {
		t.Fatal(op.OperationView, err)
	}
}

func TestTemplateQueueCreatePreflightFailurePersists(t *testing.T) {
	f, _ := templateQueueFixture(t)
	node, root := templateQueueSeedRoot(t, f)
	ctx := t.Context()
	tpl := operationID()
	from := Directory{Path: root.Path + "/" + tpl, Binding: cloneHostBinding(root.Path + "/" + tpl)}
	data, err := encodeTemplateData(from, TemplateSource{Kind: "empty"}, &TemplateSpec{Mode: "pty", Config: f.wire.snap.Config})
	if err != nil {
		t.Fatal(err)
	}
	seed := store.InstanceTemplateOperationRow{ID: operationID(), NodeID: node.ID, Registration: node.Registration, TemplateID: tpl}
	if err := f.s.db.ReserveInstanceTemplateOperation(ctx, seed, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), nil, nil }); err != nil {
		t.Fatal(err)
	}
	row := store.InstanceTemplateRow{ID: tpl, NodeID: node.ID, Registration: node.Registration, Name: "模板", WorkDir: from.Path, Status: "ready", Version: 1, UpdatedAt: f.s.now(), Data: data}
	if err := f.s.db.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: seed, Status: "completed", Data: []byte(`{}`), Publish: &row}); err != nil {
		t.Fatal(err)
	}
	old := f.wire.call
	f.wire.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "file.resolveDirectory" {
			return nil, status.Error(codes.DeadlineExceeded, "模拟节点超时")
		}
		return old(action, key, in)
	}
	in := TemplateCreateInstanceInput{TemplateVersion: row.Version, CreateInput: CreateInput{RequestID: operationID(), NodeID: node.ID, Name: "新实例", Mode: "pty", WorkDir: "/srv/instances/new", CreateDirectory: true, Config: map[string]any{"mode": "pty", "startCommand": "java -jar server.jar"}}}
	if v, err := f.s.CreateInstanceFromTemplate(ctx, f.admin, node.ID, tpl, in); err != nil || v.Status != opPending || v.InstanceID != "" {
		t.Fatal(v, err)
	}
	// 模拟服务重启：同一数据库的新服务只读原意图，不依赖原 HTTP 请求或内存凭证。
	restarted := New(f.s.db, f.s.wire, nil, nil)
	if err := restarted.advanceTemplateRequest(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	if v, err := restarted.Operation(ctx, f.admin, in.RequestID); err != nil || v.Status != opFailed || !strings.Contains(v.Message, "超时") || f.knobs.submits != 0 {
		t.Fatal(v, err)
	}
	// 用户修正原因后可提交新的原号；前一笔失败不会占住模板、实例名称或工作目录。
	f.wire.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "file.resolveDirectory" && in["path"] == "/srv/instances/new" {
			return nil, status.Error(codes.NotFound, "新工作目录尚未创建")
		}
		return old(action, key, in)
	}
	in.RequestID = operationID()
	if _, err := restarted.CreateInstanceFromTemplate(ctx, f.admin, node.ID, tpl, in); err != nil {
		t.Fatal(err)
	}
	if err := restarted.advanceTemplateRequest(ctx, in.RequestID); err != nil {
		t.Fatal(err)
	}
	op, err := restarted.readOperation(ctx, in.RequestID)
	if err != nil || op.TemplateRequest != nil || op.TemplatePlan == nil || op.TemplatePlan.To.Path != in.WorkDir || op.CatalogRecord == nil || op.CatalogRecord.ID == "" {
		t.Fatalf("从模板创建应在原号上晋升为目录复制及实例保存：%+v %v", op.OperationView, err)
	}
}
