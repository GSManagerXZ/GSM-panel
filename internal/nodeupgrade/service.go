package nodeupgrade

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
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
	PluginIDs                     []string
}

type CreateRequest struct {
	ConfirmationID string   `json:"confirmationId"`
	ArchiveSha256  string   `json:"archiveSha256"`
	ComponentID    string   `json:"componentId,omitempty"`
	NodeIDs        []string `json:"nodeIds"`
	InstallNodeIDs []string `json:"installNodeIds,omitempty"`
}

type TargetOption struct {
	NodeID       string `json:"nodeId"`
	Name         string `json:"name"`
	Eligible     bool   `json:"eligible"`
	Reason       string `json:"reason,omitempty"`
	OS           string `json:"os,omitempty"`
	Arch         string `json:"arch,omitempty"`
	AgentVersion string `json:"agentVersion,omitempty"`
	Operation    string `json:"operation,omitempty"`
}

type TargetOptions struct {
	ComponentID   string         `json:"componentId"`
	ArchiveSha256 string         `json:"archiveSha256"`
	Size          int64          `json:"size"`
	Targets       []TargetOption `json:"targets"`
}

type Batch struct {
	ID            string    `json:"id"`
	InspectionID  string    `json:"inspectionId"`
	ComponentID   string    `json:"componentId"`
	ArchiveSha256 string    `json:"archiveSha256"`
	Size          int64     `json:"size"`
	CreatedAt     time.Time `json:"createdAt"`
	Targets       []Target  `json:"targets"`
}

type Target struct {
	NodeID        string `json:"nodeId"`
	Name          string `json:"name"`
	Status        string `json:"status"`
	Message       string `json:"message,omitempty"`
	UploadID      string `json:"uploadId,omitempty"`
	PrepareTaskID string `json:"prepareTaskId,omitempty"`
	ApplyTaskID   string `json:"applyTaskId,omitempty"`
	Operation     string `json:"operation,omitempty"`
}

type Ticket struct {
	UploadID  string    `json:"uploadId"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type Service struct {
	db     *store.Store
	audit  *audit.Store
	access Access
	now    func() time.Time
	wake   chan struct{}
}

func New(db *store.Store, auditLog *audit.Store, access Access) *Service {
	return &Service{db: db, audit: auditLog, access: access, now: time.Now, wake: make(chan struct{}, 1)}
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

func (s *Service) Targets(ctx context.Context, inspection Inspection, nodes []store.Node, securePanel bool, componentID string) (TargetOptions, error) {
	componentID = effectiveComponent(componentID)
	if err := validateInspection(inspection, componentID); err != nil {
		return TargetOptions{}, err
	}
	out := TargetOptions{ComponentID: componentID, ArchiveSha256: inspection.ArchiveSha256, Size: inspection.Size, Targets: []TargetOption{}}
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
		case n.Maintenance:
			t.Reason = "节点已维护下线"
		case busy:
			t.Reason = "节点有未结束或待核查的安装或升级批次"
		default:
			call, cancel := context.WithTimeout(ctx, rpcTimeout)
			err := s.access(call, n.ID, func(current store.Node, c *agentclient.Client) error {
				t.Name = current.Name
				if securePanel && endpointScheme(current.Endpoint) == "http" {
					t.Reason = mixedContentReason
					return nil
				}
				if reason := checkPolicy(call, c, inspection, componentID, &t); reason != "" {
					t.Reason = reason
					return nil
				}
				t.Eligible = true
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

func checkPolicy(ctx context.Context, c *agentclient.Client, i Inspection, componentID string, t *TargetOption) string {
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
	operation := operationUpgrade
	if componentID == agentComponentID {
		if !p.GetSupportsAgentUpdate() {
			return "节点缺少独立更新执行器，请从节点的本机安装入口补齐"
		}
	} else {
		pluginID := componentID
		if componentID == FileBundleID {
			pluginID = filePluginID
		}
		installed := inv.GetInstalled()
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
			operation = operationInstall
		} else if plugin := installed[index]; plugin.GetUninstallPending() || !isDigest(plugin.GetPackageDigest()) {
			return "该插件正在卸载或无法核实当前构建；未提交安装或升级"
		}
		if componentID == FileBundleID {
			trusted := p.GetTrustedFileBundleSha256()
			if len(trusted) == 0 {
				return "节点未就绪或不支持文件组件组合更新；请从节点本机安装入口检查更新能力与现有文件授权"
			}
			if !slices.Contains(trusted, i.ArchiveSha256) {
				return "节点未认可此文件组件包的整包摘要；未提交更新"
			}
		}
	}
	if p.GetMaxArchiveBytes() < uint64(i.Size) {
		return "发行包超过节点允许的大小"
	}
	if !p.GetAcceptsUnsignedArchives() && (i.SignatureStatus != "verified" || i.SigningKeyID == "" || !slices.Contains(p.GetTrustedKeyIds(), i.SigningKeyID)) {
		return "节点要求受信发行签名，当前预检无法确认符合节点策略"
	}
	t.Operation = operation
	return ""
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
	if !slices.Contains(i.PluginIDs, componentID) {
		return fmt.Errorf("%w：预检归档不包含所选插件", ErrInvalid)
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
	componentID := effectiveComponent(req.ComponentID)
	ids := slices.Clone(req.NodeIDs)
	slices.Sort(ids)
	for j, id := range ids {
		if id == "" || (j > 0 && ids[j-1] == id) {
			return Batch{}, ErrInvalid
		}
	}
	if len(req.InstallNodeIDs) != 0 && (componentID == agentComponentID || componentID == FileBundleID) {
		return Batch{}, fmt.Errorf("%w：仅独立插件包支持网页安装", ErrInvalid)
	}
	installNodes := make(map[string]bool, len(req.InstallNodeIDs))
	for _, id := range req.InstallNodeIDs {
		if installNodes[id] || !slices.Contains(ids, id) {
			return Batch{}, fmt.Errorf("%w：安装节点必须在所选节点内，且不能重复", ErrInvalid)
		}
		installNodes[id] = true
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
			if t.NodeID != ids[j] || (t.Operation == operationInstall) != installNodes[t.NodeID] {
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
	err := load(func(i Inspection, nodes []store.Node) error {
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
		now := s.now().UTC()
		signingKeyID := ""
		if i.SignatureStatus == "verified" {
			signingKeyID = i.SigningKeyID
		}
		b := store.NodeUpgradeBatch{ID: req.ConfirmationID, OwnerID: actor.ID, InspectionID: inspectionID, ArchiveSHA256: i.ArchiveSha256, Size: i.Size, TargetOS: i.TargetOS, TargetArch: i.TargetArch, SigningKeyID: signingKeyID, CreatedAt: now}
		if componentID != agentComponentID {
			b.PluginID = componentID
		}
		err := s.db.InsertNodeUpgrade(ctx, b, ids, installNodes, now.Add(unsubmittedWindow))
		created = err == nil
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
			} else if componentID != agentComponentID {
				label = "确认节点插件更新批次：" + componentID
				if len(installNodes) != 0 {
					label = fmt.Sprintf("确认节点插件批次：%s（安装 %d 台，升级 %d 台）", componentID, len(installNodes), len(ids)-len(installNodes))
				}
			}
			s.record(persist, actor.ID, actor.Username, "submitNodeUpgrade", label, b.ID, "accepted", 202)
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
		return Batch{}, err
	}
	return Batch{}, ErrNotFound
}

func targetOf(t store.NodeUpgradeTarget) Target {
	out := Target{NodeID: t.NodeID, Name: t.Name, Status: t.Status, Message: t.Message, UploadID: t.UploadID, PrepareTaskID: t.PrepareTaskID, ApplyTaskID: t.ApplyTaskID}
	if t.Install {
		out.Operation = operationInstall
	}
	return out
}
func batchOf(b store.NodeUpgradeBatch) Batch {
	return Batch{ID: b.ID, InspectionID: b.InspectionID, ComponentID: effectiveComponent(b.PluginID), ArchiveSha256: b.ArchiveSHA256, Size: b.Size, CreatedAt: b.CreatedAt, Targets: []Target{}}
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
		b.Targets = append(b.Targets, targetOf(r.Target))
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
		b.Targets = append(b.Targets, targetOf(r.Target))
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
