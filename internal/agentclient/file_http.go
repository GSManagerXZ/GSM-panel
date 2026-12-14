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
	req, err := http.NewRequestWithContext(ctx, method, ticketURL, body)
	if err != nil {
		return nil, errors.New("无法创建节点文件代理请求，请核对原传输")
	}
	if method == http.MethodPut {
		req.ContentLength = length
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	var protocols http.Protocols
	protocols.SetHTTP1(true)
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		Protocols: &protocols, DialContext: dialer.DialContext, TLSClientConfig: nodeTLSConfig(fingerprint, "http/1.1"),
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second,
		DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 32 << 10,
	}
	// 不经过系统代理，不转发浏览器凭据，不跟随重定向；新连接只派发一次。
	resp, err := transport.RoundTrip(req)
	if err != nil {
		// 网络错误可能包含短期票据 URL；不把原始错误传出本层。
		return nil, errors.New("面板未收到节点的文件传输回执；请检查面板到节点的连接、证书和原传输状态，不要直接重传")
	}
	return resp, nil
}
