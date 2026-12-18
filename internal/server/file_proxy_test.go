package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestNodeFileTransferSettingsREST(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Nodes = nodes.New(f.app.Store)
	path := func(id string) string { return "/api/v1/nodes/" + id + "/file-transfer-settings" }
	put := func(id, session, origin, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodPut, path(id), strings.NewReader(body))
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(w.Code, w.Body.String(), w.Header())
		}
		return w
	}
	check := func(w *httptest.ResponseRecorder, enabled bool, limit int64) {
		t.Helper()
		var s api.NodeFileTransferSettings
		if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil || s.PanelProxyEnabled != enabled || s.PanelDownloadLimitKiBps != limit {
			t.Fatal(s, err, w.Body)
		}
	}
	for _, n := range []store.Node{{ID: "local", Name: "局域网", Endpoint: "https://10.0.0.2"}, {ID: "public", Name: "公网", Endpoint: "https://node.example.com"}} {
		if err := f.app.Store.AddNode(t.Context(), n, time.Now()); err != nil {
			t.Fatal(err)
		}
		check(f.get(t, path(n.ID), f.adminSession, 200), n.ID == "local", 0)
	}
	f.get(t, path("local"), "", 401)
	f.get(t, path("local"), f.userSession, 403)
	f.get(t, path("missing"), f.adminSession, 404)
	const good = `{"panelProxyEnabled":false,"panelDownloadLimitKiBps":384}`
	const origin = "http://example.com"
	put("local", f.adminSession, "http://other.example", good, 403)
	put("local", f.userSession, origin, good, 403)
	for _, invalid := range []string{`{}`, `{"panelProxyEnabled":true}`, `{"panelProxyEnabled":null,"panelDownloadLimitKiBps":0}`, `{"panelProxyEnabled":true,"panelDownloadLimitKiBps":1.1}`, `{"panelProxyEnabled":true,"panelDownloadLimitKiBps":2147483648}`} {
		put("local", f.adminSession, origin, invalid, 400)
	}
	for range 2 {
		check(put("local", f.adminSession, origin, good, 200), false, 384)
	}
	check(f.get(t, path("public"), f.adminSession, 200), false, 0)
	check(f.get(t, path("local"), f.adminSession, 200), false, 384)
	records, err := f.app.Audit.List(t.Context(), 0, 0, 20)
	if err != nil || len(records) != 1 {
		t.Fatal(records, err)
	}
	entry, err := f.app.Audit.Get(t.Context(), records[0].ID, f.admin.ID)
	if err != nil || entry.Operation != "setNodeFileTransferProxy" || entry.TargetID != "local" || entry.Outcome != "success" {
		t.Fatal(entry, err)
	}
}

type proxyTestGateway struct {
	instances.Gateway
	db       *store.Store
	nodeRate uint64
}

const proxyWorkDir = "/srv/test-instance"
const proxyTestToken = "opaque-agent-ticket"

func (g *proxyTestGateway) Call(_ context.Context, node, _, action, _ string, _ map[string]any) (map[string]any, error) {
	switch action {
	case "file.instanceCapabilities":
		return map[string]any{"version": float64(1), "nodeId": node, "os": "linux", "generation": "files"}, nil
	case "file.resolveDirectory":
		return map[string]any{"nodeId": node, "binding": map[string]any{"hostPath": proxyWorkDir, "filePath": "/instance", "generation": "files", "canRemove": false, "proof": map[string]any{"identity": "inode", "birth": "known"}}}, nil
	case "file.instance":
		return map[string]any{"entries": []any{}}, nil
	default:
		return nil, fmt.Errorf("意外调用 %s", action)
	}
}

func (*proxyTestGateway) Get(_ context.Context, _, _, remote string) (instancewire.Snapshot, error) {
	return instancewire.Snapshot{ID: remote, Config: map[string]any{"cwd": proxyWorkDir}}, nil
}

func (g *proxyTestGateway) CreateFileTransfer(ctx context.Context, node, _ string, _ map[string]any, _, _ bool, now, until time.Time, nodeRate uint64, _ string) (instancewire.FileTicket, error) {
	n, err := g.db.Node(ctx, node)
	if err != nil {
		return instancewire.FileTicket{}, err
	}
	g.nodeRate = nodeRate
	id := uuid.NewString()
	ticket := instancewire.FileTicket{ID: id, URL: n.Endpoint + "/gsm/file-transfer/" + id + "/" + proxyTestToken, ExpiresAt: minTime(now.Add(time.Minute), until)}
	if n.FileProxyEnabled() {
		ticket.Proxy = &instancewire.FileProxyTarget{Endpoint: n.Endpoint, Registration: n.Registration, PanelDownloadLimitKiBps: n.PanelDownloadLimitKiBps}
	}
	return ticket, nil
}

func (*proxyTestGateway) FileTransferStatus(_ context.Context, _, id string) (*pb.TransferStatus, error) {
	return &pb.TransferStatus{TransferId: id, State: pb.TransferState_TRANSFER_STATE_READY}, nil
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func TestInstanceFileProxyStreamingAndChainLimits(t *testing.T) {
	f := newDownloadFixture(t)
	g := &proxyTestGateway{db: f.app.Store}
	f.app.Instances = instances.New(g.db, g, f.app.Audit, f.app.Logger)
	f.app.HTTPS = true
	const downloadSize = 4096
	const uploadChunk = 64 << 10
	data := strings.Repeat("x", uploadChunk)
	firstChunk := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	continueUpload := func() { releaseOnce.Do(func() { close(release) }) }
	defer continueUpload()
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" || !strings.HasSuffix(r.URL.Path, "/"+proxyTestToken) {
			t.Error("错误转发浏览器凭据或节点地址")
		}
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Disposition", `attachment; filename="world.dat"`)
			w.Header().Set("Content-Length", "4096")
			_, _ = io.WriteString(w, data[:downloadSize])
			return
		}
		if r.ContentLength != 2*uploadChunk {
			t.Error("上传长度丢失", r.ContentLength)
		}
		prefix := make([]byte, uploadChunk)
		if _, err := io.ReadFull(r.Body, prefix); err != nil || string(prefix) != data {
			t.Error("首段上传不完整", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		firstChunk <- struct{}{}
		<-release
		if rest, err := io.ReadAll(r.Body); err != nil || string(rest) != data {
			t.Error("上传尾段不完整", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer agent.Close()
	defer continueUpload()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	const nodeID = "test-node"
	if err := g.db.AddNode(ctx, store.Node{ID: nodeID, Name: "内网节点", Endpoint: agent.URL}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := g.db.SetNodeFileTransferSettings(ctx, nodeID, true, 4); err != nil {
		t.Fatal(err)
	}
	if _, _, err := g.db.SetNodeUserFileDownloadLimit(ctx, nodeID, 777); err != nil {
		t.Fatal(err)
	}
	r := instances.Record{ID: uuid.NewString(), NodeID: nodeID, Provider: instancewire.Native, RemoteID: uuid.NewString(), Name: "测试实例", WorkDir: proxyWorkDir, MemberIDs: []int64{f.user.ID}}
	row, _ := json.Marshal(r)
	if err := g.db.SaveInstance(ctx, r.ID, nodeID, r.Provider, r.RemoteID, row); err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/instances/" + r.ID + "/files"
	request := func(method, target, token string, reader io.Reader) *http.Request {
		origin := "http://panel.example"
		if f.app.HTTPS {
			origin = "https://panel.example"
		}
		r := httptest.NewRequest(method, origin+target, reader).WithContext(ctx)
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		if method != http.MethodGet {
			r.Header.Set("Origin", origin)
		}
		return r
	}
	send := func(r *http.Request) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		return w
	}
	want := func(w *httptest.ResponseRecorder, code int) {
		t.Helper()
		if w.Code != code {
			t.Fatal(w.Code, code, w.Body.String())
		}
	}
	issue := func(direction, token string) instances.FileTransferTicket {
		t.Helper()
		list := send(request(http.MethodGet, path, token, nil))
		want(list, 200)
		var page instances.FilePage
		if err := json.Unmarshal(list.Body.Bytes(), &page); err != nil || page.ScopeVersion == "" {
			t.Fatal(err, list.Body)
		}
		payload := fmt.Sprintf(`{"direction":%q,"path":"world.dat","scopeVersion":%q}`, direction, page.ScopeVersion)
		w := send(request(http.MethodPost, path+"/transfers", token, strings.NewReader(payload)))
		want(w, 201)
		var ticket instances.FileTransferTicket
		if err := json.Unmarshal(w.Body.Bytes(), &ticket); err != nil || ticket.ID == "" {
			t.Fatal(err, w.Body)
		}
		return ticket
	}
	ticket := issue("download", f.userSession)
	if ticket.URL != path+"/transfers/"+ticket.ID+"/content" || g.nodeRate != 777*1024 {
		t.Fatal(ticket, g.nodeRate)
	}
	want(send(request(http.MethodGet, ticket.URL, f.adminSession, nil)), 404)
	_, otherSession, err := g.db.Login(f.user.Username, "fixture-test-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	want(send(request(http.MethodGet, ticket.URL, otherSession, nil)), 404)
	rangeRequest := request(http.MethodGet, ticket.URL, f.userSession, nil)
	rangeRequest.Header.Set("Range", "bytes=0-")
	want(send(rangeRequest), 416)
	// 本次仍使用签票时的两段策略，之后的新票直接返回节点 URL。
	if _, _, err := g.db.SetNodeFileTransferSettings(ctx, nodeID, false, 0); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	w := send(request(http.MethodGet, ticket.URL, f.userSession, nil))
	want(w, 200)
	if elapsed := time.Since(began); elapsed < 800*time.Millisecond || w.Body.String() != data[:downloadSize] || w.Header().Get("Content-Disposition") != `attachment; filename="world.dat"` {
		t.Fatal("面板限速或下载正文不正确", elapsed, w.Body.Len(), w.Header())
	}
	want(send(request(http.MethodGet, ticket.URL, f.userSession, nil)), 409)
	want(send(request(http.MethodGet, path+"/transfers/"+ticket.ID, f.userSession, nil)), 200)
	f.app.HTTPS = false
	direct := issue("download", f.adminSession)
	f.app.HTTPS = true
	if !strings.HasPrefix(direct.URL, agent.URL+"/gsm/file-transfer/") || g.nodeRate != 0 {
		t.Fatal(direct, g.nodeRate)
	}
	if _, _, err := g.db.SetNodeFileTransferSettings(ctx, nodeID, true, 32); err != nil {
		t.Fatal(err)
	}
	upload := issue("upload", f.userSession)
	if g.nodeRate != 0 {
		t.Fatal("上传不应启用节点限速", g.nodeRate)
	}
	want(send(request(http.MethodGet, upload.URL, f.userSession, nil)), 404)
	badOrigin := request(http.MethodPut, upload.URL, f.userSession, nil)
	badOrigin.Header.Set("Origin", "https://other.example")
	want(send(badOrigin), 403)
	input, writer := io.Pipe()
	defer input.Close()
	defer writer.Close()
	go func() {
		_, _ = io.WriteString(writer, data)
		<-release
		_, _ = io.WriteString(writer, data)
		_ = writer.Close()
	}()
	result := make(chan *httptest.ResponseRecorder, 1)
	up := request(http.MethodPut, upload.URL, f.userSession, input)
	up.ContentLength = 2 * uploadChunk
	go func() { result <- send(up) }()
	select {
	case <-firstChunk:
		// 正文未发完前 Agent 已收到首段，且同一票据不能再并行派发。
	case w := <-result:
		t.Fatal("未流式发送", w.Code, w.Body)
	case <-ctx.Done():
		t.Fatal("代理未向节点发送首段", ctx.Err())
	}
	want(send(request(http.MethodPut, upload.URL, f.userSession, strings.NewReader("dup"))), 409)
	continueUpload()
	select {
	case w := <-result:
		want(w, 204)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	stale := issue("download", f.userSession)
	if err := g.db.UpdateNode(ctx, store.Node{ID: nodeID, Name: "新地址", Endpoint: "https://other.example"}); err != nil {
		t.Fatal(err)
	}
	want(send(request(http.MethodGet, stale.URL, f.userSession, nil)), 409)
}
