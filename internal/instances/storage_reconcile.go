package instances

import (
	"context"
	"errors"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	storageStatusAction    = "file.storageQuota.status"
	storageConfigureAction = "file.storageQuota.configure"
	storageScanSubmit      = "file.storageQuota.scan.submit"
	storageScanAction      = "file.storageQuota.scan"
	storageStopAction      = "storageQuotaStop"
	storageIdleInterval    = 3 * time.Second
	storageScanInterval    = 500 * time.Millisecond
)

type storageNodeStatus struct {
	Scope       map[string]any
	Revision    uint64
	QuotaBytes  *int64
	UsedBytes   *uint64
	SampledAt   *time.Time
	ScanStatus  string
	ScanPending bool
	Locked      bool
}

func storageDecimal(v any, limit uint64) (uint64, bool) {
	s, ok := v.(string)
	if !ok || len(s) > 20 {
		return 0, false
	}
	n, err := strconv.ParseUint(s, 10, 64)
	return n, err == nil && n <= limit && strconv.FormatUint(n, 10) == s
}

func decodeStorageStatus(r Record, v map[string]any) (storageNodeStatus, error) {
	out := storageNodeStatus{}
	bad := errors.New("节点磁盘统计回执无效，未更新配额或用量")
	if v["instanceId"] != r.RemoteID || v["provider"] != r.Provider {
		return out, bad
	}
	var ok bool
	out.Scope, ok = v["scope"].(map[string]any)
	if !ok || catalogString(out.Scope, "generation") == "" {
		return out, bad
	}
	out.Revision, ok = storageDecimal(v["revision"], math.MaxUint64)
	if !ok {
		return out, bad
	}
	if raw, present := v["quotaBytes"]; !present {
		return out, bad
	} else if raw != nil {
		n, valid := storageDecimal(raw, math.MaxInt64)
		if !valid || n == 0 {
			return out, bad
		}
		q := int64(n)
		out.QuotaBytes = &q
	}
	out.Locked, ok = v["locked"].(bool)
	if !ok {
		return out, bad
	}
	out.ScanPending, ok = v["scanPending"].(bool)
	if !ok {
		return out, bad
	}
	switch out.ScanStatus = catalogString(v, "scanStatus"); out.ScanStatus {
	case "unknown", "ready", "stale":
	default:
		return out, bad
	}
	if raw, exists := v["usedBytes"]; exists && raw != nil {
		n, valid := storageDecimal(raw, math.MaxUint64)
		at, err := time.Parse(time.RFC3339Nano, catalogString(v, "sampledAt"))
		if !valid || err != nil {
			return out, bad
		}
		out.UsedBytes, out.SampledAt = &n, &at
	} else if out.ScanStatus == "ready" {
		return out, bad
	}
	return out, nil
}

func storageBytes(mb *int64) *int64 {
	if mb == nil {
		return nil
	}
	b := *mb * storageBytesPerMB
	return &b
}

func storageTarget(r Record, scope map[string]any) map[string]any {
	return map[string]any{"provider": r.Provider, "instanceId": r.RemoteID, "scope": scope}
}

func (s *Service) readNodeStorage(ctx context.Context, r Record, scope map[string]any) (storageNodeStatus, error) {
	v, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, storageStatusAction, operationID(), storageTarget(r, scope))
	if err != nil {
		return storageNodeStatus{}, err
	}
	return decodeStorageStatus(r, v)
}

func (state storageNodeStatus) confirms(scope map[string]any, bytes *int64) bool {
	return state.Revision > 0 && reflect.DeepEqual(scope, state.Scope) && storageEqual(bytes, state.QuotaBytes)
}

func (s *Service) configureNodeStorage(ctx context.Context, r Record, scope map[string]any, revision uint64, bytes *int64) (storageNodeStatus, error) {
	p := storageTarget(r, scope)
	p["revision"], p["quotaBytes"] = strconv.FormatUint(revision, 10), nil
	if bytes != nil {
		p["quotaBytes"] = strconv.FormatInt(*bytes, 10)
	}
	v, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, storageConfigureAction, operationID(), p)
	if err != nil {
		return storageNodeStatus{}, err
	}
	state, err := decodeStorageStatus(r, v)
	if err == nil && (state.Revision != revision || !state.confirms(scope, bytes)) {
		err = errors.New("节点未确认本次配额修订，将按原实例与修订核对")
	}
	return state, err
}

func (s *Service) storageScope(ctx context.Context, r Record, p instancewire.Snapshot, generation, os string) (map[string]any, error) {
	if p.ID != r.RemoteID || !fileWorkDirMatches(r, os, p.Config) {
		return nil, fileConflict("节点保存的工作目录与面板不符，暂不统计")
	}
	v, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.resolveDirectory", operationID(), map[string]any{"path": r.WorkDir, "view": "host"})
	if err != nil {
		return nil, err
	}
	d, err := catalogBound(r.NodeID, os, generation, r.WorkDir, "host", v, false)
	if err != nil {
		return nil, err
	}
	proof, _ := d.Binding["proof"].(map[string]any)
	previous := r.FileWorkProof
	if previous == nil {
		for i := len(r.Directories) - 1; i >= 0; i-- {
			old := r.Directories[i]
			if old.Binding != nil && catalogPathKey(os, old.Path) == catalogPathKey(os, r.WorkDir) {
				previous, _ = old.Binding["proof"].(map[string]any)
				break
			}
		}
	}
	file := catalogString(d.Binding, "filePath")
	if catalogString(proof, "birth") == "" || previous != nil && !reflect.DeepEqual(previous, proof) || os == "linux" && file == "/" || os == "windows" && instancewire.DirectoryParent(file) == "" {
		return nil, fileConflict("目录对象、文件授权或统计范围未核实，请重新核对实例工作目录")
	}
	return d.Binding, nil
}

func (s *Service) runStorage(ctx context.Context) {
	if s.wire == nil {
		return
	}
	timer := time.NewTimer(0)
	defer timer.Stop()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		active, err := s.reconcileStorage(ctx)
		s.lifecycleDiagnosticIf(ctx, "核对实例磁盘配额失败", err)
		delay := storageIdleInterval
		if active {
			delay = storageScanInterval
		}
		timer.Reset(delay)
	}
}

type storageDue struct {
	r  Record
	st storageState
}

func (s *Service) reconcileStorage(ctx context.Context) (bool, error) {
	rows, err := s.all(ctx)
	if err != nil {
		return false, err
	}
	now := s.now()
	nodes := make(map[string][]storageDue)
	for _, r := range rows {
		if r.RemoteID == "" || r.WorkDir == "" || r.Deleting {
			continue
		}
		st, err := s.loadStorage(ctx, r.ID)
		if err != nil {
			return false, err
		}
		nodes[r.NodeID] = append(nodes[r.NodeID], storageDue{r, st})
	}
	workers := make(chan struct{}, 4)
	var group sync.WaitGroup
	var fast atomic.Bool
loop:
	for node, targets := range nodes {
		due, soon := false, false
		for _, t := range targets {
			if !now.Before(t.st.NextCheck) || t.st.Available && !t.st.matches(t.r) || !storageEqual(t.st.QuotaMB, t.r.StorageQuotaMB) {
				due = true
				break
			}
			soon = soon || t.st.scanCheckSoon(now)
		}
		if !due {
			if soon {
				fast.Store(true)
			}
			continue
		}
		select {
		case <-ctx.Done():
			break loop
		case workers <- struct{}{}:
		}
		group.Go(func() {
			defer func() { <-workers }()
			if s.reconcileStorageNode(ctx, node, targets, now) {
				fast.Store(true)
			}
		})
	}
	group.Wait()
	return fast.Load(), nil
}

func (st storageState) scanCheckSoon(now time.Time) bool {
	return st.ScanTask != "" && !st.NextCheck.After(now.Add(storageScanInterval))
}

func (s *Service) reconcileStorageNode(ctx context.Context, node string, targets []storageDue, now time.Time) (fast bool) {
	call, done := context.WithTimeout(ctx, 5*time.Second)
	c, err := s.wire.Capabilities(call, node)
	if err == nil && (!c.InventoryKnown() || c.ProviderMayBeLoading(instancewire.Files)) && !c.SupportsAction(instancewire.Files, storageCapabilitiesAction, false) {
		err = errors.New("未能核实节点文件插件清单")
	}
	var capability storageNodeCapability
	if err == nil && c.SupportsAction(instancewire.Files, storageCapabilitiesAction, false) {
		capability, err = s.storageCapability(call, node)
	}
	done()
	if err != nil {
		return false
	}
	sort.SliceStable(targets, func(i, j int) bool {
		a, b := targets[i], targets[j]
		if (a.st.ScanRequest != "") != (b.st.ScanRequest != "") {
			return a.st.ScanRequest != ""
		}
		if a.st.ScanPending != b.st.ScanPending {
			return a.st.ScanPending
		}
		return a.st.NextCheck.Before(b.st.NextCheck)
	})
	occupied := false
	for _, t := range targets {
		occupied = occupied || t.st.ScanRequest != ""
	}
	controls := map[string]bool{}
	for _, t := range targets {
		if ctx.Err() != nil {
			return false
		}
		if now.Before(t.st.NextCheck) && (!t.st.Available || t.st.matches(t.r)) && storageEqual(t.st.QuotaMB, t.r.StorageQuotaMB) {
			fast = fast || t.st.scanCheckSoon(now)
			continue
		}
		call, done := context.WithTimeout(ctx, 6*time.Second)
		provider := t.r.Provider
		canEnforce, ok := controls[provider]
		if !ok && capability.Enabled {
			available, err := s.storageControl(call, node, provider)
			if err == nil {
				canEnforce = available
				controls[provider] = canEnforce
			}
		}
		started, err := s.reconcileStorageInstance(call, t.r.ID, c.OS, capability, canEnforce, !occupied)
		done()
		occupied = occupied || started
		fast = fast || started && err == nil
		s.lifecycleDiagnosticIf(ctx, "核对单个实例磁盘配额失败", err)
	}
	return fast
}

func (s *Service) reconcileStorageInstance(ctx context.Context, id, os string, cap storageNodeCapability, canEnforce, mayScan bool) (bool, error) {
	defer s.lock(id)()
	r, err := s.load(ctx, id)
	if err != nil || r.Deleting || r.RemoteID == "" || r.WorkDir == "" {
		return false, err
	}
	st, err := s.loadStorage(ctx, id)
	if err != nil {
		return false, err
	}
	wasLocked := st.Known && (st.Available && st.Locked || st.SafetyHold) && st.OverQuota
	st.Known = true
	st.NextCheck = s.now().Add(15 * time.Second)
	if !cap.Enabled {
		// 直接移除或回退 Worker 不等于已清除节点运行方可读取的策略。
		st.SafetyHold = !cap.DisabledVerified && (st.SafetyHold || st.Revision != 0 && st.QuotaMB != nil || st.IssuedLimited)
		st.Available, st.CanEnforce, st.Synced, st.Locked, st.TrustSample = false, false, false, false, false
		st.OverQuota = wasLocked && st.SafetyHold
		st.WorkDir, st.QuotaMB = r.WorkDir, r.StorageQuotaMB
		st.UsedBytes, st.SampledAt = nil, nil
		st.ScanPending = false
		st.LastFullScan = nil
		st.RetryScanAt = time.Time{}
		st.NextCheck = s.now().Add(time.Minute)
		return false, s.commitStorage(ctx, r, st, wasLocked)
	}
	st.Available, st.CanEnforce = true, canEnforce
	if r.StorageQuotaMB != nil || st.ScanRequest != "" || st.ScanPending || !st.matches(r) || st.SampledAt == nil {
		st.NextCheck = s.now().Add(storageIdleInterval)
	}
	if st.ScanRequest != "" {
		err := s.pollStorageScan(ctx, r, &st)
		if err == nil && st.ScanRequest != "" && st.ScanTask != "" {
			st.NextCheck = s.now().Add(storageScanInterval)
		}
		// 原分片已确认为终态，只有仍属同一目录与策略的扫描才沿原节点游标续片。
		if err == nil && st.ScanRequest == "" && st.ScanPending && st.matches(r) &&
			catalogString(st.Scope, "generation") == cap.Generation && !s.now().Before(st.RetryScanAt) {
			return s.submitStorageScan(ctx, r, instancewire.Snapshot{}, &st)
		}
		return st.ScanRequest != "", errors.Join(err, s.commitStorage(ctx, r, st, wasLocked))
	}
	p, err := s.freshInstance(ctx, r)
	if err != nil {
		return false, errors.Join(err, s.storageReadFailed(ctx, r, st, wasLocked))
	}
	scope, err := s.storageScope(ctx, r, p, cap.Generation, os)
	if err != nil {
		return false, errors.Join(err, s.storageReadFailed(ctx, r, st, wasLocked))
	}
	node, err := s.readNodeStorage(ctx, r, scope)
	if err != nil {
		return false, errors.Join(err, s.storageReadFailed(ctx, r, st, wasLocked))
	}
	desired := storageBytes(r.StorageQuotaMB)
	if desired != nil && !canEnforce && node.QuotaBytes == nil {
		// 旧运行方仍可展示统计，不能把未执行的配额标记为已同步。
		desired = nil
	}
	if !node.confirms(scope, desired) {
		last := max(node.Revision, st.IssuedRevision)
		if last == math.MaxUint64 {
			return false, errors.New("节点磁盘配额修订已达到上限")
		}
		st.IssuedRevision, st.IssuedScope, st.IssuedLimited, st.Synced = last+1, scope, desired != nil, false
		if err := s.saveStorage(ctx, r.ID, st); err != nil {
			return false, err
		}
		node, err = s.configureNodeStorage(ctx, r, scope, st.IssuedRevision, desired)
		if err != nil {
			return false, errors.Join(err, s.storageReadFailed(ctx, r, st, wasLocked))
		}
	}
	st.readNode(r, node)
	if st.OverQuota && !wasLocked {
		st.LockEpoch++
	}
	if err := s.commitStorage(ctx, r, st, wasLocked); err != nil {
		return false, err
	}
	beforeStopID, beforeStopStatus := st.StopOperationID, st.StopStatus
	if err := s.syncStorageStop(ctx, r, p, &st); err != nil {
		return false, err
	}
	if st.StopOperationID != beforeStopID || st.StopStatus != beforeStopStatus {
		if err := s.saveStorage(ctx, r.ID, st); err != nil {
			return false, err
		}
	}
	if !mayScan || !st.shouldScan(s.now(), cap.Interval, p) {
		return false, nil
	}
	return s.submitStorageScan(ctx, r, p, &st)
}

func (s *Service) storageReadFailed(ctx context.Context, r Record, st storageState, wasLocked bool) error {
	st.ScanStatus, st.Synced, st.TrustSample = "failed", false, false
	if !st.sameDirectory(r) {
		st.WorkDir = r.WorkDir
		st.UsedBytes, st.SampledAt = nil, nil
	}
	return s.commitStorage(ctx, r, st, wasLocked)
}

func (s *Service) commitStorage(ctx context.Context, r Record, st storageState, wasLocked bool) error {
	persist, done := operationPersist(ctx)
	defer done()
	if err := s.saveStorage(persist, r.ID, st); err != nil {
		return err
	}
	locked := (st.Available && st.Locked || st.SafetyHold) && st.OverQuota
	if wasLocked != locked {
		if locked {
			s.record(persist, Actor{}, "lockInstanceStorageQuota", "实例磁盘超额锁定：「"+r.Name+"」", r.ID, "succeeded")
		} else {
			s.record(persist, Actor{}, "unlockInstanceStorageQuota", "解除实例磁盘配额锁定：「"+r.Name+"」", r.ID, "succeeded")
		}
	}
	return nil
}

func (st *storageState) readNode(r Record, v storageNodeStatus) {
	newScope := !reflect.DeepEqual(st.Scope, v.Scope)
	st.Scope, st.Revision, st.WorkDir, st.QuotaMB = v.Scope, v.Revision, r.WorkDir, r.StorageQuotaMB
	if v.Revision >= st.IssuedRevision {
		st.IssuedRevision, st.IssuedScope, st.IssuedLimited = v.Revision, v.Scope, v.QuotaBytes != nil
	}
	st.Synced = storageEqual(v.QuotaBytes, storageBytes(r.StorageQuotaMB))
	st.SafetyHold = false
	st.ScanPending = v.ScanPending
	st.TrustSample = v.ScanStatus == "ready"
	if v.UsedBytes != nil || newScope {
		st.UsedBytes, st.SampledAt = v.UsedBytes, v.SampledAt
	}
	if newScope {
		st.LastFullScan = nil
		st.RetryScanAt = time.Time{}
		st.ScannedRunID, st.ScannedRunning = "", false
	}
	st.ScanStatus = "pending"
	switch {
	case v.ScanPending:
		st.ScanStatus = "scanning"
	case v.ScanStatus == "ready":
		st.ScanStatus = "current"
	case v.ScanStatus == "stale" || st.UsedBytes != nil:
		st.ScanStatus = "stale"
	}
	if st.TrustSample {
		st.OverQuota = v.QuotaBytes != nil && *v.UsedBytes > uint64(*v.QuotaBytes)
	} else if v.QuotaBytes == nil || !v.Locked {
		st.OverQuota = false
	}
	st.Locked = v.Locked || st.OverQuota
}

func (st storageState) shouldScan(now time.Time, interval time.Duration, p instancewire.Snapshot) bool {
	if now.Before(st.RetryScanAt) {
		return false
	}
	if st.ScanPending || st.ScanStatus != "current" || st.SampledAt == nil || st.DirtySequence != st.ScannedDirtySequence {
		return true
	}
	running := p.State == "running" || p.State == "stopping"
	changed := p.RunID != "" && (p.RunID != st.ScannedRunID || running != st.ScannedRunning)
	return changed || running && (st.LastFullScan == nil || !now.Before(st.LastFullScan.Add(interval)))
}

func (s *Service) submitStorageScan(ctx context.Context, r Record, p instancewire.Snapshot, st *storageState) (bool, error) {
	st.ScanRequest, st.ScanRequestedAt = operationID(), s.now()
	if !st.ScanPending {
		st.ScanRunID, st.ScanRunning = p.RunID, p.State == "running" || p.State == "stopping"
		st.ScanDirtySequence = st.DirtySequence
	}
	st.ScanStatus = "scanning"
	st.NextCheck = s.now().Add(storageIdleInterval)
	if err := s.saveStorage(ctx, r.ID, *st); err != nil {
		return false, err
	}
	in := storageTarget(r, st.Scope)
	in["revision"] = strconv.FormatUint(st.Revision, 10)
	task, err := s.wire.Submit(ctx, r.NodeID, instancewire.Files, storageScanSubmit, st.ScanRequest, in)
	if err == nil {
		st.ScanTask = task
		st.NextCheck = s.now().Add(storageScanInterval)
	} else if instancewire.NotDispatched(err) || status.Code(err) == codes.InvalidArgument || status.Code(err) == codes.FailedPrecondition || status.Code(err) == codes.ResourceExhausted {
		st.failScan(s.now())
	}
	persist, done := operationPersist(ctx)
	defer done()
	return st.ScanRequest != "", errors.Join(err, s.saveStorage(persist, r.ID, *st))
}

func (st *storageState) failScan(now time.Time) {
	st.ScanRequest, st.ScanTask, st.ScanStatus = "", "", "failed"
	st.RetryScanAt = now.Add(time.Minute)
}

func (s *Service) pollStorageScan(ctx context.Context, r Record, st *storageState) error {
	result, err := s.wire.Task(ctx, r.NodeID, instancewire.Files, storageScanAction, st.ScanRequest, st.ScanTask)
	if err != nil {
		// 只接受原节点已确认的原号缺失，留出原提交窗口；不重放原扫描请求。
		if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) && !s.now().Before(st.ScanRequestedAt.Add(time.Minute)) {
			st.failScan(s.now())
		}
		return err
	}
	if result.State == "running" {
		st.ScanTask = result.TaskID
		return nil
	}
	if result.State != "succeeded" {
		if result.State == "failed" || result.TerminalUnknown {
			st.failScan(s.now())
		}
		return nil
	}
	v, err := decodeStorageStatus(r, result.Result)
	if err != nil || v.Revision != st.Revision || !reflect.DeepEqual(st.Scope, v.Scope) {
		st.failScan(s.now())
		return errors.Join(err, errors.New("原扫描结果与当前磁盘配额修订已不同"))
	}
	st.ScanRequest, st.ScanTask, st.ScanPending = "", "", v.ScanPending
	if !v.ScanPending {
		st.ScannedRunID, st.ScannedRunning = st.ScanRunID, st.ScanRunning
		if v.ScanStatus == "ready" {
			st.LastFullScan = v.SampledAt
			st.ScannedDirtySequence = st.ScanDirtySequence
		}
	}
	// 任务回执可能早于其它写入或调额；样本与停机判断使用下一次节点实时状态。
	st.NextCheck = time.Time{}
	return nil
}

func (s *Service) syncStorageStop(ctx context.Context, r Record, p instancewire.Snapshot, st *storageState) error {
	if st.StopOperationID != "" {
		op, err := s.readOperation(ctx, st.StopOperationID)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
		if err == nil {
			st.StopStatus = storageStopStatus(op)
			if opLive(op.Status) || op.RunID == p.RunID && op.StorageRevision == st.Revision && op.StorageLockEpoch == st.LockEpoch {
				return nil
			}
		}
	}
	if !st.Synced || !st.OverQuota || !st.TrustSample || st.DirtySequence != st.ScannedDirtySequence {
		return nil
	}
	if stoppedState(p.State) {
		if st.StopOperationID == "" {
			st.StopStatus = ""
		}
		return nil
	}
	if p.State != "running" || p.RunID == "" {
		st.StopStatus = "pending"
		return nil
	}
	ops, err := s.operations(ctx, r.ID, false)
	if err != nil {
		return err
	}
	for _, op := range ops {
		if op.Action == storageStopAction && op.RunID == p.RunID && op.StorageRevision == st.Revision && op.StorageLockEpoch == st.LockEpoch {
			st.StopOperationID, st.StopStatus = op.ID, storageStopStatus(op)
			return nil
		}
	}
	if err := s.ensureInstanceIdle(ctx, r.ID); err != nil {
		st.StopStatus = "pending"
		if errors.Is(err, ErrConflict) {
			return nil
		}
		return err
	}
	op := s.newOperation(Actor{}, r, storageStopAction, true)
	op.StorageRevision, op.StorageLockEpoch = st.Revision, st.LockEpoch
	op.Message = "实例磁盘配额已超额，等待对原运行代次正常停机"
	bindPower(&op, r, p)
	addStep(&op, stopAction(r.Provider), "")
	if err := s.enqueueOperation(ctx, &op); err != nil {
		return err
	}
	st.StopOperationID, st.StopStatus = op.ID, "pending"
	return nil
}

func storageStopStatus(op operationRecord) string {
	switch op.Status {
	case opPending:
		return "pending"
	case opRunning:
		return "stopping"
	case opCompleted:
		return "stopped"
	case opFailed:
		return "failed"
	default:
		return "unknown"
	}
}

func (s *Service) verifyStorageStop(ctx context.Context, r Record, op operationRecord) error {
	st, err := s.loadStorage(ctx, r.ID)
	if err != nil {
		return err
	}
	if !st.Available || !st.OverQuota || !st.matches(r) || st.Revision != op.StorageRevision || st.LockEpoch != op.StorageLockEpoch {
		return fileConflict("磁盘配额或目录已变化，未派发原自动停机")
	}
	v, err := s.readNodeStorage(ctx, r, st.Scope)
	if err != nil {
		return err
	}
	if v.Revision != op.StorageRevision || !v.confirms(st.Scope, storageBytes(r.StorageQuotaMB)) || v.QuotaBytes == nil {
		return fmt.Errorf("%w：节点未再确认原磁盘超额，未派发原自动停机", ErrConflict)
	}
	if v.ScanStatus != "ready" || v.UsedBytes == nil || st.DirtySequence != st.ScannedDirtySequence {
		return errors.New("需重新取得完整磁盘样本，不按旧值派发停机")
	}
	if *v.UsedBytes <= uint64(*v.QuotaBytes) {
		return fileConflict("磁盘使用量已回落，未派发原自动停机")
	}
	return nil
}

// Steam 等维护任务不是受作用域的文件发布；在已核实原任务后为原实例安排一次校核。
func (s *Service) markStorageReview(ctx context.Context, id, node, remote string) error {
	defer s.lock(id)()
	return s.markStorageReviewLocked(ctx, id, node, remote)
}

func (s *Service) markStorageReviewLocked(ctx context.Context, id, node, remote string) error {
	r, err := s.load(ctx, id)
	if errors.Is(err, ErrNotFound) || err == nil && (r.NodeID != node || r.RemoteID != remote || r.Deleting) {
		return nil
	}
	if err != nil {
		return err
	}
	st, err := s.loadStorage(ctx, id)
	if err != nil || !st.Available {
		return err
	}
	st.DirtySequence++
	st.NextCheck = time.Time{}
	return s.saveStorage(ctx, id, st)
}

// 只清除已核实原实例的配额记录；节点允许使用原绑定，不会接触被替换的目录。
func (s *Service) retireStorage(ctx context.Context, r Record) error {
	st, err := s.loadStorage(ctx, r.ID)
	if err != nil || !st.Available && !st.SafetyHold || st.Revision == 0 && st.IssuedRevision == 0 {
		return err
	}
	if st.ScanRequest != "" {
		if err := s.pollStorageScan(ctx, r, &st); err != nil && st.ScanRequest != "" {
			return err
		}
		if err := s.saveStorage(ctx, r.ID, st); err != nil {
			return err
		}
		if st.ScanRequest != "" {
			return fileConflict("等待原磁盘扫描分片完成，再核对删除")
		}
	}
	last := max(st.Revision, st.IssuedRevision)
	if last == math.MaxUint64 {
		return errors.New("节点磁盘配额修订已达到上限，不能核实原删除")
	}
	scope := st.Scope
	if st.IssuedRevision > st.Revision {
		scope = st.IssuedScope
	}
	v, err := s.configureNodeStorage(ctx, r, scope, last+1, nil)
	if err != nil {
		return err
	}
	wasLocked := st.Locked && st.OverQuota
	st.readNode(r, v)
	st.Available = false
	return s.commitStorage(ctx, r, st, wasLocked)
}
