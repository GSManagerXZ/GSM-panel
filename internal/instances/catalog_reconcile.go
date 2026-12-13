package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"reflect"
	"slices"
	"strconv"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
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

// 仅用管理员刷新已有的可信节点清单查证，不调用 save 或重启，也不增加后台节点请求。
// 调用方持实例锁；下游沿用实例 → 节点目录锁顺序。
func (s *Service) catalogReconcileEdit(ctx context.Context, r Record, snap instancewire.Snapshot, c instancewire.Caps, op operationRecord) (Record, bool, error) {
	expected := op.CatalogRecord
	if op.Action != "edit" || op.Status != opReview || op.PayloadDigest == "" || op.RemoteRevision < 1 || !catalogRemoteID(op.RemoteID) || r.Deleting ||
		expected == nil || len(op.Steps) == 0 || op.InstanceID != r.ID || op.NodeID != r.NodeID || op.Provider != r.Provider || op.RemoteID != r.RemoteID ||
		expected.ID != r.ID || expected.NodeID != r.NodeID || expected.Provider != r.Provider || expected.RemoteID != r.RemoteID ||
		snap.ID != r.RemoteID || snap.Revision != op.RemoteRevision+1 || r.Revision > snap.Revision || snap.Name != expected.Name || snap.Mode != expected.Mode || r.Provider != catalogProvider(snap.Mode) {
		return r, false, nil
	}
	i := len(op.Steps) - 1
	step := &op.Steps[i]
	if step.Action != "instance.save" || step.Status != opReview && step.Status != opRunning || step.RequestID != op.ID {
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

func catalogOperationActor(op operationRecord) Actor {
	return Actor{User: store.User{ID: op.ActorID, Username: op.ActorName, Role: op.ActorRole}, IP: op.ActorIP, SessionID: op.SessionID}
}

func catalogEditLocalState(current, target Record) (Record, bool) {
	// 同 revision 可能只来自先前节点查询，不能据此丢掉本地停止输入、目录证据或端口模板。
	same := current.Name == target.Name && current.Mode == target.Mode && current.WorkDir == target.WorkDir && current.StopInput == target.StopInput && current.GamePresetID == target.GamePresetID && reflect.DeepEqual(current.FileWorkProof, target.FileWorkProof) && reflect.DeepEqual(current.Ports, target.Ports)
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
