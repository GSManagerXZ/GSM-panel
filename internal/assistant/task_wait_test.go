package assistant

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAssistantSteamSingleLookupApprovalAndOriginalReceipt(t *testing.T) {
	const node, req = "linux-node", "980d06fd-9245-45fd-980f-84d2668bcf13"
	const game, sha = "steam:Palworld", "1234567890123456789012345678901234567890123456789012345678901234"
	const submit, read = "deploySteamGame", "getSteamDeploymentOperation"
	reads, writes, models := 0, 0, 0
	model := conversationModel(func(_ context.Context, _ string, history []Message, _ []Tool) (Message, error) {
		models++
		last := history[len(history)-1]
		switch models {
		case 1:
			return Message{Role: "assistant", Calls: []ToolCall{{ID: "steam-lookup", Name: steamCatalogTool, Arguments: json.RawMessage(`{"query":{"nodeId":"` + node + `","search":"幻兽帕鲁"}}`)}}}, nil
		case 2:
			if !strings.Contains(last.Text, game) || !strings.Contains(last.Text, sha) {
				t.Fatal("模型未收到目标游戏与原摘要", last)
			}
			return Message{Role: "assistant", Calls: []ToolCall{{ID: "steam-submit", Name: submit, Arguments: json.RawMessage(`{"body":{"nodeId":"` + node + `","requestId":"` + req + `","marketGameId":"` + game + `","catalogSha256":"` + sha + `","name":"幻兽帕鲁"}}`)}}}, nil
		}
		if last.ToolCallID != "steam-submit" || !strings.Contains(last.Text, `"taskResult"`) || !strings.Contains(last.Text, `"instanceId":"saved"`) {
			t.Fatal("模型没有按原部署回执继续", last)
		}
		return Message{Role: "assistant", Text: "已登记停止态实例。"}, nil
	})
	mcp := func(_ context.Context, b Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		switch name {
		case "readMCPGuide":
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		case steamCatalogTool:
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"nodeId":"` + node + `","ready":true,"catalogSha256":"` + sha + `","games":[{"marketGameId":"` + game + `"}]}`)}
		case "getNodeInstanceOptions":
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"nodeId":"` + node + `","os":"linux","basePath":"/host/work","fileRoot":"/","directoryBinding":true,"suggestedFilePath":"/palworld","directoryGeneration":"root-v1"}`)}
		case submit:
			writes++
			if b.Approved == nil || string(args) != string(b.Approved.Arguments) || !strings.Contains(string(args), `"directory":"/palworld"`) || !strings.Contains(string(args), sha) {
				t.Fatal("实际提交必须保留已批准的目标目录和清单摘要", string(args))
			}
			return PanelResult{HTTPStatus: 202, Body: json.RawMessage(`{"nodeId":"` + node + `","operationId":"` + req + `","phase":"pending"}`)}
		case read:
			reads++
			if b.Approved != nil || string(args) != `{"pathParams":{"operationId":"`+req+`"}}` {
				t.Fatal("自动核对应只查原编号", string(args))
			}
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"nodeId":"` + node + `","operationId":"` + req + `","phase":"succeeded","instanceId":"saved"}`)}
		case "getInstance":
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"id":"saved","nodeId":"` + node + `","name":"幻兽帕鲁","state":"stopped"}`)}
		}
		t.Fatal("不应调用其他 Steam 工具或开服", name)
		return PanelResult{}
	}
	s, owner := conversationFixture(t, model, mcp, []Tool{
		{Name: steamCatalogTool, Method: http.MethodGet}, {Name: submit, Title: "Steam 部署", Approval: true, Method: http.MethodPost}, {Name: read, Method: http.MethodGet},
	})
	step := func(in TurnInput) TurnReply {
		t.Helper()
		r, err := s.Step(t.Context(), owner, "", in, nil)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	lookup := step(TurnInput{Message: "在 Linux 节点部署幻兽帕鲁"})
	cont := TurnInput{ConversationID: lookup.ConversationID, Continue: true}
	proposed := step(cont)
	if proposed.Interaction == nil || writes != 0 || !strings.Contains(proposed.Interaction.Details, "/palworld") {
		t.Fatal("查询后应一次进入审批，未批准不提交", lookup, proposed)
	}
	approved := step(TurnInput{ConversationID: lookup.ConversationID, InteractionID: proposed.Interaction.ID, Action: "approve"})
	if approved.TaskWait == nil || approved.TaskWait.RequestID != req || writes != 1 {
		t.Fatal("受理后应等待原编号", approved, writes)
	}
	s.chats[lookup.ConversationID].task.next = time.Now().Add(-time.Second)
	if result := step(cont); result.TaskWait != nil || !result.Continue || reads != 1 || writes != 1 {
		t.Fatal("按原编号读取终态，不重发", result, reads, writes)
	}
	if answer := step(cont); answer.Continue || len(answer.Messages) != 1 || models != 3 {
		t.Fatal("原任务完成后应自行回复", answer, models)
	}
}

func TestAssistantWaitsForOriginalBedrockTaskAndPassesTerminalResultToModel(t *testing.T) {
	const submit, read, id = "deployMinecraftBedrockServer", "getMinecraftOperation", "980d06fd-9245-45fd-980f-84d2668bcf13"
	var models, writes, reads, directoryReads int
	entered, release, cancelEntered := make(chan struct{}), make(chan struct{}), make(chan struct{})
	model := conversationModel(func(_ context.Context, _ string, history []Message, _ []Tool) (Message, error) {
		models++
		if models == 1 {
			return Message{Role: "assistant", Text: "准备提交基岩版部署。", Calls: []ToolCall{{ID: "deploy1", Name: submit,
				Arguments: json.RawMessage(`{"body":{"requestId":"` + id + `","nodeId":"node-b","instanceName":"BD 测试","acceptEula":true}}`)}}}, nil
		}
		var result struct {
			Submission, TaskResult struct {
				Body struct{ OperationID, Phase, InstanceID string }
			}
		}
		last := history[len(history)-1]
		if last.ToolCallID != "deploy1" || json.Unmarshal([]byte(last.Text), &result) != nil || result.Submission.Body.Phase != "pending" ||
			result.TaskResult.Body.OperationID != id || result.TaskResult.Body.Phase != "succeeded" || result.TaskResult.Body.InstanceID != "saved-instance" {
			t.Fatalf("必须沿同一工具调用收到原提交与可信终态：%+v", last)
		}
		return Message{Role: "assistant", Text: "原任务已登记停止态实例。"}, nil
	})
	mcp := func(ctx context.Context, b Binding, name string, raw json.RawMessage, _ *PowerApproval) PanelResult {
		switch name {
		case "readMCPGuide":
			return PanelResult{HTTPStatus: 200, Text: "使用指南"}
		case "getNodeInstanceOptions":
			directoryReads++
			if b.Approved != nil || !strings.Contains(string(raw), `"nodeId":"node-b"`) {
				t.Error("必须查询将要部署的节点，不复用其他节点建议", string(raw))
			}
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"nodeId":"node-b","os":"linux","basePath":"/host/work","fileRoot":"/","directoryBinding":true,"suggestedFilePath":"/generated-dir","directoryGeneration":"root-v1"}`)}
		case submit:
			writes++
			if b.Approved == nil || string(b.Approved.Arguments) != string(raw) || !strings.Contains(string(raw), `"directory":"/generated-dir"`) ||
				!strings.Contains(string(raw), `"directoryView":"file"`) || !strings.Contains(string(raw), `"directoryGeneration":"root-v1"`) {
				t.Error("自动选择的目录和授权代次必须绑定同一审批", string(raw))
			}
			return PanelResult{HTTPStatus: 202, Body: json.RawMessage(`{"operationId":"` + id + `","nodeId":"node-b","phase":"pending"}`)}
		case read:
			reads++
			if b.Approved != nil || string(raw) != `{"pathParams":{"operationId":"`+id+`"}}` {
				t.Error("查询须绑定原号且不是批准写入", string(raw))
			}
			switch reads {
			case 1:
				close(entered)
				<-release
				return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"operationId":"` + id + `","nodeId":"node-b","phase":"running","progress":{"phase":"downloading","bytes":"1","totalBytes":"3"}}`)}
			case 2:
				return PanelResult{HTTPStatus: 503}
			case 3:
				close(cancelEntered)
				<-ctx.Done()
				return PanelResult{}
			default:
				return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"operationId":"` + id + `","nodeId":"node-b","phase":"succeeded","instanceId":"saved-instance"}`)}
			}
		case "getInstance":
			return PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"id":"saved-instance","nodeId":"node-b","name":"BD 测试","state":"stopped"}`)}
		}
		t.Error("调用了未声明工具", name)
		return PanelResult{}
	}
	s, owner := conversationFixture(t, model, mcp, []Tool{
		{Name: submit, Title: "部署 Minecraft 基岩版", Method: http.MethodPost, Approval: true}, {Name: read, Method: http.MethodGet},
	})
	step := func(in TurnInput) TurnReply {
		t.Helper()
		r, err := s.Step(t.Context(), owner, "", in, nil)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	first := step(TurnInput{Message: "使用默认目录部署基岩版，已经阅读并同意 EULA"})
	if first.Interaction == nil || !strings.Contains(first.Interaction.Details, "/generated-dir") || writes != 0 || directoryReads != 1 {
		t.Fatalf("默认目录应在唯一批准前自动填入：%+v", first)
	}
	next := TurnInput{ConversationID: first.ConversationID, Continue: true}
	approve := TurnInput{ConversationID: first.ConversationID, InteractionID: first.Interaction.ID, Action: "approve"}
	started := step(approve)
	if started.TaskWait == nil || started.TaskWait.RequestID != id || started.TaskWait.Phase != "pending" || started.TaskWait.PollAfterMS <= 0 ||
		!started.Continue || started.Tools[0].ID != first.Tools[0].ID || writes != 1 || models != 1 {
		t.Fatalf("异步受理不应误报完成或提前恢复模型：%+v", started)
	}
	if early := step(next); early.TaskWait == nil || reads != 0 {
		t.Fatal("提前请求不得密集轮询", early, reads)
	}
	type result struct {
		reply TurnReply
		err   error
	}
	polled := make(chan result, 1)
	chat := s.chats[first.ConversationID]
	due := func() { chat.task.next = time.Now().Add(-time.Second) }
	due()
	go func() { r, err := s.Step(t.Context(), owner, "", next, nil); polled <- result{r, err} }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("未调用原任务状态接口")
	}
	if _, err := s.Step(t.Context(), owner, "", next, nil); Status(err) != http.StatusConflict {
		t.Error("并发继续不能同时核对", err)
	}
	if _, err := s.Step(t.Context(), owner, "", approve, nil); Status(err) != http.StatusConflict {
		t.Error("竞争中的旧批准不能再次提交", err)
	}
	close(release)
	got := <-polled
	if got.err != nil || got.reply.TaskWait == nil || !strings.Contains(got.reply.TaskWait.Progress, "1 / 3 字节") || models != 1 {
		t.Fatal("下载中只更新等待进度", got)
	}
	due()
	if transient := step(next); transient.TaskWait == nil || !strings.Contains(transient.TaskWait.Progress, "重新核对") || models != 1 {
		t.Fatal("临时查询失败只安排原号复查", transient)
	}
	due()
	// 驱动取消发生在真实查询内，而不是请求开始前。
	cancelCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() { <-cancelEntered; cancel() }()
	if paused, err := s.Step(cancelCtx, owner, "", next, nil); err != nil || paused.TaskWait == nil || chat.task == nil {
		t.Fatal("停止等待不能丢失原号或取消已提交任务", paused, err)
	}
	terminal := step(next)
	if terminal.TaskWait != nil || !terminal.Continue || terminal.Tools[0].ID != started.Tools[0].ID || terminal.Tools[0].Status != "success" ||
		len(terminal.Links) != 1 || terminal.Links[0].InstanceID != "saved-instance" || models != 1 {
		t.Fatalf("终态应更新原活动并准备继续模型：%+v", terminal)
	}
	final := step(next)
	if final.Continue || len(final.Messages) != 1 || writes != 1 || reads != 4 || models != 2 {
		t.Fatal("任务完成后应继续原模型且只提交一次", final, writes, reads, models)
	}
	archive, err := s.History(t.Context(), owner.UserID, first.ConversationID)
	if err != nil || len(archive.Entries) != 4 {
		t.Fatal("不能把中间轮询刷进历史", len(archive.Entries), err)
	}
}

func TestAssistantTaskDoesNotTrustUnrelatedOrIncompleteSuccess(t *testing.T) {
	for _, tc := range []struct{ name, phase, node, instance, notice string }{
		{"需要核对", "needsReview", "node-a", "", "进一步核对"},
		{"节点不匹配", "succeeded", "node-b", "saved", "未能核实原任务"},
		{"没有实例编号", "succeeded", "node-a", "", "未能核实已登记实例"},
		{"任务失败", "failed", "node-a", "", "未完成"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const id = "original-op"
			const result = `{"httpStatus":202}`
			call := ToolCall{ID: "source", Name: "deployMinecraftGame"}
			s := New(nil, nil, nil, func(_ context.Context, _ Binding, name string, _ json.RawMessage, _ *PowerApproval) PanelResult {
				if name != "getMinecraftOperation" {
					t.Fatal("状态不足时不应读取或操作实例", name)
				}
				return PanelResult{HTTPStatus: 200, Body: json.RawMessage(toolOutput(map[string]string{
					"operationId": id, "nodeId": tc.node, "phase": tc.phase, "instanceId": tc.instance,
				}))}
			}, nil, "")
			c := &conversation{task: &taskAwait{read: "getMinecraftOperation", node: "node-a", view: TaskWait{RequestID: id},
				activity: ToolActivity{Name: call.Name}, resultIndex: 1}}
			c.history = []Message{{Role: "assistant", Calls: []ToolCall{call}}, {Role: "tool", ToolCallID: call.ID, Text: result}}
			var r TurnReply
			s.pollTask(t.Context(), Binding{}, c, &r, func(s string) string { return s })
			if c.task != nil || r.TaskWait != nil || r.Tools[0].Status != "error" || !strings.Contains(r.Notice, tc.notice) || len(r.Links) != 0 {
				t.Fatal(r)
			}
			if tc.node != "node-a" && strings.Contains(c.history[1].Text, "saved") {
				t.Fatal("不能把其他节点的伪终态交给模型", c.history[1].Text)
			}
		})
	}
}

func TestAssistantNewMessageAfterStopKeepsOriginalToolAndDoesNotResubmit(t *testing.T) {
	const submit, read, requestID = "deployMinecraftBedrockServer", "getMinecraftOperation", "980d06fd-9245-45fd-980f-84d2668bcf13"
	const oldMessage, newMessage = "部署基岩版", "改为查询版本"
	for _, approved := range []bool{false, true} {
		name := "放弃待审批"
		if approved {
			name = "放弃已受理任务的跟踪"
		}
		t.Run(name, func(t *testing.T) {
			var models, writes, reads, decisions int
			entered := make(chan struct{})
			model := conversationModel(func(_ context.Context, prompt string, history []Message, tools []Tool) (Message, error) {
				models++
				if models == 1 {
					return Message{Role: "assistant", Text: "准备部署。", Calls: []ToolCall{{ID: "original", Name: submit,
						Arguments: json.RawMessage(`{"body":{"requestId":"` + requestID + `","nodeId":"node-b","directory":"/srv/bedrock"}}`)}}}, nil
				}
				if err := validateConversation(prompt, history, tools); err != nil {
					t.Fatal(err)
				}
				if len(history) != 5 || history[0].Text != oldMessage || history[1].Text != "准备部署。" ||
					history[2].ToolCallID != "original" || !strings.Contains(history[3].Text, "只处理接下来的新消息") || history[4].Text != newMessage {
					t.Fatalf("必须在原对话中收束旧工具后再提交新消息：%+v", history)
				}
				if approved {
					if !strings.Contains(history[2].Text, requestID) || !strings.Contains(history[3].Text, requestID) || strings.Contains(history[2].Text, "taskResult") {
						t.Fatalf("保留已受理原回执，不得补造终态：%+v", history[2:4])
					}
				} else if !strings.Contains(history[2].Text, "未提交这项交互") {
					t.Fatalf("旧审批必须明确为未提交：%+v", history[2])
				}
				return Message{Role: "assistant", Text: "已收到新的查询。"}, nil
			})
			mcp := func(ctx context.Context, _ Binding, name string, _ json.RawMessage, _ *PowerApproval) PanelResult {
				switch name {
				case "readMCPGuide":
					return PanelResult{HTTPStatus: 200, Text: "使用指南"}
				case submit:
					writes++
					return PanelResult{HTTPStatus: 202, Body: json.RawMessage(`{"operationId":"` + requestID + `","nodeId":"node-b","phase":"pending"}`)}
				case read:
					reads++
					close(entered)
					<-ctx.Done()
					return PanelResult{}
				default:
					t.Errorf("不应执行工具 %s", name)
					return PanelResult{}
				}
			}
			s, owner := conversationFixture(t, model, mcp, []Tool{
				{Name: submit, Method: http.MethodPost, Approval: true, Schema: json.RawMessage(`{"type":"object"}`)},
				{Name: read, Method: http.MethodGet, Schema: json.RawMessage(`{"type":"object"}`)},
			})
			ctx := t.Context()
			step := func(in TurnInput) TurnReply {
				t.Helper()
				r, err := s.Step(ctx, owner, "", in, func(Decision) { decisions++ })
				if err != nil {
					t.Fatal(err)
				}
				return r
			}
			first := step(TurnInput{Message: oldMessage})
			if first.Interaction == nil || len(first.Tools) != 1 || writes != 0 {
				t.Fatalf("先取得原审批：%+v", first)
			}
			chatID := first.ConversationID
			approve := TurnInput{ConversationID: chatID, InteractionID: first.Interaction.ID, Action: "approve"}
			poll := TurnInput{ConversationID: chatID, Continue: true}
			send := TurnInput{ConversationID: chatID, Message: newMessage, AbandonPending: true}
			if approved {
				if r := step(approve); r.TaskWait == nil || r.TaskWait.RequestID != requestID {
					t.Fatalf("应跟踪原任务：%+v", r)
				}
				s.chats[chatID].task.next = time.Now().Add(-time.Second)
				pollCtx, cancel := context.WithCancel(ctx)
				defer cancel()
				done := make(chan error, 1)
				go func() { _, err := s.Step(pollCtx, owner, "", poll, nil); done <- err }()
				select {
				case <-entered:
				case <-time.After(3 * time.Second):
					t.Fatal("未进入上一轮的原号查询")
				}
				if _, err := s.Step(ctx, owner, "", send, nil); Status(err) != http.StatusConflict || !strings.HasPrefix(err.Error(), "助手仍在处理请求") {
					t.Fatalf("查询退出前不得接受新消息：%v", err)
				}
				cancel()
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			}
			got := step(send)
			if got.ConversationID != chatID || got.Continue || got.TaskWait != nil || got.Interaction != nil || models != 2 {
				t.Fatalf("停止后必须开始新一轮而不是续跑：%+v", got)
			}
			for _, stale := range []TurnInput{approve, poll} {
				if _, err := s.Step(ctx, owner, "", stale, func(Decision) { decisions++ }); Status(err) != http.StatusConflict {
					t.Fatal("旧审批和续步不得重新执行", err)
				}
			}
			want := 0
			if approved {
				want = 1
			}
			if writes != want || reads != want || decisions != want {
				t.Fatalf("原动作不得因停止而被重复派发：写入 %d，查询 %d，批准 %d", writes, reads, decisions)
			}
			archived, err := s.History(ctx, owner.UserID, chatID)
			if err != nil || len(archived.Entries) != 2+want || len(archived.Entries[0].Tools) != 1 ||
				archived.Entries[0].Tools[0].ID != first.Tools[0].ID || archived.Entries[len(archived.Entries)-1].UserMessage != newMessage {
				t.Fatalf("原工具与新消息都应保存在同一归档，且不会写入被拒绝的发送：%+v %v", archived, err)
			}
		})
	}
}

func TestAssistantJDKWaitRequiresMatchedAcceptedReceipt(t *testing.T) {
	const id = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const write, read = "installNodeJava", "getNodeEnvironmentOperation"
	s := New(nil, nil, nil, nil, []Tool{{Name: write, Title: "提交节点 JDK 安装", Method: http.MethodPost, Approval: true},
		{Name: read, Method: http.MethodGet}}, "")
	call := ToolCall{Name: write, Arguments: json.RawMessage(`{"pathParams":{"nodeId":"node-a"},"body":{"requestId":"` + id + `","target":{"major":25}}}`)}
	p := &pendingInteraction{calls: []ToolCall{call}}
	for _, tc := range []struct {
		status    int
		id, node  string
		truncated bool
		wait      bool
	}{
		{202, id, "node-a", false, true}, {202, id, "node-b", false, false}, {202, "other-op", "node-a", false, false},
		{200, id, "node-a", false, false}, {500, id, "node-a", false, false}, {202, id, "node-a", true, false},
	} {
		out := PanelResult{HTTPStatus: tc.status, Truncated: tc.truncated, Body: json.RawMessage(toolOutput(map[string]string{"operationId": tc.id, "nodeId": tc.node, "phase": "pending"}))}
		w := s.awaitAcceptedTask(p, call.Arguments, out, func(s string) string { return s })
		if (w != nil) != tc.wait || w != nil && (w.read != read || string(w.args) != `{"pathParams":{"nodeId":"node-a","operationId":"`+id+`"}}`) {
			t.Fatal("仅可信的 JDK 受理回执能按原号进入等待", tc, w)
		}
	}
}
