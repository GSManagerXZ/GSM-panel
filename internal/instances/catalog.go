package instances

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const (
	DefaultListPage     = 1
	DefaultListPageSize = 20
	MaxListPageSize     = 100
	MaxListQueryRunes   = 200
)

type Status string

const (
	StatusNormal      Status = "normal"
	StatusCreating    Status = "creating"
	StatusDeleting    Status = "deleting"
	StatusNodeOffline Status = "nodeOffline"
)

// ListQuery 描述实例列表的后端分页、关键词搜索和筛选参数。
// Status 与 NodeID 为空表示不筛选，取值与口径见 catalog_filter.go。
type ListQuery struct {
	Page     int
	PageSize int
	Query    string
	Status   string
	NodeID   string
}

// ListSummary 汇总当前搜索与筛选条件下全部可访问实例的真实核实状态。
type ListSummary struct {
	Total   int `json:"total"`
	Running int `json:"running"`
	Stopped int `json:"stopped"`
	Other   int `json:"other"`
}

// ListPage 是后端分页、搜索与筛选后的实例列表响应。
type ListPage struct {
	Instances  []View      `json:"instances"`
	Page       int         `json:"page"`
	PageSize   int         `json:"pageSize"`
	Total      int         `json:"total"`
	TotalPages int         `json:"totalPages"`
	Query      string      `json:"query,omitempty"`
	Status     string      `json:"status,omitempty"`
	NodeID     string      `json:"nodeId,omitempty"`
	Nodes      []ListNode  `json:"nodes"`
	Summary    ListSummary `json:"summary"`
}

// View 不直接序列化持久记录；普通用户只看到身份、时效和可用的运行能力。
type InstanceCapabilitiesView struct {
	ManagedStdin bool `json:"managedStdin"`
	Limits       bool `json:"limits,omitempty"`
}

type View struct {
	MinecraftCore             string                   `json:"minecraftCore,omitempty"`
	MarketGameID              string                   `json:"marketGameId,omitempty"`
	MarketGameName            string                   `json:"marketGameName,omitempty"`
	MarketGameImageURL        string                   `json:"marketGameImageUrl,omitempty"`
	SteamAppID                string                   `json:"steamAppId,omitempty"`
	SteamAccountID            string                   `json:"steamAccountId,omitempty"`
	SteamBranch               string                   `json:"steamBranch,omitempty"`
	SteamMaintenanceAvailable *bool                    `json:"steamMaintenanceAvailable,omitempty"`
	DeploymentError           string                   `json:"deploymentError,omitempty"`
	ID                        string                   `json:"id"`
	NodeID                    string                   `json:"nodeId"`
	NodeName                  string                   `json:"nodeName"`
	Provider                  string                   `json:"provider"`
	Name                      string                   `json:"name"`
	Mode                      string                   `json:"mode"`
	Status                    Status                   `json:"status"`
	State                     string                   `json:"state"`
	RunID                     string                   `json:"runId,omitempty"`
	RunMode                   string                   `json:"runMode,omitempty"`
	Terminal                  bool                     `json:"terminal"`
	Resources                 bool                     `json:"resources"`
	GracefulStop              bool                     `json:"gracefulStop"`
	ForceStop                 bool                     `json:"forceStop"`
	Capabilities              InstanceCapabilitiesView `json:"capabilities"`
	Version                   int64                    `json:"version"`
	Revision                  int64                    `json:"revision,omitempty"`
	ObservedAt                *time.Time               `json:"observedAt,omitempty"`
	ExpiresAt                 *time.Time               `json:"expiresAt,omitempty"`
	ExpiryPending             bool                     `json:"expiryPending,omitempty"`
	WorkDir                   string                   `json:"workDir,omitempty"`
	StopInput                 string                   `json:"stopInput,omitempty"`
	MemberIDs                 *[]int64                 `json:"memberIds,omitempty"`
	AutoDelete                *bool                    `json:"autoDelete,omitempty"`
	DeleteAfterDays           int                      `json:"deleteAfterDays,omitempty"`
	Config                    map[string]any           `json:"config,omitempty"`
	MinecraftSaveEdition      string                   `json:"minecraftSaveEdition,omitempty"`
	BackupKind                string                   `json:"backupKind,omitempty"`
	HasGameConfigFiles        *bool                    `json:"hasGameConfigFiles,omitempty"`
	HasDirectoryBackups       bool                     `json:"hasDirectoryBackups,omitempty"`
	GamePresetID              string                   `json:"gamePresetId,omitempty"`
	GamePreset                *gamepresets.Summary     `json:"gamePreset,omitempty"`
	InstanceTemplate          *TemplateReference       `json:"instanceTemplate,omitempty"`
	Connections               []ports.Connection       `json:"connections,omitempty"`
	PortAssignments           []ports.Assignment       `json:"portAssignments,omitempty"`
	External                  bool                     `json:"external,omitempty"`
	Deleting                  bool                     `json:"deleting,omitempty"`
	CanResumeDeletion         bool                     `json:"canResumeDeletion,omitempty"`
	OperationID               string                   `json:"operationId,omitempty"`
	OperationStatus           string                   `json:"operationStatus,omitempty"`
	Storage                   *StorageView             `json:"storage,omitempty"`
}

func (s *Service) catalogView(r Record, admin bool, config map[string]any, c instancewire.Caps) View {
	v := View{ID: r.ID, NodeID: r.NodeID, NodeName: r.NodeName, Provider: r.Provider, Name: r.Name, Mode: r.Mode,
		Status: StatusNormal, State: r.State, RunID: r.RunID, RunMode: r.RunMode, Terminal: r.Terminal, Resources: r.Resources,
		Capabilities: InstanceCapabilitiesView{ManagedStdin: c.ByMode["native"].ManagedStdin, Limits: r.Mode == "native" && c.ByMode["native"].Limits},
		Version:      r.Version, ObservedAt: r.ObservedAt, ExpiresAt: r.ExpiresAt, Deleting: r.Deleting, GamePresetID: r.GamePresetID}
	v.MinecraftSaveEdition, _, _ = minecraftSavePreset(r.GamePresetID)
	v.MarketGameID, v.MarketGameName = r.MarketGameID, r.MarketGameName
	if r.MarketGameID != "" {
		v.MarketGameImageURL = s.steamMarketImageURL(r.MarketGameID)
	}
	// 模组与插件入口按实例预设匹配显示，不要求原部署记录；删除中或没有有效远端实例编号时不显示，安装资格仍由节点预检核实。
	if catalogRemoteID(r.RemoteID) && !r.Deleting {
		v.MinecraftCore = minecraftModCoreFromPreset(r.GamePresetID)
	}
	if admin {
		v.SteamAppID = r.SteamAppID
		v.SteamAccountID = r.SteamAccountID
		v.SteamBranch = r.SteamBranch
		if r.MarketGameID != "" {
			available := r.SteamDirectory != "" && r.SteamAppID != ""
			v.SteamMaintenanceAvailable = &available
		}
	}
	if r.Deleting {
		v.Status = StatusDeleting
	}
	if v.State == "" {
		v.State = "unknown"
	}
	if v.Mode == "" {
		v.Mode = "unknown"
	}
	if v.RunID != "" && (v.State == "running" || v.State == "stopping") {
		v.GracefulStop = c.ByMode[v.RunMode].GracefulStop
		v.ForceStop = c.CanForceStopRun(v.RunMode)
	}
	v.ExpiryPending = r.ExpiresAt != nil && !s.now().Before(*r.ExpiresAt) && v.State != "stopped" && v.State != "exited"
	if admin {
		members := append([]int64{}, r.MemberIDs...)
		v.WorkDir, v.StopInput, v.MemberIDs, v.AutoDelete, v.DeleteAfterDays, v.Config, v.External, v.Revision = r.WorkDir, r.StopInput, &members, &r.AutoDelete, r.DeleteAfterDays, portConfigView(r, config), r.External, r.Revision
	}
	return v
}

func (s *Service) steamProjection(ctx context.Context, v *View, admin bool) error {
	if v.MarketGameID == "" && !v.Deleting {
		if err := s.templateSteamProjection(ctx, v); err != nil {
			return err
		}
		if admin && v.MarketGameID != "" {
			available := false
			v.SteamMaintenanceAvailable = &available
		}
	}
	if v.MarketGameID == "" || v.Deleting {
		return nil
	}
	phase, message, err := s.db.SteamInstanceStatus(ctx, v.ID)
	if err != nil {
		return err
	}
	switch phase {
	case "", "succeeded":
		return nil
	case "failed", "cancelled":
		v.Status = "deploymentFailed"
	default:
		v.Status = "deploying"
	}
	if admin {
		v.DeploymentError = message
	}
	return nil
}

func nodeUnavailable(err error) bool {
	return errors.Is(err, nodes.ErrOffline) || errors.Is(err, nodes.ErrIdentity) ||
		errors.Is(err, store.ErrNodeMaintenance) || errors.Is(err, store.ErrNodeNotFound)
}

func (v *View) markNodeOffline(err error) {
	if !nodeUnavailable(err) {
		return
	}
	v.Status = StatusNodeOffline
	v.State, v.RunID, v.RunMode = "unknown", "", ""
	v.Terminal, v.Resources, v.GracefulStop, v.ForceStop = false, false, false, false
	v.Capabilities = InstanceCapabilitiesView{}
}

func catalogUnverified(r Record) Record {
	r.State, r.RunID, r.RunMode, r.Terminal, r.Resources = "unknown", "", "", false, false
	return r
}

func (s *Service) catalogObserve(r Record, snap instancewire.Snapshot, c instancewire.Caps) Record {
	r.Name, r.Mode, r.Revision = snap.Name, snap.Mode, snap.Revision
	r.State, r.RunID, r.RunMode = snap.State, snap.RunID, snap.RunMode
	r.ObservedAt = new(s.now().UTC())
	r.Terminal, r.Resources = false, false
	if mode, ok := c.ByMode[snap.RunMode]; ok && snap.RunID != "" && (snap.State == "running" || snap.State == "stopping") {
		r.Terminal = mode.Terminal && snap.Terminal
		r.Resources = mode.Resources && snap.RunMode != "pty"
	}
	return r
}

func normalizeListQuery(q ListQuery) (listFilter, error) {
	f := listFilter{page: q.Page, pageSize: q.PageSize}
	if f.page == 0 {
		f.page = DefaultListPage
	}
	if f.page < 1 {
		return listFilter{}, catalogInvalid("页码必须为大于等于 1 的整数")
	}
	if f.pageSize == 0 {
		f.pageSize = DefaultListPageSize
	}
	if f.pageSize < 1 || f.pageSize > MaxListPageSize {
		return listFilter{}, catalogInvalid("每页数量须为 1 到 100 的整数")
	}
	if len(q.Query) > MaxListQueryRunes*4+256 {
		return listFilter{}, catalogInvalid("搜索关键词长度不能超过 200 个字符")
	}
	f.query = strings.TrimSpace(q.Query)
	if utf8.RuneCountInString(f.query) > MaxListQueryRunes {
		return listFilter{}, catalogInvalid("搜索关键词长度不能超过 200 个字符")
	}
	if f.query != "" {
		f.tokens = strings.Fields(strings.ToLower(f.query))
	}
	if err := f.setFilters(q.Status, q.NodeID); err != nil {
		return listFilter{}, err
	}
	return f, nil
}

// matchesInstanceQuery 仅匹配对两种角色都可见的身份与节点字段，避免普通用户探测受限配置。
func matchesInstanceQuery(v View, tokens []string) bool {
	if len(tokens) == 0 {
		return true
	}
	fields := [4]string{
		strings.ToLower(v.Name),
		strings.ToLower(v.ID),
		strings.ToLower(v.NodeName),
		strings.ToLower(v.NodeID),
	}
	for _, token := range tokens {
		matched := false
		for _, field := range fields {
			if strings.Contains(field, token) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func compareInstanceView(a, b View) int {
	an, bn := strings.TrimSpace(a.Name), strings.TrimSpace(b.Name)
	if (an == "") != (bn == "") {
		if an == "" {
			return 1
		}
		return -1
	}
	if c := strings.Compare(strings.ToLower(an), strings.ToLower(bn)); c != 0 {
		return c
	}
	if c := strings.Compare(an, bn); c != 0 {
		return c
	}
	return strings.Compare(a.ID, b.ID)
}

func summarizeInstanceViews(views []View) ListSummary {
	summary := ListSummary{Total: len(views)}
	for _, v := range views {
		switch instanceFilterBucket(v) {
		case FilterRunning:
			summary.Running++
		case FilterStopped:
			summary.Stopped++
		default:
			summary.Other++
		}
	}
	return summary
}

func (s *Service) List(ctx context.Context, actor Actor, q ListQuery) (ListPage, error) {
	if err := actor.check(false); err != nil {
		return ListPage{}, err
	}
	filter, err := normalizeListQuery(q)
	if err != nil {
		return ListPage{}, err
	}
	page, pageSize := filter.page, filter.pageSize
	admin := actor.User.Role == "admin"
	observed := map[string]catalogObservation{}
	caps := map[string]instancewire.Caps{}
	nodeErrors := map[string]error{}
	if admin {
		if err := s.catalogDiscover(ctx, actor, observed, caps, nodeErrors); err != nil {
			return ListPage{}, err
		}
	}
	records, err := s.all(ctx)
	if err != nil {
		return ListPage{}, err
	}
	views := make([]View, 0, len(records))
	seen := map[string]bool{}
	for _, r := range records {
		if err := actor.check(false); err != nil {
			return ListPage{}, err
		}
		if !admin && !ordinaryInstanceAccess(r, actor.User.ID, s.now()) {
			continue
		}
		if r.RemoteID == "" {
			continue
		}
		if admin {
			if observation, ok := observed[r.ID]; ok {
				r, err = s.catalogListObservation(ctx, actor, r, observation, caps[r.NodeID])
				if errors.Is(err, ErrNotFound) {
					continue
				}
				if err != nil {
					return ListPage{}, err
				}
			} else {
				r = catalogUnverified(r)
			}
		} else {
			r, _, err = s.catalogRead(ctx, actor, r, caps, nodeErrors)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return ListPage{}, err
			}
		}
		seen[r.ID] = true
		views = append(views, s.catalogView(r, admin, nil, caps[r.NodeID]))
	}
	if admin {
		ops, err := s.operations(ctx, "", true)
		if err != nil {
			return ListPage{}, err
		}
		for _, op := range ops {
			if seen[op.InstanceID] {
				for i := range views {
					if views[i].ID == op.InstanceID {
						views[i].CanResumeDeletion = views[i].OperationID == "" && op.ActorID == actor.User.ID && deletionRecoveryStep(op) >= 0
						views[i].OperationID, views[i].OperationStatus = op.ID, op.visibleStatus()
						break
					}
				}
			} else if op.Action == "create" || op.Action == templateInstantiate {
				views = append(views, s.catalogPending(op))
			}
		}
	}
	if err := actor.check(false); err != nil {
		return ListPage{}, err
	}
	matched := make([]View, 0, len(views))
	accessible := make([]View, 0, len(views))
	for _, v := range views {
		if err := s.steamProjection(ctx, &v, admin); err != nil {
			return ListPage{}, err
		}
		v.markNodeOffline(nodeErrors[v.NodeID])
		accessible = append(accessible, v)
		if matchesInstanceQuery(v, filter.tokens) && matchesInstanceFilter(v, filter) {
			matched = append(matched, v)
		}
	}
	slices.SortFunc(matched, compareInstanceView)
	summary := summarizeInstanceViews(matched)
	total := len(matched)
	totalPages := 0
	if total > 0 {
		totalPages = (total + pageSize - 1) / pageSize
	}
	pageItems := []View{}
	if total > 0 && page <= totalPages {
		start := (page - 1) * pageSize
		end := min(start+pageSize, total)
		pageItems = append(pageItems, matched[start:end]...)
	}
	summaries := map[string]*gamepresets.Summary{}
	for i := range pageItems {
		p := &pageItems[i]
		if summary, ok := summaries[p.GamePresetID]; ok {
			p.GamePreset = summary
			continue
		}
		if err := s.setGamePresetSummary(ctx, p); err != nil {
			return ListPage{}, err
		}
		summaries[p.GamePresetID] = p.GamePreset
	}
	return ListPage{
		Instances:  pageItems,
		Page:       page,
		PageSize:   pageSize,
		Total:      total,
		TotalPages: totalPages,
		Query:      filter.query,
		Status:     filter.status,
		NodeID:     filter.nodeID,
		Nodes:      listNodeOptions(accessible),
		Summary:    summary,
	}, nil
}

type catalogObservation struct {
	snapshot   instancewire.Snapshot
	version    int64
	observedAt *time.Time
}

func (s *Service) catalogListObservation(ctx context.Context, actor Actor, r Record, o catalogObservation, c instancewire.Caps) (Record, error) {
	defer s.lock(r.ID)()
	r, err := s.authorized(ctx, actor, r.ID, true)
	if err != nil {
		return Record{}, err
	}
	if r.Version != o.version || !catalogSameTime(o.observedAt, r.ObservedAt) {
		return catalogUnverified(r), nil
	}
	return s.catalogCommitObservation(ctx, r, o.snapshot, c, true)
}

func (s *Service) catalogDiscover(ctx context.Context, actor Actor, observed map[string]catalogObservation, caps map[string]instancewire.Caps, nodeErrors map[string]error) error {
	if s.wire == nil {
		return nil
	}
	nodes, err := s.db.Nodes(ctx)
	if err != nil {
		return err
	}
	for _, node := range nodes {
		if err := actor.check(true); err != nil {
			return err
		}
		if node.Maintenance {
			nodeErrors[node.ID] = store.ErrNodeMaintenance
			continue
		}
		c, err := s.wire.Capabilities(ctx, node.ID)
		if err != nil {
			nodeErrors[node.ID] = err
			continue
		}
		caps[node.ID] = c
		if err := s.catalogRecover(ctx, node.ID); err != nil {
			return err
		}
		for _, provider := range []string{"process.native", "process.docker"} {
			if !c.SupportsAction(provider, "instance.list", false) {
				continue
			}
			if err := actor.check(true); err != nil {
				return err
			}
			err := func() error {
				// 读取清单与注册新 tuple 同步，避免创建回执与外部发现争用同一 UUID。
				defer s.lock("dirs:" + node.ID)()
				snapshots, err := s.wire.List(ctx, node.ID, provider)
				if err != nil {
					if nodeUnavailable(err) {
						nodeErrors[node.ID] = err
					}
					return nil
				}
				if err := actor.check(true); err != nil {
					return err
				}
				for _, snap := range snapshots {
					if !catalogRemoteID(snap.ID) || provider != catalogProvider(snap.Mode) {
						continue
					}
					r, err := s.lookup(ctx, node.ID, provider, snap.ID)
					if errors.Is(err, ErrNotFound) {
						pending, err := s.db.SteamCreating(ctx, node.ID, snap.ID)
						if err != nil {
							return err
						}
						if pending {
							continue
						}
						pending, err = s.db.InstanceTemplateCreating(ctx, node.ID, snap.ID)
						if err != nil {
							return err
						}
						if pending {
							continue
						}
						r = Record{ID: uuid.NewString(), NodeID: node.ID, NodeName: node.Name, Provider: provider, RemoteID: snap.ID, Version: 1, External: true}
						r = s.catalogObserve(r, snap, c)
						r.WorkDir, r.Directories = catalogReferences(c.OS, snap.Config, nil)
						if err := s.put(ctx, r); err != nil {
							return err
						}
					} else if err != nil {
						return err
					}
					if err := s.observeDockerPorts(ctx, r, snap); err != nil {
						return err
					}
					observed[r.ID] = catalogObservation{snapshot: snap, version: r.Version, observedAt: r.ObservedAt}
				}
				return nil
			}()
			if err != nil {
				return err
			}
			if nodeErrors[node.ID] != nil {
				break
			}
		}
	}
	return nil
}

func (s *Service) catalogPending(op operationRecord) View {
	r := Record{ID: op.InstanceID, NodeID: op.NodeID, NodeName: op.NodeName, Provider: op.Provider, Name: op.Name}
	if op.CatalogRecord != nil {
		r.Mode, r.GamePresetID = op.CatalogRecord.Mode, op.CatalogRecord.GamePresetID
	}
	v := s.catalogView(r, true, nil, instancewire.Caps{})
	v.Status = StatusCreating
	v.OperationID, v.OperationStatus = op.ID, op.Status
	return v
}

func (s *Service) Detail(ctx context.Context, actor Actor, id string) (View, error) {
	return s.detail(ctx, actor, id, false)
}

// AssistantDetail 只为进程内的人工确认提供节点配置代次，不改变普通用户的公共响应。
func (s *Service) AssistantDetail(ctx context.Context, actor Actor, id string) (View, error) {
	return s.detail(ctx, actor, id, true)
}

func (s *Service) detail(ctx context.Context, actor Actor, id string, withApprovalRevision bool) (View, error) {
	r, err := s.authorized(ctx, actor, id, false)
	admin := actor.User.Role == "admin"
	if err != nil {
		if admin && errors.Is(err, ErrNotFound) {
			ops, e := s.operations(ctx, id, true)
			if e != nil {
				return View{}, e
			}
			for _, op := range ops {
				if op.Action == "create" || op.Action == templateInstantiate {
					view := s.catalogPending(op)
					if s.wire != nil {
						_, nodeErr := s.wire.Capabilities(ctx, op.NodeID)
						view.markNodeOffline(nodeErr)
					}
					return view, actor.check(true)
				}
			}
		}
		return View{}, err
	}
	caps := map[string]instancewire.Caps{}
	nodeErrors := map[string]error{}
	r, config, err := s.catalogRead(ctx, actor, r, caps, nodeErrors)
	if err != nil {
		return View{}, err
	}
	view := s.catalogView(r, admin, config, caps[r.NodeID])
	if withApprovalRevision {
		view.Revision = r.Revision
	}
	if err := s.steamProjection(ctx, &view, admin); err != nil {
		return View{}, err
	}
	view.markNodeOffline(nodeErrors[r.NodeID])
	st, err := s.loadStorage(ctx, r.ID)
	if err != nil {
		return View{}, err
	}
	if view.Status != StatusNodeOffline {
		if !st.Known && r.WorkDir != "" && caps[r.NodeID].SupportsAction(instancewire.Files, storageCapabilitiesAction, false) {
			// 刚创建的实例可先显示待统计；实际采样仍交给逐节点调度。
			call, cancel := context.WithTimeout(ctx, 2*time.Second)
			capability, err := s.storageCapability(call, r.NodeID)
			cancel()
			st.Available = err == nil && capability.Enabled
		}
		st = s.refreshStorageProjection(ctx, r, st)
	}
	view.Storage = st.view(r, admin, view.Status == StatusNodeOffline)
	if err := s.setGamePresetSummary(ctx, &view); err != nil {
		return View{}, err
	}
	if err := s.setBackupHistory(ctx, &view); err != nil {
		return View{}, err
	}
	if err := s.setPortConnections(ctx, r, &view, admin); err != nil {
		return View{}, err
	}
	if admin {
		mode, err := s.db.PanelNodeMode(ctx)
		if err != nil {
			return View{}, err
		}
		if mode.Mode == store.MultiNode {
			t, err := s.db.InstanceTemplateLink(ctx, id)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return View{}, err
			}
			if err == nil {
				view.InstanceTemplate = &TemplateReference{ID: t.ID, NodeID: t.NodeID, Name: t.Name, Version: t.Version}
			}
		}
		ops, err := s.operations(ctx, id, true)
		if err != nil {
			return View{}, err
		}
		if len(ops) > 0 {
			op := ops[len(ops)-1]
			view.OperationID, view.OperationStatus = op.ID, op.visibleStatus()
			view.CanResumeDeletion = len(ops) == 1 && op.ActorID == actor.User.ID && deletionRecoveryStep(op) >= 0
		} else if r.ExpiresAt != nil && !s.now().Before(*r.ExpiresAt) {
			ops, err = s.operations(ctx, id, false)
			if err != nil {
				return View{}, err
			}
			for i := len(ops) - 1; i >= 0; i-- {
				op := ops[i]
				if op.Status == opFailed && op.Version == r.Version && catalogSameTime(op.ExpiresAt, r.ExpiresAt) && (op.Action == "expire" || op.Action == "delete" && op.Automatic) {
					view.OperationID, view.OperationStatus = op.ID, op.Status
					break
				}
			}
		}
	}
	_, err = s.authorized(ctx, actor, id, false)
	return view, err
}

func (s *Service) catalogRead(ctx context.Context, actor Actor, r Record, caps map[string]instancewire.Caps, nodeErrors map[string]error) (Record, map[string]any, error) {
	defer s.lock(r.ID)()
	current, err := s.authorized(ctx, actor, r.ID, false)
	if err != nil {
		return Record{}, nil, err
	}
	r = current
	if s.wire == nil || nodeErrors[r.NodeID] != nil {
		return catalogUnverified(r), nil, nil
	}
	c, ok := caps[r.NodeID]
	if !ok {
		c, err = s.wire.Capabilities(ctx, r.NodeID)
		if err != nil {
			nodeErrors[r.NodeID] = err
			return catalogUnverified(r), nil, nil
		}
		caps[r.NodeID] = c
	}
	if err := actor.check(false); err != nil {
		return Record{}, nil, err
	}
	snap, err := s.wire.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
	if nodeUnavailable(err) {
		nodeErrors[r.NodeID] = err
	}
	if err != nil || snap.ID != r.RemoteID || r.Provider != catalogProvider(snap.Mode) {
		return catalogUnverified(r), nil, nil
	}
	if _, err := s.authorized(ctx, actor, r.ID, false); err != nil {
		return Record{}, nil, err
	}
	r, err = s.catalogCommitObservation(ctx, r, snap, c, false)
	return r, snap.Config, err
}

func (s *Service) catalogCommitObservation(ctx context.Context, r Record, snap instancewire.Snapshot, c instancewire.Caps, reconcile bool) (Record, error) {
	next := s.catalogObserve(r, snap, c)
	// 不让详情刷新盖过尚未发布的目录归属与配置版本。
	ops, err := s.operations(ctx, r.ID, true)
	if err != nil {
		return Record{}, err
	}
	for _, op := range ops {
		if op.Action != "edit" && op.Action != "create" {
			continue
		}
		if reconcile {
			if restored, ok, err := s.catalogReconcileEdit(ctx, r, snap, c, op); ok || err != nil {
				return restored, err
			}
		}
		return next, nil
	}
	if next.Revision != r.Revision {
		defer s.lock("dirs:" + r.NodeID)()
		if err := s.observeDockerPorts(ctx, r, snap); err != nil {
			return Record{}, err
		}
		work, refs := catalogReferences(c.OS, snap.Config, nil)
		if snap.Mode != "docker" {
			next.WorkDir = work
		} else if !slices.ContainsFunc(refs, func(d Directory) bool { return catalogPathKey(c.OS, d.Path) == catalogPathKey(c.OS, r.WorkDir) }) {
			next.WorkDir = ""
		}
		if next.WorkDir != r.WorkDir {
			next.FileWorkProof = nil
		}
		next.Directories = catalogMergeDirectories(c.OS, r.Directories, refs)
		next.Version++
	}
	if err := s.update(ctx, next); err != nil {
		return Record{}, err
	}
	return next, nil
}

func (s *Service) catalogPolicy(ctx context.Context, r Record, in AssignmentInput) (Record, error) {
	if in.ExpiresAt != nil {
		expiry := in.ExpiresAt.UTC()
		if !expiry.After(s.now()) && (r.ExpiresAt == nil || !expiry.Equal(*r.ExpiresAt)) {
			return r, catalogInvalid("新设置的到期时间必须晚于当前时间")
		}
		in.ExpiresAt = &expiry
	}
	if in.AutoDelete && in.ExpiresAt == nil {
		return r, catalogInvalid("启用自动删除必须设置到期时间")
	}
	if in.DeleteAfterDays < 0 || int64(in.DeleteAfterDays) > 36500 {
		return r, catalogInvalid("自动删除延迟天数不在有效范围内")
	}
	if in.AutoDelete && in.DeleteAfterDays == 0 {
		in.DeleteAfterDays = 7
	}
	if !in.AutoDelete {
		in.DeleteAfterDays = 0
	}
	members := append([]int64{}, in.MemberIDs...)
	slices.Sort(members)
	members = slices.Compact(members)
	for _, id := range members {
		active, err := s.db.ActiveOrdinary(ctx, id)
		if err != nil {
			return r, err
		}
		if !active {
			return r, catalogInvalid(fmt.Sprintf("账号 %d 不是可用的普通用户", id))
		}
	}
	r.MemberIDs, r.ExpiresAt, r.AutoDelete, r.DeleteAfterDays = members, in.ExpiresAt, in.AutoDelete, in.DeleteAfterDays
	return r, nil
}

func (s *Service) Assign(ctx context.Context, actor Actor, id string, in AssignmentInput) (View, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, actor, id, true)
	if err != nil {
		return View{}, err
	}
	if r.RemoteID == "" || in.Version != r.Version {
		return View{}, ErrConflict
	}
	if r.Deleting {
		ops, err := s.operations(ctx, id, true)
		if err != nil {
			return View{}, err
		}
		if !slices.ContainsFunc(ops, func(op operationRecord) bool { return op.Action == "delete" && op.Automatic }) {
			return View{}, ErrConflict
		}
	}
	next, err := s.catalogPolicy(ctx, r, in)
	if err != nil {
		return View{}, err
	}
	if err := actor.check(true); err != nil {
		return View{}, err
	}
	members := !slices.Equal(r.MemberIDs, next.MemberIDs)
	expiry := !catalogSameTime(r.ExpiresAt, next.ExpiresAt) || r.AutoDelete != next.AutoDelete || r.DeleteAfterDays != next.DeleteAfterDays
	if members || expiry {
		update := store.InstanceAssignmentUpdate{Version: r.Version, UpdateExpiry: expiry, ExpiresAt: next.ExpiresAt, AutoDelete: next.AutoDelete, DeleteAfterDays: next.DeleteAfterDays}
		if members {
			update.MemberIDs = next.MemberIDs
		}
		data, err := s.db.UpdateInstanceAndInvalidateSchedules(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, update, s.now().UTC())
		if errors.Is(err, sql.ErrNoRows) {
			return View{}, ErrConflict
		}
		if err != nil {
			return View{}, err
		}
		s.changed()
		if members {
			s.record(ctx, actor, "setInstanceMembers", "分配实例：「"+r.Name+"」", id, "success")
		}
		if expiry {
			s.record(ctx, actor, "setInstanceExpiry", "设置实例到期：「"+r.Name+"」", id, "success")
		}
		next, err = decodeRecord(data, nil)
		if err != nil {
			return View{}, err
		}
	}
	return s.catalogView(catalogUnverified(next), true, nil, instancewire.Caps{}), nil
}

func catalogSameTime(a, b *time.Time) bool {
	return a == nil && b == nil || a != nil && b != nil && a.Equal(*b)
}
func catalogInvalid(message string) error { return fmt.Errorf("%w：%s", ErrInvalid, message) }
func catalogRemoteID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed != uuid.Nil && parsed.String() == id
}
func catalogProvider(mode string) string {
	switch mode {
	case "native", "pty":
		return "process.native"
	case "docker":
		return "process.docker"
	default:
		return ""
	}
}
