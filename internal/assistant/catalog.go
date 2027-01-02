package assistant

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
)

var discoverTool = Tool{Name: "find_panel_tools", Title: "查找面板工具", Description: "工具未在当前列表时，按短关键词（例如 Minecraft 版本、文件正文）或精确工具名搜索。命中后直接调用匹配工具，不必再搜索；仅需浏览下一页时使用 nextOffset。", Schema: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"query":{"type":"string","maxLength":120},"offset":{"type":"integer","minimum":0}}}`)}

const steamCatalogTool = "getSteamDeploymentCatalog"

func coreTool(name string) bool {
	switch name {
	case "readMCPGuide", "get_panel_version", "listInstances", "getInstance", "getInstanceOperation", "listInstanceFiles", "listNodes", "getNodeInstanceOptions", PowerTool,
		"readInstanceFileText", "submitInstanceFileOperation", "getInstanceFileOperation",
		"getMinecraftEnvironment", "getMinecraftCatalog", "deployMinecraftGame", "getMinecraftOperation",
		"getMinecraftBedrockEnvironment", "getMinecraftBedrockCatalog", "deployMinecraftBedrockServer",
		steamCatalogTool, "deploySteamGame", "getSteamDeploymentOperation":
		return true
	}
	return false
}

func (s *Service) availableTools(c *conversation) []Tool {
	tools := slices.Clone(s.tools)
	if c.discoveryStalled {
		tools = slices.DeleteFunc(tools, func(t Tool) bool { return t.Name == discoverTool.Name })
	}
	for _, name := range c.discovered {
		tools = append(tools, s.catalog[name])
	}
	return tools
}

func (s *Service) toolTitle(name string) string {
	switch name {
	case "ask_input":
		return "请你补充信息"
	case "ask_selection":
		return "请你选择"
	case "unsupported":
		return "请求未提供的工具"
	case discoverTool.Name:
		return discoverTool.Title
	case "readMCPGuide":
		return "读取面板 MCP 指南"
	case "getMinecraftCatalog":
		return "查询 Minecraft Java 版本目录"
	case "getMinecraftBedrockCatalog":
		return "查询 Minecraft 基岩版版本目录"
	case "getMinecraftEnvironment":
		return "检查 Minecraft Java 部署环境"
	case "getMinecraftBedrockEnvironment":
		return "检查 Minecraft 基岩版部署环境"
	case "deployMinecraftBedrockServer":
		return "提交 Minecraft 基岩版首次部署"
	case "readInstanceFileText":
		return "读取实例文本文件"
	}
	if title := panelLabel(s.catalog[name].Title); title != "" {
		return title
	}
	return "调用面板工具"
}

func searchKey(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || unicode.IsPunct(r) {
			return -1
		}
		return unicode.ToLower(r)
	}, text)
}

var minecraftSearch = strings.NewReplacer("我的世界", "minecraft", "基岩版", "bedrock", "基岩", "bedrock")

func (s *Service) discover(c *conversation, raw json.RawMessage) string {
	var input struct {
		Query  string `json:"query"`
		Offset int    `json:"offset"`
	}
	if !decodeArgs(raw, &input) || input.Offset < 0 || len(input.Query) > 360 {
		return toolError("工具搜索参数无效，请提供简短的工具名、标题或路径关键词")
	}
	q := searchKey(minecraftSearch.Replace(input.Query))
	var names []string
	for name, t := range s.catalog {
		if q == "" || strings.Contains(searchKey(name), q) || strings.Contains(searchKey(t.Title), q) ||
			strings.Contains(searchKey(t.Path), q) || strings.Contains(searchKey(minecraftSearch.Replace(s.toolTitle(name))), q) || minecraftMatch(q, name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	if i := slices.IndexFunc(names, func(name string) bool { return searchKey(name) == q }); i > 0 {
		names[0], names[i] = names[i], names[0]
	}
	start := min(input.Offset, len(names))
	end := min(start+8, len(names))
	page := strings.Join(names[start:end], ",")
	key := "结果:" + page
	if page == "" {
		key += q
	}
	if c.discoveries[key] {
		c.discoveryStalled = true
		return toolError("这次查找与上次结果相同。直接使用当前已提供的工具；若缺必要目标或参数，请询问用户，不要重复搜索。")
	}
	if c.discoveries == nil {
		c.discoveries = make(map[string]bool)
	}
	c.discoveries[key] = true
	listed := make([]map[string]any, 0, end-start)
	for _, name := range names[start:end] {
		t := s.catalog[name]
		listed = append(listed, map[string]any{"name": t.Name, "title": s.toolTitle(name), "requiresApproval": t.Approval, "browserOnly": t.BrowserOnly})
		if !t.BrowserOnly && !coreTool(name) && !slices.Contains(c.discovered, name) {
			c.discovered = append(c.discovered, name)
		}
	}
	if len(c.discovered) > 16 {
		c.discovered = c.discovered[len(c.discovered)-16:]
	}
	result := map[string]any{"tools": listed, "total": len(names)}
	if end < len(names) {
		result["nextOffset"] = end
	}
	if len(listed) == 0 {
		result["hint"] = "没有匹配的工具。缩短为一个动作或对象关键词，或使用已提供的工具，无须重复同一搜索。"
	}
	return toolOutput(result)
}

func minecraftMatch(query, name string) bool {
	if !strings.Contains(query, "minecraft") || !coreTool(name) || !strings.Contains(name, "Minecraft") {
		return false
	}
	bedrock := strings.Contains(query, "bedrock")
	if name != "getMinecraftOperation" && strings.Contains(name, "Bedrock") != bedrock {
		return false
	}
	switch {
	case strings.Contains(query, "回执") || strings.Contains(query, "进度"):
		return name == "getMinecraftOperation"
	case strings.Contains(query, "版本") || strings.Contains(query, "核心"):
		return strings.HasSuffix(name, "Catalog")
	case strings.Contains(query, "环境"):
		return strings.HasSuffix(name, "Environment")
	default:
		return true
	}
}

type panelArguments struct {
	PathParams map[string]string `json:"pathParams,omitempty"`
	Query      any               `json:"query,omitempty"`
	Body       map[string]any    `json:"body,omitempty"`
}

func parsePanelArguments(raw json.RawMessage) (panelArguments, bool) {
	var v panelArguments
	ok := decodeArgs(raw, &v)
	return v, ok
}

func decisionKey(call ToolCall) string {
	args := call.Arguments
	if input, ok := parsePanelArguments(args); ok {
		delete(input.Body, "requestId")
		args, _ = json.Marshal(input)
	}
	return fmt.Sprintf("%s/%x", call.Name, sha256.Sum256(args))
}

func (s *Service) handleTool(ctx context.Context, binding Binding, c *conversation, call ToolCall, redact func(string) string) (*pendingInteraction, string, []PanelLink) {
	if call.Name != discoverTool.Name {
		c.discoveryStalled = false
	}
	switch call.Name {
	case "ask_input", "ask_selection":
		pending, result := makeQuestion(call, redact)
		return pending, result, nil
	case discoverTool.Name:
		if c.discoveryStalled {
			return nil, toolError("工具搜索没有新结果，未再次查询"), nil
		}
		return nil, s.discover(c, call.Arguments), nil
	}
	t, ok := s.catalog[call.Name]
	if !ok {
		return nil, toolError("没有此工具，请先通过 find_panel_tools 查找现有工具"), nil
	}
	if t.BrowserOnly {
		return nil, toolError("该工具涉及在网页直接输入凭据或传输文件，请使用面板原入口。不要在对话中提供或收集凭据。"), nil
	}
	if !coreTool(call.Name) && !slices.Contains(c.discovered, call.Name) {
		return nil, toolError("请先通过 find_panel_tools 查找并读取本工具的当前参数契约"), nil
	}
	in, ok := parsePanelArguments(call.Arguments)
	if !ok || containsSecret(in.Body, redact) || containsSecret(in.Query, redact) || hasPrivateToken(call.Name, in) {
		return nil, toolError("参数不符合契约或含有凭据字段。请在面板原入口处理凭据，不要把它交给模型。"), nil
	}
	if call.Name == PowerTool {
		prepareCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		return s.preparePower(prepareCtx, binding, c, call, redact)
	}
	var links []PanelLink
	if t.Approval || t.Method != "" && t.Method != http.MethodGet {
		automaticDirectory, message := s.applyDirectoryDefault(ctx, binding, c, &call, in, redact)
		if message != "" {
			return nil, toolError(message), nil
		}
		key := decisionKey(call)
		if c.decisions[key] {
			return nil, toolError("同一轮已经确认或拒绝此请求，请核对原结果，不要再次提交"), nil
		}
		if c.reads[key] {
			return nil, toolError("本轮已处理相同的读取。请使用原结果；写入后如需核对，阅读当前文件仍需新的确认。"), nil
		}
		target, targetID, reinstallScope := "当前面板", "", ""
		if id := instancePathID(t, in); id != "" {
			prepareCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			v, ok := s.instanceTarget(prepareCtx, binding, id)
			cancel()
			if !ok {
				return nil, toolError("无法核实目标实例或当前权限，未申请执行；请重新核对"), nil
			}
			if call.Name == "maintainInstanceTemplate" && in.Body["mode"] == "reinstall" {
				iv, _ := in.Body["instanceVersion"].(json.Number)
				tv, _ := in.Body["templateVersion"].(json.Number)
				instanceVersion, _ := iv.Int64()
				templateVersion, _ := tv.Int64()
				tpl := v.InstanceTemplate
				if tpl == nil || v.WorkDir == "" || v.Status != "normal" || v.State != "stopped" && v.State != "exited" ||
					instanceVersion < 1 || templateVersion < 1 || instanceVersion != v.Version || templateVersion != tpl.Version {
					return nil, toolError("无法核实已停止的实例、当前工作目录与两项版本，未申请重装；请刷新实例详情"), nil
				}
				reinstallScope = "将清空工作目录「" + v.WorkDir + "」内的全部文件（含备份和存档），然后复制模板「" + tpl.Name + "」。不修改实例配置，不触碰外部挂载。"
			}
			links = singleLink(v.instanceSummary, redact)
			v.clean(redact)
			target, targetID = fmt.Sprintf("%s（实例 %s），节点 %s（%s）", v.Name, v.ID, v.NodeName, v.NodeID), v.ID
		} else {
			for _, key := range []string{"nodeId", "nodeID", "userID"} {
				if id := in.PathParams[key]; validPanelID(id) && redact(id) == id {
					targetID = id
					break
				}
			}
			if id, _ := in.Body["nodeId"].(string); targetID == "" && validPanelID(id) && redact(id) == id {
				target, targetID = "节点 "+id, id
			}
		}
		preview, prepared, ok := c.approvalArguments(call, in)
		if !ok {
			return nil, toolError("确认参数或原预览凭证无效；更新应重新预览，重装须明确确认清空且不能使用预览凭证。未提交修改"), nil
		}
		if !json.Valid(prepared) || len(prepared) > 16<<10 {
			return nil, toolError("核对后的工具参数超过限制，未提交；请缩小本次范围"), nil
		}
		consequence := t.Description
		if reinstallScope != "" {
			consequence = reinstallScope
		}
		if t.Method == http.MethodGet {
			consequence += " 批准后，本次读取内容的相应部分会发送给已配置的模型服务；如含秘密，请拒绝并从原页面查看。"
		} else {
			consequence += " 批准后将按下列参数真实提交。受理不代表执行完成；结果不明时请先核对。"
			if call.Name == "sendInstanceConsoleCommand" {
				consequence += " 该工具取得的终端回显会发送给已配置的模型服务；如可能包含秘密，请拒绝并使用实例控制台。"
			}
		}
		// 展示完整参数，避免用户在不知情的情况下批准被省略的目标或命令。
		var details bytes.Buffer
		if err := json.Indent(&details, call.Arguments, "", "  "); err != nil || details.Len() > 24<<10 {
			details.Reset()
			_ = json.Compact(&details, call.Arguments)
		}
		display := "参数：\n" + details.String()
		if preview != "" {
			display += "\n\n面板已核实的预览：\n" + preview
		}
		if automaticDirectory != "" {
			display = "工作目录：使用目标节点的自动建议。\n\n" + display
		}
		return &pendingInteraction{
			interaction: Interaction{ID: uuid.NewString(), Kind: "risk", Prompt: "请核对本次请求的目标、参数和影响后再决定。",
				Target: target, Operation: t.Title, Consequence: redact(consequence), Details: redact(display)},
			targetID: targetID, automaticDirectory: automaticDirectory, approval: &ToolApproval{Name: call.Name, Arguments: prepared}, expiresAt: time.Now().Add(approvalTTL),
		}, "", links
	}
	out := s.queryPanel(ctx, binding, call.Name, call.Arguments)
	result := c.resultForCall(call, out, redact)
	if toolStatus(result) == "success" {
		links = instanceLinks(call.Name, out, redact)
		id := instancePathID(t, in)
		if id == "" && call.Name != "getInstance" && call.Name != "listInstances" {
			var target struct{ InstanceID string }
			if json.Unmarshal(out.Body, &target) == nil {
				id = target.InstanceID
			}
		}
		if id != "" && call.Name != "getInstance" {
			linkCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			if v, ok := s.instanceTarget(linkCtx, binding, id); ok {
				links = singleLink(v.instanceSummary, redact)
			}
		}
	}
	return nil, result, links
}

func (c *conversation) steamCatalogCheck(call ToolCall) (result string, repeated bool) {
	var args struct {
		Query struct{ NodeID, Search, Runtime string }
	}
	valid := json.Unmarshal(call.Arguments, &args) == nil && validPanelID(args.Query.NodeID)
	search := strings.TrimSpace(args.Query.Search)
	// 原生二次预检不是同一环境的重复查询。
	key := args.Query.NodeID + "\x00" + strings.ToLower(search) + "\x00" + args.Query.Runtime
	if c.steamCatalogChecks[key] {
		return toolError("本轮已核对该节点及关键词；请使用原回执，不要重复查询"), true
	}
	if c.steamCatalogChecks == nil {
		c.steamCatalogChecks = make(map[string]bool)
	}
	c.steamCatalogChecks[key] = true
	if !valid || search == "" {
		return toolError("读取 Steam 部署清单需提供实际节点 query.nodeId 和游戏名或 AppID query.search，例如幻兽帕鲁；不要下载整份清单或要求用户提供内部 marketGameId"), false
	}
	return "", false
}

func (s *Service) queryPanel(ctx context.Context, binding Binding, name string, args json.RawMessage) PanelResult {
	query := func() PanelResult {
		if ctx.Err() != nil {
			return PanelResult{}
		}
		attempt, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		return s.mcp(attempt, binding, name, args, nil)
	}
	out := query()
	if out.Truncated || s.catalog[name].Method != http.MethodGet || ctx.Err() != nil {
		return out
	}
	switch out.HTTPStatus {
	case 0, 408, 429, 500, 502, 503, 504:
		timer := time.NewTimer(retryDelay)
		defer timer.Stop()
		select {
		case <-timer.C:
			return query()
		case <-ctx.Done():
		}
	}
	return out
}

func instancePathID(t Tool, args panelArguments) string {
	if strings.HasPrefix(t.Path, "/api/v1/instances/{id}") {
		return args.PathParams["id"]
	}
	return ""
}

type previewCredential struct {
	tool, key, value, detail, instanceID, nodeID, templateID, mode string
	until                                                          time.Time
}

func (c *conversation) approvalArguments(call ToolCall, in panelArguments) (string, json.RawMessage, bool) {
	var key string
	switch call.Name {
	case "deleteInstance":
		key = "token"
	case "activateMinecraftSave":
		key = "previewToken"
	case "maintainInstanceTemplate":
		if in.Body["mode"] == "reinstall" {
			return "", call.Arguments, in.Body["confirmed"] == true && in.Body["confirmation"] == nil
		}
		key = "confirmation"
	case "deleteInstanceTemplate":
		// 确认值只对应签发它的那个预览；模型只见到别名，真实确认值在批准时才替换回来。
		key = "confirmation"
	default:
		return "", call.Arguments, true
	}
	alias, _ := in.Body[key].(string)
	v, ok := c.previews[alias]
	if !ok || v.tool != call.Name || v.key != key || time.Now().After(v.until) {
		return "", nil, false
	}
	switch call.Name {
	case "deleteInstanceTemplate":
		if v.instanceID != "" || v.nodeID != in.PathParams["nodeId"] || v.templateID != in.PathParams["templateId"] || v.mode != "" {
			return "", nil, false
		}
	case "maintainInstanceTemplate":
		mode, _ := in.Body["mode"].(string)
		if v.instanceID != in.PathParams["id"] || v.nodeID != "" || v.templateID != "" || v.mode == "" || v.mode != mode {
			return "", nil, false
		}
	default:
		if v.instanceID != in.PathParams["id"] || v.nodeID != "" || v.templateID != "" || v.mode != "" {
			return "", nil, false
		}
	}
	in.Body[key] = v.value
	out, err := json.Marshal(in)
	return v.detail, out, err == nil
}

func (c *conversation) savePreview(name string, body map[string]any, in panelArguments, redact func(string) string) {
	var key, tool string
	var cred previewCredential
	switch name {
	case "previewInstanceDeletion":
		key, tool = "token", "deleteInstance"
		cred.instanceID = in.PathParams["id"]
		if !validPanelID(cred.instanceID) {
			return
		}
	case "previewMinecraftSaveActivation":
		key, tool = "previewToken", "activateMinecraftSave"
		cred.instanceID = in.PathParams["id"]
		if !validPanelID(cred.instanceID) {
			return
		}
	case "previewDeleteInstanceTemplate":
		key, tool = "confirmation", "deleteInstanceTemplate"
		cred.nodeID, cred.templateID = in.PathParams["nodeId"], in.PathParams["templateId"]
		if !validPanelID(cred.nodeID) || !validPanelID(cred.templateID) {
			return
		}
	case "previewInstanceTemplateMaintenance":
		key, tool = "confirmation", "maintainInstanceTemplate"
		cred.instanceID = in.PathParams["id"]
		mode, _ := in.Body["mode"].(string)
		if !validPanelID(cred.instanceID) || mode != "update" {
			return
		}
		cred.mode = mode
	default:
		return
	}
	value, _ := body[key].(string)
	delete(body, key)
	if value == "" {
		return
	}
	scrubPanelValue(body, redact)
	detail := toolOutput(body)
	// 不给用户展示被截断的删除或覆盖预览。
	if len(detail) > 12<<10 {
		return
	}
	if c.previews == nil || len(c.previews) >= 16 {
		c.previews = make(map[string]previewCredential)
	}
	alias := "panel-preview-" + uuid.NewString()
	cred.tool, cred.key, cred.value, cred.detail, cred.until = tool, key, value, detail, time.Now().Add(approvalTTL)
	if name == "previewInstanceTemplateMaintenance" {
		expires, _ := body["expiresAt"].(string)
		until, err := time.Parse(time.RFC3339, expires)
		if err != nil || !time.Now().Before(until) {
			return
		}
		if until.Before(cred.until) {
			cred.until = until
		}
		// 再次读取同一个原号时保留原别名，不重复积累凭证。
		for alias, saved := range c.previews {
			if saved.tool == tool && saved.instanceID == cred.instanceID && saved.value == value && time.Now().Before(saved.until) {
				body[key] = alias
				return
			}
		}
	}
	c.previews[alias] = cred
	body[key] = alias
}

var compactSecretKey = strings.NewReplacer("_", "", "-", "")

func sensitiveKey(key string) bool {
	switch compactSecretKey.Replace(strings.ToLower(key)) {
	case "password", "passwordhash", "passwd", "adminpassword", "secrets", "secret", "clientsecret", "apikey", "accesstoken", "refreshtoken", "sessiontoken", "agenttoken", "connectiontoken", "starkey",
		"authorization", "cookie", "privatekey", "verificationcode", "guardcode", "steamguardcode", "transferurl", "presignedurl":
		return true
	}
	return false
}

func hasPrivateToken(name string, in panelArguments) bool {
	for key := range in.Body {
		switch compactSecretKey.Replace(strings.ToLower(key)) {
		case "token":
			if name != "deleteInstance" || key != "token" {
				return true
			}
		case "previewtoken":
			if name != "activateMinecraftSave" || key != "previewToken" {
				return true
			}
		}
	}
	return false
}

func containsSecret(value any, redact func(string) string) bool {
	switch v := value.(type) {
	case map[string]any:
		for key, child := range v {
			if sensitiveKey(key) || redact(key) != key || containsSecret(child, redact) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if containsSecret(child, redact) {
				return true
			}
		}
	case string:
		return redact(v) != v
	}
	return false
}

func scrubPanelValue(value any, redact func(string) string) any {
	switch v := value.(type) {
	case map[string]any:
		for key, child := range v {
			safeKey := redact(key)
			deleteEnv := false
			if strings.EqualFold(key, "env") || strings.EqualFold(key, "environmentVariables") {
				_, flag := child.(bool)
				deleteEnv = !flag
			}
			if sensitiveKey(key) || strings.EqualFold(key, "token") || strings.EqualFold(key, "previewToken") || safeKey != key || deleteEnv {
				delete(v, key)
			} else {
				v[key] = scrubPanelValue(child, redact)
			}
		}
	case []any:
		for i, child := range v {
			v[i] = scrubPanelValue(child, redact)
		}
	case string:
		return redact(v)
	}
	return value
}

func (c *conversation) resultForCall(call ToolCall, out PanelResult, redact func(string) string) string {
	switch call.Name {
	case "listInstances", "getInstance", "setInstanceStorageQuota":
		result, _ := modelPanelResult(call.Name, out, redact)
		return result
	case "readMCPGuide":
		if !out.Truncated && out.HTTPStatus == http.StatusOK && out.Text != "" {
			return toolOutput(map[string]any{"httpStatus": out.HTTPStatus, "text": boundedText(redact(out.Text), 24000)})
		}
	}
	result := map[string]any{"httpStatus": out.HTTPStatus}
	if out.Truncated || out.HTTPStatus == 0 || out.HTTPStatus >= 500 {
		result["error"] = "面板未返回完整或可信的结果；写操作应先按原编号核对，不要自动重发"
		return toolOutput(result)
	}
	if out.HTTPStatus >= 300 {
		result["error"] = "面板未接受该请求；请根据状态、权限或原回执核对"
	}
	if len(out.Body) != 0 {
		var value any
		dec := json.NewDecoder(bytes.NewReader(out.Body))
		dec.UseNumber()
		if dec.Decode(&value) != nil {
			result["error"] = "面板回执结构未能核实"
		} else {
			if body, ok := value.(map[string]any); ok && call.Name == "getInstanceOperation" && out.HTTPStatus == http.StatusOK {
				if nested, ok := body["templatePreview"].(map[string]any); ok {
					in, _ := parsePanelArguments(call.Arguments)
					id, _ := body["id"].(string)
					instance, _ := body["instanceId"].(string)
					if id == in.PathParams["op"] && validPanelID(id) && validPanelID(instance) && body["action"] == "previewInstanceTemplateMaintenance" && body["status"] == "completed" {
						c.savePreview("previewInstanceTemplateMaintenance", nested, panelArguments{PathParams: map[string]string{"id": instance}, Body: map[string]any{"mode": "update"}}, redact)
					} else {
						delete(body, "templatePreview")
					}
				}
				result["body"] = scrubPanelValue(body, redact)
			} else if body, ok := value.(map[string]any); ok && out.HTTPStatus < 300 &&
				(call.Name == "previewInstanceDeletion" || call.Name == "previewMinecraftSaveActivation" ||
					call.Name == "previewDeleteInstanceTemplate") {
				in, _ := parsePanelArguments(call.Arguments)
				c.savePreview(call.Name, body, in, redact)
				result["body"] = body
			} else {
				result["body"] = scrubPanelValue(value, redact)
			}
		}
	} else if out.Text != "" {
		result["text"] = boundedText(redact(out.Text), 6000)
	}
	// MCP 输出页同时携带解码文本和代次／游标等结构化回执。
	var outputText string
	if out.HTTPStatus == http.StatusOK && result["body"] != nil && out.Text != "" {
		outputText = redact(out.Text)
		result["text"] = outputText
	}
	const maxResultBytes = 24 << 10
	if encoded := toolOutput(result); len(encoded) <= maxResultBytes {
		return encoded
	}
	if outputText != "" {
		// 超预算时保留最近回显；3000 个字符按 JSON 最坏转义占 18000 字节，为回执留出空间。
		text := []rune(outputText)
		if len(text) > 3000 {
			result["text"] = string(text[len(text)-3000:])
			result["textTruncated"] = true
			if encoded := toolOutput(result); len(encoded) <= maxResultBytes {
				return encoded
			}
		}
	}
	compact := map[string]any{"httpStatus": out.HTTPStatus, "truncated": true, "error": "回执过大，请使用较小的查询页或在面板核对；不要因此重发写操作"}
	if body, ok := result["body"].(map[string]any); ok {
		for _, key := range []string{"id", "requestId", "operationId", "instanceId", "nodeId", "status", "state", "phase"} {
			if v, ok := body[key].(string); ok && len(v) < 512 {
				compact[key] = v
			}
		}
	}
	return toolOutput(compact)
}

func receiptIdentifier(out PanelResult, redact func(string) string) string {
	var body map[string]json.RawMessage
	if out.Truncated || json.Unmarshal(out.Body, &body) != nil {
		return ""
	}
	for _, key := range []string{"operationId", "requestId", "id"} {
		var id string
		if json.Unmarshal(body[key], &id) == nil && validPanelID(id) && redact(id) == id {
			return id
		}
	}
	return ""
}
