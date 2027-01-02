package instances

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"strings"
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
)

type templateRecoveryWire struct {
	*lifecycleWire
	caps instancewire.Caps
}

func (w templateRecoveryWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return w.caps, nil
}

func TestTemplateInstanceSaveRecoveryUsesOriginalID(t *testing.T) {
	s, worker, r, _ := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	ctx := t.Context()
	if _, _, err := s.db.SetPanelNodeMode(ctx, store.MultiNode); err != nil {
		t.Fatal(err)
	}
	n, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	oldPath := "/srv/templates/original"
	newPath := "/srv/instances/new"
	dir := func(path string) Directory {
		return Directory{Path: path, Owned: true, Binding: cloneHostBinding(path)}
	}
	create := store.InstanceTemplateOperationRow{ID: operationID(), NodeID: n.ID, Registration: n.Registration, TemplateID: operationID()}
	data, err := encodeTemplateData(dir(oldPath), TemplateSource{Kind: "empty"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.ReserveInstanceTemplateOperation(ctx, create, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte(`{"status":"pending"}`), nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	row := store.InstanceTemplateRow{ID: create.TemplateID, NodeID: n.ID, Registration: n.Registration, Name: "模板", WorkDir: oldPath, Status: "ready", Version: 1, UpdatedAt: s.now(), Data: data}
	if err := s.db.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: create, Status: "completed", Data: []byte(`{"status":"completed"}`), Publish: &row}); err != nil {
		t.Fatal(err)
	}
	r.ID, r.RemoteID, r.WorkDir, r.Name = operationID(), "", newPath, "新实例"
	r.Directories = []Directory{dir(newPath)}
	r.FileWorkProof = r.Directories[0].Binding["proof"].(map[string]any)
	c := instancewire.Caps{OS: "linux", DirectoryBinding: true, DirectoryGeneration: cloneGeneration}
	op := s.newTemplateOperation(a, r, n, c, operationID(), row.ID, templateInstantiate, "fixed")
	op.RemoteID = operationID()
	op.CatalogRecord = &r
	p := op.TemplatePlan
	p.Name, p.TemplateVersion, p.From, p.To = row.Name, 1, dir(oldPath), dir(newPath)
	p.Config = map[string]any{"mode": "pty", "program": newPath + "/game", "args": []any{}, "cwd": newPath}
	addStep(&op, instancewire.CloneDirectorySubmit, newPath)
	addStep(&op, cloneSaveAction, r.Name)
	if err := s.db.ReserveInstanceTemplateOperation(ctx, op.templateOperationRow(), portTarget(r), "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte(`{"status":"pending"}`), nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	op.Status, op.Steps[0].Status, op.Steps[1].Status = opRunning, opCompleted, opRunning
	if err := s.writeOperation(ctx, &op, false); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.db.InstanceTemplateCreating(ctx, n.ID, op.RemoteID); err != nil || !pending {
		t.Fatalf("未知保存期间外部实例清单不能抢注预分配编号：%v %v", pending, err)
	}
	worker.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action != "file.resolveDirectory" || str(input, "path") != newPath {
			t.Fatalf("恢复只应核对原对象，而非重新保存：%s %v", action, input)
		}
		return map[string]any{"nodeId": n.ID, "binding": dir(newPath).Binding}, nil
	}
	s.wire = templateRecoveryWire{worker, c}
	worker.snap = instancewire.Snapshot{ID: operationID(), Mode: r.Mode, State: "stopped", Name: r.Name, Revision: 1, Config: p.Config}
	if err := s.advanceTemplateOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Instance(ctx, r.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("其他实例的快照不能当成原保存回执：%v", err)
	}
	worker.snap.ID = op.RemoteID
	if err := s.advanceTemplateOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	link, err := s.db.InstanceTemplateLink(ctx, r.ID)
	if err != nil || link.ID != row.ID {
		t.Fatalf("原实例的可信回执应发布同节点绑定：%+v %v", link, err)
	}
	view, err := s.Operation(ctx, a, op.ID)
	if err != nil || view.Status != opCompleted || view.InstanceID != r.ID {
		t.Fatalf("原任务编号应显示完成：%+v %v", view, err)
	}
}

func TestTemplateRelocationPreservesOpaqueCommandAndExternalPath(t *testing.T) {
	os := "windows"
	from, to := `C:\Games\Template`, `D:\Instances\New`
	config := map[string]any{"mode": "native", "program": `C:\games\template\Bin\Game.EXE`, "args": []any{
		`C:\Games\Template\Config\Server.Txt`, `/C`, `C:\Games\Template\script.ps1 && del somewhere`, `C:\Games\Another\data`,
	}}
	got := templateRelocate(os, from, to, config)
	args := templateArray(got["args"])
	if got["program"] != `D:\Instances\New\Bin\Game.EXE` || args[0] != `D:\Instances\New\Config\Server.Txt` || args[2] != templateArray(config["args"])[2] || args[3] != templateArray(config["args"])[3] {
		t.Fatalf("仅结构化工作目录路径可以重定位：%v", got)
	}
}

func TestTemplateDockerCloneRetainsRuntimeAndRebasesOnlyHostMounts(t *testing.T) {
	const source, template, target = "/srv/game", "/srv/templates/example", "/srv/instances/new"
	snapshot := map[string]any{
		"mode": "docker", "image": "ghcr.io/example/game:stable", "networkMode": "bridge",
		"workingDir": source, "args": []any{"/bin/sh", "-ec", `exec ./run "$@"`, "", source + "/container-only"},
		"env": map[string]any{"GAME": "name with spaces"}, "limits": map[string]any{"memoryBytes": "7340033"},
		"cpuCores": []any{1, 3}, "remoteId": "source-instance",
		"ports": []any{
			map[string]any{"hostPort": 30001, "containerPort": 27015, "protocol": "udp"},
			map[string]any{"hostPort": 30002, "containerPort": 27016, "hostIp": "127.0.0.1"},
		},
		"mounts": []any{
			map[string]any{"source": source, "target": source},
			map[string]any{"source": source + "/cfg&mods", "target": "/mods", "readOnly": true},
			map[string]any{"source": source + "-other", "target": "/outside"},
		},
	}
	before, err := catalogConfigDigest("docker", snapshot)
	if err != nil {
		t.Fatal(err)
	}
	r := Record{Mode: "docker", Provider: instancewire.Docker, StopInput: "stop", Ports: &ports.Saved{
		Digest: before, Assignments: []ports.Assignment{{Port: 30001}, {Port: 30002}},
		Auto: []ports.Mapping{{Container: 27015, Host: 30001, Protocol: ports.UDP}},
	}}
	clone, err := cloneConfigTemplate(r, snapshot, false)
	if err != nil {
		t.Fatal(err)
	}
	spec := templateSpecFromConfig(r.Mode, "", r.StopInput, source, "linux", clone)
	spec.Config = templateRelocate("linux", source, template, spec.Config)
	for _, field := range []string{"image", "networkMode", "workingDir", "args", "env", "limits", "cpuCores"} {
		if !reflect.DeepEqual(spec.Config[field], snapshot[field]) {
			t.Fatalf("容器运行字段 %s 不应在克隆时修改：%v", field, spec.Config[field])
		}
	}
	rows := templateArray(spec.Config["ports"])
	if spec.StopInput != "stop" || spec.Config["remoteId"] != nil || rows[0].(map[string]any)["autoHostPort"] != true ||
		!reflect.DeepEqual(rows[1], templateArray(snapshot["ports"])[1]) {
		t.Fatalf("只重新分配自动端口，保留固定端口和停服输入，不复制实例身份：%+v", spec)
	}
	for _, useWorkDir := range []bool{false, true} {
		cfg := templateRelocate("linux", template, target, spec.Config)
		if useWorkDir {
			cfg["mounts"].([]any)[0] = map[string]any{"useWorkDir": true, "target": source}
		}
		cfg, err = catalogWithDirectory("linux", "docker", "/new", target, cfg)
		want := []any{
			map[string]any{"source": target, "target": source},
			map[string]any{"source": target + "/cfg&mods", "target": "/mods", "readOnly": true},
		}
		if err != nil || !reflect.DeepEqual(cfg["mounts"], want) || !reflect.DeepEqual(cfg["args"], snapshot["args"]) {
			t.Fatalf("原模板路径或工作目录标记都须只迁移宿主挂载，且不共享外部目录：%v %v", cfg, err)
		}
	}
	if after, err := catalogConfigDigest("docker", snapshot); err != nil || before != after {
		t.Fatal("克隆不得修改源快照")
	}
}

func TestTemplateImageReferenceAcceptsLocalAliasesOnly(t *testing.T) {
	const previous = "docker.io/library/ubuntu:22.04"
	for _, alias := range []string{"ubuntu:22.04", "library/ubuntu:22.04", "index.docker.io/ubuntu:22.04"} {
		if err := validateTemplateImage(t.Context(), nil, "node", instancewire.Caps{Images: []string{alias}}, previous, ""); err != nil {
			t.Fatalf("同一本机镜像 %q 被误拒：%v", alias, err)
		}
	}
	for _, ref := range []string{"ghcr.io/library/ubuntu:22.04", "localhost:5000/ubuntu:22.04", "ubuntu:24.04", "ubuntu"} {
		if err := validateTemplateImage(t.Context(), nil, "node", instancewire.Caps{Images: []string{previous}}, ref, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("不同仓库或标签不能冒充本机镜像：%q %v", ref, err)
		}
	}
	if err := validateTemplateImage(t.Context(), nil, "node", instancewire.Caps{Images: []string{"ghcr.io/acme/game:latest"}}, "ghcr.io/acme/game", ""); err != nil {
		t.Fatalf("明确指定仓库时也应识别默认标签：%v", err)
	}
	if err := validateTemplateImage(t.Context(), nil, "node", instancewire.Caps{}, previous, previous); err != nil {
		t.Fatalf("编辑模板时可保留既有引用：%v", err)
	}
	if err := validateTemplateImage(t.Context(), nil, "node", instancewire.Caps{}, previous, ""); err == nil || !strings.Contains(err.Error(), "未列出") {
		t.Fatalf("创建时未核实的镜像不能被当作本机镜像：%v", err)
	}
}

type templateImageInspectCaps struct{ cloneCapsNode }

func (n templateImageInspectCaps) ListCapabilities(ctx context.Context, in *emptypb.Empty, opts ...grpc.CallOption) (*pb.CapabilityList, error) {
	list, err := n.cloneCapsNode.ListCapabilities(ctx, in, opts...)
	if err != nil {
		return nil, err
	}
	for _, c := range list.Plugins {
		if c.PluginId == instancewire.Docker {
			c.Actions = append(c.Actions, &pb.Action{Name: "image.inspect"})
		}
	}
	return list, nil
}

func TestTemplateImageVerifiesUnlistedTagOnNode(t *testing.T) {
	const ref = "ghcr.io/acme/game:latest"
	_, worker, node, _ := newLifecycle(t)
	conn := instancewire.New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: node.NodeID}, &agentclient.Client{
			Node: templateImageInspectCaps{cloneCapsNode{docker: true}}, Plugins: cloneCapsInventory{}, Invoke: cloneProbes(t),
		})
	})
	caps, err := conn.Capabilities(t.Context(), node.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, responseRef string
		err               error
		want              codes.Code
	}{
		{"本机存在", ref, nil, codes.OK},
		{"回执串号", "docker.io/acme/game:latest", nil, codes.Unknown},
		{"本机不存在", "", status.Error(codes.NotFound, "没有镜像"), codes.Unknown},
		{"节点不可用", "", status.Error(codes.Unavailable, "节点离线"), codes.Unavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worker.call = func(action, _ string, in map[string]any) (map[string]any, error) {
				if action != "image.inspect" || in["reference"] != ref {
					t.Fatalf("只应向该节点核对原仓库的实际镜像：%s %v", action, in)
				}
				return map[string]any{"reference": tc.responseRef, "engineId": "engine", "id": "sha256:" + strings.Repeat("a", 64)}, tc.err
			}
			err := validateTemplateImage(t.Context(), worker, node.NodeID, caps, "ghcr.io/acme/game", "")
			if status.Code(err) != tc.want || tc.want == codes.Unknown && !errors.Is(err, ErrInvalid) {
				t.Fatalf("本机核验结果错误：%v", err)
			}
		})
	}
}

func TestTemplateConfirmationRejectsForeignSessionAndChangedScope(t *testing.T) {
	s, _, r, now := newLifecycle(t)
	a, _ := lifecycleAdmin(t, s)
	op := operationRecord{OperationView: OperationView{Action: templateDelete, TemplateID: "template", InstanceID: r.ID}, NodeID: r.NodeID,
		TemplatePlan: &templateOperation{TemplateVersion: 1, To: Directory{Path: r.WorkDir}}}
	p := s.templatePreview(a, op, 0)
	if p.InstanceCount == nil || s.checkTemplateConfirmation(a, op, p.Confirmation, 0) != nil {
		t.Fatal("删除模板确认必须包括绑定数且只适用于原操作")
	}
	other := a
	other.SessionID += "-different"
	if s.checkTemplateConfirmation(other, op, p.Confirmation, 0) == nil {
		t.Fatal("另一会话可使用原确认")
	}
	op.TemplatePlan.TemplateVersion++
	if s.checkTemplateConfirmation(a, op, p.Confirmation, 0) == nil {
		t.Fatal("版本漂移后仍认可原确认")
	}
	op.TemplatePlan.TemplateVersion--
	*now = now.Add(4 * time.Minute)
	if s.checkTemplateConfirmation(a, op, p.Confirmation, 0) == nil {
		t.Fatal("过期确认仍被接受")
	}
}
