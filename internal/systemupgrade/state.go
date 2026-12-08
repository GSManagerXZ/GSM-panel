package systemupgrade

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	inspectionRetention = 2 * time.Hour
	maxInspections      = 100
)

type Inspection struct {
	ID        string
	OwnerID   int64
	TaskID    int64
	Status    string
	Progress  int
	Message   string
	Error     string
	CreatedAt time.Time
	UpdatedAt time.Time
	Result    *Result
}

type Manager struct {
	dir         string
	mu          sync.Mutex
	busy        bool
	retained    string
	latest      string
	inspections map[string]Inspection
}

func OpenManager(dir string) (*Manager, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("创建系统升级私有暂存目录失败：%w", err)
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("检查系统升级私有暂存目录失败：%w", err)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("系统升级私有暂存路径不是普通目录")
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, fmt.Errorf("设置系统升级私有暂存目录权限失败：%w", err)
	}
	manager := &Manager{dir: dir, inspections: make(map[string]Inspection)}
	if err := manager.removeAbandonedArchives(); err != nil {
		return nil, err
	}
	return manager, nil
}

func (m *Manager) removeAbandonedArchives() error {
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		return fmt.Errorf("读取系统升级暂存目录失败：%w", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		id := strings.TrimSuffix(strings.TrimPrefix(name, "inspection-"), ".archive")
		if !strings.HasPrefix(name, "inspection-") || !strings.HasSuffix(name, ".archive") || !validInspectionID(id) {
			continue
		}
		if err := os.Remove(filepath.Join(m.dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("清理上次中断的系统升级暂存文件失败：%w", err)
		}
	}
	return nil
}

func (m *Manager) Begin() (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now().UTC())
	if m.busy {
		return false, nil
	}
	if err := m.removeAbandonedArchives(); err != nil {
		return false, err
	}
	if item, ok := m.inspections[m.retained]; ok && item.Result != nil {
		result := *item.Result
		result.ApplyAvailable = false
		result.ApplyUnavailableReason = "候选归档已被后续上传替换，请重新上传后确认"
		item.Result = &result
		m.inspections[m.retained] = item
	}
	m.retained = ""
	m.latest = ""
	m.busy = true
	return true, nil
}

func (m *Manager) Release() {
	m.mu.Lock()
	m.busy = false
	m.mu.Unlock()
}

func (m *Manager) NewArchive() (string, *os.File, error) {
	for range 3 {
		var raw [16]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return "", nil, fmt.Errorf("生成系统升级预检编号失败：%w", err)
		}
		id := hex.EncodeToString(raw[:])
		file, err := os.OpenFile(m.archivePath(id), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
		if err == nil {
			return id, file, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", nil, fmt.Errorf("创建系统升级私有暂存文件失败：%w", err)
		}
	}
	return "", nil, errors.New("生成系统升级预检编号失败：随机编号冲突，请重试")
}

func (m *Manager) ArchivePath(id string) string {
	return m.archivePath(id)
}

func (m *Manager) Create(id string, ownerID int64) error {
	if !validInspectionID(id) || ownerID < 1 {
		return errors.New("创建系统升级预检失败：编号或操作者无效")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	m.pruneLocked(now)
	if _, exists := m.inspections[id]; exists {
		return errors.New("创建系统升级预检失败：预检编号冲突，请重试")
	}
	if len(m.inspections) >= maxInspections {
		return errors.New("系统升级分析结果暂存已满，请稍后重试")
	}
	m.inspections[id] = Inspection{ID: id, OwnerID: ownerID, Status: "queued", Message: "等待分析任务开始", CreatedAt: now, UpdatedAt: now}
	return nil
}

func (m *Manager) SetTaskID(id string, taskID int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.inspections[id]
	if !ok {
		return
	}
	item.TaskID = taskID
	item.UpdatedAt = time.Now().UTC()
	m.inspections[id] = item
}

func (m *Manager) SetRunning(id string) {
	m.update(id, func(item *Inspection) {
		item.Status = "running"
		item.Progress = 1
		item.Message = "正在检查离线包清单与载荷"
	})
}

func (m *Manager) SetProgress(id string, progress int, message string) {
	if progress < 1 || progress > 99 {
		return
	}
	m.update(id, func(item *Inspection) {
		if item.Status != "running" || progress < item.Progress {
			return
		}
		item.Progress = progress
		item.Message = message
	})
}

func (m *Manager) Finish(id, status, message, safeError string, result *Result) error {
	m.mu.Lock()
	var err error
	if status == "succeeded" && result != nil && result.ApplyAvailable {
		m.retained = id
	} else {
		err = os.Remove(m.archivePath(id))
	}
	item, ok := m.inspections[id]
	if ok {
		item.Status = status
		item.Message = message
		item.Error = safeError
		if status == "succeeded" {
			item.Progress = 100
			item.Result = result
			if result != nil {
				m.latest = id
			}
		}
		item.UpdatedAt = time.Now().UTC()
		m.inspections[id] = item
	}
	m.busy = false
	m.mu.Unlock()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除系统升级暂存文件失败：%w", err)
	}
	return nil
}

func (m *Manager) Remove(id string) {
	m.mu.Lock()
	delete(m.inspections, id)
	m.mu.Unlock()
}

func (m *Manager) Get(id string, ownerID int64) (Inspection, bool) {
	if !validInspectionID(id) || ownerID < 1 {
		return Inspection{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now().UTC())
	item, ok := m.inspections[id]
	if !ok || item.OwnerID != ownerID {
		return Inspection{}, false
	}
	return item, true
}

// WithNodeInspection keeps a new upload from invalidating the preview before a local batch commit.
func (m *Manager) WithNodeInspection(id string, ownerID int64, use func(Inspection) error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now().UTC())
	item, ok := m.inspections[id]
	if !ok || m.latest != id || item.OwnerID != ownerID || item.Status != "succeeded" || item.Result == nil {
		return os.ErrNotExist
	}
	return use(item)
}

// ClaimArchive keeps later uploads from deleting the archive while confirmation is in progress.
func (m *Manager) ClaimArchive(id string, ownerID int64) (Inspection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now().UTC())
	item, ok := m.inspections[id]
	if !ok || item.OwnerID != ownerID {
		return Inspection{}, os.ErrNotExist
	}
	if m.busy {
		return Inspection{}, ErrApplyBusy
	}
	if id != m.retained || item.Result == nil || !item.Result.ApplyAvailable {
		return Inspection{}, ErrApplyUnavailable
	}
	m.busy = true
	return item, nil
}

func (m *Manager) ConsumeArchive(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id != m.retained || !validInspectionID(id) {
		return os.ErrNotExist
	}
	item := m.inspections[id]
	result := *item.Result
	result.ApplyAvailable = false
	result.ApplyUnavailableReason = "该候选已提交，请查询原升级编号"
	item.Result = &result
	m.inspections[id] = item
	m.retained = ""
	if err := os.Remove(m.archivePath(id)); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (m *Manager) update(id string, apply func(*Inspection)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item, ok := m.inspections[id]
	if !ok {
		return
	}
	apply(&item)
	item.UpdatedAt = time.Now().UTC()
	m.inspections[id] = item
}

func (m *Manager) pruneLocked(now time.Time) {
	for id, item := range m.inspections {
		if id == m.retained {
			if m.busy || now.Sub(item.UpdatedAt) < inspectionRetention {
				continue
			}
			if err := os.Remove(m.archivePath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
				continue
			}
			m.retained = ""
		}
		if item.Status != "queued" && item.Status != "running" && now.Sub(item.UpdatedAt) >= inspectionRetention {
			delete(m.inspections, id)
		}
	}
	if len(m.inspections) < maxInspections {
		return
	}
	ids := make([]string, 0, len(m.inspections))
	for id, item := range m.inspections {
		if id == m.retained {
			continue
		}
		if item.Status != "queued" && item.Status != "running" {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool {
		return m.inspections[ids[i]].UpdatedAt.Before(m.inspections[ids[j]].UpdatedAt)
	})
	for _, id := range ids {
		if len(m.inspections) < maxInspections {
			break
		}
		delete(m.inspections, id)
	}
}

func (m *Manager) archivePath(id string) string {
	return filepath.Join(m.dir, "inspection-"+id+".archive")
}

func validInspectionID(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil && strings.ToLower(id) == id
}
