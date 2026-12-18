package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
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

func (s *Service) IssueFileTransfer(ctx context.Context, a Actor, id string, in FileTransferInput, securePanel bool) (FileTransferTicket, error) {
	if !filePath(in.Path, false) || (in.Direction != "upload" && in.Direction != "download") {
		return FileTransferTicket{}, catalogInvalid("请选择上传或下载及实例内的相对文件路径")
	}
	if in.Revision != "" && (in.Direction != "upload" || !fileBatchRevision(in.Revision)) {
		return FileTransferTicket{}, catalogInvalid("仅上传替换可携带预检取得的目标文件版本")
	}
	gateway, ok := s.wire.(fileTransferGateway)
	if !ok {
		return FileTransferTicket{}, fileConflict("面板未配置节点文件传输")
	}
	defer s.lock(id)()
	r, bound, err := s.fileRoot(ctx, a, id)
	if err != nil {
		return FileTransferTicket{}, err
	}
	if err := bound.check(id, in.ScopeVersion); err != nil {
		return FileTransferTicket{}, err
	}
	if in.Revision != "" && bound.batchVersion != 1 {
		return FileTransferTicket{}, fileConflict("当前节点不支持上传替换；请更新文件管理组件")
	}
	deadline, err := s.StreamExpiry(ctx, a, id)
	if err != nil {
		return FileTransferTicket{}, err
	}
	now := s.now()
	if store.IsInstanceAPIKeyID(a.SessionID) {
		// Key 不随浏览器会话到期；仍为本次传输设定绝对期限，并继续复查短租约。
		limit := now.Add(fileAPIKeyTransferLimit)
		if deadline == nil || deadline.After(limit) {
			deadline = &limit
		}
	}
	if deadline == nil || deadline.Unix() <= now.Unix() {
		return FileTransferTicket{}, fileConflict("本次会话或实例授权即将到期，未签发传输票据")
	}
	var bytesPerSecond uint64
	if in.Direction == "download" && a.User.Role == "user" {
		limit, err := s.db.NodeUserFileDownloadLimit(ctx, r.NodeID)
		if err != nil {
			s.lifecycleDiagnosticIf(ctx, "读取节点的普通用户文件下载限速失败", err)
			return FileTransferTicket{}, fileConflict("无法读取所属节点的普通用户文件下载限速，未签发票据；请检查节点登记或稍后重试")
		}
		bytesPerSecond = uint64(limit) * 1024
	}
	receipt := newFileReceipt(a, r, uuid.NewString(), in.Direction)
	receipt.FilePath = in.Path
	granted, err := gateway.CreateFileTransfer(ctx, r.NodeID, in.Path, bound.binding, in.Direction == "upload", securePanel, now, *deadline, bytesPerSecond, in.Revision)
	if errors.Is(err, instancewire.ErrFileMixedContent) || errors.Is(err, instancewire.ErrFileDownloadRateUnsupported) {
		return FileTransferTicket{}, fileConflict(err.Error())
	}
	if err != nil {
		return FileTransferTicket{}, err
	}
	receipt.TransferID, receipt.TransferUntil = granted.ID, *deadline
	receipt.TransferState = &FileTransferView{Status: "ready", BytesTransferred: "0"}
	receipt.OS, receipt.Canonical = bound.os, bound.canonical
	persist, cancel := operationPersist(ctx)
	defer cancel()
	abandon := func() { s.controlFileTransfer(persist, receipt, "Revoke") }
	if err := s.CheckAccess(ctx, a, id); err != nil {
		abandon()
		return FileTransferTicket{}, err
	}
	if inserted, err := s.addFileReceipt(persist, receipt, deadline.Add(15*time.Minute), new(now.Add(fileRenewInterval))); err != nil || !inserted {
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
		url = "/api/v1/instances/" + id + "/files/transfers/" + receipt.ID + "/content"
	}
	return FileTransferTicket{ID: receipt.ID, URL: url, ExpiresAt: granted.ExpiresAt}, nil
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
	if r.Instance != id || r.ActorID != a.User.ID || r.TransferState == nil {
		return FileTransferView{}, ErrNotFound
	}
	if !transferFinished(r.TransferState.Status) {
		var ok bool
		r, ok = s.observeFileTransfer(ctx, r)
		if !ok {
			return FileTransferView{Status: opReview, BytesTransferred: r.TransferState.BytesTransferred, Message: "传输结果未核实；请查询原编号，不要另行上传"}, s.CheckAccess(ctx, a, id)
		}
	}
	return *r.TransferState, s.CheckAccess(ctx, a, id)
}

func transferFinished(state string) bool { return state != "ready" && state != opRunning }

func (s *Service) observeFileTransfer(ctx context.Context, r fileReceipt) (fileReceipt, bool) {
	gateway, ok := s.wire.(fileTransferGateway)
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
		s.syncFileTransferTask(ctx, r)
	case pb.TransferState_TRANSFER_STATE_IN_PROGRESS:
		view.Status = opRunning
		s.syncFileTransferTask(ctx, r)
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
	_, err := s.wire.Call(ctx, r.Node, instancewire.Files, "file.instanceTransfer"+verb, uuid.NewString(), map[string]any{"transferId": r.TransferID})
	return err
}

func (s *Service) fileTransferAuthorized(ctx context.Context, r fileReceipt) bool {
	u, err := s.db.InstanceUser(ctx, r.ActorID)
	if err != nil || u.Role != r.ActorRole || !s.now().Before(r.TransferUntil) {
		return false
	}
	a := Actor{User: u, SessionID: r.Session, Recheck: func() error { return s.db.CheckInstanceSession(ctx, r.Session, u.ID) }}
	fresh, err := s.authorized(ctx, a, r.Instance, false)
	if err != nil || fresh.WorkDir != r.WorkDir || fresh.NodeID != r.Node || fresh.Deleting {
		return false
	}
	if deadline, err := s.StreamExpiry(ctx, a, r.Instance); err != nil || (deadline == nil && !store.IsInstanceAPIKeyID(r.Session)) || (deadline != nil && deadline.Before(r.TransferUntil)) {
		// 缩短期限时撤销旧票，不让旧票活到缩短后的截止时刻。
		return false
	}
	return u.Role == "admin" || s.checkFileSharing(ctx, a, fresh, fileScope{os: r.OS, canonical: r.Canonical}) == nil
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
		if fresh, err := s.load(ctx, r.Instance); err == nil && fresh.NodeID == r.Node {
			_ = s.controlFileTransfer(ctx, r, "Revoke")
			if checked, ok := s.observeFileTransfer(ctx, r); ok && transferFinished(checked.TransferState.Status) {
				return
			}
		}
		s.finishFileTransfer(ctx, &r, opReview, "传输已停止续租；发布结果未确认，请核对文件")
		return
	}
	r, known := s.observeFileTransfer(ctx, r)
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
					if r.TransferState != nil {
						s.renewFileTransfer(ctx, r.ID)
					} else if r.CheckTask {
						defer s.lock("file-receipt:" + r.ID)()
						if fresh, err := s.readFileReceipt(ctx, r.ID); err == nil && fresh.CheckTask {
							s.observeFileTask(ctx, fresh)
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
