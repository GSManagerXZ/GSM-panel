package agentclient

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestFileProxyHTTPHonorsPinAndDoesNotFollowRedirect(t *testing.T) {
	var targetCalls atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, redirectTarget.URL, http.StatusTemporaryRedirect)
			return
		}
		_, _ = io.WriteString(w, "payload")
	}))
	defer upstream.Close()
	pin := fmt.Sprintf("%x", sha256.Sum256(upstream.Certificate().Raw))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	resp, err := RoundTripFile(ctx, upstream.URL+"/opaque-secret", pin, http.MethodGet, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || string(data) != "payload" || resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode, string(data), err)
	}
	if resp, err := RoundTripFile(ctx, upstream.URL+"/opaque-secret", strings.Repeat("0", 64), http.MethodGet, nil, 0); err == nil || resp != nil || strings.Contains(err.Error(), "opaque-secret") {
		t.Fatal("错误的指纹不应放行、不应泄漏 URL", err)
	}
	resp, err = RoundTripFile(ctx, upstream.URL+"/redirect", pin, http.MethodGet, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect || targetCalls.Load() != 0 {
		t.Fatal("不应跟随重定向", resp.StatusCode, targetCalls.Load())
	}
}

func TestFileProxyHTTPDisconnectCancelsUpstream(t *testing.T) {
	closed := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "10")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(closed)
	}))
	defer upstream.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	resp, err := RoundTripFile(ctx, upstream.URL, "", http.MethodGet, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	cancel()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("下游断开后上游还在等待")
	}
}

func TestFileProxyBatchUploadReusesConnectionWithoutReplay(t *testing.T) {
	var sent atomic.Int32
	node := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != "sample" || r.Method != http.MethodPut || r.ContentLength != 6 {
			t.Errorf("代理没有原样发送单次 PUT：%s %q %v", r.Method, body, err)
		}
		if r.URL.Path == "/receipt-missing" {
			conn, _, err := http.NewResponseController(w).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(node.Close)
	pool := NewFileUploadTransport(fmt.Sprintf("%x", sha256.Sum256(node.Certificate().Raw)))
	t.Cleanup(pool.CloseIdleConnections)
	for i, path := range []string{"/first", "/second", "/receipt-missing"} {
		var connections atomic.Int32
		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
			connections.Add(1)
			if info.Reused != (i > 0) {
				t.Errorf("第 %d 次发送的连接复用状态不符：%v", i+1, info.Reused)
			}
		}}
		ctx, cancel := context.WithTimeout(httptrace.WithClientTrace(t.Context(), trace), 5*time.Second)
		res, err := pool.Put(ctx, node.URL+path, strings.NewReader("sample"), 6)
		if res != nil {
			_ = res.Body.Close()
		}
		cancel()
		if i == 2 && (err == nil || res != nil || strings.Contains(err.Error(), path)) || i < 2 && (err != nil || res == nil || res.StatusCode != http.StatusNoContent) {
			t.Fatalf("第 %d 次发送没有正确报告原请求结果：%v %v", i+1, res, err)
		}
		if connections.Load() != 1 || sent.Load() != int32(i+1) {
			t.Fatal("不能重建连接重放原上传", connections.Load(), sent.Load())
		}
	}
}
