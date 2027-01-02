package instances

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type cloneArchive struct {
	TransferPath string
	Size         int64
	SHA256       string
}

func cloneFileStep(action string) bool {
	return action == instancewire.CloneDirectorySubmit || action == instancewire.CloneExportSubmit || action == instancewire.CloneImportSubmit
}

func cloneNextEvents(op operationRecord) bool {
	i := nextStep(op)
	return i >= 0 && op.Steps[i].Action == cloneEventsAction
}

// 实例锁与审计仍归源实例；操作行与预留端口都使用目标节点。
func (op operationRecord) storageNode() string {
	if op.Action == "clone" && op.CatalogRecord != nil {
		return op.CatalogRecord.NodeID
	}
	return op.NodeID
}

func (op operationRecord) cloneStepNode(i int) string {
	switch op.Steps[i].Action {
	case instancewire.CloneImportSubmit, cloneSaveAction, cloneEventsAction:
		return op.storageNode()
	default:
		return op.NodeID
	}
}

func applyCloneArchive(op *operationRecord, out map[string]any) error {
	plan := op.ClonePlan
	if plan == nil || !instancewire.MatchesDirectoryNode(op.NodeID, str(out, "nodeId")) {
		return errors.New("源节点身份不符")
	}
	binding, _ := out["source"].(map[string]any)
	proof, _ := binding["proof"].(map[string]any)
	path := "hostPath"
	if plan.SourceView == "file" {
		path = "filePath"
	}
	if str(binding, path) != plan.SourcePath || str(binding, "generation") != plan.Generation || plan.SourceProof == nil ||
		str(proof, "identity") != str(plan.SourceProof, "identity") || str(proof, "birth") != str(plan.SourceProof, "birth") {
		return errors.New("打包回执的源目录身份或授权代次不符")
	}
	transfer := str(out, "transferPath")
	suffix, ok := strings.CutPrefix(transfer, "gsm-clone-export:")
	size, _ := out["size"].(float64)
	sha := str(out, "sha256")
	if !ok || !cloneHex(suffix, 32) || !cloneHex(sha, 64) || size < 1536 || size >= 1<<53 || math.Mod(size, 512) != 0 {
		return errors.New("打包回执缺少可核实的 TAR 大小、摘要或编号")
	}
	plan.Archive = &cloneArchive{TransferPath: transfer, Size: int64(size), SHA256: sha}
	return nil
}

func cloneHex(s string, size int) bool {
	return len(s) == size && strings.Trim(s, "0123456789abcdef") == ""
}

func (s *Service) dispatchCloneImport(ctx context.Context, op *operationRecord, i int, source Record) error {
	plan := op.ClonePlan
	if plan.Archive == nil {
		return s.failClone(ctx, op, i, "原 TAR 打包回执缺失，未开始传输；请核对后重新克隆")
	}
	target, err := s.db.Node(ctx, op.storageNode())
	if errors.Is(err, store.ErrNodeNotFound) || err == nil && target.Registration != plan.TargetRegistration {
		return s.failClone(ctx, op, i, "目标节点登记已变化，未传输 TAR；请重新选择目标节点")
	}
	if err != nil {
		return err
	}
	call, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	c, err := s.wire.Capabilities(call, target.ID)
	if err != nil {
		return s.setStepState(ctx, op, i, opPending, "目标节点暂不可用；尚未开始传输 TAR，等待节点恢复")
	}
	if c.DirectoryGeneration != plan.TargetGeneration || !c.SupportsAction(instancewire.Files, instancewire.CloneImportSubmit, false) || !c.SupportsAction(instancewire.Files, instancewire.CloneImportTask, true) {
		return s.failClone(ctx, op, i, "目标节点的授权目录或导入能力已变化，未传输 TAR；请重新核对目标节点")
	}
	if err := s.actorCanDispatch(call, *op, source); err != nil {
		return s.failClone(ctx, op, i, "原会话或账号已变化，未传输 TAR")
	}
	wire, ok := s.wire.(cloneTicketGateway)
	if !ok {
		return s.failClone(ctx, op, i, "面板未启用跨节点文件传输，未传输 TAR")
	}
	address, fingerprint, err := wire.CloneDownloadTicket(call, source.NodeID, plan.SourceRegistration, plan.Archive.TransferPath)
	if err != nil {
		// 此前没有提交导入动作，目标节点不会写入本次克隆的数据。
		return s.failClone(ctx, op, i, "无法取得原 TAR 包的传输票据（源节点失联、重新登记或归档已过期）；未写入目标目录，恢复后可重新克隆")
	}
	if err := s.actorCanDispatch(call, *op, source); err != nil {
		return s.failClone(ctx, op, i, "原会话或账号已变化，未传输 TAR")
	}
	input := map[string]any{
		"nodeId": target.ID, "sourceNodeId": source.NodeID, "url": address,
		"target": plan.TargetPath, "targetView": plan.TargetView, "generation": plan.TargetGeneration,
		"size": plan.Archive.Size, "sha256": plan.Archive.SHA256,
	}
	if fingerprint != "" {
		input["certificateSha256"] = fingerprint
	}
	return s.submitCloneFileStep(call, op, i, input)
}
