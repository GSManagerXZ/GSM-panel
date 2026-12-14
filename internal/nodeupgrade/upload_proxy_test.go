package nodeupgrade

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func browserSession(t *testing.T, f *fixture, user store.User) string {
	t.Helper()
	_, key, err := f.db.Login(user.Username, "test-password-123", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	id, err := f.db.InstanceSessionID(f.ctx, key, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func useUploadEndpoint(t *testing.T, f *fixture, endpoint string) {
	t.Helper()
	n, err := f.db.Node(f.ctx, "A")
	if err != nil {
		t.Fatal(err)
	}
	n.Endpoint = endpoint
	if err := f.db.UpdateNode(f.ctx, n); err != nil {
		t.Fatal(err)
	}
	f.nodes["A"].uploadBase = endpoint
}

func TestUploadProxyMixedTargetsSingleConsumptionAndOriginalReceipt(t *testing.T) {
	f := setup(t)
	session, secondSession := browserSession(t, f, f.actor), browserSession(t, f, f.actor)
	const batch = "confirmation-upload-proxy"
	const size = 42
	want := strings.Repeat("a", size)
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce, startedOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/gsm/package-upload/"+uploadID+"/"+secret || r.ContentLength != size ||
			r.Header.Get("Content-Type") != "application/octet-stream" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Error("请求未保持原票据或转发了凭据")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		first := make([]byte, 1)
		if _, err := io.ReadFull(r.Body, first); err != nil {
			t.Error("未流式发送首字节", err)
			return
		}
		startedOnce.Do(func() { close(started) })
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		rest, err := io.ReadAll(r.Body)
		if err != nil || string(first)+string(rest) != want {
			t.Error("归档字节不匹配", err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	defer unblock()
	useUploadEndpoint(t, f, upstream.URL)
	f.nodes["A"].upload = sealed(hash, v1.TransferState_TRANSFER_STATE_READY)
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	options, err := f.s.Targets(f.ctx, inspection(), nodes, true, "")
	if err != nil || len(options.Targets) != 2 || options.Targets[0].UploadTransport != "proxy" || !options.Targets[0].Eligible || options.Targets[1].UploadTransport != "direct" || !options.Targets[1].Eligible {
		t.Fatal(options, err)
	}
	if _, err := f.create(batch, "A", "B"); err != nil {
		t.Fatal(err)
	}
	issued, err := f.s.Ticket(f.ctx, f.actor, session, batch, "A", true)
	if err != nil || issued.Transport != "proxy" || issued.URL != uploadProxyPath(batch, "A", uploadID) || strings.Contains(issued.URL, secret) {
		t.Fatal("代理票据不匹配", err)
	}
	direct, err := f.s.Ticket(f.ctx, f.actor, session, batch, "B", true)
	if err != nil || direct.Transport != "direct" || !strings.HasPrefix(direct.URL, "https://b.example.test:") {
		t.Fatal("另一节点未保留直连", err)
	}
	for _, tc := range []struct {
		actor   store.User
		session string
		length  int64
		want    error
	}{
		{f.actor, secondSession, size, ErrNotFound},
		{f.other, browserSession(t, f, f.other), size, ErrNotFound},
		{f.user, browserSession(t, f, f.user), size, ErrForbidden},
		{f.actor, "", size, store.ErrSessionNotFound},
		{f.actor, session, size - 1, ErrInvalid},
	} {
		if _, err := f.s.ClaimUploadProxy(f.ctx, tc.actor, tc.session, batch, "A", uploadID, tc.length); !errors.Is(err, tc.want) {
			t.Fatalf("票据未正确拒绝：%v，预期 %v", err, tc.want)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	body, writer := io.Pipe()
	defer body.Close()
	defer writer.Close()
	result := make(chan error, 1)
	go func() {
		claim, err := f.s.ClaimUploadProxy(ctx, f.actor, session, batch, "A", uploadID, size)
		if err != nil {
			result <- err
			return
		}
		resp, err := claim.Open(ctx, body, size)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusNoContent {
				err = errors.New("节点未返回接收回执")
			}
		}
		result <- err
	}()
	go func() { _, _ = io.WriteString(writer, want[:1]) }()
	select {
	case <-started:
	case err := <-result:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal("没有流式发送首字节")
	}
	if _, err := f.s.ClaimUploadProxy(ctx, f.actor, session, batch, "A", uploadID, size); !errors.Is(err, ErrConflict) {
		t.Fatal("首个请求在传输时第二个请求仍可消费票据", err)
	}
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "uploading")
	unblock()
	_, err = io.WriteString(writer, want[1:])
	if err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	f.target(t, batch, "A", "uploading")
	f.nodes["A"].upload = sealed(hash, v1.TransferState_TRANSFER_STATE_COMPLETE)
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "updated")
	if n := f.nodes["A"]; n.tickets != 1 || n.prepares != 1 || n.applies != 1 {
		t.Fatal("未按原封存上传且只应用一次", n.tickets, n.prepares, n.applies)
	}
}

func TestUploadProxyDisconnectKeepsOriginalTicketConsumed(t *testing.T) {
	f := setup(t)
	session := browserSession(t, f, f.actor)
	const batch = "confirmation-proxy-disconnect"
	started, disconnected := make(chan struct{}), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var first [1]byte
		if _, err := io.ReadFull(r.Body, first[:]); err != nil {
			t.Error("未收到首字节", err)
			return
		}
		close(started)
		if _, err := io.Copy(io.Discard, r.Body); err == nil {
			t.Error("中断请求不应被视为完整归档")
		}
		close(disconnected)
	}))
	defer upstream.Close()
	useUploadEndpoint(t, f, upstream.URL)
	f.nodes["A"].upload = sealed(hash, v1.TransferState_TRANSFER_STATE_READY)
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Ticket(f.ctx, f.actor, session, batch, "A", true); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 7*time.Second)
	defer cancel()
	claim, err := f.s.ClaimUploadProxy(ctx, f.actor, session, batch, "A", uploadID, 42)
	if err != nil {
		t.Fatal(err)
	}
	body, writer := io.Pipe()
	defer body.Close()
	defer writer.Close()
	result := make(chan error, 1)
	go func() {
		resp, err := claim.Open(ctx, body, 42)
		if resp != nil {
			resp.Body.Close()
		}
		result <- err
	}()
	go func() { _, _ = io.WriteString(writer, "a") }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("代理没有开始发送正文")
	}
	cancel()
	writer.CloseWithError(context.Canceled)
	select {
	case <-disconnected:
	case <-time.After(5 * time.Second):
		t.Fatal("下游断开后未结束原上游请求")
	}
	select {
	case err := <-result:
		if err == nil || strings.Contains(err.Error(), secret) {
			t.Fatal("断开未报告传输结果不明或泄露原始票据")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("断开后代理没有退出")
	}
	if _, err := f.s.ClaimUploadProxy(f.ctx, f.actor, session, batch, "A", uploadID, 42); !errors.Is(err, ErrConflict) {
		t.Fatal("断开后允许再次消费同一票据", err)
	}
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "uploading")
	if n := f.nodes["A"]; n.tickets != 1 || n.prepares != 0 || n.applies != 0 {
		t.Fatal("断开时出现重复签发或错误应用", n.tickets, n.prepares, n.applies)
	}
}

func TestUploadProxyRejectsChangesAndDoesNotReplayAfterRestart(t *testing.T) {
	f := setup(t)
	session := browserSession(t, f, f.actor)
	const batch = "confirmation-proxy-restart"
	useUploadEndpoint(t, f, "http://127.0.0.1:4941")
	f.nodes["A"].upload = sealed(hash, v1.TransferState_TRANSFER_STATE_READY)
	if _, err := f.create(batch, "A"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Ticket(f.ctx, f.actor, session, batch, "A", true); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		if _, err := f.s.ClaimUploadProxy(f.ctx, f.actor, session, batch, "A", uploadID, 42); !errors.Is(err, ErrConflict) {
			t.Fatal(err)
		}
	}
	useUploadEndpoint(t, f, "http://127.0.0.1:4942")
	check()
	useUploadEndpoint(t, f, "http://127.0.0.1:4941")
	f.nodes["A"].policy.OfflineOnly = true
	check()
	f.nodes["A"].policy.OfflineOnly = false
	f.restart()
	check()
	if _, err := f.s.Ticket(f.ctx, f.actor, session, batch, "A", true); !errors.Is(err, ErrConflict) {
		t.Fatal("重启后直接重签", err)
	}
	f.nodes["A"].upload = sealed(hash, v1.TransferState_TRANSFER_STATE_EXPIRED)
	f.s.reconcile(f.ctx)
	f.target(t, batch, "A", "notSubmitted")
	if n := f.nodes["A"]; n.tickets != 1 || n.prepares != 0 || n.applies != 0 {
		t.Fatal("失效上传仍触发准备或应用", n.tickets, n.prepares, n.applies)
	}
}
