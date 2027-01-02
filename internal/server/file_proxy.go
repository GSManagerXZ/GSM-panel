package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"
)

const fileProxyIdle = 2 * time.Minute

func (s *Server) DownloadInstanceFileViaPanel(c *gin.Context, id, op string) {
	s.proxyInstanceFile(c, id, op, false)
}

func (s *Server) UploadInstanceFileViaPanel(c *gin.Context, id, op string) {
	s.proxyInstanceFile(c, id, op, true)
}

func (s *Server) proxyInstanceFile(c *gin.Context, id, op string, upload bool) {
	s.proxyFile(c, op, func(a instances.Actor, method string) (instances.FileProxyClaim, error) {
		return s.Instances.ClaimFileProxy(c.Request.Context(), a, id, op, method)
	}, upload)
}

// proxyFile 是实例与模板共用的单次代理正文通道；票据只能由签发时的同一凭据与同一目标领取。
func (s *Server) proxyFile(c *gin.Context, op string, claimTicket func(instances.Actor, string) (instances.FileProxyClaim, error), upload bool) {
	a, ok := s.fileProxyActor(c, upload)
	if !ok {
		return
	}
	if !upload {
		if site := c.GetHeader("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
			writeError(c, http.StatusForbidden, "面板代理下载只能从本面板发起")
			return
		}
		if len(c.Request.Header.Values("Range")) != 0 {
			writeError(c, http.StatusRequestedRangeNotSatisfiable, "单次代理票据不支持断点续传，未消费此次票据")
			return
		}
	}
	if c.Request.URL.ForceQuery || c.Request.URL.RawQuery != "" {
		writeError(c, http.StatusBadRequest, "文件代理地址不接受查询参数，未消费此次票据")
		return
	}
	claim, err := claimTicket(a, c.Request.Method)
	if err != nil {
		s.fileResponse(c, http.StatusOK, nil, err)
		return
	}
	ctx, cancel := context.WithDeadline(c.Request.Context(), claim.Deadline)
	defer cancel()
	idle := time.AfterFunc(fileProxyIdle, cancel)
	defer idle.Stop()
	controller := http.NewResponseController(c.Writer)
	deadline := func() time.Time {
		local := time.Now().Add(fileProxyIdle)
		if local.After(claim.Deadline) {
			return claim.Deadline
		}
		return local
	}
	set := func(setter func(time.Time) error) error {
		err := setter(deadline())
		if errors.Is(err, http.ErrNotSupported) {
			return nil
		}
		return err
	}
	var body io.Reader
	var uploadMu sync.Mutex
	uploadDone := false
	writeUntil := deadline()
	if upload {
		input := c.Request.Body
		writeUntil = claim.Deadline
		body = fileProxyReader{read: func(p []byte) (int, error) {
			uploadMu.Lock()
			if uploadDone || ctx.Err() != nil {
				uploadMu.Unlock()
				return 0, context.Canceled
			}
			err := set(controller.SetReadDeadline)
			uploadMu.Unlock()
			if err != nil {
				return 0, err
			}
			n, err := input.Read(p)
			uploadMu.Lock()
			if n > 0 && !uploadDone {
				idle.Reset(fileProxyIdle)
			}
			uploadMu.Unlock()
			return n, err
		}}
	}
	if err := controller.SetWriteDeadline(writeUntil); err != nil && !errors.Is(err, http.ErrNotSupported) {
		writeError(c, http.StatusServiceUnavailable, "无法设置代理响应时限；请先核对原传输状态")
		return
	}
	resp, err := claim.Open(ctx, body, c.Request.ContentLength)
	if upload {
		// 节点可能提前拒绝上传，此时 Transport 的请求读协程还未退出。
		uploadMu.Lock()
		uploadDone = true
		uploadMu.Unlock()
	}
	if err != nil {
		writeError(c, http.StatusBadGateway, err.Error())
		return
	}
	defer resp.Body.Close()
	if upload && resp.StatusCode == http.StatusNoContent {
		c.Status(http.StatusNoContent)
		return
	}
	if upload || resp.StatusCode != http.StatusOK {
		code := resp.StatusCode
		if code < 400 || code >= 600 {
			code = http.StatusBadGateway
		}
		writeError(c, code, fmt.Sprintf("节点未确认代理传输（HTTP %d）；请按原编号核对，不要直接重传", resp.StatusCode))
		return
	}
	if resp.ContentLength < 0 || resp.Header.Get("Content-Encoding") != "" {
		writeError(c, http.StatusBadGateway, "节点下载回执缺少可信文件长度或使用了不支持的编码；请核对原传输状态")
		return
	}
	disposition := resp.Header.Get("Content-Disposition")
	if media, _, err := mime.ParseMediaType(disposition); err != nil || media != "attachment" {
		disposition = `attachment; filename="download"`
	}
	c.Header("Content-Type", "application/octet-stream")
	c.Header("Content-Disposition", disposition)
	c.Header("Content-Length", strconv.FormatInt(resp.ContentLength, 10))
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("X-Accel-Buffering", "no")
	c.Header("Referrer-Policy", "no-referrer")
	c.Status(http.StatusOK)
	c.Writer.WriteHeaderNow()
	var limiter *rate.Limiter
	if claim.BytesPerSecond > 0 {
		burst := int(min(claim.BytesPerSecond, 256<<10))
		limiter = rate.NewLimiter(rate.Limit(claim.BytesPerSecond), burst)
		limiter.AllowN(time.Now(), burst)
	}
	reader := fileProxyReader{read: func(p []byte) (int, error) {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if limiter != nil && len(p) > limiter.Burst() {
			p = p[:limiter.Burst()]
		}
		n, err := resp.Body.Read(p)
		if n == 0 {
			return n, err
		}
		idle.Reset(fileProxyIdle)
		if limiter != nil {
			if waitErr := limiter.WaitN(ctx, n); waitErr != nil {
				return 0, waitErr
			}
		}
		if deadlineErr := set(controller.SetWriteDeadline); deadlineErr != nil {
			return 0, deadlineErr
		}
		return n, err
	}}
	written, err := io.Copy(c.Writer, reader)
	if (err != nil || written != resp.ContentLength) && s.Logger != nil && c.Request.Context().Err() == nil {
		// 固定长度已发送；客户端将短正文识别为中断，不再追加错误正文。
		s.Logger.Warn("面板代理下载未完整发送，请核对原传输", "operation", op, "sent", written, "size", resp.ContentLength)
	}
}

// fileProxyActor 只供两个文件代理正文端点使用。显式携带 Authorization 时只按同一 API Key 鉴权，
// 不回落 Cookie，也不标记为进程内 MCP 调用；未携带时保持原有浏览器 Cookie 与同源校验。
func (s *Server) fileProxyActor(c *gin.Context, upload bool) (instances.Actor, bool) {
	values := c.Request.Header.Values("Authorization")
	if len(values) == 0 {
		return s.instanceActor(c, false, upload)
	}
	c.Header("Cache-Control", "no-store")
	if len(values) != 1 {
		writeError(c, http.StatusUnauthorized, "API Key 无效或已撤销")
		return instances.Actor{}, false
	}
	u, ok := s.apiKey(c)
	if !ok {
		return instances.Actor{}, false
	}
	if s.Instances == nil {
		writeError(c, http.StatusServiceUnavailable, "实例服务不可用，请稍后重试")
		return instances.Actor{}, false
	}
	sessionID, err := s.Store.InstanceAPIKeyID(c.Request.Context(), bearerKey(values[0]), u.ID)
	if errors.Is(err, store.ErrSessionNotFound) {
		writeError(c, http.StatusUnauthorized, "API Key 无效或已撤销")
		return instances.Actor{}, false
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "验证 API Key 失败，可重试")
		return instances.Actor{}, false
	}
	return instances.Actor{User: u, SessionID: sessionID}, true
}

type fileProxyReader struct{ read func([]byte) (int, error) }

func (r fileProxyReader) Read(p []byte) (int, error) { return r.read(p) }
