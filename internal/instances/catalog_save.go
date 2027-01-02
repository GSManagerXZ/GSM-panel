package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type catalogSaveInput struct {
	name, mode, work, directoryView, generation, stopInput, gamePresetID string
	createDirectory                                                      bool
	config                                                               map[string]any
	portChanges                                                          []ports.Change
	storageQuota                                                         StorageQuotaInput
}

// 比较 Docker 默认补全的引用，不改写实际保存的镜像，也不把其他仓库当成 Docker Hub。
func dockerImageReference(ref string) string {
	if len(ref) == 64 && minecraftImageID.MatchString("sha256:"+ref) {
		return "sha256:" + ref
	}
	if strings.HasPrefix(ref, "sha256:") || strings.ContainsRune(ref, '@') {
		return ref
	}
	registry, repo := "docker.io", ref
	if first, rest, ok := strings.Cut(ref, "/"); ok && (first == "localhost" || strings.ContainsAny(first, ".:")) {
		registry, repo = first, rest
	}
	if registry == "index.docker.io" {
		registry = "docker.io"
	}
	if registry == "docker.io" && !strings.ContainsRune(repo, '/') {
		repo = "library/" + repo
	}
	if !strings.ContainsRune(repo[strings.LastIndexByte(repo, '/')+1:], ':') {
		repo += ":latest"
	}
	return registry + "/" + repo
}

func dockerImageListed(images []string, image string) bool {
	ref := dockerImageReference(image)
	return slices.ContainsFunc(images, func(value string) bool { return dockerImageReference(value) == ref })
}

func (s *Service) Create(ctx context.Context, actor Actor, in CreateInput) (OperationView, error) {
	if err := actor.check(true); err != nil {
		return OperationView{}, err
	}
	if !catalogRemoteID(in.RequestID) {
		return OperationView{}, catalogInvalid("创建需要固定的请求 UUID；请使用原表单的请求编号")
	}
	digest, err := json.Marshal(in)
	if err != nil {
		return OperationView{}, catalogInvalid("创建参数无法编码")
	}
	sum := sha256.Sum256(digest)
	fingerprint := hex.EncodeToString(sum[:])
	defer s.lock("create:" + in.RequestID)()
	if view, err := s.catalogCreateReplay(ctx, actor, in.RequestID, fingerprint); !errors.Is(err, ErrNotFound) {
		return view, err
	}
	if err := s.checkPresetBinding(ctx, in.GamePresetID); err != nil {
		return OperationView{}, err
	}
	n, err := s.db.Node(ctx, in.NodeID)
	if err != nil {
		return OperationView{}, err
	}
	r := Record{ID: operationID(), NodeID: n.ID, NodeName: n.Name, Provider: catalogProvider(in.Mode), Mode: in.Mode, Version: 1, Name: strings.TrimSpace(in.Name)}
	defer s.lock(r.ID)()
	defer s.lock("dirs:" + r.NodeID)()
	r, err = s.catalogPolicy(ctx, r, in.Assignment)
	if err != nil {
		return OperationView{}, err
	}
	op := s.newOperation(actor, r, "create", false)
	op.ID, op.PayloadDigest = in.RequestID, fingerprint
	view, err := s.catalogSave(ctx, actor, r, &op, catalogSaveInput{r.Name, in.Mode, in.WorkDir, in.DirectoryView, in.DirectoryGeneration, in.StopInput, in.GamePresetID, in.CreateDirectory, in.Config, nil, in.StorageQuota})
	if errors.Is(err, store.ErrCatalogOperationExists) {
		return s.catalogCreateReplay(ctx, actor, in.RequestID, fingerprint)
	}
	return view, err
}

func (s *Service) catalogCreateReplay(ctx context.Context, actor Actor, id, digest string) (OperationView, error) {
	op, err := s.readOperation(ctx, id)
	if err != nil {
		return OperationView{}, err
	}
	if op.Action != "create" || op.ActorID != actor.User.ID || op.PayloadDigest != digest {
		return OperationView{}, ErrConflict
	}
	return op.OperationView, actor.check(true)
}

func (s *Service) Edit(ctx context.Context, actor Actor, id string, in EditInput) (OperationView, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, actor, id, true)
	if err != nil {
		return OperationView{}, err
	}
	if r.Deleting || r.RemoteID == "" || r.Version != in.Version {
		return OperationView{}, ErrConflict
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return OperationView{}, err
	}
	presetID := r.GamePresetID
	if in.GamePresetID != nil && *in.GamePresetID != presetID {
		presetID = *in.GamePresetID
		if err := s.checkPresetBinding(ctx, presetID); err != nil {
			return OperationView{}, err
		}
	}
	if err := s.ensureInstanceIdle(ctx, id); err != nil {
		return OperationView{}, err
	}
	if in.Restart && r.ExpiresAt != nil && !s.now().Before(*r.ExpiresAt) {
		return OperationView{}, catalogInvalid("实例已到期，不能保存并重启；可仅保存配置")
	}
	mode := catalogString(in.Config, "mode")
	if provider := catalogProvider(mode); provider == "" {
		return OperationView{}, catalogInvalid("请选择有效的进程类型后重试")
	} else if provider != r.Provider {
		return OperationView{}, catalogInvalid("只能在普通进程和通用控制台（PTY）之间切换，不能与 Docker 互转或更改节点")
	}
	stopInput := ""
	if in.StopInput != nil {
		stopInput = *in.StopInput
	} else if mode == "docker" || mode == "pty" && r.Mode == "native" {
		// 旧面板可能省略 Docker 命令；切回 PTY 时也允许沿用上次的命令。
		stopInput = r.StopInput
	}
	op := s.newOperation(actor, r, "edit", false)
	view, err := func() (OperationView, error) {
		defer s.lock("dirs:" + r.NodeID)()
		return s.catalogSave(ctx, actor, r, &op, catalogSaveInput{strings.TrimSpace(in.Name), mode, in.WorkDir, in.DirectoryView, in.DirectoryGeneration, stopInput, presetID, in.CreateDirectory, in.Config, in.PortChanges, in.StorageQuota})
	}()
	if err != nil || !in.Restart || view.Status != opCompleted {
		return view, err
	}
	updated, err := s.load(ctx, id)
	if err != nil {
		view.Message = "配置已保存；无法重新读取实例，不执行重启"
		return view, nil
	}
	restart, err := s.restartSaved(ctx, actor, updated)
	if err != nil {
		view.Message = "配置已保存；未能发起重启：" + err.Error()
		return view, nil
	}
	restart.Message = "配置已保存。" + restart.Message
	restart.GamePresetID = updated.GamePresetID
	return restart, nil
}

func (s *Service) catalogSave(ctx context.Context, actor Actor, r Record, op *operationRecord, in catalogSaveInput) (OperationView, error) {
	if in.name == "" || !utf8.ValidString(in.name) || strings.IndexFunc(in.name, unicode.IsControl) >= 0 {
		return OperationView{}, catalogInvalid("实例名称不能为空或包含控制字符")
	}
	if in.mode == "docker" && len(in.name) > 512 {
		return OperationView{}, catalogInvalid("Docker 实例名称不能超过 512 字节")
	}
	if r.Provider == "" || catalogString(in.config, "mode") != in.mode {
		return OperationView{}, catalogInvalid("运行模式与配置模式不一致")
	}
	c, err := s.wire.Capabilities(ctx, r.NodeID)
	if err != nil {
		return OperationView{}, err
	}
	mode, ok := c.ByMode[in.mode]
	if !ok {
		return OperationView{}, catalogInvalid("当前节点未确认能保存该运行模式的实例")
	}
	if err := s.checkStorageQuotaTarget(ctx, r, in.mode, in.storageQuota); err != nil {
		return OperationView{}, err
	}
	if err := validateCatalogStopInput(in.mode, mode, in.stopInput, op.Action == "edit" && r.StopInput == in.stopInput); err != nil {
		return OperationView{}, err
	}
	if err := actor.check(true); err != nil {
		return OperationView{}, err
	}
	oldImage, oldEnvironment := "", ""
	clearCPUCores, clearManagedStdin := false, false
	var oldConfig map[string]any
	if op.Action == "edit" {
		snap, err := s.wire.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
		if err != nil {
			return OperationView{}, err
		}
		if snap.ID != r.RemoteID || snap.Name == "" || r.Provider != catalogProvider(snap.Mode) {
			return OperationView{}, ErrConflict
		}
		// revision 不是远端 CAS；这里只避免覆盖已经观察到的外部配置更改。
		if r.Revision != 0 && snap.Revision != r.Revision {
			return OperationView{}, ErrConflict
		}
		r = s.catalogObserve(r, snap, c)
		oldConfig = snap.Config
		op.RemoteRevision = snap.Revision
		oldImage = catalogString(snap.Config, "image")
		oldEnvironment = catalogString(snap.Config, "environmentId")
		if snap.Mode == "native" && in.mode == "pty" {
			cores, _ := snap.Config["cpuCores"].([]any)
			clearCPUCores = len(cores) > 0
			clearManagedStdin, _ = snap.Config["managedStdin"].(bool)
		}
		if in.mode == "native" {
			// 原 PTY 可能仍在运行；只在实际运行模式为 PTY 时使用这条命令。
			in.stopInput = r.StopInput
		}
	}
	if err := s.validateEnvironmentChange(ctx, r.NodeID, in.mode, c, in.config, oldEnvironment); err != nil {
		return OperationView{}, err
	}
	image := catalogString(in.config, "image")
	if in.mode == "docker" && image != oldImage && !dockerImageListed(c.Images, image) {
		return OperationView{}, catalogInvalid("节点本机未列出所选镜像；请刷新镜像列表，不会自动拉取")
	}
	if c.OS == "linux" && in.directoryView == "file" && catalogPathKey(c.OS, in.work) == "/" {
		return OperationView{}, catalogInvalid("不能直接使用文件授权根作为实例目录，请选择根下的独立子目录")
	}
	d, err := s.catalogResolve(ctx, actor, r.NodeID, c, in.work, in.directoryView, in.generation, in.createDirectory)
	if err != nil {
		return OperationView{}, err
	}
	if in.createDirectory && in.directoryView == "file" {
		parent, child, ok := catalogSplit(c.OS, in.work)
		if !ok {
			return OperationView{}, catalogInvalid("新目录须是现有目录下的单级子目录")
		}
		existing, e := s.catalogResolve(ctx, actor, r.NodeID, c, parent, "file", in.generation, false)
		if e != nil {
			return OperationView{}, e
		}
		d.Path = catalogJoin(c.OS, existing.Path, child)
	}
	withDirectory, err := catalogWithDirectory(c.OS, in.mode, in.work, d.Path, in.config)
	if err != nil {
		return OperationView{}, err
	}
	_, refs := catalogReferences(c.OS, withDirectory, &d)
	if err := s.catalogDirectoryGuards(ctx, r, c.OS, refs); err != nil {
		return OperationView{}, err
	}
	if err := actor.check(true); err != nil {
		return OperationView{}, err
	}
	newBinding := ""
	presetChanged := in.gamePresetID != r.GamePresetID
	if presetChanged {
		newBinding = in.gamePresetID
	}
	guardedTunnels := false
	if oldConfig != nil {
		guardedTunnels, err = s.db.HasGuardedTunnels(ctx, r.ID)
		if err != nil {
			return OperationView{}, err
		}
	}
	r.Name, r.Mode, r.WorkDir, r.StopInput, r.GamePresetID = in.name, in.mode, d.Path, in.stopInput, in.gamePresetID
	if in.storageQuota.Present {
		op.StorageQuotaChanged = !storageEqual(r.StorageQuotaMB, in.storageQuota.MB)
		r.StorageQuotaMB = in.storageQuota.MB
	}
	op.GamePresetID = r.GamePresetID
	r.FileWorkProof, _ = d.Binding["proof"].(map[string]any)
	r.Directories = catalogMergeDirectories(c.OS, r.Directories, refs)
	if op.Action == "edit" {
		r.Version++
	}
	op.CatalogRecord = &r
	if in.createDirectory {
		op.Steps = append(op.Steps, OperationStepView{Action: "file.createBoundDirectory", Target: d.Path, Status: opPending, RequestID: operationID()})
	}
	op.Steps = append(op.Steps, OperationStepView{Action: "instance.save", Target: r.Name, Status: opPending, RequestID: op.ID})
	op.PortsTracked = true
	var commandConfig map[string]any
	cfg, err := s.reserveCatalogPorts(ctx, op, &r, newBinding, in.config, in.portChanges, func(resolved map[string]any) (map[string]any, error) {
		commandConfig, err = catalogCommandForAgent(in.mode, resolved)
		if err != nil {
			return nil, err
		}
		cfg, err := catalogWithDirectory(c.OS, in.mode, in.work, d.Path, commandConfig)
		if err != nil {
			return nil, err
		}
		if err := instancewire.ValidateConfig(in.mode, cfg, c); err != nil {
			return nil, fmt.Errorf("%w：%s", ErrInvalid, err)
		}
		// 此回调在端口预留事务内；使用事务前、实例锁保护下的核对值。
		if guardedTunnels && (presetChanged || in.createDirectory || tunnelDestinationChanged(oldConfig, cfg)) {
			return nil, tunnelRevocationNeeded()
		}
		return cfg, nil
	})
	if err != nil {
		return OperationView{}, err
	}
	if in.createDirectory {
		step := &op.Steps[0]
		step.Status = opRunning
		if err := s.writeOperation(ctx, op, false); err != nil {
			return OperationView{}, err
		}
		if err := actor.check(true); err != nil {
			return s.catalogBeforeSaveFailed(ctx, actor, op, 0, opFailed, "会话已失效；未创建目录")
		}
		out, e := s.wire.Call(ctx, r.NodeID, instancewire.Files, step.Action, step.RequestID, map[string]any{"path": d.Path, "view": "host"})
		if e != nil {
			return s.catalogDispatchError(ctx, actor, op, 0, e, "目录未创建", "目录创建回执未知；保留目录")
		}
		bound, e := catalogBound(r.NodeID, c.OS, c.DirectoryGeneration, d.Path, "host", out, true)
		if e != nil {
			return s.catalogBeforeSaveFailed(ctx, actor, op, 0, opReview, "目录回执身份未核实；保留目录")
		}
		// 只从本次新建回执取得归属，即使后续保存不能进行也保留原证据。
		r.WorkDir = bound.Path
		r.FileWorkProof, _ = bound.Binding["proof"].(map[string]any)
		r.Directories = catalogMergeDirectories(c.OS, opOldDirectories(r.Directories, d.Path, c.OS), []Directory{bound})
		d = bound
		cfg, err = catalogWithDirectory(c.OS, in.mode, in.work, bound.Path, commandConfig)
		if err != nil {
			return s.catalogBeforeSaveFailed(ctx, actor, op, 0, opCompleted, "目录已创建，但最终运行目录无法核实；保留目录")
		}
		step.Status = opCompleted
		ctxWrite, cancel := operationPersist(ctx)
		err = s.writeOperation(ctxWrite, op, false)
		cancel()
		if err != nil {
			return OperationView{}, err
		}
	}
	index := len(op.Steps) - 1
	if err := actor.check(true); err != nil {
		return s.catalogEnd(ctx, actor, op, index, opFailed, "会话已失效；未保存实例，已存在目录保留")
	}
	if in.createDirectory || d.Binding != nil {
		fresh, e := s.wire.Capabilities(ctx, r.NodeID)
		if e != nil || instancewire.ValidateConfig(in.mode, cfg, fresh) != nil || d.Binding != nil && fresh.DirectoryGeneration != c.DirectoryGeneration || in.mode == "docker" && image != oldImage && !dockerImageListed(fresh.Images, image) {
			return s.catalogEnd(ctx, actor, op, index, opFailed, "保存前能力或文件授权已变化；未派发实例保存，目录保留")
		}
		if d.Binding != nil {
			check, e := s.catalogResolve(ctx, actor, r.NodeID, fresh, d.Path, "host", "", false)
			if e != nil || !catalogSameBinding(d, check) {
				return s.catalogEnd(ctx, actor, op, index, opFailed, "保存前无法核实原目录对象；未派发实例保存，目录保留")
			}
		}
		c = fresh
	}
	if op.Action == "create" {
		if _, err := s.catalogPolicy(ctx, Record{}, AssignmentInput{MemberIDs: r.MemberIDs, ExpiresAt: r.ExpiresAt, AutoDelete: r.AutoDelete, DeleteAfterDays: r.DeleteAfterDays}); err != nil {
			return s.catalogEnd(ctx, actor, op, index, opFailed, "创建前分配对象或期限核对失败；未保存实例，已存在目录保留")
		}
	}
	// 原生 Runner 会继承这两个省略的字段；切换到 PTY 时须显式解除旧配置。
	if clearCPUCores {
		cfg["cpuCores"] = []any{}
	}
	if clearManagedStdin {
		cfg["managedStdin"] = false
	}
	expectedConfig := expectedEnvironmentConfig(cfg, oldEnvironment)
	if op.Action == "edit" || r.Ports != nil {
		digest, err := catalogConfigDigest(in.mode, expectedConfig)
		if err != nil {
			return s.catalogEnd(ctx, actor, op, index, opFailed, "无法生成完整配置摘要；未派发实例保存，目录保留")
		}
		if op.Action == "edit" {
			op.PayloadDigest = digest
		}
		if r.Ports != nil {
			r.Ports.Digest, op.PortSaveDigest = digest, digest
		}
	}
	op.PortBindings = ports.DockerBindings(cfg)
	step := &op.Steps[index]
	step.Status = opRunning
	op.Status = opRunning
	if err := s.writeOperation(ctx, op, false); err != nil {
		return OperationView{}, err
	}
	if err := actor.check(true); err != nil {
		return s.catalogEnd(ctx, actor, op, index, opFailed, "会话已失效；未保存实例，已存在目录保留")
	}
	input := map[string]any{"name": in.name, "config": cfg}
	if r.RemoteID != "" {
		input["instanceId"] = r.RemoteID
	}
	out, err := s.wire.Call(ctx, r.NodeID, r.Provider, "instance.save", step.RequestID, input)
	if err != nil {
		return s.catalogDispatchError(ctx, actor, op, index, err, "节点拒绝保存实例；已存在目录保留", "实例保存回执未知；请核查原操作，不要重复提交，目录保留")
	}
	snap, err := instancewire.DecodeSnapshot(r.Provider, out)
	if err == nil && (op.Action == "edit" || op.PortSaveDigest != "") {
		expected := op.PortSaveDigest
		if op.Action == "edit" {
			expected = op.PayloadDigest
		}
		if digest, e := catalogConfigDigest(snap.Mode, snap.Config); e != nil || digest != expected {
			return s.catalogEnd(ctx, actor, op, index, opReview, "实例保存回执的完整配置未能核实；请核查原请求，不要重发")
		}
	}
	_, expectedRefs := catalogReferences(c.OS, cfg, nil)
	_, actualRefs := catalogReferences(c.OS, snap.Config, nil)
	matchesRefs := slices.EqualFunc(expectedRefs, actualRefs, func(a, b Directory) bool { return catalogPathKey(c.OS, a.Path) == catalogPathKey(c.OS, b.Path) })
	if err != nil || !matchesRefs || catalogString(snap.Config, "environmentId") != catalogString(expectedConfig, "environmentId") || snap.Mode != in.mode || snap.Name != in.name || snap.Revision != op.RemoteRevision+1 || r.RemoteID != "" && snap.ID != r.RemoteID || r.RemoteID == "" && (snap.State != "stopped" || snap.RunID != "") {
		return s.catalogEnd(ctx, actor, op, index, opReview, "实例保存回执未能核实，保留目录；请核查原请求，不要重发")
	}
	r.RemoteID = snap.ID
	r = s.catalogObserve(r, snap, c)
	op.RemoteID, op.Name, op.CatalogRecord = snap.ID, r.Name, &r
	step.Status = opCompleted
	op.Message = "节点已确认保存，正在核对面板关联"
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err := s.writeOperation(persist, op, false); err != nil {
		return OperationView{}, err
	}
	if err := s.catalogPublish(persist, op); err != nil {
		return s.catalogEnd(persist, actor, op, index, opReview, "节点已确认保存；面板关联尚未核实，请查询原操作")
	}
	return s.catalogEnd(persist, actor, op, index, opCompleted, "实例配置和面板关联已保存"+catalogPolicyNotice(op))
}

func (s *Service) catalogPublish(ctx context.Context, op *operationRecord) error {
	if op.CatalogRecord == nil || op.RemoteID == "" || op.CatalogRecord.RemoteID != op.RemoteID || len(op.Steps) == 0 || op.Steps[len(op.Steps)-1].Status != opCompleted {
		return ErrConflict
	}
	r := *op.CatalogRecord
	existing, err := s.lookup(ctx, r.NodeID, r.Provider, r.RemoteID)
	if err == nil {
		if existing.ID != r.ID {
			return ErrConflict
		}
		if op.Action == "create" {
			return nil
		}
		if existing.Deleting || existing.Revision > r.Revision {
			return ErrConflict
		}
		var alreadyApplied bool
		r, alreadyApplied = catalogEditLocalState(existing, r)
		if existing.Revision == r.Revision && alreadyApplied && existing.Version >= r.Version {
			return nil
		}
		if existing.Revision == r.Revision && existing.ObservedAt != nil && (r.ObservedAt == nil || existing.ObservedAt.After(*r.ObservedAt)) {
			r.State, r.RunID, r.RunMode, r.ObservedAt, r.Terminal, r.Resources = existing.State, existing.RunID, existing.RunMode, existing.ObservedAt, existing.Terminal, existing.Resources
		}
		// 保存与恢复之间可能已有独立续期或撤权，不用旧目录快照覆盖新策略。
		r.MemberIDs, r.ExpiresAt, r.AutoDelete, r.DeleteAfterDays = existing.MemberIDs, existing.ExpiresAt, existing.AutoDelete, existing.DeleteAfterDays
		r.Version = max(r.Version, existing.Version+1)
	} else if !errors.Is(err, ErrNotFound) {
		return err
	} else if op.Action != "create" {
		return ErrConflict
	} else {
		members := make([]int64, 0, len(r.MemberIDs))
		if r.ExpiresAt == nil || s.now().Before(*r.ExpiresAt) {
			for _, id := range r.MemberIDs {
				active, err := s.db.ActiveOrdinary(ctx, id)
				if err != nil {
					return err
				}
				if active {
					members = append(members, id)
				}
			}
		}
		if len(members) != len(r.MemberIDs) {
			r.MemberIDs = members
			step := &op.Steps[len(op.Steps)-1]
			step.Message = "；已排除发布时不可用或已到期的授权，请检查分配"
			if err := s.writeOperation(ctx, op, false); err != nil {
				return err
			}
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if op.PortsTracked {
		return s.db.PublishCatalogPorts(ctx, op.ID, portTarget(r), b, savedPorts(r).Assignments, op.PortBindings)
	}
	return s.db.PublishInstance(ctx, op.ID, r.ID, r.NodeID, r.Provider, r.RemoteID, b)
}

func catalogPolicyNotice(op *operationRecord) string { return op.Steps[len(op.Steps)-1].Message }

func validateCatalogStopInput(mode string, caps instancewire.ModeCaps, input string, retained bool) error {
	if input == "" {
		return nil
	}
	switch mode {
	case "pty":
		if !caps.GracefulStop {
			return catalogInvalid("节点未确认原生 PTY 的正常停止能力；请更新节点后重试")
		}
	case "docker":
		if !caps.StopInput && !retained {
			return catalogInvalid("当前 Docker 插件不支持设置停止命令；更新插件后重试，或清空命令后保存")
		}
	default:
		return catalogInvalid("停止命令只适用于原生 PTY 或支持该能力的 Docker 实例")
	}
	if !utf8.ValidString(input) || strings.ContainsRune(input, 0) {
		return catalogInvalid("停止命令须为不含空字符的 UTF-8 文本")
	}
	if len(input) > maxPTYStopInput || len(ptyStopInput(input)) > maxPTYStopInput {
		return catalogInvalid("停止输入及加回车后的命令均不得超过 4096 字节；请缩短命令后保存")
	}
	return nil
}

func (s *Service) catalogRecover(ctx context.Context, node string) error {
	ops, err := s.operations(ctx, "", true)
	if err != nil {
		return err
	}
	for _, entry := range ops {
		if node != "" && entry.NodeID != node || entry.Action != "create" && entry.Action != "edit" {
			continue
		}
		err := func() error {
			if entry.Action == "create" {
				defer s.lock("create:" + entry.ID)()
			}
			defer s.lock(entry.InstanceID)()
			defer s.lock("dirs:" + entry.NodeID)()
			op, err := s.readOperation(ctx, entry.ID)
			if err != nil {
				return err
			}
			if !opLive(op.Status) {
				return nil
			}
			if len(op.Steps) == 0 || op.Steps[len(op.Steps)-1].Action != "instance.save" {
				return nil
			}
			a := catalogOperationActor(op)
			i := len(op.Steps) - 1
			if op.Steps[i].Status == opCompleted {
				if err := s.catalogPublish(ctx, &op); err != nil {
					return nil
				}
				message := "节点原回执已核实，实例配置和面板关联已保存" + catalogPolicyNotice(&op)
				if op.Action == "edit" {
					message = "已核对并保存原编辑；未自动重启实例"
				}
				_, err := s.catalogEnd(ctx, a, &op, i, opCompleted, message)
				return err
			}
			if op.Steps[i].Status == opPending {
				for j := 0; j < i; j++ {
					if op.Steps[j].Status == opRunning || op.Steps[j].Status == opReview {
						_, err := s.catalogBeforeSaveFailed(ctx, a, &op, j, opReview, "原目录操作可能已执行；未取得可信回执，保留目录")
						return err
					}
				}
				_, err := s.catalogEnd(ctx, a, &op, i, opFailed, "实例保存未派发；原目录和已创建目录保留")
				return err
			}
			if op.Steps[i].Status == opRunning && op.Status != opReview {
				_, err := s.catalogEnd(ctx, a, &op, i, opReview, "原保存请求可能已执行；未取得可信回执，不重新派发，目录保留")
				return err
			}
			return nil
		}()
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) catalogBeforeSaveFailed(ctx context.Context, a Actor, op *operationRecord, i int, dirStatus, message string) (OperationView, error) {
	op.Steps[i].Status, op.Steps[i].Message = dirStatus, message
	return s.catalogEnd(ctx, a, op, len(op.Steps)-1, opFailed, message+"；未派发实例保存")
}

func (s *Service) catalogDispatchError(ctx context.Context, a Actor, op *operationRecord, i int, err error, rejected, unknown string) (OperationView, error) {
	if i < len(op.Steps)-1 {
		if instancewire.DefiniteRejection(err) {
			return s.catalogBeforeSaveFailed(ctx, a, op, i, opFailed, rejected)
		}
		return s.catalogBeforeSaveFailed(ctx, a, op, i, opReview, unknown)
	}
	if instancewire.NotDispatched(err) {
		return s.catalogEnd(ctx, a, op, i, opFailed, "节点调用未派发；恢复连接或能力后可使用新请求，现有目录保留")
	}
	if instancewire.DefiniteRejection(err) {
		reason := map[codes.Code]string{codes.InvalidArgument: "参数或目标状态无效", codes.NotFound: "目标不存在", codes.AlreadyExists: "目标已存在", codes.PermissionDenied: "权限不足", codes.Unauthenticated: "节点认证失败", codes.FailedPrecondition: "前置条件不满足", codes.Unimplemented: "节点未实现此动作"}[status.Code(err)]
		if reason != "" {
			rejected += "（" + reason + "）"
		}
		return s.catalogEnd(ctx, a, op, i, opFailed, rejected)
	}
	return s.catalogEnd(ctx, a, op, i, opReview, unknown)
}

func (s *Service) catalogEnd(ctx context.Context, a Actor, op *operationRecord, i int, status, message string) (OperationView, error) {
	ctx, cancel := operationPersist(ctx)
	defer cancel()
	step := &op.Steps[i]
	if step.Status != opCompleted {
		step.Status, step.Message = status, message
	}
	op.Status, op.Message = status, message
	if op.PortsTracked {
		op.UpdatedAt = s.now().UTC()
		data, err := json.Marshal(op)
		if err != nil {
			return OperationView{}, err
		}
		if err := s.db.EndCatalogPorts(ctx, op.ID, op.NodeID, op.InstanceID, status, data); err != nil {
			return OperationView{}, err
		}
		s.syncOperationTask(ctx, *op)
		s.portAudit(ctx, a, op, "allocateInstancePorts", "分配实例端口", status, op.PortAdded)
		if op.Action == "edit" {
			numbers := slices.Concat(op.PortAdded, op.PortUpdated, op.PortReleased)
			slices.Sort(numbers)
			s.portAudit(ctx, a, op, "updateInstancePortAssignments", "修改实例端口分配", status, numbers)
		}
		s.portAudit(ctx, a, op, "releaseInstancePorts", "释放实例端口", status, op.PortReleased)
	} else if err := s.writeOperation(ctx, op, false); err != nil {
		return OperationView{}, err
	}
	code, label := "createInstance", "创建实例"
	if op.Action == "edit" {
		code, label = "editInstance", "编辑实例"
	}
	s.record(ctx, a, code, label+"："+op.NodeName+" / "+op.Name, op.NodeID+"/"+op.InstanceID+"/"+op.ID, status)
	if status == opCompleted && op.StorageQuotaChanged {
		s.record(ctx, a, "setInstanceStorageQuota", "修改实例磁盘配额："+op.NodeName+" / "+op.Name, op.NodeID+"/"+op.InstanceID+"/"+op.ID, "succeeded")
	}
	s.changed()
	return op.OperationView, nil
}

func opOldDirectories(dirs []Directory, p, os string) []Directory {
	all := make([]Directory, 0, len(dirs))
	for _, d := range dirs {
		if catalogPathKey(os, d.Path) != catalogPathKey(os, p) || d.Binding != nil || d.Owned {
			all = append(all, d)
		}
	}
	return all
}

// 比较身份时不依赖键顺序或宿主 OS。
func catalogSameBinding(a, b Directory) bool {
	return a.Binding != nil && reflect.DeepEqual(a.Binding, b.Binding)
}
