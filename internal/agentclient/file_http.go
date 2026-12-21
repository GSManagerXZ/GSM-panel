package agentclient

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

// RoundTripFile 只供已由调用方对照节点登记和票据校验过的地址使用。
func RoundTripFile(ctx context.Context, ticketURL, fingerprint, method string, body io.Reader, length int64) (*http.Response, error) {
	if method == http.MethodPut && length == 0 {
		body = http.NoBody
	}
	return roundTripFile(ctx, newFileTransport(fingerprint, false), ticketURL, method, body, length)
}

// FileUploadTransport 只复用同一上传批次里非空 PUT 的 HTTP/1.1 连接。
type FileUploadTransport struct{ transport *http.Transport }

func NewFileUploadTransport(fingerprint string) *FileUploadTransport {
	return &FileUploadTransport{newFileTransport(fingerprint, true)}
}

func (p *FileUploadTransport) CloseIdleConnections() { p.transport.CloseIdleConnections() }

func (p *FileUploadTransport) Put(ctx context.Context, ticketURL string, body io.Reader, length int64) (*http.Response, error) {
	if body == nil || length <= 0 {
		return nil, errors.New("代理连接复用仅支持长度已知的非空上传")
	}
	// 隐去具体 reader 类型，不生成 GetBody。HTTP/1.1 不能在掉线后重放此 PUT，
	// 即使判断为请求尚未写入也不重新发送。空文件与 GET 继续走一次性连接。
	return roundTripFile(ctx, p.transport, ticketURL, http.MethodPut, struct{ io.Reader }{body}, length)
}

func roundTripFile(ctx context.Context, transport *http.Transport, ticketURL, method string, body io.Reader, length int64) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, ticketURL, body)
	if err != nil {
		return nil, errors.New("无法创建节点文件代理请求，请核对原传输")
	}
	if method == http.MethodPut {
		req.ContentLength = length
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	// 不经过系统代理，不转发浏览器凭据，不跟随重定向。
	resp, err := transport.RoundTrip(req)
	if err != nil {
		// 网络错误可能包含短期票据 URL；不把原始错误传出本层。
		return nil, errors.New("面板未收到节点的文件传输回执；请检查面板到节点的连接、证书和原传输状态，不要直接重传")
	}
	return resp, nil
}

func newFileTransport(fingerprint string, keepAlive bool) *http.Transport {
	var protocols http.Protocols
	protocols.SetHTTP1(true)
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	return &http.Transport{
		Protocols: &protocols, DialContext: dialer.DialContext, TLSClientConfig: nodeTLSConfig(fingerprint, "http/1.1"),
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second,
		DisableKeepAlives: !keepAlive, DisableCompression: true, MaxResponseHeaderBytes: 32 << 10,
		IdleConnTimeout: 10 * time.Second, MaxIdleConns: 3, MaxIdleConnsPerHost: 3,
	}
}
