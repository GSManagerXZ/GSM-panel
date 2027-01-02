package instances

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// templateTestDirs 模拟节点文件插件对模板固定根与目标目录的绑定回执；只支持本测试需要的两种动作。
type templateTestDirs struct {
	node, generation, start, fileRoot string
	creates                           []templateTestCreate
	identity                          func(path string) string
}

type templateTestCreate struct{ request, path string }

func newTemplateTestDirs(node string) *templateTestDirs {
	return &templateTestDirs{node: node, generation: "root-1", start: "/base", fileRoot: "/auth-root"}
}

func (d *templateTestDirs) reply(action, request string, in map[string]any) (map[string]any, error) {
	entered, view := catalogString(in, "path"), catalogString(in, "view")
	if action == "file.createBoundDirectory" {
		d.creates = append(d.creates, templateTestCreate{request: request, path: entered})
	}
	return map[string]any{"nodeId": d.node, "binding": d.binding(entered, view)}, nil
}

func (d *templateTestDirs) binding(entered, view string) map[string]any {
	host, file := entered, d.fileRoot+strings.TrimPrefix(entered, d.start)
	if view == "file" {
		host, file = d.start, entered
	}
	identity := host
	if d.identity != nil {
		identity = d.identity(entered)
	}
	return map[string]any{
		"hostPath": host, "filePath": file, "generation": d.generation,
		"proof":     map[string]any{"identity": identity, "birth": "1"},
		"canRemove": true,
	}
}

func (d *templateTestDirs) nodeRoot() string {
	return catalogJoin("linux", catalogJoin("linux", d.start, templateNamespace), d.node)
}

func (d *templateTestDirs) leaf(requestID string) string {
	return catalogJoin("linux", d.nodeRoot(), requestID)
}

func (d *templateTestDirs) capabilities() map[string]any {
	return map[string]any{"nodeId": d.node, "generation": d.generation, "cloneRequireFiles": true}
}

// templateSeedRoot 预置已核实的固定节点模板根；节点首次初始化根时还会清点同节点全部实例，这里只验证部署流。
func templateSeedRoot(t *testing.T, s *Service, dirs *templateTestDirs) {
	t.Helper()
	ctx := t.Context()
	node, err := s.db.Node(ctx, dirs.node)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(Directory{Path: dirs.nodeRoot(), Binding: dirs.binding(dirs.nodeRoot(), "host")})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.SetInstanceTemplateRoot(ctx, dirs.node, node.Registration, data); err != nil {
		t.Fatal(err)
	}
}

func templateMultiMode(t *testing.T, s *Service) {
	t.Helper()
	if _, _, err := s.db.SetPanelNodeMode(t.Context(), store.MultiNode); err != nil {
		t.Fatal(err)
	}
}

// jsonMap 按落盘回执的数字类型（float64）还原期望配置，避免与内存里的 int 直接比较。
func jsonMap(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSteamTemplateDeploymentRegistersTemplateWithoutInstance(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	templateMultiMode(t, s)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "root-1", "/auth-root"
	dirs := newTemplateTestDirs(req.NodeID)
	templateSeedRoot(t, s, dirs)
	var payload map[string]any
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "environment.get":
			return map[string]any{"ready": true, "platform": w.c.OS, "imageId": "sha256:local", "rootLayout": true}, nil
		case "file.directoryCapabilities":
			return dirs.capabilities(), nil
		case "file.resolveDirectory", "file.createBoundDirectory":
			return dirs.reply(action, key, in)
		case fileAction:
			return map[string]any{"entries": []any{}}, nil
		default:
			t.Fatalf("模板部署不应同步调用 %s", action)
			return nil, nil
		}
	}
	w.submit = func(action, id string, in map[string]any) (string, error) {
		payload = in
		return w.task.TaskID, nil
	}
	req.Destination, req.Directory, req.Name = "template", "", "Rust 模板"
	leaf := dirs.leaf(req.RequestID)
	v, err := s.StartSteam(ctx, a, req)
	if err != nil || v.Destination != "template" || v.TemplateID != req.RequestID || v.InstanceID != "" || v.Phase != "pending" || w.submits != 1 {
		t.Fatalf("模板部署受理回执：%+v %v 提交次数=%d", v, err, w.submits)
	}
	game, _ := payload["game"].(map[string]any)
	if game["directory"] != leaf || game["action"] != "install" {
		t.Fatalf("节点下载目标不是模板目录：%+v", payload)
	}
	if len(dirs.creates) != 1 || dirs.creates[0].path != leaf || dirs.creates[0].request != req.RequestID {
		t.Fatalf("模板目录应只按原请求编号独占创建一次：%+v", dirs.creates)
	}
	row, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil || row.InstanceID != "" || row.DirectoryKey != catalogPathKey("linux", leaf) {
		t.Fatalf("模板部署回执不得占用实例身份：%+v %v", row, err)
	}
	if records, err := s.all(ctx); err != nil || len(records) != 0 {
		t.Fatalf("模板部署不应登记实例：%+v %v", records, err)
	}
	if again, err := s.StartSteam(ctx, a, req); err != nil || again != v || w.submits != 1 || len(dirs.creates) != 1 {
		t.Fatalf("按原编号重放应返回原回执：%+v %v", again, err)
	}
	moved := req
	moved.Destination = "instance"
	if _, err := s.StartSteam(ctx, a, moved); !errors.Is(err, ErrConflict) {
		t.Fatalf("换目的地复用原请求号必须冲突：%v", err)
	}
	// 普通实例部署不得把模板目录用作工作目录。
	instanceCall := req
	instanceCall.RequestID, instanceCall.Destination, instanceCall.Directory, instanceCall.Name = operationID(), "", leaf, "普通实例"
	if _, err := s.StartSteam(ctx, a, instanceCall); !errors.Is(err, ErrInvalid) || w.submits != 1 || len(dirs.creates) != 1 {
		t.Fatalf("普通部署使用模板命名空间必须拒绝：%v", err)
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": leaf, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	tpl, err := s.db.InstanceTemplate(ctx, req.NodeID, req.RequestID)
	if err != nil || tpl.Status != "ready" || tpl.Version != 1 || tpl.Name != req.Name || tpl.WorkDir != leaf || tpl.InstanceCount != 0 {
		t.Fatalf("模板登记：%+v %v", tpl, err)
	}
	data, err := decodeTemplateData(tpl)
	if err != nil || data.Source.Kind != "steam" || data.Source.Label == "" || data.Spec == nil || data.Spec.Mode != "docker" ||
		data.Spec.Config["mode"] != "docker" || data.Spec.Config["mounts"] == nil || data.Directory.Path != leaf || data.Directory.Binding == nil {
		t.Fatalf("模板运行规格或目录证明：%+v %v", data, err)
	}
	got, err := s.SteamStatus(ctx, a, req.RequestID)
	if err != nil || got.Phase != "succeeded" || got.Destination != "template" || got.TemplateID != req.RequestID || got.InstanceID != "" {
		t.Fatalf("模板部署终态回执：%+v %v", got, err)
	}
	if entries, err := s.history.List(ctx, 0, 0, 10); err != nil || len(entries) != 1 || entries[0].Operation != "deployAsInstanceTemplate" ||
		entries[0].Outcome != "success" || !strings.Contains(entries[0].OperationLabel, req.Name) {
		t.Fatalf("模板部署审计：%+v %v", entries, err)
	}
	if records, err := s.all(ctx); err != nil || len(records) != 0 {
		t.Fatalf("模板部署完成后仍不得登记实例：%+v %v", records, err)
	}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil || w.submits != 1 {
		t.Fatalf("已完成模板部署不得重发：%v %d", err, w.submits)
	}
	view, err := s.GetInstanceTemplate(ctx, a, req.NodeID, tpl.ID)
	if err != nil || view.Steam == nil || view.Steam.AppID != "258550" || view.Steam.Branch != "public" || view.Steam.RequiresAccount {
		t.Fatalf("已有模板从原部署回执识别 Steam 游戏：%+v %v", view.Steam, err)
	}
	// 模拟旧面板已建实例：只有绑定，没有实例市场标识与 Steam 维护绑定。
	r := Record{ID: operationID(), NodeID: tpl.NodeID, Provider: instancewire.Docker, RemoteID: operationID(), Name: "已有实例"}
	seed := store.InstanceTemplateOperationRow{ID: operationID(), NodeID: tpl.NodeID, Registration: tpl.Registration, InstanceID: r.ID, TemplateID: tpl.ID}
	if err := s.db.ReserveInstanceTemplateOperation(ctx, seed, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) { return []byte(`{}`), nil, nil }); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: seed, Status: "completed", Data: []byte(`{}`), Instance: portTarget(r), InstanceData: raw}); err != nil {
		t.Fatal(err)
	}
	for _, admin := range []bool{true, false} {
		v := s.catalogView(r, admin, nil, w.c)
		if err := s.steamProjection(ctx, &v, admin); err != nil || v.MarketGameID != "steam:Rust" || v.MarketGameName == "" ||
			v.SteamAppID != "" || v.SteamAccountID != "" || admin && (v.SteamMaintenanceAvailable == nil || *v.SteamMaintenanceAvailable) ||
			!admin && v.SteamMaintenanceAvailable != nil {
			t.Fatalf("已有派生实例应恢复展示，但不继承 Steam 实例维护：%+v %v", v, err)
		}
	}
	// 两个不同请求竞争同一模板，最多一项受理。原部署和派生实例记录都不能被更新任务改写。
	var wg sync.WaitGroup
	start := make(chan struct{})
	winners := make(chan string, 2)
	failures := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			<-start
			in := TemplateSteamUpdateInput{RequestID: operationID(), Version: view.Version}
			accepted, err := s.UpdateInstanceTemplateSteam(ctx, a, tpl.NodeID, tpl.ID, in)
			if err == nil && accepted.ID == in.RequestID && accepted.Status == opPending {
				winners <- in.RequestID
				return
			}
			failures <- err
		})
	}
	close(start)
	wg.Wait()
	if len(winners) != 1 || len(failures) != 1 || !errors.Is(<-failures, ErrConflict) {
		t.Fatal("同模板并发更新必须只受理一个请求")
	}
	key := <-winners
	if _, _, changed, err := s.db.ReleaseTask(ctx, 0, "instance-op:"+key); changed || !errors.Is(err, store.ErrTaskReleaseUnsupported) {
		t.Fatalf("结果未知前不允许解除模板上传与更新互斥：%v %v", changed, err)
	}
	op, err := s.readOperation(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	// 模拟节点已接受但提交响应丢失，恢复时只能用原提交键读取（不提供任务 ID）。
	op.Status, op.Steps[0].Status = opRunning, opRunning
	if err := s.writeOperation(ctx, &op, false); err != nil {
		t.Fatal(err)
	}
	w.readTask = func(node, request, id string) (instancewire.TaskResult, error) {
		if node != tpl.NodeID || request != op.Steps[0].RequestID || id != "" {
			t.Fatalf("未按原键核对：%s %s %s", node, request, id)
		}
		result := jsonMap(t, w.task.Result)
		result["branch"] = "public"
		return instancewire.TaskResult{TaskID: operationID(), State: "succeeded", Result: result}, nil
	}
	if err := s.advanceTemplateOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	gotOp, err := s.Operation(ctx, a, key)
	if err != nil || gotOp.Status != opCompleted || gotOp.TemplateID != tpl.ID || gotOp.InstanceID != "" || w.submits != 1 {
		t.Fatalf("原 Steam 更新已核实且未重发：%+v %v 提交次数 %d", gotOp, err, w.submits)
	}
	updated, err := s.db.InstanceTemplate(ctx, tpl.NodeID, tpl.ID)
	if err != nil || updated.Version != 2 || updated.InstanceCount != 1 || !bytes.Equal(updated.Data, tpl.Data) {
		t.Fatalf("本次只更新模板文件及版本，不改模板资料/绑定：%+v %v", updated, err)
	}
	if loaded, err := s.load(ctx, r.ID); err != nil || loaded.MarketGameID != "" || loaded.SteamDirectory != "" {
		t.Fatalf("模板更新及存量展示不改派生实例：%+v %v", loaded, err)
	}
}

func TestMinecraftJavaTemplateDeploymentRegistersTemplateWithoutInstance(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := minecraftFixture(t, "linux")
	templateMultiMode(t, s)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "root-1", "/auth-root"
	dirs := newTemplateTestDirs(req.NodeID)
	templateSeedRoot(t, s, dirs)
	orig := w.call
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.directoryCapabilities":
			return dirs.capabilities(), nil
		case "file.resolveDirectory", "file.createBoundDirectory":
			return dirs.reply(action, key, in)
		case "instance.save":
			t.Fatal("模板部署不应保存实例")
		}
		return orig(action, key, in)
	}
	req.Destination, req.Directory, req.InstanceName = "template", "", "我的世界模板"
	leaf := dirs.leaf(req.RequestID)
	v, err := s.StartMinecraft(ctx, a, req)
	if err != nil || v.Destination != "template" || v.TemplateID != req.RequestID || v.InstanceID != "" || v.Phase != "pending" || w.submits != 1 {
		t.Fatalf("Java 模板部署受理：%+v %v", v, err)
	}
	if w.payload["directory"] != leaf || w.payload["instanceName"] != req.InstanceName {
		t.Fatalf("Java 节点下载参数：%+v", w.payload)
	}
	if len(dirs.creates) != 1 || dirs.creates[0].path != leaf || dirs.creates[0].request != req.RequestID {
		t.Fatalf("Java 模板目录独占创建：%+v", dirs.creates)
	}
	row, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil || row.InstanceID != "" {
		t.Fatalf("Java 模板部署不得占用实例身份：%+v %v", row, err)
	}
	var op steamOperation
	if err := json.Unmarshal(row.Data, &op); err != nil || op.Template == nil || op.Template.ID != req.RequestID || op.Template.Name != req.InstanceName || op.Minecraft == nil || op.Minecraft.Ports != nil {
		t.Fatalf("Java 模板回执：%+v %v", op.Template, err)
	}
	w.task.State = "succeeded"
	receipt := req
	receipt.Directory = leaf
	w.task.Result = minecraftTestReceipt(receipt, "java")
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	tpl, err := s.db.InstanceTemplate(ctx, req.NodeID, req.RequestID)
	if err != nil || tpl.Status != "ready" || tpl.Name != req.InstanceName || tpl.WorkDir != leaf || tpl.InstanceCount != 0 {
		t.Fatalf("Java 模板登记：%+v %v", tpl, err)
	}
	data, err := decodeTemplateData(tpl)
	if err != nil || data.Source.Kind != "minecraftJava" || data.Source.Label != "Minecraft Java 1.21.4" || data.Spec == nil ||
		data.Spec.Mode != "pty" || data.Spec.GamePresetID != "builtin:fabric" || data.Spec.StopInput != "stop" ||
		data.Spec.Config["environmentId"] != req.Runtime.EnvironmentID || data.Spec.Config["program"] != "java" || data.Directory.Path != leaf {
		t.Fatalf("Java 模板有效规格：%+v %v", data, err)
	}
	if args, _ := data.Spec.Config["args"].([]any); len(args) != 5 {
		t.Fatalf("Java 模板未保存回执解析后的启动参数：%+v", data.Spec.Config)
	}
	if records, err := s.all(ctx); err != nil || len(records) != 0 {
		t.Fatalf("Java 模板部署不应登记实例：%+v %v", records, err)
	}
	if entries, err := s.history.List(ctx, 0, 0, 10); err != nil || len(entries) != 1 || entries[0].Operation != "deployAsInstanceTemplate" || entries[0].Outcome != "success" {
		t.Fatalf("Java 模板部署审计：%+v %v", entries, err)
	}
}

func TestBedrockDockerTemplateDeploymentKeepsInstancePortsUnclaimed(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := bedrockFixture(t, "linux")
	bedrockDockerTestCaps(w)
	w.saveProvider = instancewire.Docker
	bedrockID := "sha256:" + strings.Repeat("a", 64)
	w.images = map[string]string{instancewire.BedrockImage: bedrockID}
	templateMultiMode(t, s)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "root-1", "/auth-root"
	dirs := newTemplateTestDirs(req.NodeID)
	templateSeedRoot(t, s, dirs)
	orig := w.call
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.directoryCapabilities":
			return dirs.capabilities(), nil
		case "file.resolveDirectory", "file.createBoundDirectory":
			return dirs.reply(action, key, in)
		case "instance.save":
			t.Fatal("模板部署不应保存实例")
		}
		return orig(action, key, in)
	}
	req.Mode, req.ImageID, req.ExpectedImageID = "docker", instancewire.BedrockImageID, bedrockID
	req.Destination, req.Directory = "template", ""
	leaf := dirs.leaf(req.RequestID)
	v, err := s.StartMinecraftBedrock(ctx, a, req)
	if err != nil || v.Destination != "template" || v.TemplateID != req.RequestID || v.InstanceID != "" || v.Phase != "pending" || w.submits != 1 {
		t.Fatalf("Bedrock 模板部署受理：%+v %v", v, err)
	}
	if w.payload["directory"] != leaf || w.payload["instanceName"] != req.InstanceName {
		t.Fatalf("Bedrock 节点下载参数：%+v", w.payload)
	}
	snapshot, err := s.db.PortSnapshot(ctx, req.NodeID)
	if err != nil || len(snapshot.Claims) != 0 {
		t.Fatalf("模板部署不得占用实例端口：%+v %v", snapshot.Claims, err)
	}
	row, err := s.db.SteamOperation(ctx, req.RequestID)
	if err != nil || row.InstanceID != "" {
		t.Fatalf("Bedrock 模板部署不得占用实例身份：%+v %v", row, err)
	}
	var op steamOperation
	if err := json.Unmarshal(row.Data, &op); err != nil || op.Template == nil || op.Minecraft == nil || op.Minecraft.Ports != nil ||
		!reflect.DeepEqual(op.Config, jsonMap(t, minecraftBedrockDockerConfig(instancewire.BedrockImage, leaf, req.Settings))) {
		t.Fatalf("Bedrock 模板保留默认端口映射、不生成实例分配：%+v %v", op.Config, err)
	}
	w.task.State = "succeeded"
	receipt := req
	receipt.Directory = leaf
	w.task.Result = bedrockTestReceipt(receipt, "linux")
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	tpl, err := s.db.InstanceTemplate(ctx, req.NodeID, req.RequestID)
	if err != nil || tpl.Status != "ready" || tpl.Name != req.InstanceName || tpl.WorkDir != leaf {
		t.Fatalf("Bedrock 模板登记：%+v %v", tpl, err)
	}
	data, err := decodeTemplateData(tpl)
	expected := jsonMap(t, minecraftBedrockDockerConfig(instancewire.BedrockImage, leaf, req.Settings))
	if err != nil || data.Source.Kind != "minecraftBedrock" || data.Source.Label != "Minecraft Bedrock "+req.ServerVersion || data.Spec == nil ||
		data.Spec.Mode != "docker" || data.Spec.StopInput != "stop" || data.Spec.GamePresetID != "" ||
		!reflect.DeepEqual(data.Spec.Config["ports"], expected["ports"]) {
		t.Fatalf("Bedrock 模板有效规格：%+v %v", data, err)
	}
	snapshot, err = s.db.PortSnapshot(ctx, req.NodeID)
	if err != nil || len(snapshot.Claims) != 0 {
		t.Fatalf("模板完成后仍不得占用实例端口：%+v %v", snapshot.Claims, err)
	}
	if records, err := s.all(ctx); err != nil || len(records) != 0 {
		t.Fatalf("Bedrock 模板部署不应登记实例：%+v %v", records, err)
	}
	// 镜像清单为空不应阻止保留原镜像及容器脚本、端口等配置。
	w.c.Images = nil
	edit := TemplateEditInput{Version: tpl.Version, Name: tpl.Name, Description: "更新说明", Spec: data.Spec}
	edited, err := s.EditInstanceTemplate(ctx, a, req.NodeID, tpl.ID, edit)
	if err != nil || edited.Version != tpl.Version+1 || !reflect.DeepEqual(edited.Spec.Config, expected) || edited.Spec.StopInput != "stop" {
		t.Fatalf("应能不换镜像地保存已继承的完整参数：%+v %v", edited.Spec, err)
	}
	edit.Version = edited.Version
	mode := w.c.ByMode["docker"]
	mode.Limits = true
	w.c.ByMode["docker"] = mode
	limits := map[string]any{"cpuMillicores": float64(2), "memoryBytes": "2147483648"}
	edit.Spec.Config["limits"] = limits
	if _, err = s.EditInstanceTemplate(ctx, a, req.NodeID, tpl.ID, edit); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "10–") {
		t.Fatalf("Docker 低于 10 毫核须给出真实原因：%v", err)
	}
	limits["cpuMillicores"], limits["memoryBytes"] = float64(2000), "5242880"
	if _, err = s.EditInstanceTemplate(ctx, a, req.NodeID, tpl.ID, edit); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "6 MiB") {
		t.Fatalf("Docker 低于 6 MiB 须给出真实原因：%v", err)
	}
	limits["memoryBytes"] = "2147483648"
	edited, err = s.EditInstanceTemplate(ctx, a, req.NodeID, tpl.ID, edit)
	if err != nil || edited.Spec == nil || !reflect.DeepEqual(edited.Spec.Config["limits"], limits) {
		t.Fatalf("2 核与 2 GiB 应同时保存并保持精确值：%+v %v", edited.Spec, err)
	}
	edit.Version = edited.Version
	edit.Spec.Config["image"] = "ghcr.io/library/ubuntu:22.04"
	if _, err = s.EditInstanceTemplate(ctx, a, req.NodeID, tpl.ID, edit); !errors.Is(err, ErrInvalid) {
		t.Fatalf("新镜像不能跳过本机核对：%v", err)
	}
}

func TestTemplateDeploymentNeedsReviewWhenDirectoryObjectChanged(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	templateMultiMode(t, s)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "root-1", "/auth-root"
	dirs := newTemplateTestDirs(req.NodeID)
	templateSeedRoot(t, s, dirs)
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "environment.get":
			return map[string]any{"ready": true, "platform": w.c.OS, "imageId": "sha256:local", "rootLayout": true}, nil
		case "file.directoryCapabilities":
			return dirs.capabilities(), nil
		case "file.resolveDirectory", "file.createBoundDirectory":
			return dirs.reply(action, key, in)
		default:
			t.Fatalf("意外同步调用 %s", action)
			return nil, nil
		}
	}
	req.Destination, req.Directory = "template", ""
	leaf := dirs.leaf(req.RequestID)
	if _, err := s.StartSteam(ctx, a, req); err != nil {
		t.Fatal(err)
	}
	// 下载完成后目录被换成同名新对象：只待核查，不登记模板，不改用新对象，也不重发下载。
	dirs.identity = func(string) string { return "replaced-object" }
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": leaf, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	got, err := s.SteamStatus(ctx, a, req.RequestID)
	if err != nil || got.Phase != "needsReview" || got.Destination != "template" || got.TemplateID != req.RequestID {
		t.Fatalf("目录对象被替换后必须待核查：%+v %v", got, err)
	}
	if _, err := s.db.InstanceTemplate(ctx, req.NodeID, req.RequestID); err == nil {
		t.Fatal("未核实原目录对象时不得登记模板")
	}
	if len(dirs.creates) != 1 || w.submits != 1 {
		t.Fatalf("待核查不得重建目录或重发：%+v 提交=%d", dirs.creates, w.submits)
	}
	if err := s.reconcileSteam(ctx, req.RequestID); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.SteamStatus(ctx, a, req.RequestID); got.Phase != "needsReview" || len(dirs.creates) != 1 || w.submits != 1 {
		t.Fatalf("恢复扫描不得绕过原目录核对：%+v %+v", got, dirs.creates)
	}
	if entries, err := s.history.List(ctx, 0, 0, 10); err != nil || len(entries) != 0 {
		t.Fatalf("未结单的模板部署不产生成功审计：%+v %v", entries, err)
	}
}

func TestOrdinaryDeploymentRejectsPendingTemplateInstanceTarget(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	templateMultiMode(t, s)
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		if action == "environment.get" {
			return map[string]any{"ready": true, "platform": w.c.OS, "imageId": "sha256:local", "rootLayout": true}, nil
		}
		t.Fatalf("未受理的普通部署不应再同步调用 %s", action)
		return nil, nil
	}
	node, err := s.db.Node(ctx, req.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	target := "/games/claim-pending"
	pendingID, pendingInstance, pendingTemplate := operationID(), operationID(), operationID()
	data, err := json.Marshal(operationRecord{
		OperationView: OperationView{ID: pendingID, InstanceID: pendingInstance, TemplateID: pendingTemplate, Action: templateInstantiate, Status: opRunning},
		NodeID:        req.NodeID,
		TemplatePlan:  &templateOperation{To: Directory{Path: target}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.ReserveInstanceTemplateOperation(ctx, store.InstanceTemplateOperationRow{
		ID: pendingID, NodeID: req.NodeID, Registration: node.Registration, InstanceID: pendingInstance, TemplateID: pendingTemplate,
	}, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		return data, nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	in := req
	in.RequestID, in.Directory, in.Name = operationID(), target, "普通部署"
	if _, err := s.StartSteam(ctx, a, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "正在从模板创建实例的目标重叠") || w.submits != 0 {
		t.Fatalf("普通部署不得认领在途模板建实例的独立目标：%v 提交=%d", err, w.submits)
	}
}
