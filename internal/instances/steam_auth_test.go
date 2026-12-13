package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

type steamAuthTestWire struct {
	Gateway
	problem string
	call    func(node, plugin, action, request string, fields map[string]any) (map[string]any, error)
	cancel  func(node, task, request string) error
}

func (w *steamAuthTestWire) Capabilities(context.Context, string) (instancewire.Caps, error) {
	return instancewire.Caps{SteamProblem: w.problem}, nil
}

func (w *steamAuthTestWire) Call(_ context.Context, node, plugin, action, request string, fields map[string]any) (map[string]any, error) {
	return w.call(node, plugin, action, request, fields)
}

func (w *steamAuthTestWire) CancelSteamAuth(_ context.Context, node, task, request string) error {
	return w.cancel(node, task, request)
}

func steamAuthFixture(t *testing.T) (*Service, *steamAuthTestWire, Actor, SteamView) {
	t.Helper()
	s, _, a, in := catalogFixture(t)
	s.now = time.Now
	w := &steamAuthTestWire{}
	s.wire = w
	history, err := audit.Open(filepath.Join(t.TempDir(), "steam-audit.sqlite"), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	s.history = history
	t.Cleanup(func() { history.Close() })
	v := SteamView{OperationID: uuid.NewString(), NodeID: in.NodeID, Phase: "running", Action: "auth", TaskID: uuid.NewString()}
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.InsertSteamOperation(t.Context(), store.SteamRow{ID: v.OperationID, NodeID: v.NodeID, OwnerID: a.User.ID, Status: v.Phase, Data: data}, nil, ""); err != nil {
		t.Fatal(err)
	}
	return s, w, a, v
}

func steamAuthReply(v SteamView, account, challenge, kind string, expires float64) map[string]any {
	return map[string]any{
		"task":        map[string]any{"taskId": v.TaskID, "pluginId": instancewire.Steam, "action": "auth.run", "requestId": v.OperationID, "state": "running", "output": map[string]any{"raw": "不公开的原任务输出"}},
		"interaction": map[string]any{"accountId": account, "challenge": map[string]any{"id": challenge, "kind": kind, "expiresInMs": expires, "raw": "不公开的挑战材料"}},
	}
}

func TestSteamAuthAccountsScopeAndSwitchAudit(t *testing.T) {
	s, w, a, v := steamAuthFixture(t)
	ctx := t.Context()
	account := uuid.NewString()
	active := any(account)
	calls, writes := 0, 0
	w.call = func(node, plugin, action, request string, fields map[string]any) (map[string]any, error) {
		calls++
		if node != v.NodeID || plugin != instancewire.Steam || !steamAuthUUID(request) {
			t.Fatalf("账号操作未绑定原节点或原插件：%s %s %s", node, plugin, request)
		}
		switch action {
		case "accounts.list":
			return map[string]any{"accounts": []any{map[string]any{"accountId": account, "loginName": "test_steam", "token": "不公开的材料"}}, "activeAccountId": active}, nil
		case "accounts.active.set":
			writes++
			if len(fields) != 1 || fields["accountId"] != account {
				t.Fatal("切换目标不符")
			}
			return map[string]any{"activeAccountId": account}, nil
		default:
			t.Fatalf("意外动作：%s", action)
			return nil, nil
		}
	}
	ordinary := a
	ordinary.User.Role = "user"
	if _, err := s.SteamAccounts(ctx, ordinary, v.NodeID); !errors.Is(err, ErrForbidden) || calls != 0 {
		t.Fatal("普通用户不能查询 Steam 账号", err)
	}
	w.problem = "插件未就绪"
	if _, err := s.SteamAccounts(ctx, a, v.NodeID); !errors.Is(err, ErrConflict) || calls != 0 {
		t.Fatal("插件不可用仍发送账号查询", err)
	}
	w.problem = ""
	list, err := s.SteamAccounts(ctx, a, v.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(list)
	if string(b) != `{"accounts":[{"accountId":"`+account+`","loginName":"test_steam"}],"activeAccountId":"`+account+`"}` {
		t.Fatal("账号视图未按契约过滤", string(b))
	}
	active = uuid.NewString()
	if _, err := s.SteamAccounts(ctx, a, v.NodeID); !errors.Is(err, ErrConflict) {
		t.Fatal("错误地接受了不在列表中的当前账号", err)
	}
	active = nil
	if err := s.SwitchSteamAccount(ctx, a, v.NodeID, uuid.NewString()); !errors.Is(err, ErrNotFound) || writes != 0 {
		t.Fatal("目标节点没有此账号，不能派发切换", err)
	}
	if err := s.SwitchSteamAccount(ctx, a, v.NodeID, account); err != nil || writes != 1 {
		t.Fatal("切换未成功", err)
	}
	rows, err := s.history.List(ctx, 0, 0, 20)
	if err != nil || len(rows) != 1 || rows[0].Operation != "switchSteamAccount" || rows[0].Outcome != "success" {
		t.Fatal("只读请求不应记录，切换应写入审计", rows, err)
	}
	if detail, err := s.history.Get(ctx, rows[0].ID, a.User.ID); err != nil || detail.TargetID != v.NodeID+"/"+account {
		t.Fatal("切换审计必须绑定节点与账号", detail, err)
	}
}

func TestSteamAuthStatusResponseAndCancel(t *testing.T) {
	s, w, a, v := steamAuthFixture(t)
	ctx := t.Context()
	account, challenge := uuid.NewString(), uuid.NewString()
	kind, expires := "password", float64(10000)
	reads, responds := 0, 0
	var canceled, wrongTask bool
	const sample = "mock-only-secret"
	w.call = func(node, plugin, action, request string, in map[string]any) (map[string]any, error) {
		if node != v.NodeID || plugin != instancewire.Steam || request != v.OperationID || in["taskId"] != v.TaskID {
			t.Fatal("认证调用未绑定原节点、操作和任务")
		}
		switch action {
		case "auth.status":
			reads++
			if len(in) != 1 {
				t.Fatal("状态查询不可传入认证值")
			}
			out := steamAuthReply(v, account, challenge, kind, expires)
			if wrongTask {
				out["task"].(map[string]any)["requestId"] = uuid.NewString()
			}
			if canceled {
				out["task"].(map[string]any)["cancellationRequested"] = true
			}
			return out, nil
		case "auth.respond":
			responds++
			if len(in) != 4 || in["value"] != sample || in["accountId"] != account || in["challengeId"] != challenge {
				t.Fatal("应答未绑定现有账号和挑战")
			}
			return nil, errors.New("故意回显的模拟错误：" + sample)
		default:
			t.Fatalf("意外动作：%s", action)
			return nil, nil
		}
	}
	other := a
	other.User.ID++
	if _, err := s.SteamAuthStatus(ctx, other, v.NodeID, v.OperationID); !errors.Is(err, ErrNotFound) {
		t.Fatal("仅原所有者可读取认证状态", err)
	}
	if _, err := s.SteamAuthStatus(ctx, a, uuid.NewString(), v.OperationID); !errors.Is(err, ErrNotFound) || reads != 0 {
		t.Fatal("不允许跨节点查询", err)
	}
	wrongTask = true
	if _, err := s.SteamAuthStatus(ctx, a, v.NodeID, v.OperationID); !errors.Is(err, ErrConflict) {
		t.Fatal("不接受不同 requestId 的原任务快照", err)
	}
	wrongTask = false
	view, err := s.SteamAuthStatus(ctx, a, v.NodeID, v.OperationID)
	if err != nil || view.Challenge == nil || *view.Challenge != (SteamChallenge{ID: challenge, Kind: kind, ExpiresInMS: 10000}) || view.AccountID != account {
		t.Fatal("未返回正确的实时挑战", view, err)
	}
	for _, tc := range []struct {
		kind               string
		ttl                float64
		account, challenge string
		want               error
	}{
		{"deviceApproval", 10000, account, challenge, ErrInvalid},
		{"unrecognized", 10000, account, challenge, ErrInvalid},
		{"password", 0, account, challenge, ErrConflict},
		{"password", 10000, account, uuid.NewString(), ErrConflict},
		{"password", 10000, uuid.NewString(), challenge, ErrConflict},
	} {
		kind, expires = tc.kind, tc.ttl
		if err := s.RespondSteamAuth(ctx, a, v.NodeID, v.OperationID, tc.account, tc.challenge, sample); !errors.Is(err, tc.want) || responds != 0 {
			t.Fatal("不可输入的挑战不应派发应答", tc.kind, err)
		}
	}
	if err := s.RespondSteamAuth(ctx, a, v.NodeID, v.OperationID, account, challenge, sample); !errors.Is(err, ErrConflict) || strings.Contains(err.Error(), sample) || responds != 1 {
		t.Fatal("应答失败必须脱敏且不能重发")
	}
	w.cancel = func(node, task, request string) error {
		if node != v.NodeID || task != v.TaskID || request != v.OperationID || canceled {
			t.Fatal("取消必须仅指向核实的原任务且不重复派发")
		}
		canceled = true
		return nil
	}
	wrongTask = true
	if _, err := s.CancelSteamAuth(ctx, a, v.NodeID, v.OperationID); !errors.Is(err, ErrConflict) || canceled {
		t.Fatal("不能向身份不符的 Agent 任务派发取消", err)
	}
	wrongTask = false
	if view, err := s.CancelSteamAuth(ctx, a, v.NodeID, v.OperationID); err != nil || !canceled || view.Challenge != nil || view.Phase != v.Phase {
		t.Fatal("受理取消不能伪报终态", view, err)
	}
	if _, err := s.CancelSteamAuth(ctx, a, v.NodeID, v.OperationID); !errors.Is(err, ErrConflict) {
		t.Fatal("不应重复取消已收到取消请求的任务", err)
	}
	row, err := s.db.SteamOperation(ctx, v.OperationID)
	if err != nil || row.Revision != 1 || strings.Contains(string(row.Data), sample) || strings.Contains(string(row.Data), challenge) {
		t.Fatal("挑战应答和状态均不能写入原操作记录")
	}
	rows, err := s.history.List(ctx, 0, 0, 20)
	if err != nil || len(rows) != 1 || rows[0].Operation != "cancelSteamAuth" || rows[0].Outcome != "accepted" {
		t.Fatal("只应记录取消操作", rows, err)
	}
	if detail, err := s.history.Get(ctx, rows[0].ID, a.User.ID); err != nil || detail.TargetID != v.NodeID+"/"+v.OperationID {
		t.Fatal("取消审计必须绑定节点和原操作", detail, err)
	}
}

func TestSteamAuthDeleteStatusStaysReadOnly(t *testing.T) {
	s, _, a, v := steamAuthFixture(t)
	v.OperationID, v.Action = uuid.NewString(), "deleteAccount"
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if err := s.db.InsertSteamOperation(ctx, store.SteamRow{ID: v.OperationID, NodeID: v.NodeID, OwnerID: a.User.ID, Status: v.Phase, Data: data}, nil, ""); err != nil {
		t.Fatal(err)
	}
	view, err := s.SteamAuthStatus(ctx, a, v.NodeID, v.OperationID)
	if err != nil || view.Action != v.Action || view.TaskID != v.TaskID || view.Challenge != nil {
		t.Fatal("删除状态只读取持久操作，不调用认证插件动作", view, err)
	}
	if _, err := s.CancelSteamAuth(ctx, a, v.NodeID, v.OperationID); !errors.Is(err, ErrNotFound) {
		t.Fatal("不能从认证取消入口取消删除任务", err)
	}
}

func TestSteamAuthConcurrentResponseDefersAtomicConsumptionToAgent(t *testing.T) {
	s, w, a, v := steamAuthFixture(t)
	account, challenge := uuid.NewString(), uuid.NewString()
	var readers, writes atomic.Int32
	both := make(chan struct{})
	w.call = func(_, _, action, _ string, _ map[string]any) (map[string]any, error) {
		if action == "auth.status" {
			if readers.Add(1) == 2 {
				close(both)
			}
			select {
			case <-both:
			case <-time.After(3 * time.Second):
				return nil, errors.New("没有形成并发状态查询")
			}
			return steamAuthReply(v, account, challenge, "guardCode", 90000), nil
		}
		if action != "auth.respond" {
			return nil, errors.New("意外动作")
		}
		return map[string]any{"accepted": writes.Add(1) == 1}, nil
	}
	results := make(chan error, 2)
	for range 2 {
		go func() {
			results <- s.RespondSteamAuth(t.Context(), a, v.NodeID, v.OperationID, account, challenge, "mock")
		}()
	}
	one, two := <-results, <-results
	if writes.Load() != 2 || !((one == nil && errors.Is(two, ErrConflict)) || (two == nil && errors.Is(one, ErrConflict))) {
		t.Fatal("应遵从 Agent 的原子消费回执且不重发", one, two)
	}
}
