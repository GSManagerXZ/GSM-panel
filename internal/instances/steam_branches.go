package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// SteamBranchesBudget 是取得节点查询名额后，提交并轮询一次公开分支查询的总预算。
const SteamBranchesBudget = 90 * time.Second

const (
	steamBranchesCacheTTL           = 10 * time.Minute
	steamBranchesErrorCacheTTL      = 30 * time.Second
	steamBranchesCachePruneInterval = steamBranchesErrorCacheTTL
	// steamBranchesCleanupGrace 覆盖节点侧 SteamCMD 停止清理上限（与插件 CLEANUP_LIMIT 对齐），
	// 使超时或未确认取消时仍能覆盖远端剩余执行与停止窗口，避免并行 SteamCMD。
	steamBranchesCleanupGrace  = 20 * time.Second
	steamBranchesCancelTimeout = 10 * time.Second
	// SteamBranchesWaitBudget 覆盖排队等待节点名额与查询本身，供 HTTP 层放宽写期限。
	SteamBranchesWaitBudget    = 30 * time.Second
	defaultSteamBranchPollTime = 1500 * time.Millisecond
)

// SteamBranchItem 是节点返回的一条公开分支；不包含任何账号或凭据信息。
type SteamBranchItem struct {
	Name            string `json:"name"`
	BuildID         string `json:"buildId"`
	Description     string `json:"description"`
	TimeUpdated     *int64 `json:"timeUpdated,omitempty"`
	LicenseRequired bool   `json:"licenseRequired"`
}

// SteamBranchesView 是公开分支查询结果；节点不支持或受限时以 200 返回降级视图而不是错误。
type SteamBranchesView struct {
	NodeID        string            `json:"nodeId"`
	AppID         string            `json:"appId"`
	Supported     bool              `json:"supported"`
	Available     bool              `json:"available"`
	Fallback      string            `json:"fallback,omitempty"`
	Reason        string            `json:"reason,omitempty"`
	PublicBuildID string            `json:"publicBuildId,omitempty"`
	Branches      []SteamBranchItem `json:"branches"`
	Cached        bool              `json:"cached"`
}

// steamBranchReasonAnonymousDenied：匿名登录无权读取该应用的分支信息。
const steamBranchReasonAnonymousDenied = "anonymousAppInfoDenied"

type taskCanceler interface {
	CancelTask(ctx context.Context, node, plugin, action, requestID, taskID string) (instancewire.TaskResult, error)
}

func steamBranchTaskTerminal(result instancewire.TaskResult) bool {
	return result.State == "succeeded" || result.State == "failed"
}

// steamBranchPendingReconcile 记录节点上尚未确认终态或尚未确认清理原 helper 容器的分支查询任务。
type steamBranchPendingReconcile struct {
	requestID          string
	taskID             string
	platform           string
	registration       string
	terminalUnknown    bool
	remoteDeadline     time.Time
	reconcileRequestID string
	reconcileTaskID    string
}

type steamBranchPendingError struct {
	message string
}

func (e steamBranchPendingError) Error() string {
	return ErrConflict.Error() + "：" + e.message
}

func (e steamBranchPendingError) Unwrap() error {
	return ErrConflict
}

func (e steamBranchPendingError) GRPCStatus() *status.Status {
	return status.New(codes.Unavailable, e.message)
}

func isSteamBranchPendingError(err error) bool {
	var target steamBranchPendingError
	return errors.As(err, &target)
}

type steamBranchCacheEntry struct {
	view       SteamBranchesView
	validUntil time.Time
	err        error
	errorUntil time.Time
}

func (e steamBranchCacheEntry) expired(now time.Time) bool {
	return !now.Before(e.validUntil) && (e.err == nil || !now.Before(e.errorUntil))
}

// steamBranchFlight 是同一 nodeID:appID 的在途查询；首个调用者派发，其余等待同一结果。
type steamBranchFlight struct {
	done    chan struct{}
	view    SteamBranchesView
	err     error
	waiters int
	cancel  context.CancelFunc
}

func validSteamAppID(appID string) bool {
	if appID == "" || appID[0] < '1' || appID[0] > '9' {
		return false
	}
	v, err := strconv.ParseUint(appID, 10, 32)
	return err == nil && strconv.FormatUint(v, 10) == appID
}

func cloneSteamBranchesView(in SteamBranchesView) SteamBranchesView {
	out := in
	out.Branches = make([]SteamBranchItem, len(in.Branches))
	for i, item := range in.Branches {
		copied := item
		if item.TimeUpdated != nil {
			v := *item.TimeUpdated
			copied.TimeUpdated = &v
		}
		out.Branches[i] = copied
	}
	return out
}

func steamBranchesFallback(nodeID, appID, reason string) SteamBranchesView {
	return SteamBranchesView{
		NodeID:    nodeID,
		AppID:     appID,
		Supported: false,
		Available: false,
		Fallback:  "manual",
		Reason:    reason,
		Branches:  []SteamBranchItem{},
		Cached:    false,
	}
}

func (s *Service) steamBranchQueryTimeout() time.Duration {
	if s.steamBranchTimeout > 0 {
		return s.steamBranchTimeout
	}
	return SteamBranchesBudget
}

func (s *Service) steamBranchPollInterval() time.Duration {
	if s.steamBranchPoll > 0 {
		return s.steamBranchPoll
	}
	return defaultSteamBranchPollTime
}

func (s *Service) steamBranchRemoteLifetime() time.Duration {
	if s.steamBranchRemoteWindow > 0 {
		return s.steamBranchRemoteWindow
	}
	budget := s.steamBranchQueryTimeout()
	grace := steamBranchesCleanupGrace
	if s.steamBranchTimeout > 0 && budget < grace {
		grace = budget
	}
	return budget + grace
}

func (s *Service) steamBranchCancelCallTimeout() time.Duration {
	if s.steamBranchCancel > 0 {
		return s.steamBranchCancel
	}
	return steamBranchesCancelTimeout
}

func steamBranchKey(node store.Node, appID string) string {
	return node.Registration + ":" + node.ID + ":" + appID
}

// SteamBranches 查询目标节点上某 AppID 的 Steam 公开分支。只读，不产生业务审计。
// 同一登记和 AppID 的并发请求合并为一次节点任务；结果缓存 10 分钟，refresh 绕过缓存。
func (s *Service) SteamBranches(ctx context.Context, a Actor, nodeID, appID, marketGameID string, refresh bool) (SteamBranchesView, error) {
	return s.SteamBranchesForRuntime(ctx, a, nodeID, appID, marketGameID, refresh, "")
}

func (s *Service) SteamBranchesForRuntime(ctx context.Context, a Actor, nodeID, appID, marketGameID string, refresh bool, runtime string) (SteamBranchesView, error) {
	if err := a.check(true); err != nil {
		return SteamBranchesView{}, err
	}
	if runtime != "" && runtime != steamNative {
		return SteamBranchesView{}, catalogInvalid("Steam 公开分支仅支持显式选择 Linux 原生环境")
	}
	nodeID, marketGameID = strings.TrimSpace(nodeID), strings.TrimSpace(marketGameID)
	if nodeID == "" {
		return SteamBranchesView{}, catalogInvalid("请先选择目标节点")
	}
	node, err := s.db.Node(ctx, nodeID)
	if err != nil {
		return SteamBranchesView{}, err
	}
	if node.Maintenance {
		return SteamBranchesView{}, store.ErrNodeMaintenance
	}
	resolvedAppID, err := s.resolveSteamBranchAppID(appID, marketGameID)
	if err != nil {
		return SteamBranchesView{}, err
	}

	if s.steamBranchFast != nil {
		view, ok := s.fastSteamBranches(ctx, node.ID, resolvedAppID, refresh)
		if err := ctx.Err(); err != nil {
			return SteamBranchesView{}, err
		}
		if err := a.check(true); err != nil {
			return SteamBranchesView{}, err
		}
		if err := s.checkSteamBranchNode(ctx, node); err != nil {
			return SteamBranchesView{}, err
		}
		if ok {
			return view, nil
		}
	}
	key := steamBranchKey(node, resolvedAppID)
	if runtime != "" {
		key += ":" + runtime
	}
	now := s.now()
	s.steamBranchMu.Lock()
	if !refresh {
		if entry, ok := s.steamBranchCache[key]; ok {
			if now.Before(entry.validUntil) {
				cached := cloneSteamBranchesView(entry.view)
				cached.Cached = true
				s.steamBranchMu.Unlock()
				if err := a.check(true); err != nil {
					return SteamBranchesView{}, err
				}
				return cached, nil
			}
			if entry.err != nil && now.Before(entry.errorUntil) {
				cachedErr := entry.err
				s.steamBranchMu.Unlock()
				return SteamBranchesView{}, cachedErr
			}
		}
	}
	if s.steamBranchFlights == nil {
		s.steamBranchFlights = make(map[string]*steamBranchFlight)
	}
	flight, joined := s.steamBranchFlights[key]
	if joined {
		flight.waiters++
	} else {
		flightCtx, cancel := context.WithCancel(context.Background())
		flight = &steamBranchFlight{done: make(chan struct{}), waiters: 1, cancel: cancel}
		s.steamBranchFlights[key] = flight
		go s.runSteamBranchFlight(flightCtx, key, node, resolvedAppID, runtime, flight)
	}
	s.steamBranchMu.Unlock()

	select {
	case <-flight.done:
		if err := a.check(true); err != nil {
			return SteamBranchesView{}, err
		}
		if err := s.checkSteamBranchNode(ctx, node); err != nil {
			return SteamBranchesView{}, err
		}
		if flight.err != nil {
			return SteamBranchesView{}, flight.err
		}
		return cloneSteamBranchesView(flight.view), nil
	case <-ctx.Done():
		s.detachSteamBranchFlight(key, flight)
		return SteamBranchesView{}, ctx.Err()
	}
}

func (s *Service) checkSteamBranchNode(ctx context.Context, node store.Node) error {
	current, err := s.db.Node(ctx, node.ID)
	if err != nil {
		return err
	}
	if current.Registration != node.Registration {
		return fmt.Errorf("%w：%w", ErrConflict, instancewire.ErrRegistrationChanged)
	}
	if current.Maintenance {
		return store.ErrNodeMaintenance
	}
	if current.SteamCMDDirectory != node.SteamCMDDirectory {
		return fmt.Errorf("%w：%s", ErrConflict, steamToolConfigChanged)
	}
	return nil
}

// detachSteamBranchFlight 在调用方离开时退出在途查询；无人等待时取消节点查询，释放节点名额。
func (s *Service) detachSteamBranchFlight(key string, flight *steamBranchFlight) {
	s.steamBranchMu.Lock()
	defer s.steamBranchMu.Unlock()
	if flight.waiters > 0 {
		flight.waiters--
	}
	if flight.waiters == 0 && s.steamBranchFlights[key] == flight {
		delete(s.steamBranchFlights, key)
		flight.cancel()
	}
}

func (s *Service) runSteamBranchFlight(ctx context.Context, key string, node store.Node, appID, runtime string, flight *steamBranchFlight) {
	defer flight.cancel()
	view, err := s.querySteamBranchesOnce(ctx, node, appID, runtime)
	// 查询上下文只由面板创建；全部等待者离开后的取消不代表节点故障，不写入错误缓存。
	detached := ctx.Err() != nil

	s.steamBranchMu.Lock()
	defer s.steamBranchMu.Unlock()
	flight.view, flight.err = view, err
	if s.steamBranchFlights[key] == flight {
		delete(s.steamBranchFlights, key)
	}
	if s.steamBranchCache == nil {
		s.steamBranchCache = make(map[string]steamBranchCacheEntry)
	}
	now := s.now()
	switch {
	case err == nil && view.Supported && (view.Available || view.Reason == steamBranchReasonAnonymousDenied):
		cached := cloneSteamBranchesView(view)
		cached.Cached = false
		s.steamBranchCache[key] = steamBranchCacheEntry{view: cached, validUntil: now.Add(steamBranchesCacheTTL)}
		// 在唤醒所有等待者前统一失效旧 CM 结果，保留失败退避窗口。
		if s.steamBranchFast != nil {
			s.steamBranchFast.invalidate(appID, now)
		}
		s.pruneSteamBranchCacheLocked(now, key)
	case err != nil && !detached && !isSteamBranchPendingError(err):
		// 临时错误最多短缓存 30 秒，且绝不覆盖仍有效的成功缓存；节点级待核查拒绝不写入单个游戏错误缓存。
		if !now.Before(s.steamBranchCache[key].validUntil) {
			s.steamBranchCache[key] = steamBranchCacheEntry{err: err, errorUntil: now.Add(steamBranchesErrorCacheTTL)}
			s.pruneSteamBranchCacheLocked(now, key)
		}
	}
	close(flight.done)
}

// pruneSteamBranchCacheLocked 在写缓存时按可控时钟定期清理成功及错误有效期都已过的其他 key，保留有效条目。
func (s *Service) pruneSteamBranchCacheLocked(now time.Time, keepKey string) {
	if !s.steamBranchCachePruned.IsZero() && !now.Before(s.steamBranchCachePruned) &&
		now.Before(s.steamBranchCachePruned.Add(steamBranchesCachePruneInterval)) {
		return
	}
	for k, entry := range s.steamBranchCache {
		if k == keepKey {
			continue
		}
		if entry.expired(now) {
			delete(s.steamBranchCache, k)
		}
	}
	s.steamBranchCachePruned = now
}

// resolveSteamBranchAppID 以当前清单核对市场游戏；已有实例可只交原登记的 AppID。
func (s *Service) resolveSteamBranchAppID(appID, marketGameID string) (string, error) {
	if marketGameID == "" && appID == "" {
		return "", catalogInvalid("请提供市场游戏编号或 Steam AppID")
	}
	if marketGameID == "" {
		if !validSteamAppID(appID) {
			return "", catalogInvalid("Steam AppID 必须为正整数")
		}
		return appID, nil
	}
	manifest, err := s.steamDeploymentManifest()
	if err != nil {
		return "", err
	}
	for _, g := range manifest.games {
		if g.ID() != marketGameID {
			continue
		}
		if appID != "" && appID != g.AppID {
			return "", catalogInvalid("市场游戏编号与 Steam AppID 不一致")
		}
		return g.AppID, nil
	}
	return "", catalogInvalid("未知的市场游戏编号")
}

// acquireSteamBranchNodeSlot 让同一节点同时最多运行一个 SteamCMD 分支查询，排队期间响应 ctx。
func (s *Service) acquireSteamBranchNodeSlot(ctx context.Context, nodeID string) (func(), error) {
	s.steamBranchMu.Lock()
	if s.steamBranchNodeSem == nil {
		s.steamBranchNodeSem = make(map[string]chan struct{})
	}
	sem := s.steamBranchNodeSem[nodeID]
	if sem == nil {
		sem = make(chan struct{}, 1)
		s.steamBranchNodeSem[nodeID] = sem
	}
	s.steamBranchMu.Unlock()

	select {
	case sem <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() { <-sem })
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) getSteamBranchPending(nodeID string) (steamBranchPendingReconcile, bool) {
	s.steamBranchMu.Lock()
	defer s.steamBranchMu.Unlock()
	pending, ok := s.steamBranchPending[nodeID]
	return pending, ok
}

func (s *Service) setSteamBranchPending(nodeID string, pending steamBranchPendingReconcile) {
	s.steamBranchMu.Lock()
	defer s.steamBranchMu.Unlock()
	if s.steamBranchPending == nil {
		s.steamBranchPending = make(map[string]steamBranchPendingReconcile)
	}
	s.steamBranchPending[nodeID] = pending
}

func (s *Service) clearSteamBranchPending(nodeID string) {
	s.steamBranchMu.Lock()
	defer s.steamBranchMu.Unlock()
	delete(s.steamBranchPending, nodeID)
}

func steamBranchReconcileCleaned(originalTaskID string, out map[string]any) bool {
	if out == nil || out["helperCleaned"] != true {
		return false
	}
	return catalogString(out, "originalTaskId") == originalTaskID
}

// pollSteamBranchReconcile 在有界上下文内轮询已提交的 operation.reconcile 异步任务。
// 返回 cleaned=true 表示已确认原 helper 容器与临时目录均清理完毕；
// finished=true 表示该核对任务已终止（或确认未落盘），可由调用方决定是否重新发起核对。
func pollSteamBranchReconcile(ctx context.Context, gw Gateway, nodeID string, pending *steamBranchPendingReconcile, interval, callTimeout time.Duration) (cleaned bool, finished bool, err error) {
	failures := 0
	for ctx.Err() == nil {
		pollCtx, pollCancel := context.WithTimeout(ctx, callTimeout)
		res, pollErr := gw.Task(pollCtx, nodeID, instancewire.Steam, "operation.reconcile", pending.reconcileRequestID, pending.reconcileTaskID)
		pollCancel()
		if pollErr != nil {
			if !instancewire.NotDispatched(pollErr) && status.Code(pollErr) == codes.NotFound {
				pending.reconcileRequestID = ""
				pending.reconcileTaskID = ""
				return false, true, nil
			}
			if nodeUnavailable(pollErr) || instancewire.DefiniteRejection(pollErr) {
				return false, false, pollErr
			}
			if failures++; failures >= 2 {
				return false, false, pollErr
			}
		} else {
			failures = 0
			if pending.reconcileTaskID == "" {
				if !catalogRemoteID(res.TaskID) {
					return false, false, nil
				}
				pending.reconcileTaskID = res.TaskID
			}
			switch res.State {
			case "running":
			case "succeeded":
				pending.reconcileRequestID = ""
				pending.reconcileTaskID = ""
				return steamBranchReconcileCleaned(pending.taskID, res.Result), true, nil
			default:
				pending.reconcileRequestID = ""
				pending.reconcileTaskID = ""
				return false, true, nil
			}
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, false, ctx.Err()
		case <-timer.C:
		}
	}
	return false, false, ctx.Err()
}

// reconcileSteamBranchTask 在 Linux 节点上提交并轮询 steam.deployment 的 operation.reconcile 异步任务，
// 仅在收到 helperCleaned=true 且 originalTaskId 匹配的成功回执时返回 true。
func reconcileSteamBranchTask(ctx context.Context, gw Gateway, nodeID string, pending *steamBranchPendingReconcile, interval, callTimeout time.Duration) (bool, error) {
	if !catalogRemoteID(pending.taskID) {
		return false, nil
	}
	if pending.reconcileTaskID != "" || pending.reconcileRequestID != "" {
		cleaned, finished, err := pollSteamBranchReconcile(ctx, gw, nodeID, pending, interval, callTimeout)
		if cleaned || !finished {
			return cleaned, err
		}
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	reqID := operationID()
	callCtx, callCancel := context.WithTimeout(ctx, callTimeout)
	recTaskID, err := gw.Submit(callCtx, nodeID, instancewire.Steam, "operation.reconcile", reqID, map[string]any{"taskId": pending.taskID})
	callCancel()
	if err != nil {
		if !instancewire.DefiniteRejection(err) {
			pending.reconcileRequestID = reqID
		}
		return false, err
	}
	if !catalogRemoteID(recTaskID) {
		pending.reconcileRequestID = reqID
		return false, nil
	}
	pending.reconcileRequestID = reqID
	pending.reconcileTaskID = recTaskID
	cleaned, _, err := pollSteamBranchReconcile(ctx, gw, nodeID, pending, interval, callTimeout)
	return cleaned, err
}

func (s *Service) startSteamBranchCleanup(gw Gateway, node store.Node, requestID, taskID, platform string, canReconcile, knownTerminalUnknown bool, submittedAt time.Time, release func()) {
	remoteDeadline := submittedAt.Add(s.steamBranchRemoteLifetime())
	interval := s.steamBranchPollInterval()
	cancelTimeout := s.steamBranchCancelCallTimeout()
	s.steamBranchCleanupWG.Go(func() {
		s.releaseSteamBranchTaskSlot(gw, node, requestID, taskID, platform, canReconcile, knownTerminalUnknown, remoteDeadline, interval, cancelTimeout, release)
	})
}

// releaseSteamBranchTaskSlot 持有已提交或提交结果未知的 branches.list 节点名额，使用独立有界上下文核实任务、调用 CancelTask 并确认终态；
// 提交结果未知时先按原请求键持续有界重查，核验可信任务号后再复用取消与终态确认，不把暂时查不到当作未派发；
// 遇到 TerminalUnknown 时在有界窗口内尝试 operation.reconcile 核实原 helper 容器与临时目录清理；
// 若清理窗口到期或未能确认清理，则在释放名额前登记每节点待核查记录，既不挂死协程，也不放任下次并行提交。
func (s *Service) releaseSteamBranchTaskSlot(gw Gateway, node store.Node, requestID, taskID, platform string, canReconcile, knownTerminalUnknown bool, remoteDeadline time.Time, interval, cancelTimeout time.Duration, release func()) {
	defer release()
	nodeID := node.ID
	cleanupCtx, cleanupCancel := context.WithDeadline(context.Background(), remoteDeadline)
	defer cleanupCancel()

	pending := steamBranchPendingReconcile{
		requestID:       requestID,
		taskID:          taskID,
		platform:        platform,
		registration:    node.Registration,
		terminalUnknown: knownTerminalUnknown,
		remoteDeadline:  remoteDeadline,
	}
	confirmedClean := false
	defer func() {
		if confirmedClean {
			s.clearSteamBranchPending(nodeID)
			return
		}
		s.setSteamBranchPending(nodeID, pending)
	}()

	handleTerminalUnknown := func() {
		pending.terminalUnknown = true
		if platform == steamNative {
			return // Docker 的核对回执不能证明原生私有会话已退出。
		}
		if canReconcile && catalogRemoteID(pending.taskID) {
			if cleaned, _ := reconcileSteamBranchTask(cleanupCtx, gw, nodeID, &pending, interval, cancelTimeout); cleaned {
				confirmedClean = true
			}
			return
		}
		// 非 Linux 或不支持 operation.reconcile 的旧节点：等待远端清理窗口结束后释放，避免无法核对导致死锁。
		<-cleanupCtx.Done()
		confirmedClean = true
	}

	if knownTerminalUnknown {
		handleTerminalUnknown()
		return
	}

	canceler, canCancel := gw.(taskCanceler)
	cancelDone := !canCancel
	for cleanupCtx.Err() == nil {
		if pending.taskID == "" {
			if pending.requestID == "" {
				<-cleanupCtx.Done()
				return
			}
			pollCtx, pollCancel := context.WithTimeout(cleanupCtx, cancelTimeout)
			res, err := gw.Task(pollCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, "")
			pollCancel()
			if err == nil && catalogRemoteID(res.TaskID) {
				pending.taskID = res.TaskID
				if steamBranchTaskTerminal(res) {
					confirmedClean = true
					return
				}
				if res.TerminalUnknown {
					handleTerminalUnknown()
					return
				}
				// 已按原请求键核验可信任务号且尚未终态：若支持协作取消，立即进入取消路径。
				if !cancelDone {
					continue
				}
			}
			timer := time.NewTimer(interval)
			select {
			case <-cleanupCtx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			continue
		}

		needPoll := true
		if !cancelDone {
			callCtx, callCancel := context.WithTimeout(cleanupCtx, cancelTimeout)
			res, err := canceler.CancelTask(callCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, pending.taskID)
			callCancel()
			if err == nil {
				cancelDone = true
				if steamBranchTaskTerminal(res) {
					confirmedClean = true
					return
				}
				if res.TerminalUnknown {
					handleTerminalUnknown()
					return
				}
				// 协作取消刚受理，等待一个轮询间隔再核实终态。
				needPoll = false
			} else if !instancewire.NotDispatched(err) && instancewire.DefiniteRejection(err) {
				// 取消请求已送达节点并被明确拒绝（如已终态或不支持协作取消）：停止重复 CancelTask，立即核实终态。
				cancelDone = true
			}
		}
		if needPoll && cleanupCtx.Err() == nil {
			pollCtx, pollCancel := context.WithTimeout(cleanupCtx, cancelTimeout)
			res, err := gw.Task(pollCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, pending.taskID)
			pollCancel()
			if err == nil {
				if steamBranchTaskTerminal(res) {
					confirmedClean = true
					return
				}
				if res.TerminalUnknown {
					handleTerminalUnknown()
					return
				}
			}
		}
		timer := time.NewTimer(interval)
		select {
		case <-cleanupCtx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// verifyPendingSteamBranch 在取得节点名额后、提交新 branches.submit 前核实该节点遗留的待核查任务。
func (s *Service) verifyPendingSteamBranch(ctx, queryCtx context.Context, gw Gateway, node store.Node, canReconcile bool) error {
	nodeID := node.ID
	pending, ok := s.getSteamBranchPending(nodeID)
	if !ok {
		return nil
	}
	if pending.registration != node.Registration {
		s.clearSteamBranchPending(nodeID)
		return nil
	}
	callTimeout := s.steamBranchCancelCallTimeout()
	interval := s.steamBranchPollInterval()

	if !pending.terminalUnknown {
		var (
			res instancewire.TaskResult
			err error
		)
		if pending.taskID == "" {
			if pending.requestID == "" {
				if !time.Now().Before(pending.remoteDeadline) {
					s.clearSteamBranchPending(nodeID)
					return nil
				}
				return steamBranchPendingError{message: "该节点上一次 Steam 分支查询状态尚未确认，请稍后重试或手动输入分支名称"}
			}
			pollCtx, pollCancel := context.WithTimeout(queryCtx, callTimeout)
			res, err = gw.Task(pollCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, "")
			pollCancel()
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if !instancewire.NotDispatched(err) && status.Code(err) == codes.NotFound && !time.Now().Before(pending.remoteDeadline) {
					s.clearSteamBranchPending(nodeID)
					return nil
				}
				return steamBranchPendingError{message: "无法核实该节点上一次 Steam 分支查询状态，请稍后重试或手动输入分支名称"}
			}
			if !catalogRemoteID(res.TaskID) {
				return steamBranchPendingError{message: "无法核实该节点上一次 Steam 分支查询状态，请稍后重试或手动输入分支名称"}
			}
			pending.taskID = res.TaskID
			s.setSteamBranchPending(nodeID, pending)
		} else {
			pollCtx, pollCancel := context.WithTimeout(queryCtx, callTimeout)
			res, err = gw.Task(pollCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, pending.taskID)
			pollCancel()
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if !instancewire.NotDispatched(err) && status.Code(err) == codes.NotFound && !time.Now().Before(pending.remoteDeadline) {
					s.clearSteamBranchPending(nodeID)
					return nil
				}
				return steamBranchPendingError{message: "无法核实该节点上一次 Steam 分支查询状态，请稍后重试或手动输入分支名称"}
			}
		}

		if steamBranchTaskTerminal(res) {
			s.clearSteamBranchPending(nodeID)
			return nil
		}
		if res.TerminalUnknown {
			pending.terminalUnknown = true
			s.setSteamBranchPending(nodeID, pending)
		} else {
			if canceler, ok := gw.(taskCanceler); ok {
				callCtx, callCancel := context.WithTimeout(queryCtx, callTimeout)
				cancelRes, cancelErr := canceler.CancelTask(callCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, pending.taskID)
				callCancel()
				if cancelErr == nil {
					if steamBranchTaskTerminal(cancelRes) {
						s.clearSteamBranchPending(nodeID)
						return nil
					}
					if cancelRes.TerminalUnknown {
						pending.terminalUnknown = true
						s.setSteamBranchPending(nodeID, pending)
					} else {
						return steamBranchPendingError{message: "该节点上一次 Steam 分支查询仍在停止中，请稍后重试或手动输入分支名称"}
					}
				} else {
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if !instancewire.NotDispatched(cancelErr) && instancewire.DefiniteRejection(cancelErr) {
						recheckCtx, recheckCancel := context.WithTimeout(queryCtx, callTimeout)
						recheckRes, recheckErr := gw.Task(recheckCtx, nodeID, instancewire.Steam, "branches.list", pending.requestID, pending.taskID)
						recheckCancel()
						if recheckErr == nil {
							if steamBranchTaskTerminal(recheckRes) {
								s.clearSteamBranchPending(nodeID)
								return nil
							}
							if recheckRes.TerminalUnknown {
								pending.terminalUnknown = true
								s.setSteamBranchPending(nodeID, pending)
							}
						}
					}
					if !pending.terminalUnknown {
						return steamBranchPendingError{message: "该节点上一次 Steam 分支查询仍在停止中，请稍后重试或手动输入分支名称"}
					}
				}
			} else {
				return steamBranchPendingError{message: "该节点上一次 Steam 分支查询仍在停止中，请稍后重试或手动输入分支名称"}
			}
		}
	}

	if pending.platform == steamNative {
		return steamBranchPendingError{message: "该节点上一次原生 Steam 分支查询未确认清理，请核对原节点任务或手动输入分支名称"}
	}
	if !canReconcile || !catalogRemoteID(pending.taskID) {
		s.clearSteamBranchPending(nodeID)
		return nil
	}
	cleaned, _ := reconcileSteamBranchTask(queryCtx, gw, nodeID, &pending, interval, callTimeout)
	if cleaned {
		s.clearSteamBranchPending(nodeID)
		return nil
	}
	s.setSteamBranchPending(nodeID, pending)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return steamBranchPendingError{message: "该节点上一次 Steam 分支查询尚未确认清理原容器，请稍后重试或手动输入分支名称"}
}

func (s *Service) querySteamBranchesOnce(ctx context.Context, node store.Node, appID, runtime string) (SteamBranchesView, error) {
	gw := s.deploymentWire(node.Registration)
	if gw == nil {
		return SteamBranchesView{}, nodesUnavailableSteam()
	}
	wire, ok := gw.(steamSubmitter)
	if !ok {
		return SteamBranchesView{}, nodesUnavailableSteam()
	}
	if node.Maintenance {
		return SteamBranchesView{}, store.ErrNodeMaintenance
	}
	caps, err := gw.Capabilities(ctx, node.ID)
	if err != nil {
		return SteamBranchesView{}, err
	}
	// 旧节点没有分支查询动作：返回降级视图，由界面改为手填，不阻断部署。
	if !caps.SteamBranchesQuery {
		return steamBranchesFallback(node.ID, appID, "unsupportedNode"), nil
	}
	if caps.OS != "linux" && caps.OS != "windows" {
		return steamBranchesFallback(node.ID, appID, "unsupportedNode"), nil
	}
	if runtime == "" && caps.OS == "linux" && caps.SteamNativeDefault {
		runtime = steamNative
	}
	if runtime == steamNative && !caps.SteamNative {
		return steamBranchesFallback(node.ID, appID, "unsupportedNode"), nil
	}
	settings := SteamCatalog{Platform: caps.OS, Runtime: runtime, node: node}
	env, err := gw.Call(ctx, node.ID, instancewire.Steam, "environment.get", operationID(), settings.environment())
	if err != nil {
		if settings.Platform == "windows" && steamLegacyDirectoryMissing(err) {
			return SteamBranchesView{}, fmt.Errorf("%w：%s", ErrConflict, steamToolDirectory)
		}
		return SteamBranchesView{}, err
	}
	if env["platform"] != caps.OS {
		return SteamBranchesView{}, fmt.Errorf("%w：节点未能确认 SteamCMD 环境，请稍后重试", ErrConflict)
	}
	if code, message := settings.readToolSettings(env); code != "" {
		return SteamBranchesView{}, fmt.Errorf("%w：%s", ErrConflict, message)
	}
	// Linux 经 Docker helper 读取应用信息；旧镜像没有这项能力时同样降级为手填。
	if !settings.native() && env["inspectAppInfo"] != true {
		return steamBranchesFallback(node.ID, appID, "unsupportedDockerHelper"), nil
	}
	if settings.native() && (env["probeRequired"] == true || env["ready"] != true) {
		return SteamBranchesView{}, fmt.Errorf("%w：SteamCMD 环境尚未就绪，请先完成环境探测", ErrConflict)
	}

	release, err := s.acquireSteamBranchNodeSlot(ctx, node.ID)
	if err != nil {
		return SteamBranchesView{}, err
	}
	canReconcile := caps.OS == "linux" && caps.SupportsAction(instancewire.Steam, "operation.reconcile", true)
	cleanupMode := caps.OS
	if runtime == steamNative {
		cleanupMode = steamNative
	}
	// 已尝试提交 branches.list 后，只有确认明确未派发/明确拒绝或确认任务终态才立即释放名额；
	// 其余提交结果未知、HTTP 取消、超时、轮询失败或终态未明均把名额转交给独立有界清理协程，避免并行 SteamCMD。
	var (
		needCleanup     bool
		terminal        bool
		terminalUnknown bool
		requestID       string
		taskID          string
		submittedAt     time.Time
	)
	defer func() {
		if !needCleanup || terminal {
			release()
			return
		}
		s.startSteamBranchCleanup(gw, node, requestID, taskID, cleanupMode, canReconcile && runtime != steamNative, terminalUnknown, submittedAt, release)
	}()
	// 排队不占查询预算；取得名额后才开始计算 90 秒总预算。
	queryCtx, cancel := context.WithTimeout(ctx, s.steamBranchQueryTimeout())
	defer cancel()
	if queryCtx.Err() != nil {
		if ctx.Err() != nil {
			return SteamBranchesView{}, ctx.Err()
		}
		return SteamBranchesView{}, fmt.Errorf("%w：查询 Steam 公开分支超时，请稍后重试或手动输入分支名称", ErrConflict)
	}
	// 环境检查和排队期间节点可能重新登记。取得名额后先复核登记，再处理 pending。
	// 同节点的所有 pending 写入（包括后台清理）都在释放名额前完成。
	if err := s.checkSteamBranchNode(queryCtx, node); err != nil {
		return SteamBranchesView{}, err
	}
	if err := s.verifyPendingSteamBranch(ctx, queryCtx, gw, node, canReconcile); err != nil {
		return SteamBranchesView{}, err
	}
	if queryCtx.Err() != nil {
		if ctx.Err() != nil {
			return SteamBranchesView{}, ctx.Err()
		}
		return SteamBranchesView{}, fmt.Errorf("%w：查询 Steam 公开分支超时，请稍后重试或手动输入分支名称", ErrConflict)
	}

	requestID = operationID()
	submittedAt = time.Now()
	needCleanup = true
	taskID, err = wire.SubmitSteam(queryCtx, node.ID, "branches.submit", requestID, map[string]any{"appId": appID, "environment": settings.environment()})
	submittedAt = time.Now()
	if err != nil {
		taskID = ""
		if instancewire.DefiniteRejection(err) {
			needCleanup = false
		}
		return SteamBranchesView{}, err
	}
	if !catalogRemoteID(taskID) {
		taskID = ""
		return SteamBranchesView{}, fmt.Errorf("%w：节点未返回可信的分支查询任务编号", ErrConflict)
	}
	if queryCtx.Err() != nil {
		if ctx.Err() != nil {
			return SteamBranchesView{}, ctx.Err()
		}
		return SteamBranchesView{}, fmt.Errorf("%w：查询 Steam 公开分支超时，请稍后重试或手动输入分支名称", ErrConflict)
	}
	interval := s.steamBranchPollInterval()
	failures := 0
	for {
		result, err := gw.Task(queryCtx, node.ID, instancewire.Steam, "branches.list", requestID, taskID)
		if err != nil {
			if ctx.Err() != nil {
				return SteamBranchesView{}, ctx.Err()
			}
			if queryCtx.Err() != nil {
				return SteamBranchesView{}, fmt.Errorf("%w：查询 Steam 公开分支超时，请稍后重试或手动输入分支名称", ErrConflict)
			}
			if nodeUnavailable(err) || instancewire.DefiniteRejection(err) {
				return SteamBranchesView{}, err
			}
			// 单次读取失败不判定查询失败；连续两次才返回错误。
			if failures++; failures >= 2 {
				return SteamBranchesView{}, err
			}
		} else {
			failures = 0
			switch result.State {
			case "running":
			case "succeeded":
				terminal = true
				return decodeSteamBranchesResult(node.ID, appID, result.Result)
			case "failed":
				terminal = true
				return SteamBranchesView{}, fmt.Errorf("%w：%s", ErrConflict, steamBranchQueryFailure(result.Message))
			default:
				terminalUnknown = result.TerminalUnknown
				return SteamBranchesView{}, fmt.Errorf("%w：%s", ErrConflict, steamBranchQueryFailure(result.Message))
			}
		}
		timer := time.NewTimer(interval)
		select {
		case <-queryCtx.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return SteamBranchesView{}, ctx.Err()
			}
			return SteamBranchesView{}, fmt.Errorf("%w：查询 Steam 公开分支超时，请稍后重试或手动输入分支名称", ErrConflict)
		case <-timer.C:
		}
	}
}

func decodeSteamBranchesResult(nodeID, appID string, out map[string]any) (SteamBranchesView, error) {
	if out == nil {
		return SteamBranchesView{}, fmt.Errorf("%w：节点未返回有效的 Steam 分支查询结果", ErrConflict)
	}
	if got := catalogString(out, "appId"); got != "" && got != appID {
		return SteamBranchesView{}, fmt.Errorf("%w：节点返回的 Steam 分支结果与目标 AppID 不符", ErrConflict)
	}
	available, _ := out["available"].(bool)
	if !available {
		return SteamBranchesView{
			NodeID:    nodeID,
			AppID:     appID,
			Supported: true,
			Available: false,
			Fallback:  "manual",
			Reason:    catalogString(out, "reason"),
			Branches:  []SteamBranchItem{},
		}, nil
	}
	raw, _ := out["branches"].([]any)
	branches := make([]SteamBranchItem, 0, len(raw))
	publicBuildID := catalogString(out, "publicBuildId")
	for _, entry := range raw {
		row, ok := entry.(map[string]any)
		name := catalogString(row, "name")
		if !ok || name == "" {
			continue
		}
		buildID := catalogString(row, "buildId")
		license, _ := row["licenseRequired"].(bool)
		if publicBuildID == "" && name == "public" {
			publicBuildID = buildID
		}
		branches = append(branches, SteamBranchItem{
			Name:            name,
			BuildID:         buildID,
			Description:     catalogString(row, "description"),
			TimeUpdated:     steamOptionalInt64(row["timeUpdated"]),
			LicenseRequired: license,
		})
	}
	return SteamBranchesView{
		NodeID:        nodeID,
		AppID:         appID,
		Supported:     true,
		Available:     true,
		PublicBuildID: publicBuildID,
		Branches:      branches,
	}, nil
}

// steamOptionalInt64 接受节点回执里的整数或十进制字符串时间戳；其他形态视为未提供。
func steamOptionalInt64(raw any) *int64 {
	var value int64
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v || v < math.MinInt64 || v >= math.MaxInt64 {
			return nil
		}
		value = int64(v)
	case int64:
		value = v
	case int:
		value = int64(v)
	case uint64:
		if v > math.MaxInt64 {
			return nil
		}
		value = int64(v)
	case json.Number:
		parsed, err := v.Int64()
		if err != nil {
			return nil
		}
		value = parsed
	case string:
		parsed, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		if err != nil {
			return nil
		}
		value = parsed
	default:
		return nil
	}
	return &value
}

// steamBranchQueryFailure 只映射可识别的原因，不回显 SteamCMD 输出。
func steamBranchQueryFailure(message string) string {
	if reason := steamToolFailure(message); reason != "" {
		return reason
	}
	switch {
	case strings.HasPrefix(message, "[STEAM_BRANCH_LIST_OVERFLOW]"):
		return "Steam 应用元数据分支列表超出上限，请手动输入目标分支名称"
	case strings.HasPrefix(message, "[STEAM_IMAGE_MISSING]"):
		return "目标节点缺少所需的 Steam Docker 镜像，请拉取镜像后重试或手动输入分支名称"
	case strings.HasPrefix(message, "[STEAM_CONNECTION_FAILED]"):
		return "SteamCMD 未能连接 Steam，请检查节点网络后重试，或手动输入分支名称"
	case strings.HasPrefix(message, "[STEAM_START_FAILED]"), strings.Contains(message, "无法启动节点私有 SteamCMD 会话"):
		return "节点无法启动 SteamCMD 查询分支，请核对部署插件版本后重试，或手动输入分支名称"
	case strings.Contains(message, "超时"):
		return "查询 Steam 公开分支超时，请稍后重试或手动输入分支名称"
	default:
		return "查询 Steam 公开分支失败，请稍后重试或手动输入分支名称"
	}
}
