package server

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

type releaseChoice struct {
	ID       string `json:"id"`
	Snapshot string `json:"snapshot"`
}

type releaseNodeSelection struct {
	NodeID  string          `json:"nodeId"`
	Plugins []releaseChoice `json:"plugins"`
}

type releaseConfirmation struct {
	ConfirmationID string                 `json:"confirmationId"`
	ArchiveSHA256  string                 `json:"archiveSha256"`
	Nodes          []releaseNodeSelection `json:"nodes"`
	PanelSnapshot  string                 `json:"panelSnapshot,omitempty"`
}

type releasePanelOption struct {
	Version         string `json:"version"`
	CurrentVersion  string `json:"currentVersion"`
	SignatureStatus string `json:"signatureStatus"`
	Compatible      bool   `json:"compatible"`
	Available       bool   `json:"available"`
	Default         bool   `json:"defaultSelected"`
	Reason          string `json:"reason,omitempty"`
	Snapshot        string `json:"snapshot"`
}

type releaseOptions struct {
	InspectionID   string                          `json:"inspectionId"`
	ArchiveSHA256  string                          `json:"archiveSha256"`
	Size           int64                           `json:"size"`
	Main           systemupgrade.ArchiveSlice      `json:"main"`
	FileComponents *systemupgrade.ArchiveSlice     `json:"fileComponents,omitempty"`
	Panel          releasePanelOption              `json:"panel"`
	Nodes          []nodeupgrade.ReleaseNodeOption `json:"nodes"`
}

// 计划可脱离上传预检和原浏览器页面读取，不能作为新确认重放。
type releasePlan struct {
	InspectionID  string
	ArchiveSHA256 string
	Size          int64
	Main          systemupgrade.ArchiveSlice
	Files         *systemupgrade.ArchiveSlice
	RequestHash   string
	Panel         *releasePanelPlan
	Steps         []releaseStepPlan
}

type releasePanelPlan struct {
	Version, Previous, Candidate, KeyID string
}

type releaseStepPlan struct {
	Kind, Name   string
	ComponentIDs []string
	Child        store.ReleaseChild
}

func validReleaseHex(v string, size int) bool {
	if len(v) != size || strings.ToLower(v) != v {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}

func (in *releaseConfirmation) normalize() bool {
	if !validReleaseHex(in.ConfirmationID, 32) || !validReleaseHex(in.ArchiveSHA256, 64) || in.Nodes == nil || len(in.Nodes) > 128 ||
		(in.PanelSnapshot != "" && !validReleaseHex(in.PanelSnapshot, 64)) || (len(in.Nodes) == 0 && in.PanelSnapshot == "") {
		return false
	}
	if len(in.Nodes) == 0 {
		in.Nodes = nil
	}
	slices.SortFunc(in.Nodes, func(a, b releaseNodeSelection) int { return strings.Compare(a.NodeID, b.NodeID) })
	for j, n := range in.Nodes {
		if n.NodeID == "" || len(n.NodeID) > 128 || len(n.Plugins) == 0 || len(n.Plugins) > 64 || (j > 0 && in.Nodes[j-1].NodeID == n.NodeID) {
			return false
		}
		slices.SortFunc(n.Plugins, func(a, b releaseChoice) int { return strings.Compare(a.ID, b.ID) })
		for k, p := range n.Plugins {
			if p.ID == "" || len(p.ID) > 120 || !validReleaseHex(p.Snapshot, 64) || (k > 0 && n.Plugins[k-1].ID == p.ID) {
				return false
			}
		}
	}
	return true
}

func (s *Server) releaseInspection(inspectionID string, ownerID int64) (systemupgrade.Result, error) {
	if s.SystemUpgrade == nil {
		return systemupgrade.Result{}, os.ErrNotExist
	}
	var result systemupgrade.Result
	err := s.SystemUpgrade.WithNodeInspection(inspectionID, ownerID, func(i systemupgrade.Inspection) error {
		if i.Result.Distribution == nil {
			return fmt.Errorf("%w：此预检不是完整发行 ZIP，请使用原单包升级入口", nodeupgrade.ErrInvalid)
		}
		result = *i.Result
		return nil
	})
	return result, err
}

func (s *Server) releaseOptions(ctx context.Context, inspectionID string, result systemupgrade.Result, selected []releaseNodeSelection) (releaseOptions, error) {
	r := result.Panel
	out := releaseOptions{InspectionID: inspectionID, ArchiveSHA256: result.ArchiveSHA256, Size: result.ArchiveSize,
		Main: result.Distribution.Main, FileComponents: result.Distribution.FileComponents,
		Panel: releasePanelOption{Version: r.Version, CurrentVersion: r.CurrentVersion, Compatible: r.Compatible,
			SignatureStatus: result.SignatureStatus, Available: result.ApplyAvailable, Reason: result.ApplyUnavailableReason}}
	busy, err := s.Store.PanelReservedForRelease(ctx)
	if err != nil {
		return out, err
	}
	if busy {
		out.Panel.Available, out.Panel.Reason = false, "已有面板升级正在处理或等待原回执"
	}
	if reason := s.Deployment.Mode().UpgradeBlockReason(); reason != "" {
		out.Panel.Available, out.Panel.Reason = false, reason
	}
	if out.Panel.Available {
		out.Panel.Default = nodeupgrade.NewerReleaseVersion(r.Version, r.CurrentVersion)
		out.Panel.Snapshot = nodeupgrade.SnapshotHash([]string{result.ArchiveSHA256, s.PanelUpdater.CurrentBuildSHA256(), result.PanelBuildSHA256(), result.VerifiedSigningKeyID()})
	}
	var nodes []store.Node
	if selected == nil || len(selected) > 0 {
		nodes, err = s.Store.Nodes(ctx)
		if err != nil {
			return out, err
		}
	}
	if selected != nil {
		nodes = slices.DeleteFunc(nodes, func(n store.Node) bool {
			return !slices.ContainsFunc(selected, func(p releaseNodeSelection) bool { return p.NodeID == n.ID })
		})
		if len(nodes) != len(selected) {
			return out, nodeupgrade.ErrConflict
		}
	}
	main := nodeArchive(result)
	main.FullPlugins = true
	var bundle *nodeupgrade.Inspection
	if f := result.Distribution.FileResult; f != nil {
		i := nodeArchive(*f)
		bundle = &i
	}
	out.Nodes = make([]nodeupgrade.ReleaseNodeOption, len(nodes))
	probeErrors := make([]error, len(nodes))
	var wg sync.WaitGroup
	slots := make(chan struct{}, 8)
	for i := range nodes {
		select {
		case <-ctx.Done():
			wg.Wait()
			return out, ctx.Err()
		case slots <- struct{}{}:
		}
		wg.Go(func() {
			defer func() { <-slots }()
			out.Nodes[i], probeErrors[i] = s.NodeUpgrade.ReleaseOptions(ctx, result, main, bundle, nodes[i], s.HTTPS)
		})
	}
	wg.Wait()
	return out, errors.Join(probeErrors...)
}

func (s *Server) GetReleaseUpgradeOptions(c *gin.Context, inspectionID string) {
	u, ok := s.nodeUpgradeAdmin(c, false)
	if !ok {
		return
	}
	if !s.releaseWriteDeadline(c) {
		return
	}
	r, err := s.releaseInspection(inspectionID, u.ID)
	if err == nil {
		var out releaseOptions
		out, err = s.releaseOptions(c.Request.Context(), inspectionID, r, nil)
		if err == nil {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, out)
			return
		}
	}
	s.nodeUpgradeError(c, err)
}

func (s *Server) SubmitReleaseUpgrade(c *gin.Context, inspectionID string) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	if !s.releaseWriteDeadline(c) {
		return
	}
	var in releaseConfirmation
	if !bindJSONLimit(c, &in, 2<<20, "完整发行包的确认正文超过 2 MiB，请减少本次所选项目") {
		return
	}
	if !in.normalize() {
		s.nodeUpgradeError(c, nodeupgrade.ErrInvalid)
		return
	}
	ctx := c.Request.Context()
	session, err := s.upgradeBrowserSession(c, u)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	requestHash := nodeupgrade.SnapshotHash(in)
	replyIfRecorded := func(ctx context.Context) bool {
		r, err := s.Store.ReleaseUpgrade(ctx, in.ConfirmationID, u.ID)
		if errors.Is(err, sql.ErrNoRows) {
			return false
		}
		if err == nil {
			var plan releasePlan
			if err = json.Unmarshal(r.Payload, &plan); err == nil && r.Session == session && plan.InspectionID == inspectionID && plan.RequestHash == requestHash {
				s.replyReleaseUpgrade(c, r, http.StatusAccepted)
				return true
			}
			err = nodeupgrade.ErrConflict
		}
		s.nodeUpgradeError(c, err)
		return true
	}
	if replyIfRecorded(ctx) {
		return
	}
	r, err := s.releaseInspection(inspectionID, u.ID)
	if err != nil || r.ArchiveSHA256 != in.ArchiveSHA256 {
		if err == nil {
			err = nodeupgrade.ErrInvalid
		}
		s.nodeUpgradeError(c, err)
		return
	}
	selected := append([]releaseNodeSelection{}, in.Nodes...)
	opts, err := s.releaseOptions(ctx, inspectionID, r, selected)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	now := time.Now().UTC()
	plan, err := s.makeReleasePlan(in, opts, r, requestHash, now)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	if !s.upgradeApplyMu.TryLock() {
		if !replyIfRecorded(ctx) {
			s.nodeUpgradeError(c, nodeupgrade.ErrConflict)
		}
		return
	}
	defer s.upgradeApplyMu.Unlock()
	// 不在文件复制或数据库认领期间等待浏览器；已有确认只能按原号读取。
	commit, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	if replyIfRecorded(commit) {
		return
	}
	var releaseCheck func(func(systemupgrade.Inspection) error) error
	if plan.Panel != nil {
		item, err := s.SystemUpgrade.ClaimArchive(inspectionID, u.ID)
		if err != nil {
			s.nodeUpgradeError(c, fmt.Errorf("%w：%v", nodeupgrade.ErrConflict, err))
			return
		}
		defer s.SystemUpgrade.Release()
		releaseCheck = func(use func(systemupgrade.Inspection) error) error { return use(item) }
		if err := s.SystemUpgrade.StageReleaseArchive(commit, in.ConfirmationID, inspectionID, plan.Main); err != nil {
			s.failPanelApply(c, err)
			return
		}
	} else {
		releaseCheck = func(use func(systemupgrade.Inspection) error) error {
			return s.SystemUpgrade.WithNodeInspection(inspectionID, u.ID, use)
		}
	}
	data, err := json.Marshal(plan)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	phase := "plugins"
	if len(plan.children(phase)) == 0 {
		phase = "files"
		if len(plan.children(phase)) == 0 {
			phase = "panelReady"
		}
	}
	batch := store.ReleaseUpgrade{ID: in.ConfirmationID, OwnerID: u.ID, Username: u.Username, Session: session,
		Phase: phase, PanelSelected: plan.Panel != nil, Payload: data, CreatedAtNS: now.UnixNano()}
	nodes := make([]string, len(in.Nodes))
	for j, n := range in.Nodes {
		nodes[j] = n.NodeID
	}
	err = releaseCheck(func(item systemupgrade.Inspection) error {
		if item.Result.ArchiveSHA256 != in.ArchiveSHA256 || s.Deployment.Mode().UpgradeBlockReason() != "" {
			return nodeupgrade.ErrConflict
		}
		return s.Store.InsertReleaseUpgrade(commit, batch, nodes, plan.children(phase), nodeupgrade.ReleaseUploadDeadline())
	})
	if err != nil {
		if errors.Is(err, store.ErrNodeUpgradeConflict) {
			err = nodeupgrade.ErrConflict
		}
		s.nodeUpgradeError(c, err)
		return
	}
	message := releaseAwaitingBrowser
	if phase == "panelReady" {
		message = releasePendingMessage(phase, nil)
	}
	s.logPanelUpgradeError(s.syncReleaseUpgrade(commit, batch, "pending", message))
	// 请求可能已断开；持久任务不依赖此响应，但写回时仍使用同一身份的原编号。
	s.replyReleaseUpgrade(c, batch, http.StatusAccepted)
}

func (s *Server) releaseWriteDeadline(c *gin.Context) bool {
	if err := http.NewResponseController(c.Writer).SetWriteDeadline(time.Now().Add(5 * time.Minute)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.failPanelApply(c, err)
		return false
	}
	return true
}

func (s *Server) makeReleasePlan(in releaseConfirmation, options releaseOptions, r systemupgrade.Result, hash string, now time.Time) (releasePlan, error) {
	plan := releasePlan{InspectionID: options.InspectionID, ArchiveSHA256: options.ArchiveSHA256, Main: options.Main,
		Size: options.Size, Files: options.FileComponents, RequestHash: hash}
	if in.PanelSnapshot != "" {
		if !options.Panel.Available || in.PanelSnapshot != options.Panel.Snapshot {
			return plan, fmt.Errorf("%w：面板构建、信任或可用状态已变化", nodeupgrade.ErrConflict)
		}
		plan.Panel = &releasePanelPlan{options.Panel.Version, s.PanelUpdater.CurrentBuildSHA256(), r.PanelBuildSHA256(), r.VerifiedSigningKeyID()}
	}
	for _, selection := range in.Nodes {
		idx := slices.IndexFunc(options.Nodes, func(n nodeupgrade.ReleaseNodeOption) bool { return n.NodeID == selection.NodeID })
		if idx < 0 {
			return plan, nodeupgrade.ErrConflict
		}
		n := options.Nodes[idx]
		var ordinary []nodeupgrade.ReleasePluginOption
		var files []nodeupgrade.ReleasePluginOption
		for _, pick := range selection.Plugins {
			k := slices.IndexFunc(n.Plugins, func(p nodeupgrade.ReleasePluginOption) bool { return p.ID == pick.ID })
			if k < 0 || !n.Plugins[k].Eligible || n.Plugins[k].Snapshot != pick.Snapshot {
				return plan, fmt.Errorf("%w：节点 %s 上的 %s 与原确认不符，请刷新候选", nodeupgrade.ErrConflict, n.Name, pick.ID)
			}
			if r.TargetOS == "linux" && pick.ID == "file.manager" {
				files = append(files, n.Plugins[k])
			} else {
				ordinary = append(ordinary, n.Plugins[k])
			}
		}
		if len(ordinary) > 0 {
			ids := make([]string, len(ordinary))
			for k, p := range ordinary {
				ids[k] = p.ID
			}
			plan.Steps = append(plan.Steps, releaseStepPlan{"plugins", n.Name, ids,
				nodeupgrade.BuildReleaseChild(in.ConfirmationID, "plugins", options.InspectionID, nodeArchive(r), n, ordinary, now)})
		}
		if len(files) > 0 {
			plan.Steps = append(plan.Steps, releaseStepPlan{"fileComponents", n.Name, []string{"file.manager", "gsm-file-executor"},
				nodeupgrade.BuildReleaseChild(in.ConfirmationID, "fileComponents", options.InspectionID, nodeArchive(*r.Distribution.FileResult), n, files, now)})
		}
	}
	return plan, nil
}

func (p releasePlan) children(phase string) []store.ReleaseChild {
	var out []store.ReleaseChild
	for _, step := range p.Steps {
		if phase == "plugins" && step.Kind == "plugins" || phase == "files" && step.Kind == "fileComponents" {
			out = append(out, step.Child)
		}
	}
	return out
}
