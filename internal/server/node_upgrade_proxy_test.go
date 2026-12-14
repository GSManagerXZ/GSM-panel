package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"google.golang.org/grpc"
)

type packageProxyRouteAgent struct {
	signingRouteAgent
	endpoint string
}

const proxyRouteUpload = "0123456789abcdef0123456789abcdef"
const proxyRouteSecret = "ab89ef0123456789cdef0123456789ab"

func (a *packageProxyRouteAgent) BeginUpload(context.Context, *pb.BeginPackageUploadRequest, ...grpc.CallOption) (*pb.TransferAccess, error) {
	return &pb.TransferAccess{TransferId: proxyRouteUpload, HttpsUrl: a.endpoint + "/gsm/package-upload/" + proxyRouteUpload + "/" + proxyRouteSecret,
		ExpiresAtUnixSeconds: time.Now().Add(time.Minute).Unix()}, nil
}

func TestNodeUpgradeProxyRouteRequiresOriginalSameOriginSession(t *testing.T) {
	f := newDownloadFixture(t)
	defer enableSystemUpgrade(t, &f)()
	f.app.HTTPS = true
	f.app.Nodes = nodes.New(f.app.Store)
	f.app.PluginSigning = systemupgrade.NewPluginSigning(f.app.Store, fixtureReleasePublic, "")
	const batch, node = "confirmation-proxy-route", "node-fixture"
	var requests atomic.Int32
	archive := strings.Repeat("x", 42)
	dst := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		b, err := io.ReadAll(r.Body)
		if err != nil || string(b) != archive || r.Method != http.MethodPut || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Error("代理未转发归档或泄露浏览器凭据", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer dst.Close()
	digest := strings.Repeat("e", 64)
	key := f.app.PluginSigning.TrustedKeyID()
	fake := &packageProxyRouteAgent{signingRouteAgent: signingRouteAgent{os: "linux", trustedKey: key, digest: digest}, endpoint: dst.URL}
	f.app.NodeUpgrade = nodeupgrade.New(f.app.Store, f.app.Audit, func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		n, err := f.app.Store.Node(ctx, id)
		if err != nil {
			return err
		}
		return run(n, &agentclient.Client{Plugins: fake, Packages: fake, Tasks: fake})
	}, f.app.PluginSigning, f.app.Deployment)
	if err := f.app.Store.AddNode(t.Context(), store.Node{ID: node, Name: "测试节点", Endpoint: dst.URL, Token: "fixture-token"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	inspected := nodeupgrade.Inspection{ArchiveSha256: digest, Size: int64(len(archive)), TargetOS: "linux", TargetArch: "x86_64", SignatureStatus: "verified", SigningKeyID: key, PluginIDs: []string{"file.manager"}}
	_, err := f.app.NodeUpgrade.Create(t.Context(), f.admin, "inspection", nodeupgrade.CreateRequest{ConfirmationID: batch, ArchiveSha256: digest, ComponentID: "file.manager", NodeIDs: []string{node}}, func(commit func(nodeupgrade.Inspection, []store.Node) error) error {
		ns, err := f.app.Store.Nodes(t.Context())
		if err != nil {
			return err
		}
		return commit(inspected, ns)
	})
	if err != nil {
		t.Fatal(err)
	}
	const origin = "https://panel.test"
	base := "/api/v1/system-upgrade/node-applications/" + batch + "/nodes/" + node
	req := systemUpgradeRequest(http.MethodPost, f.adminSession, "", nil)
	req.URL.Path = base + "/ticket"
	req.Header.Set("Origin", origin)
	issued := systemUpgradeServe(f, req)
	var ticket nodeupgrade.Ticket
	if issued.Code != http.StatusOK || json.Unmarshal(issued.Body.Bytes(), &ticket) != nil || ticket.Transport != "proxy" || ticket.URL != base+"/upload-content/"+proxyRouteUpload || strings.Contains(issued.Body.String(), proxyRouteSecret) {
		t.Fatal("HTTPS 面板签发代理票据失败", issued.Code, issued.Body)
	}
	for _, tc := range []struct {
		session, origin, query, encoding string
		status                           int
	}{
		{f.adminSession, "https://other.test", "", "", 403},
		{"", origin, "", "", 401},
		{f.userSession, origin, "", "", 403},
		{f.adminSession, origin, "test=1", "", 400},
		{f.adminSession, origin, "", "gzip", 400},
		{f.adminSession, origin, "", "", 204},
		{f.adminSession, origin, "", "", 409},
	} {
		req := systemUpgradeRequest(http.MethodPut, tc.session, "application/octet-stream", strings.NewReader(archive))
		req.URL.Path, req.URL.RawQuery = ticket.URL, tc.query
		req.Header.Set("Origin", tc.origin)
		if tc.encoding != "" {
			req.Header.Set("Content-Encoding", tc.encoding)
		}
		got := systemUpgradeServe(f, req)
		if got.Code != tc.status || strings.Contains(got.Body.String(), proxyRouteSecret) {
			t.Fatalf("代理状态 %d，预期 %d：%s", got.Code, tc.status, got.Body)
		}
	}
	if requests.Load() != 1 {
		t.Fatal("存在未授权或重复代理", requests.Load())
	}
}
