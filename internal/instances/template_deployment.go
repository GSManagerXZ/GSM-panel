package instances

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// 部署目的地只在提交时二选一；省略按 instance 处理，保持旧调用与旧回执的含义。
const (
	deployDestinationInstance = "instance"
	deployDestinationTemplate = "template"
)

// templateDeployment 随部署回执持久保存：模板编号与受理时核实的目录对象证明。
// 收尾只按这里的初始证明核对节点现状，不采用收尾时重新读到的另一个目录对象。
type templateDeployment struct {
	ID        string
	Name      string
	Directory Directory
}

func deploymentDestination(value string) (string, error) {
	switch value {
	case "", deployDestinationInstance:
		return deployDestinationInstance, nil
	case deployDestinationTemplate:
		return deployDestinationTemplate, nil
	default:
		return "", catalogInvalid("部署目的地只能选择实例或实例模板，请重新确认后提交")
	}
}

func (op *steamOperation) destination() string {
	if op.Template != nil {
		return deployDestinationTemplate
	}
	return deployDestinationInstance
}

func catalogSamePath(osName, a, b string) bool {
	return catalogPathKey(osName, a) == catalogPathKey(osName, b)
}

// templateRetainedError 说明本次未受理，同时指出已创建并保留的模板目录，避免把目录创建当成已受理。
func templateRetainedError(err error, requestID, dir string) error {
	return fmt.Errorf("%w；原请求 %s 的模板目录 %s 已创建并保留，本次未受理", err, requestID, dir)
}

func templateModeError(err error) error {
	if errors.Is(err, store.ErrSteamNodeModeChanged) {
		return store.ErrInstanceTemplateMode
	}
	return err
}

// templateAcceptanceRegistration 固定在受理时读到的节点登记；模板目录的创建与收尾只允许属于该登记。
// 模板目录 helper 已按 expectedRegistration 固定登记；这里在取得路径和创建回执后再核对一次，
// 防止极端解除并重登记时把新登记当成原受理继续创建目录或受理回执。
func (s *Service) templateAcceptanceRegistration(ctx context.Context, nodeID, registration string) error {
	if registration == "" {
		return fmt.Errorf("%w：本次部署缺少节点登记身份，未创建模板目录", ErrConflict)
	}
	n, err := s.db.Node(ctx, nodeID)
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNodeNotFound) {
		return fmt.Errorf("%w：目标节点登记已解除，不向新的登记创建模板目录", ErrConflict)
	}
	if err != nil {
		return err
	}
	if n.Registration != registration {
		return fmt.Errorf("%w：目标节点登记已变化，不向新的登记创建模板目录", ErrConflict)
	}
	return nil
}

// templateDeploymentSource 记录模板文件从哪里来；仅使用契约定义的稳定种类。
func (op *steamOperation) templateDeploymentSource() TemplateSource {
	switch op.Action {
	case minecraftInstall:
		return TemplateSource{Kind: "minecraftJava", Label: op.GameName}
	case minecraftBedrockInstall:
		return TemplateSource{Kind: "minecraftBedrock", Label: op.GameName}
	default:
		return TemplateSource{Kind: "steam", Label: op.GameName}
	}
}

// templateDeploymentRow 按回执解析后的运行规格登记模板；不含实例身份、端口占用或部署凭据。
func (s *Service) templateDeploymentRow(op *steamOperation) (store.InstanceTemplateRow, error) {
	if op.Template == nil || op.Template.ID == "" || op.Template.Directory.Binding == nil {
		return store.InstanceTemplateRow{}, ErrConflict
	}
	presetID, stopInput := "", ""
	switch op.Action {
	case minecraftInstall:
		if op.Minecraft == nil {
			return store.InstanceTemplateRow{}, ErrConflict
		}
		presetID, stopInput = "builtin:"+deploymentMinecraftPreset(op.Minecraft.Core), minecraftStopInput
	case minecraftBedrockInstall:
		stopInput = minecraftStopInput
	}
	root := op.Template.Directory.Path
	spec := templateSpecFromConfig(catalogString(op.Config, "mode"), presetID, stopInput, root, op.Platform, op.Config)
	data, err := encodeTemplateData(op.Template.Directory, op.templateDeploymentSource(), &spec)
	if err != nil {
		return store.InstanceTemplateRow{}, err
	}
	return store.InstanceTemplateRow{
		ID:           op.Template.ID,
		NodeID:       op.NodeID,
		Registration: op.registration(),
		Name:         op.Template.Name,
		WorkDir:      root,
		Status:       "ready",
		Version:      1,
		UpdatedAt:    s.now().UTC(),
		Data:         data,
	}, nil
}

// saveTemplateDeployment 核对下载完成后模板目录仍是受理时的那个对象，再登记模板。
// 节点不可达时保持等待；对象、授权或登记变化时只标记待核查，不重建目录、不重发下载。
func (s *Service) saveTemplateDeployment(ctx context.Context, row *store.SteamRow, op *steamOperation) error {
	fail := func(phase, message string) error {
		if op.Phase == "needsReview" && phase == "savingInstance" {
			s.mirrorSteam(ctx, *row, *op)
			return nil
		}
		op.Phase, op.Error = phase, message
		return s.writeSteam(ctx, row, *op)
	}
	if op.Template == nil || op.Template.ID == "" || op.Template.Directory.Binding == nil || !catalogSamePath(op.Platform, op.Template.Directory.Path, op.Directory) {
		return fail("needsReview", "原模板部署回执缺少模板目录证明；保留原目录和文件，不登记模板，请按原请求核对")
	}
	if op.Phase == "needsReview" {
		// 已判定无法核实目录对象：只同步任务卡，不再重复探测节点或重建目录。
		s.mirrorSteam(ctx, *row, *op)
		return nil
	}
	// 与实例保存一致：一旦进入收尾，后续恢复只能沿原回执核对，不再回到下载任务阶段。
	if !op.SaveSent {
		op.SaveSent, op.Error, op.NodeUnresponsive = true, "", false
		if err := s.writeSteam(ctx, row, *op); err != nil {
			return err
		}
	}
	active, err := s.db.ActiveAdmin(row.OwnerID)
	if err != nil {
		return err
	}
	if !active {
		return fail("failed", "原管理员已失去权限；下载文件已保留，未登记实例模板")
	}
	wire := s.deploymentWire(op.registration())
	fresh, err := wire.Capabilities(ctx, row.NodeID)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		if errors.Is(err, instancewire.ErrRegistrationChanged) {
			return fail("needsReview", "原节点登记已变化；下载已确认，不向新登记登记实例模板")
		}
		op.NodeUnresponsive = agentclient.TransportUnavailable(ctx, err)
		return fail("savingInstance", "下载已完成，等待原节点恢复以核对模板目录；未登记实例模板")
	}
	op.NodeUnresponsive = false
	if fresh.OS != op.Platform || !fresh.DirectoryBinding {
		return fail("needsReview", "原节点平台或目录绑定能力已变化，无法核对模板目录对象；下载文件已保留，未登记实例模板")
	}
	actor := Actor{User: op.User, IP: op.IP, ViaMCP: op.Minecraft != nil && op.Minecraft.ViaMCP, Recheck: func() error {
		ok, err := s.db.ActiveAdmin(row.OwnerID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrForbidden
		}
		return nil
	}}
	// 目录回执必须走受理登记固定的连接；不能在收尾窗口改用未固定登记的 s.wire 联系新登记。
	check, err := resolveCatalogDirectory(ctx, wire, actor, row.NodeID, fresh, op.Template.Directory.Path, "host", "", false)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil && catalogSameBinding(op.Template.Directory, check) && catalogSamePath(op.Platform, check.Path, op.Template.Directory.Path) {
		// 目录对象仍是受理时的那个；登记时继续使用受理时的目录证明，不用新读到的对象替换。
		op.Phase, op.Error = "succeeded", ""
		if err := s.writeSteam(ctx, row, *op); err != nil {
			if errors.Is(err, store.ErrDeploymentNodeChanged) {
				return fail("needsReview", "原节点登记已变化；下载已确认，不向新登记登记实例模板")
			}
			return err
		}
		return nil
	}
	if errors.Is(err, instancewire.ErrRegistrationChanged) {
		return fail("needsReview", "原节点登记已变化；下载已确认，不向新登记登记实例模板")
	}
	if errors.Is(err, ErrForbidden) || errors.Is(err, store.ErrSessionNotFound) {
		return fail("failed", "原管理员已失去权限；下载文件已保留，未登记实例模板")
	}
	if err != nil && (agentclient.TransportUnavailable(ctx, err) || instancewire.NotDispatched(err)) {
		op.NodeUnresponsive = true
		return fail("savingInstance", "尚未核对原模板目录对象，等待原节点恢复；按原请求核对，不重建目录")
	}
	return fail("needsReview", "原模板目录对象或文件授权未能核实（目录可能已更换、移动或授权已变）；保留原目录和文件，不登记实例模板，请按原请求核对")
}
