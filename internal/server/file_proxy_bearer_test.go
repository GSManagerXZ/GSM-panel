package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

// fileProxyHTTPFixture 用真实面板 HTTP 服务验证正文端点，签票仍走进程内 MCP 标记或浏览器会话。
type fileProxyHTTPFixture struct {
	f        downloadFixture
	instance instances.Record
	panel    *httptest.Server
	agent    *httptest.Server
	nodeID   string
}

func newFileProxyHTTPFixture(t *testing.T, agent *httptest.Server, limitKiBps int64) *fileProxyHTTPFixture {
	t.Helper()
	f := newDownloadFixture(t)
	gw := &proxyTestGateway{db: f.app.Store}
	f.app.Instances = instances.New(gw.db, gw, f.app.Audit, f.app.Logger)
	const nodeID = "proxy-node"
	if err := gw.db.AddNode(t.Context(), store.Node{ID: nodeID, Name: "内网节点", Endpoint: agent.URL}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := gw.db.SetNodeFileTransferSettings(t.Context(), nodeID, true, limitKiBps); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: uuid.NewString(), NodeID: nodeID, NodeName: "内网节点", Name: "测试实例", Provider: instancewire.Native, RemoteID: uuid.NewString(), WorkDir: proxyWorkDir, MemberIDs: []int64{f.user.ID}}
	encoded, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := gw.db.SaveInstance(t.Context(), r.ID, nodeID, r.Provider, r.RemoteID, encoded); err != nil {
		t.Fatal(err)
	}
	panel := httptest.NewServer(f.router)
	t.Cleanup(panel.Close)
	return &fileProxyHTTPFixture{f: f, instance: r, panel: panel, agent: agent, nodeID: nodeID}
}

func (fx *fileProxyHTTPFixture) newKey(t *testing.T, userID int64, session, name string) store.APIKey {
	t.Helper()
	key, err := fx.f.app.Store.CreateAPIKey(userID, session, name)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

// issueAsKey 按 MCP 派发的进程内请求签票：只在这条内部派发上带 MCP 身份标记。
func (fx *fileProxyHTTPFixture) issueAsKey(t *testing.T, user store.User, key, direction string) instances.FileTransferTicket {
	t.Helper()
	call := func(method, path string, body io.Reader) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, body)
		req.Header.Set("Authorization", "Bearer "+key)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req = req.WithContext(WithMCPPrincipal(req.Context(), user))
		w := httptest.NewRecorder()
		fx.f.router.ServeHTTP(w, req)
		return w
	}
	list := call(http.MethodGet, "/api/v1/instances/"+fx.instance.ID+"/files", nil)
	if list.Code != http.StatusOK {
		t.Fatalf("按 API Key 读取文件列表失败：HTTP %d %s", list.Code, list.Body)
	}
	var page instances.FilePage
	if err := json.Unmarshal(list.Body.Bytes(), &page); err != nil || page.ScopeVersion == "" {
		t.Fatalf("解析文件列表版本失败：%v %s", err, list.Body)
	}
	payload := fmt.Sprintf(`{"direction":%q,"path":"world.dat","scopeVersion":%q}`, direction, page.ScopeVersion)
	issue := call(http.MethodPost, "/api/v1/instances/"+fx.instance.ID+"/files/transfers", strings.NewReader(payload))
	if issue.Code != http.StatusCreated {
		t.Fatalf("按 API Key 签票失败：HTTP %d %s", issue.Code, issue.Body)
	}
	var ticket instances.FileTransferTicket
	if err := json.Unmarshal(issue.Body.Bytes(), &ticket); err != nil || ticket.ID == "" {
		t.Fatalf("解析签票回执失败：%v %s", err, issue.Body)
	}
	return ticket
}

func (fx *fileProxyHTTPFixture) browserRequest(t *testing.T, ctx context.Context, method, target, session string, body io.Reader) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, method, fx.panel.URL+target, body)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	if method != http.MethodGet {
		req.Header.Set("Origin", fx.panel.URL)
	}
	return req
}

func (fx *fileProxyHTTPFixture) issueAsBrowser(t *testing.T, session, direction string) instances.FileTransferTicket {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	list, err := fx.panel.Client().Do(fx.browserRequest(t, ctx, http.MethodGet, "/api/v1/instances/"+fx.instance.ID+"/files", session, nil))
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(list.Body)
	list.Body.Close()
	if list.StatusCode != http.StatusOK {
		t.Fatalf("浏览器读取文件列表失败：HTTP %d %s", list.StatusCode, data)
	}
	var page instances.FilePage
	if err := json.Unmarshal(data, &page); err != nil || page.ScopeVersion == "" {
		t.Fatalf("解析文件列表版本失败：%v %s", err, data)
	}
	payload := fmt.Sprintf(`{"direction":%q,"path":"world.dat","scopeVersion":%q}`, direction, page.ScopeVersion)
	issue, err := fx.panel.Client().Do(fx.browserRequest(t, ctx, http.MethodPost, "/api/v1/instances/"+fx.instance.ID+"/files/transfers", session, strings.NewReader(payload)))
	if err != nil {
		t.Fatal(err)
	}
	data, _ = io.ReadAll(issue.Body)
	issue.Body.Close()
	if issue.StatusCode != http.StatusCreated {
		t.Fatalf("浏览器签票失败：HTTP %d %s", issue.StatusCode, data)
	}
	var ticket instances.FileTransferTicket
	if err := json.Unmarshal(data, &ticket); err != nil || ticket.ID == "" {
		t.Fatalf("解析浏览器签票回执失败：%v %s", err, data)
	}
	return ticket
}

func (fx *fileProxyHTTPFixture) rawRequest(t *testing.T, ctx context.Context, method, target, authorization, session string, body io.Reader) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, method, fx.panel.URL+target, body)
	if err != nil {
		t.Fatal(err)
	}
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	if session != "" {
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	}
	return req
}

func readResponse(t *testing.T, resp *http.Response, err error, want int) []byte {
	t.Helper()
	if err != nil {
		t.Fatalf("请求失败：%v", err)
	}
	body, readErr := io.ReadAll(resp.Body)
	resp.Body.Close()
	if readErr != nil {
		t.Fatalf("读取响应失败：%v", readErr)
	}
	if resp.StatusCode != want {
		t.Fatalf("HTTP %d，期望 %d，正文=%s", resp.StatusCode, want, body)
	}
	return body
}

func TestInstanceFileProxyBearerStreamsActualBytesOverHTTP(t *testing.T) {
	const size = 5<<20 + 12345
	const prefixLen = 64 << 10
	download := make([]byte, size)
	for i := range download {
		download[i] = byte(i*31 + (i>>8)*17 + 7)
	}
	upload := make([]byte, size)
	for i := range upload {
		upload[i] = byte(i*131 + (i>>7)*29 + 3)
	}
	firstDownload := make(chan struct{})
	releaseDownload := make(chan struct{})
	var releaseOnce sync.Once
	releaseRest := func() { releaseOnce.Do(func() { close(releaseDownload) }) }
	defer releaseRest()
	uploadSeen := make(chan struct{})
	var uploadSeenOnce sync.Once
	markUploadSeen := func() { uploadSeenOnce.Do(func() { close(uploadSeen) }) }
	var nodeGets, nodePuts atomic.Int32
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" {
			t.Errorf("节点收到了不应转发的客户端凭据或来源：%v", r.Header)
		}
		if !strings.HasSuffix(r.URL.Path, "/"+proxyTestToken) {
			t.Errorf("节点收到意外票据地址 %s", r.URL.Path)
		}
		switch r.Method {
		case http.MethodGet:
			nodeGets.Add(1)
			w.Header().Set("Content-Disposition", `attachment; filename="world.dat"`)
			w.Header().Set("Content-Length", strconv.Itoa(size))
			w.WriteHeader(http.StatusOK)
			if _, err := w.Write(download[:prefixLen]); err != nil {
				t.Errorf("节点写下载首段失败：%v", err)
				return
			}
			w.(http.Flusher).Flush()
			close(firstDownload)
			select {
			case <-releaseDownload:
			case <-r.Context().Done():
				return
			}
			if _, err := w.Write(download[prefixLen:]); err != nil {
				t.Errorf("节点写下载尾段失败：%v", err)
			}
		case http.MethodPut:
			nodePuts.Add(1)
			if r.ContentLength != size {
				t.Errorf("节点收到上传长度=%d，期望=%d", r.ContentLength, size)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if r.Header.Get("Content-Type") != "application/octet-stream" {
				t.Errorf("节点收到上传 Content-Type=%q", r.Header.Get("Content-Type"))
			}
			head := make([]byte, prefixLen)
			if _, err := io.ReadFull(r.Body, head); err != nil {
				t.Errorf("节点读取上传首段失败：%v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if !bytes.Equal(head, upload[:prefixLen]) {
				t.Errorf("节点收到的上传首段不一致")
			}
			markUploadSeen()
			rest, err := io.ReadAll(r.Body)
			if err != nil || !bytes.Equal(rest, upload[prefixLen:]) {
				t.Errorf("节点收到的上传尾段不一致：长度=%d，错误=%v", len(rest), err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("节点收到意外方法 %s", r.Method)
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer agent.Close()
	fx := newFileProxyHTTPFixture(t, agent, 0)
	key := fx.newKey(t, fx.f.user.ID, fx.f.userSession, "mcp-stream")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()

	downloadTicket := fx.issueAsKey(t, fx.f.user, key.Key, "download")
	if !strings.HasPrefix(downloadTicket.URL, "/api/v1/instances/"+fx.instance.ID+"/files/transfers/") {
		t.Fatalf("代理下载票据地址异常：%s", downloadTicket.URL)
	}
	req := fx.rawRequest(t, ctx, http.MethodGet, downloadTicket.URL, "Bearer "+key.Key, "", nil)
	req.Header.Set("Accept", "application/octet-stream")
	resp, err := fx.panel.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("下载状态=%d 正文=%s", resp.StatusCode, body)
	}
	if resp.Header.Get("Content-Type") != "application/octet-stream" || resp.Header.Get("Content-Length") != strconv.Itoa(size) ||
		resp.Header.Get("Content-Disposition") != `attachment; filename="world.dat"` || resp.Header.Get("Cache-Control") != "no-store" ||
		resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("X-Accel-Buffering") != "no" {
		resp.Body.Close()
		t.Fatalf("下载响应头异常：%v", resp.Header)
	}
	type headResult struct {
		data []byte
		err  error
	}
	headCh := make(chan headResult, 1)
	go func() {
		head := make([]byte, prefixLen)
		_, err := io.ReadFull(resp.Body, head)
		headCh <- headResult{head, err}
	}()
	select {
	case got := <-headCh:
		if got.err != nil || !bytes.Equal(got.data, download[:prefixLen]) {
			releaseRest()
			resp.Body.Close()
			t.Fatalf("下载首段不正确：错误=%v", got.err)
		}
	case <-time.After(8 * time.Second):
		releaseRest()
		resp.Body.Close()
		t.Fatal("节点尚未发送尾段时客户端未收到首段，代理未流式下载")
	}
	releaseRest()
	rest, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil || !bytes.Equal(rest, download[prefixLen:]) {
		t.Fatalf("下载尾段不正确：长度=%d 错误=%v", len(rest), err)
	}
	if fmt.Sprintf("%x", sha256.Sum256(append(append([]byte{}, download[:prefixLen]...), rest...))) != fmt.Sprintf("%x", sha256.Sum256(download)) {
		t.Fatal("下载全文摘要与节点数据不一致")
	}
	if nodeGets.Load() != 1 {
		t.Fatalf("节点下载次数=%d，期望 1", nodeGets.Load())
	}

	uploadTicket := fx.issueAsKey(t, fx.f.user, key.Key, "upload")
	reader, writer := io.Pipe()
	defer writer.Close()
	uploaded := make(chan error, 1)
	go func() {
		upReq := fx.rawRequest(t, ctx, http.MethodPut, uploadTicket.URL, "Bearer "+key.Key, "", reader)
		upReq.ContentLength = size
		upReq.Header.Set("Content-Type", "application/octet-stream")
		upResp, err := fx.panel.Client().Do(upReq)
		if err != nil {
			uploaded <- err
			return
		}
		body, readErr := io.ReadAll(upResp.Body)
		upResp.Body.Close()
		if upResp.StatusCode != http.StatusNoContent {
			uploaded <- fmt.Errorf("上传状态=%d 正文=%s", upResp.StatusCode, body)
			return
		}
		if readErr != nil {
			uploaded <- readErr
			return
		}
		uploaded <- nil
	}()
	if _, err := writer.Write(upload[:prefixLen]); err != nil {
		t.Fatalf("写入上传首段失败：%v", err)
	}
	select {
	case <-uploadSeen:
	case err := <-uploaded:
		_ = writer.CloseWithError(err)
		t.Fatalf("上传未流式到达节点：%v", err)
	case <-time.After(8 * time.Second):
		_ = writer.Close()
		t.Fatal("客户端尚未发送上传尾段时节点未收到首段，代理未流式上传")
	}
	if _, err := writer.Write(upload[prefixLen:]); err != nil {
		t.Fatalf("写入上传尾段失败：%v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("关闭上传流失败：%v", err)
	}
	if err := <-uploaded; err != nil {
		t.Fatal(err)
	}
	if nodePuts.Load() != 1 {
		t.Fatalf("节点上传次数=%d，期望 1", nodePuts.Load())
	}
}

type countingFileNode struct {
	mu       sync.Mutex
	gets     int
	puts     int
	getBody  []byte
	uploaded []byte
}

func (n *countingFileNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" {
		http.Error(w, "客户端凭据被转发到节点", http.StatusBadRequest)
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	switch r.Method {
	case http.MethodGet:
		n.gets++
		w.Header().Set("Content-Disposition", `attachment; filename="world.dat"`)
		w.Header().Set("Content-Length", strconv.Itoa(len(n.getBody)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(n.getBody)
	case http.MethodPut:
		data, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n.puts++
		n.uploaded = append([]byte(nil), data...)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (n *countingFileNode) counts() (int, int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.gets, n.puts
}

func TestInstanceFileProxyBearerIsolationAndAuthorization(t *testing.T) {
	node := &countingFileNode{getBody: []byte("panel-proxy-download-bytes")}
	agent := httptest.NewServer(node)
	defer agent.Close()
	fx := newFileProxyHTTPFixture(t, agent, 0)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	userA := fx.newKey(t, fx.f.user.ID, fx.f.userSession, "mcp-a")
	userB := fx.newKey(t, fx.f.user.ID, fx.f.userSession, "mcp-b")
	adminKey := fx.newKey(t, fx.f.admin.ID, fx.f.adminSession, "mcp-admin")
	bearer := func(key string) string { return "Bearer " + key }
	do := func(method, target, authorization, session string, body []byte, want int) []byte {
		t.Helper()
		var reader io.Reader
		if body != nil {
			reader = bytes.NewReader(body)
		}
		req := fx.rawRequest(t, ctx, method, target, authorization, session, reader)
		resp, err := fx.panel.Client().Do(req)
		return readResponse(t, resp, err, want)
	}
	expectUnchanged := func(beforeGets, beforePuts int) {
		t.Helper()
		gets, puts := node.counts()
		if gets != beforeGets || puts != beforePuts {
			t.Fatalf("被拒绝的请求到达了节点：GET %d→%d，PUT %d→%d", beforeGets, gets, beforePuts, puts)
		}
	}

	// 同一 API Key 既能签票也能消费代理地址，正文不经 JSON-RPC。
	ticket := fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("代理下载正文不一致：%q", body)
	}
	if gets, _ := node.counts(); gets != 1 {
		t.Fatalf("首次下载到达节点 %d 次", gets)
	}
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 409); !strings.Contains(string(body), "已使用") {
		t.Fatalf("重复消费未说明票据已使用：%s", body)
	}

	// 无效或格式错误的 Authorization 显式失败，不能回落 Cookie，也没有消费票据。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts := node.counts()
	for _, bad := range []string{"Bearer not-a-real-key", "Basic Zm9vOmJhcg==", "Bearer", "Bearer "} {
		body := do(http.MethodGet, ticket.URL, bad, fx.f.userSession, nil, 401)
		if !strings.Contains(string(body), "API Key 无效或已撤销") {
			t.Fatalf("无效凭据错误不明确：%s", body)
		}
	}
	multi := fx.rawRequest(t, ctx, http.MethodGet, ticket.URL, "", "", nil)
	multi.Header.Add("Authorization", bearer(userA.Key))
	multi.Header.Add("Authorization", bearer(userA.Key))
	resp, err := fx.panel.Client().Do(multi)
	readResponse(t, resp, err, 401)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("无效凭据尝试后原票不可用：%q", body)
	}

	// 把关浏览器签发的票加上无效 Authorization 也必须 401，证明没有回落同一请求里的 Cookie。
	browserTicket := fx.issueAsBrowser(t, fx.f.userSession, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, browserTicket.URL, "Bearer not-a-real-key", fx.f.userSession, nil, 401)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, browserTicket.URL, "", fx.f.userSession, nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("浏览器票据在无效 Bearer 尝试后不可用：%q", body)
	}

	// 同账号的另一把 Key 和另一账号的 Key 都不能消费原 Key 签发的票，且不会消费掉该票。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, ticket.URL, bearer(userB.Key), "", nil, 404)
	do(http.MethodGet, ticket.URL, bearer(adminKey.Key), "", nil, 404)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("跨 Key 拒绝后原 Key 无法消费票据：%q", body)
	}

	// 浏览器 Cookie 与 API Key 互相隔离：浏览器票据不能被 Key 消费，Key 票据不能被 Cookie 消费。
	browserTicket = fx.issueAsBrowser(t, fx.f.userSession, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, browserTicket.URL, bearer(userA.Key), "", nil, 404)
	do(http.MethodGet, browserTicket.URL, bearer(userA.Key), fx.f.userSession, nil, 404)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, browserTicket.URL, "", fx.f.userSession, nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("浏览器 Cookie 无法消费浏览器票据：%q", body)
	}
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, ticket.URL, "", fx.f.userSession, nil, 404)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("Cookie 尝试后 Key 票据不可用：%q", body)
	}

	// 浏览器下载仍执行同源限制与不支持 Range 的原行为。
	browserTicket = fx.issueAsBrowser(t, fx.f.userSession, "download")
	beforeGets, beforePuts = node.counts()
	crossSite := fx.browserRequest(t, ctx, http.MethodGet, browserTicket.URL, fx.f.userSession, nil)
	crossSite.Header.Set("Sec-Fetch-Site", "cross-site")
	resp, err = fx.panel.Client().Do(crossSite)
	readResponse(t, resp, err, 403)
	rangeReq := fx.browserRequest(t, ctx, http.MethodGet, browserTicket.URL, fx.f.userSession, nil)
	rangeReq.Header.Set("Range", "bytes=0-1")
	resp, err = fx.panel.Client().Do(rangeReq)
	readResponse(t, resp, err, 416)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, browserTicket.URL, "", fx.f.userSession, nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("跨站和 Range 拒绝后浏览器票据不可用：%q", body)
	}

	// 浏览器上传仍要求同源。
	browserUpload := fx.issueAsBrowser(t, fx.f.userSession, "upload")
	beforeGets, beforePuts = node.counts()
	badOrigin := fx.browserRequest(t, ctx, http.MethodPut, browserUpload.URL, fx.f.userSession, strings.NewReader("blocked-upload"))
	badOrigin.Header.Set("Origin", "https://other.example")
	resp, err = fx.panel.Client().Do(badOrigin)
	readResponse(t, resp, err, 403)
	expectUnchanged(beforeGets, beforePuts)
	goodUpload := fx.browserRequest(t, ctx, http.MethodPut, browserUpload.URL, fx.f.userSession, strings.NewReader("browser-upload"))
	resp, err = fx.panel.Client().Do(goodUpload)
	readResponse(t, resp, err, 204)
	node.mu.Lock()
	if string(node.uploaded) != "browser-upload" {
		t.Fatalf("浏览器上传正文不一致：%q", node.uploaded)
	}
	node.mu.Unlock()

	// 下载票不能当上传用，上传票也不能当下载用；失败不消费原票。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodPut, ticket.URL, bearer(userA.Key), "", []byte("wrong-method"), 404)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("方法不匹配尝试后下载票不可用：%q", body)
	}
	uploadTicket := fx.issueAsKey(t, fx.f.user, userA.Key, "upload")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, uploadTicket.URL, bearer(userA.Key), "", nil, 404)
	expectUnchanged(beforeGets, beforePuts)
	do(http.MethodPut, uploadTicket.URL, bearer(userA.Key), "", []byte("key-upload"), 204)
	node.mu.Lock()
	if string(node.uploaded) != "key-upload" {
		t.Fatalf("API Key 上传正文不一致：%q", node.uploaded)
	}
	node.mu.Unlock()

	// 查询参数与 Range 对 API Key 同样拒绝，且不消费票据。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	do(http.MethodGet, ticket.URL+"?x=1", bearer(userA.Key), "", nil, 400)
	rangeReq = fx.rawRequest(t, ctx, http.MethodGet, ticket.URL, bearer(userA.Key), "", nil)
	rangeReq.Header.Set("Range", "bytes=0-1")
	resp, err = fx.panel.Client().Do(rangeReq)
	readResponse(t, resp, err, 416)
	expectUnchanged(beforeGets, beforePuts)
	if body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(body, node.getBody) {
		t.Fatalf("查询参数或 Range 拒绝后票据不可用：%q", body)
	}

	// 仅两个正文端点接受 API Key；同账号的文件列表、签票、状态查询等 REST 仍只认浏览器会话。
	for _, probe := range []struct {
		method, target string
		want           int
	}{
		{http.MethodGet, "/api/v1/instances/" + fx.instance.ID + "/files", http.StatusUnauthorized},
		{http.MethodPost, "/api/v1/instances/" + fx.instance.ID + "/files/transfers", http.StatusForbidden},
		{http.MethodGet, "/api/v1/instances/" + fx.instance.ID + "/files/transfers/" + uuid.NewString(), http.StatusUnauthorized},
		{http.MethodGet, "/api/v1/instances", http.StatusUnauthorized},
	} {
		var reader io.Reader
		if probe.method == http.MethodPost {
			reader = strings.NewReader(`{}`)
		}
		req := fx.rawRequest(t, ctx, probe.method, probe.target, bearer(userA.Key), "", reader)
		resp, err := fx.panel.Client().Do(req)
		body, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || readErr != nil || resp.StatusCode != probe.want {
			t.Fatalf("%s %s 不应接受 Bearer：status=%d want=%d err=%v body=%s", probe.method, probe.target, resp.StatusCode, probe.want, err, body)
		}
	}

	// 实例归属撤销后不能消费代理票；恢复归属后未被消费的票仍可用。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	memberRecord := fx.instance
	memberRecord.MemberIDs = nil
	saved, err := json.Marshal(memberRecord)
	if err != nil {
		t.Fatal(err)
	}
	if err := fx.f.app.Store.SaveInstance(ctx, memberRecord.ID, memberRecord.NodeID, memberRecord.Provider, memberRecord.RemoteID, saved); err != nil {
		t.Fatal(err)
	}
	body := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 409)
	if !strings.Contains(string(body), "授权已变化") {
		t.Fatalf("归属撤销错误未说明权限变化：%s", body)
	}
	expectUnchanged(beforeGets, beforePuts)
	memberRecord.MemberIDs = []int64{fx.f.user.ID}
	saved, err = json.Marshal(memberRecord)
	if err != nil {
		t.Fatal(err)
	}
	if err := fx.f.app.Store.SaveInstance(ctx, memberRecord.ID, memberRecord.NodeID, memberRecord.Provider, memberRecord.RemoteID, saved); err != nil {
		t.Fatal(err)
	}
	if got := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(got, node.getBody) {
		t.Fatalf("恢复归属后原票不可用：%q", got)
	}

	// 节点接入地址变化后拒绝使用旧票；恢复登记后未被消费的票仍可用。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	beforeGets, beforePuts = node.counts()
	n, err := fx.f.app.Store.Node(ctx, fx.nodeID)
	if err != nil {
		t.Fatal(err)
	}
	originalEndpoint := n.Endpoint
	n.Endpoint = originalEndpoint + "/moved"
	if err := fx.f.app.Store.UpdateNode(ctx, n); err != nil {
		t.Fatal(err)
	}
	body = do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 409)
	if !strings.Contains(string(body), "节点登记") {
		t.Fatalf("节点地址变化错误未说明节点已变：%s", body)
	}
	expectUnchanged(beforeGets, beforePuts)
	n.Endpoint = originalEndpoint
	if err := fx.f.app.Store.UpdateNode(ctx, n); err != nil {
		t.Fatal(err)
	}
	if got := do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 200); !bytes.Equal(got, node.getBody) {
		t.Fatalf("恢复节点登记后原票不可用：%q", got)
	}

	// 撤销签发 Key 后不能消费；同账号另一把仍有效的 Key 也不能接手旧票。
	ticket = fx.issueAsKey(t, fx.f.user, userA.Key, "download")
	otherTicket := fx.issueAsKey(t, fx.f.user, userB.Key, "download")
	if _, err := fx.f.app.Store.RevokeAPIKey(fx.f.user.ID, userA.ID); err != nil {
		t.Fatal(err)
	}
	beforeGets, beforePuts = node.counts()
	body = do(http.MethodGet, ticket.URL, bearer(userA.Key), "", nil, 401)
	if !strings.Contains(string(body), "API Key 无效或已撤销") {
		t.Fatalf("撤销 Key 的错误不明确：%s", body)
	}
	do(http.MethodGet, ticket.URL, bearer(userB.Key), "", nil, 404)
	do(http.MethodGet, ticket.URL, "", fx.f.userSession, nil, 404)
	expectUnchanged(beforeGets, beforePuts)
	if got := do(http.MethodGet, otherTicket.URL, bearer(userB.Key), "", nil, 200); !bytes.Equal(got, node.getBody) {
		t.Fatalf("撤销另一把 Key 影响了有效 Key 签发的票：%q", got)
	}
}

func TestInstanceFileProxyBearerDownloadRateLimit(t *testing.T) {
	const bodySize = 8192
	payload := bytes.Repeat([]byte("r"), bodySize)
	node := &countingFileNode{getBody: payload}
	agent := httptest.NewServer(node)
	defer agent.Close()
	// 普通用户下载经面板代理时按节点设置限速；4 KiB/s 发送 8 KiB 至少需要约 1 秒。
	fx := newFileProxyHTTPFixture(t, agent, 4)
	key := fx.newKey(t, fx.f.user.ID, fx.f.userSession, "mcp-rate")
	ticket := fx.issueAsKey(t, fx.f.user, key.Key, "download")
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req := fx.rawRequest(t, ctx, http.MethodGet, ticket.URL, "Bearer "+key.Key, "", nil)
	began := time.Now()
	resp, err := fx.panel.Client().Do(req)
	body := readResponse(t, resp, err, 200)
	elapsed := time.Since(began)
	if !bytes.Equal(body, payload) {
		t.Fatalf("限速下载正文不一致：长度=%d", len(body))
	}
	if elapsed < 850*time.Millisecond {
		t.Fatalf("普通用户经 API Key 的代理下载未按节点限速执行：耗时 %v", elapsed)
	}
}

func TestInstanceFileProxyBearerConcurrentSingleUse(t *testing.T) {
	node := &countingFileNode{getBody: []byte("single-use-download")}
	agent := httptest.NewServer(node)
	defer agent.Close()
	fx := newFileProxyHTTPFixture(t, agent, 0)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	key := fx.newKey(t, fx.f.user.ID, fx.f.userSession, "mcp-concurrent")
	do := func(method, target string, body []byte) (*http.Response, error) {
		var reader io.Reader
		if body != nil {
			reader = bytes.NewReader(body)
		}
		req := fx.rawRequest(t, ctx, method, target, "Bearer "+key.Key, "", reader)
		return fx.panel.Client().Do(req)
	}

	downloadTicket := fx.issueAsKey(t, fx.f.user, key.Key, "download")
	start := make(chan struct{})
	results := make(chan int, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			resp, err := do(http.MethodGet, downloadTicket.URL, nil)
			if err != nil {
				results <- 0
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			results <- resp.StatusCode
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	var statuses []int
	for status := range results {
		statuses = append(statuses, status)
	}
	if len(statuses) != 2 || !((statuses[0] == 200 && statuses[1] == 409) || (statuses[0] == 409 && statuses[1] == 200)) {
		t.Fatalf("并发下载票据状态=%v，期望恰好一个 200 和一个 409", statuses)
	}
	if gets, _ := node.counts(); gets != 1 {
		t.Fatalf("并发下载到达节点 %d 次，期望 1", gets)
	}

	uploadTicket := fx.issueAsKey(t, fx.f.user, key.Key, "upload")
	start = make(chan struct{})
	results = make(chan int, 2)
	for i := range 2 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			resp, err := do(http.MethodPut, uploadTicket.URL, []byte(fmt.Sprintf("concurrent-upload-%d", i)))
			if err != nil {
				results <- 0
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			results <- resp.StatusCode
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	statuses = statuses[:0]
	for status := range results {
		statuses = append(statuses, status)
	}
	if len(statuses) != 2 || !((statuses[0] == 204 && statuses[1] == 409) || (statuses[0] == 409 && statuses[1] == 204)) {
		t.Fatalf("并发上传票据状态=%v，期望恰好一个 204 和一个 409", statuses)
	}
	if _, puts := node.counts(); puts != 1 {
		t.Fatalf("并发上传到达节点 %d 次，期望 1", puts)
	}
	node.mu.Lock()
	uploaded := string(node.uploaded)
	node.mu.Unlock()
	if uploaded != "concurrent-upload-0" && uploaded != "concurrent-upload-1" {
		t.Fatalf("并发上传到达节点的正文异常：%q", uploaded)
	}
}
