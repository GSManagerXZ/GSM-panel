package instances

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"sync"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const fileRenewInterval = 5 * time.Second
const fileAPIKeyTransferLimit = time.Hour

type FileTransferInput struct {
	Direction    string `json:"direction"`
	Path         string `json:"path"`
	ScopeVersion string `json:"scopeVersion"`
	Revision     string `json:"revision,omitempty"`
	BatchID      string `json:"batchId,omitempty"`
}

type FileTransferTicket struct {
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type FileTransferView struct {
	Status           string `json:"status"`
	BytesTransferred string `json:"bytesTransferred"`
	TotalSize        string `json:"totalSize,omitempty"`
	Message          string `json:"message,omitempty"`
}

type fileTransferGateway interface {
	CreateFileTransfer(context.Context, string, string, map[string]any, bool, bool, time.Time, time.Time, uint64, string) (instancewire.FileTicket, error)
	FileTransferStatus(context.Context, string, string) (*pb.TransferStatus, error)
}

// targetDeadline 返回本次会话/归属的授权截止时间。实例沿用 StreamExpiry；模板只认会话与节点状态。
func (s *Service) targetDeadline(ctx context.Context, a Actor, t fileTarget) (*time.Time, error) {
	if t.kind != "template" {
		return s.StreamExpiry(ctx, a, t.id)
	}
	n, err := s.db.Node(ctx, t.nodeID)
	if err != nil {
		return nil, err
	}
	if n.Maintenance {
		return nil, store.ErrNodeMaintenance
	}
	var deadline *time.Time
	if a.SessionID != "" {
		until, err := s.db.InstanceSessionUntil(ctx, a.SessionID, a.User.ID)
		if err != nil {
			return nil, err
		}
		if !until.IsZero() {
			deadline = &until
		}
	}
	return deadline, nil
}

func (s *Service) fileTransferDeadline(ctx context.Context, a Actor, t fileTarget, now time.Time) (time.Time, error) {
	deadline, err := s.targetDeadline(ctx, a, t)
	if err != nil {
		return time.Time{}, err
	}
	if store.IsInstanceAPIKeyID(a.SessionID) {
		// Key 不随浏览器会话到期；仍为本次传输设定绝对期限，并继续复查短租约。
		limit := now.Add(fileAPIKeyTransferLimit)
		if deadline == nil || deadline.After(limit) {
			deadline = &limit
		}
	}
	if deadline == nil || deadline.Unix() <= now.Unix() {
		return time.Time{}, fileConflict("本次会话或实例授权即将到期，未受理上传或传输")
	}
	return *deadline, nil
}

func (s *Service) IssueFileTransfer(ctx context.Context, a Actor, id string, in FileTransferInput, securePanel bool) (FileTransferTicket, error) {
	return s.issueFileTransfer(ctx, a, fileRef{Kind: "instance", ID: id}, in, securePanel)
}

func (s *Service) IssueTemplateFileTransfer(ctx context.Context, a Actor, node, id string, in FileTransferInput, securePanel bool) (FileTransferTicket, error) {
	return s.issueFileTransfer(ctx, a, fileRef{Kind: "template", NodeID: node, ID: id}, in, securePanel)
}

func (s *Service) issueFileTransfer(ctx context.Context, a Actor, ref fileRef, in FileTransferInput, securePanel bool) (FileTransferTicket, error) {
	if !filePath(in.Path, false) || (in.Direction != "upload" && in.Direction != "download") {
		return FileTransferTicket{}, catalogInvalid("请选择上传或下载及" + fileTargetLabel(ref) + "内的相对文件路径")
	}
	if directoryBackupPathProtected(in.Path) {
		return FileTransferTicket{}, fileConflict("请通过「存档备份」下载受管备份，不允许普通上传或下载")
	}
	if in.Revision != "" && (in.Direction != "upload" || !fileBatchRevision(in.Revision)) {
		return FileTransferTicket{}, catalogInvalid("仅上传替换可携带预检取得的目标文件版本")
	}
	if in.BatchID != "" && (in.Direction != "upload" || !fileUUID(in.BatchID)) {
		return FileTransferTicket{}, catalogInvalid("只有上传可以携带原上传批次编号")
	}
	_, ok := s.wire.(fileTransferGateway)
	if !ok {
		return FileTransferTicket{}, fileConflict("面板未配置节点文件传输")
	}
	defer s.targetLock(ref)()
	ctx, checkNode := nodes.WithFileAccess(ctx)
	t, bound, err := s.fileTargetRoot(ctx, a, ref, in.Direction == "upload")
	if err != nil {
		return FileTransferTicket{}, err
	}
	if err := bound.check(t.id, in.ScopeVersion); err != nil {
		return FileTransferTicket{}, err
	}
	if in.Revision != "" && bound.batchVersion != 1 {
		return FileTransferTicket{}, fileConflict("当前节点不支持上传替换；请更新文件管理组件")
	}
	if in.Direction == "upload" {
		if e := s.saveTargetWriteGuard(ctx, ref, in.Path); e != nil {
			return FileTransferTicket{}, e
		}
	}
	return s.issueTargetTransfer(ctx, a, t, bound, in, securePanel, 0, s.targetWire(t), checkNode)
}

// issueBoundTransfer 保持实例备份与存档特用票据的既有调用形状；内部按实例目标处理，
// 同样记录文件作用域串，供模板维护按 scope 退休旧票据。
func (s *Service) issueBoundTransfer(ctx context.Context, a Actor, r Record, bound fileScope, in FileTransferInput, securePanel bool, maxBytes uint64, wire Gateway, checkNode func() error) (FileTransferTicket, error) {
	return s.issueTargetTransfer(ctx, a, instanceFileTarget(r), bound, in, securePanel, maxBytes, wire, checkNode)
}

func (s *Service) issueTargetTransfer(ctx context.Context, a Actor, t fileTarget, bound fileScope, in FileTransferInput, securePanel bool, maxBytes uint64, wire Gateway, checkNode func() error) (FileTransferTicket, error) {
	id := t.id
	if in.Direction == "upload" {
		if err := s.targetStorageWrite(ctx, t); err != nil {
			return FileTransferTicket{}, err
		}
	}
	gateway, ok := wire.(fileTransferGateway)
	if !ok {
		return FileTransferTicket{}, ErrConflict
	}
	now := s.now()
	deadline, err := s.fileTransferDeadline(ctx, a, t, now)
	if err != nil {
		return FileTransferTicket{}, err
	}
	var bytesPerSecond uint64
	if in.Direction == "download" && a.User.Role == "user" {
		limit, err := s.db.NodeUserFileDownloadLimit(ctx, t.nodeID)
		if err != nil {
			s.lifecycleDiagnosticIf(ctx, "读取节点的普通用户文件下载限速失败", err)
			return FileTransferTicket{}, fileConflict("无法读取所属节点的普通用户文件下载限速，未签发票据；请检查节点登记或稍后重试")
		}
		bytesPerSecond = uint64(limit) * 1024
	}
	receipt := newFileReceipt(a, t, uuid.NewString(), in.Direction)
	receipt.FilePath = in.Path
	receipt.Scope = bound.scopeVersion(id)
	if in.BatchID != "" {
		batch, err := s.activeUploadBatch(ctx, a, t, in.ScopeVersion, in.BatchID)
		if err != nil {
			return FileTransferTicket{}, err
		}
		files := batch.UploadBatch.Files
		index := slices.IndexFunc(files, func(file FileUploadItem) bool { return file.Path == in.Path })
		if index < 0 {
			return FileTransferTicket{}, fileConflict("此文件未登记在原上传批次中，未签发票据")
		}
		if batch.TransferUntil.Before(deadline) {
			deadline = batch.TransferUntil
		}
		receipt.ID, receipt.UploadBatchID = files[index].ID, in.BatchID
		receipt.TransferState = &FileTransferView{Status: uploadIssuing, BytesTransferred: "0"}
		// 先占用原文件的唯一回执，签票响应丢失时禁止其他请求重新签票。
		receipt.TransferUntil = now.Add(2 * time.Minute)
		persist, cancel := operationPersist(ctx)
		inserted, err := s.addFileReceipt(persist, receipt, now.Add(30*24*time.Hour), nil)
		cancel()
		if err != nil || !inserted {
			return FileTransferTicket{}, fileConflict("批次已结束、文件已有原回执或无法保留编号；请查原批次，未重新签票")
		}
		defer func() {
			if receipt.TransferID == "" {
				s.finishFileTransfer(ctx, &receipt, opFailed, "未交付上传票据，浏览器未发送此文件；请核对原批次后重试")
			}
		}()
	}
	var granted instancewire.FileTicket
	if maxBytes > 0 {
		limited, ok := wire.(interface {
			CreateLimitedFileTransfer(context.Context, string, string, map[string]any, bool, bool, time.Time, time.Time, uint64, uint64, string) (instancewire.FileTicket, error)
		})
		if !ok {
			return FileTransferTicket{}, ErrConflict
		}
		granted, err = limited.CreateLimitedFileTransfer(ctx, t.nodeID, in.Path, bound.binding, in.Direction == "upload", securePanel, now, deadline, bytesPerSecond, maxBytes, in.Revision)
	} else {
		granted, err = gateway.CreateFileTransfer(ctx, t.nodeID, in.Path, bound.binding, in.Direction == "upload", securePanel, now, deadline, bytesPerSecond, in.Revision)
	}
	if errors.Is(err, instancewire.ErrFileMixedContent) || errors.Is(err, instancewire.ErrFileDownloadRateUnsupported) {
		return FileTransferTicket{}, fileConflict(err.Error())
	}
	if err != nil {
		return FileTransferTicket{}, err
	}
	receipt.TransferID, receipt.TransferUntil = granted.ID, deadline
	receipt.TransferState = &FileTransferView{Status: "ready", BytesTransferred: "0"}
	receipt.OS, receipt.Canonical = bound.os, bound.canonical
	persist, cancel := operationPersist(ctx)
	defer cancel()
	abandon := func() {
		_ = s.controlFileTransfer(persist, receipt, "Revoke")
		receipt.TransferID = ""
	}
	if err := s.checkTargetAccess(ctx, a, t); err != nil {
		abandon()
		return FileTransferTicket{}, err
	}
	if err := checkNode(); err != nil {
		abandon()
		return FileTransferTicket{}, err
	}
	next := new(s.now().Add(fileRenewInterval))
	var saved bool
	if in.BatchID == "" {
		saved, err = s.addFileReceipt(persist, receipt, deadline.Add(15*time.Minute), next)
	} else {
		err = s.saveFileReceipt(persist, receipt, next)
		saved = err == nil
	}
	if !saved || err != nil {
		abandon()
		return FileTransferTicket{}, fileConflict("无法保存原传输编号，未交付票据")
	}
	s.syncFileTransferTask(persist, receipt)
	if in.Direction == "upload" {
		s.fileAudit(persist, receipt, "issueUpload", "issued")
	}
	url := granted.URL
	if granted.Proxy != nil {
		s.rememberFileProxyTicket(receipt.ID, granted)
		url = fileTransferContentPath(t, receipt.ID)
	}
	return FileTransferTicket{ID: receipt.ID, URL: url, ExpiresAt: granted.ExpiresAt}, nil
}

// fileTransferContentPath 是签发代理票据时返回的相对面板地址；实例与模板路径互不通用。
func fileTransferContentPath(t fileTarget, op string) string {
	if t.kind == "template" {
		return "/api/v1/nodes/" + t.nodeID + "/instance-templates/" + t.id + "/files/transfers/" + op + "/content"
	}
	return "/api/v1/instances/" + t.id + "/files/transfers/" + op + "/content"
}

func (s *Service) TransferStatus(ctx context.Context, a Actor, id, operation string) (FileTransferView, error) {
	defer s.lock("file-receipt:" + operation)()
	if err := s.CheckAccess(ctx, a, id); err != nil {
		return FileTransferView{}, err
	}
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileTransferView{}, err
	}
	if r.targetKind() != "instance" || r.Instance != id || r.ActorID != a.User.ID || r.TransferState == nil {
		return FileTransferView{}, ErrNotFound
	}
	view, err := s.transferObservation(ctx, r)
	return view, errors.Join(err, s.CheckAccess(ctx, a, id))
}

// TemplateFileTransferStatus 只按原编号核对模板文件传输状态，不重签票据、不接受跨目标或跨节点查询。
func (s *Service) TemplateFileTransferStatus(ctx context.Context, a Actor, node, id, operation string) (FileTransferView, error) {
	if err := a.check(true); err != nil {
		return FileTransferView{}, err
	}
	defer s.lock("file-receipt:" + operation)()
	r, err := s.readFileReceipt(ctx, operation)
	if err != nil {
		return FileTransferView{}, err
	}
	if !r.targets(fileRef{Kind: "template", NodeID: node, ID: id}) || r.ActorID != a.User.ID || r.TransferState == nil {
		return FileTransferView{}, ErrNotFound
	}
	return s.transferObservation(ctx, r)
}

func (s *Service) transferObservation(ctx context.Context, r fileReceipt) (FileTransferView, error) {
	if r.TransferState.Status == uploadIssuing {
		return FileTransferView{Status: opReview, BytesTransferred: "0", Message: "尚未确认签票，请核对原上传批次"}, nil
	}
	if !transferFinished(r.TransferState.Status) {
		var ok bool
		r, ok = s.observeFileTransfer(ctx, r, false)
		if !ok {
			return FileTransferView{Status: opReview, BytesTransferred: r.TransferState.BytesTransferred, Message: "传输结果未核实；请查询原编号，不要另行上传"}, nil
		}
	}
	return *r.TransferState, nil
}

func transferFinished(state string) bool { return state != "ready" && state != opRunning }

func (s *Service) observeFileTransfer(ctx context.Context, r fileReceipt, mirrorProgress bool) (fileReceipt, bool) {
	gateway, ok := s.receiptWire(r).(fileTransferGateway)
	if !ok {
		return r, false
	}
	node, err := gateway.FileTransferStatus(ctx, r.Node, r.TransferID)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			s.finishFileTransfer(ctx, &r, opReview, "节点已无原传输回执，请在文件列表核对目标")
			return r, true
		}
		return r, false
	}
	view := FileTransferView{BytesTransferred: strconv.FormatUint(node.GetBytesTransferred(), 10)}
	if node.TotalSize != nil {
		view.TotalSize = strconv.FormatUint(node.GetTotalSize(), 10)
	}
	r.TransferState = &view
	switch node.GetState() {
	case pb.TransferState_TRANSFER_STATE_READY:
		view.Status = "ready"
		if mirrorProgress {
			s.syncFileTransferTask(ctx, r)
		}
	case pb.TransferState_TRANSFER_STATE_IN_PROGRESS:
		view.Status = opRunning
		// 浏览器按秒采样只读最新字节；在途任务卡由原续租周期更新。
		if mirrorProgress {
			s.syncFileTransferTask(ctx, r)
		}
	case pb.TransferState_TRANSFER_STATE_COMPLETE:
		s.finishFileTransfer(ctx, &r, opCompleted, "节点已确认传输完成")
	case pb.TransferState_TRANSFER_STATE_FAILED:
		message := "节点未完成传输；请检查网络、目录权限和是否已有同名文件"
		if reason := knownFileReason(node.GetError()); reason != "" {
			message = reason
		} else if node.GetError() == "实例传输已撤销" {
			message = "会话、实例授权或节点连接状态已变化，传输已撤销；请核对目标"
		}
		s.finishFileTransfer(ctx, &r, opFailed, message)
	case pb.TransferState_TRANSFER_STATE_EXPIRED:
		s.finishFileTransfer(ctx, &r, "expired", "传输票据已过期或已撤销，未确认传输")
	case pb.TransferState_TRANSFER_STATE_OUTCOME_UNKNOWN:
		s.finishFileTransfer(ctx, &r, opReview, "节点无法确认传输是否发布；请按原编号核对目标，不要重新传输")
	default:
		s.finishFileTransfer(ctx, &r, opReview, "节点无法确认传输结果；请刷新列表核对原目标，不要重复提交")
	}
	return r, true
}

func (s *Service) finishFileTransfer(ctx context.Context, r *fileReceipt, outcome, message string) {
	r.TransferState.Status, r.TransferState.Message = outcome, message
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err := s.saveFileReceipt(persist, *r, nil); err != nil {
		s.lifecycleDiagnosticIf(persist, "保存传输状态失败", err)
		return
	}
	s.syncFileTransferTask(persist, *r)
	if r.Action == "upload" {
		s.fileAudit(persist, *r, "finishUpload", outcome)
	}
}

func (s *Service) controlFileTransfer(ctx context.Context, r fileReceipt, verb string) error {
	_, err := s.receiptWire(r).Call(ctx, r.Node, instancewire.Files, "file.instanceTransfer"+verb, uuid.NewString(), map[string]any{"transferId": r.TransferID})
	return err
}

func (s *Service) fileTransferAuthorized(ctx context.Context, r fileReceipt) bool {
	u, err := s.db.InstanceUser(ctx, r.ActorID)
	if err != nil || u.Role != r.ActorRole || !s.now().Before(r.TransferUntil) {
		return false
	}
	a := Actor{User: u, SessionID: r.Session, Recheck: func() error { return s.db.CheckInstanceSession(ctx, r.Session, u.ID) }}
	if r.targetKind() == "template" {
		return s.templateTransferAuthorized(ctx, a, r)
	}
	fresh, err := s.authorized(ctx, a, r.Instance, false)
	if err != nil || fresh.WorkDir != r.WorkDir || fresh.NodeID != r.Node || fresh.Deleting {
		return false
	}
	if r.Action == "upload" && s.checkStorageWrite(ctx, fresh) != nil {
		return false
	}
	// 实例按模板更新、重装或克隆的持久占用生效后，原票据不再续租、领取或写入。
	if busy, err := s.instanceTemplateWriteBusy(ctx, r.Instance); err != nil || busy {
		return false
	}
	if deadline, err := s.StreamExpiry(ctx, a, r.Instance); err != nil || (deadline == nil && !store.IsInstanceAPIKeyID(r.Session)) || (deadline != nil && deadline.Before(r.TransferUntil)) {
		// 缩短期限时撤销旧票，不让旧票活到缩短后的截止时刻。
		return false
	}
	return u.Role == "admin" || s.checkFileSharing(ctx, a, fresh, fileScope{os: r.OS, canonical: r.Canonical}) == nil
}

// templateTransferAuthorized 只沿签发时的节点登记与模板作用域复核；模式、权限或目录对象变化即停止续租。
func (s *Service) templateTransferAuthorized(ctx context.Context, a Actor, r fileReceipt) bool {
	if r.Registration == "" || r.Scope == "" {
		return false
	}
	n, err := s.db.Node(ctx, r.Node)
	if err != nil || n.Maintenance || n.Registration != r.Registration {
		return false
	}
	row, dir, err := s.authorizeTemplateFiles(ctx, a, r.Node, r.Instance, r.Action == "upload")
	if err != nil || row.ID != r.Instance || row.NodeID != r.Node || row.Registration != r.Registration || dir.Binding == nil {
		return false
	}
	if r.Scope != FileScopeVersion("template", r.Node, r.Instance, dir.Binding) {
		return false
	}
	if deadline, err := s.targetDeadline(ctx, a, fileTarget{kind: "template", id: r.Instance, nodeID: r.Node}); err != nil ||
		(deadline == nil && !store.IsInstanceAPIKeyID(r.Session)) || (deadline != nil && deadline.Before(r.TransferUntil)) {
		return false
	}
	return true
}

// receiptNodeCurrent 判断能否按回执向原登记节点撤销/核对；原实例或原登记已解除时不联系新登记。
func (s *Service) receiptNodeCurrent(ctx context.Context, r fileReceipt) bool {
	if r.targetKind() == "template" {
		n, err := s.db.Node(ctx, r.Node)
		return err == nil && !n.Maintenance && r.Registration != "" && n.Registration == r.Registration
	}
	fresh, err := s.load(ctx, r.Instance)
	return err == nil && fresh.NodeID == r.Node
}

func (s *Service) renewFileTransfer(ctx context.Context, id string) {
	defer s.lock("file-receipt:" + id)()
	r, err := s.readFileReceipt(ctx, id)
	if err != nil || r.TransferState == nil || transferFinished(r.TransferState.Status) {
		return
	}
	if !s.fileTransferAuthorized(ctx, r) {
		// 原实例登记已解除时不联系节点；即使节点重新登记，旧票也只等短租约到期。
		s.fileProxyTickets.Delete(id)
		if s.receiptNodeCurrent(ctx, r) {
			_ = s.controlFileTransfer(ctx, r, "Revoke")
			if checked, ok := s.observeFileTransfer(ctx, r, false); ok && transferFinished(checked.TransferState.Status) {
				return
			}
		}
		s.finishFileTransfer(ctx, &r, opReview, "传输已停止续租；发布结果未确认，请核对文件")
		return
	}
	r, known := s.observeFileTransfer(ctx, r, true)
	if known && transferFinished(r.TransferState.Status) {
		return
	}
	if known && s.fileTransferAuthorized(ctx, r) {
		_ = s.controlFileTransfer(ctx, r, "Renew")
	}
	s.lifecycleDiagnosticIf(ctx, "保存传输续租计划失败", s.saveFileReceipt(ctx, r, new(s.now().Add(fileRenewInterval))))
}

// 与实例生命周期独立运行，避免节点游戏查询变慢时堵住文件传输的续租。
func (s *Service) runFileReceipts(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	repairPending := true
	for ctx.Err() == nil {
		wake := s.Changes()
		if repairPending {
			err := s.repairFileOperationTasks(ctx)
			repairPending = err != nil
			s.lifecycleDiagnosticIf(ctx, "恢复文件任务中心状态失败", err)
		}
		if rows, err := s.db.DueInstanceFileReceipts(ctx, s.now()); err == nil {
			var group sync.WaitGroup
			lanes := make(chan struct{}, 16)
			for _, data := range rows {
				var r fileReceipt
				if json.Unmarshal(data, &r) != nil {
					continue
				}
				lanes <- struct{}{}
				group.Go(func() {
					defer func() { <-lanes }()
					if r.UploadBatch != nil {
						_, err := s.reconcileUploadBatch(ctx, r.ID)
						s.lifecycleDiagnosticIf(ctx, "核对上传批次状态失败", err)
					} else if r.TransferState != nil {
						s.renewFileTransfer(ctx, r.ID)
					} else if r.CheckTask {
						defer s.lock("file-receipt:" + r.ID)()
						if fresh, err := s.readFileReceipt(ctx, r.ID); err == nil && fresh.CheckTask {
							s.observeFileTask(ctx, fresh, true)
						}
					}
				})
			}
			group.Wait()
		} else {
			s.lifecycleDiagnosticIf(ctx, "读取待续租文件传输失败", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-wake:
		}
	}
}
