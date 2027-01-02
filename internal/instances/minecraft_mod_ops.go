package instances

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/minecraftmarket"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type MinecraftModRequest struct {
	RequestID string `json:"requestId"`
	minecraftmarket.Selection
	// MinecraftVersion 可选：实例没有原部署版本时须提供；省略时用原部署或实例最近一次安装的版本。
	MinecraftVersion string `json:"minecraftVersion,omitempty"`
}

type MinecraftModOperation struct {
	MinecraftModRequest
	OperationID      string                 `json:"operationId"`
	NodeID           string                 `json:"nodeId"`
	InstanceID       string                 `json:"instanceId"`
	Status           string                 `json:"status"`
	Phase            string                 `json:"phase,omitempty"`
	Message          string                 `json:"message,omitempty"`
	TaskID           string                 `json:"taskId,omitempty"`
	Installed        *MinecraftModInstalled `json:"installed,omitempty"`
	AlreadyInstalled bool                   `json:"alreadyInstalled,omitempty"`
	RestartRequired  bool                   `json:"restartRequired,omitempty"`
	CancelRequested  bool                   `json:"cancelRequested,omitempty"`
	CanCancel        bool                   `json:"canCancel,omitempty"`
}

type minecraftModOperation struct {
	MinecraftModOperation
	Target            minecraftModTarget
	InstanceVersion   int64  `json:",omitempty"`
	GamePresetID      string `json:",omitempty"`
	FileName          string
	Algorithm         string
	Digest            string
	NodeName          string
	InstanceName      string
	User              store.User
	IP                string
	ViaMCP            bool
	PrepareDeadline   time.Time
	ReconcileID       string `json:",omitempty"`
	LegacyReconcileID string `json:",omitempty"`
	TrackingEnded     bool   `json:",omitempty"`
}

func decodeMinecraftMod(row store.MinecraftModRow) (op minecraftModOperation, err error) {
	err = json.Unmarshal(row.Data, &op)
	return
}

func minecraftModDone(state string) bool {
	switch state {
	case "installed", "failed", "canceled", "notPublished":
		return true
	}
	return false
}

func (s *Service) checkMinecraftModAccess(ctx context.Context, a Actor, id string) error {
	if a.User.Role == "admin" {
		return a.check(false)
	}
	_, err := s.authorized(ctx, a, id, false)
	return err
}

func minecraftModCancelOwner(a Actor, ownerID int64) bool {
	return a.User.Role == "admin" || a.User.ID == ownerID
}

func (op minecraftModOperation) cancelable() bool {
	return !op.CancelRequested && op.ReconcileID == "" && catalogRemoteID(op.TaskID) && (op.Status == "queued" || op.Status == "running")
}

func (op minecraftModOperation) view(a Actor, ownerID int64) MinecraftModOperation {
	v := op.MinecraftModOperation
	v.CanCancel = minecraftModCancelOwner(a, ownerID) && op.cancelable()
	return v
}

func (s *Service) InstallMinecraftMod(ctx context.Context, a Actor, id string, in MinecraftModRequest) (MinecraftModOperation, error) {
	check := func() error { return s.checkMinecraftModAccess(ctx, a, id) }
	if err := check(); err != nil {
		return MinecraftModOperation{}, err
	}
	if !catalogRemoteID(in.RequestID) || !minecraftModSelectionValid(in.Selection) {
		return MinecraftModOperation{}, catalogInvalid("请提供规范 UUID 和明确的来源、项目、版本及文件编号")
	}
	defer s.lock("minecraft-mod:" + in.RequestID)()
	replay := func(row store.MinecraftModRow) (MinecraftModOperation, error) {
		if err := check(); err != nil {
			return MinecraftModOperation{}, err
		}
		op, err := decodeMinecraftMod(row)
		if err != nil {
			return MinecraftModOperation{}, err
		}
		if row.OwnerID != a.User.ID || row.InstanceID != id || op.MinecraftModRequest != in {
			return MinecraftModOperation{}, ErrConflict
		}
		return op.view(a, row.OwnerID), nil
	}
	if row, err := s.db.MinecraftModOperation(ctx, in.RequestID); !errors.Is(err, sql.ErrNoRows) {
		if err != nil {
			return MinecraftModOperation{}, err
		}
		return replay(row)
	}
	m, err := s.minecraftModScope(ctx, a, id, in.MinecraftVersion)
	if err != nil {
		return MinecraftModOperation{}, err
	}
	if err := s.checkStorageWrite(ctx, m.record); err != nil {
		return MinecraftModOperation{}, err
	}
	if m.target.InstanceID == "" || m.view.RunningState != "stopped" && m.view.RunningState != "exited" {
		if m.view.Reason == "" {
			m.view.Reason = "尚未确认目标实例已停止，请停服并刷新"
		}
		return MinecraftModOperation{}, catalogInvalid(m.view.Reason)
	}
	target, err := m.market()
	if err != nil {
		return MinecraftModOperation{}, err
	}
	art, err := s.minecraftMarket.Resolve(ctx, target, in.Selection)
	if checkErr := check(); checkErr != nil {
		return MinecraftModOperation{}, checkErr
	}
	if err != nil {
		if errors.Is(err, minecraftmarket.ErrUnavailable) {
			return MinecraftModOperation{}, errors.Join(ErrConflict, ErrMinecraftMarketUnavailable)
		}
		return MinecraftModOperation{}, minecraftModMarketError(err)
	}
	if !minecraftModArtifact(art, in.Selection) {
		return MinecraftModOperation{}, catalogInvalid("官方发行未提供可核实的安全下载地址、摘要或单个服务端 JAR，请另选文件")
	}
	u, _ := url.Parse(art.URL)
	privateURL := in.Source != "modrinth" || u.Host != "cdn.modrinth.com" || u.RawQuery != "" || u.ForceQuery
	if privateURL && !strings.HasPrefix(m.node.Endpoint, "https://") {
		return MinecraftModOperation{}, catalogInvalid("所选地址可能含临时凭据，请使用已核验的 HTTPS 节点连接")
	}
	if err := s.minecraftModInventory(ctx, a, &m); err != nil {
		return MinecraftModOperation{}, err
	}
	if blockers := append(art.Blockers, minecraftModBlockers(m.view.Entries, in.Selection, art.File)...); len(blockers) != 0 {
		return MinecraftModOperation{}, catalogInvalid(strings.Join(blockers, "；"))
	}
	if err := check(); err != nil {
		return MinecraftModOperation{}, err
	}
	op := minecraftModOperation{MinecraftModOperation: MinecraftModOperation{MinecraftModRequest: in, OperationID: in.RequestID,
		NodeID: m.node.ID, InstanceID: id, Status: "preparing", Message: "已认领原操作，正在核实节点文件票据"},
		InstanceVersion: m.record.Version, GamePresetID: m.record.GamePresetID,
		Target: m.target, FileName: art.Name, Algorithm: art.Algorithm, Digest: art.Digest, NodeName: m.view.NodeName, InstanceName: m.view.InstanceName,
		User: a.User, IP: a.IP, ViaMCP: a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID), PrepareDeadline: s.now().Add(time.Minute)}
	data, err := json.Marshal(op)
	if err != nil {
		return MinecraftModOperation{}, err
	}
	row := store.MinecraftModRow{ID: in.RequestID, NodeID: m.node.ID, Registration: m.node.Registration, InstanceID: id,
		OwnerID: a.User.ID, Revision: 1, Status: op.Status, Data: data}
	if err := s.db.ClaimMinecraftMod(ctx, row, m.record.Provider, m.record.RemoteID, m.record.Version); err != nil {
		if errors.Is(err, store.ErrMinecraftModConflict) {
			if original, readErr := s.db.MinecraftModOperation(ctx, row.ID); readErr == nil {
				return replay(original)
			} else if !errors.Is(readErr, sql.ErrNoRows) {
				return MinecraftModOperation{}, readErr
			}
			return MinecraftModOperation{}, errors.Join(ErrConflict, err)
		}
		return MinecraftModOperation{}, err
	}
	if !m.deployment && m.record.MinecraftModVersion != m.target.MinecraftVersion {
		// 没有沿用原部署时，只记住本次所选版本作为下次默认值；与详情整行回写共用实例锁，记录失败不影响已认领的安装。
		func() {
			defer s.lock(id)()
			s.lifecycleDiagnosticIf(ctx, "记录实例模组版本失败", s.db.RememberMinecraftModVersion(ctx, id, m.target.MinecraftVersion))
		}()
	}
	abort := func(cause error) (MinecraftModOperation, error) {
		op.Status, op.Message = "notPublished", "派发前授权或磁盘配额状态已变化，未派发安装"
		return MinecraftModOperation{}, errors.Join(cause, s.writeMinecraftMod(ctx, &row, op))
	}
	if err := check(); err != nil {
		return abort(err)
	}
	// 票据/地址永不落库。即使票据回执失联，尚未派发写任务，原操作可确认为未发布。
	input := map[string]any{"target": minecraftModMap(m.target), "snapshot": m.listDigest, "requestId": in.RequestID,
		"file": minecraftModFile(m.target, art), "url": art.URL}
	var ticket map[string]any
	if wire, ok := m.wire.(interface {
		PrepareMinecraftMod(context.Context, string, string, map[string]any, bool) (map[string]any, error)
	}); ok {
		ticket, err = wire.PrepareMinecraftMod(ctx, m.node.ID, operationID(), input, privateURL)
	} else if !privateURL {
		ticket, err = m.wire.Call(ctx, m.node.ID, instancewire.Minecraft, instancewire.MinecraftModsPrepare, operationID(), input)
	}
	if checkErr := check(); checkErr != nil {
		return abort(checkErr)
	}
	ticketID := catalogString(ticket, "ticketId")
	if err != nil || !catalogRemoteID(ticketID) || minecraftNumber(ticket["expiresInSeconds"], 120) != 120 {
		op.Status, op.Message = "notPublished", "未领取到可核实的节点文件票据，未派发安装；请检查节点和所选文件后显式重试"
		return op.MinecraftModOperation, s.writeMinecraftMod(ctx, &row, op)
	}
	if ctx.Err() != nil {
		op.Status, op.Message = "notPublished", "派发前会话失效或连接中断，未派发安装；可按原号核对"
		return op.MinecraftModOperation, s.writeMinecraftMod(ctx, &row, op)
	}
	// 先持久化派发边界，重启后绝不根据 queued 再发一次。
	op.Status, op.Message = "queued", "正在核对原节点安装任务是否已受理"
	if err := s.writeMinecraftMod(ctx, &row, op); err != nil {
		if errors.Is(err, store.ErrMinecraftModConflict) {
			op.Status, op.Message = "notPublished", "准备期间实例、预设或节点状态已变化，未派发安装，请刷新后核对"
			return op.MinecraftModOperation, s.writeMinecraftMod(ctx, &row, op)
		}
		return MinecraftModOperation{}, err
	}
	if err := check(); err != nil {
		return abort(err)
	}
	if fresh, err := s.load(ctx, id); err != nil {
		return abort(err)
	} else if err := s.checkStorageWrite(ctx, fresh); err != nil {
		return abort(err)
	}
	task, err := m.wire.Submit(ctx, m.node.ID, instancewire.Minecraft, instancewire.MinecraftModsInstall, in.RequestID, map[string]any{"ticketId": ticketID})
	switch {
	case err == nil && catalogRemoteID(task):
		op.TaskID, op.Message = task, "原节点已受理，尚未确认落盘"
	case err != nil && instancewire.NotDispatched(err):
		op.Status, op.Message = "notPublished", "节点连接或插件未就绪，安装未派发；恢复后可显式重试"
	default:
		op.Message = "尚未收到节点受理回执；按原编号查询，不会重发"
	}
	if err := s.writeMinecraftMod(ctx, &row, op); err != nil {
		return MinecraftModOperation{}, err
	}
	if err := check(); err != nil {
		return MinecraftModOperation{}, err
	}
	return op.view(a, row.OwnerID), nil
}

func minecraftModArtifact(a minecraftmarket.Artifact, selection minecraftmarket.Selection) bool {
	size := map[string]int{"sha1": 20, "sha256": 32, "sha512": 64}[a.Algorithm]
	u, err := url.Parse(a.URL)
	return a.Selection == selection && a.FileID == selection.FileID && a.ServerSide && minecraftModJAR(a.Name) && a.Size > 0 && a.Size <= 256<<20 &&
		size > 0 && minecraftModHash(a.Digest, size) && len(a.Required) <= 128 && len(a.Conflicts) <= 128 && len(a.URL) <= 8192 &&
		err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.Fragment == "" &&
		u.Path != "" && u.Path != "/" && !strings.ContainsAny(a.URL, "#\\") && minecraftCleanText(a.URL)
}

func minecraftModFile(target minecraftModTarget, a minecraftmarket.Artifact) map[string]any {
	data := minecraftModMap(a.Selection)
	data["name"], data["size"], data["algorithm"], data["digest"] = a.Name, a.Size, a.Algorithm, a.Digest
	data["serverSide"], data["loader"], data["minecraftVersion"] = true, target.Core, target.MinecraftVersion
	data["required"], data["conflicts"] = append([]minecraftmarket.Dependency{}, a.Required...), append([]minecraftmarket.Dependency{}, a.Conflicts...)
	return data
}

func (s *Service) GetMinecraftModOperation(ctx context.Context, a Actor, id, operationID string) (MinecraftModOperation, error) {
	row, op, err := s.loadMinecraftModOperation(ctx, a, id, operationID)
	return op.view(a, row.OwnerID), err
}

func (s *Service) loadMinecraftModOperation(ctx context.Context, a Actor, id, operationID string) (store.MinecraftModRow, minecraftModOperation, error) {
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		return store.MinecraftModRow{}, minecraftModOperation{}, err
	}
	if !catalogRemoteID(operationID) {
		return store.MinecraftModRow{}, minecraftModOperation{}, ErrNotFound
	}
	row, err := s.db.MinecraftModOperation(ctx, operationID)
	if errors.Is(err, sql.ErrNoRows) || err == nil && row.InstanceID != id {
		return row, minecraftModOperation{}, ErrNotFound
	}
	if err != nil {
		return row, minecraftModOperation{}, err
	}
	op, err := decodeMinecraftMod(row)
	return row, op, err
}

func (s *Service) CancelMinecraftMod(ctx context.Context, a Actor, id, operationID string) (MinecraftModOperation, error) {
	if err := a.check(false); err != nil {
		return MinecraftModOperation{}, err
	}
	if !catalogRemoteID(operationID) {
		return MinecraftModOperation{}, ErrNotFound
	}
	defer s.lock("minecraft-mod:" + operationID)()
	row, op, err := s.loadMinecraftModOperation(ctx, a, id, operationID)
	if err != nil {
		return MinecraftModOperation{}, err
	}
	if !minecraftModCancelOwner(a, row.OwnerID) {
		return MinecraftModOperation{}, ErrForbidden
	}
	if op.CancelRequested || minecraftModDone(op.Status) {
		return op.view(a, row.OwnerID), nil
	}
	node, err := s.db.Node(ctx, row.NodeID)
	if errors.Is(err, store.ErrNodeNotFound) || err == nil && node.Registration != row.Registration {
		return op.MinecraftModOperation, ErrConflict
	}
	if err != nil {
		return op.MinecraftModOperation, err
	}
	wire := s.deploymentWire(row.Registration)
	canceler, ok := wire.(taskCanceler)
	if !ok || !op.cancelable() {
		return op.MinecraftModOperation, catalogInvalid("没有可取消的原安装任务，请刷新并按原号查证")
	}
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		return MinecraftModOperation{}, err
	}
	op.CancelRequested = true
	op.Message = "已记录取消请求，是否清理并停止以原任务终态为准"
	if err := s.writeMinecraftMod(ctx, &row, op); err != nil {
		return MinecraftModOperation{}, err
	}
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		op.Message = "派发取消前会话或实例授权失效，未发送取消；请核对原任务"
		op.CancelRequested = false
		return MinecraftModOperation{}, errors.Join(err, s.writeMinecraftMod(ctx, &row, op))
	}
	result, err := canceler.CancelTask(ctx, row.NodeID, instancewire.Minecraft, instancewire.MinecraftModsInstall, op.RequestID, op.TaskID)
	outcome := "success"
	if err != nil {
		outcome = "unknown"
		op.Message = "未核实取消是否受理，请按原编号确认最终结果，不要重复提交安装"
		if instancewire.NotDispatched(err) {
			outcome, op.CancelRequested = "failure", false
			op.Message = "取消没有派发，请恢复节点后核对或显式重试取消"
		}
	} else {
		applyMinecraftModResult(&op, result)
	}
	s.record(ctx, a, "cancelMinecraftMaintenanceOperation", "请求取消 Minecraft 安装："+op.NodeName+" / "+op.InstanceName, minecraftModAuditTarget(op), outcome)
	if err := s.writeMinecraftMod(ctx, &row, op); err != nil {
		return MinecraftModOperation{}, err
	}
	if err := s.checkMinecraftModAccess(ctx, a, id); err != nil {
		return MinecraftModOperation{}, err
	}
	return op.view(a, row.OwnerID), nil
}

func minecraftModAuditTarget(op minecraftModOperation) string {
	return strings.Join([]string{op.NodeID, op.InstanceID, op.Source, op.ProjectID, op.VersionID, op.FileID, op.OperationID}, "/")
}

func (s *Service) writeMinecraftMod(ctx context.Context, row *store.MinecraftModRow, op minecraftModOperation) error {
	persist, cancel := operationPersist(ctx)
	defer cancel()
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if !bytes.Equal(data, row.Data) {
		next := *row
		next.Data, next.Status = data, op.Status
		if row.Status == "preparing" && op.Status == "queued" {
			err = s.db.QueueMinecraftMod(persist, next, op.Target.InstanceID, op.InstanceVersion, op.GamePresetID)
		} else {
			err = s.db.UpdateMinecraftMod(persist, next)
		}
		if err != nil {
			return err
		}
		next.Revision++
		*row = next
		if minecraftModDone(op.Status) || op.TrackingEnded {
			outcome := "failure"
			switch op.Status {
			case "installed":
				outcome = "success"
			case "canceled":
				outcome = "cancelled"
			case "needsReview":
				outcome = "unknown"
			}
			s.record(persist, Actor{User: op.User, IP: op.IP, ViaMCP: op.ViaMCP}, "installMinecraftMod", "安装 Minecraft 模组或插件："+op.NodeName+" / "+op.InstanceName+" / "+op.FileName, minecraftModAuditTarget(op), outcome)
		}
	}
	update := store.ExternalTaskUpdate{ExternalKey: "minecraft-mod:" + row.ID, OwnerID: row.OwnerID, TaskType: "minecraft.mod.install", Status: "running"}
	title := []rune("安装 Minecraft 模组或插件：" + op.NodeName + " / " + op.InstanceName + " / " + op.FileName)
	update.Title = string(title[:min(len(title), 240)])
	update.Message = op.Message + " 操作编号：" + row.ID
	switch op.Status {
	case "preparing", "queued":
		update.Status = "queued"
	case "installed":
		update.Status, update.Progress = "succeeded", 100
	case "failed", "notPublished", "canceled":
		update.Status, update.Error = "failed", op.Message
	}
	s.lifecycleDiagnosticIf(persist, "同步 Minecraft 安装任务卡失败，稍后只重试同步", s.db.SyncMinecraftModTask(persist, *row, update))
	return nil
}

func (s *Service) runMinecraftMods(ctx context.Context) {
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	var nextLegacyCheck time.Time
	for ctx.Err() == nil {
		rows, err := s.db.MinecraftModDue(ctx)
		s.lifecycleDiagnosticIf(ctx, "读取待核对 Minecraft 安装失败", err)
		var work sync.WaitGroup
		slots := make(chan struct{}, 8)
		for _, row := range rows {
			if ctx.Err() != nil {
				break
			}
			slots <- struct{}{}
			work.Go(func() {
				defer func() { <-slots }()
				s.lifecycleDiagnosticIf(ctx, "核对 Minecraft 原安装操作失败", s.reconcileMinecraftMod(ctx, row.ID))
			})
		}
		work.Wait()
		if !s.now().Before(nextLegacyCheck) {
			nextLegacyCheck = s.now().Add(time.Minute)
			legacy, err := s.db.MinecraftModLegacyReviews(ctx)
			s.lifecycleDiagnosticIf(ctx, "读取旧版 Docker 模组待查任务失败", err)
			for _, row := range legacy {
				if ctx.Err() != nil {
					break
				}
				slots <- struct{}{}
				work.Go(func() {
					defer func() { <-slots }()
					s.lifecycleDiagnosticIf(ctx, "查证旧版 Docker 模组发布失败", s.recoverLegacyMinecraftWriter(ctx, row.ID))
				})
			}
			work.Wait()
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) recoverLegacyMinecraftWriter(ctx context.Context, id string) error {
	defer s.lock("minecraft-mod:" + id)()
	row, err := s.db.MinecraftModOperation(ctx, id)
	if err != nil {
		return err
	}
	op, err := decodeMinecraftMod(row)
	if err != nil {
		return err
	}
	if op.Status != "needsReview" || !op.TrackingEnded || op.Target.Mode != "docker" ||
		!catalogRemoteID(op.ReconcileID) || !catalogRemoteID(op.TaskID) || op.LegacyReconcileID != "" {
		return nil
	}
	node, err := s.db.Node(ctx, row.NodeID)
	if errors.Is(err, store.ErrNodeNotFound) || err == nil && (node.Registration != row.Registration || node.Maintenance) {
		return nil
	}
	if err != nil {
		return err
	}
	wire := s.deploymentWire(row.Registration)
	if wire == nil {
		return nil
	}
	readCaps := wire.Capabilities
	if w, ok := wire.(*instancewire.Service); ok {
		readCaps = w.Declarations
	}
	caps, err := readCaps(ctx, node.ID)
	if err != nil || !caps.SupportsMinecraftUnstartedWriterRecovery() {
		return nil
	}
	install, err := wire.Task(ctx, node.ID, instancewire.Minecraft, instancewire.MinecraftModsInstall, op.RequestID, op.TaskID)
	if err != nil || install.TaskID != op.TaskID {
		return nil
	}
	check, err := wire.Task(ctx, node.ID, instancewire.Minecraft, instancewire.MinecraftModsReconcile, op.ReconcileID, "")
	if err != nil || !catalogRemoteID(check.TaskID) {
		return nil
	}
	const uncleared = "[MC_MOD_REVIEW] 原容器尚未确认清理，保留目录占用"
	op.LegacyReconcileID = op.ReconcileID
	if !install.TerminalUnknown || !check.TerminalUnknown || !strings.HasPrefix(install.Message, uncleared) || !strings.HasPrefix(check.Message, uncleared) {
		// 其他封存原因不恢复，也不重复记一条业务审计。
		row.Data, err = json.Marshal(op)
		if err != nil {
			return err
		}
		return s.db.UpdateMinecraftMod(ctx, row)
	}
	op.ReconcileID, op.TrackingEnded = operationID(), false
	op.Message = "节点已更新，正在核对原 Docker 容器及安装结果；不会重发安装"
	if err := s.writeMinecraftMod(ctx, &row, op); err != nil {
		if errors.Is(err, store.ErrMinecraftModConflict) {
			return nil
		}
		return err
	}
	_, err = wire.Submit(ctx, node.ID, instancewire.Minecraft, instancewire.MinecraftModsReconcile, op.ReconcileID, map[string]any{"taskId": op.TaskID, "requestId": op.RequestID})
	if err != nil && instancewire.NotDispatched(err) {
		op.TrackingEnded = true
		op.Message = "旧版 Docker 安装的补充查证未发出，原结果仍待核查；不要重发安装"
		return s.writeMinecraftMod(ctx, &row, op)
	}
	return nil
}

func (s *Service) reconcileMinecraftMod(ctx context.Context, id string) error {
	defer s.lock("minecraft-mod:" + id)()
	row, err := s.db.MinecraftModOperation(ctx, id)
	if err != nil {
		return err
	}
	op, err := decodeMinecraftMod(row)
	if err != nil {
		return err
	}
	previousStatus := op.Status
	write := func() error {
		if previousStatus != op.Status && op.Status == "installed" && !op.AlreadyInstalled {
			if err := s.markStorageReview(ctx, row.InstanceID, row.NodeID, op.Target.InstanceID); err != nil {
				return err
			}
		}
		return s.writeMinecraftMod(ctx, &row, op)
	}
	if minecraftModDone(op.Status) || op.TrackingEnded {
		return write()
	}
	if op.Status == "preparing" {
		if !s.now().Before(op.PrepareDeadline) {
			op.Status, op.Message = "notPublished", "安装派发前准备中断，未派发；请按原号核对后显式重试"
		}
		return write()
	}
	wire := s.deploymentWire(row.Registration)
	if wire == nil {
		return nil
	}
	node, err := s.db.Node(ctx, row.NodeID)
	if errors.Is(err, store.ErrNodeNotFound) || err == nil && node.Registration != row.Registration {
		op.Status, op.Phase, op.Message, op.TrackingEnded = "needsReview", "", "原节点已解除或重新登记，未确认远端结果；不会向新登记查证或重发", true
		return write()
	}
	if err != nil {
		return err
	}
	if op.ReconcileID != "" {
		result, err := wire.Task(ctx, row.NodeID, instancewire.Minecraft, instancewire.MinecraftModsReconcile, op.ReconcileID, "")
		if err != nil || !catalogRemoteID(result.TaskID) || result.State == "running" {
			return write()
		}
		if result.State == "succeeded" && catalogString(result.Result, "taskId") == op.TaskID && catalogString(result.Result, "requestId") == op.RequestID {
			switch {
			case minecraftModReceipt(&op, result.Result):
			case result.Result["status"] == "notPublished" && minecraftModTargetMatches(op, result.Result):
				op.Status, op.Message = "notPublished", "原节点确认未发布且已清理，可显式发起新操作"
			default:
				op.TrackingEnded = true
			}
		} else {
			op.TrackingEnded = true
		}
		if op.TrackingEnded {
			op.Status, op.Message = "needsReview", "原节点仍未能核实成品身份或清理结果，请核查原节点和任务，不要重发"
		}
		return write()
	}
	result, err := wire.Task(ctx, row.NodeID, instancewire.Minecraft, instancewire.MinecraftModsInstall, op.RequestID, op.TaskID)
	if err != nil || !catalogRemoteID(result.TaskID) || op.TaskID != "" && op.TaskID != result.TaskID {
		if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) && !s.now().Before(op.PrepareDeadline.Add(2*time.Minute)) {
			if op.TaskID == "" {
				op.Status, op.Phase, op.Message = "failed", "", "在线节点已查不到原安装任务；请刷新模组文件列表后再决定是否安装"
			} else {
				op.Status, op.Phase, op.Message = "needsReview", "", "在线节点已查不到曾受理的安装任务，无法确认成品或清理结果；请核对原目录"
			}
			return write()
		}
		op.Status, op.Phase, op.Message = "running", "", "暂未读到原节点安装任务；连接恢复后按原编号查询，不会重发"
		if op.TaskID == "" {
			op.Status = "queued"
		}
		return write()
	}
	if !applyMinecraftModResult(&op, result) {
		return write()
	}
	// 查证任务仅在原安装已终结且回执不充分时提交一次，自身也按原键恢复。
	op.ReconcileID = operationID()
	if err := write(); err != nil {
		return err
	}
	_, err = wire.Submit(ctx, row.NodeID, instancewire.Minecraft, instancewire.MinecraftModsReconcile, op.ReconcileID, map[string]any{"taskId": op.TaskID, "requestId": op.RequestID})
	if err != nil && instancewire.NotDispatched(err) {
		op.ReconcileID = "" // 有未派发证据才允许另行查证；从不重发安装。
		return write()
	}
	return nil
}

func applyMinecraftModResult(op *minecraftModOperation, result instancewire.TaskResult) (reconcile bool) {
	if !catalogRemoteID(result.TaskID) || op.TaskID != "" && result.TaskID != op.TaskID {
		return false
	}
	op.TaskID, op.Phase = result.TaskID, ""
	switch result.State {
	case "running":
		op.Status, op.Message = "running", "节点正在执行原安装任务"
		if result.Queued {
			op.Status, op.Message = "queued", "节点已受理，等待执行"
		} else if p := result.Progress.GetPhase(); p != "" {
			if message := (map[string]string{"checking": "节点正在核实停止状态和目标目录", "downloading": "节点正在下载发行文件", "verifying": "节点正在校验摘要和 JAR", "publishing": "节点正在发布并读取成品"})[p]; message != "" {
				op.Phase, op.Message = p, message
			}
		}
		return false
	case "succeeded":
		if minecraftModReceipt(op, result.Result) {
			return false
		}
		reconcile = true
	case "failed":
		if result.Cancelled {
			op.Status, op.Message = "canceled", "节点已确认原安装任务取消，未发布本次文件"
			return false
		}
		if !strings.HasPrefix(result.Message, "[MC_MOD_REVIEW]") {
			op.Status, op.Message = "failed", minecraftModFailure(result.Message)
			return false
		}
		reconcile = true
	default:
		reconcile = result.TerminalUnknown
	}
	op.Status, op.Message = "needsReview", "原节点未确认业务成品，正在按原编号查证；不要重新提交"
	return reconcile
}

func minecraftModTargetMatches(op minecraftModOperation, out map[string]any) bool {
	var target minecraftModTarget
	return minecraftModDecode(out["target"], &target) && target == op.Target && out["folder"] == op.Target.folder()
}

func minecraftModReceipt(op *minecraftModOperation, out map[string]any) bool {
	var proof struct {
		MinecraftModInstalled
		Identity string
	}
	reused, ok := out["alreadyInstalled"].(bool)
	if !ok || out["status"] != "installed" || out["taskId"] != op.TaskID || out["requestId"] != op.RequestID ||
		!minecraftModTargetMatches(*op, out) || out["restartRequired"] != true || !minecraftModDecode(out["installed"], &proof) ||
		proof.Identity == "" || len(proof.Identity) > 512 || !minecraftCleanText(proof.Identity) ||
		!minecraftModInstalledValid(proof.MinecraftModInstalled) || proof.Selection != op.Selection || proof.Name != op.FileName || !reused && proof.TaskID != op.TaskID ||
		op.Algorithm == "sha256" && !strings.EqualFold(proof.SHA256, op.Digest) {
		return false
	}
	op.Status, op.Message = "installed", "文件已落盘并核对；将在下次启动时加载，尚未验证游戏已加载"
	op.Installed, op.AlreadyInstalled, op.RestartRequired = &proof.MinecraftModInstalled, reused, true
	return true
}

func minecraftModFailure(message string) string {
	// 仅映射稳定原因，不持久化错误原文、地址、路径或供应商数据。
	switch {
	case strings.HasPrefix(strings.TrimPrefix(message, "[MC_MOD_CHECK] "), "[MC_IMAGE_UNAVAILABLE]"):
		return "节点无法使用原容器的镜像，未发布文件；请核对原容器及其镜像是否仍可用"
	case strings.HasPrefix(message, "[MC_MOD_DOCKER_WRITER_UNAVAILABLE]"):
		return "节点无法使用兼容的 Docker 模组写入能力，未发布文件；请核对节点插件和 Docker 环境后重试"
	case strings.HasPrefix(message, "[MC_MOD_DIR_DENIED]"),
		strings.HasPrefix(message, "[MC_MOD_CHECK] 创建同目录暂存文件失败: Permission denied (os error 13)"):
		return "节点没有权限写入实例的模组或插件目录，未发布文件；请核对节点写入权限后重试"
	case strings.HasPrefix(message, "[MC_MOD_CHECK] Fabric 模组仅客户端可用或缺少标识；"):
		return "Fabric JAR 校验失败：该文件仅限客户端，或缺少模组 ID；未发布，请另选支持专用服务端的 Fabric 版本"
	case strings.Contains(message, "票据过期"):
		return "节点文件票据已过期、消费或换代，未安装；请刷新后显式重试"
	case strings.Contains(message, "摘要"), strings.Contains(message, "JAR"):
		return "节点未通过发行文件摘要或 JAR 校验，未确认安装；请核对文件后显式重试"
	case strings.Contains(message, "依赖"), strings.Contains(message, "不兼容项目"):
		return "节点目录中的依赖或冲突状态变化，未安装；请刷新清单后核对"
	case strings.Contains(message, "下载"), strings.Contains(message, "超时"):
		return "节点下载或核验超时或失败，未完成安装；请检查节点出网和所选文件"
	case strings.Contains(message, "空间不足"), strings.Contains(message, "os error 28"), strings.Contains(message, "os error 112"):
		return "节点报告磁盘空间不足；请核对目标盘后再试，未覆盖已有 JAR"
	default:
		return "节点未完成原安装；请核对实例停止状态、目录独占、插件、节点网络和文件写入权限"
	}
}
