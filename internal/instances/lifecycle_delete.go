package instances

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"reflect"
	"sort"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

const (
	deleteDelay       = 3 * time.Second
	deleteLifetime    = 5 * time.Minute
	deleteNative      = "instance.delete"
	deleteDockerKeep  = "instance.deleteKeepData"
	deleteDockerOwned = "instance.deleteOwned"
	purgeNative       = "instance.purgeLocalData"
	removeBound       = "file.removeBoundDirectory.submit"
)

type DeletePath struct {
	Path   string `json:"path"`
	Remove bool   `json:"remove"`
	Reason string `json:"reason"`
}

type DeletePreview struct {
	Token             string       `json:"token"`
	ResumeOperationID string       `json:"resumeOperationId,omitempty"`
	InstanceID        string       `json:"instanceId"`
	Name              string       `json:"name"`
	NodeID            string       `json:"nodeId"`
	NodeName          string       `json:"nodeName"`
	Thorough          bool         `json:"thorough"`
	NotBefore         time.Time    `json:"notBefore"`
	ExpiresAt         time.Time    `json:"expiresAt"`
	MemberIDs         []int64      `json:"memberIds"`
	Paths             []DeletePath `json:"paths"`
}

type deleteConfirmation struct {
	view      DeletePreview
	actorID   int64
	sessionID string
	digest    [32]byte
}

func (s *Service) PreviewDelete(ctx context.Context, a Actor, id string, thorough bool) (DeletePreview, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, true)
	if err != nil {
		return DeletePreview{}, err
	}
	defer s.lock("dirs:" + r.NodeID)()
	if err = s.ensureInstanceIdle(ctx, id); err != nil {
		if errors.Is(err, ErrConflict) {
			return s.previewDeletionRecovery(ctx, a, r, thorough)
		}
		return DeletePreview{}, err
	}
	if err = s.checkTunnelsRevoked(ctx, id); err != nil {
		return DeletePreview{}, err
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	if err != nil {
		return DeletePreview{}, err
	}
	paths, bindings, err := s.deletionPaths(call, r, p, thorough)
	if err != nil {
		return DeletePreview{}, err
	}
	digest, err := deleteDigest(r, p, paths, bindings)
	if err != nil {
		return DeletePreview{}, err
	}
	return s.saveDeletionPreview(a, r, p.Name, thorough, "", paths, digest), nil
}

func (s *Service) saveDeletionPreview(a Actor, r Record, name string, thorough bool, resume string, paths []DeletePath, digest [32]byte) DeletePreview {
	now := s.now().UTC()
	v := DeletePreview{Token: operationID(), InstanceID: r.ID, Name: name, NodeID: r.NodeID, NodeName: r.NodeName, Thorough: thorough, ResumeOperationID: resume, NotBefore: now.Add(deleteDelay), ExpiresAt: now.Add(deleteLifetime), MemberIDs: append([]int64{}, r.MemberIDs...), Paths: paths}
	s.deleteMu.Lock()
	defer s.deleteMu.Unlock()
	if s.deletePreviews == nil {
		s.deletePreviews = make(map[string]deleteConfirmation)
	}
	for token, entry := range s.deletePreviews {
		if !now.Before(entry.view.ExpiresAt) || entry.actorID == a.User.ID && entry.sessionID == a.SessionID && entry.view.InstanceID == r.ID {
			delete(s.deletePreviews, token)
		}
	}
	s.deletePreviews[v.Token] = deleteConfirmation{view: v, actorID: a.User.ID, sessionID: a.SessionID, digest: digest}
	return v
}

func (s *Service) Delete(ctx context.Context, a Actor, id, token string) (OperationView, error) {
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, true)
	if err != nil {
		return OperationView{}, err
	}
	defer s.lock("dirs:" + r.NodeID)()
	c, err := s.confirmation(a, id, token, false)
	if err != nil {
		return OperationView{}, err
	}
	if c.view.ResumeOperationID != "" {
		return s.resumeDeletion(ctx, a, r, c)
	}
	if err = s.ensureInstanceIdle(ctx, id); err != nil {
		return OperationView{}, err
	}
	if err = s.checkTunnelsRevoked(ctx, id); err != nil {
		return OperationView{}, err
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	p, err := s.freshInstance(call, r)
	if err != nil {
		return OperationView{}, err
	}
	paths, bindings, err := s.deletionPaths(call, r, p, c.view.Thorough)
	if err != nil {
		return OperationView{}, err
	}
	digest, err := deleteDigest(r, p, paths, bindings)
	if err != nil {
		return OperationView{}, err
	}
	if digest != c.digest {
		return OperationView{}, fmt.Errorf("%w：实例版本、原运行或清理范围已变化，请重新预览", ErrConflict)
	}
	op, err := s.deletionPlan(a, r, p, c.view.Thorough, false, paths, bindings)
	if err != nil {
		return OperationView{}, err
	}
	if _, err = s.confirmation(a, id, token, true); err != nil {
		return OperationView{}, err
	}
	return s.acceptOperation(ctx, a, r, op)
}

func (s *Service) confirmation(a Actor, id, token string, consume bool) (deleteConfirmation, error) {
	s.deleteMu.Lock()
	defer s.deleteMu.Unlock()
	c, ok := s.deletePreviews[token]
	now := s.now()
	if !ok || c.actorID != a.User.ID || c.sessionID != a.SessionID || c.view.InstanceID != id || !now.Before(c.view.ExpiresAt) {
		return deleteConfirmation{}, fmt.Errorf("%w：删除确认无效或已过期，请重新预览", ErrConflict)
	}
	if now.Before(c.view.NotBefore) {
		return deleteConfirmation{}, fmt.Errorf("%w：删除确认须等待 3 秒后手动提交", ErrConflict)
	}
	if consume {
		delete(s.deletePreviews, token)
	}
	return c, nil
}

func deleteDigest(r Record, p instancewire.Snapshot, paths []DeletePath, bindings map[int]map[string]any) ([32]byte, error) {
	// p.State 纳入摘要：同一 runId 下 running → exited 也是必须重新预览的漂移。
	b, err := json.Marshal([]any{r.ID, r.Provider, r.NodeID, r.RemoteID, r.Version, p.Revision, p.RunID, p.State, snapshotScope(p), r.MemberIDs, r.Directories, paths, bindings})
	return sha256.Sum256(b), err
}

// deletionStateProblem 是删除共用的运行态校验：只有已停止或可归属的运行代次允许删除；
// 启动中、停止中或未知状态在预览与确认阶段都直接拒绝。
func deletionStateProblem(p instancewire.Snapshot) error {
	if stoppedState(p.State) {
		return nil
	}
	if p.State != "running" || p.RunID == "" {
		return fmt.Errorf("%w：未确认原运行所有者或已停止，不能删除", ErrConflict)
	}
	return nil
}

func dockerDeleteAction(thorough bool) string {
	if thorough {
		return deleteDockerOwned
	}
	return deleteDockerKeep
}

func dockerDeleteCapabilityMessage(action string) string {
	mode := "保留数据删除"
	if action == deleteDockerOwned {
		mode = "彻底删除"
	}
	return fmt.Sprintf("节点的 process.docker 未发布兼容的%s动作 %s；请在节点插件页核对已加载的 Docker 插件，更新后重新预览", mode, action)
}

func (s *Service) deletionPlan(a Actor, r Record, p instancewire.Snapshot, thorough, automatic bool, paths []DeletePath, bindings map[int]map[string]any) (operationRecord, error) {
	op := s.newOperation(a, r, "delete", automatic)
	op.Name = p.Name
	op.Thorough = thorough
	op.ScopeDigest = snapshotScope(p)
	op.Bindings = make(map[int]map[string]any)
	bindPower(&op, r, p)
	if !stoppedState(p.State) {
		if err := deletionStateProblem(p); err != nil {
			return op, err
		}
		addStep(&op, stopAction(r.Provider), "")
	}
	if r.Provider == instancewire.Docker {
		addStep(&op, dockerDeleteAction(thorough), "")
	} else if r.Provider == instancewire.Native {
		addStep(&op, deleteNative, "")
		if thorough {
			addStep(&op, purgeNative, "")
		}
	} else {
		return op, fmt.Errorf("%w：不识别的实例提供方", ErrConflict)
	}
	for i, p := range paths {
		if p.Remove {
			n := addStep(&op, removeBound, p.Path)
			op.Bindings[n] = bindings[i]
		} else {
			op.Steps = append(op.Steps, OperationStepView{Action: "preserveDirectory", Target: p.Path, Status: stepPreserved, Message: p.Reason})
		}
	}
	return op, nil
}

func (s *Service) deletionPaths(ctx context.Context, r Record, p instancewire.Snapshot, thorough bool) ([]DeletePath, map[int]map[string]any, error) {
	if !validSnapshotDirectoryData(p) {
		return nil, nil, fmt.Errorf("%w：节点未提供可核实的工作目录或挂载清单", ErrConflict)
	}
	dirs := append([]Directory{}, r.Directories...)
	for _, current := range append([]Directory{{Path: r.WorkDir}}, snapshotDirectories(p)...) {
		if current.Path != "" && !hasDirectory(dirs, current.Path) {
			dirs = append(dirs, current)
		}
	}
	var others []Directory
	for _, d := range dirs {
		if !thorough || !d.Owned {
			continue
		}
		caps, err := s.wire.Capabilities(ctx, r.NodeID)
		if err != nil {
			return nil, nil, err
		}
		others, err = s.freshDirectoryReferences(ctx, r, caps)
		if err != nil {
			return nil, nil, err
		}
		for i, ref := range others {
			if ref.Path == "" || directoryShared(d, []Directory{ref}) {
				continue
			}
			resolved, err := s.resolveReference(ctx, r, ref)
			if err != nil {
				return nil, nil, fmt.Errorf("%w：无法排除其他实例路径 %q 的别名，未计划清理目录", ErrConflict, ref.Path)
			}
			others[i] = resolved
		}
		break
	}
	// 重叠的自有目录先清理子目录，保证各自都有原绑定回执。
	sort.SliceStable(dirs, func(i, j int) bool {
		return len(normalizeDirectory(dirs[i].Path)) > len(normalizeDirectory(dirs[j].Path))
	})
	paths := make([]DeletePath, 0, len(dirs))
	bindings := make(map[int]map[string]any)
	for _, d := range dirs {
		entry := DeletePath{Path: d.Path, Reason: "保留游戏数据"}
		if thorough {
			switch {
			case directoryShared(d, others):
				entry.Reason = "其他实例亦引用该范围，保留共享数据"
			case !d.Owned:
				entry.Reason = "不属于实例的已确认独占目录，保留数据"
			case !validBinding(d):
				return nil, nil, fmt.Errorf("%w：目录 %q 的原对象或授权代次未确认，未计划清理", ErrConflict, d.Path)
			default:
				entry.Remove, entry.Reason = true, "已登记为本实例独占；按原目录身份核验后清理"
				bindings[len(paths)] = d.Binding
			}
		}
		paths = append(paths, entry)
	}
	return paths, bindings, nil
}

func (s *Service) directoryReferences(ctx context.Context, r Record) ([]Directory, error) {
	rows, err := s.all(ctx)
	if err != nil {
		return nil, err
	}
	var refs []Directory
	for _, other := range rows {
		if other.NodeID == r.NodeID && other.ID != r.ID {
			refs = append(refs, other.Directories...)
			refs = append(refs, Directory{Path: other.WorkDir})
		}
	}
	ops, err := s.operations(ctx, "", true)
	if err != nil {
		return nil, err
	}
	for _, other := range ops {
		if other.NodeID == r.NodeID && other.InstanceID != r.ID && other.CatalogRecord != nil {
			refs = append(refs, other.CatalogRecord.Directories...)
			refs = append(refs, Directory{Path: other.CatalogRecord.WorkDir})
		}
	}
	return refs, nil
}

func validSnapshotDirectoryData(p instancewire.Snapshot) bool {
	if cwd := p.Config["cwd"]; cwd != nil {
		if _, ok := cwd.(string); !ok {
			return false
		}
	}
	if raw := p.Config["mounts"]; raw != nil {
		mounts, ok := raw.([]any)
		if !ok {
			return false
		}
		for _, item := range mounts {
			m, ok := item.(map[string]any)
			if !ok || str(m, "source") == "" {
				return false
			}
		}
	}
	return true
}

func snapshotDirectories(p instancewire.Snapshot) []Directory {
	var dirs []Directory
	if cwd := str(p.Config, "cwd"); cwd != "" {
		dirs = append(dirs, Directory{Path: cwd})
	}
	mounts, _ := p.Config["mounts"].([]any)
	for _, raw := range mounts {
		m, _ := raw.(map[string]any)
		if source := str(m, "source"); source != "" {
			dirs = append(dirs, Directory{Path: source})
		}
	}
	return dirs
}

func str(m map[string]any, key string) string { v, _ := m[key].(string); return v }
func truth(m map[string]any, key string) bool { v, _ := m[key].(bool); return v }

func hasDirectory(dirs []Directory, target string) bool {
	for _, d := range dirs {
		if normalizeDirectory(d.Path) == normalizeDirectory(target) {
			return true
		}
	}
	return false
}

func validBinding(d Directory) bool {
	proof, _ := d.Binding["proof"].(map[string]any)
	return d.Path != "" && truth(d.Binding, "canRemove") && str(d.Binding, "generation") != "" && str(d.Binding, "filePath") != "" && str(d.Binding, "hostPath") != "" &&
		normalizeDirectory(str(d.Binding, "hostPath")) == normalizeDirectory(d.Path) && str(proof, "identity") != "" && str(proof, "birth") != ""
}

func normalizeDirectory(p string) string {
	if p == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(p), `\\?\unc\`) {
		p = `\\` + p[8:]
	} else if strings.HasPrefix(p, `\\?\`) {
		p = p[4:]
	}
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "//") {
		return "/" + path.Clean(strings.ToLower(strings.ReplaceAll(p, `\`, "/")))
	}
	if len(p) > 1 && p[1] == ':' {
		return strings.ToLower(p[:2]) + path.Clean(strings.ToLower(strings.ReplaceAll(p[2:], `\`, "/")))
	}
	return path.Clean(p)
}

func directoryShared(d Directory, others []Directory) bool {
	a := normalizeDirectory(d.Path)
	if a == "" {
		return false
	}
	proof, _ := d.Binding["proof"].(map[string]any)
	for _, other := range others {
		b := normalizeDirectory(other.Path)
		if b != "" && (a == b || strings.HasPrefix(a, strings.TrimRight(b, "/")+"/") || strings.HasPrefix(b, strings.TrimRight(a, "/")+"/")) {
			return true
		}
		otherProof, _ := other.Binding["proof"].(map[string]any)
		if str(proof, "identity") != "" && reflect.DeepEqual(proof, otherProof) {
			return true
		}
	}
	return false
}
