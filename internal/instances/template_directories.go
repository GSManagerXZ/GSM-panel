package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const templateDirectoryCapabilities = "file.directoryCapabilities"

// 调用方已持有节点目录锁；固定根只在首次开通时创建，不因默认目录修改而换位置。
func (s *Service) templateRoot(ctx context.Context, a Actor, n store.Node, c instancewire.Caps) (Directory, error) {
	var root Directory
	if !c.DirectoryBinding || c.DirectoryGeneration == "" || (c.OS != "linux" && c.OS != "windows") {
		return root, catalogInvalid("节点未提供兼容的目录绑定；请检查文件管理插件和配套组件")
	}
	w := s.deploymentWire(n.Registration)
	data, err := s.db.InstanceTemplateRoot(ctx, n.ID, n.Registration)
	if err == nil {
		if err := json.Unmarshal(data, &root); err != nil {
			return root, err
		}
		return root, templateVerifyBound(ctx, w, n.ID, c, root)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return root, err
	}
	// 节点登记使用紧凑 UUID，不同于请求编号；目录段沿用原登记字符串。
	id, err := uuid.Parse(n.ID)
	if err != nil || id == uuid.Nil || n.ID != id.String() && n.ID != strings.ReplaceAll(id.String(), "-", "") {
		return root, catalogInvalid("节点登记编号不是有效的目录标识，未受理创建模板；请核对节点登记")
	}
	if err := a.check(true); err != nil {
		return root, err
	}
	var baseDir Directory
	if c.OS == "linux" {
		if c.FileRoot != "/" {
			return root, catalogInvalid("Linux 节点未提供有效的文件授权根；请核对文件管理授权及配套文件执行器后重试")
		}
		baseDir, err = resolveCatalogDirectory(ctx, w, a, n.ID, c, c.FileRoot, "file", c.DirectoryGeneration, false)
	} else {
		base, getErr := s.getBase(ctx, n.ID)
		if getErr != nil {
			return root, getErr
		}
		if !catalogAbsolute(c.OS, base) {
			return root, catalogInvalid("Windows 节点未设置绝对的实例目录起点；请保存节点上已存在的实例目录作为起点后重试")
		}
		baseDir, err = templateResolveBound(ctx, w, n.ID, c, base)
	}
	if err != nil {
		switch status.Code(err) {
		case codes.NotFound, codes.InvalidArgument, codes.PermissionDenied, codes.FailedPrecondition:
			return root, catalogInvalid("节点无法访问模板目录起点：" + status.Convert(err).Message() + "；请核对节点目录或文件授权后重试")
		}
		return root, fmt.Errorf("核对模板目录起点失败：%w", err)
	}
	if err := templateCloneProofCapability(ctx, w, n.ID, c); err != nil {
		return root, err
	}
	namespace := catalogJoin(c.OS, baseDir.Path, templateNamespace)
	busy, err := s.db.SteamDirectoryBusy(ctx, n.ID, catalogPathKey(c.OS, namespace), "")
	if err != nil || busy {
		if err == nil {
			err = catalogInvalid("模板命名空间与在途部署重叠，请先核查原部署任务")
		}
		return root, err
	}
	refs, err := s.freshDirectoryReferencesFrom(ctx, w, Record{NodeID: n.ID}, c)
	if err != nil {
		return root, err
	}
	for _, d := range refs {
		if catalogOverlap(c.OS, namespace, d.Path) {
			return root, catalogInvalid("模板根与现有实例的工作目录或挂载重叠，请先核对节点目录")
		}
	}
	parent, err := templateResolveBound(ctx, w, n.ID, c, namespace)
	if status.Code(err) == codes.NotFound {
		parent, err = templateCreateBound(ctx, w, n.ID, c, namespace, baseDir, operationID())
	}
	if err != nil {
		return root, fmt.Errorf("核对或创建模板命名空间失败：%w", err)
	}
	path := catalogJoin(c.OS, parent.Path, n.ID)
	root, err = templateCreateBound(ctx, w, n.ID, c, path, parent, operationID())
	if err != nil {
		return root, fmt.Errorf("创建节点模板根失败；若已创建但回执未核实，不要使用同名目录：%w", err)
	}
	data, err = json.Marshal(root)
	if err == nil {
		persist, cancel := operationPersist(ctx)
		defer cancel()
		err = s.db.SetInstanceTemplateRoot(persist, n.ID, n.Registration, data)
	}
	return root, err
}

// 部署方只能在目录锁内创建以原请求编号命名的独占目录，不接受外部传入目录。
func (s *Service) templateTarget(ctx context.Context, a Actor, nodeID, templateID, registration string) (Directory, error) {
	n, c, root, path, err := s.templateTargetPlan(ctx, a, nodeID, templateID, registration)
	if err != nil {
		return Directory{}, err
	}
	w := s.deploymentWire(n.Registration)
	if err := templateVerifyBound(ctx, w, nodeID, c, root); err != nil {
		return Directory{}, err
	}
	if err := templateCloneProofCapability(ctx, w, nodeID, c); err != nil {
		return Directory{}, err
	}
	return templateCreateBound(ctx, w, nodeID, c, path, root, templateID)
}

func (s *Service) templateTargetPath(ctx context.Context, a Actor, nodeID, templateID, registration string) (string, error) {
	_, _, _, path, err := s.templateTargetPlan(ctx, a, nodeID, templateID, registration)
	return path, err
}

func (s *Service) templateTargetPlan(ctx context.Context, a Actor, nodeID, templateID, registration string) (store.Node, instancewire.Caps, Directory, string, error) {
	var n store.Node
	var c instancewire.Caps
	if err := s.templateMode(ctx, a); err != nil {
		return n, c, Directory{}, "", err
	}
	if !catalogRemoteID(templateID) {
		return n, c, Directory{}, "", catalogInvalid("实例模板需要有效的 UUID")
	}
	n, err := s.db.Node(ctx, nodeID)
	if err != nil {
		return n, c, Directory{}, "", err
	}
	if n.Registration == "" || registration != "" && registration != n.Registration {
		return n, c, Directory{}, "", templateServiceError(store.ErrInstanceTemplateBusy)
	}
	w := s.deploymentWire(n.Registration)
	c, err = w.Capabilities(ctx, nodeID)
	if err != nil {
		return n, c, Directory{}, "", err
	}
	root, err := s.templateRoot(ctx, a, n, c)
	if err != nil {
		return n, c, Directory{}, "", err
	}
	return n, c, root, catalogJoin(c.OS, root.Path, templateID), nil
}

func templateResolveBound(ctx context.Context, w Gateway, node string, c instancewire.Caps, path string) (Directory, error) {
	out, err := w.Call(ctx, node, instancewire.Files, "file.resolveDirectory", operationID(), map[string]any{"path": path, "view": "host"})
	if err != nil {
		return Directory{}, err
	}
	return catalogBound(node, c.OS, c.DirectoryGeneration, path, "host", out, false)
}

func templateCreateBound(ctx context.Context, w Gateway, node string, c instancewire.Caps, path string, parent Directory, request string) (Directory, error) {
	out, err := w.Call(ctx, node, instancewire.Files, templateCreateDir, request, templateCreateBoundInput(path, parent))
	if err != nil {
		return Directory{}, err
	}
	return catalogBound(node, c.OS, c.DirectoryGeneration, path, "host", out, true)
}

func templateCreateBoundInput(path string, parent Directory) map[string]any {
	return map[string]any{"path": path, "view": "host", "expectedTargetParentProof": parent.Binding["proof"]}
}

func templateVerifyBound(ctx context.Context, w Gateway, node string, c instancewire.Caps, d Directory) error {
	if !c.DirectoryBinding || d.Binding == nil || c.DirectoryGeneration != str(d.Binding, "generation") {
		return fmt.Errorf("%w：节点文件授权已改变或未核实，请核对原目录，不自动重绑", ErrConflict)
	}
	cur, err := templateResolveBound(ctx, w, node, c, d.Path)
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(d.Binding, cur.Binding) {
		return fmt.Errorf("%w：原目录路径或对象证明已改变，未执行文件操作", ErrConflict)
	}
	return nil
}

func (s *Service) rejectTemplateDirectories(ctx context.Context, node, osName string, refs []Directory) error {
	if len(refs) == 0 {
		return nil
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return err
	}
	data, err := s.db.InstanceTemplateRoot(ctx, node, n.Registration)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var root Directory
	if err := json.Unmarshal(data, &root); err != nil {
		return err
	}
	parent, _, ok := catalogSplit(osName, root.Path)
	if !ok {
		return catalogInvalid("固定模板根的命名空间无法核实")
	}
	for _, d := range refs {
		if catalogOverlap(osName, parent, d.Path) || directoryShared(root, []Directory{d}) {
			return catalogInvalid("工作目录或挂载覆盖该节点的固定模板根，请另选独立路径")
		}
	}
	return nil
}

func (s *Service) rejectPendingTemplateInstanceDirectories(ctx context.Context, node, osName string, refs []Directory, instanceID string) error {
	if len(refs) == 0 {
		return nil
	}
	opRows, err := s.db.InstanceTemplateOperations(ctx)
	if err != nil {
		return err
	}
	for _, raw := range opRows {
		var op operationRecord
		if err := json.Unmarshal(raw, &op); err != nil {
			return err
		}
		if op.Action != templateInstantiate || op.NodeID != node || op.InstanceID == instanceID || op.TemplatePlan == nil {
			continue
		}
		for _, d := range refs {
			if catalogOverlap(osName, d.Path, op.TemplatePlan.To.Path) {
				return catalogInvalid("工作目录或挂载与正在从模板创建实例的目标重叠，请先核对原操作")
			}
		}
	}
	return nil
}

func (s *Service) templateHasFiles(ctx context.Context, r store.InstanceTemplateRow, d Directory) (bool, error) {
	// 详情探测只作提示；克隆和同步任务在节点执行时重新核对完整清单。
	w := s.deploymentWire(r.Registration)
	queue := []string{""}
	for pages := 0; len(queue) > 0; {
		path := queue[0]
		queue = queue[1:]
		cursor := ""
		for {
			if pages >= 12 || len(queue) > 256 {
				// 至少发现了待检查的目录或条目；不以预览预算拒绝有效的深层服务端。
				// 节点完整扫描必须有普通文件才会实际发布任何改动。
				return true, nil
			}
			pages++
			input := map[string]any{"scope": d.Binding, "operation": "list", "path": path}
			if cursor != "" {
				input["cursor"] = cursor
			}
			out, err := w.Call(ctx, r.NodeID, instancewire.Files, fileAction, operationID(), input)
			if err != nil {
				return false, err
			}
			page, err := filePage(out)
			if err != nil {
				return false, err
			}
			for _, e := range page.Entries {
				if directoryBackupPathProtected(e.Name) || strings.EqualFold(e.Name, cloneExcludeTopLevel) {
					continue
				}
				if e.Kind == "file" {
					return true, nil
				}
				if e.Kind == "directory" {
					queue = append(queue, strings.TrimPrefix(path+"/"+e.Name, "/"))
				}
			}
			if page.NextCursor == "" {
				break
			}
			cursor = page.NextCursor
		}
	}
	return false, nil
}

func (s *Service) validateTemplateSpec(ctx context.Context, w Gateway, node string, c instancewire.Caps, base string, spec TemplateSpec, previousImage string) (TemplateSpec, error) {
	mode, ok := c.ByMode[spec.Mode]
	if !ok || catalogString(spec.Config, "mode") != spec.Mode {
		return TemplateSpec{}, catalogInvalid("请选择目标节点支持的运行方式，规格与配置模式必须一致")
	}
	if err := s.checkPresetBinding(ctx, spec.GamePresetID); err != nil {
		return TemplateSpec{}, err
	}
	if err := validateCatalogStopInput(spec.Mode, mode, spec.StopInput, false); err != nil {
		return TemplateSpec{}, err
	}
	if err := s.validateEnvironmentChange(ctx, node, spec.Mode, c, spec.Config, ""); err != nil {
		return TemplateSpec{}, err
	}
	if spec.Mode == "docker" {
		if err := validateTemplateImage(ctx, w, node, c, catalogString(spec.Config, "image"), previousImage); err != nil {
			return TemplateSpec{}, err
		}
	}
	cfg, err := catalogWithDirectory(c.OS, spec.Mode, base, base, spec.Config)
	if err != nil {
		return TemplateSpec{}, err
	}
	_, refs := catalogReferences(c.OS, cfg, nil)
	for _, d := range refs {
		if !templateContainsPath(c.OS, base, d.Path) {
			return TemplateSpec{}, catalogInvalid("模板不能默认共享外部数据挂载，请在创建实例时显式选择")
		}
	}
	// 用节点当前的池校验端口模板语法；本次不预留，新实例保存时再检查占用。
	snapshot, err := s.db.PortSnapshot(ctx, node)
	if err != nil {
		return TemplateSpec{}, err
	}
	plan, err := ports.Build(cfg, snapshot.Pool, nil, ports.Saved{}, nil)
	if err != nil {
		return TemplateSpec{}, portError(err)
	}
	resolved, err := catalogCommandForAgent(spec.Mode, plan.Config)
	if err != nil {
		return TemplateSpec{}, err
	}
	if err := instancewire.ValidateConfig(spec.Mode, resolved, c); err != nil {
		return TemplateSpec{}, catalogInvalid(err.Error())
	}
	return templateSpecFromConfig(spec.Mode, spec.GamePresetID, spec.StopInput, base, c.OS, cfg), nil
}

func validateTemplateImage(ctx context.Context, w Gateway, node string, c instancewire.Caps, image, previous string) error {
	if image == "" || strings.ContainsAny(image, " \t\r\n\x00") {
		return catalogInvalid("请填写有效的 Docker 镜像引用")
	}
	// 编辑现有模板不是创建容器；保留已存引用不会产生节点运行副作用。
	if image == previous {
		return nil
	}
	if dockerImageListed(c.Images, image) {
		return nil
	}
	ref := dockerImageReference(image)
	if !strings.HasPrefix(ref, "sha256:") && !strings.ContainsRune(ref, '@') && c.SupportsAction(instancewire.Docker, "image.inspect", false) {
		out, err := w.Call(ctx, node, instancewire.Docker, "image.inspect", operationID(), map[string]any{"reference": ref})
		switch status.Code(err) {
		case codes.OK:
			if out["reference"] == ref && minecraftImageID.MatchString(catalogString(out, "id")) && catalogString(out, "engineId") != "" {
				return nil
			}
			return catalogInvalid("节点返回的 Docker 镜像核验回执无效，请检查环境后重试")
		case codes.NotFound:
			return catalogInvalid("节点本机未找到所选 Docker 镜像，请在环境管理安装或改选镜像；不会自动拉取")
		case codes.InvalidArgument, codes.Unimplemented:
			// 旧节点或其检查接口不支持该引用时，只能按本机清单核对。
		default:
			return fmt.Errorf("无法核实所选 Docker 镜像，请检查节点和 Docker 后重试：%w", err)
		}
	}
	return catalogInvalid("节点本机未列出所选 Docker 镜像，请刷新镜像列表或改选；不会自动拉取")
}
