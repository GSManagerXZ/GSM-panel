package assistant

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	ProtocolOpenAI    = "openai"
	ProtocolAnthropic = "anthropic"

	phaseValidate = "校验配置"
	phaseBuild    = "构建请求"
	phaseSend     = "发送请求"
	phaseRead     = "读取响应"
	phaseParse    = "解析响应"
	phaseUpstream = "上游响应"

	requestTimeout        = 60 * time.Second
	responseHeaderTimeout = 55 * time.Second
	maxResponseBytes      = 4 << 20
	maxRequestBytes       = 4 << 20
	maxInputBytes         = 2 << 20
	maxMessages           = 512
	maxTools              = 64
	maxToolCalls          = 64
	maxModelBytes         = 256
	maxURLBytes           = 4096
	maxAPIKeyBytes        = 16 << 10
	maxTextBytes          = 1 << 20
	maxArgumentsBytes     = 1 << 20
	maxToolNameBytes      = 128
	maxToolCallIDBytes    = 256
	maxDescriptionBytes   = 64 << 10
	anthropicVersion      = "2023-06-01"
	anthropicMaxTokens    = 4096
)

type Settings struct {
	Protocol   string
	RequestURL string
	Model      string
	APIKey     string
}

type Tool struct {
	Name        string
	Description string
	Schema      json.RawMessage
	Title       string
	Method      string
	Path        string
	Approval    bool
	BrowserOnly bool
}

type ToolCall struct {
	ID        string
	Name      string
	Arguments json.RawMessage
}

type Message struct {
	Role       string
	Text       string
	Calls      []ToolCall
	ToolCallID string
}

// Error 只携带阶段、HTTP 状态、可重试标记和固定说明，不包装可能含地址、密钥或上游正文的错误。
type Error struct {
	Phase      string
	Status     int
	Retryable  bool
	RetryAfter time.Duration
	Detail     string
}

func (e *Error) Error() string {
	status := "未收到 HTTP 响应"
	if e.Status != 0 {
		status = fmt.Sprintf("HTTP %d", e.Status)
	}
	retry := "否"
	if e.Retryable {
		retry = "是"
	}
	return fmt.Sprintf("模型请求失败：阶段=%s；状态=%s；可重试=%s；原因=%s", e.Phase, status, retry, e.Detail)
}

func providerError(phase, detail string, status int, retryable bool) *Error {
	return &Error{Phase: phase, Status: status, Retryable: retryable, Detail: detail}
}

func NormalizeSettings(in Settings) (Settings, error) {
	in.Protocol = strings.ToLower(strings.TrimSpace(in.Protocol))
	in.RequestURL = strings.TrimSpace(in.RequestURL)
	in.Model = strings.TrimSpace(in.Model)
	in.APIKey = strings.TrimSpace(in.APIKey)

	if in.Protocol != ProtocolOpenAI && in.Protocol != ProtocolAnthropic {
		return Settings{}, providerError(phaseValidate, "协议只支持 openai 或 anthropic", 0, false)
	}
	if in.Model == "" || len(in.Model) > maxModelBytes || hasControl(in.Model) {
		return Settings{}, providerError(phaseValidate, "模型名称不能为空、过长或包含控制字符", 0, false)
	}
	if len(in.APIKey) > maxAPIKeyBytes || hasControl(in.APIKey) {
		return Settings{}, providerError(phaseValidate, "API 密钥过长或包含控制字符", 0, false)
	}
	if detail := validateRequestURL(in.RequestURL); detail != "" {
		return Settings{}, providerError(phaseValidate, detail, 0, false)
	}
	return in, nil
}

func validateRequestURL(raw string) string {
	if raw == "" || len(raw) > maxURLBytes {
		return "请求地址不能为空或超过长度限制"
	}
	if strings.ContainsFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return "请求地址包含空白或控制字符"
	}
	if strings.ContainsAny(raw, "?#") {
		return "请求地址不能包含查询参数或片段"
	}
	u, err := url.Parse(raw)
	if err != nil || !u.IsAbs() || u.Opaque != "" {
		return "请求地址必须是完整的绝对 URL"
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "请求地址只支持 HTTPS"
	}
	if u.User != nil {
		return "请求地址不能包含用户名或密码"
	}
	if u.Host == "" || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") {
		return "请求地址的主机名或端口无效"
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return "请求地址的端口无效"
		}
	}
	host := u.Hostname()
	if strings.Contains(host, "%") {
		return "请求地址不能包含 IPv6 区域标识"
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !isPublicIP(ip) {
			return "请求地址只支持公网 IP"
		}
	} else if !validHostname(host) {
		return "请求地址的主机名无效；国际化域名请使用 ASCII/Punycode 形式"
	}
	return ""
}

func validHostname(host string) bool {
	if host == "" || len(host) > 253 || strings.HasSuffix(host, ".") {
		return false
	}
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
	netip.MustParsePrefix("5f00::/16"),
	netip.MustParsePrefix("fec0::/10"),
}

var publicIPv6 = netip.MustParsePrefix("2000::/3")

func isPublicIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	if addr.Is6() && !publicIPv6.Contains(addr) {
		return false
	}
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsUnspecified() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

var (
	errBlockedAddress = errors.New("上游地址不在允许的公网范围")
	errNoAddress      = errors.New("上游域名没有可用地址")
)

type publicDialer struct {
	lookup func(context.Context, string) ([]netip.Addr, error)
	dial   func(context.Context, string, string) (net.Conn, error)
}

func newPublicDialer() *publicDialer {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	return &publicDialer{
		lookup: func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		},
		dial: dialer.DialContext,
	}
}

// DialContext 只拨号经过校验的字面 IP；tls 仍由 Transport 使用 URL 中的原域名校验。
func (d *publicDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if d == nil || d.lookup == nil || d.dial == nil {
		return nil, errors.New("上游拨号器未配置")
	}
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, errors.New("上游连接协议无效")
	}
	host, port, err := net.SplitHostPort(address)
	if err != nil || host == "" || port == "" {
		return nil, errors.New("上游连接地址格式无效")
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return nil, errors.New("上游连接端口无效")
	}

	var ips []netip.Addr
	if literal, err := netip.ParseAddr(host); err == nil {
		ips = []netip.Addr{literal}
	} else {
		ips, err = d.lookup(ctx, host)
		if err != nil {
			return nil, fmt.Errorf("解析上游域名失败：%w", err)
		}
		if len(ips) == 0 {
			return nil, errNoAddress
		}
	}
	for _, ip := range ips {
		if !isPublicIP(ip) {
			return nil, errBlockedAddress
		}
	}

	var lastErr error
	for _, ip := range ips {
		ip = ip.Unmap()
		if (network == "tcp4" && !ip.Is4()) || (network == "tcp6" && !ip.Is6()) {
			continue
		}
		conn, err := d.dial(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			break
		}
	}
	if lastErr == nil {
		return nil, errNoAddress
	}
	return nil, fmt.Errorf("连接已校验的上游地址失败：%w", lastErr)
}

func newSecureTransport() *http.Transport {
	dialer := newPublicDialer()
	return &http.Transport{
		Proxy:                  nil,
		DialContext:            dialer.DialContext,
		ForceAttemptHTTP2:      true,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout:    10 * time.Second,
		ResponseHeaderTimeout:  responseHeaderTimeout,
		MaxResponseHeaderBytes: 64 << 10,
		ExpectContinueTimeout:  time.Second,
		IdleConnTimeout:        30 * time.Second,
		MaxIdleConns:           8,
		MaxIdleConnsPerHost:    4,
		MaxConnsPerHost:        8,
		DisableCompression:     true,
	}
}

type Provider struct {
	transport http.RoundTripper
}

func NewProvider() *Provider {
	return &Provider{transport: newSecureTransport()}
}

func (p *Provider) Complete(ctx context.Context, cfg Settings, system string, messages []Message, tools []Tool) (Message, error) {
	cfg, err := NormalizeSettings(cfg)
	if err != nil {
		return Message{}, err
	}
	if err := validateConversation(system, messages, tools); err != nil {
		return Message{}, err
	}
	var (
		body     []byte
		buildErr *Error
	)
	switch cfg.Protocol {
	case ProtocolOpenAI:
		body, buildErr = buildOpenAIRequest(cfg.Model, system, messages, tools)
	case ProtocolAnthropic:
		body, buildErr = buildAnthropicRequest(cfg.Model, system, messages, tools)
	}
	if buildErr != nil {
		return Message{}, buildErr
	}
	if p == nil || p.transport == nil {
		return Message{}, providerError(phaseSend, "模型上游客户端未初始化", 0, false)
	}
	if ctx == nil {
		return Message{}, providerError(phaseBuild, "请求上下文为空", 0, false)
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.RequestURL, bytes.NewReader(body))
	if err != nil {
		return Message{}, providerError(phaseBuild, "无法构建模型上游请求", 0, false)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if cfg.Protocol == ProtocolOpenAI {
		if cfg.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
		}
	} else {
		req.Header.Set("anthropic-version", anthropicVersion)
		if cfg.APIKey != "" {
			req.Header.Set("x-api-key", cfg.APIKey)
		}
	}

	client := &http.Client{
		Transport: p.transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return Message{}, classifyRequestError(ctx, err)
	}
	if resp.Body != nil {
		defer resp.Body.Close()
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		failure := statusError(resp.StatusCode)
		if resp.StatusCode == http.StatusBadRequest && resp.Body != nil {
			failure.Detail = upstreamBadRequestDetail(resp.Body, failure.Detail)
		}
		if failure.Retryable {
			failure.RetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
		}
		return Message{}, failure
	}
	if resp.ContentLength > maxResponseBytes {
		return Message{}, providerError(phaseRead, "上游响应体超过大小限制", resp.StatusCode, false)
	}
	if resp.Body == nil {
		return Message{}, providerError(phaseRead, "上游响应体为空", resp.StatusCode, false)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Message{}, classifyReadError(ctx, resp.StatusCode)
	}
	if len(data) > maxResponseBytes {
		return Message{}, providerError(phaseRead, "上游响应体超过大小限制", resp.StatusCode, false)
	}
	var (
		message  Message
		parseErr *Error
	)
	switch cfg.Protocol {
	case ProtocolOpenAI:
		message, parseErr = parseOpenAIResponse(data, resp.StatusCode)
	default:
		message, parseErr = parseAnthropicResponse(data, resp.StatusCode)
	}
	if parseErr != nil {
		return Message{}, parseErr
	}
	return message, nil
}

func classifyRequestError(ctx context.Context, err error) *Error {
	switch {
	case errors.Is(err, errBlockedAddress):
		return providerError(phaseSend, "上游地址不属于公网范围，已拒绝连接", 0, false)
	case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded):
		return providerError(phaseSend, "等待上游响应超时", 0, true)
	case errors.Is(ctx.Err(), context.Canceled), errors.Is(err, context.Canceled):
		return providerError(phaseSend, "请求已取消", 0, false)
	case isTLSError(err):
		return providerError(phaseSend, "上游 TLS 证书或握手校验失败", 0, false)
	default:
		return providerError(phaseSend, "连接或发送上游请求失败", 0, true)
	}
}

func isTLSError(err error) bool {
	var verifyErr *tls.CertificateVerificationError
	var hostErr x509.HostnameError
	var authorityErr x509.UnknownAuthorityError
	var invalidErr x509.CertificateInvalidError
	var rootsErr x509.SystemRootsError
	return errors.As(err, &verifyErr) || errors.As(err, &hostErr) || errors.As(err, &authorityErr) ||
		errors.As(err, &invalidErr) || errors.As(err, &rootsErr)
}

func classifyReadError(ctx context.Context, status int) *Error {
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return providerError(phaseRead, "读取上游响应超时", status, true)
	case errors.Is(ctx.Err(), context.Canceled):
		return providerError(phaseRead, "读取上游响应时请求已取消", status, false)
	default:
		return providerError(phaseRead, "读取上游响应失败", status, true)
	}
}

func statusError(code int) *Error {
	detail := "上游返回非成功状态"
	switch {
	case code == http.StatusBadRequest:
		detail = "上游拒绝请求，请检查模型与接口协议是否支持工具调用；新对话仍失败时请查供应商日志"
	case code == 401 || code == 403:
		detail = "上游拒绝认证，请检查密钥与访问权限"
	case code == 404:
		detail = "上游接口不存在，请检查完整请求地址与协议"
	case code == 408:
		detail = "上游等待请求超时"
	case code == 409:
		detail = "上游报告请求冲突"
	case code == 413:
		detail = "上游拒绝过大的请求"
	case code == 429:
		detail = "上游限流或额度不足"
	case code >= 300 && code < 400:
		detail = "上游返回重定向，已拒绝跟随"
	case code >= 500:
		detail = "上游服务暂时不可用"
	}
	retryable := code == 408 || code == 425 || code == 429 ||
		(code >= 500 && code != 501 && code != 505)
	return providerError(phaseUpstream, detail, code, retryable)
}

func upstreamBadRequestDetail(r io.Reader, fallback string) string {
	// 仅识别稳定错误码，不展示供应商正文，其中可能带请求内容或凭据。
	var body struct {
		Error struct{ Code string }
	}
	if json.NewDecoder(io.LimitReader(r, 8<<10)).Decode(&body) != nil {
		return fallback
	}
	switch body.Error.Code {
	case "context_length_exceeded", "context_window_exceeded":
		return "对话超过所选模型的上下文上限；请新建对话或选择上下文更大的模型，已提交操作按原编号核对"
	case "invalid_tool_calls", "invalid_tool_arguments", "tool_use_not_supported":
		return "上游不接受本次工具调用格式；请核对接口协议并选择支持工具调用的模型，已提交操作不要重复发起"
	case "model_not_found", "unsupported_model":
		return "上游不支持当前模型名称，请核对模型名称、访问权限和请求地址"
	}
	return fallback
}

func parseRetryAfter(value string, now time.Time) time.Duration {
	if seconds, err := strconv.ParseUint(value, 10, 31); err == nil {
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil {
		return max(0, at.Sub(now))
	}
	return 0
}

func hasControl(s string) bool {
	return strings.ContainsFunc(s, unicode.IsControl)
}

func validIdentifier(s string, max int) bool {
	if s == "" || len(s) > max {
		return false
	}
	return !strings.ContainsFunc(s, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	})
}

func validJSONObject(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) != 0 && trimmed[0] == '{' && json.Valid(trimmed)
}

func validateConversation(system string, messages []Message, tools []Tool) *Error {
	total := len(system)
	if total > maxInputBytes {
		return providerError(phaseBuild, "对话输入超过大小限制", 0, false)
	}
	if len(messages) == 0 {
		return providerError(phaseBuild, "至少需要一条对话消息", 0, false)
	}
	if len(messages) > maxMessages {
		return providerError(phaseBuild, "对话消息数量超过限制", 0, false)
	}
	if len(tools) > maxTools {
		return providerError(phaseBuild, "工具数量超过限制", 0, false)
	}

	toolNames := make(map[string]struct{}, len(tools))
	for i := range tools {
		tool := &tools[i]
		if !validIdentifier(tool.Name, maxToolNameBytes) {
			return providerError(phaseBuild, "工具名称不能为空、过长或包含空白/控制字符", 0, false)
		}
		if _, exists := toolNames[tool.Name]; exists {
			return providerError(phaseBuild, "工具名称不能重复", 0, false)
		}
		toolNames[tool.Name] = struct{}{}
		if len(tool.Description) > maxDescriptionBytes {
			return providerError(phaseBuild, "工具说明超过大小限制", 0, false)
		}
		if len(tool.Schema) > maxArgumentsBytes || !validJSONObject(tool.Schema) {
			return providerError(phaseBuild, "工具 schema 必须是大小受限的 JSON 对象", 0, false)
		}
		total += len(tool.Name) + len(tool.Description) + len(tool.Schema)
		if total > maxInputBytes {
			return providerError(phaseBuild, "对话输入超过大小限制", 0, false)
		}
	}

	callIDs := make(map[string]struct{})
	for i := range messages {
		msg := &messages[i]
		if len(msg.Text) > maxTextBytes {
			return providerError(phaseBuild, "消息文本超过大小限制", 0, false)
		}
		total += len(msg.Text)
		switch msg.Role {
		case "user":
			if len(msg.Calls) != 0 || msg.ToolCallID != "" {
				return providerError(phaseBuild, "用户消息不能携带工具调用或工具调用编号", 0, false)
			}
		case "assistant":
			if msg.ToolCallID != "" {
				return providerError(phaseBuild, "助手消息不能携带工具调用编号", 0, false)
			}
			if msg.Text == "" && len(msg.Calls) == 0 {
				return providerError(phaseBuild, "助手消息必须包含文本或工具调用", 0, false)
			}
			if len(msg.Calls) > maxToolCalls {
				return providerError(phaseBuild, "单条消息的工具调用数量超过限制", 0, false)
			}
			for j := range msg.Calls {
				call := &msg.Calls[j]
				if !validIdentifier(call.ID, maxToolCallIDBytes) {
					return providerError(phaseBuild, "工具调用编号不能为空、过长或包含空白/控制字符", 0, false)
				}
				if _, exists := callIDs[call.ID]; exists {
					return providerError(phaseBuild, "对话中的工具调用编号不能重复", 0, false)
				}
				callIDs[call.ID] = struct{}{}
				if !validIdentifier(call.Name, maxToolNameBytes) {
					return providerError(phaseBuild, "工具调用名称不能为空、过长或包含空白/控制字符", 0, false)
				}
				if len(call.Arguments) > maxArgumentsBytes {
					return providerError(phaseBuild, "工具调用参数超过大小限制", 0, false)
				}
				total += len(call.ID) + len(call.Name) + len(call.Arguments)
			}
		case "tool":
			if len(msg.Calls) != 0 {
				return providerError(phaseBuild, "工具结果消息不能携带工具调用", 0, false)
			}
			if !validIdentifier(msg.ToolCallID, maxToolCallIDBytes) {
				return providerError(phaseBuild, "工具结果缺少有效调用编号", 0, false)
			}
			total += len(msg.ToolCallID)
		default:
			return providerError(phaseBuild, "消息角色只支持 user、assistant 或 tool", 0, false)
		}
		if total > maxInputBytes {
			return providerError(phaseBuild, "对话输入超过大小限制", 0, false)
		}
	}
	return nil
}

func marshalProviderRequest(value any) ([]byte, *Error) {
	body, err := json.Marshal(value)
	if err != nil {
		return nil, providerError(phaseBuild, "无法编码模型上游请求体", 0, false)
	}
	if len(body) > maxRequestBytes {
		return nil, providerError(phaseBuild, "模型上游请求体超过大小限制", 0, false)
	}
	return body, nil
}

type openAIToolFunction struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type openAITool struct {
	Type     string             `json:"type"`
	Function openAIToolFunction `json:"function"`
}

type openAICallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type openAICall struct {
	ID       string             `json:"id"`
	Type     string             `json:"type"`
	Function openAICallFunction `json:"function"`
}

type openAIMessage struct {
	Role       string       `json:"role"`
	Content    *string      `json:"content,omitempty"`
	ToolCalls  []openAICall `json:"tool_calls,omitempty"`
	ToolCallID string       `json:"tool_call_id,omitempty"`
}

type openAIRequest struct {
	Model    string          `json:"model"`
	Stream   bool            `json:"stream"`
	Messages []openAIMessage `json:"messages"`
	Tools    []openAITool    `json:"tools,omitempty"`
}

func stringPointer(s string) *string {
	return &s
}

func buildOpenAIRequest(model, system string, messages []Message, tools []Tool) ([]byte, *Error) {
	wire := openAIRequest{
		Model:    model,
		Stream:   false,
		Messages: make([]openAIMessage, 0, len(messages)+1),
	}
	if system != "" {
		wire.Messages = append(wire.Messages, openAIMessage{Role: "system", Content: stringPointer(system)})
	}
	for i := range messages {
		msg := &messages[i]
		switch msg.Role {
		case "user":
			wire.Messages = append(wire.Messages, openAIMessage{Role: "user", Content: stringPointer(msg.Text)})
		case "assistant":
			item := openAIMessage{Role: "assistant"}
			if msg.Text != "" {
				item.Content = stringPointer(msg.Text)
			}
			for _, call := range msg.Calls {
				arguments := string(call.Arguments)
				// 调用层写入的 null 表示参数已丢弃，不把这个内部占位符发给上游。
				if arguments == "null" {
					arguments = `{}`
				}
				item.ToolCalls = append(item.ToolCalls, openAICall{
					ID:   call.ID,
					Type: "function",
					Function: openAICallFunction{
						Name:      call.Name,
						Arguments: arguments,
					},
				})
			}
			wire.Messages = append(wire.Messages, item)
		case "tool":
			wire.Messages = append(wire.Messages, openAIMessage{
				Role: "tool", Content: stringPointer(msg.Text), ToolCallID: msg.ToolCallID,
			})
		}
	}
	for _, tool := range tools {
		wire.Tools = append(wire.Tools, openAITool{
			Type: "function",
			Function: openAIToolFunction{
				Name: tool.Name, Description: tool.Description, Parameters: tool.Schema,
			},
		})
	}
	return marshalProviderRequest(wire)
}

func parseOpenAIResponse(data []byte, status int) (Message, *Error) {
	var response struct {
		Choices []struct {
			Message struct {
				Role      string  `json:"role"`
				Content   *string `json:"content"`
				ToolCalls []struct {
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string  `json:"name"`
						Arguments *string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return Message{}, providerError(phaseParse, "上游响应不是有效的 OpenAI Chat Completions JSON", status, false)
	}
	if len(response.Choices) != 1 {
		return Message{}, providerError(phaseParse, "上游响应必须恰好包含一个 choice", status, false)
	}
	message := response.Choices[0].Message
	if message.Role != "assistant" {
		return Message{}, providerError(phaseParse, "上游响应的消息角色不是 assistant", status, false)
	}
	if len(message.ToolCalls) > maxToolCalls {
		return Message{}, providerError(phaseParse, "上游响应的工具调用数量超过限制", status, false)
	}
	text := ""
	if message.Content != nil {
		if len(*message.Content) > maxTextBytes {
			return Message{}, providerError(phaseParse, "上游响应的文本超过大小限制", status, false)
		}
		text = *message.Content
	}
	calls := make([]ToolCall, 0, len(message.ToolCalls))
	seen := make(map[string]struct{}, len(message.ToolCalls))
	for _, call := range message.ToolCalls {
		if call.Type != "function" {
			return Message{}, providerError(phaseParse, "上游响应包含不支持的调用类型", status, false)
		}
		if call.Function.Arguments == nil {
			return Message{}, providerError(phaseParse, "上游响应的工具调用缺少 arguments", status, false)
		}
		raw := json.RawMessage(*call.Function.Arguments)
		if err := appendResponseCall(&calls, seen, call.ID, call.Function.Name, raw); err != nil {
			err.Status = status
			return Message{}, err
		}
	}
	if text == "" && len(calls) == 0 {
		return Message{}, providerError(phaseParse, "上游响应没有可用的助手文本或工具调用", status, false)
	}
	return Message{Role: "assistant", Text: text, Calls: calls}, nil
}

type anthropicBlock struct {
	Type      string          `json:"type"`
	Text      *string         `json:"text,omitempty"`
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	ToolUseID string          `json:"tool_use_id,omitempty"`
	Content   *string         `json:"content,omitempty"`
}

type anthropicMessage struct {
	Role    string           `json:"role"`
	Content []anthropicBlock `json:"content"`
}

type anthropicTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
}

type anthropicRequest struct {
	Model     string             `json:"model"`
	MaxTokens int                `json:"max_tokens"`
	System    string             `json:"system,omitempty"`
	Messages  []anthropicMessage `json:"messages"`
	Tools     []anthropicTool    `json:"tools,omitempty"`
	Stream    bool               `json:"stream"`
}

func buildAnthropicRequest(model, system string, messages []Message, tools []Tool) ([]byte, *Error) {
	wire := anthropicRequest{
		Model: model, MaxTokens: anthropicMaxTokens, System: system, Stream: false,
		Messages: make([]anthropicMessage, 0, len(messages)),
	}
	appendUser := func(block anthropicBlock) {
		n := len(wire.Messages)
		if n > 0 && wire.Messages[n-1].Role == "user" {
			wire.Messages[n-1].Content = append(wire.Messages[n-1].Content, block)
			return
		}
		wire.Messages = append(wire.Messages, anthropicMessage{Role: "user", Content: []anthropicBlock{block}})
	}
	for i := range messages {
		msg := &messages[i]
		switch msg.Role {
		case "user":
			appendUser(anthropicBlock{Type: "text", Text: stringPointer(msg.Text)})
		case "tool":
			appendUser(anthropicBlock{
				Type: "tool_result", ToolUseID: msg.ToolCallID, Content: stringPointer(msg.Text),
			})
		case "assistant":
			blocks := make([]anthropicBlock, 0, len(msg.Calls)+1)
			if msg.Text != "" {
				blocks = append(blocks, anthropicBlock{Type: "text", Text: stringPointer(msg.Text)})
			}
			for _, call := range msg.Calls {
				input := call.Arguments
				// 坏参数已由调用层拒绝；Anthropic 只接受对象，回放时用空对象保持调用链可继续。
				if !validJSONObject(input) {
					input = json.RawMessage(`{}`)
				}
				blocks = append(blocks, anthropicBlock{
					Type: "tool_use", ID: call.ID, Name: call.Name, Input: append(json.RawMessage(nil), input...),
				})
			}
			wire.Messages = append(wire.Messages, anthropicMessage{Role: "assistant", Content: blocks})
		}
	}
	for _, tool := range tools {
		wire.Tools = append(wire.Tools, anthropicTool{
			Name: tool.Name, Description: tool.Description, InputSchema: tool.Schema,
		})
	}
	return marshalProviderRequest(wire)
}

func parseAnthropicResponse(data []byte, status int) (Message, *Error) {
	var response struct {
		Role    string            `json:"role"`
		Content []json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return Message{}, providerError(phaseParse, "上游响应不是有效的 Anthropic Messages JSON", status, false)
	}
	if response.Role != "assistant" {
		return Message{}, providerError(phaseParse, "上游响应的消息角色不是 assistant", status, false)
	}
	var texts []string
	textBytes := 0
	calls := make([]ToolCall, 0)
	seen := make(map[string]struct{})
	for _, raw := range response.Content {
		var header struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &header); err != nil || header.Type == "" {
			return Message{}, providerError(phaseParse, "上游响应的内容块格式无效", status, false)
		}
		switch header.Type {
		case "text":
			var block struct {
				Text *string `json:"text"`
			}
			if err := json.Unmarshal(raw, &block); err != nil || block.Text == nil {
				return Message{}, providerError(phaseParse, "上游响应的文本块格式无效", status, false)
			}
			if len(*block.Text) > maxTextBytes-textBytes {
				return Message{}, providerError(phaseParse, "上游响应的文本超过大小限制", status, false)
			}
			texts = append(texts, *block.Text)
			textBytes += len(*block.Text)
		case "tool_use":
			var block struct {
				ID    string          `json:"id"`
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			}
			if err := json.Unmarshal(raw, &block); err != nil {
				return Message{}, providerError(phaseParse, "上游响应的工具调用块格式无效", status, false)
			}
			if len(block.Input) > maxArgumentsBytes || !validJSONObject(block.Input) {
				return Message{}, providerError(phaseParse, "上游响应的工具调用 input 必须是 JSON 对象", status, false)
			}
			if err := appendResponseCall(&calls, seen, block.ID, block.Name, append(json.RawMessage(nil), block.Input...)); err != nil {
				err.Status = status
				return Message{}, err
			}
		default:
			// 不启用流式、thinking 或服务器工具等块，忽略其内容。
		}
	}
	if textBytes == 0 && len(calls) == 0 {
		return Message{}, providerError(phaseParse, "上游响应没有可用的助手文本或工具调用", status, false)
	}
	return Message{Role: "assistant", Text: strings.Join(texts, ""), Calls: calls}, nil
}

func appendResponseCall(calls *[]ToolCall, seen map[string]struct{}, id, name string, arguments json.RawMessage) *Error {
	if len(*calls) >= maxToolCalls {
		return providerError(phaseParse, "上游响应的工具调用数量超过限制", 0, false)
	}
	if !validIdentifier(id, maxToolCallIDBytes) {
		return providerError(phaseParse, "上游响应的工具调用编号为空、重复、过长或包含空白/控制字符", 0, false)
	}
	if _, exists := seen[id]; exists {
		return providerError(phaseParse, "上游响应的工具调用编号重复", 0, false)
	}
	if !validIdentifier(name, maxToolNameBytes) {
		return providerError(phaseParse, "上游响应的工具名称为空、过长或包含空白/控制字符", 0, false)
	}
	if len(arguments) > maxArgumentsBytes {
		return providerError(phaseParse, "上游响应的工具参数超过大小限制", 0, false)
	}
	seen[id] = struct{}{}
	*calls = append(*calls, ToolCall{ID: id, Name: name, Arguments: append(json.RawMessage(nil), arguments...)})
	return nil
}
