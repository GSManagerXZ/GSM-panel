package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// TemplateFileAccess 只复核模板文件窗口的会话、权限、模式与模板状态，不读取文件。
func (s *Service) TemplateFileAccess(ctx context.Context, a Actor, node, id string) error {
	_, _, err := s.authorizeTemplateFiles(ctx, a, node, id, false)
	return err
}

// instanceTemplateFileBusy 判断实例或模板目录是否仍有未终结的文件写入、可签发新票的上传批次
// 或已开始未终结的传输票据。kind 为空或 "instance" 仅指实例，只认实例回执（含未记录类型的旧回执）；
// "template" 仅指模板，只认模板回执——模板编号可能与实例编号相同，不能互相扫描。
// 纯数据库读、不加内存锁，可供模板维护与普通实例维护共用。
// 已签发但未开始的票据不算占用：维护方须按作用域退休它们（RevokeTargetFileTickets）。
func (s *Service) instanceTemplateFileBusy(ctx context.Context, id, kind string) (bool, error) {
	ref := fileRef{Kind: kind, ID: id}
	if id == "" || ref.kind() != "instance" && ref.kind() != "template" {
		return false, catalogInvalid("请提供实例或模板编号及有效的目标类型")
	}
	now := s.now()
	rows, err := s.db.InstanceFileReceiptsByTarget(ctx, id, now)
	if err != nil {
		return false, err
	}
	for _, data := range rows {
		var r fileReceipt
		if json.Unmarshal(data, &r) != nil || r.Instance != id || r.targetKind() != ref.kind() {
			continue
		}
		// 上传批次父回执的运行状态来自聚合子项；它是否占用只由批次是否仍开放决定。
		if r.CheckTask || r.UploadBatch == nil && (r.Status == opPending || r.Status == opRunning) {
			return true, nil
		}
		if r.UploadBatch != nil && !r.UploadBatch.Closed && now.Before(r.TransferUntil) {
			return true, nil
		}
		if r.TransferState != nil && (r.TransferState.Status == uploadIssuing || r.TransferState.Status == opRunning) {
			return true, nil
		}
	}
	if ref.kind() != "instance" {
		// 模板没有存档管理占用；同编号实例的存档操作不属于模板。
		return false, nil
	}
	// 实例复用既有存档管理占用：原存档/上传操作未终结时同样阻塞目录维护。
	return s.db.SaveBusy(ctx, id)
}

// RevokeTargetFileTickets 在模板维护的持久占用生效后、真正派发之前，事务外逐张撤销目标作用域下
// 仍可能在节点生效的传输票据（含受管备份下载与存档上传票据）。它不取实例锁或模板锁，
// 只取各自票据锁写回执。kind 为空或 "instance" 仅处理实例回执（含未记录 Scope 的旧实例票据），
// "template" 仅处理模板回执且要求作用域一致，绝不误伤同编号实例的旧票据。
// 任一节点撤销未确认即返回错误，节点与回执状态如实保留，不谎报完成。
func (s *Service) RevokeTargetFileTickets(ctx context.Context, target, kind, scope string) error {
	ref := fileRef{Kind: kind, ID: target}
	if target == "" || scope == "" || ref.kind() != "instance" && ref.kind() != "template" {
		return catalogInvalid("请提供目标编号、目标类型和文件作用域版本")
	}
	rows, err := s.db.InstanceFileReceiptsByTarget(ctx, target, s.now())
	if err != nil {
		return err
	}
	var errs []error
	for _, data := range rows {
		var r fileReceipt
		if json.Unmarshal(data, &r) != nil || r.Instance != target || r.targetKind() != ref.kind() || r.TransferID == "" || r.TransferState == nil || transferFinished(r.TransferState.Status) {
			continue
		}
		if ref.kind() == "template" {
			// 模板票据必须带签发时的作用域与登记代次；空作用域不视为匹配，也不扫描旧实例回执。
			if r.Scope == "" || r.Scope != scope || r.Registration == "" {
				continue
			}
		} else if r.Scope != "" && r.Scope != scope {
			// 旧实例回执未记录 Scope，按目标编号视为同一根一并退休。
			continue
		}
		if ref.kind() == "instance" && r.Registration != "" {
			// 实例回执只在原登记仍有效时按登记撤销；登记已变时只退休回执，不转交新登记。
			if n, nodeErr := s.db.Node(ctx, r.Node); nodeErr != nil || n.Maintenance || n.Registration != r.Registration {
				continue
			}
		}
		if err := s.controlFileTransfer(ctx, r, "Revoke"); err != nil && status.Code(err) != codes.NotFound {
			errs = append(errs, fmt.Errorf("撤销节点原文件传输未确认（原编号 %s）：%w", r.ID, err))
			continue
		}
		unlock := s.lock("file-receipt:" + r.ID)
		fresh, readErr := s.readFileReceipt(ctx, r.ID)
		if readErr == nil && fresh.TransferID == r.TransferID && fresh.TransferState != nil {
			fresh.TransferID = ""
			fresh.TransferState.Status = "expired"
			fresh.TransferState.Message = "票据已作废：实例目录开始模板维护，请重新发起传输"
			if saveErr := s.saveFileReceipt(ctx, fresh, nil); saveErr != nil && !errors.Is(saveErr, ErrNotFound) {
				readErr = saveErr
			}
		}
		unlock()
		if readErr != nil && !errors.Is(readErr, ErrNotFound) {
			errs = append(errs, readErr)
		}
	}
	return errors.Join(errs...)
}
