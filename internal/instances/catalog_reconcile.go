package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strconv"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

// 只对齐提供方明确的序列化默认值；程序、参数、环境值、路径和数组顺序原样纳入摘要。
func catalogConfigDigest(mode string, config map[string]any) (string, error) {
	raw, err := json.Marshal(config)
	if err != nil {
		return "", err
	}
	var c map[string]any
	if err = json.Unmarshal(raw, &c); err != nil {
		return "", err
	}
	if c == nil || catalogString(c, "mode") != mode {
		return "", ErrInvalid
	}
	set := func(m map[string]any, key string, value any) {
		if _, ok := m[key]; !ok {
			m[key] = value
		}
	}
	set(c, "limits", map[string]any{})
	if cores, ok := c["cpuCores"].([]any); ok && len(cores) == 0 {
		delete(c, "cpuCores")
	}
	if limits, ok := c["limits"].(map[string]any); ok {
		if memory, ok := limits["memoryBytes"].(string); ok {
			if bytes, err := strconv.ParseUint(memory, 10, 64); err == nil {
				limits["memoryBytes"] = strconv.FormatUint(bytes, 10)
			}
		}
	}
	switch mode {
	case "native", "pty":
		// 节点序列化未绑定时可能省略；清除请求的 null 与其等价。
		if c["environmentId"] == nil {
			delete(c, "environmentId")
		}
		set(c, "recordLogs", true)
		set(c, "stopOnStdinEof", false)
		if enabled, ok := c["managedStdin"].(bool); ok && !enabled {
			delete(c, "managedStdin")
		}
	case "docker":
		set(c, "networkMode", "bridge")
		for _, key := range []string{"args", "mounts", "ports"} {
			set(c, key, []any{})
		}
		set(c, "env", map[string]any{})
		for _, item := range []struct {
			key, field string
			value      any
		}{{"mounts", "readOnly", false}, {"ports", "protocol", "tcp"}} {
			if rows, ok := c[item.key].([]any); ok {
				for _, raw := range rows {
					if row, ok := raw.(map[string]any); ok {
						set(row, item.field, item.value)
					}
				}
			}
		}
	default:
		return "", ErrInvalid
	}
	raw, err = json.Marshal(c)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func (op operationRecord) editRecoveryStep() int {
	if op.Action != "edit" || op.Status != opReview || op.PayloadDigest == "" || op.RemoteRevision < 1 || !catalogRemoteID(op.RemoteID) || op.CatalogRecord == nil || len(op.Steps) == 0 {
		return -1
	}
	i := len(op.Steps) - 1
	step := op.Steps[i]
	if step.Action != "instance.save" || step.Status != opReview && step.Status != opRunning || step.RequestID != op.ID {
		return -1
	}
	return i
}

func (op operationRecord) editRecoveryTarget(r Record) bool {
	expected := op.CatalogRecord
	return !r.Deleting && op.InstanceID == r.ID && op.NodeID == r.NodeID && op.Provider == r.Provider && op.RemoteID == r.RemoteID &&
		expected != nil && expected.ID == r.ID && expected.NodeID == r.NodeID && expected.Provider == r.Provider && expected.RemoteID == r.RemoteID
}

// 可信清单只用于确认已应用的定义；调用方持实例锁。
func (s *Service) catalogReconcileEdit(ctx context.Context, r Record, snap instancewire.Snapshot, c instancewire.Caps, op operationRecord) (Record, bool, error) {
	i := op.editRecoveryStep()
	if i < 0 || !op.editRecoveryTarget(r) {
		return r, false, nil
	}
	expected := op.CatalogRecord
	if snap.ID != r.RemoteID || snap.Revision != op.RemoteRevision+1 || r.Revision > snap.Revision || snap.Name != expected.Name || snap.Mode != expected.Mode || r.Provider != catalogProvider(snap.Mode) {
		return r, false, nil
	}
	digest, err := catalogConfigDigest(snap.Mode, snap.Config)
	if err != nil || digest != op.PayloadDigest {
		return r, false, nil
	}
	defer s.lock("dirs:" + r.NodeID)()
	// 复用原提交保存的归属证据；清单只能证实配置，不能给旧目录授予新身份。
	confirmed := s.catalogObserve(*expected, snap, c)
	op.CatalogRecord, op.Name = &confirmed, snap.Name
	op.Message = "节点定义已匹配原编辑，正在核对面板关联"
	step := &op.Steps[i]
	step.Status, step.Message = opCompleted, "已核对原实例的配置版本和完整摘要"
	persist, cancel := operationPersist(ctx)
	defer cancel()
	if err := s.writeOperation(persist, &op, false); err != nil {
		return r, false, err
	}
	if err := s.catalogPublish(persist, &op); err != nil {
		return r, false, err
	}
	if _, err := s.catalogEnd(persist, catalogOperationActor(op), &op, i, opCompleted, "已核对并保存原编辑；未自动重启实例"); err != nil {
		return r, false, err
	}
	current, err := s.load(persist, r.ID)
	return current, true, err
}

func (s *Service) ReconcileEdit(ctx context.Context, a Actor, id string) (OperationView, error) {
	if err := a.check(true); err != nil {
		return OperationView{}, err
	}
	if !catalogRemoteID(id) {
		return OperationView{}, catalogInvalid("需要原编辑操作编号")
	}
	op, err := s.readOperation(ctx, id)
	if err != nil {
		return OperationView{}, err
	}
	instanceID := op.InstanceID
	defer s.lock(instanceID)()
	op, err = s.readOperation(ctx, id)
	if err != nil {
		return OperationView{}, err
	}
	if op.ID != id || op.InstanceID != instanceID {
		return OperationView{}, ErrConflict
	}
	r, err := s.authorized(ctx, a, instanceID, true)
	if err != nil {
		return OperationView{}, err
	}
	if op.Action != "edit" || r.Provider != instancewire.Native || !op.editRecoveryTarget(r) {
		return OperationView{}, fmt.Errorf("%w：原单不是该原生实例的编辑，未执行核对", ErrConflict)
	}
	if !opLive(op.Status) {
		return op.view(a), nil
	}
	i := op.editRecoveryStep()
	if i < 0 || op.Steps[i].Status != opReview || op.RemoteRevision >= 1<<53 || s.wire == nil {
		return OperationView{}, fmt.Errorf("%w：原编辑尚不具备安全核对条件，保留待核查", ErrConflict)
	}
	caps, err := s.wire.Capabilities(ctx, r.NodeID)
	if err != nil {
		return OperationView{}, err
	}
	snap, err := s.freshInstance(ctx, r)
	if err != nil {
		if nodeUnavailable(err) {
			return OperationView{}, err
		}
		return OperationView{}, nodes.ErrUnverified
	}
	audit := func(outcome string) {
		s.record(ctx, a, "reconcileInstanceEdit", "核对原实例保存："+op.NodeName+" / "+op.Name, op.NodeID+"/"+op.InstanceID+"/"+id, outcome)
	}
	if err := a.check(true); err != nil {
		return OperationView{}, err
	}
	if _, applied, err := s.catalogReconcileEdit(ctx, r, snap, caps, op); err != nil {
		return OperationView{}, err
	} else if applied {
		audit("已确认原保存生效")
		return s.Operation(ctx, a, id)
	}
	if snap.Revision != op.RemoteRevision || r.Revision != op.RemoteRevision || catalogProvider(snap.Mode) != r.Provider {
		return OperationView{}, fmt.Errorf("%w：节点配置版本或方式与原编辑不符，未解除待核查", ErrConflict)
	}
	if !caps.SupportsAction(instancewire.Native, instancewire.NativeResolveSave, false) {
		return OperationView{}, fmt.Errorf("%w：节点未启用支持保存核对的原生插件或 Runner，请更新并确认就绪后再核对原单", ErrConflict)
	}
	out, err := s.wire.Call(ctx, r.NodeID, r.Provider, instancewire.NativeResolveSave, operationID(), map[string]any{
		"instanceId": r.RemoteID, "saveRequestId": id, "revision": op.RemoteRevision,
	})
	if err != nil || out["instanceId"] != r.RemoteID || out["saveRequestId"] != id || out["revision"] != float64(op.RemoteRevision) || out["unchanged"] != true {
		audit("未核实原保存结果，保留原单")
		return OperationView{}, nodes.ErrUnverified
	}
	defer s.lock("dirs:" + op.NodeID)()
	op.EditReconcileResult = "notApplied"
	view, err := s.catalogEnd(ctx, catalogOperationActor(op), &op, i, opFailed, "已确认原保存未生效并阻止迟到的原请求；保留现有配置和目录，未启动实例")
	if err != nil {
		audit("节点已封存原保存；面板尚未确认结单")
		return OperationView{}, err
	}
	audit("已确认原保存未生效")
	return view, nil
}

func catalogOperationActor(op operationRecord) Actor {
	return Actor{User: store.User{ID: op.ActorID, Username: op.ActorName, Role: op.ActorRole}, IP: op.ActorIP, SessionID: op.SessionID}
}

func catalogEditLocalState(current, target Record) (Record, bool) {
	// 同 revision 可能只来自先前节点查询，不能据此丢掉本地停止输入、目录证据或端口模板。
	same := current.Name == target.Name && current.Mode == target.Mode && current.WorkDir == target.WorkDir && current.StopInput == target.StopInput && current.GamePresetID == target.GamePresetID && storageEqual(current.StorageQuotaMB, target.StorageQuotaMB) && reflect.DeepEqual(current.FileWorkProof, target.FileWorkProof) && reflect.DeepEqual(current.Ports, target.Ports)
	dirs := append([]Directory{}, current.Directories...)
	for _, d := range target.Directories {
		if !slices.ContainsFunc(dirs, func(old Directory) bool { return reflect.DeepEqual(old, d) }) {
			dirs = append(dirs, d)
			same = false
		}
	}
	target.Directories = dirs
	return target, same
}
