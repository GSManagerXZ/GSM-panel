package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type conversationModel func(context.Context, string, []Message, []Tool) (Message, error)

func (f conversationModel) Complete(ctx context.Context, _ Settings, prompt string, history []Message, tools []Tool) (Message, error) {
	return f(ctx, prompt, history, tools)
}

func conversationFixture(t *testing.T, model Model, mcp PanelMCP, tools []Tool) (*Service, Owner) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	const password = "fixture-conversation-pass"
	if _, err := db.CreateUser("fixture", password, "admin"); err != nil {
		t.Fatal(err)
	}
	u, token, err := db.Login("fixture", password, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	id, err := db.InstanceSessionID(t.Context(), token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	vault, err := OpenVault(filepath.Join(dir, "assistant-seal.key"))
	if err != nil {
		t.Fatal(err)
	}
	s, owner := New(db, vault, model, mcp, tools, ""), Owner{UserID: u.ID, SessionID: id}
	if _, _, err := s.SaveSettings(t.Context(), owner, Settings{Protocol: ProtocolOpenAI,
		RequestURL: "https://fixture.example/v1/chat/completions", Model: "fixture", APIKey: "fixture-provider-key"}); err != nil {
		t.Fatal(err)
	}
	return s, owner
}

func TestAssistantOutputPreservesTextAndReceipt(t *testing.T) {
	const secret = "fixture-model-secret"
	const line = "在线玩家：锦鲤\r\n"
	redact := strings.NewReplacer(secret, "[已隐藏]").Replace
	for _, tc := range []struct {
		name, body, text, want string
		cut                    bool
	}{
		{"getInstanceTerminalOutput", `{"runId":"run-a","nextAfterSequence":"7","hasMore":true}`, secret + "\n" + line, "[已隐藏]\n" + line, false},
		{"getInstanceLogs", `{"runId":"run-b","nextAfterSequence":"8"}`, "[stdout]\n" + line, "[stdout]\n" + line, false},
		{"getInstanceTerminalOutput", `{"runId":"run-a","nextAfterSequence":"7","hasMore":true}`, "", "", false},
		{"sendInstanceConsoleCommand", `{"runId":"run-a","nextAfterSequence":"9","delivery":"accepted","requestId":"original"}`,
			"早期输出" + strings.Repeat("<\x1b中", 4000) + line, line, true},
	} {
		out := PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(tc.body), Text: tc.text}
		result := (&conversation{}).resultForCall(ToolCall{Name: tc.name}, out, redact)
		var got struct {
			HTTPStatus    int
			Body          json.RawMessage
			Text          string
			TextTruncated bool
		}
		var original, receipt map[string]any
		if len(result) > 24<<10 || strings.Contains(result, secret) || json.Unmarshal([]byte(result), &got) != nil ||
			got.HTTPStatus != http.StatusOK || json.Unmarshal(got.Body, &receipt) != nil || json.Unmarshal(out.Body, &original) != nil ||
			toolOutput(receipt) != toolOutput(original) || got.TextTruncated != tc.cut ||
			(!tc.cut && got.Text != tc.want) || (tc.cut && (!strings.HasSuffix(got.Text, tc.want) || strings.Contains(got.Text, "早期输出"))) {
			t.Errorf("%s 未按预算同时返回正文和原回执：长度 %d，收到正文 %t，裁剪 %t，回执 %s", tc.name, len(result), got.Text != "", got.TextTruncated, got.Body)
		}
	}
}

func TestAssistantStopsRepeatedSteamCatalogLookups(t *testing.T) {
	tools := []Tool{
		{Name: steamCatalogTool, Title: "Steam 游戏清单", Method: http.MethodGet},
		{Name: "deploySteamGame", Method: http.MethodPost, Approval: true},
		{Name: "getSteamDeploymentOperation", Method: http.MethodGet},
	}
	calls := []ToolCall{
		{ID: "unfiltered", Name: steamCatalogTool, Arguments: json.RawMessage(`{"query":{"nodeId":"linux"}}`)},
		{ID: "filtered", Name: steamCatalogTool, Arguments: json.RawMessage(`{"query":{"nodeId":"linux","search":"Palworld"}}`)},
		{ID: "discovery", Name: discoverTool.Name, Arguments: json.RawMessage(`{"query":"Steam"}`)},
		{ID: "duplicate", Name: steamCatalogTool, Arguments: json.RawMessage(`{"query":{"search":" palworld ","nodeId":"linux"}}`)},
		{ID: "new-turn", Name: steamCatalogTool, Arguments: json.RawMessage(`{"query":{"nodeId":"linux","search":"Palworld"}}`)},
	}
	modelCalls, reads := 0, 0
	model := conversationModel(func(_ context.Context, _ string, _ []Message, offered []Tool) (Message, error) {
		for _, tool := range tools {
			if !slices.ContainsFunc(offered, func(t Tool) bool { return t.Name == tool.Name }) {
				t.Fatalf("Steam 工具应可直接使用：%v", tool.Name)
			}
		}
		call := calls[modelCalls]
		modelCalls++
		return Message{Role: "assistant", Calls: []ToolCall{call}}, nil
	})
	mcp := func(_ context.Context, _ Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		if name == "readMCPGuide" {
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		}
		if name != steamCatalogTool || !strings.Contains(string(args), `"search":"Palworld"`) {
			t.Fatal("未缩小范围的重复查询不能向 MCP 派发", name, string(args))
		}
		reads++
		return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"games":[{"marketGameId":"steam:Palworld"}],"ready":true}`)}
	}
	s, owner := conversationFixture(t, model, mcp, tools)
	in := TurnInput{Message: "查 Linux 节点的幻兽帕鲁"}
	for step := range 4 {
		r, err := s.Step(t.Context(), owner, "", in, nil)
		if err != nil || r.Continue != (step < 3) || (step == 3 && !strings.Contains(r.Notice, "已停止重复查询")) {
			t.Fatal(step, r, err)
		}
		in = TurnInput{ConversationID: r.ConversationID, Continue: true}
	}
	if reads != 1 {
		t.Fatal("同一轮 Steam 清单应只查询一次", reads)
	}
	in.Continue, in.Message = false, "重新核对已更新的游戏环境"
	if r, err := s.Step(t.Context(), owner, "", in, nil); err != nil || !r.Continue || reads != 2 {
		t.Fatal("新一轮应能查询原节点的最新结果", r, reads, err)
	}
}

func TestAssistantContinuesBeyondOldStepAndContextLimits(t *testing.T) {
	const ask = "查询最新 Minecraft Java 原版"
	const toolName = "getMinecraftCatalog"
	var calls int
	tools := []Tool{{Name: toolName, Title: "读取版本", Method: http.MethodGet, Schema: json.RawMessage(`{}`)}}
	model := conversationModel(func(_ context.Context, prompt string, history []Message, offered []Tool) (Message, error) {
		calls++
		if got := validateConversation(prompt, history, offered); got != nil {
			t.Fatal(got)
		}
		if history[0].Role != "user" || history[0].Text != ask || !slices.ContainsFunc(offered, func(tool Tool) bool { return tool.Name == toolName }) {
			t.Fatal("当前问题和 Minecraft 版本工具必须保留")
		}
		for i, entry := range history {
			if entry.Role == "tool" && (i == 0 || len(history[i-1].Calls) != 1 || history[i-1].Calls[0].ID != entry.ToolCallID) {
				t.Fatal("裁剪了工具调用对应关系")
			}
		}
		if calls == 20 {
			if !strings.Contains(prompt, "较早的模型上下文已收起") {
				t.Fatal("大于上下文预算时应裁剪而不是终止")
			}
			return Message{Role: "assistant", Text: "已查到版本目录"}, nil
		}
		return Message{Role: "assistant", Calls: []ToolCall{{ID: fmt.Sprint("version_", calls), Name: toolName,
			Arguments: json.RawMessage(`{"query":{"nodeId":"node-b","core":"vanilla"}}`)}}}, nil
	})
	mcp := func(_ context.Context, _ Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		if name == "readMCPGuide" {
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		}
		if name != toolName || !strings.Contains(string(args), `"nodeId":"node-b"`) || !strings.Contains(string(args), `"core":"vanilla"`) {
			t.Fatal("查询改写了原节点或核心参数", string(args))
		}
		return PanelResult{HTTPStatus: 200, Body: json.RawMessage(toolOutput(map[string]string{"fixture": strings.Repeat("x", 14000)}))}
	}
	s, owner := conversationFixture(t, model, mcp, tools)
	in := TurnInput{Message: ask}
	var id string
	for i := 0; i < 20; i++ {
		reply, err := s.Step(t.Context(), owner, "", in, nil)
		if err != nil || reply.Continue != (i < 19) {
			t.Fatalf("第 %d 步意外结束：%+v %v", i, reply, err)
		}
		if reply.Continue && (len(reply.Tools) != 1 || reply.Tools[0].Title != "查询 Minecraft Java 版本目录") {
			t.Fatal("版本查询使用错误的动作标题", reply.Tools)
		}
		id = reply.ConversationID
		in = TurnInput{ConversationID: id, Continue: true}
	}
	detail, err := s.History(t.Context(), owner.UserID, id)
	if err != nil || len(detail.Entries) != 20 || detail.Entries[0].UserMessage != ask {
		t.Fatalf("模型裁剪不得丢失已显示的归档：%+v %v", detail, err)
	}
}

func TestAssistantRetriesModelWithoutReplayingWriteAndAllowsNewReadApproval(t *testing.T) {
	const get = "readInstanceFileText"
	const put = "submitInstanceFileOperation"
	const requestID = "15eaf7d1-1147-4441-8669-ca12fb585a8e"
	const readArgs = `{"pathParams":{"id":"instance-1"},"query":{"path":"server.properties"}}`
	const writeArgs = `{"pathParams":{"id":"instance-1"},"body":{"requestId":"` + requestID + `","text":"online-mode=true"}}`
	tools := []Tool{
		{Name: get, Title: "读取文件", Method: http.MethodGet, Path: "/api/v1/instances/{id}/files/text", Approval: true},
		{Name: put, Title: "提交文件操作", Method: http.MethodPost, Path: "/api/v1/instances/{id}/files/operations", Approval: true},
	}
	var steps, reads, writes int
	model := conversationModel(func(_ context.Context, _ string, history []Message, _ []Tool) (Message, error) {
		steps++
		call := func(name, args string) (Message, error) {
			return Message{Role: "assistant", Calls: []ToolCall{{ID: fmt.Sprint("call_", steps), Name: name, Arguments: json.RawMessage(args)}}}, nil
		}
		switch steps {
		case 1, 2:
			if steps == 1 {
				return call(discoverTool.Name, `{"query":"instanceFile"}`)
			}
			return call(get, readArgs)
		case 3:
			return call(put, writeArgs)
		case 4, 5:
			if last := history[len(history)-1]; last.Role != "tool" || !strings.Contains(last.Text, `"httpStatus":500`) {
				t.Fatalf("模型重试必须延续原回执：%+v", last)
			}
			if steps == 4 {
				return Message{}, statusError(http.StatusInternalServerError)
			}
			return call(put, strings.Replace(writeArgs, requestID, "new-request-id", 1))
		case 6:
			return call(get, readArgs)
		default:
			return Message{Role: "assistant", Text: "已通过新读取确认文件当前值"}, nil
		}
	})
	mcp := func(_ context.Context, binding Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		switch name {
		case "readMCPGuide":
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		case "getInstance":
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"id":"instance-1","nodeId":"node-1","name":"测试服"}`)}
		case get, put:
			if binding.Approved == nil || string(binding.Approved.Arguments) != string(args) {
				t.Fatal("批准未绑定原参数")
			}
			if name == put {
				writes++
				return PanelResult{HTTPStatus: 500}
			}
			reads++
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"text":"测试值"}`)}
		default:
			t.Fatalf("未声明的操作：%s", name)
			return PanelResult{}
		}
	}
	s, owner := conversationFixture(t, model, mcp, tools)
	step := func(in TurnInput) TurnReply {
		t.Helper()
		reply, err := s.Step(t.Context(), owner, "", in, nil)
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	first := step(TurnInput{Message: "改完文件再检查"})
	id := first.ConversationID
	next := TurnInput{ConversationID: id, Continue: true}
	approve := func(proposed TurnReply) TurnReply {
		t.Helper()
		if proposed.Interaction == nil || proposed.Tools[0].Status != "waiting" {
			t.Fatalf("应先单独确认：%+v", proposed)
		}
		return step(TurnInput{ConversationID: id, InteractionID: proposed.Interaction.ID, Action: "approve"})
	}
	firstRead := step(next)
	approve(firstRead)
	failed := approve(step(next))
	if failed.Tools[0].Status != "error" || writes != 1 || !strings.Contains(failed.Notice, requestID) {
		t.Fatal("不明写回执必须保留原请求号且不能重派", failed, writes)
	}
	retry := step(next)
	if !retry.Continue || retry.RetryAfterMS < 4900 || retry.RetryAfterMS > 5000 || !strings.Contains(retry.RetryMessage, "HTTP 500") {
		t.Fatal("临时模型错误应告知 5 秒后继续", retry)
	}
	if premature := step(next); premature.RetryAfterMS == 0 || steps != 4 || writes != 1 {
		t.Fatal("提早继续不应重发模型或操作", premature, steps, writes)
	}
	// 让重试到期；真实等待另有虚拟时钟用例。
	s.chats[id].retryAt = time.Now().Add(-time.Second)
	if duplicate := step(next); duplicate.Interaction != nil || duplicate.Tools[0].Status != "error" || writes != 1 {
		t.Fatal("更换 requestId 也不能重新提交原写入", duplicate, writes)
	}
	readback := step(next)
	if readback.Interaction == nil || readback.Interaction.ID == firstRead.Interaction.ID || reads != 1 {
		t.Fatal("同轮写后可以回读，但不能沿用旧确认或提前读取", readback, reads)
	}
	if reopened := step(next); reopened.Interaction == nil || reopened.Interaction.ID != readback.Interaction.ID || reads != 1 {
		t.Fatal("丢失显示回执后继续，只应重新展示原确认卡", reopened, reads)
	}
	if done := approve(readback); done.Tools[0].Status != "success" || reads != 2 || writes != 1 {
		t.Fatal("只执行新确认对应的回读", done, reads, writes)
	}
}

func TestAssistantReadRetryWaitsAndCanBeCancelled(t *testing.T) {
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusForbidden, 0} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				var calls int
				const name = "getMinecraftCatalog"
				s := New(nil, nil, nil, func(context.Context, Binding, string, json.RawMessage, *PowerApproval) PanelResult {
					calls++
					if calls > 1 {
						return PanelResult{HTTPStatus: 200}
					}
					if status == 0 {
						go func() {
							time.Sleep(time.Second)
							cancel()
						}()
					}
					return PanelResult{HTTPStatus: status}
				}, []Tool{{Name: name, Method: http.MethodGet}}, "")
				start := time.Now()
				out := s.queryPanel(ctx, Binding{}, name, json.RawMessage(`{}`))
				if status == http.StatusServiceUnavailable {
					if calls != 2 || out.HTTPStatus != 200 || time.Since(start) != 5*time.Second {
						t.Fatal("暂时不可用的查询须在五秒后只复试一次", out, calls, time.Since(start))
					}
				} else if calls != 1 || out.HTTPStatus != status || time.Since(start) >= 5*time.Second {
					t.Fatal("禁止重发取消或无权限的查询", out, calls, time.Since(start))
				}
			})
		})
	}
}

func TestAssistantStoppedModelStepCanContinueWithoutDuplicateDispatch(t *testing.T) {
	entered := make(chan struct{})
	var modelCalls, toolCalls int
	const name = "getMinecraftCatalog"
	model := conversationModel(func(ctx context.Context, _ string, history []Message, _ []Tool) (Message, error) {
		modelCalls++
		switch modelCalls {
		case 1:
			return Message{Role: "assistant", Calls: []ToolCall{{ID: "version_1", Name: name, Arguments: json.RawMessage(`{}`)}}}, nil
		case 2:
			close(entered)
			<-ctx.Done()
			return Message{}, ctx.Err()
		default:
			if last := history[len(history)-1]; last.ToolCallID != "version_1" {
				t.Errorf("取消模型之后必须继续使用同一工具回执：%+v", last)
			}
			return Message{Role: "assistant", Text: "恢复原查询结果"}, nil
		}
	})
	mcp := func(_ context.Context, _ Binding, name string, _ json.RawMessage, _ *PowerApproval) PanelResult {
		if name == "readMCPGuide" {
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		}
		toolCalls++
		return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"versions":["fixture"]}`)}
	}
	s, owner := conversationFixture(t, model, mcp, []Tool{{Name: name, Method: http.MethodGet}})
	ctx := t.Context()
	first, err := s.Step(ctx, owner, "", TurnInput{Message: "查原版本"}, nil)
	if err != nil || !first.Continue {
		t.Fatalf("第一步查询失败：%+v %v", first, err)
	}
	next := TurnInput{ConversationID: first.ConversationID, Continue: true}
	stoppable, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan error, 1)
	go func() {
		_, err := s.Step(stoppable, owner, "", next, nil)
		done <- err
	}()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("未进入待取消的模型步骤")
	}
	if _, err := s.Step(ctx, owner, "", next, nil); err == nil || Status(err) != http.StatusConflict {
		t.Fatal("原模型步骤未停止前不能并行推进", err)
	}
	stop()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if reply, err := s.Step(ctx, owner, "", next, nil); err != nil || len(reply.Messages) != 1 || toolCalls != 1 || modelCalls != 3 {
		t.Fatalf("恢复后不能重放已经取得回执的工具：%+v %v，工具 %d 次，模型 %d 次", reply, err, toolCalls, modelCalls)
	}
}

func TestAssistantModelRetryAfter(t *testing.T) {
	now := time.Date(2026, time.December, 21, 0, 0, 0, 0, time.UTC)
	for value, want := range map[string]time.Duration{
		"30": 30 * time.Second, now.Add(time.Minute).Format(http.TimeFormat): time.Minute, "-1": 0, "bad": 0,
	} {
		if got := parseRetryAfter(value, now); got != want {
			t.Errorf("Retry-After %q = %s，预期 %s", value, got, want)
		}
	}
}

func TestAssistantMinecraftSearchUsesCurrentContractsAndStopsRepeatedLookup(t *testing.T) {
	s := New(nil, nil, nil, nil, []Tool{
		{Name: "getMinecraftEnvironment", Title: "检测所选节点的 Minecraft 部署环境"},
		{Name: "getMinecraftCatalog", Title: "读取所选节点的 Minecraft 核心版本清单"},
		{Name: "getMinecraftBedrockCatalog", Title: "读取所选节点的 Minecraft 基岩版目录"},
	}, "")
	c := &conversation{}
	got := s.discover(c, json.RawMessage(`{"query":"查询我的世界原版最新版本"}`))
	if !strings.Contains(got, `"getMinecraftCatalog"`) || strings.Contains(got, `"getMinecraftBedrockCatalog"`) {
		t.Fatal("未找到 Java 版本目录或混入基岩版", got)
	}
	repeat := s.discover(c, json.RawMessage(`{"query":"Minecraft Java 版本"}`))
	if !strings.Contains(repeat, "结果相同") || slices.ContainsFunc(s.availableTools(c), func(t Tool) bool { return t.Name == discoverTool.Name }) {
		t.Fatal("反复查找相同结果时仍暴露查找工具", repeat)
	}
}
