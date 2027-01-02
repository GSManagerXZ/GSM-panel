package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const storageBytesPerMB = 1_000_000

// StorageQuotaInput 区分未提供、显式清空和设置。创建摘要仍忽略旧客户端未提交的字段。
type StorageQuotaInput struct {
	Present bool
	MB      *int64
}

func (q StorageQuotaInput) IsZero() bool { return !q.Present }

func (q *StorageQuotaInput) UnmarshalJSON(raw []byte) error {
	var value *int64
	if err := json.Unmarshal(raw, &value); err != nil {
		return catalogInvalid("磁盘配额必须是整数 MB 或 null")
	}
	next := StorageQuotaInput{Present: true, MB: value}
	if err := next.validate(); err != nil {
		return err
	}
	*q = next
	return nil
}

func (q StorageQuotaInput) MarshalJSON() ([]byte, error) { return json.Marshal(q.MB) }

func (q StorageQuotaInput) validate() error {
	if q.MB != nil && (*q.MB < 1 || *q.MB > math.MaxInt64/storageBytesPerMB) {
		return catalogInvalid("磁盘配额须为 1 至 9223372036854 的整数 MB；不限额请清空")
	}
	return nil
}

func storageEqual(a, b *int64) bool {
	return a == b || a != nil && b != nil && *a == *b
}

type SetStorageQuotaInput struct {
	Version int64             `json:"version"`
	Quota   StorageQuotaInput `json:"storageQuotaMb"`
}

type StorageView struct {
	QuotaMB         *int64     `json:"quotaMb"`
	UsedBytes       *string    `json:"usedBytes,omitempty"`
	ScanStatus      string     `json:"scanStatus"`
	SampledAt       *time.Time `json:"sampledAt,omitempty"`
	Locked          bool       `json:"locked"`
	Reason          string     `json:"reason,omitempty"`
	StopStatus      string     `json:"stopStatus,omitempty"`
	StopOperationID string     `json:"stopOperationId,omitempty"`
	CanSetQuota     bool       `json:"canSetQuota"`
	SyncStatus      string     `json:"syncStatus"`
}

// storageState 单独保存节点事实及任务回执，扫描不影响实例编辑版本。
type storageState struct {
	Known                bool
	Available            bool
	SafetyHold           bool
	CanEnforce           bool
	WorkDir              string
	QuotaMB              *int64
	UsedBytes            *uint64
	ScanStatus           string
	SampledAt            *time.Time
	Synced               bool
	Locked               bool
	OverQuota            bool
	TrustSample          bool
	LockEpoch            uint64
	StopStatus           string
	StopOperationID      string
	Scope                map[string]any
	Revision             uint64
	IssuedRevision       uint64
	IssuedScope          map[string]any
	IssuedLimited        bool
	NextCheck            time.Time
	RetryScanAt          time.Time
	ScanPending          bool
	ScanRequest          string
	ScanTask             string
	ScanRequestedAt      time.Time
	ScanRunID            string
	ScanRunning          bool
	ScannedRunID         string
	ScannedRunning       bool
	LastFullScan         *time.Time
	DirtySequence        uint64
	ScanDirtySequence    uint64
	ScannedDirtySequence uint64
}

func (s *Service) loadStorage(ctx context.Context, id string) (storageState, error) {
	var st storageState
	b, err := s.db.InstanceStorage(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return st, nil
	}
	if err != nil {
		return st, err
	}
	err = json.Unmarshal(b, &st)
	return st, err
}

func (s *Service) saveStorage(ctx context.Context, id string, st storageState) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return s.db.SaveInstanceStorage(ctx, id, b)
}

func (st storageState) matches(r Record) bool {
	return st.sameDirectory(r) && storageEqual(st.QuotaMB, r.StorageQuotaMB)
}

func (st storageState) sameDirectory(r Record) bool {
	return st.WorkDir == r.WorkDir && (r.FileWorkProof == nil || st.Scope != nil && reflect.DeepEqual(st.Scope["proof"], r.FileWorkProof))
}

func (st storageState) view(r Record, admin, offline bool) *StorageView {
	if !st.Available {
		return nil
	}
	v := &StorageView{QuotaMB: r.StorageQuotaMB, ScanStatus: "pending", SyncStatus: "pending", CanSetQuota: admin && !offline && st.CanEnforce && !r.Deleting}
	if st.ScanStatus == "failed" && st.WorkDir == r.WorkDir {
		v.ScanStatus = "failed"
	}
	if st.sameDirectory(r) {
		if st.ScanStatus != "" {
			v.ScanStatus = st.ScanStatus
		}
		v.SampledAt = st.SampledAt
		if st.UsedBytes != nil {
			used := strconv.FormatUint(*st.UsedBytes, 10)
			v.UsedBytes = &used
		}
		if st.DirtySequence != st.ScannedDirtySequence && v.UsedBytes != nil && v.ScanStatus == "current" {
			v.ScanStatus = "stale"
		}
	}
	v.Locked, v.Reason = st.blocked(r)
	v.StopStatus, v.StopOperationID = st.StopStatus, st.StopOperationID
	if offline {
		v.SyncStatus = "unavailable"
		if v.UsedBytes != nil {
			v.ScanStatus = "stale"
		}
	} else if st.Synced && st.matches(r) {
		v.SyncStatus = "synced"
	}
	return v
}

func (st storageState) blocked(r Record) (bool, string) {
	if st.SafetyHold {
		return true, "节点配额组件不可用且未确认原限制已解除；请恢复文件插件并核对配额配置"
	}
	if st.Available && st.Locked && st.OverQuota {
		return true, "已超出实例磁盘配额；请删除文件或联系超级管理员调额"
	}
	if st.Available && st.Locked || r.StorageQuotaMB != nil && (!st.Known || !storageEqual(st.QuotaMB, r.StorageQuotaMB) || st.Available && (!st.Synced || !st.matches(r) || st.DirtySequence != st.ScannedDirtySequence)) {
		return true, "实例磁盘配额等待节点同步或用量核实；可查看、删除文件或调额"
	}
	return false, ""
}

func (s *Service) checkStorageWrite(ctx context.Context, r Record) error {
	st, err := s.loadStorage(ctx, r.ID)
	if err != nil {
		return err
	}
	if locked, reason := st.blocked(r); locked {
		return fmt.Errorf("%w：%s", ErrConflict, reason)
	}
	// 从已有作用域复核节点的实时账本，防止在下次后台刷新前派发新写入或启动。
	if st.Available && r.StorageQuotaMB != nil {
		v, err := s.readNodeStorage(ctx, r, st.Scope)
		if err != nil || !v.confirms(st.Scope, storageBytes(r.StorageQuotaMB)) || v.Revision != st.Revision || v.Locked || v.ScanStatus == "ready" && v.UsedBytes != nil && *v.UsedBytes > uint64(*v.QuotaBytes) {
			return fileConflict("节点未确认磁盘配额允许写入或启动；请刷新核对磁盘用量")
		}
	}
	return nil
}

func (s *Service) FileStorageAccess(ctx context.Context, actor Actor, id string) (bool, string, error) {
	if err := s.CheckAccess(ctx, actor, id); err != nil {
		return false, "", err
	}
	r, err := s.authorized(ctx, actor, id, false)
	if err != nil {
		return false, "", err
	}
	st, err := s.loadStorage(ctx, id)
	if err != nil {
		return false, "", err
	}
	locked, reason := s.refreshStorageProjection(ctx, r, st).blocked(r)
	return locked, reason, nil
}

// 详情和已打开的文件窗口可立即读取节点确认的增量；不推进任务或修改编辑版本。
func (s *Service) refreshStorageProjection(ctx context.Context, r Record, st storageState) storageState {
	if !st.Available || !st.matches(r) || st.Scope == nil {
		return st
	}
	call, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	v, err := s.readNodeStorage(call, r, st.Scope)
	if err == nil && v.Revision == st.Revision && v.confirms(st.Scope, storageBytes(r.StorageQuotaMB)) {
		st.readNode(r, v)
	} else if err != nil && r.StorageQuotaMB != nil {
		st.Synced = false
		if st.UsedBytes != nil {
			st.ScanStatus = "stale"
		}
	}
	return st
}

func (s *Service) SetStorageQuota(ctx context.Context, actor Actor, id string, in SetStorageQuotaInput) (View, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, actor, id, true)
	if err != nil {
		return View{}, err
	}
	if !in.Quota.Present {
		return View{}, catalogInvalid("请提供 storageQuotaMb；不限额请发送 null")
	}
	if err := in.Quota.validate(); err != nil {
		return View{}, err
	}
	if r.Deleting || r.RemoteID == "" || r.Version != in.Version {
		return View{}, ErrConflict
	}
	st, err := s.loadStorage(ctx, id)
	if err != nil {
		return View{}, err
	}
	if !storageEqual(r.StorageQuotaMB, in.Quota.MB) {
		ops, err := s.operations(ctx, id, true)
		if err != nil {
			return View{}, err
		}
		for _, op := range ops {
			if op.Action == "edit" || op.Action == "create" {
				return View{}, fmt.Errorf("%w：原实例配置保存尚未核实，请先按原号查证", ErrConflict)
			}
		}
		if err := s.checkStorageQuotaTarget(ctx, r, r.Mode, in.Quota); err != nil {
			return View{}, err
		}
		if in.Quota.MB != nil {
			st.Available, st.CanEnforce = true, true
		}
		if err := actor.check(true); err != nil {
			return View{}, err
		}
		r.StorageQuotaMB = in.Quota.MB
		r.Version++
		if err := s.update(ctx, r); err != nil {
			return View{}, err
		}
		s.record(ctx, actor, "setInstanceStorageQuota", "修改实例磁盘配额：「"+r.Name+"」", r.ID, "succeeded")
		s.NotifyAccessChange()
	}
	v := s.catalogView(r, true, nil, instancewire.Caps{})
	v.Storage = st.view(r, true, false)
	return v, nil
}

func (s *Service) checkStorageQuotaTarget(ctx context.Context, r Record, mode string, q StorageQuotaInput) error {
	if !q.Present || q.MB == nil {
		return nil
	}
	if err := q.validate(); err != nil {
		return err
	}
	return s.requireStorageQuotaMode(ctx, r, mode)
}

const storageCapabilitiesAction = "file.storageQuota.capabilities"

type storageNodeCapability struct {
	Enabled          bool
	DisabledVerified bool
	Generation       string
	Interval         time.Duration
}

func (s *Service) storageCapability(ctx context.Context, node string) (storageNodeCapability, error) {
	var c storageNodeCapability
	v, err := s.wire.Call(ctx, node, instancewire.Files, storageCapabilitiesAction, operationID(), nil)
	if err != nil {
		if status.Code(err) == codes.Unimplemented {
			return c, nil
		}
		return c, err
	}
	if !instancewire.MatchesDirectoryNode(node, catalogString(v, "nodeId")) {
		return c, fileConflict("节点磁盘统计能力回执身份不符")
	}
	enabled, ok := v["storageQuotaEnabled"].(bool)
	minutes, valid := v["runningScanIntervalMinutes"].(float64)
	generation := catalogString(v, "generation")
	if !ok || !valid || minutes < 1 || minutes > 1440 || minutes != math.Trunc(minutes) || enabled && generation == "" {
		return c, fileConflict("节点磁盘统计配置回执无效")
	}
	return storageNodeCapability{Enabled: enabled && v["version"] == float64(1), DisabledVerified: !enabled, Generation: generation, Interval: time.Duration(minutes) * time.Minute}, nil
}

func (s *Service) storageControl(ctx context.Context, node, provider string) (bool, error) {
	v, err := s.wire.Call(ctx, node, provider, "instance.controlCapabilities", operationID(), nil)
	if status.Code(err) == codes.Unimplemented {
		return false, nil
	}
	return v["storageQuotaVersion"] == float64(1), err
}

func (s *Service) requireStorageQuotaMode(ctx context.Context, r Record, mode string) error {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if c, err := s.storageCapability(ctx, r.NodeID); err != nil || !c.Enabled {
		return fileConflict("目标节点未确认启用兼容的磁盘统计；请核对节点文件插件和配置")
	}
	if ok, err := s.storageControl(ctx, r.NodeID, catalogProvider(mode)); err != nil || !ok {
		return fileConflict("目标运行方式未确认支持磁盘配额启动限制；请更新对应运行插件并核对实际运行方")
	}
	return nil
}
