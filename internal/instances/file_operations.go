package instances

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type FileOperationInput struct {
	RequestID     string              `json:"requestId"`
	ScopeVersion  string              `json:"scopeVersion"`
	Action        string              `json:"action"`
	Path          string              `json:"path"`
	Target        string              `json:"target,omitempty"`
	Kind          string              `json:"kind,omitempty"`
	Text          *string             `json:"text,omitempty"`
	Revision      string              `json:"revision,omitempty"`
	Format        string              `json:"format,omitempty"`
	Items         []FileBatchItem     `json:"items,omitempty"`
	Preview       bool                `json:"preview,omitempty"`
	Decisions     []FileBatchDecision `json:"decisions,omitempty"`
	BatchID       string              `json:"batchId,omitempty"`
	FileMode      *string             `json:"fileMode,omitempty"`
	DirectoryMode *string             `json:"directoryMode,omitempty"`
	Recursive     *bool               `json:"recursive,omitempty"`
}

type FileOperationView struct {
	ID                  string           `json:"id"`
	Status              string           `json:"status"`
	Message             string           `json:"message,omitempty"`
	Conflicts           []FileConflict   `json:"conflicts,omitempty"`
	Results             []FileItemResult `json:"results,omitempty"`
	Uploads             []FileUploadItem `json:"uploads,omitempty"`
	DirectoryRequestIDs []string         `json:"directoryRequestIds,omitempty"`
	BatchClosed         *bool            `json:"batchClosed,omitempty"`
}

type fileReceipt struct {
	FileOperationView
	ActorID                           int64
	ActorName, ActorRole, Session, IP string
	Instance, Name, Node, NodeName    string
	Action, TaskID, TransferID        string
	FilePath                          string `json:",omitempty"`
	CheckTask                         bool
	TrackTask                         bool `json:",omitempty"`
	BatchCount                        int  `json:",omitempty"`
	Preview                           bool `json:",omitempty"`
	RequestDigest                     [32]byte
	WorkDir, OS, Canonical            string
	TransferUntil                     time.Time
	TransferState                     *FileTransferView
	UploadBatchID                     string           `json:",omitempty"`
	UploadBatch                       *fileUploadBatch `json:",omitempty"`
	// Target 是目标类型：空或 instance 为实例工作目录，template 为实例模板目录；编号仍在 Instance。
	Target       string `json:",omitempty"`
	Registration string `json:",omitempty"`
	// Scope 是签发时绑定的文件作用域串（见 FileScopeVersion）；升级前的实例回执可能为空。
	Scope string `json:",omitempty"`
}

func (r fileReceipt) targetKind() string {
	if r.Target == "" {
		return "instance"
	}
	return r.Target
}

func (r fileReceipt) targets(ref fileRef) bool {
	if r.targetKind() != ref.kind() || r.Instance != ref.ID {
		return false
	}
	return r.targetKind() != "template" || r.Node == ref.NodeID
}

func newFileReceipt(a Actor, t fileTarget, id, action string) fileReceipt {
	return fileReceipt{FileOperationView: FileOperationView{ID: id, Status: opReview},
		ActorID: a.User.ID, ActorName: a.User.Username, ActorRole: a.User.Role, Session: a.SessionID, IP: a.IP,
		Instance: t.id, Target: t.kind, Name: t.name, Node: t.nodeID, NodeName: t.nodeName, Action: action, WorkDir: t.workDir,
		Registration: t.registration}
}

func (s *Service) saveFileReceipt(ctx context.Context, r fileReceipt, renewAt *time.Time) error {
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return s.db.UpdateInstanceFileReceipt(ctx, r.ID, renewAt, data, fileOperationTaskUpdate(r))
}

func (s *Service) addFileReceipt(ctx context.Context, r fileReceipt, expires time.Time, renew *time.Time) (bool, error) {
	data, err := json.Marshal(r)
	if err != nil {
		return false, err
	}
	if r.UploadBatchID != "" {
		return s.db.AddInstanceUploadChild(ctx, r.ID, expires, renew, data, r.UploadBatchID)
	}
	return s.db.AddInstanceFileReceipt(ctx, r.ID, expires, renew, data)
}

func fileUUID(id string) bool {
	v, err := uuid.Parse(id)
	return err == nil && v.Version() == 4 && v.String() == id
}

func (s *Service) readFileReceipt(ctx context.Context, id string) (r fileReceipt, err error) {
	if !fileUUID(id) {
		return r, ErrNotFound
	}
	b, err := s.db.InstanceFileReceipt(ctx, id, s.now())
	if errors.Is(err, sql.ErrNoRows) {
		return r, ErrNotFound
	}
	if err == nil {
		err = json.Unmarshal(b, &r)
	}
	return r, err
}

func (s *Service) fileAudit(ctx context.Context, r fileReceipt, operation, outcome string) {
	ops := map[string][2]string{
		"create": {"createInstanceFile", "新建实例文件或目录"}, "writeText": {"writeInstanceFile", "保存实例文本"},
		"move": {"moveInstanceFile", "移动或重命名实例文件"}, "copy": {"copyInstanceFile", "复制实例文件"},
		"delete": {"deleteInstanceFile", "删除实例文件"}, "archive": {"archiveInstanceFiles", "压缩实例文件"},
		"extract": {"extractInstanceFiles", "解压实例文件"}, "issueUpload": {"issueInstanceFileUpload", "签发实例文件上传"},
		"upload":            {"createInstanceFile", "准备实例上传目录"},
		"finishUpload":      {"finishInstanceFileUpload", "核对实例文件上传"},
		"createUploadBatch": {"createInstanceFileUploadBatch", "登记实例上传批次"},
		"finishUploadBatch": {"finishInstanceFileUploadBatch", "结束实例上传批次提交"},
		"setPermissions":    {"setFilePermissions", "修改实例文件或目录权限"},
	}
	if op, ok := ops[operation]; ok {
		label := op[1]
		if r.targetKind() == "template" {
			// 模板文件实际写入沿用现有的独立稳定操作码，只把面向查看者的对象名改为模板。
			label = strings.ReplaceAll(label, "实例", "模板")
		}
		object := r.NodeName + " / " + r.Name
		if operation == "setPermissions" && r.FilePath != "" {
			object += " / " + r.FilePath
		}
		s.record(ctx, Actor{User: store.User{ID: r.ActorID, Username: r.ActorName}, IP: r.IP, SessionID: r.Session}, op[0], label+"："+object, r.Node+"/"+r.Instance+"/"+r.ID, outcome)
	}
}

func (in FileOperationInput) params() (map[string]any, bool, error) {
	if in.Action != "setPermissions" && (in.FileMode != nil || in.DirectoryMode != nil || in.Recursive != nil) {
		return nil, false, catalogInvalid("权限模式和递归选项仅用于修改文件权限")
	}
	if in.BatchID != "" && (!fileUUID(in.BatchID) || in.Action != "upload" || in.Preview) {
		return nil, false, catalogInvalid("上传批次编号仅可用于正式准备上传目录")
	}
	if in.Items != nil || in.Preview || in.Decisions != nil {
		return in.batchParams()
	}
	invalid := func(msg string) (map[string]any, bool, error) { return nil, false, catalogInvalid(msg) }
	if !fileUUID(in.RequestID) || !filePath(in.Path, false) {
		return invalid("请提供 UUID v4 操作编号和实例内文件相对路径")
	}
	params := map[string]any{"operation": in.Action, "path": in.Path}
	var task bool
	switch in.Action {
	case "create":
		if in.Kind != "file" && in.Kind != "directory" {
			return invalid("请选择新建文件或目录")
		}
		params["kind"] = in.Kind
	case "writeText":
		if in.Text == nil || len(*in.Text) > maxText || strings.ContainsRune(*in.Text, 0) || in.Revision == "" || len(in.Revision) > 256 || strings.ContainsRune(in.Revision, 0) {
			return invalid("保存须带原文件版本，UTF-8 文本不得包含空字节或超过 256 KiB")
		}
		params["text"], params["revision"] = *in.Text, in.Revision
	case "copy", "move", "archive", "extract":
		if !filePath(in.Target, in.Action == "extract") || in.Path == in.Target || strings.HasPrefix(in.Target, in.Path+"/") {
			return invalid("目标须在实例内，且不能是原路径或其子路径")
		}
		params["target"] = in.Target
		// 新插件的目录移动须先异步核对后代；旧插件及普通文件仍可能同步完成。
		task = true
		if in.Action == "archive" || in.Action == "extract" {
			if !fileArchiveFormat(in.Action, in.Format) {
				return invalid("请选择节点支持的归档格式")
			}
			params["format"] = in.Format
		}
	case "delete":
		if in.Kind != "file" && in.Kind != "directory" {
			return invalid("删除须明确原条目是文件或目录")
		}
		params["kind"] = in.Kind
		task = in.Kind == "directory"
	case "setPermissions":
		if !fileBatchRevision(in.Revision) || in.Target != "" || in.Format != "" || in.Text != nil {
			return invalid("修改权限须提供原条目版本，不可混用其他文件操作参数")
		}
		if in.FileMode != nil && !filePermissionMode(*in.FileMode) || in.DirectoryMode != nil && !filePermissionMode(*in.DirectoryMode) {
			return invalid("权限须为三位八进制，例如 750；不支持特殊权限位")
		}
		task = in.Recursive != nil && *in.Recursive
		if task {
			if in.Kind != "directory" || in.FileMode == nil && in.DirectoryMode == nil {
				return invalid("只有目录可递归修改，且至少要指定文件或目录的一种权限")
			}
			params["recursive"] = true
		} else if !(in.Kind == "file" && in.FileMode != nil && in.DirectoryMode == nil ||
			in.Kind == "directory" && in.DirectoryMode != nil && in.FileMode == nil) {
			return invalid("非递归修改须明确条目类型，并只提交该类型的权限")
		}
		params["kind"], params["revision"] = in.Kind, in.Revision
		if in.FileMode != nil {
			params["fileMode"] = *in.FileMode
		}
		if in.DirectoryMode != nil {
			params["directoryMode"] = *in.DirectoryMode
		}
	default:
		return invalid("未知文件操作")
	}
	return params, task, nil
}

func (s *Service) FileOperation(ctx context.Context, a Actor, id string, in FileOperationInput) (FileOperationView, error) {
	if _, _, err := in.params(); err != nil {
		return FileOperationView{}, err
	}
	return s.fileOperation(ctx, a, id, in.RequestID, in.ScopeVersion, in, nil, func(Record, fileScope) (FileOperationInput, error) { return in, nil })
}

func (s *Service) TemplateFileOperation(ctx context.Context, a Actor, node, id string, in FileOperationInput) (FileOperationView, error) {
	if _, _, err := in.params(); err != nil {
		return FileOperationView{}, err
	}
	ref := fileRef{Kind: "template", NodeID: node, ID: id}
	return s.fileOperationFor(ctx, a, ref, in.RequestID, in.ScopeVersion, in, nil, func(fileTarget, fileScope) (FileOperationInput, error) { return in, nil })
}

// fileOperation 是实例与配置预设共用的既有入口；模板走 fileOperationFor，不依赖 Record。
func (s *Service) fileOperation(ctx context.Context, a Actor, id, requestID, scopeVersion string, request any, guard *store.GameConfigGuard, prepare func(Record, fileScope) (FileOperationInput, error)) (FileOperationView, error) {
	ref := fileRef{Kind: "instance", ID: id}
	return s.fileOperationFor(ctx, a, ref, requestID, scopeVersion, request, guard, func(t fileTarget, bound fileScope) (FileOperationInput, error) {
		var r Record
		if t.record != nil {
			r = *t.record
		}
		return prepare(r, bound)
	})
}

func (s *Service) fileOperationFor(ctx context.Context, a Actor, ref fileRef, requestID, scopeVersion string, request any, guard *store.GameConfigGuard, prepare func(fileTarget, fileScope) (FileOperationInput, error)) (FileOperationView, error) {
	// 只持久化请求摘要，保存文本从不进入回执或审计。
	payload, err := json.Marshal(request)
	if err != nil {
		return FileOperationView{}, err
	}
	digest := sha256.Sum256(payload)
	defer s.targetLock(ref)()
	defer s.lock("file-receipt:" + requestID)()
	if err := s.checkFileTargetAccess(ctx, a, ref); err != nil {
		return FileOperationView{}, err
	}
	if previous, err := s.readFileReceipt(ctx, requestID); err == nil {
		if !previous.targets(ref) || previous.ActorID != a.User.ID || previous.TransferID != "" || previous.RequestDigest != digest {
			return FileOperationView{}, fileConflict("操作编号已使用；未提交新的文件操作")
		}
		return previous.FileOperationView, nil
	} else if !errors.Is(err, ErrNotFound) {
		return FileOperationView{}, err
	}
	ctx, _ = nodes.WithFileAccess(ctx)
	t, bound, err := s.fileTargetRoot(ctx, a, ref, true)
	if err != nil {
		return FileOperationView{}, err
	}
	if err := bound.check(t.id, scopeVersion); err != nil {
		return FileOperationView{}, err
	}
	in, err := prepare(t, bound)
	if err != nil {
		return FileOperationView{}, err
	}
	params, task, err := in.params()
	if err != nil {
		return FileOperationView{}, err
	}
	if in.Action != "delete" && !in.Preview {
		if err := s.targetStorageWrite(ctx, t); err != nil {
			return FileOperationView{}, err
		}
	}
	if len(in.Items) != 0 && bound.batchVersion != 1 {
		return FileOperationView{}, fileConflict("当前节点不支持批量文件操作或冲突处理；请更新文件管理组件")
	}
	if in.Action == "setPermissions" && bound.permissionsVersion != 1 {
		return FileOperationView{}, fileConflict("当前节点不支持编辑 Linux 文件权限；Linux 节点请同批更新文件管理插件和执行器")
	}
	// batchVersion=1 的批量操作顶层路径必为空，真实目标在条目与冲突决策里；
	// 一并交给存档写保护，防止借批量路径删除或覆写 .gsm-mc-saves。
	paths := make([]string, 0, 2*len(in.Items)+len(in.Decisions)+2)
	paths = append(paths, in.Path, in.Target)
	for _, item := range in.Items {
		paths = append(paths, item.Path, item.Target)
	}
	for _, decision := range in.Decisions {
		paths = append(paths, decision.Path)
	}
	if err := s.saveTargetWriteGuard(ctx, ref, paths...); err != nil {
		return FileOperationView{}, err
	}
	receipt := newFileReceipt(a, t, in.RequestID, in.Action)
	receipt.Scope = bound.scopeVersion(t.id)
	receipt.CheckTask, receipt.TrackTask, receipt.FilePath, receipt.RequestDigest = task, task && !in.Preview, in.Path, digest
	receipt.BatchCount, receipt.Preview = len(in.Items), in.Preview
	receipt.Message = "无法确认原文件操作的结果，请刷新列表核对，不要重复提交"
	expires := s.now().Add(30 * 24 * time.Hour)
	if in.BatchID != "" {
		batch, err := s.activeUploadBatch(ctx, a, t, scopeVersion, in.BatchID)
		if err != nil {
			return FileOperationView{}, err
		}
		if !batch.UploadBatch.hasDirectoryRequest(in.RequestID) {
			return FileOperationView{}, fileConflict("此目录操作号未登记在原上传批次中")
		}
		receipt.UploadBatchID, receipt.TrackTask = in.BatchID, false
	}
	var inserted bool
	if guard == nil {
		inserted, err = s.addFileReceipt(ctx, receipt, expires, s.nextFileTaskCheck(receipt))
	} else {
		data, marshalErr := json.Marshal(receipt)
		if marshalErr != nil {
			return FileOperationView{}, marshalErr
		}
		r := Record{ID: t.id, Version: t.version}
		if t.record != nil {
			r = *t.record
		}
		guard.InstanceID, guard.InstanceVersion = ref.ID, r.Version
		inserted, err = s.db.AddGameConfigReceipt(ctx, requestID, expires, data, *guard)
	}
	if err != nil {
		return FileOperationView{}, err
	}
	if !inserted {
		return FileOperationView{}, fileConflict("操作编号已使用；未提交新的文件操作")
	}
	if err := s.checkTargetAccess(ctx, a, t); err != nil {
		return FileOperationView{}, err
	}
	params["scope"] = bound.binding
	out, callErr := s.targetWire(t).Call(ctx, t.nodeID, instancewire.Files, fileAction, in.RequestID, params)
	switch {
	case callErr != nil:
		if instancewire.DefiniteRejection(callErr) {
			receipt.Status, receipt.Message, receipt.CheckTask = opFailed, fileReason(callErr), false
		}
	case catalogString(out, "taskId") != "" && task:
		receipt.TaskID = catalogString(out, "taskId")
		receipt.Status, receipt.Message = opPending, "节点已受理文件任务"
	case in.Action == "writeText" && catalogString(out, "revision") != "", (!task || in.Action == "move" && len(in.Items) == 0) && in.Action != "writeText" && out != nil && len(out) == 0:
		receipt.Status, receipt.Message, receipt.CheckTask = opCompleted, "节点已确认文件操作完成", false
	}
	persist, cancel := operationPersist(ctx)
	defer cancel()
	s.lifecycleDiagnosticIf(ctx, "保存文件操作回执及任务状态失败", s.saveFileReceipt(persist, receipt, s.nextFileTaskCheck(receipt)))
	if !receipt.Preview {
		s.fileAudit(persist, receipt, receipt.Action, receipt.Status)
	}
	return receipt.FileOperationView, nil
}

func (s *Service) FileOperationStatus(ctx context.Context, a Actor, id, operation string) (FileOperationView, error) {
	defer s.lock("file-receipt:" + operation)()
	if err := s.CheckAccess(ctx, a, id); err != nil {
		return FileOperationView{}, err
	}
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileOperationView{}, err
	}
	if r.targetKind() != "instance" || r.Instance != id || r.ActorID != a.User.ID || r.TransferID != "" {
		return FileOperationView{}, ErrNotFound
	}
	view, err := s.fileOperationObservation(ctx, r)
	return view, errors.Join(err, s.CheckAccess(ctx, a, id))
}

// TemplateFileOperationStatus 只按原编号核对已受理的模板文件操作状态；不补派、不重新签发，
// 切换模式后仍可由原超级管理操作者查证，但不会联系新登记的节点。
func (s *Service) TemplateFileOperationStatus(ctx context.Context, a Actor, node, id, operation string) (FileOperationView, error) {
	if err := a.check(true); err != nil {
		return FileOperationView{}, err
	}
	defer s.lock("file-receipt:" + operation)()
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileOperationView{}, err
	}
	if !r.targets(fileRef{Kind: "template", NodeID: node, ID: id}) || r.Instance != id || r.ActorID != a.User.ID || r.TransferID != "" {
		return FileOperationView{}, ErrNotFound
	}
	return s.fileOperationObservation(ctx, r)
}

func (s *Service) fileOperationObservation(ctx context.Context, r fileReceipt) (FileOperationView, error) {
	if r.UploadBatch != nil {
		return s.reconcileUploadBatch(ctx, r.ID)
	}
	if r.TransferState != nil {
		return FileOperationView{}, ErrNotFound
	}
	if r.CheckTask {
		r = s.observeFileTask(ctx, r, false)
	}
	return r.FileOperationView, nil
}

func (s *Service) nextFileTaskCheck(r fileReceipt) *time.Time {
	if !r.CheckTask {
		return nil
	}
	interval := 5 * time.Second
	if r.Status == opReview {
		interval = time.Minute
	}
	return new(s.now().Add(interval))
}

// 只核对原任务，浏览器关闭、会话撤销也不影响终态审计。
func (s *Service) observeFileTask(ctx context.Context, r fileReceipt, fromSchedule bool) fileReceipt {
	oldTaskID, oldStatus, oldMessage, oldCheck := r.TaskID, r.Status, r.Message, r.CheckTask
	t, err := s.receiptWire(r).Task(ctx, r.Node, instancewire.Files, fileTask, r.ID, r.TaskID)
	switch {
	case errors.Is(err, store.ErrNodeNotFound), errors.Is(err, nodes.ErrIdentity):
		r.Status, r.Message, r.CheckTask = opReview, "原节点已移除或身份不符，无法核实原文件任务", false
	case err != nil:
		r.Status, r.Message = opReview, "未能核实节点的原任务；可再次查询，不要重新提交"
	case t.State == "running":
		r.TaskID, r.Status, r.Message = t.TaskID, opRunning, "节点正在处理原文件任务"
	case t.State == "succeeded":
		r.Status, r.Message, r.CheckTask = opCompleted, "节点已确认文件任务完成", false
		if r.BatchCount > 0 {
			r.readBatchResult(t.Result)
		}
	case t.State == "failed":
		r.Status, r.Message, r.CheckTask = opFailed, "节点文件任务未完成；刷新目录核对目标和剩余数据", false
		if reason := knownFileReason(t.Message); reason != "" {
			r.Message = reason
		} else if r.Action == "setPermissions" {
			r.Message = "递归修改权限未完成，可能已部分生效；请核对实际权限，不要直接重发"
		}
	default:
		r.Status, r.Message = opReview, "节点无法确认文件任务结果；请核对源和目标，不要重复提交"
		r.CheckTask = !t.TerminalUnknown
		if r.Action == "setPermissions" {
			r.Message = "节点无法确认权限任务结果，可能已部分生效；请核对实际权限，不要直接重发"
			if reason := knownFileReason(t.Message); reason != "" {
				r.Message = reason
			}
		}
	}
	// 更快的前台轮询不应让相同的运行中状态反复写回，也不推迟原后台查证。
	if ctx.Err() == nil && (fromSchedule || oldTaskID != r.TaskID || oldStatus != r.Status || oldMessage != r.Message || oldCheck != r.CheckTask) {
		persist, cancel := operationPersist(ctx)
		defer cancel()
		if err := s.saveFileReceipt(persist, r, s.nextFileTaskCheck(r)); err == nil {
			if !r.CheckTask && !r.Preview {
				s.fileAudit(persist, r, r.Action, "结果："+r.Status)
			}
		} else {
			s.lifecycleDiagnosticIf(ctx, "保存文件任务回执及任务状态失败", err)
		}
	}
	return r
}

func (s *Service) repairFileOperationTasks(ctx context.Context) error {
	rows, err := s.db.UnmirroredInstanceFileReceipts(ctx, s.now())
	if err != nil {
		return err
	}
	for _, data := range rows {
		var r fileReceipt
		if json.Unmarshal(data, &r) != nil || r.CheckTask || r.Status == opPending || r.Status == opRunning || fileOperationTaskUpdate(r) == nil {
			continue
		}
		unlock := s.lock("file-receipt:" + r.ID)
		fresh, err := s.readFileReceipt(ctx, r.ID)
		if err == nil && !fresh.CheckTask {
			err = s.saveFileReceipt(ctx, fresh, nil)
		}
		unlock()
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
	}
	return nil
}

func knownFileReason(message string) string {
	switch {
	case strings.HasPrefix(message, "权限目标已变化："):
		return "文件或目录已变化；请刷新列表并核对新的条目版本"
	case strings.HasPrefix(message, "权限目标不受支持："):
		return "仅可修改普通文件和目录的权限；不支持链接、子挂载及特殊条目"
	case strings.HasPrefix(message, "权限受管目录保护："):
		return "修改范围涉及受管备份或存档；请改选不含受管库的目录"
	case strings.HasPrefix(message, "权限特殊位保护："):
		return "修改可能改变原有特殊位或启用特权执行；节点已拒绝这项修改"
	case strings.HasPrefix(message, "权限 ACL 保护："):
		return "该条目使用扩展 ACL；修改会改变其他授权用户或组的有效权限，节点已拒绝"
	case strings.HasPrefix(message, "权限操作不可用："):
		return "节点未提供权限编辑；Linux 节点请同批更新文件管理插件和执行器"
	case strings.HasPrefix(message, "权限递归预算超限："):
		return "目录树超出本次权限处理的资源上限；请改选更小的子目录"
	case strings.HasPrefix(message, "权限操作未完成："):
		return "节点未能修改权限；请先核对目标和节点的系统授权，再决定是否重试"
	case strings.HasPrefix(message, "权限结果未知："), strings.HasPrefix(message, "权限递归可能部分完成："):
		return "权限修改可能已部分生效；请按原编号和实际权限核对，不要直接重发"
	case strings.HasPrefix(message, "上传目标已变化"):
		return "上传目标已经变化，未替换；请刷新后重新核对冲突"
	case strings.HasPrefix(message, "上传目标已存在"):
		return "上传时目标已存在，未覆盖；请刷新后重新核对冲突"
	case strings.HasPrefix(message, "上传发布结果未知"):
		return "上传发布结果未知；请按原编号和目标文件核对，不要重新上传"
	case strings.HasPrefix(message, "目标冲突"):
		return "目标出现未确认的同名冲突，未覆盖；请刷新核对"
	case strings.HasPrefix(message, "目标已变化"):
		return "目标版本已变化，未覆盖；请刷新后重新选择"
	case strings.HasPrefix(message, "源对象已变化"):
		return "源文件或目录已变化，未按原状态继续；请刷新核对"
	case strings.HasPrefix(message, "不支持替换"):
		return "该类型的目标不能替换，请选择跳过或改用其他目标"
	case strings.HasPrefix(message, "冲突超限"):
		return "本次冲突数量或路径体积超出上限，请分批处理"
	case strings.HasPrefix(message, "解压部分跳过"):
		return "已解压其余内容，保留了选择跳过的目标"
	case strings.HasPrefix(message, "可能部分完成"), strings.HasPrefix(message, "结果待核查"):
		return "可能已完成部分操作；请核对源和目标，不要重发"
	case strings.HasPrefix(message, "目标已存在"):
		return "目标已存在，未覆盖；请另选名称或目录"
	case strings.HasPrefix(message, "文件版本冲突"):
		return "文件版本已经变化，未覆盖；请重新读取后对照保存"
	case strings.HasPrefix(message, "系统或文件执行器拒绝访问"):
		return "系统拒绝该文件操作；请检查权限、链接或挂载"
	case strings.HasPrefix(message, "文件操作超出资源预算"):
		return "操作超出资源上限或磁盘空间不足，请核对可用空间"
	case message == "文件不是有效 UTF-8 文本":
		return "此文件不是 UTF-8 文本，请使用下载"
	}
	return ""
}

// 不把节点系统路径、原始连接错误或来自文件的正文返回给网页。
func fileReason(err error) string {
	if reason := knownFileReason(status.Convert(err).Message()); reason != "" {
		return reason
	}
	switch status.Code(err) {
	case codes.InvalidArgument:
		return "节点拒绝文件参数或目录、文件状态已变化；请刷新后核对路径及版本"
	case codes.AlreadyExists:
		return "目标已存在，未覆盖；请另选名称或目录"
	case codes.NotFound:
		return "文件或目录不存在，请刷新"
	case codes.PermissionDenied:
		return "节点不允许访问此文件；请检查权限、链接或挂载"
	case codes.FailedPrecondition:
		return "文件或目录状态已变化；请刷新核对后再操作"
	case codes.ResourceExhausted:
		return "节点文件处理达到大小或并发上限；大文件请下载或上传"
	default:
		return "节点文件操作未确认，请检查插件状态与原操作结果，不要重复提交"
	}
}

func FileHTTPError(err error) (int, string) {
	switch status.Code(err) {
	case codes.InvalidArgument:
		return 400, fileReason(err)
	case codes.AlreadyExists, codes.FailedPrecondition:
		return 409, fileReason(err)
	case codes.PermissionDenied:
		return 403, fileReason(err)
	case codes.Unauthenticated:
		// 这是节点拒绝管理端凭证，不是浏览器登出。
		return 503, "节点拒绝面板认证；请管理员检查节点连接"
	case codes.NotFound:
		return 404, fileReason(err)
	case codes.ResourceExhausted:
		return 429, fileReason(err)
	case codes.Unavailable, codes.Unimplemented, codes.DeadlineExceeded:
		return 503, "节点文件能力不可用或未在限时内响应，请核对连接、插件和原操作"
	}
	return 0, ""
}
