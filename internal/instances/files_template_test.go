package instances

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

// seedTemplateFileRow 直接登记一条就绪模板（固定的模板目录与登记目录证明），只用于文件后端局部验证。
func seedTemplateFileRow(t *testing.T, s *Service, node store.Node, dirs *templateTestDirs, id, name string) store.InstanceTemplateRow {
	t.Helper()
	ctx := t.Context()
	dir := Directory{Path: dirs.leaf(id), Binding: dirs.binding(dirs.leaf(id), "host")}
	data, err := encodeTemplateData(dir, TemplateSource{Kind: "empty"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	request := uuid.NewString()
	op := store.InstanceTemplateOperationRow{ID: request, NodeID: node.ID, Registration: node.Registration, TemplateID: id}
	if err := s.db.ReserveInstanceTemplateOperation(ctx, op, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte(`{"action":"createInstanceTemplate","templateId":"` + id + `"}`), nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	row := store.InstanceTemplateRow{ID: id, NodeID: node.ID, Registration: node.Registration, Name: name, WorkDir: dir.Path, Status: "ready", Version: 1, UpdatedAt: s.now(), Data: data}
	if err := s.db.FinishInstanceTemplateOperation(ctx, store.InstanceTemplateFinish{Operation: op, Status: "completed",
		Data: []byte(`{"action":"createInstanceTemplate","status":"completed"}`), Publish: &row}); err != nil {
		t.Fatal(err)
	}
	return row
}

func templateFileFixture(t *testing.T) (*Service, *catalogTestWire, Actor, store.Node, *templateTestDirs, store.InstanceTemplateRow, map[string]any) {
	t.Helper()
	ctx := t.Context()
	s, w, _, in := catalogFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	s.now = func() time.Time { return now }
	templateMultiMode(t, s)
	w.c.DirectoryBinding, w.c.DirectoryGeneration, w.c.FileRoot = true, "root-1", "/auth-root"
	u, err := s.db.CreateUser("模板管理员", "fixture-password-1", "admin")
	if err != nil {
		t.Fatal(err)
	}
	user, token, err := s.db.Login(u.Username, "fixture-password-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	session, err := s.db.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	a := Actor{User: user, SessionID: session, IP: "127.0.0.1", Recheck: func() error { _, err := s.db.Session(token); return err }}
	node, err := s.db.Node(ctx, in.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	dirs := newTemplateTestDirs(node.ID)
	row := seedTemplateFileRow(t, s, node, dirs, uuid.NewString(), "模板甲")
	return s, w, a, node, dirs, row, dirs.binding(dirs.leaf(row.ID), "host")
}

func templateProbe(node string) map[string]any {
	return map[string]any{"version": float64(1), "nodeId": node, "generation": "root-1", "os": "linux", "batchVersion": float64(1)}
}

// templateDirsReply 在目录绑定回执中补节点实际路径（真实节点会返回 canonicalHostPath）。
func templateDirsReply(dirs *templateTestDirs, action, key string, in map[string]any) (map[string]any, error) {
	out, err := dirs.reply(action, key, in)
	if err != nil {
		return nil, err
	}
	if b, ok := out["binding"].(map[string]any); ok {
		out["canonicalHostPath"] = catalogString(b, "hostPath")
	}
	return out, nil
}

func TestTemplateFilesAuthorizeAndBoundScope(t *testing.T) {
	ctx := t.Context()
	s, w, a, node, dirs, row, binding := templateFileFixture(t)
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return templateProbe(node.ID), nil
		case "file.resolveDirectory":
			if in["path"] != row.WorkDir || in["view"] != "host" {
				t.Fatalf("模板目录解析参数不符：%v", in)
			}
			return templateDirsReply(dirs, action, key, in)
		case fileAction:
			if !reflect.DeepEqual(in["scope"], binding) {
				t.Fatalf("模板文件派发须使用登记的目录证明：%v", in["scope"])
			}
			if in["operation"] == "readText" {
				return map[string]any{"text": "原文", "revision": "v1"}, nil
			}
			return map[string]any{"entries": []any{map[string]any{"name": "server.cfg", "kind": "file", "size": "3", "modifiedAt": "2026-12-09T00:00:00Z"}}}, nil
		}
		t.Fatalf("模板文件窗口不应调用 %s", action)
		return nil, nil
	}
	page, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	want := FileScopeVersion("template", node.ID, row.ID, binding)
	if page.ScopeVersion != want || page.ScopeVersion == FileScopeVersion("", "", row.ID, binding) {
		t.Fatalf("模板作用域须绑定目标类型、节点、模板编号与目录证明：%q", page.ScopeVersion)
	}
	if page.ScopeVersion == FileScopeVersion("template", uuid.NewString(), row.ID, binding) {
		t.Fatal("不同节点的模板作用域不能相同")
	}
	text, err := s.ReadTemplateFileText(ctx, a, node.ID, row.ID, "server.cfg", page.ScopeVersion)
	if err != nil || text.Text != "原文" || text.Revision != "v1" {
		t.Fatal(text, err)
	}
	if _, err := s.ReadTemplateFileText(ctx, a, node.ID, row.ID, "server.cfg", FileScopeVersion("", "", row.ID, binding)); !errors.Is(err, ErrConflict) {
		t.Fatalf("实例算式的版本不得用于模板：%v", err)
	}
	// 普通实例文件接口不能借模板编号或模板版本访问模板目录。
	if _, err := s.ListFiles(ctx, a, row.ID, "", "", page.ScopeVersion); !errors.Is(err, ErrNotFound) {
		t.Fatalf("实例路由不得接受模板编号：%v", err)
	}
	if _, err := s.ListTemplateFiles(ctx, a, uuid.NewString(), row.ID, "", "", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("模板文件必须按所属节点查证：%v", err)
	}
	// 普通用户不提供模板文件业务。
	ordinary, err := s.db.CreateUser("普通用户", "fixture-password-2", "user")
	if err != nil {
		t.Fatal(err)
	}
	ou, _, err := s.db.Login(ordinary.Username, "fixture-password-2", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ouser := Actor{User: ou, Recheck: a.Recheck}
	if _, err := s.ListTemplateFiles(ctx, ouser, node.ID, row.ID, "", "", ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("普通用户不应访问模板文件：%v", err)
	}
	// 目录对象被替换（同名新目录）时拒绝使用登记的旧证明。
	dirs.identity = func(p string) string { return p + "-replaced" }
	if _, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("目录对象证明不符必须拒绝：%v", err)
	}
	dirs.identity = nil
	// 文件授权代次变化后不再沿用登记时的目录证明。
	dirs.generation = "root-2"
	if _, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("授权代次变化必须拒绝：%v", err)
	}
	dirs.generation = "root-1"
	// 切到正式单节点后，模板新业务被拒绝。
	if _, _, err := s.db.SetPanelNodeMode(ctx, store.SingleNode); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("非多节点模式不应开放模板文件：%v", err)
	}
}

func TestTemplateFileOperationReceiptIsolation(t *testing.T) {
	ctx := t.Context()
	s, w, a, node, dirs, row, _ := templateFileFixture(t)
	dispatched := 0
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return templateProbe(node.ID), nil
		case "file.resolveDirectory":
			return templateDirsReply(dirs, action, key, in)
		case fileAction:
			if in["operation"] == "list" {
				return map[string]any{"entries": []any{}}, nil
			}
			dispatched++
			if in["operation"] == "create" || in["operation"] == "writeText" {
				return map[string]any{}, nil
			}
			if in["operation"] == "delete" {
				return map[string]any{"taskId": "task-1"}, nil
			}
		}
		t.Fatalf("不应调用 %s", action)
		return nil, nil
	}
	page, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	in := FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Action: "create", Path: "server.cfg", Kind: "file"}
	view, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, in)
	if err != nil || view.Status != opCompleted || dispatched != 1 {
		t.Fatalf("模板文件操作：%v %v dispatched=%d", view, err, dispatched)
	}
	got, err := s.TemplateFileOperationStatus(ctx, a, node.ID, row.ID, in.RequestID)
	if err != nil || got.Status != opCompleted {
		t.Fatal(got, err)
	}
	// 同一原编号同输入回原单，不重复派发；不同目标类型不能复用。
	if replay, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, in); err != nil || replay.ID != in.RequestID || dispatched != 1 {
		t.Fatalf("模板原号重放：%v %v", replay, err)
	}
	if _, err := s.FileOperation(ctx, a, row.ID, in); !errors.Is(err, ErrNotFound) {
		t.Fatalf("实例文件入口不得重放模板回执：%v", err)
	}
	if _, err := s.TemplateFileOperation(ctx, a, node.ID, uuid.NewString(), in); !errors.Is(err, ErrNotFound) {
		t.Fatalf("模板编号不存在不得复用原回执：%v", err)
	}
	if _, err := s.TemplateFileOperationStatus(ctx, a, node.ID, uuid.NewString(), in.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨模板查证不得命中：%v", err)
	}
	if _, err := s.TemplateFileOperationStatus(ctx, a, uuid.NewString(), row.ID, in.RequestID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨节点查证不得命中：%v", err)
	}
	// 模板写入回执记录目标类型、作用域与登记代次，供维护按 scope 退休。
	receipt, err := s.readFileReceipt(ctx, in.RequestID)
	if err != nil || receipt.targetKind() != "template" || receipt.Instance != row.ID || receipt.Node != node.ID ||
		receipt.Registration != node.Registration || receipt.Scope != page.ScopeVersion {
		t.Fatalf("模板回执字段不符：%+v %v", receipt, err)
	}
	// 未终结的节点任务使目录处于占用状态；原号核对到终态后解除。
	del := FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Action: "delete", Path: "server.cfg", Kind: "directory"}
	if view, err := s.TemplateFileOperation(ctx, a, node.ID, row.ID, del); err != nil || view.Status != opPending {
		t.Fatalf("模板目录任务：%v %v", view, err)
	}
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "template"); err != nil || !busy {
		t.Fatalf("未终结模板写入必须阻塞维护：%v %v", busy, err)
	}
	gw, ok := s.wire.(*filesTestGateway)
	if !ok {
		gw = &filesTestGateway{catalogTestWire: w}
		s.wire = gw
	}
	gw.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if task != "task-1" {
			t.Fatalf("任务编号不符：%s", task)
		}
		return instancewire.TaskResult{TaskID: "task-1", State: "succeeded", Result: map[string]any{}}, nil
	}
	after, err := s.TemplateFileOperationStatus(ctx, a, node.ID, row.ID, del.RequestID)
	if err != nil || after.Status != opCompleted {
		t.Fatal(after, err)
	}
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "template"); err != nil || busy {
		t.Fatalf("终态后不应再占用：%v %v", busy, err)
	}
}

func TestTemplateUploadBatchBusyAndTicketRetirement(t *testing.T) {
	ctx := t.Context()
	s, w, a, node, dirs, row, _ := templateFileFixture(t)
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return templateProbe(node.ID), nil
		case "file.resolveDirectory":
			return templateDirsReply(dirs, action, key, in)
		case "file.instanceTransferRevoke":
			if in["transferId"] != "ticket-1" {
				t.Fatalf("撤销须带原票据编号：%v", in)
			}
			return map[string]any{}, nil
		case fileAction:
			return map[string]any{"entries": []any{}}, nil
		}
		t.Fatalf("不应调用 %s", action)
		return nil, nil
	}
	gw := &filesTestGateway{catalogTestWire: w}
	gw.transfer = func(node, p string, b map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		if node != row.NodeID || p != "world.dat" || !upload {
			t.Fatalf("签票参数不符：%s %s upload=%v", node, p, upload)
		}
		return instancewire.FileTicket{ID: "ticket-1", URL: "https://node.invalid/t/ticket-1", ExpiresAt: until}, nil
	}
	s.wire = gw
	page, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	batch := FileUploadBatchInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Paths: []string{"world.dat"}}
	if view, err := s.CreateTemplateFileUploadBatch(ctx, a, node.ID, row.ID, batch); err != nil || view.ID != batch.RequestID {
		t.Fatal(view, err)
	}
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "template"); err != nil || !busy {
		t.Fatalf("仍开放的上传批次必须阻塞维护：%v %v", busy, err)
	}
	ticket, err := s.IssueTemplateFileTransfer(ctx, a, node.ID, row.ID, FileTransferInput{Path: "world.dat", Direction: "upload", ScopeVersion: page.ScopeVersion, BatchID: batch.RequestID}, false)
	if err != nil || ticket.ID == "" || ticket.URL != "https://node.invalid/t/ticket-1" {
		t.Fatalf("模板上传票据：%v %v", ticket, err)
	}
	receipt, err := s.readFileReceipt(ctx, ticket.ID)
	if err != nil || receipt.targetKind() != "template" || receipt.Registration != node.Registration || receipt.Scope != page.ScopeVersion ||
		receipt.TransferState == nil || receipt.TransferState.Status != "ready" || receipt.UploadBatchID != batch.RequestID {
		t.Fatalf("模板票据回执字段不符：%+v %v", receipt, err)
	}
	if view, err := s.FinishTemplateFileUploadBatch(ctx, a, node.ID, row.ID, batch.RequestID); err != nil || view.BatchClosed == nil || !*view.BatchClosed {
		t.Fatalf("模板上传批次收尾：%v %v", view, err)
	}
	// 已签发未开始的票据不算占用；它由维护按作用域撤销后退休。
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "template"); err != nil || busy {
		t.Fatalf("ready 票据不应阻塞维护：%v %v", busy, err)
	}
	if err := s.RevokeTargetFileTickets(ctx, row.ID, "template", page.ScopeVersion); err != nil {
		t.Fatal(err)
	}
	revoked, err := s.readFileReceipt(ctx, ticket.ID)
	if err != nil || revoked.TransferID != "" || revoked.TransferState.Status != "expired" {
		t.Fatalf("撤销后票据应退休：%+v %v", revoked, err)
	}
	if _, err := s.TemplateFileTransferStatus(ctx, a, node.ID, row.ID, ticket.ID); err != nil {
		t.Fatalf("原号状态仍可核对：%v", err)
	}
	if err := s.db.ExpireTargetFileReceipts(ctx, row.ID, "template", page.ScopeVersion, s.now()); err != nil {
		t.Fatal(err)
	}
	// 升级前未记录 Scope 的实例回执也须按同一目标退休。
	legacy := fileReceipt{FileOperationView: FileOperationView{ID: uuid.NewString()}, ActorID: a.User.ID, ActorName: a.User.Username, ActorRole: "admin", Session: a.SessionID,
		Instance: "old-instance", Node: node.ID, Action: "upload", TransferID: "legacy-ticket", TransferState: &FileTransferView{Status: "ready"}, TransferUntil: s.now().Add(time.Hour), WorkDir: "/games/base/instance"}
	data, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if added, err := s.db.AddInstanceFileReceipt(ctx, legacy.ID, s.now().Add(time.Hour), nil, data); err != nil || !added {
		t.Fatal(err)
	}
	if err := s.db.ExpireTargetFileReceipts(ctx, "old-instance", "instance", FileScopeVersion("", "", "old-instance", map[string]any{"hostPath": "/games/base/instance"}), s.now()); err != nil {
		t.Fatal(err)
	}
	if old, err := s.readFileReceipt(ctx, legacy.ID); err != nil || old.TransferState.Status != "expired" {
		t.Fatalf("旧版无作用域实例票据必须退休：%+v %v", old, err)
	}
}

func TestInstanceFileWritesRejectWhileTemplateMaintenanceOccupies(t *testing.T) {
	ctx := t.Context()
	s, w, a, node, dirs, row, _ := templateFileFixture(t)
	snapID := uuid.NewString()
	instance := Record{ID: uuid.NewString(), NodeID: node.ID, NodeName: "节点甲", Provider: instancewire.Native, RemoteID: snapID,
		Name: "实例甲", WorkDir: "/games/base/instance"}
	instance.Directories = []Directory{{Path: instance.WorkDir, Binding: dirs.binding(instance.WorkDir, "host")}}
	if err := s.put(ctx, instance); err != nil {
		t.Fatal(err)
	}
	w.snap = instancewire.Snapshot{ID: snapID, Mode: "native", Config: map[string]any{"cwd": instance.WorkDir}}
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return templateProbe(node.ID), nil
		case "file.resolveDirectory":
			return templateDirsReply(dirs, action, key, in)
		case fileAction:
			if in["operation"] == "list" {
				return map[string]any{"entries": []any{}}, nil
			}
		}
		t.Fatalf("占用校验前不应派发文件调用 %s", action)
		return nil, nil
	}
	page, err := s.ListFiles(ctx, a, instance.ID, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	op := store.InstanceTemplateOperationRow{ID: uuid.NewString(), NodeID: node.ID, Registration: node.Registration, InstanceID: instance.ID, TemplateID: row.ID, TemplateVersion: row.Version}
	if err := s.db.ReserveInstanceTemplateOperation(ctx, op, store.PortTarget{}, "", func(store.PortSnapshot) ([]byte, []ports.Assignment, error) {
		return []byte(`{"action":"updateInstanceFromTemplate","templateId":"` + row.ID + `"}`), nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	if busy, err := s.instanceTemplateWriteBusy(ctx, instance.ID); err != nil || !busy {
		t.Fatalf("维护占用应生效：%v %v", busy, err)
	}
	if _, err := s.CreateFileUploadBatch(ctx, a, instance.ID, FileUploadBatchInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Paths: []string{"x.cfg"}}); !errors.Is(err, ErrConflict) {
		t.Fatalf("维护占用期间不得登记上传批次：%v", err)
	}
	if _, err := s.IssueFileTransfer(ctx, a, instance.ID, FileTransferInput{Path: "x.cfg", Direction: "upload", ScopeVersion: page.ScopeVersion}, false); !errors.Is(err, ErrConflict) {
		t.Fatalf("维护占用期间不得签发上传票据：%v", err)
	}
	if _, err := s.FileOperation(ctx, a, instance.ID, FileOperationInput{RequestID: uuid.NewString(), ScopeVersion: page.ScopeVersion, Action: "create", Path: "x.cfg", Kind: "file"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("维护占用期间不得提交文件写入：%v", err)
	}
}

// 模板编号可能与历史实例编号相同：占用、撤销与退休都必须按目标类型隔离，不能跨类型扫描同 ID 回执。
func TestTemplateFileMaintenanceIsolatesSameIDInstanceTickets(t *testing.T) {
	ctx := t.Context()
	s, w, a, node, dirs, row, _ := templateFileFixture(t)
	var revoked []string
	w.call = func(action, key string, in map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return templateProbe(node.ID), nil
		case "file.resolveDirectory":
			return templateDirsReply(dirs, action, key, in)
		case "file.instanceTransferRevoke":
			revoked = append(revoked, catalogString(in, "transferId"))
			return map[string]any{}, nil
		case fileAction:
			return map[string]any{"entries": []any{}}, nil
		}
		t.Fatalf("不应调用 %s", action)
		return nil, nil
	}
	gw := &filesTestGateway{catalogTestWire: w}
	gw.transfer = func(nodeID, p string, b map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "template-ticket", URL: "https://node.invalid/t/template-ticket", ExpiresAt: until}, nil
	}
	s.wire = gw
	page, err := s.ListTemplateFiles(ctx, a, node.ID, row.ID, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	templateTicket, err := s.IssueTemplateFileTransfer(ctx, a, node.ID, row.ID, FileTransferInput{Path: "world.dat", Direction: "upload", ScopeVersion: page.ScopeVersion}, false)
	if err != nil {
		t.Fatal(err)
	}
	instanceScope := FileScopeVersion("", "", row.ID, dirs.binding("/games/base/instance", "host"))
	legacy := fileReceipt{FileOperationView: FileOperationView{ID: uuid.NewString()}, ActorID: a.User.ID, ActorName: a.User.Username, ActorRole: "admin", Session: a.SessionID,
		Instance: row.ID, Node: node.ID, Action: "upload", TransferID: "legacy-ticket", TransferState: &FileTransferView{Status: "running"}, TransferUntil: s.now().Add(time.Hour), WorkDir: "/games/base/instance"}
	current := fileReceipt{FileOperationView: FileOperationView{ID: uuid.NewString()}, ActorID: a.User.ID, ActorName: a.User.Username, ActorRole: "admin", Session: a.SessionID,
		Instance: row.ID, Target: "instance", Node: node.ID, Action: "upload", TransferID: "instance-ticket", TransferState: &FileTransferView{Status: "ready"}, TransferUntil: s.now().Add(time.Hour), WorkDir: "/games/base/instance", Scope: instanceScope, Registration: node.Registration}
	for _, receipt := range []fileReceipt{legacy, current} {
		data, err := json.Marshal(receipt)
		if err != nil {
			t.Fatal(err)
		}
		if added, err := s.db.AddInstanceFileReceipt(ctx, receipt.ID, s.now().Add(time.Hour), nil, data); err != nil || !added {
			t.Fatal(err)
		}
	}
	// 实例的未终结传输只占用实例，不占用同编号模板；模板 ready 票据不占用模板。
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "template"); err != nil || busy {
		t.Fatalf("模板占用不得扫描同编号实例回执：%v %v", busy, err)
	}
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, "instance"); err != nil || !busy {
		t.Fatalf("实例占用应命中实例未终结传输：%v %v", busy, err)
	}
	if busy, err := s.instanceTemplateFileBusy(ctx, row.ID, ""); err != nil || !busy {
		t.Fatalf("空类型只表示实例：%v %v", busy, err)
	}
	// 模板作用域不一致时既不撤销节点票据也不改回执。
	other := FileScopeVersion("template", node.ID, row.ID, map[string]any{"hostPath": "/elsewhere"})
	if err := s.RevokeTargetFileTickets(ctx, row.ID, "template", other); err != nil || len(revoked) != 0 {
		t.Fatalf("错误作用域不得撤销票据：%v %v", revoked, err)
	}
	if err := s.db.ExpireTargetFileReceipts(ctx, row.ID, "template", other, s.now()); err != nil {
		t.Fatal(err)
	}
	if kept, err := s.readFileReceipt(ctx, templateTicket.ID); err != nil || kept.TransferID != "template-ticket" || kept.TransferState.Status != "ready" {
		t.Fatalf("模板回执不应被错误作用域退休：%+v %v", kept, err)
	}
	// 实例作用域退休：旧版无 Scope 回执与当前作用域回执都命中，模板回执不受影响。
	if err := s.db.ExpireTargetFileReceipts(ctx, row.ID, "instance", instanceScope, s.now()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{legacy.ID, current.ID} {
		got, err := s.readFileReceipt(ctx, id)
		if err != nil || got.TransferState.Status != "expired" {
			t.Fatalf("实例回执应退休（旧版无 Scope 也命中）：%+v %v", got, err)
		}
	}
	if kept, err := s.readFileReceipt(ctx, templateTicket.ID); err != nil || kept.TransferState.Status != "ready" {
		t.Fatalf("模板回执不得被实例作用域退休：%+v %v", kept, err)
	}
	// 模板作用域退休：只撤销模板票据，绝不触及同编号实例的旧票据。
	if err := s.RevokeTargetFileTickets(ctx, row.ID, "template", page.ScopeVersion); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(revoked, []string{"template-ticket"}) {
		t.Fatalf("只应撤销模板票据：%v", revoked)
	}
	if gone, err := s.readFileReceipt(ctx, templateTicket.ID); err != nil || gone.TransferID != "" || gone.TransferState.Status != "expired" {
		t.Fatalf("模板撤销后应退休：%+v %v", gone, err)
	}
	for id, transferID := range map[string]string{legacy.ID: "legacy-ticket", current.ID: "instance-ticket"} {
		got, err := s.readFileReceipt(ctx, id)
		if err != nil || got.TransferID != transferID {
			t.Fatalf("实例票据编号不应被模板撤销清空：%+v %v", got, err)
		}
	}
}
