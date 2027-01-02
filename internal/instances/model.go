// Package instances 管理面板上的实例授权和调度；运行事实须向原节点核实。
package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/minecraftmarket"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

var (
	ErrNotFound  = errors.New("实例或操作不存在，或当前账号无权访问")
	ErrForbidden = errors.New("当前账号无权执行此实例操作")
	ErrConflict  = errors.New("实例状态已变化或操作尚未核实，请刷新核对")
	ErrInvalid   = errors.New("实例参数无效")
)

type Actor struct {
	User      store.User
	Recheck   func() error `json:"-"`
	IP        string       `json:"-"`
	SessionID string       `json:"-"`
	Scheduled bool         `json:"-"`
	ViaMCP    bool         `json:"-"` // 持久任务的原发起渠道，无需保存 API Key 标识。
}

func (a Actor) check(admin bool) error {
	if a.Recheck == nil || a.User.ID <= 0 {
		return store.ErrSessionNotFound
	}
	if err := a.Recheck(); err != nil {
		return err
	}
	if (a.User.Role != "admin" && a.User.Role != "user") || (admin && a.User.Role != "admin") {
		return ErrForbidden
	}
	return nil
}

type AssignmentInput struct {
	Version         int64      `json:"version"`
	MemberIDs       []int64    `json:"memberIds"`
	ExpiresAt       *time.Time `json:"expiresAt"`
	AutoDelete      bool       `json:"autoDelete"`
	DeleteAfterDays int        `json:"deleteAfterDays"`
}
type CreateInput struct {
	RequestID           string            `json:"requestId"`
	GamePresetID        string            `json:"gamePresetId,omitempty"`
	NodeID              string            `json:"nodeId"`
	Name                string            `json:"name"`
	Mode                string            `json:"mode"`
	WorkDir             string            `json:"workDir"`
	CreateDirectory     bool              `json:"createDirectory"`
	DirectoryView       string            `json:"directoryView,omitempty"`
	DirectoryGeneration string            `json:"directoryGeneration,omitempty"`
	Config              map[string]any    `json:"config"`
	Assignment          AssignmentInput   `json:"assignment"`
	StopInput           string            `json:"stopInput,omitempty"`
	StorageQuota        StorageQuotaInput `json:"storageQuotaMb,omitzero"`
}
type EditInput struct {
	Version             int64             `json:"version"`
	GamePresetID        *string           `json:"gamePresetId,omitempty"`
	Name                string            `json:"name"`
	WorkDir             string            `json:"workDir"`
	CreateDirectory     bool              `json:"createDirectory"`
	DirectoryView       string            `json:"directoryView,omitempty"`
	DirectoryGeneration string            `json:"directoryGeneration,omitempty"`
	Config              map[string]any    `json:"config"`
	Restart             bool              `json:"restart"`
	StopInput           *string           `json:"stopInput,omitempty"`
	PortChanges         []ports.Change    `json:"portChanges,omitempty"`
	StorageQuota        StorageQuotaInput `json:"storageQuotaMb,omitzero"`
}

type Directory struct {
	Path    string
	Owned   bool
	Binding map[string]any
}
type Record struct {
	MarketGameID                                                                                    string        `json:"marketGameId,omitempty"`
	MarketGameName                                                                                  string        `json:"marketGameName,omitempty"`
	SteamAccountID                                                                                  string        `json:"steamAccountId,omitempty"`
	SteamBranch                                                                                     string        `json:"steamBranch,omitempty"`
	SteamAppID                                                                                      string        `json:"steamAppId,omitempty"`
	SteamCatalogSHA256                                                                              string        `json:"steamCatalogSha256,omitempty"`
	SteamDirectory                                                                                  string        `json:"steamDirectory,omitempty"`
	SteamDirectoryLayout                                                                            string        `json:"steamDirectoryLayout,omitempty"`
	SteamPorts                                                                                      []market.Port `json:"steamPorts,omitempty"`
	ID, NodeID, NodeName, Provider, RemoteID, Name, Mode, WorkDir, StopInput, State, RunID, RunMode string
	GamePresetID                                                                                    string `json:"gamePresetId,omitempty"`
	MinecraftModVersion                                                                             string `json:"minecraftModVersion,omitempty"` // 手工或独立实例最近一次安装所选的 Minecraft 版本，只作默认预填。
	Version, Revision                                                                               int64
	ObservedAt, ExpiresAt                                                                           *time.Time
	MemberIDs                                                                                       []int64
	AutoDelete                                                                                      bool
	DeleteAfterDays                                                                                 int
	Directories                                                                                     []Directory
	FileWorkProof                                                                                   map[string]any `json:",omitempty"`
	StorageQuotaMB                                                                                  *int64         `json:"storageQuotaMb,omitempty"`
	Ports                                                                                           *ports.Saved   `json:",omitempty"`
	Terminal, Resources, Deleting, External                                                         bool
}

type Gateway interface {
	Capabilities(context.Context, string) (instancewire.Caps, error)
	List(context.Context, string, string) ([]instancewire.Snapshot, error)
	Get(context.Context, string, string, string) (instancewire.Snapshot, error)
	Call(context.Context, string, string, string, string, map[string]any) (map[string]any, error)
	Submit(context.Context, string, string, string, string, map[string]any) (string, error)
	Task(context.Context, string, string, string, string, string) (instancewire.TaskResult, error)
	CancelTask(context.Context, string, string, string, string, string) (instancewire.TaskResult, error)
	Directories(context.Context, string, string, string) (any, error)
}

type keyLock struct {
	mu   sync.Mutex
	refs int
}
type Service struct {
	db      *store.Store
	wire    Gateway
	history *audit.Store
	logger  *slog.Logger
	now     func() time.Time
	lockMu  sync.Mutex
	locks   map[string]*keyLock
	// cloneReqMu/cloneReqs 是与实例锁表完全隔离的克隆请求锁表：键空间只有请求编号，
	// 任何源实例 ID 字符串都不可能与之碰撞成同一把锁，杜绝同 goroutine
	// 先取请求锁再取同键实例锁的永久自锁（Clone 与 Operation 共用同一请求锁）。
	cloneReqMu              sync.Mutex
	cloneReqs               map[string]*keyLock
	changesMu               sync.Mutex
	signal                  chan struct{}
	deleteMu                sync.Mutex
	deletePreviews          map[string]deleteConfirmation
	deleteBatchPreviews     map[string]deleteBatchConfirmation
	templatePreviews        map[string]templateConfirmation
	fileProxyTickets        sync.Map // Panel 操作编号 → *fileProxyTicket，只保存未消费的短期票据
	fileProxyUploads        sync.Map // 批次及节点登记 → 同批非空上传的短期连接池
	scheduleStartedAt       time.Time
	scheduleMu              sync.Mutex
	scheduleWorkers         map[string]struct{}
	scheduleStopping        bool
	scheduleWG              sync.WaitGroup
	steamManifest           steamManifestState
	steamBranchFast         *fastBranches
	steamBranchMu           sync.Mutex
	steamBranchCache        map[string]steamBranchCacheEntry
	steamBranchCachePruned  time.Time
	steamBranchFlights      map[string]*steamBranchFlight
	steamBranchNodeSem      map[string]chan struct{}
	steamBranchPending      map[string]steamBranchPendingReconcile
	steamBranchTimeout      time.Duration
	steamBranchRemoteWindow time.Duration
	steamBranchCancel       time.Duration
	steamBranchPoll         time.Duration
	steamBranchCleanupWG    sync.WaitGroup
	minecraftMarket         minecraftModMarket
}

func New(db *store.Store, wire Gateway, history *audit.Store, logger *slog.Logger) *Service {
	return &Service{db: db, wire: wire, history: history, logger: logger, now: time.Now, minecraftMarket: minecraftmarket.New("")}
}

func (s *Service) ConfigureMinecraftMarket(curseForgeKey string) {
	s.minecraftMarket = minecraftmarket.New(curseForgeKey)
}

// lockInstancesAscending 按编号字典序升序依次锁定给定实例并返回成对解锁函数。
// 所有需要同时持有多个实例锁的路径（克隆事件同步、批量删除预览与确认）都必须经由它，
// 与 delete_batch.go 的排序加锁保持同一顺序，彻底消除 AB-BA 死锁。
func (s *Service) lockInstancesAscending(ids ...string) func() {
	sorted := slices.Clone(ids)
	slices.Sort(sorted)
	unlocks := make([]func(), 0, len(sorted))
	for _, id := range sorted {
		unlocks = append(unlocks, s.lock(id))
	}
	return func() {
		// 逆序解锁，保持与加锁对称的持有区间。
		for i := len(unlocks) - 1; i >= 0; i-- {
			unlocks[i]()
		}
	}
}

func (s *Service) lock(key string) func() {
	s.lockMu.Lock()
	if s.locks == nil {
		s.locks = make(map[string]*keyLock)
	}
	l := s.locks[key]
	if l == nil {
		l = &keyLock{}
		s.locks[key] = l
	}
	l.refs++
	s.lockMu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		s.lockMu.Lock()
		l.refs--
		if l.refs == 0 {
			delete(s.locks, key)
		}
		s.lockMu.Unlock()
	}
}

// cloneReqLock 取克隆请求锁；与 s.lock 的实例锁表完全隔离，键就是请求编号本身。
// 源实例 ID 无论取什么字符串（含恰好等于「clone:+请求号」）都不会落进这张表，
// 因此 Clone 先取请求锁、后取源实例锁绝不发生同键自锁；原号查证（Operation）
// 用同一张表按同一请求号加锁，规划未入库时提前 GET 仍会等待而不是 404。
func (s *Service) cloneReqLock(requestID string) func() {
	s.cloneReqMu.Lock()
	if s.cloneReqs == nil {
		s.cloneReqs = make(map[string]*keyLock)
	}
	l := s.cloneReqs[requestID]
	if l == nil {
		l = &keyLock{}
		s.cloneReqs[requestID] = l
	}
	l.refs++
	s.cloneReqMu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		s.cloneReqMu.Lock()
		l.refs--
		if l.refs == 0 {
			delete(s.cloneReqs, requestID)
		}
		s.cloneReqMu.Unlock()
	}
}
func (s *Service) Changes() <-chan struct{} {
	s.changesMu.Lock()
	defer s.changesMu.Unlock()
	if s.signal == nil {
		s.signal = make(chan struct{})
	}
	return s.signal
}
func (s *Service) changed() { s.NotifyAccessChange() }
func (s *Service) NotifyAccessChange() {
	if s == nil {
		return
	}
	s.changesMu.Lock()
	defer s.changesMu.Unlock()
	if s.signal != nil {
		close(s.signal)
		s.signal = nil
	}
}

func decodeRecord(b []byte, err error) (r Record, e error) {
	if errors.Is(err, sql.ErrNoRows) {
		return r, ErrNotFound
	}
	if err != nil {
		return r, err
	}
	err = json.Unmarshal(b, &r)
	return r, err
}
func (s *Service) load(ctx context.Context, id string) (Record, error) {
	return decodeRecord(s.db.Instance(ctx, id))
}
func (s *Service) lookup(ctx context.Context, node, provider, remote string) (Record, error) {
	return decodeRecord(s.db.LookupInstance(ctx, node, provider, remote))
}
func (s *Service) all(ctx context.Context) ([]Record, error) {
	rows, err := s.db.Instances(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Record, 0, len(rows))
	for _, b := range rows {
		r, e := decodeRecord(b, nil)
		if e != nil {
			return nil, e
		}
		out = append(out, r)
	}
	return out, nil
}
func (s *Service) put(ctx context.Context, r Record) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return s.db.SaveInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, b)
}
func (s *Service) update(ctx context.Context, r Record) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if err = s.db.UpdateInstance(ctx, r.ID, r.NodeID, r.Provider, r.RemoteID, b); errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}
func (s *Service) getBase(ctx context.Context, node string) (string, error) {
	return s.db.InstanceBase(ctx, node)
}
func (s *Service) setBase(ctx context.Context, node, path string) error {
	return s.db.SetInstanceBase(ctx, node, path)
}
func ordinaryInstanceAccess(r Record, uid int64, now time.Time) bool {
	return r.RemoteID != "" && !r.Deleting && slices.Contains(r.MemberIDs, uid) && (r.ExpiresAt == nil || now.Before(*r.ExpiresAt))
}

func (s *Service) authorized(ctx context.Context, a Actor, id string, admin bool) (Record, error) {
	if err := a.check(admin); err != nil {
		return Record{}, err
	}
	r, err := s.load(ctx, id)
	if err != nil {
		return Record{}, err
	}
	if a.User.Role != "admin" && !ordinaryInstanceAccess(r, a.User.ID, s.now()) {
		return Record{}, ErrNotFound
	}
	return r, nil
}
func (s *Service) record(ctx context.Context, a Actor, code, label, target, outcome string) {
	if s.history == nil {
		return
	}
	transport := "rest"
	if a.Scheduled {
		transport = "scheduler"
	} else if a.User.ID == 0 {
		transport = "scheduler"
		a.User.Username = "系统调度"
	} else if code == "useInstanceTerminal" {
		transport = "ws"
	} else if a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID) {
		transport = "mcp"
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	err := s.history.Record(ctx, audit.Entry{OccurredAt: s.now().UTC(), Transport: transport, UserID: a.User.ID, Username: a.User.Username, RequesterIP: a.IP, Operation: code, OperationLabel: label, TargetID: target, Outcome: outcome})
	if err != nil && s.logger != nil {
		s.logger.Error("保存实例操作审计失败", "operation", code, "error", err)
	}
}
