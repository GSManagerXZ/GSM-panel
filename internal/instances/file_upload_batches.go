package instances

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const (
	maxUploadFiles = 100
	uploadIssuing  = "issuing"
)

type FileUploadBatchInput struct {
	RequestID           string   `json:"requestId"`
	ScopeVersion        string   `json:"scopeVersion"`
	Paths               []string `json:"paths"`
	DirectoryRequestIDs []string `json:"directoryRequestIds,omitempty"`
}

type FileUploadItem struct {
	Path   string `json:"path"`
	ID     string `json:"id,omitempty"`
	Status string `json:"status"`
}

type fileUploadBatch struct {
	ScopeVersion        string
	Files               []FileUploadItem
	DirectoryRequestIDs []string
	Closed              bool
}

func (b *fileUploadBatch) hasDirectoryRequest(id string) bool {
	return slices.Contains(b.DirectoryRequestIDs, id)
}

func (in FileUploadBatchInput) validate() error {
	if len(in.Paths) > maxUploadFiles {
		return catalogInvalid("每批最多上传 100 个文件；请先压缩再上传")
	}
	if !fileUUID(in.RequestID) || len(in.Paths) == 0 && len(in.DirectoryRequestIDs) == 0 {
		return catalogInvalid("上传批次须提供 UUID v4 及至少一个待上传文件或目录准备操作")
	}
	paths := make(map[string]bool, len(in.Paths))
	for _, path := range in.Paths {
		if !filePath(path, false) || paths[path] {
			return catalogInvalid("上传批次须登记互不重复的实例内相对文件路径")
		}
		paths[path] = true
	}
	ids := map[string]bool{in.RequestID: true}
	for _, id := range in.DirectoryRequestIDs {
		if !fileUUID(id) || ids[id] {
			return catalogInvalid("每个目录准备操作须使用独立的 UUID v4")
		}
		ids[id] = true
	}
	return nil
}

func (s *Service) CreateFileUploadBatch(ctx context.Context, a Actor, id string, in FileUploadBatchInput) (FileOperationView, error) {
	return s.createFileUploadBatch(ctx, a, fileRef{Kind: "instance", ID: id}, in)
}

func (s *Service) CreateTemplateFileUploadBatch(ctx context.Context, a Actor, node, id string, in FileUploadBatchInput) (FileOperationView, error) {
	return s.createFileUploadBatch(ctx, a, fileRef{Kind: "template", NodeID: node, ID: id}, in)
}

func (s *Service) createFileUploadBatch(ctx context.Context, a Actor, ref fileRef, in FileUploadBatchInput) (FileOperationView, error) {
	if err := in.validate(); err != nil {
		return FileOperationView{}, err
	}
	payload, _ := json.Marshal(in)
	digest := sha256.Sum256(payload)
	defer s.targetLock(ref)()
	if err := s.checkFileTargetAccess(ctx, a, ref); err != nil {
		return FileOperationView{}, err
	}
	readExisting := func() (FileOperationView, error) {
		previous, err := s.readFileReceipt(ctx, in.RequestID)
		if err != nil {
			return FileOperationView{}, err
		}
		if previous.UploadBatch == nil || !previous.targets(ref) || previous.ActorID != a.User.ID ||
			previous.Session != a.SessionID || previous.RequestDigest != digest {
			return FileOperationView{}, fileConflict("批次编号已使用；未登记新的上传批次")
		}
		previous.BatchClosed = new(previous.UploadBatch.Closed)
		return previous.FileOperationView, nil
	}
	if previous, err := readExisting(); !errors.Is(err, ErrNotFound) {
		return previous, err
	}
	ctx, checkNode := nodes.WithFileAccess(ctx)
	t, bound, err := s.fileTargetRoot(ctx, a, ref, true)
	if err != nil {
		return FileOperationView{}, err
	}
	if err := bound.check(t.id, in.ScopeVersion); err != nil {
		return FileOperationView{}, err
	}
	if err := s.targetStorageWrite(ctx, t); err != nil {
		return FileOperationView{}, err
	}
	if len(in.DirectoryRequestIDs) > 0 && bound.batchVersion != 1 {
		return FileOperationView{}, fileConflict("当前节点不支持批量准备上传目录；请更新文件管理组件")
	}
	if err := s.saveTargetWriteGuard(ctx, ref, in.Paths...); err != nil {
		return FileOperationView{}, err
	}
	now := s.now()
	deadline, err := s.fileTransferDeadline(ctx, a, t, now)
	if err != nil {
		return FileOperationView{}, err
	}
	batch := newFileReceipt(a, t, in.RequestID, "uploadBatch")
	batch.Scope = bound.scopeVersion(t.id)
	batch.RequestDigest, batch.TransferUntil = digest, deadline
	batch.Status, batch.Message = opPending, "等待开始批量上传"
	batch.UploadBatch = &fileUploadBatch{ScopeVersion: in.ScopeVersion, DirectoryRequestIDs: in.DirectoryRequestIDs}
	for _, path := range in.Paths {
		batch.UploadBatch.Files = append(batch.UploadBatch.Files, FileUploadItem{Path: path, ID: uuid.NewString()})
	}
	if err := checkNode(); err != nil {
		return FileOperationView{}, err
	}
	persist, cancel := operationPersist(ctx)
	defer cancel()
	inserted, err := s.addFileReceipt(persist, batch, now.Add(30*24*time.Hour), &now)
	if err != nil {
		return FileOperationView{}, err
	}
	if !inserted {
		return readExisting()
	}
	s.fileAudit(persist, batch, "createUploadBatch", batch.Status)
	view, err := s.reconcileUploadBatch(persist, batch.ID)
	if err != nil {
		s.lifecycleDiagnosticIf(persist, "同步上传批次异步任务失败", err)
		return batch.FileOperationView, nil
	}
	return view, nil
}

func (s *Service) activeUploadBatch(ctx context.Context, a Actor, t fileTarget, scope, id string) (fileReceipt, error) {
	batch, err := s.readFileReceipt(ctx, id)
	if err != nil {
		return fileReceipt{}, err
	}
	if batch.UploadBatch == nil || batch.ActorID != a.User.ID || batch.Session != a.SessionID || !batch.targets(t.ref()) {
		return fileReceipt{}, ErrNotFound
	}
	if batch.Node != t.nodeID || batch.WorkDir != t.workDir || batch.UploadBatch.ScopeVersion != scope {
		return fileReceipt{}, ErrFileScope
	}
	if batch.UploadBatch.Closed || !s.now().Before(batch.TransferUntil) {
		return fileReceipt{}, fileConflict("原批次已结束提交或授权已过期，请先按原编号核对结果")
	}
	return batch, nil
}

func (s *Service) FinishFileUploadBatch(ctx context.Context, a Actor, id, operation string) (FileOperationView, error) {
	if err := s.CheckAccess(ctx, a, id); err != nil {
		return FileOperationView{}, err
	}
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileOperationView{}, err
	}
	if r.UploadBatch == nil || r.targetKind() != "instance" || r.Instance != id || r.ActorID != a.User.ID {
		return FileOperationView{}, ErrNotFound
	}
	return s.finishUploadBatch(ctx, a, r)
}

func (s *Service) FinishTemplateFileUploadBatch(ctx context.Context, a Actor, node, id, operation string) (FileOperationView, error) {
	if err := a.check(true); err != nil {
		return FileOperationView{}, err
	}
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileOperationView{}, err
	}
	if r.UploadBatch == nil || !r.targets(fileRef{Kind: "template", NodeID: node, ID: id}) || r.ActorID != a.User.ID {
		return FileOperationView{}, ErrNotFound
	}
	return s.finishUploadBatch(ctx, a, r)
}

func (s *Service) finishUploadBatch(ctx context.Context, a Actor, r fileReceipt) (FileOperationView, error) {
	persist, cancel := operationPersist(ctx)
	defer cancel()
	closed, err := s.db.CloseInstanceUploadBatch(persist, r.ID)
	if err != nil {
		return FileOperationView{}, err
	}
	if closed {
		r.IP, r.Session = a.IP, a.SessionID
		s.fileAudit(persist, r, "finishUploadBatch", "closed")
	}
	return s.reconcileUploadBatch(persist, r.ID)
}

// 只聚合已保存的原回执。同步失败由既有文件回执调度重查，不派发节点操作。
func (s *Service) reconcileUploadBatch(ctx context.Context, id string) (FileOperationView, error) {
	for range 4 {
		now := s.now()
		old, err := s.db.InstanceFileReceipt(ctx, id, now)
		if err != nil {
			return FileOperationView{}, err
		}
		var r fileReceipt
		if err := json.Unmarshal(old, &r); err != nil || r.UploadBatch == nil {
			return FileOperationView{}, fileConflict("无法读取原上传批次")
		}
		b := r.UploadBatch
		if !b.Closed && !now.Before(r.TransferUntil) {
			if _, err := s.db.CloseInstanceUploadBatch(ctx, id); err != nil {
				return FileOperationView{}, err
			}
			continue
		}
		ids := slices.Clone(b.DirectoryRequestIDs)
		for _, file := range b.Files {
			ids = append(ids, file.ID)
		}
		keys, _ := json.Marshal(ids)
		rows, err := s.db.InstanceUploadChildren(ctx, keys)
		if err != nil {
			return FileOperationView{}, err
		}
		children := make(map[string]fileReceipt, len(rows))
		for _, data := range rows {
			var child fileReceipt
			if err := json.Unmarshal(data, &child); err != nil {
				return FileOperationView{}, err
			}
			if child.UploadBatchID == id {
				children[child.ID] = child
			}
		}
		view, progress, terminal := uploadBatchView(r, children, now)
		var next *time.Time
		if !terminal {
			next = new(now.Add(fileRenewInterval))
		}
		if terminal && r.Status == view.Status && r.Message == view.Message {
			return view, nil
		}
		r.Status, r.Message = view.Status, view.Message
		data, err := json.Marshal(r)
		if err != nil {
			return FileOperationView{}, err
		}
		status, _, _, errText := fileOpStatusMapping(view.Status, view.Message)
		if errText != "" {
			errText += "。批次编号 " + id
		}
		err = s.db.UpdateInstanceUploadBatch(ctx, id, old, data, next, store.ExternalTaskUpdate{
			ExternalKey: "instance-file-op:" + id, OwnerID: r.ActorID, TaskType: "instance-file.upload-batch",
			Title: fileTaskTitle("批量上传文件", r.Name, ""), Status: status, Progress: progress, Message: view.Message, Error: errText,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return view, err
		}
	}
	return FileOperationView{}, fileConflict("上传批次状态正在更新，请按原编号再查一次")
}

func uploadBatchView(r fileReceipt, children map[string]fileReceipt, now time.Time) (FileOperationView, int, bool) {
	b := r.UploadBatch
	view := FileOperationView{ID: r.ID, BatchClosed: new(b.Closed), DirectoryRequestIDs: b.DirectoryRequestIDs}
	var done, failed, review, waiting, missing int
	missingStatus := opPending
	if b.Closed {
		missingStatus = "notSubmitted"
	}
	count := func(status string) {
		switch status {
		case opCompleted:
			done++
		case opPending, opRunning, "ready":
			waiting++
		case opReview:
			review++
		case "notSubmitted":
			missing++
		default:
			failed++
		}
	}
	completedFiles := 0
	for _, item := range b.Files {
		if child := children[item.ID]; child.TransferState != nil {
			item.Status = child.TransferState.Status
			if item.Status == uploadIssuing {
				item.Status = opPending
				if !now.Before(child.TransferUntil) {
					item.Status = opReview
				}
			}
		} else {
			item.ID, item.Status = "", missingStatus
		}
		if item.Status == opCompleted {
			completedFiles++
		}
		count(item.Status)
		view.Uploads = append(view.Uploads, item)
	}
	for _, id := range b.DirectoryRequestIDs {
		child, ok := children[id]
		switch {
		case !ok:
			count(missingStatus)
		case child.Status == opReview && child.CheckTask && now.Before(r.TransferUntil):
			count(opPending)
		default:
			count(child.Status)
		}
	}
	total := len(b.Files) + len(b.DirectoryRequestIDs)
	progress := 100 * (total - waiting) / total
	view.Message = fmt.Sprintf("已确认上传 %d / %d 个文件", completedFiles, len(b.Files))
	if waiting != 0 {
		view.Status = opRunning
		if len(children) == 0 {
			view.Status = opPending
			view.Message = "等待开始批量上传"
		}
		return view, progress, false
	}
	switch {
	case review != 0:
		view.Status = opReview
	case failed+missing != 0:
		view.Status = opFailed
	default:
		view.Status = opCompleted
	}
	if len(b.DirectoryRequestIDs) > 0 {
		view.Message += fmt.Sprintf("，确认完成 %d / %d 组目录准备", done-completedFiles, len(b.DirectoryRequestIDs))
	}
	if review+failed+missing != 0 {
		view.Message += fmt.Sprintf("；%d 项失败、%d 项未提交、%d 项待核查，请按原回执核对", failed, missing, review)
	}
	return view, progress, true
}
