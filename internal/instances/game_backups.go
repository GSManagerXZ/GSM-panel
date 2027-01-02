package instances

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const directoryBackupRoot = ".gsm-game-backups"

type BackupPresetRef struct {
	PresetID       string `json:"presetId"`
	PresetRevision int64  `json:"presetRevision"`
}

type BackupInput struct {
	BackupPresetRef
	RequestID    string `json:"requestId"`
	ScopeVersion string `json:"scopeVersion"`
	Mode         string `json:"mode,omitempty"`
	Name         string `json:"name,omitempty"`
	Note         string `json:"note,omitempty"`
}

type BackupOptionsView struct {
	BackupPresetRef
	Kind              string   `json:"kind,omitempty"`
	ScopeVersion      string   `json:"scopeVersion,omitempty"`
	BackupDirectories []string `json:"backupDirectories"`
	AllowedModes      []string `json:"allowedModes"`
	Supported         bool     `json:"supported"`
	Reason            string   `json:"reason,omitempty"`
	Used              int64    `json:"used"`
	Limit             int64    `json:"limit"`
}

type BackupOperationView struct {
	ID           string `json:"id"`
	RequestID    string `json:"requestId"`
	Kind         string `json:"kind"`
	Status       string `json:"status"`
	Phase        string `json:"phase"`
	BackupID     string `json:"backupId,omitempty"`
	BackupResult string `json:"backupResult,omitempty"`
	Message      string `json:"message,omitempty"`
	Resume       string `json:"resume,omitempty"`
	Version      int64  `json:"version"`
}

func backupOperationView(o store.SaveOp) BackupOperationView {
	result := o.Outcome
	if o.Kind != "backup" {
		result = ""
	} else if o.Published {
		result = "succeeded"
	} else if o.Status == "needsReview" {
		result = "needsReview"
	}
	return BackupOperationView{o.ID, o.RequestID, o.Kind, o.Status, o.Phase, o.SaveID, result, o.Message, o.Resume, o.Revision}
}

func directoryBackupPath(instance, id string) string {
	return directoryBackupRoot + "/" + instance + "/items/" + id + "/backup.zip"
}

func saveOperationPath(o store.SaveOp, id string) string {
	if o.Edition == store.DirectoryBackupEdition {
		return directoryBackupPath(o.InstanceID, id)
	}
	return savePath(id)
}

func saveNodeRequest(o store.SaveOp, operation string) map[string]any {
	m := map[string]any{"scope": o.Binding, "edition": o.Edition, "layoutHint": o.Hint, "operation": operation}
	if operation != "inspect" {
		m["libraryId"] = o.Library
	}
	if o.Edition == store.DirectoryBackupEdition {
		m["instanceId"] = o.InstanceID
	}
	return m
}

func (s *Service) backupDefinition(ctx context.Context, r Record) (kind string, p gamepresets.Preset, err error) {
	if r.GamePresetID == "" {
		return "", p, nil
	}
	p, err = gamepresets.New(s.db).Get(ctx, r.GamePresetID, true)
	if errors.Is(err, gamepresets.ErrNotFound) || p.Archived {
		return "", p, nil
	}
	if err != nil {
		return "", p, err
	}
	if _, _, ok := minecraftSavePreset(r.GamePresetID); ok {
		return "minecraft", p, nil
	}
	if len(p.BackupDirectories) > 0 {
		return store.DirectoryBackupEdition, p, nil
	}
	return "", p, nil
}

func (s *Service) verifyDirectoryBackupPreset(ctx context.Context, r Record, id string, revision int64) error {
	kind, p, err := s.backupDefinition(ctx, r)
	if err != nil {
		return err
	}
	if kind != store.DirectoryBackupEdition || id != p.ID || revision != p.Revision {
		return store.ErrGamePresetConflict
	}
	return nil
}

func backupModes(edition string) []string {
	modes := []string{"stopped", "stopAndResume"}
	if edition == "java" {
		modes = append(modes, "javaBestEffort")
	}
	return modes
}

func (s *Service) DirectoryBackupOptions(ctx context.Context, a Actor, id string) (BackupOptionsView, error) {
	defer s.lock(id)()
	result := BackupOptionsView{BackupDirectories: []string{}, AllowedModes: []string{}}
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return result, err
	}
	kind, p, err := s.backupDefinition(ctx, r)
	if err != nil {
		return result, err
	}
	result.Kind = kind
	result.BackupPresetRef = BackupPresetRef{p.ID, p.Revision}
	if kind == "" {
		result.Reason = "请绑定声明了备份目录的游戏预设"
		return result, nil
	}
	var c saveContext
	if kind == store.DirectoryBackupEdition {
		result.BackupDirectories = p.BackupDirectories
		c, err = s.directoryBackupContext(ctx, a, id)
	} else {
		c, err = s.saveContext(ctx, a, id)
	}
	if err != nil {
		if errors.Is(err, ErrConflict) || nodeUnavailable(err) {
			result.Reason = err.Error()
			return result, nil
		}
		return result, err
	}
	result.ScopeVersion = c.bound.version(id)
	result.AllowedModes = backupModes(c.edition)
	limit, err := s.limitForSave(ctx, store.SaveOp{InstanceID: id, Edition: c.edition, NodeID: c.r.NodeID, Registration: c.node.Registration, Scope: result.ScopeVersion})
	if err != nil {
		return result, err
	}
	result.Used, result.Limit = limit.Used, limit.Max
	if c.Problem != "" || len(c.Pending) != 0 || c.edition != store.DirectoryBackupEdition && !c.Exists {
		result.Reason = "未确认备份来源或有未完成操作，请先核对"
		return result, nil
	}
	result.Supported = true
	return result, nil
}

func (s *Service) directoryBackupContext(ctx context.Context, a Actor, id string) (c saveContext, err error) {
	c.r, c.bound, err = s.fileRoot(ctx, a, id)
	if err != nil {
		return
	}
	c.node, err = s.db.Node(ctx, c.r.NodeID)
	if err != nil {
		return
	}
	w := s.deploymentWire(c.node.Registration)
	caps, err := w.Capabilities(ctx, c.r.NodeID)
	if err != nil {
		return c, err
	}
	if reason := caps.DirectoryBackupsProblem(); reason != "" {
		return c, fileConflict(reason)
	}
	c.edition, c.hint, c.library = store.DirectoryBackupEdition, store.DirectoryBackupEdition, id
	o := store.SaveOp{InstanceID: id, Edition: c.edition, Hint: c.hint, Binding: c.bound.binding}
	insp, out, err := s.inspectSaveRequest(ctx, w, c.r.NodeID, saveNodeRequest(o, "inspect"))
	if err != nil {
		return c, err
	}
	c.saveInspection = insp
	if data, err := json.Marshal(out["library"]); err != nil || out["library"] == nil || json.Unmarshal(data, &c.Library) != nil || c.Library.Conflict || c.Library.Exists && (c.Library.LibraryID != id || c.Library.Edition != c.edition) {
		return c, fileConflict("节点备份库与实例编号或工作目录不一致，请核查")
	}
	c.items, err = s.rotationItems(ctx, store.SaveOp{InstanceID: id, Edition: c.edition, NodeID: c.r.NodeID, Registration: c.node.Registration, Scope: c.bound.version(id)})
	return
}

func (s *Service) limitForSave(ctx context.Context, o store.SaveOp) (store.BackupLimit, error) {
	if o.Edition == store.DirectoryBackupEdition {
		return s.db.DirectoryBackupLimit(ctx, o)
	}
	return s.db.BackupLimit(ctx, o.InstanceID)
}

func (s *Service) rotationItems(ctx context.Context, o store.SaveOp) ([]store.MCSave, error) {
	if o.Edition != store.DirectoryBackupEdition {
		return s.db.Saves(ctx, o.InstanceID)
	}
	all, err := s.db.DirectoryBackups(ctx, o.InstanceID)
	items := []store.MCSave{}
	for i := len(all) - 1; i >= 0; i-- {
		x := all[i]
		if x.NodeID == o.NodeID && x.Registration == o.Registration && x.Scope == o.Scope {
			items = append(items, x.MCSave)
		}
	}
	return items, err
}

func directoryBackupFailure(msg string) string {
	// 插件有意返回的步骤错误也是外部数据；避免原样回显控制字符或无限长路径。
	msg = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.TrimSpace(msg))
	r := []rune(msg)
	if len(r) > 200 {
		msg = string(r[:200]) + "…"
	}
	if msg == "" {
		return "节点未能完成备份，请核对源目录、权限与可用空间"
	}
	return "节点未能完成备份：" + msg
}

func validDirectoryPackReceipt(o store.SaveOp, out map[string]any, x store.MCSave, source string) bool {
	if out["committed"] != true || out["instanceId"] != o.InstanceID || out["opId"] != o.Journal || out["requestId"] != o.Journal || out["layout"] != store.DirectoryBackupEdition || out["source"] != source || x.Unpacked < 0 || x.Unpacked > maxSaveBytes {
		return false
	}
	var directories []string
	data, err := json.Marshal(out["backupDirectories"])
	return err == nil && json.Unmarshal(data, &directories) == nil && slices.Equal(directories, o.BackupDirectories)
}

func validDirectoryDeleteReceipt(o store.SaveOp, out map[string]any) bool {
	id := o.SaveID
	if o.Retiring != "" {
		id = o.Retiring
	}
	return out["instanceId"] == o.InstanceID && out["libraryId"] == o.Library && out["opId"] == o.Journal && out["requestId"] == o.Journal && out["saveId"] == id && out["sha256"] == o.SHA
}

func (s *Service) prepareDirectoryBackup(ctx context.Context, a Actor, id, key, action string, in BackupInput, itemVersion int64, run string, index int) (store.SaveOp, error) {
	if err := s.ensureInstanceIdle(ctx, id); err != nil {
		return store.SaveOp{}, err
	}
	c, err := s.directoryBackupContext(ctx, a, id)
	if err != nil {
		return store.SaveOp{}, err
	}
	if action != "delete" {
		if err := s.checkStorageWrite(ctx, c.r); err != nil {
			return store.SaveOp{}, err
		}
	}
	if len(c.Pending) != 0 {
		return store.SaveOp{}, fileConflict("节点已有未完成的备份操作，请先核对原编号")
	}
	if busy, err := s.db.ActiveSaveFile(ctx, id, "", s.now()); err != nil || busy {
		return store.SaveOp{}, fileConflict("有文件写入尚未完成，请先核对")
	}
	o := store.SaveOp{SaveView: store.SaveView{ID: uuid.NewString(), RequestID: in.RequestID, Kind: action, Status: "queued", Phase: "waiting", Revision: 1, SaveID: key},
		Edition: c.edition, Hint: c.hint, Library: c.library, Name: in.Name, Note: in.Note, Mode: in.Mode, RunID: run, StepIndex: index,
		InstanceID: id, NodeID: c.r.NodeID, Registration: c.node.Registration, Binding: c.bound.binding, Scope: c.bound.version(id),
		ActorID: a.User.ID, Role: a.User.Role, Username: a.User.Username, Session: a.SessionID, Channel: "rest", Deadline: s.now().Add(time.Hour),
		GenericBackup: true, BackupWorkDir: c.r.WorkDir, BackupRemoteID: c.r.RemoteID, BackupInstanceName: c.r.Name,
	}
	if run != "" {
		o.Channel = "scheduler"
	} else if a.ViaMCP || store.IsInstanceAPIKeyID(a.SessionID) {
		o.Channel = "mcp"
	}
	if action == "delete" {
		item, err := c.item(key)
		if err != nil {
			return o, err
		}
		if itemVersion != item.Version || item.State != "ready" {
			return o, fileConflict("备份版本已变化或正在轮换，请刷新备份列表")
		}
		if busy, err := s.db.ActiveSaveFile(ctx, id, directoryBackupPath(id, key), s.now()); err != nil || busy {
			return o, fileConflict("备份有尚未结束的下载，未删除")
		}
		o.SHA, o.Name = item.SHA, item.Name
		return o, nil
	}
	kind, preset, err := s.backupDefinition(ctx, c.r)
	if err != nil {
		return o, err
	}
	if kind != store.DirectoryBackupEdition || in.PresetID != preset.ID || in.PresetRevision != preset.Revision {
		return o, fileConflict("游戏预设或绑定已变化，请刷新；定时任务需重新保存")
	}
	if run == "" && in.ScopeVersion != o.Scope {
		return o, fileConflict("实例工作目录已变化，请重新读取备份选项")
	}
	o.PresetID, o.PresetRevision, o.BackupDirectories = preset.ID, preset.Revision, preset.BackupDirectories
	o.SaveID = uuid.NewString()
	if o.Name == "" {
		o.Name = c.r.Name + " " + s.now().Format("2006-01-02 15:04:05")
	}
	if !validSaveMode(c.edition, o.Mode) {
		return o, catalogInvalid("目录备份仅支持已停服或明确正常停服后复开")
	}
	p, err := s.freshInstance(ctx, c.r)
	if err != nil {
		return o, err
	}
	if !stoppedState(p.State) && (p.State != "running" || p.RunID == "" || o.Mode != "stopAndResume") {
		return o, fileConflict("请先确认实例已停止，或明确选择正常停服后复开")
	}
	o.Generation = p.RunID
	return o, nil
}

func (s *Service) CreateInstanceBackup(ctx context.Context, a Actor, id, key, action string, in BackupInput, version int64) (BackupOperationView, error) {
	defer s.lock(id)()
	if !fileUUID(in.RequestID) || len(in.Name) > 256 || len(in.Note) > 2048 || action == "delete" && (!fileUUID(key) || version < 1) {
		return BackupOperationView{}, catalogInvalid("请提供 UUID v4、有效的备份版本并检查名称与备注长度")
	}
	if in.Mode == "" {
		in.Mode = "stopped"
	}
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return BackupOperationView{}, err
	}
	digest := saveDigest("instanceBackup", action, key, in, version)
	prior, err := s.db.SaveOperationByRequest(ctx, id, in.RequestID)
	if err != nil && !errors.Is(err, store.ErrSaveNotFound) {
		return BackupOperationView{}, err
	}
	if err == nil {
		if !prior.GenericBackup || prior.ActorID != a.User.ID || prior.Digest != digest {
			return BackupOperationView{}, fileConflict("该请求编号已用于不同操作")
		}
		return backupOperationView(prior), nil
	}
	if action == "backup" && (in.PresetID == "" || in.PresetRevision < 1 || in.ScopeVersion == "") {
		return BackupOperationView{}, catalogInvalid("请带上备份选项返回的预设编号、修订和目录绑定版本")
	}
	directory := false
	if action == "delete" {
		directory, err = s.isDirectoryBackup(ctx, id, key)
		if err != nil {
			return BackupOperationView{}, err
		}
	}
	var o store.SaveOp
	if _, _, mc := minecraftSavePreset(r.GamePresetID); !mc || directory {
		o, err = s.prepareDirectoryBackup(ctx, a, id, key, action, in, version, "", 0)
	} else {
		o, err = s.prepareSave(ctx, a, id, key, action, SaveInput{RequestID: in.RequestID, Mode: in.Mode, Name: in.Name, Note: in.Note, Version: version}, "", 0)
		if err == nil && action == "backup" {
			_, p, readErr := s.backupDefinition(ctx, r)
			if readErr != nil {
				return BackupOperationView{}, readErr
			}
			if in.ScopeVersion != o.Scope || in.PresetID != p.ID || in.PresetRevision != p.Revision {
				return BackupOperationView{}, fileConflict("游戏预设或工作目录已变化，请重新读取备份选项")
			}
			o.PresetID, o.PresetRevision = p.ID, p.Revision
		} else if err == nil {
			items, e := s.db.Saves(ctx, id)
			if e != nil {
				return BackupOperationView{}, e
			}
			if !slices.ContainsFunc(items, func(x store.MCSave) bool { return x.ID == key && isBackupItem(x) }) {
				return BackupOperationView{}, ErrNotFound
			}
		}
	}
	if err != nil {
		return BackupOperationView{}, err
	}
	o.GenericBackup, o.Digest, o.BackupWorkDir, o.BackupRemoteID, o.BackupInstanceName = true, digest, r.WorkDir, r.RemoteID, r.Name
	if err := a.check(false); err != nil {
		return BackupOperationView{}, err
	}
	if err := s.db.AddSaveOp(ctx, o); err != nil {
		return BackupOperationView{}, backupConflict(err)
	}
	s.saveAudit(ctx, a, o)
	return backupOperationView(o), nil
}

func backupConflict(err error) error {
	if errors.Is(err, store.ErrGamePresetConflict) {
		return fileConflict("游戏预设或实例绑定已变化，请重新读取")
	}
	return err
}

func isBackupItem(item store.MCSave) bool {
	return item.Source == "manual" || item.Source == "scheduled"
}

func publicBackupOperation(o store.SaveOp) bool {
	return o.Kind == "backup" || o.Kind == "delete" && o.GenericBackup
}

func (s *Service) InstanceBackupOperations(ctx context.Context, a Actor, id, request string) ([]BackupOperationView, error) {
	if request != "" && !fileUUID(request) {
		return nil, catalogInvalid("请提供提交时的 UUID v4 请求号")
	}
	if _, err := s.authorized(ctx, a, id, false); err != nil {
		return nil, err
	}
	owner := a.User.ID
	if a.User.Role == "admin" {
		owner = 0
	}
	ops, err := s.db.BackupOperations(ctx, id, request, owner)
	if err != nil {
		return nil, err
	}
	views := []BackupOperationView{}
	for _, o := range ops {
		if publicBackupOperation(o) && (request == "" || request == o.RequestID) && (a.User.Role == "admin" || o.ActorID == a.User.ID) {
			views = append(views, backupOperationView(o))
		}
	}
	return views, nil
}

func (s *Service) InstanceBackupOperation(ctx context.Context, a Actor, id, key, action string) (BackupOperationView, error) {
	defer s.lock(id)()
	if _, err := s.authorized(ctx, a, id, false); err != nil {
		return BackupOperationView{}, err
	}
	o, err := s.findSaveOp(ctx, id, key)
	if err != nil {
		return BackupOperationView{}, err
	}
	if !publicBackupOperation(o) || a.User.Role != "admin" && o.ActorID != a.User.ID {
		return BackupOperationView{}, ErrNotFound
	}
	if action != "get" {
		in := SaveInput{Action: "recheck"}
		if _, err := s.saveOperations(ctx, a, id, key, action, in, true); err != nil {
			return BackupOperationView{}, err
		}
		o, err = s.findSaveOp(ctx, id, key)
	}
	return backupOperationView(o), err
}

func (s *Service) isDirectoryBackup(ctx context.Context, id, key string) (bool, error) {
	return s.db.HasDirectoryBackup(ctx, id, key)
}

func (s *Service) InstanceBackups(ctx context.Context, a Actor, id string) ([]store.MCSave, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return nil, err
	}
	out := []store.MCSave{}
	items, err := s.db.DirectoryBackups(ctx, id)
	if err != nil {
		return nil, err
	}
	if len(items) != 0 {
		_, bound, bindErr := s.fileRoot(ctx, a, id)
		n, nodeErr := s.db.Node(ctx, r.NodeID)
		for _, x := range items {
			if bindErr != nil || nodeErr != nil || x.NodeID != r.NodeID || x.Registration != n.Registration || x.Scope != bound.version(id) {
				x.State = "unavailable"
			}
			out = append(out, x.MCSave)
		}
	}
	if _, _, mc := minecraftSavePreset(r.GamePresetID); mc {
		items, err := s.db.Saves(ctx, id)
		if err != nil {
			return nil, err
		}
		for i := len(items) - 1; i >= 0; i-- {
			if isBackupItem(items[i]) {
				out = append(out, items[i])
			}
		}
	}
	if _, err := s.authorized(ctx, a, id, false); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Service) InstanceBackupDownload(ctx context.Context, a Actor, id, key string, secure bool) (FileTransferTicket, error) {
	defer s.lock(id)()
	if !fileUUID(key) {
		return FileTransferTicket{}, ErrNotFound
	}
	if _, err := s.authorized(ctx, a, id, false); err != nil {
		return FileTransferTicket{}, err
	}
	ctx, check := nodes.WithFileAccess(ctx)
	var c saveContext
	var path, revision string
	var maxBytes uint64
	directory, err := s.isDirectoryBackup(ctx, id, key)
	if err != nil {
		return FileTransferTicket{}, err
	}
	if directory {
		c, err = s.directoryBackupContext(ctx, a, id)
		if err != nil {
			return FileTransferTicket{}, err
		}
		item, err := c.item(key)
		if err != nil || item.State != "ready" {
			return FileTransferTicket{}, fileConflict("备份不在当前目录绑定内，或已进入轮换，未签票")
		}
		req := saveNodeRequest(store.SaveOp{InstanceID: id, Edition: c.edition, Hint: c.hint, Binding: c.bound.binding}, "inspect")
		req["saveId"] = key
		_, out, err := s.inspectSaveRequest(ctx, s.deploymentWire(c.node.Registration), c.r.NodeID, req)
		if err != nil {
			return FileTransferTicket{}, err
		}
		var items []struct {
			saveItemScan
			SHA      string `json:"sha256"`
			Revision string `json:"revision"`
		}
		data, err := json.Marshal(out["items"])
		if err != nil || json.Unmarshal(data, &items) != nil || out["itemsScanned"] != true || len(items) != 1 || items[0].SaveID != key || !items[0].ZipExists || !items[0].MetaValid || items[0].SHA != item.SHA || items[0].SizeBytes != item.Size || !fileBatchRevision(items[0].Revision) {
			return FileTransferTicket{}, fileConflict("未核实 ZIP 对象、摘要和大小，未签发下载票据")
		}
		path, revision, maxBytes = directoryBackupPath(id, key), items[0].Revision, uint64(item.Size)
	} else {
		c, err = s.saveContext(ctx, a, id)
		if err != nil {
			return FileTransferTicket{}, err
		}
		item, err := c.item(key)
		if err != nil || item.State != "ready" || !isBackupItem(item) {
			return FileTransferTicket{}, ErrNotFound
		}
		path, maxBytes = savePath(key), uint64(item.Size)
	}
	if busy, err := s.db.SaveBusy(ctx, id); err != nil || busy {
		return FileTransferTicket{}, fileConflict("原操作尚未完成，未签发下载票据")
	}
	ticket, err := s.issueBoundTransfer(ctx, a, c.r, c.bound, FileTransferInput{Direction: "download", Path: path, Revision: revision}, secure, maxBytes, s.deploymentWire(c.node.Registration), check)
	if err == nil {
		s.record(ctx, a, "issueInstanceBackupDownload", "签发实例备份下载："+c.r.Name, id+"/"+key, "issued")
	}
	return ticket, err
}

func (s *Service) backupFinishAudit(ctx context.Context, o store.SaveOp, a Actor, status string) {
	if o.GenericBackup || o.Edition == store.DirectoryBackupEdition {
		s.record(ctx, a, "finishInstanceBackup", "完成实例备份操作："+o.BackupInstanceName, o.InstanceID+"/"+o.ID+"/"+o.SaveID, status)
		return
	}
	s.record(ctx, a, "finishMinecraftSaveOperation", "完成 Minecraft 存档操作："+o.Name, o.InstanceID+"/"+o.ID+"/"+o.SaveID, status)
}

func (s *Service) backupRotateAudit(ctx context.Context, o store.SaveOp, a Actor, remove string) {
	if o.GenericBackup || o.Edition == store.DirectoryBackupEdition {
		s.record(ctx, a, "rotateInstanceBackup", "轮换实例备份："+o.BackupInstanceName, o.InstanceID+"/"+remove, "succeeded")
		return
	}
	s.record(ctx, a, "rotateMinecraftSave", "移除存档："+o.Name, o.InstanceID+"/"+remove, "succeeded")
}
