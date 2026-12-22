package nodeupgrade

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/protobuf/types/known/emptypb"
)

var (
	ErrInvalid   = errors.New("节点组件操作的确认参数无效")
	ErrConflict  = errors.New("节点组件批次状态已变化，或目标当前不可用；请查询原批次")
	ErrNotFound  = errors.New("未找到该节点组件批次或目标")
	ErrForbidden = errors.New("仅有效的超级管理账号可操作自己确认的节点组件批次")
)

const (
	agentComponentID = "gsm-agent"
	filePluginID     = "file.manager"
	fileExecutorID   = "gsm-file-executor"
	// “+”不是节点组件 ID 字符，旧面板不能把组合批次当作单组件提交。
	FileBundleID     = filePluginID + "+" + fileExecutorID
	operationInstall = "install"
	operationUpgrade = "upgrade"
)

type Access func(context.Context, string, func(store.Node, *agentclient.Client) error) error

type Inspection struct {
	ArchiveSha256                 string
	Size                          int64
	TargetOS, TargetArch          string
	SignatureStatus, SigningKeyID string
	HasAgent, HasFileExecutor     bool
	HasFileBundle                 bool
	FullPlugins                   bool
	PluginIDs                     []string
}

type CreateRequest struct {
	ConfirmationID          string              `json:"confirmationId"`
	ArchiveSha256           string              `json:"archiveSha256"`
	ComponentID             string              `json:"componentId,omitempty"`
	ComponentIDs            []string            `json:"componentIds,omitempty"`
	NodeIDs                 []string            `json:"nodeIds"`
	InstallNodeIDs          []string            `json:"installNodeIds,omitempty"`
	InstallComponentsByNode map[string][]string `json:"installComponentsByNode,omitempty"`
}

type TargetOption struct {
	NodeID              string   `json:"nodeId"`
	Name                string   `json:"name"`
	Eligible            bool     `json:"eligible"`
	Reason              string   `json:"reason,omitempty"`
	OS                  string   `json:"os,omitempty"`
	Arch                string   `json:"arch,omitempty"`
	AgentVersion        string   `json:"agentVersion,omitempty"`
	Operation           string   `json:"operation,omitempty"`
	InstallComponentIDs []string `json:"installComponentIds,omitempty"`
	UploadTransport     string   `json:"uploadTransport,omitempty"`
	UpdateNotice        string   `json:"updateNotice,omitempty"`
}

type TargetOptions struct {
	ComponentID   string         `json:"componentId"`
	ComponentIDs  []string       `json:"componentIds,omitempty"`
	ArchiveSha256 string         `json:"archiveSha256"`
	Size          int64          `json:"size"`
	Targets       []TargetOption `json:"targets"`
}

type Batch struct {
	ID            string    `json:"id"`
	InspectionID  string    `json:"inspectionId"`
	ComponentID   string    `json:"componentId"`
	ComponentIDs  []string  `json:"componentIds,omitempty"`
	ArchiveSha256 string    `json:"archiveSha256"`
	Size          int64     `json:"size"`
	CreatedAt     time.Time `json:"createdAt"`
	Targets       []Target  `json:"targets"`
}

type Target struct {
	NodeID              string   `json:"nodeId"`
	Name                string   `json:"name"`
	Status              string   `json:"status"`
	Message             string   `json:"message,omitempty"`
	UploadID            string   `json:"uploadId,omitempty"`
	PrepareTaskID       string   `json:"prepareTaskId,omitempty"`
	ApplyTaskID         string   `json:"applyTaskId,omitempty"`
	Operation           string   `json:"operation,omitempty"`
	InstallComponentIDs []string `json:"installComponentIds,omitempty"`
}

type Ticket struct {
	UploadID  string    `json:"uploadId"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
	Transport string    `json:"transport,omitempty"`
}

type Service struct {
	db           *store.Store
	audit        *audit.Store
	access       Access
	signing      *systemupgrade.PluginSigning
	deployment   systemupgrade.DeploymentPolicy
	now          func() time.Time
	wake         chan struct{}
	proxyTickets sync.Map
}

func New(db *store.Store, auditLog *audit.Store, access Access, signing *systemupgrade.PluginSigning, deployment systemupgrade.DeploymentPolicy) *Service {
	return &Service{db: db, audit: auditLog, access: access, signing: signing, deployment: deployment, now: time.Now, wake: make(chan struct{}, 1)}
}

func (s *Service) admin(id int64) error {
	active, err := s.db.ActiveAdmin(id)
	if err != nil {
		return err
	}
	if !active {
		return ErrForbidden
	}
	return nil
}

func (s *Service) Targets(ctx context.Context, inspection Inspection, nodes []store.Node, securePanel bool, componentID string, componentIDs ...string) (TargetOptions, error) {
	componentID, err := selectedComponent(componentID, componentIDs)
	if err != nil {
		return TargetOptions{}, err
	}
	if err := validateInspection(inspection, componentID); err != nil {
		return TargetOptions{}, err
	}
	out := TargetOptions{ComponentID: componentID, ComponentIDs: multiplePlugins(componentID), ArchiveSha256: inspection.ArchiveSha256, Size: inspection.Size, Targets: []TargetOption{}}
	_, panelReason := s.panelPolicy(ctx, inspection.SignatureStatus, inspection.SigningKeyID, componentID)
	for _, n := range nodes {
		if err := ctx.Err(); err != nil {
			return TargetOptions{}, err
		}
		t := TargetOption{NodeID: n.ID, Name: n.Name}
		busy, err := s.db.HasActiveNodeUpgrade(n.ID)
		if err != nil {
			return TargetOptions{}, err
		}
		switch {
		case panelReason != "":
			t.Reason = panelReason
		case n.Maintenance:
			t.Reason = "节点已维护下线"
		case busy:
			t.Reason = "节点有未结束或待核查的安装或升级批次"
		default:
			call, cancel := context.WithTimeout(ctx, rpcTimeout)
			err := s.access(call, n.ID, func(current store.Node, c *agentclient.Client) error {
				t.Name = current.Name
				transport, reason := uploadTransport(current, securePanel)
				if reason != "" {
					t.Reason = reason
					return nil
				}
				if reason := s.checkPolicy(call, c, inspection, componentID, &t); reason != "" {
					t.Reason = reason
					return nil
				}
				t.UploadTransport, t.Eligible = transport, true
				return nil
			})
			cancel()
			if err != nil {
				t.Eligible = false
				t.Reason = accessReason(err)
			}
		}
		out.Targets = append(out.Targets, t)
	}
	return out, nil
}

func (s *Service) checkPolicy(ctx context.Context, c *agentclient.Client, i Inspection, componentID string, t *TargetOption) string {
	if c.Plugins == nil || c.Packages == nil || c.Tasks == nil {
		return "节点未提供包维护或任务查询接口"
	}
	inv, err := c.Plugins.ListPlugins(ctx, &emptypb.Empty{})
	if err != nil || inv.GetNodeTarget() == nil {
		return "无法核实节点的平台"
	}
	t.OS, t.Arch, t.AgentVersion = inv.GetNodeTarget().GetOs(), inv.GetNodeTarget().GetArch(), inv.GetAgentVersion()
	if t.OS != i.TargetOS || t.Arch != i.TargetArch {
		return "发行包与节点的操作系统或架构不匹配"
	}
	p, err := c.Packages.GetPolicy(ctx, &emptypb.Empty{})
	if err != nil || p == nil {
		return "无法读取节点包维护策略"
	}
	return s.inventoryPolicy(inv, p, i, componentID, t)
}

func (s *Service) inventoryPolicy(inv *agentv1.PluginInventory, p *agentv1.PackagePolicy, i Inspection, componentID string, t *TargetOption) string {
	if reason := nodePolicyReason(p, s.signing.TrustedKeyID(), i.SignatureStatus, componentID); reason != "" {
		return reason
	}
	operation := operationUpgrade
	var installIDs []string
	if componentID != agentComponentID {
		ids := multiplePlugins(componentID)
		if componentID == FileBundleID {
			ids = []string{filePluginID}
		} else if len(ids) == 0 {
			ids = []string{componentID}
		}
		installed := inv.GetInstalled()
		for _, pluginID := range ids {
			index := slices.IndexFunc(installed, func(plugin *agentv1.InstalledPlugin) bool {
				return plugin.GetMetadata().GetPluginId() == pluginID
			})
			if index == -1 {
				switch {
				case componentID == FileBundleID:
					return "文件插件未安装；请从节点本机安装入口安装文件组件并配置授权"
				case t.OS == "linux" && pluginID == "process.native":
					return "首次配置 Linux 原生 Runner 需要节点本机安装入口，请先补齐运行环境"
				}
				installIDs = append(installIDs, pluginID)
			} else if plugin := installed[index]; plugin.GetUninstallPending() || !isDigest(plugin.GetPackageDigest()) {
				return pluginID + " 正在卸载或无法核实当前构建，未提交安装或升级"
			}
		}
		operation = pluginOperation(len(ids), len(installIDs))
		if componentID == FileBundleID {
			trusted := p.GetTrustedFileBundleSha256()
			if len(trusted) == 0 {
				if p.GetContainerManaged() {
					return "此容器节点未提供网页文件组件组合更新；请随镜像成对更新文件插件和执行器"
				}
				return "节点未就绪或不支持文件组件组合更新；请从节点本机安装入口检查更新能力与现有文件授权"
			}
			if !slices.Contains(trusted, i.ArchiveSha256) {
				if p.GetContainerManaged() {
					return "容器节点未认可此文件组件包的整包摘要，未提交组合更新"
				}
				return "节点未认可此文件组件包的整包摘要；请用同批本机安装入口更新远程文件组件维护能力，或离线更新"
			}
		}
	}
	if p.GetMaxArchiveBytes() < uint64(i.Size) {
		return "发行包超过节点允许的大小"
	}
	t.Operation = operation
	if len(multiplePlugins(componentID)) != 0 {
		t.InstallComponentIDs = installIDs
	}
	if p.GetContainerManaged() {
		t.UpdateNotice = "重启同一镜像保留这次手工更新；换用不同镜像时，清单内同 ID 插件以镜像自带版本为准。"
	}
	return ""
}

func pluginOperation(total, installs int) string {
	switch {
	case installs == 0:
		return operationUpgrade
	case installs == total:
		return operationInstall
	default:
		return "mixed"
	}
}

func multiplePlugins(componentID string) []string {
	if componentID == FileBundleID || !strings.Contains(componentID, "+") {
		return nil
	}
	return strings.Split(componentID, "+")
}

func selectedComponent(single string, multi []string) (string, error) {
	if multi == nil {
		if len(multiplePlugins(single)) != 0 {
			return "", ErrInvalid
		}
		return effectiveComponent(single), nil
	}
	if single != "" || len(multi) < 2 || len(multi) > 64 {
		return "", fmt.Errorf("%w：批量确认须选择 2 至 64 个独立插件", ErrInvalid)
	}
	ids := slices.Clone(multi)
	slices.Sort(ids)
	for n, id := range ids {
		if id == "" || id == agentComponentID || id == fileExecutorID || id == "gsm-panel" || strings.ContainsAny(id, "+,") || (n > 0 && ids[n-1] == id) {
			return "", fmt.Errorf("%w：批量确认仅支持不同的独立插件", ErrInvalid)
		}
	}
	return strings.Join(ids, "+"), nil
}

func effectiveComponent(id string) string {
	if id == "" {
		return agentComponentID
	}
	return id
}

func validateInspection(i Inspection, componentID string) error {
	if i.Size <= 0 || !isDigest(i.ArchiveSha256) || i.TargetOS == "" || i.TargetArch == "" {
		return ErrInvalid
	}
	if componentID == agentComponentID {
		if !i.HasAgent {
			return fmt.Errorf("%w：包内没有 Agent 本体", ErrInvalid)
		}
		return nil
	}
	if componentID == FileBundleID {
		if !i.HasFileBundle || i.TargetOS != "linux" || i.TargetArch != "x86_64" {
			return fmt.Errorf("%w：组合更新要求仅包含文件插件及其执行器的 Linux x86_64 v2 包", ErrInvalid)
		}
		return nil
	}
	ids := multiplePlugins(componentID)
	if len(ids) == 0 {
		ids = []string{componentID}
	}
	for _, id := range ids {
		if !slices.Contains(i.PluginIDs, id) {
			return fmt.Errorf("%w：预检归档不包含所选插件", ErrInvalid)
		}
	}
	if i.FullPlugins && i.SignatureStatus == "verified" && i.HasAgent && !i.HasFileBundle {
		if i.TargetOS == "linux" && slices.Contains(ids, filePluginID) {
			return fmt.Errorf("%w：Linux 文件插件只能通过配套签名组合更新", ErrInvalid)
		}
		return nil
	}
	if i.HasFileExecutor {
		if i.HasFileBundle {
			return fmt.Errorf("%w：此包不能单独更新插件，请选择文件组件组合更新", ErrInvalid)
		}
		return fmt.Errorf("%w：发行包包含 Linux 文件执行器，请用节点本机安装入口更新插件和执行器", ErrInvalid)
	}
	// 旧面板只认识 Agent 批次；独立插件包在回退时也没有可供它应用的 Agent 载荷。
	if i.HasAgent {
		return fmt.Errorf("%w：含 Agent 本体的混合包只支持独立更新 Agent，请改用独立插件包", ErrInvalid)
	}
	return nil
}

func (s *Service) Create(ctx context.Context, actor store.User, inspectionID string, req CreateRequest, load func(commit func(Inspection, []store.Node) error) error) (Batch, error) {
	if err := s.admin(actor.ID); err != nil {
		return Batch{}, err
	}
	if len(req.ConfirmationID) < 16 || !keySegment(req.ConfirmationID) || inspectionID == "" || !isDigest(req.ArchiveSha256) || len(req.NodeIDs) == 0 {
		return Batch{}, ErrInvalid
	}
	componentID, err := selectedComponent(req.ComponentID, req.ComponentIDs)
	if err != nil {
		return Batch{}, err
	}
	multi := multiplePlugins(componentID)
	ids := slices.Clone(req.NodeIDs)
	slices.Sort(ids)
	for j, id := range ids {
		if id == "" || (j > 0 && ids[j-1] == id) {
			return Batch{}, ErrInvalid
		}
	}
	if len(req.InstallNodeIDs) != 0 && (componentID == agentComponentID || componentID == FileBundleID || len(multi) != 0) {
		return Batch{}, fmt.Errorf("%w：installNodeIds 仅用于单插件安装", ErrInvalid)
	}
	installNodes := make(map[string]bool, len(req.InstallNodeIDs))
	for _, id := range req.InstallNodeIDs {
		if installNodes[id] || !slices.Contains(ids, id) {
			return Batch{}, fmt.Errorf("%w：安装节点必须在所选节点内，且不能重复", ErrInvalid)
		}
		installNodes[id] = true
	}
	installComponents := make(map[string][]string, len(req.InstallComponentsByNode))
	for id, installs := range req.InstallComponentsByNode {
		if len(multi) == 0 || !slices.Contains(ids, id) {
			return Batch{}, fmt.Errorf("%w：批量安装意图必须对应本次选中的节点", ErrInvalid)
		}
		components := slices.Clone(installs)
		slices.Sort(components)
		for j, plugin := range components {
			if !slices.Contains(multi, plugin) || (j > 0 && components[j-1] == plugin) {
				return Batch{}, fmt.Errorf("%w：安装插件必须在所选插件内，且不能重复", ErrInvalid)
			}
		}
		installComponents[id] = components
	}
	replay := func(ctx context.Context) (Batch, error) {
		b, err := s.get(ctx, actor.ID, req.ConfirmationID)
		if err != nil {
			return Batch{}, err
		}
		if b.InspectionID != inspectionID || b.ArchiveSha256 != req.ArchiveSha256 || b.ComponentID != componentID || len(b.Targets) != len(ids) {
			return Batch{}, ErrConflict
		}
		for j, t := range b.Targets {
			if t.NodeID != ids[j] || !slices.Equal(t.InstallComponentIDs, installComponents[t.NodeID]) ||
				(len(multi) == 0 && (t.Operation == operationInstall) != installNodes[t.NodeID]) {
				return Batch{}, ErrConflict
			}
		}
		return b, nil
	}
	if b, err := replay(ctx); !errors.Is(err, ErrNotFound) {
		return b, err
	}
	if load == nil {
		return Batch{}, ErrNotFound
	}
	created := false
	source := ""
	err = load(func(i Inspection, nodes []store.Node) error {
		if err := validateInspection(i, componentID); err != nil {
			return err
		}
		if i.ArchiveSha256 != req.ArchiveSha256 {
			return ErrInvalid
		}
		roster := make(map[string]bool, len(nodes))
		for _, n := range nodes {
			roster[n.ID] = !n.Maintenance
		}
		for _, id := range ids {
			if !roster[id] {
				return ErrConflict
			}
		}
		revision, reason := s.panelPolicy(ctx, i.SignatureStatus, i.SigningKeyID, componentID)
		if reason != "" {
			return fmt.Errorf("%w：%s", ErrConflict, reason)
		}
		now := s.now().UTC()
		b := store.NodeUpgradeBatch{ID: req.ConfirmationID, OwnerID: actor.ID, InspectionID: inspectionID,
			ArchiveSHA256: i.ArchiveSha256, Size: i.Size, TargetOS: i.TargetOS, TargetArch: i.TargetArch,
			SigningKeyID: i.SigningKeyID, SignatureStatus: i.SignatureStatus, PolicyRevision: revision, CreatedAt: now}
		if componentID != agentComponentID {
			b.PluginID = componentID
		}
		err := s.db.InsertNodeUpgrade(ctx, b, ids, installNodes, installComponents, now.Add(unsubmittedWindow))
		created = err == nil
		if i.SignatureStatus == "verified" {
			source = "（发行签名已核验）"
		} else {
			source = "（未签名例外）"
		}
		return err
	})
	if created {
		persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
		defer cancel()
		b, readErr := replay(persist)
		if readErr == nil {
			label := "确认节点升级批次"
			if componentID == FileBundleID {
				label = "确认节点文件组件组合更新批次：" + FileBundleID
			} else if len(multi) != 0 {
				label = "确认节点插件批量安装或升级：" + strings.Join(multi, "、")
			} else if componentID != agentComponentID {
				label = "确认节点插件更新批次：" + componentID
				if len(installNodes) != 0 {
					label = fmt.Sprintf("确认节点插件批次：%s（安装 %d 台，升级 %d 台）", componentID, len(installNodes), len(ids)-len(installNodes))
				}
			}
			s.record(persist, actor.ID, actor.Username, "submitNodeUpgrade", label+source, b.ID, "accepted", 202)
			s.syncBatchTasks(persist, actor.ID, b.ID)
		}
		return b, readErr
	}
	if err != nil {
		if b, lookupErr := replay(ctx); !errors.Is(lookupErr, ErrNotFound) {
			return b, lookupErr
		}
		if errors.Is(err, store.ErrNodeUpgradeConflict) {
			return Batch{}, ErrConflict
		}
		if errors.Is(err, store.ErrPluginSigningPolicyChanged) {
			return Batch{}, fmt.Errorf("%w：%s", ErrConflict, err)
		}
		return Batch{}, err
	}
	return Batch{}, ErrNotFound
}

func targetOf(t store.NodeUpgradeTarget, b *Batch) Target {
	out := Target{NodeID: t.NodeID, Name: t.Name, Status: t.Status, Message: t.Message, UploadID: t.UploadID, PrepareTaskID: t.PrepareTaskID, ApplyTaskID: t.ApplyTaskID}
	if len(b.ComponentIDs) != 0 {
		out.Operation = pluginOperation(len(b.ComponentIDs), len(t.InstallComponentIDs))
		out.InstallComponentIDs = t.InstallComponentIDs
	} else if t.Install {
		out.Operation = operationInstall
	}
	return out
}
func batchOf(b store.NodeUpgradeBatch) Batch {
	return Batch{ID: b.ID, InspectionID: b.InspectionID, ComponentID: effectiveComponent(b.PluginID), ComponentIDs: multiplePlugins(b.PluginID), ArchiveSha256: b.ArchiveSHA256, Size: b.Size, CreatedAt: b.CreatedAt, Targets: []Target{}}
}
func (s *Service) List(ctx context.Context, actor store.User) ([]Batch, error) {
	if err := s.admin(actor.ID); err != nil {
		return nil, err
	}
	rows, err := s.db.NodeUpgradeBatches(ctx, actor.ID, "")
	if err != nil {
		return nil, err
	}
	batches := []Batch{}
	for _, r := range rows {
		if len(batches) == 0 || batches[len(batches)-1].ID != r.Batch.ID {
			batches = append(batches, batchOf(r.Batch))
		}
		b := &batches[len(batches)-1]
		b.Targets = append(b.Targets, targetOf(r.Target, b))
	}
	return batches, nil
}
func (s *Service) Get(ctx context.Context, actor store.User, batchID string) (Batch, error) {
	if err := s.admin(actor.ID); err != nil {
		return Batch{}, err
	}
	return s.get(ctx, actor.ID, batchID)
}
func (s *Service) get(ctx context.Context, owner int64, batchID string) (Batch, error) {
	if batchID == "" {
		return Batch{}, ErrNotFound
	}
	rows, err := s.db.NodeUpgradeBatches(ctx, owner, batchID)
	if err != nil {
		return Batch{}, err
	}
	if len(rows) == 0 {
		return Batch{}, ErrNotFound
	}
	b := batchOf(rows[0].Batch)
	for _, r := range rows {
		b.Targets = append(b.Targets, targetOf(r.Target, &b))
	}
	return b, nil
}
func (s *Service) target(ctx context.Context, owner int64, batchID, nodeID string) (store.NodeUpgradeRow, error) {
	if batchID == "" || nodeID == "" {
		return store.NodeUpgradeRow{}, ErrNotFound
	}
	rows, err := s.db.NodeUpgradeBatches(ctx, owner, batchID)
	if err != nil {
		return store.NodeUpgradeRow{}, err
	}
	for _, r := range rows {
		if r.Target.NodeID == nodeID {
			return r, nil
		}
	}
	return store.NodeUpgradeRow{}, ErrNotFound
}

func accessReason(err error) string {
	switch {
	case errors.Is(err, store.ErrNodeMaintenance):
		return "节点已维护下线"
	case errors.Is(err, store.ErrNodeNotFound):
		return "节点已移除"
	default:
		return "节点不可达或无法确认原节点身份"
	}
}

func (s *Service) record(ctx context.Context, owner int64, username, op, label, target, outcome string, status int) bool {
	if s.audit == nil {
		return true
	}
	call, cancel := context.WithTimeout(context.WithoutCancel(ctx), rpcTimeout)
	defer cancel()
	err := s.audit.RecordOnce(call, audit.Entry{UserID: owner, Username: username, Operation: op, OperationLabel: label, Transport: "rest", Method: "POST", TargetID: target, Outcome: outcome, Status: status})
	if err != nil {
		slog.Error("记录节点升级审计失败", "operation", op)
		return false
	}
	return true
}

func targetOperationLabel(b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) string {
	switch {
	case len(multiplePlugins(b.PluginID)) != 0:
		label := "节点插件批量更新：" + t.Name + " / " + b.PluginID
		if len(t.InstallComponentIDs) != 0 {
			label += "（安装 " + strings.Join(t.InstallComponentIDs, "、") + "）"
		}
		return label
	case t.Install:
		return "节点插件安装：" + t.Name + " / " + b.PluginID
	case b.PluginID == FileBundleID:
		return "节点文件组件组合更新：" + t.Name + " / " + FileBundleID
	case b.PluginID != "":
		return "节点插件更新：" + t.Name + " / " + b.PluginID
	default:
		return "节点升级：" + t.Name
	}
}

func auditTarget(b store.NodeUpgradeBatch, t store.NodeUpgradeTarget) string {
	return fmt.Sprintf("%s/%s", b.ID, t.NodeID)
}

func (s *Service) notify() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
