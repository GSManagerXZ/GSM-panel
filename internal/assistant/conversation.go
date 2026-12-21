package assistant

import (
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const (
	conversationTTL = 20 * time.Minute
	approvalTTL     = 3 * time.Minute
	retryDelay      = 5 * time.Second
	contextBudget   = 192 << 10
)

type Owner struct {
	UserID    int64
	SessionID string
}

type TurnInput struct {
	ConversationID string   `json:"conversationId"`
	Message        string   `json:"message"`
	AbandonPending bool     `json:"abandonPending"`
	Continue       bool     `json:"continue"`
	InteractionID  string   `json:"interactionId"`
	Action         string   `json:"action"`
	Value          string   `json:"value"`
	Selected       []string `json:"selected"`
}

type Option struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

type Interaction struct {
	ID          string   `json:"id"`
	Kind        string   `json:"kind"`
	Prompt      string   `json:"prompt"`
	Options     []Option `json:"options,omitempty"`
	Multiple    bool     `json:"multiple,omitempty"`
	Target      string   `json:"target,omitempty"`
	Operation   string   `json:"operation,omitempty"`
	Consequence string   `json:"consequence,omitempty"`
	Details     string   `json:"details,omitempty"`
}

type TurnReply struct {
	ConversationID string `json:"conversationId"`
	HistoryEntry
	Continue       bool         `json:"continue,omitempty"`
	Interaction    *Interaction `json:"interaction,omitempty"`
	HistoryWarning string       `json:"historyWarning,omitempty"`
	RetryAfterMS   int64        `json:"retryAfterMs,omitempty"`
	RetryMessage   string       `json:"retryMessage,omitempty"`
	TaskWait       *TaskWait    `json:"taskWait,omitempty"`
}

type ToolActivity struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Title  string `json:"title,omitempty"`
	Status string `json:"status"`
}

type Fault struct {
	Status  int
	Message string
}

func (f *Fault) Error() string { return f.Message }

func fault(status int, message string) error { return &Fault{status, message} }

type Decision struct {
	Approved  bool
	TargetID  string
	Target    string
	Operation string
}

type Model interface {
	Complete(context.Context, Settings, string, []Message, []Tool) (Message, error)
}

type Service struct {
	store   *store.Store
	vault   cipher.AEAD
	model   Model
	mcp     PanelMCP
	tools   []Tool
	catalog map[string]Tool
	skill   string
	mu      sync.Mutex
	chats   map[string]*conversation
	running map[int64]bool
}

func New(data *store.Store, vault cipher.AEAD, model Model, panelMCP PanelMCP, panelTools []Tool, skill string) *Service {
	catalog := make(map[string]Tool, len(panelTools))
	base := append(slices.Clone(interactionTools), discoverTool)
	for _, tool := range panelTools {
		tool = withAssistantDirectoryDefault(tool)
		catalog[tool.Name] = tool
		if coreTool(tool.Name) && !tool.BrowserOnly {
			base = append(base, tool)
		}
	}
	return &Service{store: data, vault: vault, model: model, mcp: panelMCP, tools: base, catalog: catalog, skill: skill,
		chats: make(map[string]*conversation), running: make(map[int64]bool)}
}

type conversation struct {
	owner              Owner
	generation         int64
	touched            time.Time // 仅在 Service.mu 下访问。
	guide              string
	history            []Message
	compacted          bool
	receipts           []string
	continuing         bool
	retryAt            time.Time
	retryText          string
	pending            *pendingInteraction
	task               *taskAwait
	directories        map[string]directoryDefault
	decisions          map[string]bool
	reads              map[string]bool
	discovered         []string
	discoveries        map[string]bool
	discoveryStalled   bool
	steamCatalogChecks map[string]bool
	previews           map[string]previewCredential
	archive            []HistoryEntry
	title              string
}

type pendingInteraction struct {
	interaction        Interaction
	calls              []ToolCall
	power              *PowerApproval
	approval           *ToolApproval
	targetID           string
	automaticDirectory string
	activity           ToolActivity
	expiresAt          time.Time
}

func (s *Service) acquire(owner Owner, id string, generation int64) (*conversation, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	owned := 0
	for key, chat := range s.chats {
		if !s.running[chat.owner.UserID] && now.Sub(chat.touched) >= conversationTTL {
			delete(s.chats, key)
		} else if chat.owner.UserID == owner.UserID {
			owned++
		}
	}
	if id != "" {
		chat := s.chats[id]
		if chat == nil || chat.owner != owner || chat.generation != generation || now.Sub(chat.touched) >= conversationTTL {
			return nil, "", fault(http.StatusGone, "对话已过期、不属于当前登录会话或配置已更新；请新建对话，已提交的操作请到任务中心核对")
		}
	}
	if s.running[owner.UserID] || len(s.running) >= 12 {
		return nil, "", fault(http.StatusConflict, "助手仍在处理请求，请等待结果；不要重新提交已确认的操作")
	}
	if id == "" {
		if owned >= 4 || len(s.chats) >= 96 {
			var oldestID string
			var oldest time.Time
			for key, chat := range s.chats {
				if s.running[chat.owner.UserID] || (owned >= 4 && chat.owner.UserID != owner.UserID) {
					continue
				}
				if oldestID == "" || oldest.After(chat.touched) {
					oldestID, oldest = key, chat.touched
				}
			}
			delete(s.chats, oldestID)
		}
		id = uuid.NewString()
		s.chats[id] = &conversation{owner: owner, generation: generation, touched: now}
	}
	s.running[owner.UserID] = true
	return s.chats[id], id, nil
}

func (s *Service) release(c *conversation) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c.touched = time.Now()
	delete(s.running, c.owner.UserID)
}

func (in TurnInput) valid() bool {
	if in.ConversationID != "" {
		if _, err := uuid.Parse(in.ConversationID); err != nil {
			return false
		}
	}
	if in.InteractionID != "" {
		return in.ConversationID != "" && !in.Continue && !in.AbandonPending && in.Message == "" && in.Action != ""
	}
	if in.Action != "" || in.Value != "" || in.Selected != nil {
		return false
	}
	if in.Continue {
		return in.ConversationID != "" && !in.AbandonPending && in.Message == ""
	}
	return (!in.AbandonPending || in.ConversationID != "") && len(in.Message) <= 8000 && strings.TrimSpace(in.Message) != ""
}

func (s *Service) Step(ctx context.Context, owner Owner, requesterIP string, in TurnInput, audit func(Decision)) (reply TurnReply, stepErr error) {
	if !in.valid() {
		return TurnReply{}, fault(http.StatusBadRequest, "对话参数不正确：请只提交一条消息、一项交互回复或继续处理")
	}
	v, err := s.store.AssistantSettings(ctx, owner.UserID)
	if err != nil {
		return TurnReply{}, fault(http.StatusInternalServerError, "读取 AI 助手设置失败，可重试")
	}
	if v.Generation == 0 || !v.MCPReady {
		return TurnReply{}, fault(http.StatusConflict, "请先保存模型设置和助手专用 MCP Key，再新建对话")
	}
	c, id, err := s.acquire(owner, in.ConversationID, v.Generation)
	if err != nil {
		return TurnReply{}, err
	}
	defer s.release(c)
	reply = TurnReply{ConversationID: id}
	var userMessage string
	archive := true
	defer func() {
		if stepErr == nil && archive {
			entry := reply.HistoryEntry
			entry.UserMessage = userMessage
			if err := s.archive(ctx, c, id, entry); err != nil {
				reply.HistoryWarning = "本步结果已返回，但保存历史失败；请勿因此重复提交已确认的操作。"
			}
		}
	}()
	providerKey, err := s.vault.Open(nil, nil, v.ProviderSecret, providerAAD(owner.UserID, v.Protocol, v.RequestURL))
	if err != nil {
		return reply, fault(http.StatusConflict, "模型密钥无法读取，请在设置中重新填写并保存")
	}
	defer clear(providerKey)
	mcpKey, err := s.vault.Open(nil, nil, v.MCPSecret, mcpAAD(owner.UserID))
	if err != nil {
		return reply, fault(http.StatusConflict, "助手专用 MCP Key 无法读取，请重新保存配置")
	}
	defer clear(mcpKey)
	binding := Binding{Owner: owner, Generation: v.Generation, Key: string(mcpKey), RequesterIP: requesterIP}
	if _, err := s.store.AssistantMCPUser(ctx, binding.Key, owner.UserID, owner.SessionID, binding.Generation); err != nil {
		return reply, fault(http.StatusConflict, "助手会话、设置或专用 MCP Key 已失效，请重新核对后新建对话")
	}
	redact := strings.NewReplacer(string(providerKey), "[已隐藏]", binding.Key, "[已隐藏]").Replace
	if in.InteractionID != "" {
		return s.answer(ctx, binding, c, reply, in, audit, redact)
	}
	if in.Continue && c.pending != nil {
		// 确认卡片可能已在后端生成但尚未送达。只回显原卡片，不批准、不重复创建。
		archive = false
		reply.Interaction = &c.pending.interaction
		reply.Tools = []ToolActivity{c.pending.activity}
		return reply, nil
	}
	if !in.AbandonPending && (c.pending != nil || in.Continue != c.continuing) {
		return reply, fault(http.StatusConflict, "对话状态已变更，请先完成当前交互或新建对话")
	}
	if c.guide == "" {
		guide := s.mcp(ctx, binding, "readMCPGuide", json.RawMessage(`{}`), nil)
		if guide.HTTPStatus != http.StatusOK || strings.TrimSpace(guide.Text) == "" {
			return reply, fault(http.StatusBadGateway, "读取本面板 MCP 指南失败，未调用业务工具；请新建对话重试")
		}
		c.guide = assistantGuide(guide.Text)
	}
	if !in.Continue {
		if in.AbandonPending {
			c.abandonPending()
		}
		c.decisions = make(map[string]bool)
		c.reads = make(map[string]bool)
		c.receipts = nil
		c.directories = nil
		c.retryAt, c.retryText = time.Time{}, ""
		c.discoveries, c.discoveryStalled = nil, false
		c.steamCatalogChecks = nil
		userMessage = redact(strings.TrimSpace(in.Message))
		c.history = append(c.history, Message{Role: "user", Text: userMessage})
	}
	if c.task != nil {
		s.pollTask(ctx, binding, c, &reply, redact)
		return reply, nil
	}
	if time.Now().Before(c.retryAt) {
		c.showRetry(&reply)
		return reply, nil
	}
	c.continuing = true
	c.compactHistory()
	prompt := systemPrompt + "\n\n" + s.skill + "\n\n" + c.guide
	if c.compacted {
		prompt += "\n较早的模型上下文已收起，不表示已经完成、失败或取消。不要猜测缺失的状态，也不要因此重新提交；如需核对，从原编号读取。"
		if len(c.receipts) != 0 {
			prompt += "\n本轮已登记的原操作编号（仅供核对）：" + toolOutput(c.receipts)
		}
	}
	msg, err := s.model.Complete(ctx, Settings{Protocol: v.Protocol, RequestURL: v.RequestURL, Model: v.Model, APIKey: string(providerKey)},
		prompt, c.history, s.availableTools(c))
	if ctx.Err() != nil {
		return reply, nil
	}
	if err != nil {
		var upstream *Error
		if errors.As(err, &upstream) && upstream.Retryable {
			delay := max(retryDelay, upstream.RetryAfter)
			if delay >= conversationTTL {
				c.continuing = false
				reply.Notice = redact(upstream.Error()) + "。上游要求的等待时间超过当前会话续步有效期，已停止自动重试；请核对服务后再发消息。"
				return reply, nil
			}
			c.retryAt = time.Now().Add(delay)
			c.retryText = redact(upstream.Error())
			c.showRetry(&reply)
			return reply, nil
		}
		c.continuing = false
		reply.Notice = redact(err.Error())
		return reply, nil
	}
	c.retryAt, c.retryText = time.Time{}, ""
	c.continuing = false
	msg.Text = boundedText(redact(msg.Text), 8192)
	if msg.Text == "" && len(msg.Calls) == 0 {
		reply.Notice = "模型没有返回可用的文字或工具调用，请检查模型服务后重试。"
		return reply, nil
	}
	for i := range msg.Calls {
		if call := msg.Calls[i]; redact(call.ID) != call.ID || redact(call.Name) != call.Name {
			reply.Notice = "模型返回的工具标识无法安全使用，没有执行。请检查模型服务后重试。"
			return reply, nil
		}
		// 不将连接凭据留在工具记录或浏览器交互里。
		raw := msg.Calls[i].Arguments
		var decoded any
		if i != 0 || len(raw) > 16<<10 || json.Unmarshal(raw, &decoded) != nil || redact(string(raw)) != string(raw) || containsSecret(decoded, redact) {
			msg.Calls[i].Arguments = json.RawMessage(`null`)
		} else if parsed, ok := parsePanelArguments(raw); ok && hasPrivateToken(msg.Calls[i].Name, parsed) {
			msg.Calls[i].Arguments = json.RawMessage(`null`)
		}
	}
	c.history = append(c.history, msg)
	if strings.TrimSpace(msg.Text) != "" {
		reply.Messages = []string{msg.Text}
	}
	if len(msg.Calls) == 0 {
		return reply, nil
	}
	for _, call := range msg.Calls {
		name := call.Name
		if _, registered := s.catalog[name]; !registered && name != "ask_input" && name != "ask_selection" && name != discoverTool.Name {
			name = "unsupported"
		}
		reply.Tools = append(reply.Tools, ToolActivity{ID: uuid.NewString(), Name: name, Title: s.toolTitle(name), Status: "skipped"})
	}
	blockedDiscovery := c.discoveryStalled && msg.Calls[0].Name == discoverTool.Name
	var pending *pendingInteraction
	var result string
	var links []PanelLink
	var repeatedSteam bool
	if msg.Calls[0].Name == steamCatalogTool {
		result, repeatedSteam = c.steamCatalogCheck(msg.Calls[0])
	}
	if result == "" {
		pending, result, links = s.handleTool(ctx, binding, c, msg.Calls[0], redact)
	}
	reply.Links = links
	if pending != nil {
		reply.Tools[0].Status = "waiting"
		pending.activity = reply.Tools[0]
		pending.calls = msg.Calls
		c.pending, reply.Interaction = pending, &pending.interaction
		return reply, nil
	}
	reply.Tools[0].Status = toolStatus(result)
	c.finishTools(msg.Calls, result)
	if blockedDiscovery || repeatedSteam {
		c.continuing = false
		reply.Notice = "模型反复查找相同工具，未再执行。可补充要查的具体操作；已提交的任务请按原编号核对。"
		if repeatedSteam {
			reply.Notice = "已停止重复查询同一节点的 Steam 清单。可用更精确的游戏名或 AppID 重新查询；如果已提交部署，请按原编号核对，不要重发。"
		}
		return reply, nil
	}
	reply.Continue = true
	return reply, nil
}

func (c *conversation) abandonPending() {
	if p := c.pending; p != nil {
		// 未答复的交互没有执行。为原调用补齐模型协议所需的结果，不消费批准或调用业务工具。
		c.finishTools(p.calls, toolError("用户已停止上一轮，未提交这项交互或执行对应工具"))
		c.pending = nil
	}
	if c.continuing {
		text := "用户已停止上一轮。只处理接下来的新消息，不继续执行上一轮的请求。已提交的操作没有撤回；如需核对，查询原编号，不要重发。"
		if len(c.receipts) != 0 {
			text += " 上一轮已登记的原编号（仅供核对）：" + toolOutput(c.receipts)
		}
		// 该提示只用于分隔模型上下文；可见历史和已受理任务的原结果不改写。
		c.history = append(c.history, Message{Role: "assistant", Text: text})
	}
	c.continuing, c.task = false, nil
	clear(c.previews)
}

func (c *conversation) showRetry(reply *TurnReply) {
	reply.Continue = true
	reply.RetryAfterMS = max(1, (time.Until(c.retryAt) + time.Millisecond - 1).Milliseconds())
	reply.RetryMessage = c.retryText
}

func assistantGuide(full string) string {
	head, _, _ := strings.Cut(full, "\n## 2. 工具索引")
	if _, minecraft, ok := strings.Cut(full, "\n## 5. Minecraft Java"); ok {
		minecraft, _, _ = strings.Cut(minecraft, "\n## 6.")
		head += "\n\n## 5. Minecraft Java" + minecraft
	}
	return head
}

func (c *conversation) compactHistory() {
	if historySize(c.history) <= contextBudget && len(c.history) <= maxMessages {
		return
	}
	lastUser := len(c.history) - 1
	for lastUser > 0 && c.history[lastUser].Role != "user" {
		lastUser--
	}
	end := len(c.history)
	start := end
	total := historySize(c.history[lastUser : lastUser+1])
	for start > lastUser+1 {
		group := start - 1
		for group > lastUser+1 && c.history[group].Role == "tool" {
			group--
		}
		next := historySize(c.history[group:start])
		if total+next > contextBudget || end-group+1 > maxMessages {
			break
		}
		total += next
		start = group
	}
	kept := []Message{c.history[lastUser]}
	c.history = append(kept, c.history[start:]...)
	c.compacted = true
}

func historySize(messages []Message) int {
	total := 0
	for _, msg := range messages {
		total += len(msg.Text) + len(msg.ToolCallID) + 32
		for _, call := range msg.Calls {
			total += len(call.Arguments) + len(call.ID) + len(call.Name) + 32
		}
	}
	return total
}

func (c *conversation) finishTools(calls []ToolCall, result string) {
	for i, call := range calls {
		text := result
		if i != 0 {
			text = `{"error":"同一条模型回复只处理第一个工具请求，其余未执行；若仍需要，请单独请求。"}`
		}
		c.history = append(c.history, Message{Role: "tool", ToolCallID: call.ID, Text: text})
	}
	c.continuing = true
}

func toolOutput(value any) string {
	out, _ := json.Marshal(value)
	return string(out)
}

func toolError(text string) string { return toolOutput(map[string]string{"error": text}) }

func toolStatus(result string) string {
	var v struct{ Error string }
	if json.Unmarshal([]byte(result), &v) == nil && v.Error == "" {
		return "success"
	}
	return "error"
}

func (s *Service) answer(ctx context.Context, binding Binding, c *conversation, reply TurnReply, in TurnInput, audit func(Decision), redact func(string) string) (TurnReply, error) {
	p := c.pending
	if p == nil || p.interaction.ID != in.InteractionID {
		return reply, fault(http.StatusConflict, "这条交互已处理或不属于当前对话，未再次执行")
	}
	var result string
	var decision *Decision
	var task *taskAwait
	if p.power != nil || p.approval != nil {
		if (in.Action != "approve" && in.Action != "deny") || in.Value != "" || in.Selected != nil {
			return reply, fault(http.StatusBadRequest, "风险项必须单独批准或拒绝，输入与跳过均不会执行")
		}
		decision = &Decision{in.Action == "approve", p.targetID, p.interaction.Target, p.interaction.Operation}
	} else {
		var ok bool
		if result, ok = interactionAnswer(p.interaction, in, redact); !ok {
			return reply, fault(http.StatusBadRequest, "输入或选项不符合当前交互要求，请修改后再提交，或选择跳过")
		}
	}
	// 单次消费在调用 MCP 前完成；同一账号的调用不能并行推进。
	c.pending = nil
	status := ""
	if decision != nil {
		read := s.catalog[p.calls[0].Name].Method == http.MethodGet && p.power == nil
		if read && decision.Approved {
			c.reads[decisionKey(p.calls[0])] = true
		} else {
			c.decisions[decisionKey(p.calls[0])] = true
		}
		if time.Now().After(p.expiresAt) {
			result = toolError("确认已过期，未执行；用户需重新发起并确认")
			reply.Notice = "确认已过期，未执行。请重新提出该操作。"
		} else if !decision.Approved {
			if audit != nil {
				audit(*decision)
			}
			result = toolError("用户拒绝，未执行；不要再提出同一操作")
			reply.Notice = "已拒绝，未执行。"
			status = "rejected"
		} else {
			if audit != nil {
				audit(*decision)
			}
			binding.Approved = p.approval
			args := p.calls[0].Arguments
			if p.approval != nil {
				args = p.approval.Arguments
			}
			var out PanelResult
			var writeReceiptID string
			if read {
				out = s.queryPanel(ctx, binding, p.calls[0].Name, args)
			} else {
				callCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 14*time.Second)
				out = s.mcp(callCtx, binding, p.calls[0].Name, args, p.power)
				cancel()
				if out.HTTPStatus < 300 || out.HTTPStatus >= 500 || out.Truncated {
					// 写入成功或结果未明时，允许重新申请读取当前状态，原写入仍不能重放。
					clear(c.reads)
				}
				writeReceiptID = receiptIdentifier(out, redact)
				if writeReceiptID == "" {
					in, _ := parsePanelArguments(args)
					request, _ := in.Body["requestId"].(string)
					if v, err := uuid.Parse(request); err == nil && v.String() == request {
						writeReceiptID = request
					}
				}
				if writeReceiptID != "" && !slices.Contains(c.receipts, writeReceiptID) {
					c.receipts = append(c.receipts, writeReceiptID)
					if len(c.receipts) > 32 {
						c.receipts = c.receipts[1:]
					}
				}
				task = s.awaitAcceptedTask(p, args, out, redact)
			}
			if p.power != nil {
				result, reply.HistoryEntry = powerReply(p, out, redact)
			} else {
				result = c.resultForCall(p.calls[0], out, redact)
				if p.automaticDirectory != "" {
					var body map[string]json.RawMessage
					if json.Unmarshal([]byte(result), &body) == nil && body != nil {
						body["automaticWorkDirectory"] = json.RawMessage(toolOutput(p.automaticDirectory))
						result = toolOutput(body)
					}
				}
				if id := receiptIdentifier(out, redact); out.HTTPStatus == http.StatusAccepted && id != "" {
					reply.Notice = fmt.Sprintf("面板已受理「%s」，原编号：%s。请按原编号核对，受理不代表已完成。", p.interaction.Operation, id)
				} else if toolStatus(result) == "error" && (out.HTTPStatus >= 500 || out.HTTPStatus == 0 || out.Truncated) {
					if read {
						reply.Notice = "未取得完整的读取回执。请核对节点状态和当前权限，也可在原页面查阅。"
					} else {
						reply.Notice = "未取得完整或可信的写入回执。请先查原编号或当前状态，不要重复提交。"
						if writeReceiptID != "" {
							reply.Notice += " 本次原编号：" + writeReceiptID + "。"
						}
					}
				}
			}
		}
	} else if in.Action == "skip" {
		status = "skipped"
	}
	if status == "" {
		status = toolStatus(result)
	}
	p.activity.Status = status
	reply.Tools = []ToolActivity{p.activity}
	c.finishTools(p.calls, result)
	reply.Continue = true
	if task != nil {
		task.activity, task.resultIndex = p.activity, len(c.history)-len(p.calls)
		c.task = task
		reply.Tools[0].Status = "waiting"
		if p.power == nil {
			reply.Notice = fmt.Sprintf("面板已受理「%s」，原编号：%s。助手将自动核对，受理不代表已完成。", task.view.Title, task.view.RequestID)
		}
		task.show(&reply)
	}
	return reply, nil
}

func powerReply(p *pendingInteraction, out PanelResult, redact func(string) string) (string, HistoryEntry) {
	result, receipt := modelPanelResult(PowerTool, out, redact)
	var reply HistoryEntry
	if out.HTTPStatus == http.StatusAccepted && receipt.ID != "" && receipt.InstanceID == p.power.InstanceID && receipt.Action == p.power.Action {
		reply.Messages = []string{fmt.Sprintf("面板已受理%s，操作编号：%s。请按原编号核对，受理不代表已执行完成。", p.interaction.Operation, receipt.ID)}
	} else if out.HTTPStatus >= 400 && out.HTTPStatus < 500 {
		reason := "请核对目标实例、当前状态和账号权限后，再决定是否重新申请。"
		if out.HTTPStatus == http.StatusConflict {
			reason = "实例状态、版本或运行代次已变化，或该实例已有在途操作；请先核对。"
		} else if out.HTTPStatus == http.StatusUnauthorized || out.HTTPStatus == http.StatusForbidden {
			reason = "请核对当前登录、助手专用 MCP Key 和实例权限。"
		}
		reply.Notice = fmt.Sprintf("面板未受理这次%s（HTTP %d）。%s", p.interaction.Operation, out.HTTPStatus, reason)
	} else {
		result = toolError("未取得与原目标及动作一致的可信回执；请先核对任务中心，不要重新提交")
		reply.Notice = "未取得可信电源回执，无法确认是否已受理。请先核对任务中心和实例状态，不要重复提交。"
	}
	return result, reply
}

func boundedText(text string, maxRunes int) string {
	text = strings.TrimSpace(text)
	if utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	return string([]rune(text)[:maxRunes])
}

func Status(err error) int {
	var f *Fault
	if errors.As(err, &f) {
		return f.Status
	}
	return http.StatusInternalServerError
}
