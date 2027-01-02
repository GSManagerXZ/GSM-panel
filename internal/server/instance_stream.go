package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/coder/websocket"
	"github.com/gin-gonic/gin"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	errInstanceSocketGone  = errors.New("浏览器已断开实时连接")
	errInstanceSocketFrame = errors.New("实时流收到不支持或超限的消息，请刷新后重试")
	errInstanceStreamReply = errors.New("节点实时流回执无效，请刷新并核对原运行")
	errInstanceStreamStart = errors.New("等待节点开启实时流超时，请刷新并核对原运行")
)

func (s *Server) GetInstanceTerminal(c *gin.Context, id string, params api.GetInstanceTerminalParams) {
	s.openInstanceStream(c, id, params.RunId, "terminal", "gsm-terminal-v1", params.AfterSeq)
}

func (s *Server) GetInstanceResources(c *gin.Context, id string, params api.GetInstanceResourcesParams) {
	s.openInstanceStream(c, id, params.RunId, "resources", "gsm-resources-v1", nil)
}

func (s *Server) acceptBrowserSocket(c *gin.Context, protocol string) (*websocket.Conn, error) {
	options := &websocket.AcceptOptions{Subprotocols: []string{protocol}}
	// 调用方已精确校验来源。库的匹配语法需要转义 IPv6 地址外侧的括号。
	if s.PublicOrigin != "" {
		options.OriginPatterns = []string{strings.NewReplacer("[", `\[`, "]", `\]`).Replace(s.PublicOrigin)}
	}
	return websocket.Accept(instanceSocketWriter{c.Writer}, c.Request, options)
}

func (s *Server) openInstanceStream(c *gin.Context, id, runID, kind, protocol string, cursor *string) {
	actor, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	if s.Nodes == nil {
		writeError(c, http.StatusServiceUnavailable, "节点管理不可用，未开启实时流；可稍后重试")
		return
	}
	if len(c.Request.Header.Values("Origin")) != 1 {
		writeError(c, http.StatusForbidden, "实时流必须来自当前面板页面，请刷新后重试")
		return
	}
	if c.Request.ProtoMajor != 1 || !strings.EqualFold(c.GetHeader("Upgrade"), "websocket") {
		writeError(c, http.StatusUpgradeRequired, "实时流需要 WebSocket 升级，请从面板页面重试")
		return
	}
	if !instanceSocketProtocol(c.Request.Header, protocol) {
		writeError(c, http.StatusBadRequest, "实时流子协议不匹配，请刷新面板页面后重试")
		return
	}
	query, err := instanceStreamQuery(c.Request.URL.RawQuery, runID, kind, cursor)
	if err != nil {
		writeError(c, http.StatusBadRequest, err.Error())
		return
	}

	changes := s.Instances.Changes()
	preflight, cancelPreflight := context.WithTimeout(c.Request.Context(), 12*time.Second)
	target, err := s.Instances.StreamTarget(preflight, actor, id, runID, kind)
	var client *agentclient.Client
	if err == nil {
		// 只取得确认为该节点的客户端；不持节点锁发送或读取实时流。此客户端不会在断连后换用新套接字。
		err = s.Nodes.Access(preflight, target.NodeID, func(_ store.Node, verified *agentclient.Client) error {
			client = verified
			return nil
		})
	}
	if err == nil {
		target.ExpiresAt, err = s.Instances.StreamExpiry(preflight, actor, id)
	}
	cancelPreflight()
	if err != nil {
		s.instanceError(c, err)
		return
	}
	ws, err := s.acceptBrowserSocket(c, protocol)
	if err != nil {
		return
	}
	ws.SetReadLimit(32 * 1024)
	ctx, cancel := context.WithCancelCause(c.Request.Context())
	var use instanceTerminalUse
	defer func() {
		cancel(nil)
		_ = ws.CloseNow()
		if use.finish() {
			s.Instances.RecordTerminal(ctx, actor, id, target.Name, "unknown")
		}
	}()

	checkAccess := func(ctx context.Context) (*time.Time, error) {
		return s.Instances.StreamExpiry(ctx, actor, id)
	}
	// 快照在权限检查前取得，避免漏掉握手过程中发生的撤销通知。
	checkCtx, stopCheck := context.WithTimeout(ctx, 2*time.Second)
	expiry, err := checkAccess(checkCtx)
	stopCheck()
	if err != nil {
		closeInstanceSocket(ctx, cancel, ws, err, kind)
		return
	}
	go monitorInstanceAccess(ctx, cancel, changes, expiry, s.Instances.Changes, checkAccess)
	go pingInstanceSocket(ctx, cancel, ws)
	incoming := make(chan []byte, 32)
	var ready atomic.Bool
	go readInstanceSocket(ctx, cancel, ws, kind == "terminal", &ready, incoming)

	start := time.AfterFunc(25*time.Second, func() { cancel(errInstanceStreamStart) })
	defer start.Stop()
	write := func(payload []byte) error {
		return writeInstanceSocket(ctx, ws, payload)
	}
	if kind == "terminal" {
		err = bridgeInstanceTerminal(ctx, cancel, client.Terminal, target, id, query, incoming, func() {
			start.Stop()
			ready.Store(true)
		}, write, func(ctx context.Context) error {
			probe, stop := context.WithTimeout(ctx, 8*time.Second)
			defer stop()
			fresh, err := s.Instances.StreamTarget(probe, actor, id, target.RunID, kind)
			if err != nil {
				return err
			}
			if !sameInstanceStreamTarget(fresh, target) {
				return instances.ErrConflict
			}
			if accessErr := s.Instances.CheckAccess(probe, actor, id); accessErr != nil {
				return accessErr
			}
			if fresh.TerminalReadOnly {
				return instances.ErrTerminalRunReadOnly
			}
			return s.Instances.CheckTerminalWriteAccess(probe, actor, id)
		}, &use, func() {
			s.Instances.RecordTerminal(ctx, actor, id, target.Name, "success")
		})
	} else {
		err = bridgeInstanceResources(ctx, client.Resources, target, id, func() { start.Stop() }, write)
	}

	closeInstanceSocket(ctx, cancel, ws, err, kind)
}

func closeInstanceSocket(ctx context.Context, cancel context.CancelCauseFunc, ws *websocket.Conn, err error, kind string) {
	if cause := context.Cause(ctx); cause != nil {
		err = cause
	}
	cancel(err)
	if errors.Is(err, errInstanceSocketGone) || errors.Is(err, context.Canceled) {
		return
	}
	if frame := instanceStreamFailure(err, kind); frame != nil {
		payload, _ := json.Marshal(map[string]*instanceStreamIssue{"error": frame})
		_ = writeInstanceSocket(context.WithoutCancel(ctx), ws, payload)
		_ = ws.Close(websocket.StatusPolicyViolation, frame.Code)
		return
	}
	_ = ws.Close(websocket.StatusNormalClosure, "")
}

// net/http 的 REST 读写期限会随 Hijack 留在连接上，长连接自行管理期限。
type instanceSocketWriter struct{ gin.ResponseWriter }

func (w instanceSocketWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, buf, err := w.ResponseWriter.Hijack()
	if err == nil {
		err = conn.SetDeadline(time.Time{})
		if err != nil {
			_ = conn.Close()
		}
	}
	return conn, buf, err
}

func instanceSocketProtocol(header http.Header, expected string) bool {
	values := header.Values("Sec-WebSocket-Protocol")
	return len(values) == 0 || slices.ContainsFunc(values, func(value string) bool {
		for token := range strings.SplitSeq(value, ",") {
			if strings.TrimSpace(token) == expected {
				return true
			}
		}
		return false
	})
}

func sameInstanceStreamTarget(a, b instances.StreamTarget) bool {
	return a.NodeID == b.NodeID && a.Provider == b.Provider && a.RemoteID == b.RemoteID && a.RunID == b.RunID
}

func monitorInstanceAccess(ctx context.Context, cancel context.CancelCauseFunc, signal <-chan struct{}, expiry *time.Time, changes func() <-chan struct{}, check func(context.Context) (*time.Time, error)) {
	// 周期检查也覆盖会话自然到期及外部数据库变更；实例分配到期独立设时。
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		var timer *time.Timer
		var due <-chan time.Time
		if expiry != nil {
			timer = time.NewTimer(max(0, time.Until(*expiry)))
			due = timer.C
		}
		select {
		case <-ctx.Done():
		case <-signal:
		case <-due:
		case <-ticker.C:
		}
		if timer != nil {
			timer.Stop()
		}
		if ctx.Err() != nil {
			return
		}
		signal = changes()
		checkCtx, stop := context.WithTimeout(ctx, 2*time.Second)
		nextExpiry, err := check(checkCtx)
		stop()
		if err != nil {
			cancel(err)
			return
		}
		expiry = nextExpiry
	}
}

func pingInstanceSocket(ctx context.Context, cancel context.CancelCauseFunc, ws *websocket.Conn) {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		ping, stop := context.WithTimeout(ctx, 5*time.Second)
		err := ws.Ping(ping)
		stop()
		if err != nil {
			cancel(errInstanceSocketGone)
			return
		}
	}
}

func readInstanceSocket(ctx context.Context, cancel context.CancelCauseFunc, ws *websocket.Conn, terminal bool, ready *atomic.Bool, incoming chan<- []byte) {
	// 连接由 handler 负责关闭；不因上游取消而先截断最后一条可发送的错误帧。
	for ctx.Err() == nil {
		kind, data, err := ws.Read(context.WithoutCancel(ctx))
		if err != nil {
			cancel(errInstanceSocketGone)
			return
		}
		if !terminal || !ready.Load() || kind != websocket.MessageText {
			cancel(errInstanceSocketFrame)
			return
		}
		select {
		case incoming <- data:
		default:
			cancel(errInstanceSocketFrame)
			return
		}
	}
}

func writeInstanceSocket(ctx context.Context, ws *websocket.Conn, payload []byte) error {
	deadline, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	if err := ws.Write(deadline, websocket.MessageText, payload); err != nil {
		return errInstanceSocketGone
	}
	return nil
}

type instanceStreamIssue struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func instanceStreamFailure(err error, kind string) *instanceStreamIssue {
	switch {
	case err == nil, errors.Is(err, io.EOF), errors.Is(err, context.Canceled), errors.Is(err, errInstanceSocketGone):
		return nil
	case errors.Is(err, store.ErrSessionNotFound):
		return &instanceStreamIssue{"sessionExpired", "实时流已关闭：会话已失效，请重新登录"}
	case errors.Is(err, instances.ErrNotFound), errors.Is(err, instances.ErrForbidden):
		return &instanceStreamIssue{"accessDenied", "实时流已关闭：实例访问已撤销或到期，请刷新详情"}
	case errors.Is(err, store.ErrNodeMaintenance):
		return &instanceStreamIssue{"maintenance", "实时流已关闭：节点正在维护，恢复后可重试"}
	case errors.Is(err, instances.ErrConflict):
		return &instanceStreamIssue{"staleRun", "实时流已关闭：原运行或能力已变化，请刷新详情"}
	case errors.Is(err, errInstanceSocketFrame):
		return &instanceStreamIssue{"invalidFrame", errInstanceSocketFrame.Error()}
	case errors.Is(err, errInstanceStreamReply):
		return &instanceStreamIssue{"invalidReply", errInstanceStreamReply.Error()}
	case errors.Is(err, errInstanceStreamStart), errors.Is(err, context.DeadlineExceeded), status.Code(err) == codes.DeadlineExceeded:
		return &instanceStreamIssue{"timeout", "实时流等待节点或授权核对超时，请刷新后重试"}
	case errors.Is(err, nodes.ErrOffline):
		return &instanceStreamIssue{"unavailable", "实时流已关闭：节点连接不可用，恢复后可重试"}
	}
	switch status.Code(err) {
	case codes.NotFound, codes.FailedPrecondition:
		return &instanceStreamIssue{"staleRun", "节点无法连接到原运行，请刷新详情核对"}
	case codes.Unimplemented:
		return &instanceStreamIssue{"unsupported", "节点未提供该实时流，请检查插件和执行器版本"}
	case codes.Unavailable:
		if kind == "resources" {
			message := status.Convert(err).Message()
			switch {
			case strings.Contains(message, "委派"), strings.Contains(message, "cgroup"):
				return &instanceStreamIssue{"resourceUnavailable", "资源不可用：当前运行没有可核验的 cgroup 委派，检查 Runner 的运行环境后重试"}
			case strings.Contains(message, "资源协议"):
				return &instanceStreamIssue{"resourceUnavailable", "资源不可用：原生 Runner 不支持当前资源协议，请核对版本"}
			case strings.HasPrefix(message, "资源统计不可用"):
				return &instanceStreamIssue{"resourceUnavailable", "资源不可用：节点无法准确核验原运行的资源统计，请检查节点状态"}
			}
		}
	}
	return &instanceStreamIssue{"unavailable", "实时流未取得有效结果，请核对节点与原运行状态后重试"}
}
