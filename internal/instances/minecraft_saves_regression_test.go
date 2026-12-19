package instances

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func saveRead(t *testing.T, s *Service, id, key string) store.SaveOp {
	t.Helper()
	o, e := s.findSaveOp(context.Background(), id, key)
	if e != nil {
		t.Fatal(e)
	}
	return o
}

// BLOCKER 1 / 同步适配轻量 inspect：预览时无世界，排队期间世界出现但操作未带 guardSaveId，
// 派发前重查 inspect 必须直接拒绝并释放锁；浅层 targetBytes=0 不误判为无世界。
func TestMinecraftSaveActivateWorldAppearsBeforeDispatchRejectsCleanly(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	// 先产生一个可切换的源存档（备份过程本身在旧世界存在时完成）。
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	if e = s.advanceSave(ctx, op); e != nil {
		t.Fatal(e)
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, op.ID)); e != nil {
		t.Fatal(e)
	}
	backup := saveRead(t, s, r.ID, op.ID)
	if backup.Status != "succeeded" {
		t.Fatal(backup)
	}
	// 预览时无世界。
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": map[string]any{"hostPath": r.WorkDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": false, "targetBytes": float64(0), "targetRoles": []any{}, "library": map[string]any{"exists": false}}, nil
		}
		t.Fatal(action)
		return nil, nil
	}
	p, e := s.SaveCatalog(ctx, a, r.ID, backup.SaveID, "preview", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	preview := p.(map[string]any)
	if preview["createGuard"] != false || preview["replaceGuardSaveId"] != "" {
		t.Fatal(preview)
	}
	act, e := s.CreateSave(ctx, a, r.ID, backup.SaveID, "activate", SaveInput{RequestID: uuid.NewString(), Version: 1, Token: preview["previewToken"].(string)})
	if e != nil {
		t.Fatal(e)
	}
	actKey := act.(store.SaveView).ID
	if aop := saveRead(t, s, r.ID, actKey); aop.Guard != "" {
		t.Fatal("无世界预览不得生成保护包编号")
	}
	// 排队期间世界出现；此时浅层 inspect 报告 targetExists=true、targetBytes=0。
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": map[string]any{"hostPath": r.WorkDir, "filePath": "/instance", "generation": "authorized", "proof": map[string]any{"identity": "node-root-inode", "birth": "root-birth"}, "canRemove": true}}, nil
		case instancewire.SaveAction:
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}}, nil
		}
		t.Fatal(action)
		return nil, nil
	}
	submitted := w.submitted
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, actKey)); e != nil {
		t.Fatal(e)
	}
	live := saveRead(t, s, r.ID, actKey)
	if live.Status != "failed" || !strings.Contains(live.Message, "重新预览") {
		t.Fatalf("排队期间出现世界必须失败并提示重新预览：%+v", live)
	}
	if w.submitted != submitted {
		t.Fatal("不得向 Agent 派发无保护的切换")
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("明确失败后必须释放独占锁：%v %v", busy, e)
	}
}

func TestMinecraftSaveActivatePreJournalRejectionFinishesFailed(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	p, e := s.SaveCatalog(ctx, a, r.ID, op.SaveID, "preview", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	act, e := s.CreateSave(ctx, a, r.ID, op.SaveID, "activate", SaveInput{RequestID: uuid.NewString(), Version: 1, Token: p.(map[string]any)["previewToken"].(string), Confirm: true})
	if e != nil {
		t.Fatal(e)
	}
	key := act.(store.SaveView).ID
	w.submit = func(map[string]any) (string, error) {
		return "", status.Error(codes.InvalidArgument, "存档操作失败：目标世界存在性与保护包编号不一致（未创建未决日志）")
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	live := saveRead(t, s, r.ID, key)
	if live.Status != "failed" {
		t.Fatalf("日志创建前明确拒绝必须直接失败，不得锁死为 needsReview：%+v", live)
	}
}

// BLOCKER 4：源包或旧保护包存在活跃下载引用时必须等待，引用释放后再派发。
func TestMinecraftSaveActivateWaitsForSourceDownloadReference(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	p, e := s.SaveCatalog(ctx, a, r.ID, op.SaveID, "preview", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	act, e := s.CreateSave(ctx, a, r.ID, op.SaveID, "activate", SaveInput{RequestID: uuid.NewString(), Version: 1, Token: p.(map[string]any)["previewToken"].(string), Confirm: true})
	if e != nil {
		t.Fatal(e)
	}
	key := act.(store.SaveView).ID
	now := s.now()
	receipt := fileReceipt{
		FileOperationView: FileOperationView{ID: uuid.NewString()},
		ActorID:           a.User.ID, ActorRole: a.User.Role, Session: a.SessionID,
		Instance: r.ID, Node: r.NodeID, NodeName: r.NodeName, Action: "download",
		FilePath: savePath(op.SaveID), TransferUntil: now.Add(time.Hour),
		TransferState: &FileTransferView{Status: "ready", BytesTransferred: "0"},
	}
	raw, e := json.Marshal(receipt)
	if e != nil {
		t.Fatal(e)
	}
	if added, e := s.db.AddInstanceFileReceipt(ctx, receipt.ID, now.Add(time.Hour), new(now.Add(5*time.Second)), raw); e != nil || !added {
		t.Fatal(added, e)
	}
	submitted := w.submitted
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	if w.submitted != submitted {
		t.Fatal("源包下载引用未释放前不得派发切换")
	}
	// 释放引用（完成传输，renew_at 置空）。
	receipt.TransferState.Status = "completed"
	raw, _ = json.Marshal(receipt)
	if e = s.db.UpdateInstanceFileReceipt(ctx, receipt.ID, nil, raw, nil); e != nil {
		t.Fatal(e)
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	if w.submitted == submitted || w.last["operation"] != "activate" {
		t.Fatal("源包引用释放后应派发切换", w.last)
	}
}

// BLOCKER 5：normalize / pack 失败但 Agent 保留未决日志时必须进入 needsReview 并可恢复。
func TestMinecraftSavePackFailureWithPendingJournalNeedsReview(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	if e = s.advanceSave(ctx, op); e != nil {
		t.Fatal(e)
	}
	op = saveRead(t, s, r.ID, op.ID)
	if op.Status != "running" || op.Phase != "poll" {
		t.Fatal(op)
	}
	// Agent 任务失败且 inspect 仍报告该 opId 的未决日志。
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" {
			return map[string]any{"levelName": "新世界", "targetExists": true, "library": map[string]any{"exists": false}, "pendingOps": []any{map[string]any{"opId": op.Journal, "kind": "pack", "phase": "needsReview", "committed": false, "canRollback": true}}}, nil
		}
		return baseCall(action, key, m)
	}
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed", Message: "回滚未完成，已保留待恢复日志"}, nil
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, op.ID)); e != nil {
		t.Fatal(e)
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "needsReview" {
		t.Fatalf("保留未决日志时必须转 needsReview 保留恢复入口：%+v", live)
	}
	// 恢复入口可用：recheck 成功转为排队。
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	resumed := saveRead(t, s, r.ID, op.ID)
	if resumed.Status != "queued" || resumed.Phase != "recover" {
		t.Fatalf("recover(recheck) 必须可排队恢复：%+v", resumed)
	}
}

func TestMinecraftSavePackFailureWithoutJournalFails(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	if e = s.advanceSave(ctx, op); e != nil {
		t.Fatal(e)
	}
	op = saveRead(t, s, r.ID, op.ID)
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" {
			return map[string]any{"levelName": "新世界", "targetExists": true, "library": map[string]any{"exists": false}, "pendingOps": []any{}}, nil
		}
		return baseCall(action, key, m)
	}
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed", Message: "世界角色不符"}, nil
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, op.ID)); e != nil {
		t.Fatal(e)
	}
	if live := saveRead(t, s, r.ID, op.ID); live.Status != "failed" {
		t.Fatalf("无未决日志应直接失败：%+v", live)
	}
}

// BLOCKER 6：forced 停止或缺失正常停止回执时不得当作正常停服并复开。
func TestMinecraftSaveStopAndResumeRequiresExplicitNormalExit(t *testing.T) {
	for _, tc := range []struct {
		name, stopMode, wantFragment string
	}{
		{"forced", "forced", "原服未自动恢复"},
		{"missing", "", "原服未自动恢复"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, w, a, r := saveFixture(t)
			ctx := t.Context()
			w.snap.State, w.snap.RunID, w.snap.RunMode = "running", uuid.NewString(), "native"
			res, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString(), Mode: "stopAndResume"})
			if e != nil {
				t.Fatal(e)
			}
			key := res.(store.SaveView).ID
			if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
				t.Fatal(e)
			}
			o := saveRead(t, s, r.ID, key)
			power, e := s.readOperation(ctx, o.Power)
			if e != nil {
				t.Fatal(e)
			}
			power.Status, power.StopMode = opCompleted, tc.stopMode
			if e = s.writeOperation(ctx, &power, false); e != nil {
				t.Fatal(e)
			}
			w.snap.State = "stopped"
			submitted := w.submitted
			if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
				t.Fatal(e)
			}
			live := saveRead(t, s, r.ID, key)
			if live.Status != "failed" || !strings.Contains(live.Message, tc.wantFragment) {
				t.Fatalf("非正常停止不能自动复开备份：%+v", live)
			}
			if w.submitted != submitted {
				t.Fatal("停止证据不足不得派发打包或复开")
			}
			if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
				t.Fatal("失败后应释放锁", busy, e)
			}
		})
	}
}

// BLOCKER 10：API Key 命中启用面板代理的节点时必须在签票前明确拒绝。
func TestMinecraftSaveTransferRejectsAPIKeyOnProxyNode(t *testing.T) {
	s, w, a, token, r, _ := fileFixture(t)
	ctx := t.Context()
	r.GamePresetID = "builtin:paper"
	if e := s.update(ctx, r); e != nil {
		t.Fatal(e)
	}
	// 节点登记为局域网地址，默认启用面板代理。
	node, e := s.db.Node(ctx, r.NodeID)
	if e != nil {
		t.Fatal(e)
	}
	node.Endpoint = "http://127.0.0.1:4950"
	if e = s.db.UpdateNode(ctx, node); e != nil {
		t.Fatal(e)
	}
	key, e := s.db.CreateAPIKey(a.User.ID, token, "mcp")
	if e != nil {
		t.Fatal(e)
	}
	mcp := a
	mcp.SessionID, e = s.db.InstanceAPIKeyID(ctx, key.Key, a.User.ID)
	if e != nil {
		t.Fatal(e)
	}
	mcp.Recheck = func() error { return s.db.CheckInstanceSession(ctx, mcp.SessionID, mcp.User.ID) }
	w.call = func(action, _ string, _ map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": r.Directories[0].Binding}, nil
		}
		return nil, errors.New("unexpected call " + action)
	}
	called := false
	w.transfer = func(string, string, map[string]any, bool, bool, time.Time, time.Time, uint64, string) (instancewire.FileTicket, error) {
		called = true
		return instancewire.FileTicket{}, errors.New("不应签票")
	}
	scopeVersion := (fileScope{binding: r.Directories[0].Binding}).version(r.ID)
	_, transferErr := s.IssueFileTransfer(ctx, mcp, r.ID, FileTransferInput{Path: "x.dat", Direction: "download", ScopeVersion: scopeVersion}, false)
	if !errors.Is(transferErr, ErrConflict) || !strings.Contains(transferErr.Error(), "浏览器会话") {
		t.Fatalf("API Key 代理节点须返回可执行错误：%v", transferErr)
	}
	if called {
		t.Fatal("命中代理节点时不得签出不可用票据")
	}
}

// BLOCKER：代理节点上同账号 API Key 复用浏览器正在上传的 importOpId 请求签票时，
// 必须在创建目录、撤销原传输之前就被拒绝，确保零副作用且原浏览器传输完好保留。
func TestMinecraftSaveTransferAPIKeyOnProxyNodeKeepsBrowserUpload(t *testing.T) {
	s, w, a, token, r := saveFixtureWithToken(t)
	ctx := t.Context()
	// 节点登记为局域网地址，默认启用面板文件代理。
	node, e := s.db.Node(ctx, r.NodeID)
	if e != nil {
		t.Fatal(e)
	}
	node.Endpoint = "http://127.0.0.1:4950"
	if e = s.db.UpdateNode(ctx, node); e != nil {
		t.Fatal(e)
	}
	key, e := s.db.CreateAPIKey(a.User.ID, token, "mcp")
	if e != nil {
		t.Fatal(e)
	}
	mcp := a
	mcp.SessionID, e = s.db.InstanceAPIKeyID(ctx, key.Key, a.User.ID)
	if e != nil {
		t.Fatal(e)
	}
	mcp.Recheck = func() error { return s.db.CheckInstanceSession(ctx, mcp.SessionID, mcp.User.ID) }
	baseCall := w.call
	creates, revokes := 0, 0
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case fileAction:
			switch m["operation"] {
			case "create":
				creates++
				return map[string]any{}, nil
			case "list":
				return map[string]any{"entries": []any{}}, nil
			}
			t.Fatal("不应有其他文件操作", m)
		case "file.instanceTransferRevoke":
			revokes++
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	transfers := 0
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		transfers++
		if !upload || path != uploadPath(op.ID) {
			t.Fatal(node, path, upload)
		}
		return instancewire.FileTicket{ID: "browser-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	// 浏览器会话先为导入申请上传票据：创建目录并登记 o.Transfer。
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	browser := ticket.(FileTransferTicket)
	if transfers != 1 || creates != 3 || revokes != 0 {
		t.Fatal("浏览器签票应创建 3 组上传目录并恰好签一张票", transfers, creates, revokes)
	}
	// 同账号 API Key 复用同一 importOpId 请求签票：必须在任何节点副作用前被拒绝。
	if _, e = s.SaveTransfer(ctx, mcp, r.ID, SaveInput{Import: op.ID}, false); !errors.Is(e, ErrConflict) || !strings.Contains(e.Error(), "浏览器会话") {
		t.Fatalf("代理节点上的 API Key 必须被拒绝：%v", e)
	}
	if creates != 3 || revokes != 0 || transfers != 1 {
		t.Fatalf("拒绝必须零副作用，不得建目录、撤销原传输或再签票：creates=%d revokes=%d transfers=%d", creates, revokes, transfers)
	}
	// 原浏览器传输完好保留，原操作仍指向原票。
	live, e := s.findSaveOp(ctx, r.ID, op.ID)
	if e != nil || live.Transfer != browser.ID {
		t.Fatal(live, e)
	}
	receipt, e := s.readFileReceipt(ctx, browser.ID)
	if e != nil || receipt.TransferID != "browser-transfer" || receipt.TransferState == nil || receipt.TransferState.Status != "ready" {
		t.Fatalf("原浏览器传输必须保留 ready 状态：%+v %v", receipt, e)
	}
}

// BLOCKER 13：对账必须按 includeItems/itemsCursor 分页契约拉完全部条目再综合判定，
// 绝不因大库分页截断把正常条目误判为 missing；普通 list/预览的轻量 inspect 不请求 items。
func TestMinecraftSaveReconcilePagesAllItemsBeforeJudging(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	var ids []string
	for range 2 {
		out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
		if e != nil {
			t.Fatal(e)
		}
		op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
		for range 2 {
			if e = s.advanceSave(ctx, op); e != nil {
				t.Fatal(e)
			}
			op = saveRead(t, s, r.ID, op.ID)
		}
		if op.Status != "succeeded" {
			t.Fatal(op)
		}
		ids = append(ids, op.SaveID)
	}
	items, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(items) != 2 {
		t.Fatal(items, e)
	}
	size := map[string]int64{}
	for _, x := range items {
		size[x.ID] = x.Size
	}
	light := func() map[string]any {
		return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{}, "itemsScanned": false, "nextItemsCursor": ""}
	}
	// mode 控制最后一页内容：ok=完好、corrupt=末页条目字节不符、missing=末页条目消失、unpaged=节点不按分页契约扫描。
	mode := "ok"
	fillerID := uuid.NewString()
	var requests []map[string]any
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" {
			requests = append(requests, m)
			if m["includeItems"] != true {
				// 轻量同步 inspect：只回基础字段与 items: []。
				return light(), nil
			}
			if mode == "unpaged" {
				return light(), nil
			}
			first := map[string]any{"saveId": ids[0], "zipExists": true, "metaValid": true, "sizeBytes": size[ids[0]]}
			second := map[string]any{"saveId": ids[1], "zipExists": true, "metaValid": true, "sizeBytes": size[ids[1]]}
			filler := map[string]any{"saveId": fillerID, "zipExists": true, "metaValid": true, "sizeBytes": float64(9)}
			cursor, _ := m["itemsCursor"].(string)
			var page []any
			next := ""
			switch cursor {
			case "":
				page, next = []any{first}, "cursor-2"
			case "cursor-2":
				page, next = []any{filler}, "cursor-3"
			case "cursor-3":
				switch mode {
				case "corrupt":
					second["sizeBytes"] = second["sizeBytes"].(int64) + 1
				case "missing":
					second = nil
				}
				if second != nil {
					page = []any{second}
				}
			}
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": page, "itemsScanned": true, "nextItemsCursor": next}, nil
		}
		return baseCall(action, key, m)
	}

	listed := len(requests)
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "list", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	for _, m := range requests[listed:] {
		if m["includeItems"] == true {
			t.Fatal("普通列表的轻量 inspect 不得请求 items 分页", m)
		}
	}
	states := func() map[string]string {
		rows, e := s.db.Saves(ctx, r.ID)
		if e != nil {
			t.Fatal(e)
		}
		out := map[string]string{}
		for _, x := range rows {
			out[x.ID] = x.State
		}
		return out
	}

	start := len(requests)
	reconciled, e := s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	// 对账入口的 saveContext 先走一次轻量 inspect；随后必须带 includeItems 循环翻页。
	var paged []map[string]any
	for _, m := range requests[start:] {
		if m["includeItems"] == true {
			paged = append(paged, m)
		}
	}
	if len(paged) != 3 {
		t.Fatalf("对账必须循环翻页直到游标为空：%+v", paged)
	}
	for i, m := range paged {
		if m["includeItems"] != true || m["itemsLimit"] != 200 {
			t.Fatalf("对账请求必须带 includeItems 与 itemsLimit：%+v", m)
		}
		want := ""
		if i > 0 {
			want = fmt.Sprintf("cursor-%d", i+1)
		}
		if str(m, "itemsCursor") != want {
			t.Fatalf("游标必须逐页前进：%+v", m)
		}
	}
	if got := reconciled.(map[string]any)["orphanSaveIds"].([]string); len(got) != 1 || got[0] != fillerID {
		t.Fatalf("对账必须上报中间页的节点独有孤儿条目且不自动删除：%+v", got)
	}
	for id, state := range states() {
		if state != "ready" {
			t.Fatalf("跨页拉完全部条目后不得误判缺失或损坏：%s=%s", id, state)
		}
	}

	mode = "corrupt"
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	if got := states(); got[ids[1]] != "corrupt" || got[ids[0]] != "ready" {
		t.Fatalf("字节不符应判损坏且不影响其他条目：%+v", got)
	}
	mode = "missing"
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	if got := states(); got[ids[1]] != "missing" || got[ids[0]] != "ready" {
		t.Fatalf("包体消失应判缺失且不得牵连其他条目：%+v", got)
	}

	mode = "unpaged"
	before := states()
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{}); !errors.Is(e, ErrConflict) {
		t.Fatalf("节点未按分页契约扫描时必须中止对账防误判：%v", e)
	}
	if got := states(); !maps.Equal(got, before) {
		t.Fatalf("中止对账不得改写条目状态：%+v -> %+v", before, got)
	}
}

// BLOCKER 8：翻页不得设固定页数上限；50 个满页 + 第 51 个空尾页必须成功对账，
// 游标回环（未严格前进）必须中止。
func TestMinecraftSaveReconcileFiftyPagesPlusEmptyTail(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	if op.Status != "succeeded" {
		t.Fatal(op)
	}
	rows, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	itemID, itemSize := rows[0].ID, rows[0].Size
	var paged []map[string]any
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" && m["includeItems"] == true {
			paged = append(paged, m)
			cursor := ""
			if raw, ok := m["itemsCursor"].(string); ok {
				cursor = raw
			}
			page := []any{map[string]any{"saveId": itemID, "zipExists": true, "metaValid": true, "sizeBytes": itemSize}}
			next := fmt.Sprintf("cursor-%d", len(paged)) // 每页新游标；末页为空。
			if cursor == fmt.Sprintf("cursor-%d", 50) {
				page, next = []any{}, ""
			}
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": page, "itemsScanned": true, "nextItemsCursor": next}, nil
		}
		return baseCall(action, key, m)
	}
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{}); e != nil {
		t.Fatalf("50 个满页加空尾页必须成功对账：%v", e)
	}
	if len(paged) != 51 {
		t.Fatalf("必须恰好翻 50 个满页加 1 个空尾页：%d", len(paged))
	}
	rows, e = s.db.Saves(ctx, r.ID)
	if e != nil || rows[0].State != "ready" {
		t.Fatalf("大库对账后条目应保持可用：%+v %v", rows, e)
	}
	// 游标回环：第 3 页返回第 2 页的游标必须中止，不得死循环。
	prevCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" && m["includeItems"] == true {
			cursor := ""
			if raw, ok := m["itemsCursor"].(string); ok {
				cursor = raw
			}
			next := ""
			switch cursor {
			case "":
				next = "c2"
			case "c2":
				next = "c3"
			case "c3":
				next = "c2" // 回环。
			}
			return map[string]any{"levelName": "新世界", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{map[string]any{"saveId": rows[0].ID, "zipExists": true, "metaValid": true, "sizeBytes": rows[0].Size}}, "itemsScanned": true, "nextItemsCursor": next}, nil
		}
		return prevCall(action, key, m)
	}
	if _, e = s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{}); !errors.Is(e, ErrConflict) {
		t.Fatalf("游标未严格前进必须中止对账：%v", e)
	}
}

// BLOCKER 2：切换已提交但回执不明时，被拒/失败的恢复动作绝不能把原操作转 failed 或释放锁；
// 仅 recover(recheck) 明确获知已提交后才收敛补账。
func TestMinecraftSaveCommittedActivateRollbackRejectionStaysNeedsReview(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	p, e := s.SaveCatalog(ctx, a, r.ID, op.SaveID, "preview", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	act, e := s.CreateSave(ctx, a, r.ID, op.SaveID, "activate", SaveInput{RequestID: uuid.NewString(), Version: 1, Token: p.(map[string]any)["previewToken"].(string), Confirm: true})
	if e != nil {
		t.Fatal(e)
	}
	key := act.(store.SaveView).ID
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	// 切换在节点上已提交，但回执永久不明：原操作进入 needsReview 且日志已被消费。
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "unknown", TerminalUnknown: true}, nil
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	live := saveRead(t, s, r.ID, key)
	if live.Status != "needsReview" || live.Published {
		t.Fatalf("回执不明的已提交切换应转待核查：%+v", live)
	}
	// 用户点回滚：Agent 明确拒绝（已提交不可回滚，日志已不在 pendingOps）。
	if _, e = s.SaveOperations(ctx, a, r.ID, key, "recover", SaveInput{Action: "rollback"}); e != nil {
		t.Fatal(e)
	}
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "failed", Message: "存档操作失败：原操作已提交，禁止回滚（未创建未决日志）"}, nil
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	// 轮询已派发的回滚任务并取回拒绝结果。
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	if live = saveRead(t, s, r.ID, key); live.Status != "needsReview" {
		t.Fatalf("被拒的回滚必须保持待核查，绝不转 failed 或释放锁：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || !busy {
		t.Fatalf("待核查期间独占锁必须保持：%v %v", busy, e)
	}
	// recover(recheck) 明确获知已提交：收敛补账（保护包入库、activeOriginId 更新、释放锁）。
	if _, e = s.SaveOperations(ctx, a, r.ID, key, "recover", SaveInput{Action: "recheck"}); e != nil {
		t.Fatal(e)
	}
	guard := saveRead(t, s, r.ID, key).Guard
	library := saveRead(t, s, r.ID, key).Library
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded", Result: map[string]any{
			"committed": true, "levelName": "新世界",
			"guardSave": map[string]any{"saveId": guard, "libraryId": library, "sha256": strings.Repeat("f", 64), "sizeBytes": 64, "edition": "java", "layout": "split"},
		}}, nil
	}
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	// 轮询 recheck 任务并取回已提交回执。
	if e = s.advanceSave(ctx, saveRead(t, s, r.ID, key)); e != nil {
		t.Fatal(e)
	}
	if live = saveRead(t, s, r.ID, key); live.Status != "succeeded" {
		t.Fatalf("recheck 确认已提交后必须收敛：%+v", live)
	}
	rows, e := s.db.Saves(ctx, r.ID)
	if e != nil || len(rows) != 2 {
		t.Fatalf("recheck 补账应入库保护包：%+v %v", rows, e)
	}
	if _, _, _, active, _, e := s.db.SaveLibrary(ctx, r.ID); e != nil || active != op.SaveID {
		t.Fatalf("recheck 补账应更新 activeOriginId：%q %v", active, e)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatalf("收敛后应释放独占锁：%v %v", busy, e)
	}
}

// BLOCKER 10：分页对账只合入条目扫描结果，不得覆盖已按角色脱敏的 current。
func TestMinecraftSaveReconcileKeepsSanitizedCurrentForUsers(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	op := saveRead(t, s, r.ID, out.(store.SaveView).ID)
	for range 2 {
		if e = s.advanceSave(ctx, op); e != nil {
			t.Fatal(e)
		}
		op = saveRead(t, s, r.ID, op.ID)
	}
	if op.Status != "succeeded" {
		t.Fatal(op)
	}
	baseCall := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action == instancewire.SaveAction && m["operation"] == "inspect" {
			if m["includeItems"] == true {
				// 对账分页：正常扫描并返回库内条目。
				rows, e := s.db.Saves(ctx, r.ID)
				if e != nil {
					return nil, e
				}
				page := []any{}
				for _, x := range rows {
					page = append(page, map[string]any{"saveId": x.ID, "zipExists": true, "metaValid": true, "sizeBytes": x.Size})
				}
				return map[string]any{"levelName": "/srv/private/world", "levelProblem": "level-name 含不安全路径", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": page, "itemsScanned": true, "nextItemsCursor": ""}, nil
			}
			// 轻量同步 inspect：level-name 指向宿主路径时 Agent 回原始值并带 levelProblem。
			return map[string]any{"levelName": "/srv/private/world", "levelProblem": "level-name 含不安全路径", "targetExists": true, "targetBytes": float64(0), "targetRoles": []any{"world"}, "library": map[string]any{"exists": false}, "items": []any{}, "itemsScanned": false, "nextItemsCursor": ""}, nil
		}
		return baseCall(action, key, m)
	}
	res, e := s.SaveCatalog(ctx, a, r.ID, "", "reconcile", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	cur := res.(map[string]any)["current"].(saveInspection)
	if strings.Contains(cur.Level, "/srv/") || cur.Level != "" {
		t.Fatalf("普通用户对账结果不得泄露原始 level-name：%+v", cur)
	}
	if cur.Problem == "" || strings.Contains(cur.Problem, "/srv/") {
		t.Fatalf("脱敏说明不得携带原始路径：%+v", cur)
	}
}

// 同步适配 Agent BLOCKER 6：浅层 inspect 返回 targetBytes=0 时仍按 targetExists/targetRoles 展示与操作。
func TestMinecraftSaveLightweightInspectZeroBytesStillUsable(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	// fixture 的 inspect 已返回 targetBytes=0、targetExists=true、targetRoles=["world"]。
	out, e := s.SaveCatalog(ctx, a, r.ID, "", "list", SaveInput{})
	if e != nil {
		t.Fatal(e)
	}
	list := out.(map[string]any)
	cur := list["current"].(saveInspection)
	if !cur.Exists || len(cur.Roles) != 1 || cur.Roles[0] != "world" || cur.Bytes != 0 {
		t.Fatalf("浅层 inspect 应以 targetExists/targetRoles 为准：%+v", cur)
	}
	res, e := s.CreateSave(ctx, a, r.ID, "", "backup", SaveInput{RequestID: uuid.NewString()})
	if e != nil {
		t.Fatal(e)
	}
	_ = w
	op := saveRead(t, s, r.ID, res.(store.SaveView).ID)
	if e = s.advanceSave(ctx, op); e != nil {
		t.Fatal(e)
	}
	if w.last["operation"] != "pack" {
		t.Fatal("存在世界时应正常打包", w.last)
	}
}

// BLOCKER 3：取消等待上传的导入也必须在撤票终态后派发 cleanup 清理暂存文件。
func TestMinecraftSaveCancelImportDispatchesCleanup(t *testing.T) {
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	out, e := s.CreateSave(ctx, a, r.ID, "", "import", SaveInput{RequestID: uuid.NewString(), Size: 123})
	if e != nil {
		t.Fatal(e)
	}
	op := out.(store.SaveView)
	baseCall := w.call
	binding := r.Directories[0].Binding
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceTransferRevoke":
			return map[string]any{}, nil
		case fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	w.transfer = func(node, path string, scope map[string]any, upload, secure bool, now, until time.Time, rate uint64, revision string) (instancewire.FileTicket, error) {
		return instancewire.FileTicket{ID: "node-transfer", URL: "http://node.test/token", ExpiresAt: now.Add(time.Minute)}, nil
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_IN_PROGRESS}, nil
	}
	ticket, e := s.SaveTransfer(ctx, a, r.ID, SaveInput{Import: op.ID}, false)
	if e != nil {
		t.Fatal(e)
	}
	if stored, e := s.findSaveOp(ctx, r.ID, op.ID); e != nil || stored.Transfer != ticket.(FileTransferTicket).ID {
		t.Fatal(stored, e)
	}
	// 传输仍在进行时取消必须先拒绝，避免删掉正在写入的暂存文件。
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "cancel", SaveInput{}); !errors.Is(e, ErrConflict) {
		t.Fatalf("传输未达终态不得提前清理：%v", e)
	}
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": "authorized", "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case "file.instanceTransferRevoke":
			return map[string]any{}, nil
		case instancewire.SaveAction:
			w.lastCleanup = m
			return map[string]any{"taskId": "cleanup-task"}, nil
		case fileAction:
			return map[string]any{}, nil
		}
		return baseCall(action, key, m)
	}
	w.transferGet = func(node, id string) (*pb.TransferStatus, error) {
		return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_EXPIRED}, nil
	}
	w.task = func(string, string, string, string, string) (instancewire.TaskResult, error) {
		return instancewire.TaskResult{State: "succeeded"}, nil
	}
	if _, e = s.SaveOperations(ctx, a, r.ID, op.ID, "cancel", SaveInput{}); e != nil {
		t.Fatal(e)
	}
	if w.lastCleanup == nil || w.lastCleanup["operation"] != "cleanup" || str(w.lastCleanup, "targetOpId") != op.ID {
		t.Fatal("取消导入必须在撤票终态后派发 cleanup 清理暂存", w.lastCleanup)
	}
	if w.lastCleanup["scope"] == nil || w.lastCleanup["edition"] != "java" || w.lastCleanup["layoutHint"] != "split" {
		t.Fatal("cleanup 必须按原目录绑定与版别派发", w.lastCleanup)
	}
	// 传输终止结果最终核对完成后释放独占锁。
	for range 3 {
		s.dispatchSaveQueue(ctx)
		s.scheduleWG.Wait()
	}
	live := saveRead(t, s, r.ID, op.ID)
	if live.Status != "canceled" || live.Phase != "canceled" {
		t.Fatalf("清理完成后导入操作应终止并释放锁：%+v", live)
	}
	if busy, e := s.db.SaveBusy(ctx, r.ID); e != nil || busy {
		t.Fatal("取消清理完成后独占锁必须释放", busy, e)
	}
}
