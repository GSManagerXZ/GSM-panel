package instances

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func minecraftSavePreset(gamePresetID string) (edition, layoutHint string, ok bool) {
	switch gamePresetID {
	case "builtin:bukkit", "builtin:spigot", "builtin:paper", "builtin:folia", "builtin:leaves", "builtin:pufferfish", "builtin:purpur", "builtin:mohist":
		return "java", "split", true
	case "builtin:minecraft-java", "builtin:forge", "builtin:neoforge", "builtin:fabric", "builtin:sponge":
		return "java", "single", true
	case "builtin:minecraft-bedrock", "builtin:bds":
		return "bedrock", "bedrock", true
	}
	return "", "", false
}

func validSaveMode(ed, m string) bool {
	return m == "stopped" || m == "stopAndResume" || ed == "java" && m == "javaBestEffort"
}

const maxSaveBytes = 8 << 30

type SaveInput struct {
	RequestID string `json:"requestId"`
	Mode      string `json:"mode"`
	Name      string `json:"name"`
	Note      string `json:"note"`
	Version   int64  `json:"version"`
	Size      int64  `json:"sizeBytes"`
	Token     string `json:"previewToken"`
	Confirm   bool   `json:"confirmReplaceGuard"`
	SaveID    string `json:"saveId"`
	Import    string `json:"importOpId"`
	Export    string `json:"exportOpId"`
	Transfer  string `json:"transferId"`
	Action    string `json:"action"`
	Max       *int64 `json:"maxBackups"`
}
type saveItemScan struct {
	SaveID               string
	ZipExists, MetaValid bool
	SizeBytes            int64
}
type saveInspection struct {
	Level      string   `json:"levelName"`
	Problem    string   `json:"levelProblem"`
	Source     string   `json:"levelSource"`
	Properties string   `json:"propertiesRevision"`
	Exists     bool     `json:"targetExists"`
	Roles      []string `json:"targetRoles"`
	Bytes      int64    `json:"targetBytes"`
	Library    struct {
		Exists, Conflict   bool
		LibraryID, Edition string
	} `json:"-"`
	Items   []saveItemScan `json:"-"`
	Pending []struct {
		OpID             string `json:"opId"`
		Kind             string `json:"kind"`
		Phase            string `json:"phase"`
		Committed        bool   `json:"committed"`
		CanRollback      bool   `json:"canRollback"`
		CanFinishCleanup bool   `json:"canFinishCleanup"`
	} `json:"pendingOps"`
}
type saveContext struct {
	saveInspection
	r                                           Record
	bound                                       fileScope
	node                                        store.Node
	edition, hint, library, active, activeLevel string
	items                                       []store.MCSave
}

func (c saveContext) item(key string) (store.MCSave, error) {
	for _, x := range c.items {
		if x.ID == key {
			return x, nil
		}
	}
	return store.MCSave{}, ErrNotFound
}

func (c saveContext) guard() string {
	if c.Exists {
		for _, x := range c.items {
			if x.Source == "switchGuard" {
				return x.ID
			}
		}
	}
	return ""
}

func (s *Service) inspectSave(ctx context.Context, w Gateway, nodeID string, binding map[string]any, edition, hint string) (insp saveInspection, out map[string]any, e error) {
	return s.inspectSaveRequest(ctx, w, nodeID, map[string]any{"operation": "inspect", "scope": binding, "edition": edition, "layoutHint": hint})
}

func (s *Service) inspectSaveRequest(ctx context.Context, w Gateway, nodeID string, req map[string]any) (insp saveInspection, out map[string]any, e error) {
	out, e = w.Call(ctx, nodeID, instancewire.Files, instancewire.SaveAction, uuid.NewString(), req)
	if e != nil {
		return saveInspection{}, nil, fileRootError(e)
	}
	var obj any = out
	data, err := json.Marshal(obj)
	if err != nil || json.Unmarshal(data, &insp) != nil {
		return saveInspection{}, nil, fileConflict("节点存档检查回执无效")
	}
	return insp, out, nil
}

// inspectSaveItems 按 Agent 分页契约拉取全量 items/（BLOCKER 13）。默认同步 inspect
// 不扫 items/ 只回 items: []；对账必须带 includeItems 循环翻页到 nextItemsCursor 为空，
// 绝不因大库分页截断把正常条目误判为 missing。翻页仅由 ctx 取消/超时与严格前进的
// 游标控制，不设固定页数上限。
func (s *Service) inspectSaveItems(ctx context.Context, w Gateway, nodeID string, binding map[string]any, edition, hint string) (saveInspection, error) {
	var insp saveInspection
	var scanned []saveItemScan
	cursor := ""
	seen := map[string]bool{"": true}
	for {
		if e := ctx.Err(); e != nil {
			return saveInspection{}, e
		}
		req := map[string]any{"operation": "inspect", "scope": binding, "edition": edition, "layoutHint": hint, "includeItems": true, "itemsLimit": 200}
		if cursor != "" {
			req["itemsCursor"] = cursor
		}
		out, e := w.Call(ctx, nodeID, instancewire.Files, instancewire.SaveAction, uuid.NewString(), req)
		if e != nil {
			return saveInspection{}, fileRootError(e)
		}
		data, err := json.Marshal(out)
		if err != nil || json.Unmarshal(data, &insp) != nil {
			return saveInspection{}, fileConflict("节点存档检查回执无效")
		}
		if out["itemsScanned"] != true {
			return saveInspection{}, fileConflict("节点未按分页契约扫描存档条目，为防误判全部缺失已中止核对")
		}
		var items []saveItemScan
		if out["items"] != nil {
			if data, err = json.Marshal(out["items"]); err != nil || json.Unmarshal(data, &items) != nil {
				return saveInspection{}, fileConflict("节点存档检查回执无效")
			}
		}
		scanned = append(scanned, items...)
		next, _ := out["nextItemsCursor"].(string)
		if next == "" {
			break
		}
		if seen[next] {
			return saveInspection{}, fileConflict("节点存档分页游标未严格前进，请核查节点插件版本")
		}
		seen[next] = true
		cursor = next
	}
	insp.Items = scanned
	return insp, nil
}

func (s *Service) saveContext(ctx context.Context, a Actor, id string) (c saveContext, e error) {
	c.r, c.bound, e = s.fileRoot(ctx, a, id)
	if e != nil {
		return
	}
	c.edition, c.hint, _ = minecraftSavePreset(c.r.GamePresetID)
	if c.edition == "" {
		return c, fileConflict("该预设不支持 Minecraft 存档管理")
	}
	c.node, e = s.db.Node(ctx, c.r.NodeID)
	if e != nil {
		return
	}
	w := s.deploymentWire(c.node.Registration)
	caps, e := w.Capabilities(ctx, c.r.NodeID)
	if e != nil {
		return c, e
	}
	if reason := caps.MinecraftSavesProblem(); reason != "" {
		return c, fileConflict(reason)
	}
	insp, out, e := s.inspectSave(ctx, w, c.r.NodeID, c.bound.binding, c.edition, c.hint)
	if e != nil {
		return c, e
	}
	c.saveInspection = insp
	// 轻量 inspect 不扫 items/（恒为 items: []、itemsScanned:false）；对账需另行分页拉取。
	if data, err := json.Marshal(out["library"]); err != nil || json.Unmarshal(data, &c.Library) != nil {
		return c, fileConflict("节点存档检查回执无效")
	}
	lib, ed, scope, active, level, e := s.db.SaveLibrary(ctx, id)
	if e != nil {
		return c, e
	}
	if out["library"] == nil || c.Library.Conflict || c.Library.Exists && (c.Library.Edition != c.edition || c.Library.LibraryID != lib) || lib != "" && (ed != c.edition || scope != c.bound.version(id)) {
		return c, fileConflict("存档库、版别或目录绑定不一致，请管理员核查")
	}
	if c.Problem != "" && a.User.Role != "admin" {
		c.Level = ""
		c.Problem = "无法确认目标世界，请检查 server.properties 和世界目录"
	}
	c.library, c.active, c.activeLevel = lib, active, level
	if lib == "" {
		c.library = uuid.NewString()
	}
	c.items, e = s.db.Saves(ctx, id)
	return
}

func (s *Service) BackupSettings(ctx context.Context, a Actor, id string, in *SaveInput) (store.BackupLimit, error) {
	if e := a.check(id == "" || in != nil); e != nil {
		return store.BackupLimit{}, e
	}
	if id != "" {
		r, e := s.authorized(ctx, a, id, false)
		if e != nil {
			return store.BackupLimit{}, e
		}
		if _, _, ok := minecraftSavePreset(r.GamePresetID); !ok {
			return store.BackupLimit{}, fileConflict("当前预设不支持存档管理")
		}
		if in != nil {
			if err := s.checkStorageWrite(ctx, r); err != nil {
				return store.BackupLimit{}, err
			}
		}
	}
	if in == nil {
		return s.db.BackupLimit(ctx, id)
	}
	if in.Max != nil && *in.Max <= 0 || in.Max == nil && id == "" {
		return store.BackupLimit{}, catalogInvalid("备份上限必须是正整数")
	}
	b, e := s.db.SetBackupLimit(ctx, id, in.Max, in.Version)
	if e == nil {
		code := "setMinecraftBackupLimit"
		if id == "" {
			code = "setMinecraftBackupSettings"
		}
		label := "设置 Minecraft 最大备份数量"
		if id == "" {
			label = "设置默认最大备份数量"
		}
		s.record(ctx, a, code, label, id, "succeeded")
	}
	return b, e
}

func saveDigest(v ...any) string { b, _ := json.Marshal(v); return fmt.Sprintf("%x", sha256.Sum256(b)) }

var previewKey = []byte(uuid.NewString())

func (c saveContext) preview(a Actor, x store.MCSave, expiry int64) string {
	mac := hmac.New(sha256.New, previewKey)
	mac.Write([]byte(saveDigest(a.User.ID, c.r.ID, c.bound.version(c.r.ID), c.active, c.activeLevel, c.node.Registration, c.edition, c.hint, c.Properties, c.Level, c.Exists, c.Roles, c.guard(), x, expiry)))
	return fmt.Sprintf("%d.%x", expiry, mac.Sum(nil))
}

func (s *Service) SaveCatalog(ctx context.Context, a Actor, id, key, action string, in SaveInput) (any, error) {
	defer s.lock(id)()
	c, e := s.saveContext(ctx, a, id)
	if e != nil {
		return nil, e
	}
	if key == "" {
		// 非 nil 空切片：无孤儿时也必须序列化为 "orphanSaveIds":[]，满足 OpenAPI 非空 array 契约。
		orphanSaveIds := []string{}
		if action == "reconcile" {
			if e = s.saveWriteGuard(ctx, id); e != nil {
				return nil, e
			}
			// 对账须按分页契约全量拉取 items/ 后综合判定；轻量 inspect 的 items: [] 不得当作全部丢失。
			full, e := s.inspectSaveItems(ctx, s.deploymentWire(c.node.Registration), c.r.NodeID, c.bound.binding, c.edition, c.hint)
			if e != nil {
				return nil, e
			}
			// 仅合入条目扫描结果；current 已按角色脱敏，不得被原始分页结果覆盖（BLOCKER 10）。
			c.Items = full.Items
			known := map[string]bool{}
			sizes := map[string]int64{}
			for _, x := range c.items {
				known[x.ID] = true
				sizes[x.ID] = x.Size
			}
			states := map[string]string{}
			for _, x := range c.items {
				states[x.ID] = "missing"
			}
			for _, m := range c.Items {
				if !known[m.SaveID] {
					// 节点独有孤儿条目：仅上报，绝不自动删除。
					orphanSaveIds = append(orphanSaveIds, m.SaveID)
					continue
				}
				if m.ZipExists {
					states[m.SaveID] = "corrupt"
					if m.MetaValid && m.SizeBytes == sizes[m.SaveID] {
						states[m.SaveID] = "ready"
					}
				}
			}
			sort.Strings(orphanSaveIds)
			// 节点存在而库中无行的条目不在本次判定范围；这里只核对库内已知条目。
			if e = s.db.ReconcileSaveStates(ctx, id, states); e != nil {
				return nil, e
			}
			s.record(ctx, a, "reconcileMinecraftSaves", "核对存档库："+c.r.Name, id, "succeeded")
			c.items, e = s.db.Saves(ctx, id)
			if e != nil {
				return nil, e
			}
		}
		b, e := s.db.BackupLimit(ctx, id)
		out := map[string]any{"edition": c.edition, "layoutHint": c.hint, "current": c.saveInspection, "activeOriginId": c.active, "activeLevel": c.activeLevel, "limit": b, "items": c.items}
		if action == "reconcile" {
			out["orphanSaveIds"] = orphanSaveIds
		}
		return out, e
	}
	x, e := c.item(key)
	if e != nil {
		return nil, e
	}
	switch action {
	case "preview":
		if x.State != "ready" || c.Level == "" || c.Problem != "" {
			return nil, fileConflict("目标世界或源存档不可用")
		}
		return map[string]any{"levelName": c.Level, "layout": x.Layout, "layoutHint": c.hint, "createGuard": c.Exists, "replaceGuardSaveId": c.guard(), "previewToken": c.preview(a, x, s.now().Add(3*time.Minute).Unix())}, nil
	case "update":
		if e := s.checkStorageWrite(ctx, c.r); e != nil {
			return nil, e
		}
		if e = s.saveWriteGuard(ctx, id); e != nil {
			return nil, e
		}
		if strings.TrimSpace(in.Name) == "" || len(in.Name) > 256 || len(in.Note) > 2048 {
			return nil, catalogInvalid("请检查名称和备注长度")
		}
		if e = s.db.RenameSave(ctx, id, key, in.Name, in.Note, in.Version); e != nil {
			return nil, e
		}
		x.Name, x.Note, x.Version = in.Name, in.Note, x.Version+1
		s.record(ctx, a, "updateMinecraftSave", "修改存档："+c.r.Name, id+"/"+key, "succeeded")
	}
	return x, nil
}

func (s *Service) prepareSave(ctx context.Context, a Actor, id, key, kind string, in SaveInput, run string, index int) (store.SaveOp, error) {
	var o store.SaveOp
	if !fileUUID(in.RequestID) || len(in.Name) > 256 || len(in.Note) > 2048 {
		return o, catalogInvalid("请提供 UUID v4 请求编号并检查名称和备注长度")
	}
	if e := s.ensureInstanceIdle(ctx, id); e != nil {
		return o, e
	}
	c, e := s.saveContext(ctx, a, id)
	if e != nil {
		return o, e
	}
	if kind != "delete" {
		if err := s.checkStorageWrite(ctx, c.r); err != nil {
			return o, err
		}
	}
	if kind == "backup" && run == "" {
		b, err := s.db.BackupLimit(ctx, id)
		if err != nil {
			return o, err
		}
		if b.Used >= b.Max {
			return o, &store.BackupFull{BackupLimit: b}
		}
	}
	if len(c.Pending) > 0 {
		return o, fileConflict("存档库有未完成操作，请先核对并恢复")
	}
	if b, e := s.db.ActiveSaveFile(ctx, id, "", s.now()); e != nil || b {
		return o, fileConflict("有文件写入尚未完成")
	}
	o = store.SaveOp{SaveView: store.SaveView{ID: uuid.NewString(), RequestID: in.RequestID, Kind: kind, Status: "queued", Phase: "waiting", Revision: 1, SaveID: key},
		NodeID: c.r.NodeID, Registration: c.node.Registration, InstanceID: id,
		ActorID: a.User.ID, Role: a.User.Role, Username: a.User.Username, Session: a.SessionID, Channel: "rest",
		Digest: saveDigest(kind, key, in), Scope: c.bound.version(id), Library: c.library, Edition: c.edition, Hint: c.hint,
		Name: in.Name, Note: in.Note, Mode: in.Mode, RunID: run, StepIndex: index,
		Deadline: s.now().Add(time.Hour), Binding: c.bound.binding,
	}
	if run != "" {
		o.Channel = "scheduler"
	} else if store.IsInstanceAPIKeyID(a.SessionID) {
		o.Channel = "mcp"
	}
	if o.Name == "" {
		o.Name = c.Level + " " + s.now().Format("2006-01-02 15:04:05")
	}
	if kind == "backup" || kind == "import" {
		o.SaveID = uuid.NewString()
	}
	if kind == "import" {
		if in.Size < 1 || in.Size > maxSaveBytes {
			return o, catalogInvalid("请选择不超过 8 GiB 的 ZIP 文件")
		}
		o.Bytes = in.Size
		o.Phase = "upload"
		return o, nil
	}
	if kind == "activate" || kind == "delete" {
		x, e := c.item(key)
		if e != nil {
			return o, e
		}
		if x.Version != in.Version || x.State != "ready" {
			return o, ErrConflict
		}
		o.SHA = x.SHA
		if kind == "delete" {
			return o, nil
		}
		expiry, _, _ := strings.Cut(in.Token, ".")
		t, _ := strconv.ParseInt(expiry, 10, 64)
		if t <= s.now().Unix() || !hmac.Equal([]byte(in.Token), []byte(c.preview(a, x, t))) || c.guard() != "" && !in.Confirm {
			return o, fileConflict("请重新预览并确认替换保护存档")
		}
		if c.Exists {
			o.Guard, o.Replace = uuid.NewString(), c.guard()
		}
		o.Mode = "stopped"
	}
	if o.Mode == "" {
		o.Mode = "stopped"
	}
	if !validSaveMode(c.edition, o.Mode) || c.Level == "" || c.Problem != "" || kind != "activate" && !c.Exists {
		return o, fileConflict("备份模式或目标世界不可用，基岩版禁止热备")
	}
	p, e := s.freshInstance(ctx, c.r)
	if e != nil {
		return o, e
	}
	if !stoppedState(p.State) && (p.State != "running" || o.Mode == "stopped") {
		return o, fileConflict("请先确认实例已停服，或明确选择运行中备份方式")
	}
	o.Generation, o.Level = p.RunID, c.Level
	return o, nil
}

func (s *Service) CreateSave(ctx context.Context, a Actor, id, key, kind string, in SaveInput) (any, error) {
	defer s.lock(id)()
	if !fileUUID(in.RequestID) {
		return nil, catalogInvalid("请提供有效的请求编号")
	}
	if _, e := s.authorized(ctx, a, id, false); e != nil {
		return nil, e
	}
	ops, e := s.db.SaveOps(ctx, id, in.RequestID)
	if e != nil {
		return nil, e
	}
	if len(ops) > 0 {
		if _, _, err := s.fileRoot(ctx, a, id); err != nil {
			return nil, err
		}
		o := ops[0]
		if o.ActorID != a.User.ID || o.Digest != saveDigest(kind, key, in) {
			return nil, ErrConflict
		}
		return o.SaveView, nil
	}
	o, e := s.prepareSave(ctx, a, id, key, kind, in, "", 0)
	if e != nil {
		return nil, e
	}
	if e = s.db.AddSaveOp(ctx, o); e != nil {
		return nil, e
	}
	s.saveAudit(ctx, a, o)
	return o.SaveView, nil
}

func (s *Service) saveAudit(ctx context.Context, a Actor, o store.SaveOp) {
	code := map[string]string{"backup": "createMinecraftBackup", "import": "createMinecraftSaveImport", "export": "exportMinecraftCurrentSave", "delete": "deleteMinecraftSave", "activate": "activateMinecraftSave"}[o.Kind]
	if o.GenericBackup || o.Edition == store.DirectoryBackupEdition {
		code = "createInstanceBackup"
		if o.Kind == "delete" {
			code = "deleteInstanceBackup"
		}
		s.record(ctx, a, code, "提交实例备份操作："+o.BackupInstanceName, o.InstanceID+"/"+o.ID+"/"+o.SaveID, o.Status)
		return
	}
	s.record(ctx, a, code, "提交 Minecraft 存档操作："+o.Name, o.InstanceID+"/"+o.ID, o.Status)
}
