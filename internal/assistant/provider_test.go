package assistant

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	providerTestOpenAIURL    = "https://models.example.test/tenant/custom/chat"
	providerTestAnthropicURL = "https://models.example.test/tenant/custom/messages"
	providerTestModel        = "provider-test-model"
	providerTestKey          = "provider-test-key-NOT-REAL"
	providerTestSecretBody   = "provider-response-body-SECRET"
	providerTestPromptSecret = "user-prompt-SECRET"
)

var providerTestSchema = json.RawMessage(
	`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`,
)

var providerPublicIPs = []string{
	"8.8.8.8",
	"1.1.1.1",
	"93.184.216.34",
	"2606:4700:4700::1111",
	"2001:4860:4860::8888",
	"2a00:1450:4001:81b::200e",
	"::ffff:8.8.8.8",
	"::ffff:1.1.1.1",
}

var providerBlockedIPs = []string{
	"127.0.0.1",
	"127.255.255.254",
	"10.0.0.1",
	"172.16.0.1",
	"172.31.255.255",
	"192.168.1.1",
	"100.64.0.1",
	"100.127.255.254",
	"169.254.169.254",
	"169.254.1.1",
	"0.0.0.0",
	"0.1.2.3",
	"224.0.0.1",
	"240.0.0.1",
	"255.255.255.255",
	"192.0.0.1",
	"192.0.2.1",
	"192.88.99.1",
	"198.18.0.1",
	"198.51.100.1",
	"203.0.113.1",
	"::",
	"::1",
	"::7f00:1",
	"fc00::1",
	"fd00:ec2::254",
	"fe00::1",
	"fe7f::1",
	"fe80::1",
	"fec0::1",
	"ff02::1",
	"100::1",
	"64:ff9b::a9fe:a9fe",
	"64:ff9b:1::a9fe:a9fe",
	"2001::1",
	"2001:2::1",
	"2001:db8::1",
	"2002::1",
	"3fff::1",
	"5f00::1",
	"::ffff:127.0.0.1",
	"::ffff:10.0.0.1",
	"::ffff:169.254.169.254",
	"::ffff:100.64.0.1",
	"::ffff:192.168.1.1",
	"::ffff:0:808:808",
}

type providerRoundTripFunc func(*http.Request) (*http.Response, error)

func (f providerRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func providerTestConfig(protocol string) Settings {
	requestURL := providerTestAnthropicURL
	if protocol == ProtocolOpenAI {
		requestURL = providerTestOpenAIURL
	}
	return Settings{
		Protocol:   protocol,
		RequestURL: requestURL,
		Model:      providerTestModel,
		APIKey:     providerTestKey,
	}
}

func providerTestResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode:    status,
		Status:        fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:        make(http.Header),
		Body:          io.NopCloser(strings.NewReader(body)),
		ContentLength: int64(len(body)),
	}
}

func providerTestSimpleResponse(protocol string) string {
	if protocol == ProtocolOpenAI {
		return `{"choices":[{"message":{"role":"assistant","content":"完成"}}]}`
	}
	return `{"role":"assistant","content":[{"type":"text","text":"完成"}]}`
}

func providerTestConversation() (string, []Message, []Tool) {
	return "系统提示：只做测试。",
		[]Message{
			{Role: "user", Text: "查看两个实例。"},
			{
				Role: "assistant",
				Text: "我先查询。",
				Calls: []ToolCall{
					{ID: "call_1", Name: "get_instance", Arguments: json.RawMessage(`{"id":"server-1"}`)},
					{ID: "call_2", Name: "get_instance", Arguments: json.RawMessage(`{"id": "server-2"}`)},
				},
			},
			{Role: "tool", Text: "实例一结果", ToolCallID: "call_1"},
			{Role: "tool", Text: "实例二结果", ToolCallID: "call_2"},
		},
		[]Tool{{
			Name:        "get_instance",
			Description: "读取实例状态",
			Schema:      providerTestSchema,
		}}
}

func providerTestAssertJSONEqual(t *testing.T, got, want []byte) {
	t.Helper()
	var gotValue, wantValue any
	if err := json.Unmarshal(got, &gotValue); err != nil {
		t.Fatalf("实际 JSON 无法解析：%v", err)
	}
	if err := json.Unmarshal(want, &wantValue); err != nil {
		t.Fatalf("预期 JSON 无法解析：%v", err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Fatalf("JSON 不一致：got=%s want=%s", got, want)
	}
}

func providerTestRequireError(t *testing.T, err error) *Error {
	t.Helper()
	if err == nil {
		t.Fatal("预期返回错误，实际成功")
	}
	var providerErr *Error
	if !errors.As(err, &providerErr) {
		t.Fatalf("预期 *assistant.Error，实际 %T: %v", err, err)
	}
	return providerErr
}

func providerTestAssertNoLeak(t *testing.T, err error, forbidden ...string) {
	t.Helper()
	if err == nil {
		t.Fatal("预期返回错误，实际成功")
	}
	text := err.Error()
	for _, value := range forbidden {
		if value != "" && strings.Contains(text, value) {
			t.Fatalf("错误信息泄露内部值 %q：%s", value, text)
		}
	}
}

func TestProviderNormalizeSettings(t *testing.T) {
	t.Run("规范化有效配置", func(t *testing.T) {
		tests := []struct {
			name string
			in   Settings
			want Settings
		}{
			{
				name: "OpenAI 与完整自定义路径",
				in:   Settings{" OpenAI ", " https://models.example.test/tenant/chat ", " model-a ", " api-key "},
				want: Settings{ProtocolOpenAI, "https://models.example.test/tenant/chat", "model-a", "api-key"},
			},
			{
				name: "Anthropic 允许空密钥",
				in:   Settings{"anthropic", "https://models.example.test:8443/tenant/messages", "model-b", "   "},
				want: Settings{ProtocolAnthropic, "https://models.example.test:8443/tenant/messages", "model-b", ""},
			},
			{
				name: "公网 IPv4 字面地址",
				in:   Settings{"openai", "https://8.8.8.8/v1/chat", "model-c", "key"},
				want: Settings{ProtocolOpenAI, "https://8.8.8.8/v1/chat", "model-c", "key"},
			},
			{
				name: "公网 IPv6 字面地址",
				in:   Settings{"openai", "https://[2606:4700:4700::1111]/v1/chat", "model-d", ""},
				want: Settings{ProtocolOpenAI, "https://[2606:4700:4700::1111]/v1/chat", "model-d", ""},
			},
			{
				name: "含百分号编码路径",
				in:   Settings{"anthropic", "https://models.example.test/custom%2Fmodels", "claude-test", "key"},
				want: Settings{ProtocolAnthropic, "https://models.example.test/custom%2Fmodels", "claude-test", "key"},
			},
		}
		for _, tt := range tests {
			t.Run(tt.name, func(t *testing.T) {
				got, err := NormalizeSettings(tt.in)
				if err != nil {
					t.Fatalf("NormalizeSettings() error = %v", err)
				}
				if got != tt.want {
					t.Fatalf("NormalizeSettings() = %+v, want %+v", got, tt.want)
				}
			})
		}
	})

	longURL := "https://models.example.test/" + strings.Repeat("a", maxURLBytes)
	tests := []struct {
		name string
		in   Settings
	}{
		{"协议为空", Settings{"", "https://models.example.test/v1", "model", "key"}},
		{"不支持的协议", Settings{"gemini", "https://models.example.test/v1", "model", "key"}},
		{"模型为空", Settings{"openai", "https://models.example.test/v1", "  ", "key"}},
		{"模型含控制字符", Settings{"openai", "https://models.example.test/v1", "bad\nmodel", "key"}},
		{"模型过长", Settings{"openai", "https://models.example.test/v1", strings.Repeat("m", maxModelBytes+1), "key"}},
		{"密钥含控制字符", Settings{"openai", "https://models.example.test/v1", "model", "bad\nkey"}},
		{"密钥过长", Settings{"openai", "https://models.example.test/v1", "model", strings.Repeat("k", maxAPIKeyBytes+1)}},
		{"空地址", Settings{"openai", "", "model", "key"}},
		{"相对地址", Settings{"openai", "/v1/chat", "model", "key"}},
		{"HTTP 明文", Settings{"openai", "http://models.example.test/v1", "model", "key"}},
		{"FTP 协议", Settings{"openai", "ftp://models.example.test/v1", "model", "key"}},
		{"不透明 URL", Settings{"openai", "https:models.example.test/v1", "model", "key"}},
		{"含用户名和密码", Settings{"openai", "https://user:pass@models.example.test/v1", "model", "key"}},
		{"只含用户名", Settings{"openai", "https://user@models.example.test/v1", "model", "key"}},
		{"含查询参数", Settings{"openai", "https://models.example.test/v1?x=1", "model", "key"}},
		{"强制空查询符", Settings{"openai", "https://models.example.test/v1?", "model", "key"}},
		{"含片段", Settings{"openai", "https://models.example.test/v1#part", "model", "key"}},
		{"强制空片段符", Settings{"openai", "https://models.example.test/v1#", "model", "key"}},
		{"缺少主机名", Settings{"openai", "https:///v1", "model", "key"}},
		{"空端口", Settings{"openai", "https://models.example.test:/v1", "model", "key"}},
		{"零端口", Settings{"openai", "https://models.example.test:0/v1", "model", "key"}},
		{"过大端口", Settings{"openai", "https://models.example.test:65536/v1", "model", "key"}},
		{"地址含空白", Settings{"openai", "https://models.example.test/a b", "model", "key"}},
		{"地址过长", Settings{"openai", longURL, "model", "key"}},
		{"localhost 主机名", Settings{"openai", "https://localhost/v1", "model", "key"}},
		{"localhost 子域", Settings{"openai", "https://api.localhost/v1", "model", "key"}},
		{"回环 IPv4 字面地址", Settings{"openai", "https://127.0.0.1/v1", "model", "key"}},
		{"私网 IPv4 字面地址", Settings{"openai", "https://10.0.0.1/v1", "model", "key"}},
		{"CGNAT 字面地址", Settings{"openai", "https://100.64.0.1/v1", "model", "key"}},
		{"元数据字面地址", Settings{"openai", "https://169.254.169.254/latest", "model", "key"}},
		{"文档网段字面地址", Settings{"openai", "https://203.0.113.5/v1", "model", "key"}},
		{"回环 IPv6 字面地址", Settings{"openai", "https://[::1]/v1", "model", "key"}},
		{"ULA IPv6 字面地址", Settings{"openai", "https://[fd00:ec2::254]/v1", "model", "key"}},
		{"链路本地 IPv6 字面地址", Settings{"openai", "https://[fe80::1]/v1", "model", "key"}},
		{"文档 IPv6 字面地址", Settings{"openai", "https://[2001:db8::1]/v1", "model", "key"}},
		{"主机名标签非法", Settings{"openai", "https://-bad.example.test/v1", "model", "key"}},
		{"主机名非 ASCII", Settings{"openai", "https://例子.example.test/v1", "model", "key"}},
		{"主机名尾点", Settings{"openai", "https://models.example.test./v1", "model", "key"}},
		{"IPv6 区域标识", Settings{"openai", "https://[fe80::1%25eth0]/v1", "model", "key"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := NormalizeSettings(tt.in)
			if err == nil {
				t.Fatalf("NormalizeSettings() 意外成功：%+v", got)
			}
			if got != (Settings{}) {
				t.Fatalf("校验失败时不应返回部分配置：%+v", got)
			}
			providerErr := providerTestRequireError(t, err)
			if providerErr.Phase != phaseValidate || providerErr.Status != 0 || providerErr.Retryable {
				t.Fatalf("配置错误分类不正确：%+v", providerErr)
			}
			providerTestAssertNoLeak(t, err, tt.in.APIKey, tt.in.Model, tt.in.RequestURL)
		})
	}
}

func TestProviderPublicIPPolicy(t *testing.T) {
	for _, value := range providerPublicIPs {
		if !isPublicIP(netip.MustParseAddr(value)) {
			t.Errorf("公网地址被错误拒绝：%s", value)
		}
	}
	for _, value := range providerBlockedIPs {
		if isPublicIP(netip.MustParseAddr(value)) {
			t.Errorf("非公网地址未被拒绝：%s", value)
		}
	}
	if isPublicIP(netip.Addr{}) {
		t.Error("无效地址不应通过公网校验")
	}
	if isPublicIP(netip.MustParseAddr("2606:4700:4700::1111%eth0")) {
		t.Error("带区域标识的地址不应通过公网校验")
	}
}

func TestProviderDialerChecksEveryResolvedIP(t *testing.T) {
	errDialStop := errors.New("测试拨号在此停止")
	public4 := netip.MustParseAddr("8.8.8.8")
	public6 := netip.MustParseAddr("2606:4700:4700::1111")

	t.Run("公网多地址逐个拨号且只拨字面 IP", func(t *testing.T) {
		var lookupHosts, dialed []string
		d := &publicDialer{
			lookup: func(_ context.Context, host string) ([]netip.Addr, error) {
				lookupHosts = append(lookupHosts, host)
				return []netip.Addr{public4, public6}, nil
			},
			dial: func(_ context.Context, _ string, address string) (net.Conn, error) {
				dialed = append(dialed, address)
				return nil, errDialStop
			},
		}
		_, err := d.DialContext(context.Background(), "tcp", "models.example.test:443")
		if !errors.Is(err, errDialStop) || errors.Is(err, errBlockedAddress) {
			t.Fatalf("应尝试已校验的公网地址并返回拨号失败，实际：%v", err)
		}
		if !reflect.DeepEqual(lookupHosts, []string{"models.example.test"}) {
			t.Fatalf("DNS 查询目标错误：%v", lookupHosts)
		}
		wantDialed := []string{"8.8.8.8:443", "[2606:4700:4700::1111]:443"}
		if !reflect.DeepEqual(dialed, wantDialed) {
			t.Fatalf("实际拨号目标 = %v, want %v", dialed, wantDialed)
		}
	})

	t.Run("IPv4 映射 IPv6 解除映射后拨号", func(t *testing.T) {
		var dialed []string
		d := &publicDialer{
			lookup: func(context.Context, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("::ffff:8.8.8.8")}, nil
			},
			dial: func(_ context.Context, _ string, address string) (net.Conn, error) {
				dialed = append(dialed, address)
				return nil, errDialStop
			},
		}
		_, _ = d.DialContext(context.Background(), "tcp", "models.example.test:443")
		if !reflect.DeepEqual(dialed, []string{"8.8.8.8:443"}) {
			t.Fatalf("映射地址未按 IPv4 拨号：%v", dialed)
		}
	})

	t.Run("任一解析结果非公网则整域拒绝", func(t *testing.T) {
		for _, value := range providerBlockedIPs {
			t.Run(value, func(t *testing.T) {
				dialed := false
				d := &publicDialer{
					lookup: func(context.Context, string) ([]netip.Addr, error) {
						return []netip.Addr{public4, netip.MustParseAddr(value)}, nil
					},
					dial: func(context.Context, string, string) (net.Conn, error) {
						dialed = true
						return nil, errDialStop
					},
				}
				_, err := d.DialContext(context.Background(), "tcp", "models.example.test:443")
				if !errors.Is(err, errBlockedAddress) {
					t.Fatalf("混合解析结果应被拒绝：%v", err)
				}
				if dialed {
					t.Fatal("校验失败前不应发起任何连接")
				}
			})
		}
	})

	t.Run("字面 IP 不经 DNS 且同样校验", func(t *testing.T) {
		lookupCalled, dialed := false, false
		d := &publicDialer{
			lookup: func(context.Context, string) ([]netip.Addr, error) {
				lookupCalled = true
				return nil, errors.New("不应查询 DNS")
			},
			dial: func(_ context.Context, _ string, address string) (net.Conn, error) {
				dialed = true
				if address != "8.8.8.8:8443" {
					t.Errorf("拨号目标错误：%s", address)
				}
				return nil, errDialStop
			},
		}
		_, _ = d.DialContext(context.Background(), "tcp", "8.8.8.8:8443")
		if lookupCalled || !dialed {
			t.Fatalf("公网字面 IP lookup=%v dialed=%v", lookupCalled, dialed)
		}
		dialed = false
		d.dial = func(context.Context, string, string) (net.Conn, error) {
			dialed = true
			return nil, errDialStop
		}
		if _, err := d.DialContext(context.Background(), "tcp", "169.254.169.254:443"); !errors.Is(err, errBlockedAddress) {
			t.Fatalf("元数据字面 IP 应被拒绝：%v", err)
		}
		if dialed {
			t.Fatal("被拒绝的字面 IP 不应发起连接")
		}
	})

	t.Run("DNS 失败或空结果不拨号", func(t *testing.T) {
		dialed := false
		d := &publicDialer{
			lookup: func(context.Context, string) ([]netip.Addr, error) {
				return nil, errors.New("DNS 测试失败")
			},
			dial: func(context.Context, string, string) (net.Conn, error) {
				dialed = true
				return nil, errDialStop
			},
		}
		if _, err := d.DialContext(context.Background(), "tcp", "models.example.test:443"); err == nil || errors.Is(err, errBlockedAddress) {
			t.Fatalf("DNS 失败应原样归为解析失败：%v", err)
		}
		d.lookup = func(context.Context, string) ([]netip.Addr, error) { return nil, nil }
		if _, err := d.DialContext(context.Background(), "tcp", "models.example.test:443"); !errors.Is(err, errNoAddress) {
			t.Fatalf("空解析结果应报无地址：%v", err)
		}
		if dialed {
			t.Fatal("没有已校验地址时不应拨号")
		}
	})

	t.Run("首个公网地址失败后回退到下一个已校验地址", func(t *testing.T) {
		clientConn, serverConn := net.Pipe()
		defer clientConn.Close()
		defer serverConn.Close()
		var dialed []string
		d := &publicDialer{
			lookup: func(context.Context, string) ([]netip.Addr, error) {
				return []netip.Addr{public4, public6}, nil
			},
			dial: func(_ context.Context, _ string, address string) (net.Conn, error) {
				dialed = append(dialed, address)
				if len(dialed) == 1 {
					return nil, errDialStop
				}
				return clientConn, nil
			},
		}
		conn, err := d.DialContext(context.Background(), "tcp", "models.example.test:8443")
		if err != nil || conn != clientConn {
			t.Fatalf("未回退到第二个公网地址：conn=%v err=%v", conn, err)
		}
		if len(dialed) != 2 || dialed[1] != "[2606:4700:4700::1111]:8443" {
			t.Fatalf("回退拨号目标不正确：%v", dialed)
		}
	})

	t.Run("非法网络、地址与端口不解析不拨号", func(t *testing.T) {
		called := false
		d := &publicDialer{
			lookup: func(context.Context, string) ([]netip.Addr, error) {
				called = true
				return []netip.Addr{public4}, nil
			},
			dial: func(context.Context, string, string) (net.Conn, error) {
				called = true
				return nil, errDialStop
			},
		}
		for _, tc := range []struct{ network, address string }{
			{"udp", "models.example.test:443"},
			{"tcp", "models.example.test"},
			{"tcp", "models.example.test:0"},
			{"tcp", "models.example.test:65536"},
		} {
			if _, err := d.DialContext(context.Background(), tc.network, tc.address); err == nil {
				t.Fatalf("非法拨号参数应对失败：%+v", tc)
			}
		}
		if called {
			t.Fatal("非法拨号参数不应触发解析或连接")
		}
	})
}

func TestProviderSecureTransportConfiguration(t *testing.T) {
	p := NewProvider()
	tr, ok := p.transport.(*http.Transport)
	if !ok {
		t.Fatalf("NewProvider 默认应使用 *http.Transport，实际 %T", p.transport)
	}
	if tr.Proxy != nil {
		t.Fatal("上游 Transport 不应使用环境或任何代理")
	}
	if tr.DialContext == nil || tr.DialTLSContext != nil || tr.DialTLS != nil {
		t.Fatal("应只通过 DialContext 校验并拨号 IP，TLS 交给 Transport 使用原主机名")
	}
	if tr.TLSClientConfig == nil || tr.TLSClientConfig.InsecureSkipVerify ||
		tr.TLSClientConfig.ServerName != "" || tr.TLSClientConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("TLS 配置不安全：%+v", tr.TLSClientConfig)
	}
	if !tr.DisableCompression || tr.TLSHandshakeTimeout <= 0 || tr.ResponseHeaderTimeout <= 0 ||
		tr.ResponseHeaderTimeout > requestTimeout || tr.MaxResponseHeaderBytes <= 0 ||
		tr.MaxConnsPerHost <= 0 || tr.MaxIdleConnsPerHost <= 0 {
		t.Fatalf("资源限制未配置：%+v", tr)
	}
}

func TestProviderOpenAIRequestAndResponse(t *testing.T) {
	cfg := providerTestConfig(ProtocolOpenAI)
	system, messages, tools := providerTestConversation()
	p := NewProvider()
	requestCount := 0
	p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		requestCount++
		if req.Method != http.MethodPost {
			t.Errorf("OpenAI 请求方法 = %s，应为 POST", req.Method)
		}
		if req.URL.String() != cfg.RequestURL {
			t.Errorf("OpenAI 未使用完整用户地址：got=%s want=%s", req.URL.String(), cfg.RequestURL)
		}
		if req.URL.RawQuery != "" || req.URL.Fragment != "" {
			t.Errorf("OpenAI 请求不应新增查询或片段：%s", req.URL.String())
		}
		if req.Header.Get("Authorization") != "Bearer "+providerTestKey {
			t.Errorf("OpenAI Authorization 错误：%q", req.Header.Get("Authorization"))
		}
		if req.Header.Get("x-api-key") != "" || req.Header.Get("anthropic-version") != "" {
			t.Error("OpenAI 请求不应携带 Anthropic 头")
		}
		if req.Header.Get("Proxy-Authorization") != "" {
			t.Error("上游请求不应携带代理凭据")
		}
		if req.Header.Get("Content-Type") != "application/json" || req.Header.Get("Accept") != "application/json" {
			t.Errorf("OpenAI 内容类型或 Accept 错误：%v", req.Header)
		}
		requestBody, err := io.ReadAll(req.Body)
		if err != nil {
			t.Errorf("读取 OpenAI 测试请求体失败：%v", err)
			return nil, err
		}
		var wire struct {
			Model    string `json:"model"`
			Stream   *bool  `json:"stream"`
			Messages []struct {
				Role       string  `json:"role"`
				Content    *string `json:"content"`
				ToolCallID string  `json:"tool_call_id"`
				ToolCalls  []struct {
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"messages"`
			Tools []struct {
				Type     string `json:"type"`
				Function struct {
					Name        string          `json:"name"`
					Description string          `json:"description"`
					Parameters  json.RawMessage `json:"parameters"`
				} `json:"function"`
			} `json:"tools"`
		}
		if err := json.Unmarshal(requestBody, &wire); err != nil {
			t.Errorf("OpenAI 请求体不是有效 JSON：%v body=%s", err, requestBody)
			return providerTestResponse(http.StatusBadRequest, ""), nil
		}
		if wire.Model != providerTestModel || wire.Stream == nil || *wire.Stream {
			t.Errorf("OpenAI 模型或非流式标记错误：model=%q stream=%v", wire.Model, wire.Stream)
		}
		if len(wire.Messages) != 5 {
			t.Fatalf("OpenAI messages 数量 = %d，want 5", len(wire.Messages))
		}
		if wire.Messages[0].Role != "system" || wire.Messages[0].Content == nil || *wire.Messages[0].Content != system {
			t.Errorf("OpenAI system 消息错误：%+v", wire.Messages[0])
		}
		if wire.Messages[1].Role != "user" || wire.Messages[1].Content == nil || *wire.Messages[1].Content != messages[0].Text {
			t.Errorf("OpenAI user 消息错误：%+v", wire.Messages[1])
		}
		assistant := wire.Messages[2]
		if assistant.Role != "assistant" || assistant.Content == nil || *assistant.Content != messages[1].Text {
			t.Errorf("OpenAI assistant 文本错误：%+v", assistant)
		}
		if len(assistant.ToolCalls) != 2 {
			t.Fatalf("OpenAI assistant tool_calls 数量 = %d，want 2", len(assistant.ToolCalls))
		}
		for i, wantCall := range messages[1].Calls {
			gotCall := assistant.ToolCalls[i]
			if gotCall.ID != wantCall.ID || gotCall.Type != "function" || gotCall.Function.Name != wantCall.Name ||
				gotCall.Function.Arguments != string(wantCall.Arguments) {
				t.Errorf("OpenAI tool_call[%d] 错误：%+v", i, gotCall)
			}
		}
		for i := 0; i < 2; i++ {
			gotTool := wire.Messages[3+i]
			wantTool := messages[2+i]
			if gotTool.Role != "tool" || gotTool.Content == nil || *gotTool.Content != wantTool.Text ||
				gotTool.ToolCallID != wantTool.ToolCallID || len(gotTool.ToolCalls) != 0 {
				t.Errorf("OpenAI tool 消息[%d] 错误：%+v", i, gotTool)
			}
		}
		if len(wire.Tools) != 1 || wire.Tools[0].Type != "function" ||
			wire.Tools[0].Function.Name != tools[0].Name || wire.Tools[0].Function.Description != tools[0].Description {
			t.Errorf("OpenAI tools 错误：%+v", wire.Tools)
		} else {
			providerTestAssertJSONEqual(t, wire.Tools[0].Function.Parameters, tools[0].Schema)
		}
		return providerTestResponse(http.StatusOK, `{
			"id":"chatcmpl-test",
			"object":"chat.completion",
			"choices":[{
				"index":0,
				"message":{
					"role":"assistant",
					"content":"需要继续查询",
					"reasoning_content":"不应返回的推理",
					"tool_calls":[
						{"id":"call_next_1","type":"function","function":{"name":"get_instance","arguments":"{\"id\":\"server-3\"}"}},
						{"id":"call_next_2","type":"function","function":{"name":"get_instance","arguments":"{\"id\":"}}
					]
				},
				"finish_reason":"tool_calls"
			}]
		}`), nil
	})

	got, err := p.Complete(context.Background(), cfg, system, messages, tools)
	if err != nil {
		t.Fatalf("Complete() error = %v", err)
	}
	if requestCount != 1 {
		t.Fatalf("OpenAI 请求次数 = %d，want 1", requestCount)
	}
	if got.Role != "assistant" || got.Text != "需要继续查询" || got.ToolCallID != "" || len(got.Calls) != 2 {
		t.Fatalf("OpenAI 响应解码错误：%+v", got)
	}
	if got.Calls[0].ID != "call_next_1" || got.Calls[0].Name != "get_instance" ||
		string(got.Calls[0].Arguments) != `{"id":"server-3"}` {
		t.Errorf("OpenAI 首个返回调用错误：%+v", got.Calls[0])
	}
	if got.Calls[1].ID != "call_next_2" || got.Calls[1].Name != "get_instance" ||
		string(got.Calls[1].Arguments) != `{"id":` {
		t.Errorf("坏 arguments 未按原始字节保留：%+v raw=%q", got.Calls[1], string(got.Calls[1].Arguments))
	}
	if strings.Contains(got.Text, "不应返回的推理") {
		t.Error("OpenAI 专有 reasoning 字段不应返回")
	}
}

func TestProviderOpenAIReplayUsesObjectForSkippedToolArguments(t *testing.T) {
	calls := []ToolCall{
		{ID: "first", Name: "listNodes", Arguments: json.RawMessage(`{"query":{}}`)},
		{ID: "skipped", Name: "getSteamDeploymentCatalog", Arguments: json.RawMessage(`null`)},
	}
	data, err := buildOpenAIRequest("test", "", []Message{
		{Role: "user", Text: "查询"},
		{Role: "assistant", Calls: calls},
		{Role: "tool", ToolCallID: "first", Text: `{"nodes":[]}`},
		{Role: "tool", ToolCallID: "skipped", Text: `{"error":"未执行"}`},
	}, nil)
	var wire openAIRequest
	if err != nil || json.Unmarshal(data, &wire) != nil || len(wire.Messages) != 4 {
		t.Fatal(wire, err)
	}
	if got := wire.Messages[1].ToolCalls; len(got) != 2 || got[0].Function.Arguments != `{"query":{}}` ||
		got[1].Function.Arguments != `{}` || got[1].ID != wire.Messages[3].ToolCallID || string(calls[1].Arguments) != `null` {
		t.Fatal("应在回放时只修正占位参数，保留调用标识、结果和原业务参数", got)
	}
}

func TestProviderAnthropicRequestAndResponse(t *testing.T) {
	cfg := providerTestConfig(ProtocolAnthropic)
	system, messages, tools := providerTestConversation()
	p := NewProvider()
	requestCount := 0
	p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		requestCount++
		if req.Method != http.MethodPost {
			t.Errorf("Anthropic 请求方法 = %s，应为 POST", req.Method)
		}
		if req.URL.String() != cfg.RequestURL {
			t.Errorf("Anthropic 未使用完整用户地址：got=%s want=%s", req.URL.String(), cfg.RequestURL)
		}
		if req.Header.Get("x-api-key") != providerTestKey {
			t.Errorf("Anthropic x-api-key 错误：%q", req.Header.Get("x-api-key"))
		}
		if req.Header.Get("anthropic-version") != anthropicVersion {
			t.Errorf("Anthropic 版本头错误：%q", req.Header.Get("anthropic-version"))
		}
		if req.Header.Get("Authorization") != "" || req.Header.Get("Proxy-Authorization") != "" {
			t.Errorf("Anthropic 请求不应携带 Bearer 或代理凭据：%v", req.Header)
		}
		if req.Header.Get("Content-Type") != "application/json" || req.Header.Get("Accept") != "application/json" {
			t.Errorf("Anthropic 内容类型或 Accept 错误：%v", req.Header)
		}
		requestBody, err := io.ReadAll(req.Body)
		if err != nil {
			t.Errorf("读取 Anthropic 测试请求体失败：%v", err)
			return nil, err
		}
		var wire struct {
			Model     string `json:"model"`
			MaxTokens int    `json:"max_tokens"`
			System    string `json:"system"`
			Stream    *bool  `json:"stream"`
			Messages  []struct {
				Role    string `json:"role"`
				Content []struct {
					Type      string          `json:"type"`
					Text      *string         `json:"text"`
					ID        string          `json:"id"`
					Name      string          `json:"name"`
					Input     json.RawMessage `json:"input"`
					ToolUseID string          `json:"tool_use_id"`
					Content   *string         `json:"content"`
				} `json:"content"`
			} `json:"messages"`
			Tools []struct {
				Name        string          `json:"name"`
				Description string          `json:"description"`
				InputSchema json.RawMessage `json:"input_schema"`
			} `json:"tools"`
		}
		if err := json.Unmarshal(requestBody, &wire); err != nil {
			t.Errorf("Anthropic 请求体不是有效 JSON：%v body=%s", err, requestBody)
			return providerTestResponse(http.StatusBadRequest, ""), nil
		}
		if wire.Model != providerTestModel || wire.MaxTokens != anthropicMaxTokens || wire.Stream == nil ||
			*wire.Stream || wire.System != system {
			t.Errorf("Anthropic 顶层请求字段错误：%+v", wire)
		}
		if len(wire.Messages) != 3 {
			t.Fatalf("Anthropic messages 数量 = %d，want 3（连续工具结果必须合并）body=%s", len(wire.Messages), requestBody)
		}
		first := wire.Messages[0]
		if first.Role != "user" || len(first.Content) != 1 || first.Content[0].Type != "text" ||
			first.Content[0].Text == nil || *first.Content[0].Text != messages[0].Text {
			t.Errorf("Anthropic 首条 user 错误：%+v", first)
		}
		assistant := wire.Messages[1]
		if assistant.Role != "assistant" || len(assistant.Content) != 3 {
			t.Fatalf("Anthropic assistant 块错误：%+v", assistant)
		}
		if assistant.Content[0].Type != "text" || assistant.Content[0].Text == nil ||
			*assistant.Content[0].Text != messages[1].Text {
			t.Errorf("Anthropic assistant 文本块错误：%+v", assistant.Content[0])
		}
		for i, wantCall := range messages[1].Calls {
			block := assistant.Content[i+1]
			if block.Type != "tool_use" || block.ID != wantCall.ID || block.Name != wantCall.Name {
				t.Errorf("Anthropic tool_use[%d] 标识错误：%+v", i, block)
			}
			providerTestAssertJSONEqual(t, block.Input, wantCall.Arguments)
		}
		last := wire.Messages[2]
		if last.Role != "user" || len(last.Content) != 2 {
			t.Fatalf("连续工具结果应位于同一 user 消息的两个块：%+v", last)
		}
		for i, wantTool := range messages[2:] {
			block := last.Content[i]
			if block.Type != "tool_result" || block.ToolUseID != wantTool.ToolCallID ||
				block.Content == nil || *block.Content != wantTool.Text {
				t.Errorf("Anthropic tool_result[%d] 错误：%+v", i, block)
			}
		}
		if len(wire.Tools) != 1 || wire.Tools[0].Name != tools[0].Name ||
			wire.Tools[0].Description != tools[0].Description {
			t.Errorf("Anthropic tools 错误：%+v", wire.Tools)
		} else {
			providerTestAssertJSONEqual(t, wire.Tools[0].InputSchema, tools[0].Schema)
		}
		return providerTestResponse(http.StatusOK, `{
			"id":"msg_test",
			"type":"message",
			"role":"assistant",
			"content":[
				{"type":"thinking","thinking":"不应返回的推理","signature":"sig"},
				{"type":"redacted_thinking","data":"也不应返回"},
				{"type":"text","text":"先查实例。"},
				{"type":"tool_use","id":"toolu_1","name":"get_instance","input":{"id":"server-1"}},
				{"type":"server_tool_use","id":"srv_1","name":"get_instance","input":{"id":"服务器内部工具"}},
				{"type":"text","text":"然后再确认。"},
				{"type":"tool_use","id":"toolu_2","name":"get_instance","input":{"id":"server-2","nested":{"x":[1,2]}}}
			],
			"stop_reason":"tool_use"
		}`), nil
	})

	got, err := p.Complete(context.Background(), cfg, system, messages, tools)
	if err != nil {
		t.Fatalf("Complete() error = %v", err)
	}
	if requestCount != 1 {
		t.Fatalf("Anthropic 请求次数 = %d，want 1", requestCount)
	}
	if got.Role != "assistant" || got.Text != "先查实例。然后再确认。" || got.ToolCallID != "" || len(got.Calls) != 2 {
		t.Fatalf("Anthropic 响应解码错误：%+v", got)
	}
	if got.Calls[0].ID != "toolu_1" || got.Calls[0].Name != "get_instance" {
		t.Errorf("Anthropic 首个调用错误：%+v", got.Calls[0])
	}
	providerTestAssertJSONEqual(t, got.Calls[0].Arguments, []byte(`{"id":"server-1"}`))
	if got.Calls[1].ID != "toolu_2" || got.Calls[1].Name != "get_instance" {
		t.Errorf("Anthropic 第二个调用错误：%+v", got.Calls[1])
	}
	providerTestAssertJSONEqual(t, got.Calls[1].Arguments, []byte(`{"id":"server-2","nested":{"x":[1,2]}}`))
	if strings.Contains(got.Text, "不应返回") || strings.Contains(got.Text, "服务器内部工具") {
		t.Error("Anthropic 未启用块的内容不应泄露到 Message")
	}
}

func TestProviderOptionalKeyOmitsCredentialHeaders(t *testing.T) {
	for _, protocol := range []string{ProtocolOpenAI, ProtocolAnthropic} {
		t.Run(protocol, func(t *testing.T) {
			cfg := providerTestConfig(protocol)
			cfg.APIKey = ""
			p := NewProvider()
			p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.Header.Get("Authorization") != "" || req.Header.Get("x-api-key") != "" {
					t.Errorf("空密钥不应发送认证头：%v", req.Header)
				}
				if protocol == ProtocolAnthropic && req.Header.Get("anthropic-version") != anthropicVersion {
					t.Errorf("Anthropic 空密钥仍应携带版本头：%v", req.Header)
				}
				return providerTestResponse(http.StatusOK, providerTestSimpleResponse(protocol)), nil
			})
			got, err := p.Complete(context.Background(), cfg, "", []Message{{Role: "user", Text: "你好"}}, nil)
			if err != nil || got.Role != "assistant" || got.Text != "完成" {
				t.Fatalf("空密钥请求结果错误：got=%+v err=%v", got, err)
			}
		})
	}
}

func TestProviderOpenAIResponseValidation(t *testing.T) {
	call := func(id, name, arguments string) map[string]any {
		return map[string]any{
			"id": id, "type": "function",
			"function": map[string]any{"name": name, "arguments": arguments},
		}
	}
	bodyWithCalls := func(calls []any) string {
		data, err := json.Marshal(map[string]any{
			"choices": []any{map[string]any{
				"message": map[string]any{"role": "assistant", "tool_calls": calls},
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	manyCalls := make([]any, 0, maxToolCalls+1)
	for i := 0; i <= maxToolCalls; i++ {
		manyCalls = append(manyCalls, call("call_"+strconv.Itoa(i), "get_instance", "{}"))
	}
	textTooLong, err := json.Marshal(map[string]any{
		"choices": []any{map[string]any{
			"message": map[string]any{"role": "assistant", "content": strings.Repeat("x", maxTextBytes+1)},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name string
		body string
	}{
		{"无效 JSON", `{"choices":[{"provider-response-body-SECRET":`},
		{"没有 choice", `{"choices":[]}`},
		{"多个 choice", `{"choices":[{"message":{"role":"assistant","content":"a"}},{"message":{"role":"assistant","content":"b"}}]}`},
		{"角色不是 assistant", `{"choices":[{"message":{"role":"user","content":"a"}}]}`},
		{"空响应", `{"choices":[{"message":{"role":"assistant","content":null}}]}`},
		{"文本类型错误", `{"choices":[{"message":{"role":"assistant","content":123}}]}`},
		{"调用类型不支持", bodyWithCalls([]any{map[string]any{
			"id": "c1", "type": "custom",
			"function": map[string]any{"name": "get_instance", "arguments": "{}"},
		}})},
		{"缺少 arguments", bodyWithCalls([]any{map[string]any{
			"id": "c1", "type": "function",
			"function": map[string]any{"name": "get_instance"},
		}})},
		{"调用 ID 重复", bodyWithCalls([]any{
			call("dup", "get_instance", "{}"), call("dup", "get_instance", "{}"),
		})},
		{"调用 ID 为空", bodyWithCalls([]any{call("", "get_instance", "{}")})},
		{"调用 ID 过长", bodyWithCalls([]any{call(strings.Repeat("i", maxToolCallIDBytes+1), "get_instance", "{}")})},
		{"工具名过长", bodyWithCalls([]any{call("c1", strings.Repeat("n", maxToolNameBytes+1), "{}")})},
		{"调用数量过多", bodyWithCalls(manyCalls)},
		{"响应文本过长", string(textTooLong)},
		{"响应参数过长", bodyWithCalls([]any{call("c1", "get_instance", strings.Repeat("x", maxArgumentsBytes+1))})},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := parseOpenAIResponse([]byte(tt.body), http.StatusOK)
			if err == nil {
				t.Fatal("无效 OpenAI 响应应被拒绝")
			}
			if err.Phase != phaseParse || err.Status != http.StatusOK || err.Retryable {
				t.Fatalf("OpenAI 解析错误分类不正确：%+v", err)
			}
			providerTestAssertNoLeak(t, err, providerTestSecretBody)
		})
	}
}

func TestProviderAnthropicResponseValidation(t *testing.T) {
	bodyWithBlocks := func(blocks []any) string {
		data, err := json.Marshal(map[string]any{"role": "assistant", "content": blocks})
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	textBlock := func(text string) map[string]any {
		return map[string]any{"type": "text", "text": text}
	}
	toolBlock := func(id, name string, input any) map[string]any {
		return map[string]any{"type": "tool_use", "id": id, "name": name, "input": input}
	}
	manyBlocks := make([]any, 0, maxToolCalls+1)
	for i := 0; i <= maxToolCalls; i++ {
		manyBlocks = append(manyBlocks, toolBlock("toolu_"+strconv.Itoa(i), "get_instance", map[string]any{}))
	}
	longTextParts := maxTextBytes/2 + 1
	textTooLong := bodyWithBlocks([]any{
		textBlock(strings.Repeat("x", longTextParts)),
		textBlock(strings.Repeat("y", longTextParts)),
	})
	tests := []struct {
		name string
		body string
	}{
		{"无效 JSON", `{"role":"assistant","content":[{"provider-response-body-SECRET":`},
		{"角色不是 assistant", `{"role":"user","content":[{"type":"text","text":"a"}]}`},
		{"content 不是数组", `{"role":"assistant","content":{"type":"text","text":"a"}}`},
		{"内容块不是对象", bodyWithBlocks([]any{"text"})},
		{"内容块缺少类型", bodyWithBlocks([]any{map[string]any{"text": "a"}})},
		{"没有任何可用块", `{"role":"assistant","content":[]}`},
		{"忽略未启用块后为空", bodyWithBlocks([]any{
			map[string]any{"type": "thinking", "thinking": "只有推理", "text": "不能当作文本"},
			map[string]any{"type": "redacted_thinking", "data": "密文"},
			map[string]any{"type": "server_tool_use", "id": "srv", "name": "x", "input": map[string]any{}},
		})},
		{"文本块缺少 text", bodyWithBlocks([]any{map[string]any{"type": "text"}})},
		{"文本块类型错误", `{"role":"assistant","content":[{"type":"text","text":123}]}`},
		{"tool_use 缺少 input", bodyWithBlocks([]any{map[string]any{
			"type": "tool_use", "id": "toolu_1", "name": "get_instance",
		}})},
		{"tool_use input 不是对象", bodyWithBlocks([]any{toolBlock("toolu_1", "get_instance", []any{})})},
		{"tool_use input 为 null", bodyWithBlocks([]any{toolBlock("toolu_1", "get_instance", nil)})},
		{"tool_use ID 为空", bodyWithBlocks([]any{toolBlock("", "get_instance", map[string]any{})})},
		{"tool_use ID 重复", bodyWithBlocks([]any{
			toolBlock("toolu_dup", "get_instance", map[string]any{}),
			toolBlock("toolu_dup", "get_instance", map[string]any{}),
		})},
		{"tool_use ID 过长", bodyWithBlocks([]any{toolBlock(strings.Repeat("i", maxToolCallIDBytes+1), "get_instance", map[string]any{})})},
		{"工具名过长", bodyWithBlocks([]any{toolBlock("toolu_1", strings.Repeat("n", maxToolNameBytes+1), map[string]any{})})},
		{"调用数量过多", bodyWithBlocks(manyBlocks)},
		{"响应文本合计过长", textTooLong},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := parseAnthropicResponse([]byte(tt.body), http.StatusOK)
			if err == nil {
				t.Fatal("无效 Anthropic 响应应被拒绝")
			}
			if err.Phase != phaseParse || err.Status != http.StatusOK || err.Retryable {
				t.Fatalf("Anthropic 解析错误分类不正确：%+v", err)
			}
			providerTestAssertNoLeak(t, err, providerTestSecretBody)
		})
	}
}

func TestProviderUpstreamErrorsAreSanitizedAndClassified(t *testing.T) {
	cfg := Settings{
		Protocol:   ProtocolOpenAI,
		RequestURL: "https://secret-host.example.test/secret-path",
		Model:      providerTestModel,
		APIKey:     providerTestKey,
	}
	messages := []Message{{Role: "user", Text: providerTestPromptSecret}}
	forbidden := []string{
		"secret-host.example.test", "/secret-path", providerTestKey,
		providerTestPromptSecret, providerTestSecretBody, "127.0.0.1", "https://",
	}

	t.Run("状态码且不跟随重定向、不读入错误正文", func(t *testing.T) {
		for _, code := range []int{302, 307, 400, 401, 403, 404, 408, 409, 413, 418, 425, 429, 500, 501, 502, 503, 504, 505, 529} {
			t.Run(strconv.Itoa(code), func(t *testing.T) {
				p := NewProvider()
				requestCount := 0
				p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
					requestCount++
					resp := providerTestResponse(code, providerTestSecretBody)
					resp.Header.Set("Location", "https://127.0.0.1/internal?token="+providerTestKey)
					return resp, nil
				})
				_, err := p.Complete(context.Background(), cfg, "", messages, nil)
				providerErr := providerTestRequireError(t, err)
				wantRetry := code == 408 || code == 425 || code == 429 ||
					(code >= 500 && code != 501 && code != 505)
				if providerErr.Phase != phaseUpstream || providerErr.Status != code || providerErr.Retryable != wantRetry {
					t.Fatalf("上游状态错误分类不正确：%+v wantRetry=%v", providerErr, wantRetry)
				}
				if requestCount != 1 {
					t.Fatalf("状态 %d 的请求次数 = %d，重定向或重试不应自动发生", code, requestCount)
				}
				text := err.Error()
				if !strings.Contains(text, "阶段="+phaseUpstream) ||
					!strings.Contains(text, "状态=HTTP "+strconv.Itoa(code)) ||
					!strings.Contains(text, "可重试=") {
					t.Fatalf("错误未报告阶段、状态与重试信息：%s", text)
				}
				providerTestAssertNoLeak(t, err, forbidden...)
			})
		}
	})

	t.Run("Anthropic 429 同样脱敏", func(t *testing.T) {
		anthropicCfg := cfg
		anthropicCfg.Protocol = ProtocolAnthropic
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return providerTestResponse(http.StatusTooManyRequests, providerTestSecretBody), nil
		})
		_, err := p.Complete(context.Background(), anthropicCfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Status != http.StatusTooManyRequests || !providerErr.Retryable || providerErr.Phase != phaseUpstream {
			t.Fatalf("Anthropic 429 分类错误：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("通用传输错误不反射底层错误", func(t *testing.T) {
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, &url.Error{
				Op: "Post", URL: req.URL.String(),
				Err: fmt.Errorf("dial=%s key=%s body=%s", req.URL.Host, providerTestKey, providerTestSecretBody),
			}
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseSend || providerErr.Status != 0 || !providerErr.Retryable {
			t.Fatalf("传输错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("非成功状态不读取正文但关闭响应体", func(t *testing.T) {
		body := &providerTestTrackingBody{
			Reader: strings.NewReader(providerTestSecretBody),
			onRead: func() { t.Error("错误状态正文不应被读取") },
		}
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusForbidden, Status: "403 Forbidden", Header: make(http.Header),
				ContentLength: -1, Body: body,
			}, nil
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Status != http.StatusForbidden || providerErr.Retryable {
			t.Fatalf("错误状态分类不正确：%+v", providerErr)
		}
		if !body.closed {
			t.Fatal("非成功状态的响应体未关闭")
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("HTTP 400 只报告已知错误分类，不显示供应商正文", func(t *testing.T) {
		for code, want := range map[string]string{
			"context_length_exceeded": "上下文上限",
			"invalid_tool_calls":      "工具调用格式",
			providerTestSecretBody:    "上游拒绝请求",
		} {
			p := NewProvider()
			p.transport = providerRoundTripFunc(func(*http.Request) (*http.Response, error) {
				return providerTestResponse(http.StatusBadRequest, fmt.Sprintf(`{"error":{"code":%q,"message":%q}}`, code, providerTestSecretBody)), nil
			})
			_, err := p.Complete(context.Background(), cfg, "", messages, nil)
			e := providerTestRequireError(t, err)
			if e.Status != http.StatusBadRequest || e.Retryable || !strings.Contains(e.Detail, want) {
				t.Fatal(e)
			}
			providerTestAssertNoLeak(t, err, forbidden...)
		}
	})

	t.Run("公网地址策略错误不重试", func(t *testing.T) {
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, &url.Error{Op: "Post", URL: req.URL.String(), Err: errBlockedAddress}
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseSend || providerErr.Status != 0 || providerErr.Retryable ||
			!strings.Contains(providerErr.Detail, "公网") {
			t.Fatalf("地址策略错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("TLS 校验错误不重试", func(t *testing.T) {
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, &url.Error{
				Op: "Post", URL: req.URL.String(),
				Err: &tls.CertificateVerificationError{Err: errors.New("certificate secret " + providerTestKey)},
			}
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseSend || providerErr.Status != 0 || providerErr.Retryable ||
			!strings.Contains(providerErr.Detail, "TLS") {
			t.Fatalf("TLS 错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("主动取消不重试", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, req.Context().Err()
		})
		_, err := p.Complete(ctx, cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseSend || providerErr.Status != 0 || providerErr.Retryable ||
			!strings.Contains(providerErr.Detail, "取消") {
			t.Fatalf("取消错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("超时可重试但未自动重发", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
		defer cancel()
		p := NewProvider()
		requestCount := 0
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			requestCount++
			<-req.Context().Done()
			return nil, req.Context().Err()
		})
		start := time.Now()
		_, err := p.Complete(ctx, cfg, "", messages, nil)
		if time.Since(start) > time.Second {
			t.Fatal("超时限制未及时生效")
		}
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseSend || providerErr.Status != 0 || !providerErr.Retryable ||
			!strings.Contains(providerErr.Detail, "超时") {
			t.Fatalf("超时错误分类不正确：%+v", providerErr)
		}
		if requestCount != 1 {
			t.Fatalf("超时后请求次数 = %d，不应自动重发", requestCount)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("响应读取错误脱敏", func(t *testing.T) {
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK, Status: "200 OK", Header: make(http.Header),
				ContentLength: -1,
				Body:          &providerTestFailingBody{err: errors.New("read failed " + providerTestSecretBody)},
			}, nil
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseRead || providerErr.Status != http.StatusOK || !providerErr.Retryable {
			t.Fatalf("响应读取错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("Content-Length 超限时不读取正文", func(t *testing.T) {
		p := NewProvider()
		readBody := false
		body := &providerTestTrackingBody{
			Reader: strings.NewReader(providerTestSecretBody),
			onRead: func() { readBody = true },
		}
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK, Status: "200 OK", Header: make(http.Header),
				ContentLength: maxResponseBytes + 1, Body: body,
			}, nil
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseRead || providerErr.Status != http.StatusOK || providerErr.Retryable {
			t.Fatalf("Content-Length 超限错误分类不正确：%+v", providerErr)
		}
		if readBody {
			t.Fatal("Content-Length 已超限时不应读取正文")
		}
		if !body.closed {
			t.Fatal("超限响应体未关闭")
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("未知长度响应流最多读取上限加一字节", func(t *testing.T) {
		p := NewProvider()
		body := strings.Repeat(" ", maxResponseBytes+1)
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			resp := providerTestResponse(http.StatusOK, body)
			resp.ContentLength = -1
			return resp, nil
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseRead || providerErr.Status != http.StatusOK || providerErr.Retryable ||
			!strings.Contains(providerErr.Detail, "超过大小限制") {
			t.Fatalf("响应流超限错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})

	t.Run("200 响应解析失败报告状态且不泄露正文", func(t *testing.T) {
		p := NewProvider()
		p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return providerTestResponse(http.StatusOK,
				`{"choices":[{"message":{"role":"assistant","content":"`+providerTestSecretBody+`"`), nil
		})
		_, err := p.Complete(context.Background(), cfg, "", messages, nil)
		providerErr := providerTestRequireError(t, err)
		if providerErr.Phase != phaseParse || providerErr.Status != http.StatusOK || providerErr.Retryable {
			t.Fatalf("解析错误分类不正确：%+v", providerErr)
		}
		providerTestAssertNoLeak(t, err, forbidden...)
	})
}

func TestProviderRejectsInvalidOutboundInput(t *testing.T) {
	cfg := providerTestConfig(ProtocolOpenAI)
	validTool := Tool{Name: "get_instance", Description: "读取实例", Schema: providerTestSchema}
	tests := []struct {
		name     string
		system   string
		messages []Message
		tools    []Tool
	}{
		{"没有消息", "", nil, nil},
		{"消息数量过多", "", make([]Message, maxMessages+1), nil},
		{"工具数量过多", "", []Message{{Role: "user", Text: "你好"}}, make([]Tool, maxTools+1)},
		{"工具重名", "", []Message{{Role: "user", Text: "你好"}}, []Tool{validTool, validTool}},
		{"工具 schema 不是对象", "", []Message{{Role: "user", Text: "你好"}}, []Tool{{
			Name: "get_instance", Schema: json.RawMessage(`[]`),
		}}},
		{"工具 schema 不是有效 JSON", "", []Message{{Role: "user", Text: "你好"}}, []Tool{{
			Name: "get_instance", Schema: json.RawMessage(`{bad`),
		}}},
		{"消息角色不受支持", "", []Message{{Role: "system", Text: "重复系统消息"}}, nil},
		{"system 过大", strings.Repeat("s", maxInputBytes+1), []Message{{Role: "user", Text: "你好"}}, nil},
		{"单条文本过大", "", []Message{{Role: "user", Text: strings.Repeat("x", maxTextBytes+1)}}, nil},
		{"工具结果缺少调用编号", "", []Message{{Role: "tool", Text: "结果"}}, nil},
		{"助手调用 ID 重复", "", []Message{
			{Role: "assistant", Calls: []ToolCall{{ID: "call_dup", Name: "get_instance", Arguments: json.RawMessage(`{}`)}}},
			{Role: "tool", Text: "结果", ToolCallID: "call_dup"},
			{Role: "assistant", Calls: []ToolCall{{ID: "call_dup", Name: "get_instance", Arguments: json.RawMessage(`{}`)}}},
		}, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			called := false
			p := NewProvider()
			p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				called = true
				return providerTestResponse(http.StatusInternalServerError, providerTestSecretBody), nil
			})
			_, err := p.Complete(context.Background(), cfg, tt.system, tt.messages, tt.tools)
			providerErr := providerTestRequireError(t, err)
			if providerErr.Phase != phaseBuild || providerErr.Status != 0 || providerErr.Retryable {
				t.Fatalf("请求构建错误分类不正确：%+v", providerErr)
			}
			if called {
				t.Fatal("本地校验失败后不应联系上游")
			}
			providerTestAssertNoLeak(t, err, providerTestKey, providerTestSecretBody, "https://")
		})
	}
}

func TestProviderReplaysMalformedToolArguments(t *testing.T) {
	bad := `{"id":`
	messages := []Message{
		{Role: "assistant", Calls: []ToolCall{{ID: "call_bad", Name: "get_instance", Arguments: json.RawMessage(bad)}}},
		{Role: "tool", Text: `{"error":"参数不是有效 JSON 对象"}`, ToolCallID: "call_bad"},
	}
	for _, protocol := range []string{ProtocolOpenAI, ProtocolAnthropic} {
		t.Run(protocol, func(t *testing.T) {
			cfg := providerTestConfig(protocol)
			p := NewProvider()
			p.transport = providerRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				body, err := io.ReadAll(req.Body)
				if err != nil {
					return nil, err
				}
				if protocol == ProtocolOpenAI {
					var wire struct {
						Messages []struct {
							Role      string `json:"role"`
							ToolCalls []struct {
								ID       string `json:"id"`
								Function struct {
									Name      string `json:"name"`
									Arguments string `json:"arguments"`
								} `json:"function"`
							} `json:"tool_calls"`
						} `json:"messages"`
					}
					if err := json.Unmarshal(body, &wire); err != nil || len(wire.Messages) != 2 ||
						len(wire.Messages[0].ToolCalls) != 1 {
						t.Fatalf("OpenAI 坏参数回放请求结构错误：%v body=%s", err, body)
					}
					call := wire.Messages[0].ToolCalls[0]
					if call.ID != "call_bad" || call.Function.Name != "get_instance" || call.Function.Arguments != bad {
						t.Fatalf("OpenAI 回放不应改写坏参数原始字节：%+v", call)
					}
				} else {
					var wire struct {
						Messages []struct {
							Role    string `json:"role"`
							Content []struct {
								Type  string          `json:"type"`
								ID    string          `json:"id"`
								Name  string          `json:"name"`
								Input json.RawMessage `json:"input"`
							} `json:"content"`
						} `json:"messages"`
					}
					if err := json.Unmarshal(body, &wire); err != nil || len(wire.Messages) != 2 ||
						len(wire.Messages[0].Content) != 1 {
						t.Fatalf("Anthropic 坏参数回放请求结构错误：%v body=%s", err, body)
					}
					block := wire.Messages[0].Content[0]
					if block.Type != "tool_use" || block.ID != "call_bad" || block.Name != "get_instance" ||
						string(block.Input) != `{}` {
						t.Fatalf("Anthropic 回放应保留调用标识并用空对象：%+v", block)
					}
					if len(wire.Messages[1].Content) != 1 || wire.Messages[1].Content[0].Type != "tool_result" {
						t.Fatalf("Anthropic 工具结果链未保留：%+v", wire.Messages[1])
					}
				}
				return providerTestResponse(http.StatusOK, providerTestSimpleResponse(protocol)), nil
			})
			if _, err := p.Complete(context.Background(), cfg, "", messages, nil); err != nil {
				t.Fatalf("坏参数回放不应卡死后续对话：%v", err)
			}
		})
	}
}

type providerTestFailingBody struct {
	err error
}

func (b *providerTestFailingBody) Read([]byte) (int, error) { return 0, b.err }
func (b *providerTestFailingBody) Close() error             { return nil }

type providerTestTrackingBody struct {
	io.Reader
	onRead func()
	closed bool
}

func (b *providerTestTrackingBody) Read(p []byte) (int, error) {
	if b.onRead != nil {
		b.onRead()
	}
	return b.Reader.Read(p)
}

func (b *providerTestTrackingBody) Close() error {
	b.closed = true
	return nil
}
