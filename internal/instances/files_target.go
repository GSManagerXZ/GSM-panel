package instances

import (
	"context"
	"reflect"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func instanceFileTarget(r Record) fileTarget {
	record := r
	return fileTarget{kind: "instance", id: r.ID, nodeID: r.NodeID, nodeName: r.NodeName, name: r.Name,
		workDir: r.WorkDir, version: r.Version, record: &record}
}

// receiptWire 让后台核对/续租/撤销沿回执签发时的节点登记执行；模板回执不转交新登记。
func (s *Service) receiptWire(r fileReceipt) Gateway {
	if r.targetKind() == "template" {
		return s.deploymentWire(r.Registration)
	}
	return s.wire
}

// fileTargetRoot 解析文件窗口的实际目标。实例沿用既有 fileRoot 的完整核实；
// 模板按登记记录核对节点登记代次、目录对象证明与实时文件授权，不伪造实例记录。
func (s *Service) fileTargetRoot(ctx context.Context, a Actor, ref fileRef, write bool) (fileTarget, fileScope, error) {
	switch ref.kind() {
	case "instance":
		r, bound, err := s.fileRoot(ctx, a, ref.ID)
		if err != nil {
			return fileTarget{}, fileScope{}, err
		}
		return instanceFileTarget(r), bound, nil
	case "template":
		if ref.NodeID == "" {
			return fileTarget{}, fileScope{}, catalogInvalid("请提供实例模板所属的节点")
		}
		return s.templateFileRoot(ctx, a, ref.NodeID, ref.ID, write)
	}
	return fileTarget{}, fileScope{}, catalogInvalid("未知的文件目标类型")
}

func templateFileProof(binding map[string]any) (map[string]any, string) {
	proof, _ := binding["proof"].(map[string]any)
	return proof, catalogString(binding, "generation")
}

// templateFileRoot 只接受模板登记时保存的目录对象证明与授权代次；同名新目录、重新登记或授权代次变化都会拒绝。
func (s *Service) templateFileRoot(ctx context.Context, a Actor, nodeID, id string, write bool) (fileTarget, fileScope, error) {
	row, dir, err := s.authorizeTemplateFiles(ctx, a, nodeID, id, write)
	if err != nil {
		return fileTarget{}, fileScope{}, err
	}
	savedProof, savedGeneration := templateFileProof(dir.Binding)
	if row.ID != id || row.NodeID != nodeID || row.WorkDir == "" || dir.Path == "" || dir.Binding == nil ||
		row.Registration == "" || savedGeneration == "" || catalogString(savedProof, "identity") == "" || catalogString(savedProof, "birth") == "" {
		return fileTarget{}, fileScope{}, fileConflict("模板登记的工作目录或目录对象证明不完整，请按原操作核对模板")
	}
	n, err := s.db.Node(ctx, nodeID)
	if err != nil {
		return fileTarget{}, fileScope{}, fileConflict("模板所属节点不存在或登记已解除；请核对节点后重试")
	}
	if n.Maintenance {
		return fileTarget{}, fileScope{}, store.ErrNodeMaintenance
	}
	// 节点登记变化后，原模板目录不再作为新登记的授权对象使用。
	if n.Registration != row.Registration {
		return fileTarget{}, fileScope{}, fileConflict("模板所属节点已重新登记；原模板目录不能在新登记使用，请重新核对模板")
	}
	wire := s.deploymentWire(row.Registration)
	probe, err := wire.Call(ctx, nodeID, instancewire.Files, "file.instanceCapabilities", uuid.NewString(), nil)
	if err != nil {
		return fileTarget{}, fileScope{}, fileRootError(err)
	}
	if probe["version"] != float64(1) {
		return fileTarget{}, fileScope{}, fileConflict("节点文件插件或 Linux 文件执行器不兼容，请更新对应组件")
	}
	os, generation := catalogString(probe, "os"), catalogString(probe, "generation")
	if !instancewire.MatchesDirectoryNode(nodeID, catalogString(probe, "nodeId")) || generation == "" || !catalogAbsolute(os, row.WorkDir) {
		return fileTarget{}, fileScope{}, fileConflict("节点返回的文件能力或模板工作目录无效，请核对登记")
	}
	if !catalogAbsolute(os, dir.Path) || catalogPathKey(os, dir.Path) != catalogPathKey(os, row.WorkDir) ||
		!catalogAbsolute(os, catalogString(dir.Binding, "hostPath")) || catalogPathKey(os, catalogString(dir.Binding, "hostPath")) != catalogPathKey(os, row.WorkDir) {
		return fileTarget{}, fileScope{}, fileConflict("模板登记的目录与工作目录不一致，请按原操作核对")
	}
	if savedGeneration != generation {
		return fileTarget{}, fileScope{}, fileConflict("模板目录的文件授权代次已变化；请重新核对模板，不自动重绑")
	}
	out, err := wire.Call(ctx, nodeID, instancewire.Files, "file.resolveDirectory", uuid.NewString(), map[string]any{"path": row.WorkDir, "view": "host"})
	if err != nil {
		return fileTarget{}, fileScope{}, fileRootError(err)
	}
	live, err := catalogBound(nodeID, os, generation, row.WorkDir, "host", out, false)
	if err != nil {
		return fileTarget{}, fileScope{}, fileConflict("未能核实模板工作目录对象及文件授权")
	}
	liveProof, _ := templateFileProof(live.Binding)
	if !reflect.DeepEqual(savedProof, liveProof) {
		return fileTarget{}, fileScope{}, fileConflict("模板工作目录对象已被替换；请重新核对模板，不要使用同名新目录")
	}
	canonical := catalogString(out, "canonicalHostPath")
	if !catalogAbsolute(os, canonical) {
		return fileTarget{}, fileScope{}, fileConflict("节点未确认模板工作目录的实际路径，无法核实目录对象")
	}
	if directoryBackupPathProtected(row.WorkDir) || directoryBackupPathProtected(canonical) {
		return fileTarget{}, fileScope{}, fileConflict("模板工作目录不能指向受管备份库")
	}
	scope := fileScope{binding: dir.Binding, os: os, canonical: canonical, kind: "template", node: nodeID}
	if probe["batchVersion"] == float64(1) {
		scope.batchVersion = 1
	}
	// 实时复核：node 在线、授权与模式仍在有效期内；不修改作用域。
	if err := s.checkTargetAccess(ctx, a, fileTarget{kind: "template", id: id, nodeID: nodeID}); err != nil {
		return fileTarget{}, fileScope{}, err
	}
	return fileTarget{kind: "template", id: id, nodeID: nodeID, nodeName: n.Name, name: row.Name, workDir: row.WorkDir,
		version: row.Version, registration: row.Registration}, scope, nil
}
