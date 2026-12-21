// Package environments 管理面板对节点环境的授权、原任务对账和展示，不执行宿主操作。
package environments

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

var (
	ErrInvalid                      = errors.New("环境管理参数无效")
	ErrUnavailable                  = errors.New("节点环境当前不可用")
	ErrOperationNotFound            = errors.New("未找到本账号在该节点当前登记下的原 JDK 安装操作")
	ErrEnvironmentOperationNotFound = errors.New("未找到本账号在该节点当前登记下的原环境操作")
)

type publicError struct {
	cause   error
	message string
}

func (e publicError) Error() string { return e.message }
func (e publicError) Unwrap() error { return e.cause }
func invalid(text string) error     { return publicError{ErrInvalid, text} }
func unavailable(text string) error { return publicError{ErrUnavailable, text} }

type Service struct {
	db     *store.Store
	wire   *instancewire.Service
	key    starKey
	audit  *audit.Store
	logger *slog.Logger
}

func New(db *store.Store, wire *instancewire.Service, history *audit.Store, logger *slog.Logger, dataDir string) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{db: db, wire: wire, key: starKey{dir: filepath.Join(dataDir, "credentials")}, audit: history, logger: logger}
}

type Operation struct {
	ID              string `json:"operationId"`
	NodeID          string `json:"nodeId"`
	Kind            string `json:"kind"`
	Action          string `json:"action,omitempty"`
	Target          string `json:"target"`
	TargetLabel     string `json:"targetLabel,omitempty"`
	Phase           string `json:"phase"`
	Message         string `json:"message,omitempty"`
	Error           string `json:"error,omitempty"`
	Bytes           string `json:"bytes,omitempty"`
	TotalBytes      string `json:"totalBytes,omitempty"`
	DownloadChannel string `json:"downloadChannel,omitempty"`
	FallbackReason  string `json:"fallbackReason,omitempty"`
	TaskID          string `json:"taskId,omitempty"`
}

type operation struct {
	Operation
	NodeName, Username, IP, Platform, Engine, Mode, ImageID string
	ExpectedImageID                                         string `json:",omitempty"`
	ViaMCP                                                  bool   `json:",omitempty"`
	JDK                                                     Target
	Digests                                                 []string `json:",omitempty"`
	ChallengeTried                                          bool     `json:",omitempty"`
	StartedAt                                               time.Time
	VerifyUntil                                             *time.Time `json:",omitempty"`
}

func readOperation(r store.EnvironmentOperation) (op operation, err error) {
	err = json.Unmarshal(r.Data, &op)
	return
}

func (op operation) action() (plugin, action string) {
	if op.Kind == steamcmdKind {
		return instancewire.Steam, instancewire.SteamcmdInstallSubmit
	}
	if op.Kind == "java" {
		if op.Action == "remove" {
			return instancewire.Java, "java.uninstall"
		}
		return instancewire.Java, "java.install"
	}
	if op.Action == "remove" {
		return instancewire.Docker, "image.remove"
	}
	return instancewire.Docker, "image.pull"
}

func (s *Service) InstallJava(ctx context.Context, actor store.User, ip, node, id string, target Target, viaMCP bool, recheck func() error) (Operation, error) {
	if !target.valid() {
		return Operation{}, invalid("请选择有效的 JDK 发行源、主版本和通道")
	}
	return s.operate(ctx, actor, ip, node, id, operation{Operation: Operation{Kind: "java", Target: target.label()}, JDK: target, ViaMCP: viaMCP}, recheck)
}

func (s *Service) InstallSteamcmd(ctx context.Context, actor store.User, ip, node, id string, viaMCP bool, recheck func() error) (Operation, error) {
	return s.operate(ctx, actor, ip, node, id, operation{Operation: Operation{Kind: steamcmdKind, Target: steamcmdKind, TargetLabel: "SteamCMD"}, ViaMCP: viaMCP}, recheck)
}

// OperationStatus 只读返回原发起超级管理在该节点当前登记下的持久回执，不探测节点。
func (s *Service) OperationStatus(ctx context.Context, actor store.User, node, id string) (Operation, error) {
	if actor.Role != "admin" {
		return Operation{}, store.ErrSessionNotFound
	}
	if !isUUID(id) {
		return Operation{}, ErrEnvironmentOperationNotFound
	}
	row, err := s.db.OwnedCurrentEnvironmentOperation(ctx, node, id, actor.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return Operation{}, ErrEnvironmentOperationNotFound
	}
	if err != nil {
		return Operation{}, err
	}
	op, err := readOperation(row)
	if err != nil {
		return Operation{}, err
	}
	return op.Operation, nil
}

func (s *Service) JavaInstallStatus(ctx context.Context, actor store.User, node, id string) (Operation, error) {
	op, err := s.OperationStatus(ctx, actor, node, id)
	if errors.Is(err, ErrEnvironmentOperationNotFound) {
		return Operation{}, ErrOperationNotFound
	}
	if err != nil {
		return Operation{}, err
	}
	if op.Kind != "java" || op.Action != "" {
		return Operation{}, ErrOperationNotFound
	}
	return op, nil
}

func (s *Service) UninstallJava(ctx context.Context, actor store.User, ip, node, id, environmentID string, viaMCP bool, recheck func() error) (Operation, error) {
	if !isUUID(environmentID) {
		return Operation{}, invalid("请提供要卸载的受管 JDK 编号")
	}
	return s.operate(ctx, actor, ip, node, id, operation{Operation: Operation{Kind: "java", Action: "remove", Target: environmentID}, ViaMCP: viaMCP}, recheck)
}

func (s *Service) InstallImage(ctx context.Context, actor store.User, ip, node, id, image string, update, viaMCP bool, recheck func() error) (Operation, error) {
	action := ""
	if update {
		action = "update"
	}
	return s.operate(ctx, actor, ip, node, id, operation{Operation: Operation{Kind: "docker", Action: action, Target: image}, ViaMCP: viaMCP}, recheck)
}

func (s *Service) RemoveImage(ctx context.Context, actor store.User, ip, node, id, image, expectedID string, viaMCP bool, recheck func() error) (Operation, error) {
	if !imageDigest.MatchString(expectedID) {
		return Operation{}, invalid("请刷新并核对要卸载镜像的完整 ID")
	}
	return s.operate(ctx, actor, ip, node, id, operation{Operation: Operation{Kind: "docker", Action: "remove", Target: image}, ExpectedImageID: expectedID, ViaMCP: viaMCP}, recheck)
}

func (s *Service) operate(ctx context.Context, actor store.User, ip, node, id string, op operation, recheck func() error) (Operation, error) {
	if actor.Role != "admin" || recheck == nil {
		return Operation{}, store.ErrSessionNotFound
	}
	if !isUUID(id) {
		return Operation{}, invalid("请提供本次环境操作的有效请求 UUID")
	}
	if op.Kind == "docker" && !slices.ContainsFunc(images, func(i projectImage) bool { return i.ID == op.Target }) {
		return Operation{}, invalid("请选择目录中受支持的项目镜像")
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return Operation{}, err
	}
	lockTarget := op.Kind + ":" + op.Target
	replay := func() (Operation, error) {
		r, err := s.db.EnvironmentOperation(ctx, id)
		if err != nil {
			return Operation{}, err
		}
		if r.Registration != n.Registration || r.OwnerID != actor.ID || r.NodeID != node {
			return Operation{}, store.ErrEnvironmentClaim
		}
		prior, err := readOperation(r)
		if err == nil && (prior.Kind != op.Kind || prior.Action != op.Action || prior.Target != op.Target || prior.ExpectedImageID != op.ExpectedImageID) {
			return Operation{}, store.ErrEnvironmentClaim
		}
		return prior.Operation, err
	}
	if v, err := replay(); !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	wire := s.wire.ForRegistration(n.Registration)
	caps, err := wire.Declarations(ctx, node)
	if err != nil {
		return Operation{}, err
	}
	op.ID, op.NodeID, op.Phase, op.Message = id, node, "pending", "等待原节点任务"
	op.NodeName, op.Username, op.IP, op.Platform, op.StartedAt = n.Name, actor.Username, ip, caps.OS, time.Now().UTC()
	var payload map[string]any
	switch {
	case op.Kind == "java" && op.Action == "remove":
		if reason := javaUninstallBlocked(ctx, wire, node, caps); reason != "" {
			return Operation{}, unavailable(reason)
		}
		rows, ok := javaInstallations(ctx, wire, node, caps.OS, id)
		if !ok {
			return Operation{}, unavailable("无法核实节点的 JDK 清单，请刷新后重试")
		}
		i := slices.IndexFunc(rows, func(item installation) bool { return item.ID == op.Target && item.State == "ready" })
		if i < 0 {
			return Operation{}, invalid("未找到可核实的受管 JDK，请刷新安装清单")
		}
		item := rows[i]
		op.JDK, op.TargetLabel = Target{item.Provider, item.Major, item.Channel}, "Java "+item.Version
		lockTarget = "java:" + op.JDK.label()
		payload = map[string]any{"environmentId": op.Target}
	case op.Kind == "java":
		if state, reason := javaStatus(caps); state != "ready" {
			return Operation{}, unavailable(reason)
		}
		match, err := resolveJava(ctx, wire, node, op.JDK)
		if err != nil {
			return Operation{}, err
		}
		if !match.Available {
			return Operation{}, invalid("目标节点未找到该发行项的 JDK 资产，请选择其他版本或下载源")
		}
		op.Mode = "public"
		if op.JDK.Provider == "sponsor" {
			switch {
			case !strings.HasPrefix(n.Endpoint, "https://"):
				op.Mode = "plaintext"
			default:
				configured, err := s.StarConfigured()
				if err == nil && configured {
					op.Mode = "challenge"
				}
				if err != nil {
					s.logger.Warn("星辰加速 Key 无法读取，本次安装使用公开通道")
				}
			}
		}
		payload = map[string]any{"target": op.JDK.input(), "keyMode": op.Mode}
	case op.Kind == steamcmdKind:
		steamcmd := readSteamcmd(ctx, wire, n, caps)
		if !steamcmd.Actions.Install.Enabled {
			if steamcmd.Actions.Install.Reason != "" {
				return Operation{}, unavailable(steamcmd.Actions.Install.Reason)
			}
			return Operation{}, unavailable(steamcmd.Reason)
		}
		payload = steamcmd.input
	default:
		d := s.readDocker(ctx, wire, n, caps)
		if d.Status != "ready" {
			return Operation{}, unavailable(d.Reason)
		}
		image := d.image(op.Target)
		if image == nil {
			return Operation{}, invalid("未找到所选项目镜像，请刷新")
		}
		op.Engine = d.engine
		payload = map[string]any{"reference": image.Reference}
		switch op.Action {
		case "update":
			if !d.UpdateSupported {
				return Operation{}, unavailable("目标节点不支持显式更新镜像，请更新 Docker 插件后刷新")
			}
			if image.Status == "missing" {
				return Operation{}, invalid("节点尚未安装该标签，请先安装镜像")
			}
			payload["update"] = true
			payload["engineId"] = op.Engine
		case "remove":
			if !d.RemoveSupported {
				return Operation{}, unavailable("目标节点不支持卸载项目镜像，请更新 Docker 插件后刷新")
			}
			if image.Status == "missing" || image.ImageID != op.ExpectedImageID {
				return Operation{}, invalid("镜像已不存在或标签指向的镜像已变化，请刷新后重新确认")
			}
			payload["engineId"] = op.Engine
			payload["expectedImageId"] = op.ExpectedImageID
		default:
			if image.Status == "installed" {
				return Operation{}, invalid("该镜像已安装且通过核验；需要重新拉取时请选择更新镜像")
			}
		}
	}
	if err := recheck(); err != nil {
		return Operation{}, err
	}
	data, err := json.Marshal(op)
	if err != nil {
		return Operation{}, err
	}
	row := store.EnvironmentOperation{ID: id, NodeID: node, Registration: n.Registration, Target: lockTarget, OwnerID: actor.ID, Revision: 1, Data: data}
	// 先取得跨连接占用；查询不到原任务时只核对，不把该记录当成可再次派发的队列。
	if err := s.db.ClaimEnvironment(ctx, row, time.Now().Add(25*time.Second)); err != nil {
		if !errors.Is(err, store.ErrEnvironmentClaim) {
			return Operation{}, err
		}
		if v, e := replay(); !errors.Is(e, sql.ErrNoRows) {
			return v, e
		}
		return Operation{}, err
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 18*time.Second)
	defer cancel()
	plugin, action := op.action()
	if err := recheck(); err != nil {
		op.Phase, op.Error, op.Message = "failed", "原会话已失效，未提交节点操作", ""
	} else if task, err := wire.Submit(persist, node, plugin, action, id, payload); err == nil && isUUID(task) {
		op.TaskID = task
	} else if err != nil && instancewire.DefiniteRejection(err) {
		op.Phase, op.Error, op.Message = "failed", "节点未受理操作，请检查连接和插件状态后重试", ""
	} else {
		op.Message = "尚未收到节点受理回执；将按原编号查询，不会重发"
	}
	if err := s.save(persist, &row, op, time.Now()); err != nil {
		if errors.Is(err, store.ErrEnvironmentClaim) {
			if current, readErr := s.db.EnvironmentOperation(persist, id); readErr == nil && current.Terminal {
				if saved, decodeErr := readOperation(current); decodeErr == nil {
					return saved.Operation, nil
				}
			}
		}
		s.logger.Error("环境任务回执保存失败，保留原请求号等待恢复", "operationId", id)
		op.Phase, op.Error, op.Message = "pending", "", "原回执尚未保存；将按原编号查询，不会重发"
	}
	return op.Operation, nil
}

func (s *Service) save(ctx context.Context, row *store.EnvironmentOperation, op operation, next time.Time) error {
	data, err := json.Marshal(op)
	if err != nil {
		return err
	}
	old := *row
	row.Data = data
	row.Terminal = op.Phase == "failed" || op.Phase == "succeeded" || op.Phase == "cancelled" || row.Terminal
	if err = s.db.UpdateEnvironment(ctx, *row, next); err != nil {
		*row = old
		return err
	}
	row.Revision++
	return nil
}
