package instances

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var ErrFileScope = errors.New("[FILE_SCOPE_CHANGED] 文件窗口的工作目录或节点授权已变化，请重新打开")

const (
	fileAction = "file.instance"
	fileTask   = "file.instance.task"
	maxText    = 256 << 10
)

type FileEntry struct {
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Size       string `json:"size"`
	Revision   string `json:"revision,omitempty"`
	Mode       string `json:"mode,omitempty"`
	ModifiedMS *int64 `json:"modifiedMs,omitempty"`
}

type FilePage struct {
	Entries            []FileEntry `json:"entries"`
	NextCursor         string      `json:"nextCursor,omitempty"`
	ScopeVersion       string      `json:"scopeVersion"`
	BatchVersion       int         `json:"batchVersion,omitempty"`
	PermissionsVersion int         `json:"permissionsVersion,omitempty"`
}

type FileText struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
}

func fileConflict(message string) error { return fmt.Errorf("%w：%s", ErrConflict, message) }

func filePath(p string, root bool) bool {
	if p == "" {
		return root
	}
	// 统一以 / 传相对路径，不接受另一种分隔符、NTFS 流或点组件；不清理再执行。
	if len(p) > 4096 || !utf8.ValidString(p) || strings.ContainsAny(p, `\:`) || strings.ContainsFunc(p, unicode.IsControl) {
		return false
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func filePermissionMode(mode string) bool {
	return len(mode) == 3 && mode[0] >= '0' && mode[0] <= '7' &&
		mode[1] >= '0' && mode[1] <= '7' && mode[2] >= '0' && mode[2] <= '7'
}

func fileRootError(err error) error {
	switch status.Code(err) {
	case codes.NotFound, codes.InvalidArgument, codes.PermissionDenied, codes.FailedPrecondition, codes.Unimplemented:
		return fileConflict("节点无法确认实例工作目录或文件授权；请检查插件和实例配置")
	}
	return err
}

type fileScope struct {
	binding            map[string]any
	os, canonical      string
	batchVersion       int
	permissionsVersion int
	kind, node         string
}

func (sc *fileScope) readCapabilities(probe map[string]any) {
	if probe["batchVersion"] == float64(1) {
		sc.batchVersion = 1
	}
	if sc.os == "linux" && probe["permissionsVersion"] == float64(1) {
		sc.permissionsVersion = 1
	}
}

func (sc fileScope) version(id string) string {
	// 版本只供比较，不能用来授权。每次派发仍核对会话、节点及目录对象。
	return FileScopeVersion("", "", id, sc.binding)
}

// FileScopeVersion 是文件票据与回执绑定的作用域串。实例沿用 [id, binding] 的既有算式，
// 模板额外绑定目标类型、节点和模板编号，实例与模板的作用域互不通约。
func FileScopeVersion(kind, nodeID, targetID string, binding map[string]any) string {
	if kind == "" || kind == "instance" {
		body, _ := json.Marshal([]any{targetID, binding})
		digest := sha256.Sum256(body)
		return hex.EncodeToString(digest[:])
	}
	body, _ := json.Marshal([]any{kind, nodeID, targetID, binding})
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}

func (sc fileScope) scopeVersion(id string) string {
	return FileScopeVersion(sc.kind, sc.node, id, sc.binding)
}

func (sc fileScope) check(id, version string) error {
	if sc.scopeVersion(id) != version {
		return fmt.Errorf("%w: %w", ErrFileScope, ErrConflict)
	}
	return nil
}

// fileRef 只承载服务端解出的目标类型、节点和编号；浏览器不能借此指定宿主目录或节点登记。
type fileRef struct {
	Kind   string // ""/"instance" 为实例；"template" 为实例模板
	NodeID string // 仅模板：目标节点
	ID     string // 实例编号或模板编号
}

func (ref fileRef) kind() string {
	if ref.Kind == "" {
		return "instance"
	}
	return ref.Kind
}

func fileTargetLabel(ref fileRef) string {
	if ref.kind() == "template" {
		return "模板"
	}
	return "实例"
}

// fileTarget 是文件后端观察到的一个目标。实例与模板各带自己的登记信息，不互相冒充：
// 模板没有实例身份、分配、配额或在途实例操作，只有固定工作目录和登记/授权代次。
type fileTarget struct {
	kind, id     string
	nodeID       string
	nodeName     string
	name         string
	workDir      string
	version      int64
	registration string
	record       *Record
}

func (t fileTarget) ref() fileRef { return fileRef{Kind: t.kind, NodeID: t.nodeID, ID: t.id} }

func (s *Service) targetLock(ref fileRef) func() {
	if ref.kind() == "template" {
		return s.lock(templateLockKey(ref.ID))
	}
	return s.lock(ref.ID)
}

func (s *Service) targetWire(t fileTarget) Gateway {
	if t.kind == "template" {
		return s.deploymentWire(t.registration)
	}
	return s.wire
}

// checkTargetAccess 按目标类型复核访问：实例维持原 CheckAccess，模板由模板登记层实时查证。
func (s *Service) checkTargetAccess(ctx context.Context, a Actor, t fileTarget) error {
	return s.checkFileTargetAccess(ctx, a, t.ref())
}

func (s *Service) checkFileTargetAccess(ctx context.Context, a Actor, ref fileRef) error {
	if ref.kind() == "template" {
		_, _, err := s.authorizeTemplateFiles(ctx, a, ref.NodeID, ref.ID, false)
		return err
	}
	return s.CheckAccess(ctx, a, ref.ID)
}

// targetStorageWrite 只对实例核对磁盘配额；模板不保存配额，节点仍按本机实际权限执行。
func (s *Service) targetStorageWrite(ctx context.Context, t fileTarget) error {
	if t.kind == "template" {
		return nil
	}
	var r Record
	if t.record != nil {
		r = *t.record
	} else {
		r = Record{ID: t.id, NodeID: t.nodeID, WorkDir: t.workDir}
	}
	return s.checkStorageWrite(ctx, r)
}

// fileRoot 与后续派发同受实例锁保护。浏览器不用、也不能提供实际宿主路径或节点标识。
func (s *Service) fileRoot(ctx context.Context, a Actor, id string) (Record, fileScope, error) {
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return r, fileScope{}, err
	}
	if r.Deleting || r.RemoteID == "" || r.WorkDir == "" {
		return r, fileScope{}, fileConflict("实例未保存可用的工作目录，或正在删除")
	}
	probe, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.instanceCapabilities", uuid.NewString(), nil)
	if err != nil {
		return r, fileScope{}, fileRootError(err)
	}
	if probe["version"] != float64(1) {
		return r, fileScope{}, fileConflict("节点文件插件或 Linux 文件执行器不兼容，请更新对应组件")
	}
	os, generation := catalogString(probe, "os"), catalogString(probe, "generation")
	if !instancewire.MatchesDirectoryNode(r.NodeID, catalogString(probe, "nodeId")) || generation == "" || !catalogAbsolute(os, r.WorkDir) {
		return r, fileScope{}, fileConflict("节点返回的文件能力或实例工作目录无效，请核对配置")
	}
	snap, err := s.wire.Get(ctx, r.NodeID, r.Provider, r.RemoteID)
	if err != nil {
		return r, fileScope{}, fileRootError(err)
	}
	if snap.ID != r.RemoteID || !fileWorkDirMatches(r, os, snap.Config) {
		return r, fileScope{}, fileConflict("节点已保存的配置与面板工作目录不一致；请核对实例后重新打开")
	}
	out, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.resolveDirectory", uuid.NewString(), map[string]any{"path": r.WorkDir, "view": "host"})
	if err != nil {
		return r, fileScope{}, fileRootError(err)
	}
	bound, err := catalogBound(r.NodeID, os, generation, r.WorkDir, "host", out, false)
	if err != nil {
		return r, fileScope{}, fileConflict("未能核实节点工作目录对象及文件授权")
	}
	if (os == "linux" && catalogString(bound.Binding, "filePath") == "/") || (os == "windows" && instancewire.DirectoryParent(catalogString(bound.Binding, "filePath")) == "") {
		return r, fileScope{}, fileConflict("请把实例工作目录设置为文件授权根或磁盘根下面的独立目录")
	}
	proof, _ := bound.Binding["proof"].(map[string]any)
	if catalogString(proof, "birth") == "" {
		return r, fileScope{}, fileConflict("工作目录所在文件系统未提供目录创建时间，无法安全区分同名替换")
	}
	previousProof := r.FileWorkProof
	if previousProof == nil {
		// 旧实例可能尚未区分当前文件根与历史清理清单，先核对最后一次绑定。
		for i := len(r.Directories) - 1; i >= 0; i-- {
			d := r.Directories[i]
			if d.Binding != nil && catalogPathKey(os, d.Path) == catalogPathKey(os, r.WorkDir) {
				previousProof, _ = d.Binding["proof"].(map[string]any)
				break
			}
		}
	}
	if previousProof != nil && !reflect.DeepEqual(previousProof, proof) {
		return r, fileScope{}, fileConflict("实例工作目录对象已被替换；请管理员重新保存工作目录")
	}
	scope := fileScope{binding: bound.Binding, os: os, canonical: catalogString(out, "canonicalHostPath"), kind: "instance", node: r.NodeID}
	if directoryBackupPathProtected(strings.ReplaceAll(r.WorkDir, `\`, "/")) || directoryBackupPathProtected(strings.ReplaceAll(scope.canonical, `\`, "/")) {
		return r, fileScope{}, fileConflict("实例工作目录不能指向受管备份库")
	}
	// 实例定义可能在节点模板根建立之前就指向模板目录；文件窗口同样拒绝，不能借实例接口操作受管模板目录。
	if err := s.rejectTemplateDirectories(ctx, r.NodeID, os, []Directory{{Path: r.WorkDir, Binding: bound.Binding}, {Path: scope.canonical, Binding: bound.Binding}}); err != nil {
		return r, fileScope{}, err
	}
	scope.readCapabilities(probe)
	if a.User.Role != "admin" {
		if os == "windows" && !catalogAbsolute(os, scope.canonical) {
			return r, fileScope{}, fileConflict("节点未确认工作目录的 Windows 实际路径，无法验证实例间的隔离")
		}
		if err := s.checkFileSharing(ctx, a, r, scope); err != nil {
			return r, fileScope{}, err
		}
	}
	if err := s.CheckAccess(ctx, a, id); err != nil {
		return r, fileScope{}, err
	}
	return r, scope, nil
}

func fileWorkDirMatches(r Record, os string, config map[string]any) bool {
	matches := func(p string) bool {
		return catalogAbsolute(os, p) && catalogPathKey(os, p) == catalogPathKey(os, r.WorkDir)
	}
	if r.Provider != instancewire.Docker {
		return matches(catalogString(config, "cwd"))
	}
	mounts, _ := config["mounts"].([]any)
	for _, value := range mounts {
		mount, _ := value.(map[string]any)
		if matches(catalogString(mount, "source")) {
			return true
		}
	}
	return false
}

func (s *Service) checkFileSharing(ctx context.Context, a Actor, r Record, scope fileScope) error {
	os, canonical := scope.os, scope.canonical
	all, err := s.all(ctx)
	if err != nil {
		return err
	}
	proof, _ := scope.binding["proof"].(map[string]any)
	checked := map[string]bool{}
	checkWindows := func(p string) error {
		if os != "windows" || p == "" || checked[catalogPathKey(os, p)] {
			return nil
		}
		checked[catalogPathKey(os, p)] = true
		out, err := s.wire.Call(ctx, r.NodeID, instancewire.Files, "file.resolveDirectory", uuid.NewString(), map[string]any{"path": p, "view": "host"})
		if status.Code(err) == codes.NotFound {
			return nil
		}
		other := catalogString(out, "canonicalHostPath")
		if err != nil || !instancewire.MatchesDirectoryNode(r.NodeID, catalogString(out, "nodeId")) || !catalogAbsolute(os, other) {
			return fileConflict("无法核实同节点另一实例的实际目录；请联系管理员检查目录配置")
		}
		if catalogOverlap(os, canonical, other) {
			return fileConflict("该工作目录与无权访问的实例重叠；请联系管理员分开设置")
		}
		return nil
	}
	for _, other := range all {
		if other.ID == r.ID || other.NodeID != r.NodeID {
			continue
		}
		// 核对同一批记录中的权限与路径，避免读到新分配却仍拿旧目录做判断。
		if ordinaryInstanceAccess(other, a.User.ID, s.now()) {
			continue
		}
		if catalogOverlap(os, r.WorkDir, other.WorkDir) || catalogOverlap(os, canonical, other.WorkDir) {
			return fileConflict("该工作目录与无权访问的实例重叠；请联系管理员分开设置")
		}
		if err := checkWindows(other.WorkDir); err != nil {
			return err
		}
		for _, d := range other.Directories {
			p, _ := d.Binding["proof"].(map[string]any)
			if catalogOverlap(os, r.WorkDir, d.Path) || catalogOverlap(os, canonical, d.Path) || catalogString(p, "identity") != "" && catalogString(p, "identity") == catalogString(proof, "identity") {
				return fileConflict("该工作目录与无权访问的实例重叠；请联系管理员分开设置")
			}
			if err := checkWindows(d.Path); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) ListFiles(ctx context.Context, a Actor, id, p, cursor, version string) (FilePage, error) {
	return s.listFiles(ctx, a, fileRef{Kind: "instance", ID: id}, p, cursor, version)
}

func (s *Service) ListTemplateFiles(ctx context.Context, a Actor, node, id, p, cursor, version string) (FilePage, error) {
	return s.listFiles(ctx, a, fileRef{Kind: "template", NodeID: node, ID: id}, p, cursor, version)
}

func (s *Service) listFiles(ctx context.Context, a Actor, ref fileRef, p, cursor, version string) (FilePage, error) {
	if !filePath(p, true) || len(cursor) > 16<<10 || (p != "" || cursor != "") && version == "" {
		return FilePage{}, catalogInvalid("请提供" + fileTargetLabel(ref) + "内的相对目录及有效分页游标")
	}
	if directoryBackupPathProtected(p) {
		return FilePage{}, fileConflict("请通过「存档备份」访问受管备份库")
	}
	defer s.targetLock(ref)()
	ctx, checkNode := nodes.WithFileAccess(ctx)
	t, bound, err := s.fileTargetRoot(ctx, a, ref, false)
	if err != nil {
		return FilePage{}, err
	}
	if version != "" {
		if err := bound.check(t.id, version); err != nil {
			return FilePage{}, err
		}
	}
	input := map[string]any{"scope": bound.binding, "operation": "list", "path": p}
	if cursor != "" {
		input["cursor"] = cursor
	}
	out, err := s.targetWire(t).Call(ctx, t.nodeID, instancewire.Files, fileAction, uuid.NewString(), input)
	if err != nil {
		return FilePage{}, err
	}
	if err := s.checkTargetAccess(ctx, a, t); err != nil {
		return FilePage{}, err
	}
	if err := checkNode(); err != nil {
		return FilePage{}, err
	}
	page, err := filePage(out)
	for i := len(page.Entries) - 1; i >= 0; i-- {
		if directoryBackupPathProtected(page.Entries[i].Name) {
			page.Entries = append(page.Entries[:i], page.Entries[i+1:]...)
		} else if bound.permissionsVersion != 1 || page.Entries[i].Kind == "other" || !fileBatchRevision(page.Entries[i].Revision) {
			page.Entries[i].Mode = ""
		}
	}
	page.ScopeVersion = bound.scopeVersion(t.id)
	page.BatchVersion = bound.batchVersion
	page.PermissionsVersion = bound.permissionsVersion
	return page, err
}

func filePage(out map[string]any) (FilePage, error) {
	page := FilePage{Entries: []FileEntry{}, NextCursor: catalogString(out, "nextCursor")}
	entries, ok := out["entries"].([]any)
	if !ok || len(entries) > 128 || len(page.NextCursor) > 16<<10 {
		return FilePage{}, errors.New("节点文件列表回执无效")
	}
	for _, entry := range entries {
		v, _ := entry.(map[string]any)
		e := FileEntry{Name: catalogString(v, "name"), Kind: catalogString(v, "kind"), Size: catalogString(v, "size"), Revision: catalogString(v, "revision")}
		_, sizeErr := strconv.ParseUint(e.Size, 10, 64)
		if e.Name == "" || e.Name == "." || e.Name == ".." || strings.Contains(e.Name, "/") || sizeErr != nil || (e.Kind != "file" && e.Kind != "directory" && e.Kind != "other") {
			return FilePage{}, errors.New("节点文件条目回执无效")
		}
		if !filePath(e.Name, false) {
			e.Kind = "other"
		}
		if mode := catalogString(v, "mode"); filePermissionMode(mode) {
			e.Mode = mode
		}
		if ts, err := time.Parse(time.RFC3339, catalogString(v, "modifiedAt")); err == nil {
			e.ModifiedMS = new(ts.UnixMilli())
		}
		page.Entries = append(page.Entries, e)
	}
	return page, nil
}

func (s *Service) ReadFileText(ctx context.Context, a Actor, id, p, version string) (FileText, error) {
	return s.readFileText(ctx, a, fileRef{Kind: "instance", ID: id}, p, version)
}

func (s *Service) ReadTemplateFileText(ctx context.Context, a Actor, node, id, p, version string) (FileText, error) {
	return s.readFileText(ctx, a, fileRef{Kind: "template", NodeID: node, ID: id}, p, version)
}

func (s *Service) readFileText(ctx context.Context, a Actor, ref fileRef, p, version string) (FileText, error) {
	if !filePath(p, false) {
		return FileText{}, catalogInvalid("请提供" + fileTargetLabel(ref) + "内的相对文件路径")
	}
	defer s.targetLock(ref)()
	ctx, checkNode := nodes.WithFileAccess(ctx)
	t, bound, err := s.fileTargetRoot(ctx, a, ref, false)
	if err != nil {
		return FileText{}, err
	}
	if err := bound.check(t.id, version); err != nil {
		return FileText{}, err
	}
	file, err := s.readTargetText(ctx, t, bound, p)
	if err != nil {
		return FileText{}, err
	}
	if err := s.checkTargetAccess(ctx, a, t); err != nil {
		return FileText{}, err
	}
	if err := checkNode(); err != nil {
		return FileText{}, err
	}
	return file, nil
}

func (s *Service) readBoundText(ctx context.Context, r Record, bound fileScope, p string) (FileText, error) {
	return s.readTargetText(ctx, instanceFileTarget(r), bound, p)
}

func (s *Service) readTargetText(ctx context.Context, t fileTarget, bound fileScope, p string) (FileText, error) {
	if directoryBackupPathProtected(p) {
		return FileText{}, fileConflict("请通过「存档备份」访问受管备份库")
	}
	out, err := s.targetWire(t).Call(ctx, t.nodeID, instancewire.Files, fileAction, uuid.NewString(), map[string]any{"scope": bound.binding, "operation": "readText", "path": p})
	if err != nil {
		return FileText{}, err
	}
	text, ok := out["text"].(string)
	revision := catalogString(out, "revision")
	if !ok || len(text) > maxText || revision == "" || len(revision) > 256 {
		return FileText{}, errors.New("节点文本文件回执无效")
	}
	if strings.ContainsRune(text, 0) {
		return FileText{}, catalogInvalid("该文件包含空字节，不适合在线编辑，请使用下载")
	}
	return FileText{Text: text, Revision: revision}, nil
}

// saveWriteGuard 是实例文件写入的既有入口；模板与实例的公共检查在 saveTargetWriteGuard。
func (s *Service) saveWriteGuard(ctx context.Context, id string, paths ...string) error {
	return s.saveTargetWriteGuard(ctx, fileRef{Kind: "instance", ID: id}, paths...)
}

// saveTargetWriteGuard 是文件写入的准入检查：受管备份库/存档库受保护；实例还核对存档占用、
// 模板维护占用的持久登记，避免占用生效后仍签发、登记或派发写入。
func (s *Service) saveTargetWriteGuard(ctx context.Context, ref fileRef, paths ...string) error {
	for _, path := range paths {
		if directoryBackupPathProtected(path) {
			return fileConflict("请通过「存档备份」修改受管备份库")
		}
		for part := range strings.SplitSeq(path, "/") {
			if strings.EqualFold(strings.TrimRight(part, " ."), ".gsm-mc-saves") {
				return fileConflict("存档库受保护，请通过「存档管理」操作")
			}
		}
	}
	if ref.kind() == "template" {
		return nil
	}
	busy, e := s.db.SaveBusy(ctx, ref.ID)
	if e != nil {
		return e
	}
	if busy {
		return fileConflict("存档管理操作尚未结束，请先核对原操作")
	}
	if occupied, e := s.instanceTemplateWriteBusy(ctx, ref.ID); e != nil {
		return e
	} else if occupied {
		return fileConflict("实例正按模板更新、重装或克隆；请等待原操作结束后再修改文件")
	}
	return nil
}

func directoryBackupPathProtected(p string) bool {
	for part := range strings.SplitSeq(p, "/") {
		if strings.EqualFold(strings.TrimRight(part, " ."), directoryBackupRoot) {
			return true
		}
	}
	return false
}
