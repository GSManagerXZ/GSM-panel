package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

func TestInstanceStreamRoutesRequireOriginAndCookie(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, scheme := range []string{"http", "https"} {
		router := gin.New()
		api.RegisterHandlers(router, &Server{HTTPS: scheme == "https"})
		for _, kind := range []string{"terminal", "resources"} {
			for _, tc := range []struct {
				origin string
				status int
			}{
				{"", http.StatusForbidden},
				{"https://other.test", http.StatusForbidden},
				{scheme + "://panel.test", http.StatusUnauthorized},
			} {
				r := httptest.NewRequest(http.MethodGet, scheme+"://panel.test/api/v1/instances/instance/"+kind+"?runId=run", nil)
				r.Header.Set("Upgrade", "websocket")
				r.Header.Set("Connection", "Upgrade")
				r.Header.Set("Origin", tc.origin)
				// API Key 不能替代浏览器会话。
				r.Header.Set("Authorization", "Bearer unused")
				w := httptest.NewRecorder()
				router.ServeHTTP(w, r)
				if w.Code != tc.status {
					t.Errorf("%s %s Origin=%q：状态 %d，预期 %d", scheme, kind, tc.origin, w.Code, tc.status)
				}
			}
		}
	}
}

func TestInstanceStreamQuery(t *testing.T) {
	for _, tc := range []struct {
		raw, kind string
		cursor    *string
	}{
		{"runId=chosen&runId=other", "terminal", nil},
		{"runId=chosen&pluginId=foreign", "terminal", nil},
		{"runId=chosen&afterSeq=1", "resources", proto.String("1")},
		{"runId=chosen&afterSeq=1&afterSeq=2", "terminal", proto.String("1")},
		{"runId=chosen&afterSeq=18446744073709551616", "terminal", proto.String("18446744073709551616")},
		{"runId=chosen&afterSeq=", "terminal", proto.String("")},
	} {
		if _, err := instanceStreamQuery(tc.raw, "chosen", tc.kind, tc.cursor); err == nil {
			t.Errorf("接受了无效查询：%s", tc.raw)
		}
	}
	seq, err := instanceStreamQuery("runId=chosen&afterSeq=18446744073709551615", "chosen", "terminal", proto.String("18446744073709551615"))
	if err != nil || seq == nil || *seq != math.MaxUint64 {
		t.Fatalf("输出游标应无损保留：%v %v", seq, err)
	}
	if seq, err := instanceStreamQuery("runId=chosen", "chosen", "resources", nil); err != nil || seq != nil {
		t.Fatalf("未提供游标不等于零值：%v %v", seq, err)
	}
	h := http.Header{"Sec-Websocket-Protocol": {"foreign", "gsm-terminal-v1"}}
	if !instanceSocketProtocol(h, "gsm-terminal-v1") || instanceSocketProtocol(h, "gsm-resources-v1") {
		t.Fatal("子协议必须匹配对应流")
	}
}

func TestInstanceStreamControl(t *testing.T) {
	for _, raw := range []string{
		`{"open":{"run":{"instanceId":"other","runId":"other"}}}`, `{"input":{"id":8,"data":"Gw=="}}`,
		`{"input":{"id":"7","data":"Gw=="}}`, `{"input":{"id":"8","data":""}}`,
		`{"input":{"id":"8","data":"Gw=="},"resize":{"id":"9","cols":80,"rows":24}}`,
		`{"input":{"id":"8","data":"Gw==","extra":1}}`,
	} {
		if _, _, err := instanceTerminalControl([]byte(raw), 7); !errors.Is(err, errInstanceSocketFrame) {
			t.Errorf("接受了无效控制：%s", raw)
		}
	}
	frame, seq, err := instanceTerminalControl([]byte(`{"input":{"id":"18446744073709551615","data":"G/8="}}`), 7)
	if err != nil || seq != math.MaxUint64 || string(frame.GetInput().GetData()) != "\x1b\xff" {
		t.Fatalf("真实输入未保持序号与原始字节：%v %d %v", frame, seq, err)
	}
}

type instanceTerminalFixture struct {
	agentv1.TerminalServiceClient
	agentv1.TerminalService_AttachClient
	ctx  context.Context
	recv chan *agentv1.TerminalEvent
	sent chan *agentv1.TerminalRequest
}

func (f *instanceTerminalFixture) Attach(ctx context.Context, _ ...grpc.CallOption) (agentv1.TerminalService_AttachClient, error) {
	f.ctx = ctx
	return f, nil
}
func (f *instanceTerminalFixture) Send(frame *agentv1.TerminalRequest) error {
	select {
	case f.sent <- frame:
		return nil
	case <-f.ctx.Done():
		return f.ctx.Err()
	}
}
func (f *instanceTerminalFixture) Recv() (*agentv1.TerminalEvent, error) {
	select {
	case frame := <-f.recv:
		return frame, nil
	case <-f.ctx.Done():
		return nil, f.ctx.Err()
	}
}

func TestInstanceStreamTerminalBridge(t *testing.T) {
	limit, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	ctx, cancel := context.WithCancelCause(limit)
	defer cancel(nil)
	fixture := &instanceTerminalFixture{recv: make(chan *agentv1.TerminalEvent, 8), sent: make(chan *agentv1.TerminalRequest, 8)}
	incoming := make(chan []byte, 8)
	out := make(chan []byte, 8)
	result := make(chan error, 1)
	target := instances.StreamTarget{Provider: "process.native", RemoteID: "remote", RunID: "run"}
	cursor := uint64(math.MaxUint64 - 3)
	checks, audits := 0, 0
	readOnly := make(chan struct{})
	var use instanceTerminalUse
	go func() {
		result <- bridgeInstanceTerminal(ctx, cancel, fixture, target, "panel", &cursor, incoming, func() {}, func(data []byte) error {
			out <- data
			return nil
		}, func(context.Context) error {
			checks++
			switch checks {
			case 3:
				close(readOnly)
				return instances.ErrTerminalRunReadOnly
			case 4:
				return instances.ErrConflict
			}
			return nil
		}, &use, func() { audits++ })
	}()
	open := awaitInstanceStream(t, ctx, fixture.sent).GetOpen()
	if open.GetRun().GetInstanceId() != "process.native:remote" || open.GetRun().GetRunId() != "run" || open.GetAfterSeq() != cursor {
		t.Fatalf("上游 Open 未绑定可信原目标：%v", open)
	}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Attached{Attached: &agentv1.RunRef{InstanceId: "process.native:remote", RunId: "run"}}}
	var got map[string]json.RawMessage
	if err := json.Unmarshal(awaitInstanceStream(t, ctx, out), &got); err != nil || !strings.Contains(string(got["attached"]), `"panel"`) {
		t.Fatalf("附着回执未转换为面板实例 ID：%s", got["attached"])
	}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Gap{Gap: &agentv1.HistoryGap{FirstAvailableSeq: math.MaxUint64 - 1}}}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Output{Output: &agentv1.Output{Seq: math.MaxUint64 - 1, Data: []byte{0, 0xff}}}}
	if b := awaitInstanceStream(t, ctx, out); !strings.Contains(string(b), `"18446744073709551614"`) || !strings.Contains(string(b), "firstAvailableSeq") {
		t.Fatalf("输出缺口顺序或序号不正确：%s", b)
	}
	if b := awaitInstanceStream(t, ctx, out); !strings.Contains(string(b), `"18446744073709551614"`) || !strings.Contains(string(b), `"AP8="`) {
		t.Fatalf("输出序号或字节未无损保留：%s", b)
	}
	incoming <- []byte(`{"resize":{"id":"1","cols":80,"rows":24}}`)
	if frame := awaitInstanceStream(t, ctx, fixture.sent); frame.GetResize().GetRows() != 24 || use.ack(1) {
		t.Fatalf("缩放不得视为终端输入：%v", frame)
	}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Resized{Resized: &agentv1.Resized{Id: 1, Applied: false, Cols: 96, Rows: 32}}}
	got = nil
	if err := json.Unmarshal(awaitInstanceStream(t, ctx, out), &got); err != nil {
		t.Fatal(err)
	}
	var resized struct {
		Applied    *bool
		Cols, Rows uint32
	}
	if err := json.Unmarshal(got["resized"], &resized); err != nil || resized.Applied == nil || *resized.Applied || resized.Cols != 96 || resized.Rows != 32 {
		t.Fatalf("缩放必须转发节点实际回执：%s", got["resized"])
	}
	incoming <- []byte(`{"input":{"id":"2","data":"Gw=="}}`)
	if frame := awaitInstanceStream(t, ctx, fixture.sent); frame.GetInput().GetId() != 2 {
		t.Fatalf("输入未到达原流：%v", frame)
	}
	for range 2 {
		fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_AcceptedInputId{AcceptedInputId: 2}}
		awaitInstanceStream(t, ctx, out)
	}
	incoming <- []byte(`{"input":{"id":"3","data":"Gw=="}}`)
	awaitInstanceStream(t, ctx, readOnly)
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Output{Output: &agentv1.Output{Seq: math.MaxUint64, Data: []byte("tail")}}}
	if b := awaitInstanceStream(t, ctx, out); !strings.Contains(string(b), `"dGFpbA=="`) {
		t.Fatalf("停机时拒绝按键不应截断尾部：%s", b)
	}
	incoming <- []byte(`{"input":{"id":"4","data":"Gw=="}}`)
	if err := awaitInstanceStream(t, limit, result); !errors.Is(err, context.Canceled) || !errors.Is(context.Cause(ctx), instances.ErrConflict) {
		t.Fatalf("原运行变化应取消上下游：%v / %v", err, context.Cause(ctx))
	}
	if len(fixture.sent) != 0 || audits != 1 || use.finish() {
		t.Fatalf("旧代次不得输入，真实确认只审计一次：待发=%d 审计=%d", len(fixture.sent), audits)
	}
}

func TestInstanceStreamReplaysExitedRunWithoutForwardingControls(t *testing.T) {
	limit, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	ctx, cancel := context.WithCancelCause(limit)
	defer cancel(nil)
	fixture := &instanceTerminalFixture{recv: make(chan *agentv1.TerminalEvent, 3), sent: make(chan *agentv1.TerminalRequest, 3)}
	incoming := make(chan []byte)
	out := make(chan []byte, 3)
	result := make(chan error, 1)
	var use instanceTerminalUse
	target := instances.StreamTarget{Provider: "process.native", RemoteID: "remote", RunID: "exited", TerminalReadOnly: true}
	go func() {
		result <- bridgeInstanceTerminal(ctx, cancel, fixture, target, "panel", nil, incoming, func() {}, func(data []byte) error {
			out <- data
			return nil
		}, func(context.Context) error { return nil }, &use, func() { t.Error("回放产生了输入审计") })
	}()
	open := awaitInstanceStream(t, ctx, fixture.sent).GetOpen()
	if open.GetRun().GetRunId() != "exited" {
		t.Fatalf("未附着到原代次：%v", open)
	}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Attached{Attached: open.GetRun()}}
	awaitInstanceStream(t, ctx, out)
	// 无缓冲通道让输入和缩放实际进入控制循环，再释放节点的末尾输出。
	for _, frame := range []string{`{"input":{"id":"1","data":"Gw=="}}`, `{"resize":{"id":"2","cols":80,"rows":24}}`, `{"input":{"id":"3","data":"Gw=="}}`} {
		select {
		case incoming <- []byte(frame):
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Output{Output: &agentv1.Output{Seq: 1, Data: []byte("crash")}}}
	fixture.recv <- &agentv1.TerminalEvent{Frame: &agentv1.TerminalEvent_Exited{Exited: &agentv1.RunExit{ExitCode: proto.Int32(1)}}}
	if b := awaitInstanceStream(t, ctx, out); !strings.Contains(string(b), `"Y3Jhc2g="`) {
		t.Fatalf("预期先读到崩溃输出：%s", b)
	}
	if b := awaitInstanceStream(t, ctx, out); !strings.Contains(string(b), `"exitCode":1`) {
		t.Fatalf("预期随后读到退出码：%s", b)
	}
	if err := awaitInstanceStream(t, ctx, result); err != nil || len(fixture.sent) != 0 || use.finish() {
		t.Fatalf("只读回放不得发送控制或产生输入审计：%v", err)
	}
}

func TestInstanceStreamAuditUnknown(t *testing.T) {
	var use instanceTerminalUse
	if !use.dispatch(t.Context(), 100) || use.ack(99) || !use.finish() || use.finish() || use.dispatch(t.Context(), 101) {
		t.Fatal("未确认派发只应产生一条未知结果，不得接受后续输入")
	}
	if new(instanceTerminalUse).finish() {
		t.Fatal("仅连接和只读不产生业务审计")
	}
}

type instanceResourceFixture struct {
	agentv1.ResourceServiceClient
	agentv1.ResourceService_WatchClient
	request *agentv1.ResourceWatchRequest
	reading *agentv1.ResourceReading
}

func (f *instanceResourceFixture) Watch(_ context.Context, req *agentv1.ResourceWatchRequest, _ ...grpc.CallOption) (agentv1.ResourceService_WatchClient, error) {
	f.request = req
	return f, nil
}
func (f *instanceResourceFixture) Recv() (*agentv1.ResourceReading, error) {
	r := f.reading
	f.reading = nil
	if r == nil {
		return nil, io.EOF
	}
	return r, nil
}

func TestInstanceStreamResourceIdentityAndPrecision(t *testing.T) {
	target := instances.StreamTarget{Provider: "process.docker", RemoteID: "container", RunID: "old"}
	fixture := &instanceResourceFixture{reading: &agentv1.ResourceReading{
		Run: &agentv1.RunRef{InstanceId: "container", RunId: "old"}, SampledAtUnixMs: math.MaxUint64,
		MemoryBytes: proto.Uint64(math.MaxUint64), TaskCount: proto.Uint64(0),
	}}
	var output map[string]json.RawMessage
	err := bridgeInstanceResources(t.Context(), fixture, target, "panel", func() {}, func(b []byte) error {
		return json.Unmarshal(b, &output)
	})
	if !errors.Is(err, io.EOF) || fixture.request.GetPluginId() != target.Provider || fixture.request.GetRun().GetInstanceId() != "container" {
		t.Fatalf("资源必须向已验证提供方订阅无前缀实例：%v %v", fixture.request, err)
	}
	if string(output["sampledAtUnixMs"]) != `"18446744073709551615"` || string(output["memoryBytes"]) != `"18446744073709551615"` || string(output["taskCount"]) != `"0"` || output["cpuPercent"] != nil || !strings.Contains(string(output["run"]), `"panel"`) {
		t.Fatalf("资源数据必须区分未知与零，并无损编码：%s", output)
	}
	fixture.reading = &agentv1.ResourceReading{Run: &agentv1.RunRef{InstanceId: "container", RunId: "new"}}
	if err := bridgeInstanceResources(t.Context(), fixture, target, "panel", func() {}, func([]byte) error {
		t.Fatal("不得转发其他运行代次的样本")
		return nil
	}); !errors.Is(err, errInstanceStreamReply) {
		t.Fatalf("运行代次错配必须拒绝：%v", err)
	}
}

func TestInstanceStreamAccessNotificationAndExpiry(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	a, cancelA := context.WithCancelCause(ctx)
	defer cancelA(nil)
	b, cancelB := context.WithCancelCause(ctx)
	defer cancelB(nil)
	signal, next := make(chan struct{}), make(chan struct{})
	recheckedB := make(chan struct{}, 1)
	var expiry time.Time
	go monitorInstanceAccess(a, cancelA, signal, nil, func() <-chan struct{} { return next }, func(context.Context) (*time.Time, error) {
		return nil, store.ErrSessionNotFound
	})
	go monitorInstanceAccess(b, cancelB, signal, nil, func() <-chan struct{} { return next }, func(context.Context) (*time.Time, error) {
		if expiry.IsZero() {
			expiry = time.Now().Add(50 * time.Millisecond)
		} else if !time.Now().Before(expiry) {
			return nil, instances.ErrNotFound
		}
		select {
		case recheckedB <- struct{}{}:
		default:
		}
		return &expiry, nil
	})
	close(signal)
	awaitInstanceStream(t, ctx, a.Done())
	awaitInstanceStream(t, ctx, recheckedB)
	awaitInstanceStream(t, ctx, b.Done())
	if !errors.Is(context.Cause(a), store.ErrSessionNotFound) || !errors.Is(context.Cause(b), instances.ErrNotFound) {
		t.Fatalf("撤销 A 不得关闭仍有效的 B，B 到期再关闭：%v / %v", context.Cause(a), context.Cause(b))
	}
}

func awaitInstanceStream[T any](t *testing.T, ctx context.Context, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-ctx.Done():
		t.Fatalf("等待流测试夹具超时：%v", ctx.Err())
		var zero T
		return zero
	}
}
