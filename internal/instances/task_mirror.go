package instances

import (
	"context"
	"path"
	"strconv"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func (s *Service) syncOperationTask(ctx context.Context, op operationRecord) {
	if s.db == nil || op.ID == "" || op.PowerBatchID != "" || op.DeleteBatchID != "" {
		return
	}
	taskType, actionLabel := instanceOperationMeta(op)
	if taskType == "" {
		return
	}
	name := strings.TrimSpace(op.Name)
	if name == "" {
		name = op.InstanceID
	}
	title := actionLabel + "：" + name
	status, progress := instanceOperationProgress(op)
	msg := instanceOperationMessage(op)
	if strings.HasPrefix(taskType, "instance.template.") {
		msg = "原操作编号：" + op.ID + "。" + msg
		if op.Status == opCompleted {
			switch op.Action {
			case templateClone, templateEmpty:
				msg += "。模板编号：" + op.TemplateID
			case templateInstantiate:
				msg += "。实例编号：" + op.InstanceID
			}
		}
	}
	errText := ""
	if status == "failed" || status == "interrupted" {
		errText = msg
		if errText == "" {
			if status == "failed" {
				errText = "实例操作未完成，请核对实例状态"
			} else {
				errText = "实例操作结果尚未核实，请勿重复提交"
			}
		}
		msg = ""
	}
	persist, cancel := operationPersist(ctx)
	defer cancel()
	_, err := s.db.SyncExternalTask(persist, store.ExternalTaskUpdate{
		ExternalKey: "instance-op:" + op.ID,
		OwnerID:     op.ActorID,
		TaskType:    taskType,
		Title:       title,
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	})
	s.lifecycleDiagnosticIf(persist, "同步实例异步任务状态失败", err)
}

func instanceOperationMeta(op operationRecord) (taskType, label string) {
	switch op.Action {
	case "create":
		return "instance.create", "创建实例"
	case "edit":
		return "instance.edit", "编辑实例"
	case "start":
		return "instance.start", "启动实例"
	case "stop":
		return "instance.stop", "停止实例"
	case "restart":
		return "instance.restart", "重启实例"
	case "forceStop":
		return "instance.force-stop", "立即终止实例"
	case "expire":
		return "instance.expire", "实例到期停机"
	case "delete":
		label = "删除实例"
		if op.Thorough {
			label = "彻底删除实例"
		}
		if op.Automatic {
			label += "（到期自动）"
		}
		return "instance.delete", label
	case "clone":
		return "instance.clone", "克隆实例"
	default:
		if label := templateOperationLabel(op.Action); label != "" {
			// 业务动作仍对外使用原操作码；任务中心只接受小写类型名。
			return "instance.template." + strings.ToLower(op.Action), label
		}
		return "", ""
	}
}

func instanceOperationProgress(op operationRecord) (status string, progress int) {
	switch op.visibleStatus() {
	case opPending:
		return "queued", 10
	case opRunning:
		if len(op.Steps) == 0 {
			return "running", 40
		}
		done := 0
		for _, step := range op.Steps {
			if step.Status == opCompleted || step.Status == stepPreserved {
				done++
			}
		}
		p := 20 + (done*70)/len(op.Steps)
		if p > 90 {
			p = 90
		}
		return "running", p
	case opCompleted:
		return "succeeded", 100
	case opFailed:
		return "failed", 0
	case opReview:
		if i := nextStep(op); i >= 0 && canRecheckCleanup(op, i) {
			return "running", 20 + (i*70)/len(op.Steps)
		}
		return "interrupted", 0
	default:
		return "running", 30
	}
}

func instanceOperationMessage(op operationRecord) string {
	if !op.Automatic && op.ActorRole != "admin" {
		view := op.view(Actor{User: store.User{ID: op.ActorID, Role: op.ActorRole}})
		return view.Message
	}
	if strings.TrimSpace(op.Message) != "" {
		return op.Message
	}
	switch op.Status {
	case opPending:
		return "已排队，等待向节点派发"
	case opRunning:
		return "节点正在执行原操作"
	case opCompleted:
		return "操作已完成"
	case opFailed:
		return "操作未完成"
	case opReview:
		return "结果待核查，请核对实例状态"
	default:
		return ""
	}
}

func fileOperationTaskUpdate(r fileReceipt) *store.ExternalTaskUpdate {
	if r.ID == "" || r.TransferState != nil || !r.TrackTask {
		return nil
	}
	taskType, actionLabel := fileOpTaskMeta(r.Action)
	if taskType == "" {
		return nil
	}
	if r.BatchCount > 0 && r.Action != "upload" {
		actionLabel = "批量" + actionLabel
	}
	title := fileTaskTitle(actionLabel, r.Name, r.FilePath)
	status, progress, msg, errText := fileOpStatusMapping(r.Status, r.Message)
	return &store.ExternalTaskUpdate{
		ExternalKey: "instance-file-op:" + r.ID,
		OwnerID:     r.ActorID,
		TaskType:    taskType,
		Title:       title,
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	}
}

func (s *Service) syncFileTransferTask(ctx context.Context, r fileReceipt) {
	if r.TransferState == nil || r.UploadBatchID != "" {
		return
	}
	taskType := "instance-file.upload"
	actionLabel := "上传文件"
	if r.Action == "download" {
		taskType = "instance-file.download"
		actionLabel = "下载文件"
	}
	title := fileTaskTitle(actionLabel, r.Name, r.FilePath)
	state := r.TransferState
	progress := transferProgressPercent(state.Status, state.BytesTransferred, state.TotalSize)
	var status, msg, errText string
	switch state.Status {
	case "ready":
		status = "queued"
		msg = "等待文件传输开始"
	case opRunning:
		status = "running"
		msg = "正在传输文件"
	case opCompleted:
		status = "succeeded"
		progress = 100
		msg = state.Message
		if msg == "" {
			msg = "文件传输已完成"
		}
	case opFailed, "expired":
		status = "failed"
		errText = state.Message
		if errText == "" {
			errText = "文件传输未完成"
		}
	default:
		status = "interrupted"
		errText = state.Message
		if errText == "" {
			errText = "文件传输结果待核查，请刷新文件列表确认"
		}
	}
	persist, cancel := operationPersist(ctx)
	defer cancel()
	_, err := s.db.SyncExternalTask(persist, store.ExternalTaskUpdate{
		ExternalKey: "instance-file-transfer:" + r.ID,
		OwnerID:     r.ActorID,
		TaskType:    taskType,
		Title:       title,
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	})
	s.lifecycleDiagnosticIf(persist, "同步文件传输异步任务失败", err)
}

func fileOpTaskMeta(action string) (string, string) {
	switch action {
	case "copy":
		return "instance-file.copy", "复制文件"
	case "move":
		return "instance-file.move", "移动文件"
	case "archive":
		return "instance-file.archive", "压缩文件"
	case "extract":
		return "instance-file.extract", "解压文件"
	case "upload":
		return "instance-file.upload-directories", "准备上传目录"
	case "delete":
		return "instance-file.delete", "删除文件或目录"
	case "setPermissions":
		return "instance-file.permissions", "递归修改文件权限"
	default:
		return "", ""
	}
}

func fileTaskTitle(actionLabel, instanceName, filePath string) string {
	name := strings.TrimSpace(instanceName)
	base := ""
	if p := strings.TrimSpace(filePath); p != "" {
		base = path.Base(p)
		if base == "." || base == "/" {
			base = p
		}
	}
	switch {
	case name != "" && base != "":
		return actionLabel + "：" + name + " · " + base
	case name != "":
		return actionLabel + "：" + name
	case base != "":
		return actionLabel + "：" + base
	default:
		return actionLabel
	}
}

func fileOpStatusMapping(opStatus, rawMsg string) (status string, progress int, msg, errText string) {
	switch opStatus {
	case opPending:
		return "queued", 10, rawMsg, ""
	case opRunning:
		return "running", 50, rawMsg, ""
	case opCompleted:
		return "succeeded", 100, rawMsg, ""
	case opFailed:
		if rawMsg == "" {
			rawMsg = "节点文件任务未完成"
		}
		return "failed", 0, "", rawMsg
	default:
		if rawMsg == "" {
			rawMsg = "节点无法确认文件任务结果，请刷新目录核对"
		}
		return "interrupted", 0, "", rawMsg
	}
}

func transferProgressPercent(status, transferredRaw, totalRaw string) int {
	if status == opCompleted {
		return 100
	}
	transferred, err1 := strconv.ParseUint(transferredRaw, 10, 64)
	total, err2 := strconv.ParseUint(totalRaw, 10, 64)
	if err1 == nil && err2 == nil && total > 0 {
		pct := int((transferred * 99) / total)
		if pct > 99 {
			return 99
		}
		if pct < 5 && status == opRunning {
			return 5
		}
		return pct
	}
	if status == opRunning {
		return 40
	}
	if status == "ready" {
		return 5
	}
	return 0
}
