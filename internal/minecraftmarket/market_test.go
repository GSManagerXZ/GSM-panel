package minecraftmarket

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	testKey = "authorized-official-key"
	testURL = "https://cdn.example.test/file.jar?ticket=download-secret"
)

var (
	fabricTarget = Target{"fabric", "1.20.1"}
	sha512       = strings.Repeat("a", 128)
	sha256       = strings.Repeat("b", 64)
	sha1         = strings.Repeat("c", 40)
)

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func localMarket(t *testing.T, key string, handler http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewTLSServer(handler)
	t.Cleanup(srv.Close)
	addr, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	client := New(key)
	client.http.Transport = roundTripper(func(req *http.Request) (*http.Response, error) {
		switch req.URL.Scheme + "://" + req.URL.Host {
		case "https://api.modrinth.com":
			if req.Header.Get("x-api-key") != "" || !strings.HasPrefix(req.URL.Path, "/v2/") {
				t.Error("Modrinth 的官方路径或凭据隔离错误")
			}
		case "https://api.curseforge.com":
			if key == "" || req.Header.Get("x-api-key") != key || !strings.HasPrefix(req.URL.Path, "/v1/") {
				t.Error("CurseForge 未使用带授权凭据的固定官方路径")
			}
		default:
			t.Error("向官方 API 之外发出了请求")
			return nil, errors.New("unexpected origin")
		}
		if req.Method != http.MethodGet || req.Header.Get("User-Agent") == "" {
			t.Error("市场请求方法或客户端标识缺失")
		}
		local := req.Clone(req.Context())
		local.URL.Host = addr.Host
		return srv.Client().Transport.RoundTrip(local)
	})
	return client
}

func respondJSON(t *testing.T, w http.ResponseWriter, value any) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(value); err != nil {
		t.Error(err)
	}
}

func modrinthFixture() modrinthVersion {
	return modrinthVersion{
		ID: "release1", ProjectID: "project1", Name: "Example release", Status: "listed",
		Environment: "client_and_server", Loaders: []string{"fabric"}, GameVersions: []string{"1.20.1"},
		Dependencies: []modrinthDependency{
			{VersionID: "depV1", Type: "required"},
			{ProjectID: "other", Type: "required"},
			{ProjectID: "opposite", Type: "incompatible"},
			{Type: "embedded"}, {Type: "optional"},
		},
		Files: []modrinthFile{{Name: "example.jar", Size: 1024, URL: testURL, Hashes: map[string]string{
			"sha512": strings.ToUpper(sha512), "sha256": sha256, "sha1": sha1,
		}}},
	}
}

func TestModrinthCatalogAndFreshResolve(t *testing.T) {
	var detailGets atomic.Int32
	c := localMarket(t, testKey, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/search":
			if r.URL.Query().Get("query") != "JAR & +" {
				t.Error("搜索关键词没有安全编码")
			}
			facets := r.URL.Query().Get("facets")
			for _, facet := range []string{"project_type:mod", "versions:1.20.1", "categories:fabric", "environment:server_only"} {
				if !strings.Contains(facets, `"`+facet+`"`) {
					t.Errorf("缺少搜索过滤条件 %s", facet)
				}
			}
			respondJSON(t, w, map[string]any{"hits": []any{map[string]string{"project_id": "project1", "title": "Example", "description": "Example mod"}}})
		case "/v2/project/project1":
			respondJSON(t, w, map[string]string{"id": "project1", "project_type": "mod", "status": "approved"})
		case "/v2/project/project1/version":
			q := r.URL.Query()
			if q.Get("loaders") != `["fabric"]` || q.Get("game_versions") != `["1.20.1"]` || q.Get("include_changelog") != "false" {
				t.Error("发行查询未限制目标或排除无关变更日志")
			}
			respondJSON(t, w, []modrinthVersion{modrinthFixture()})
		case "/v2/version/release1":
			v := modrinthFixture()
			if detailGets.Add(1) > 2 {
				v.Environment = "client_only"
			}
			respondJSON(t, w, v)
		case "/v2/versions":
			if r.URL.Query().Get("ids") != `["depV1"]` {
				t.Error("依赖查询未绑定所需版本")
			}
			respondJSON(t, w, []map[string]string{{"id": "depV1", "project_id": "depends"}})
		default:
			t.Errorf("意外请求：%s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	ctx := context.Background()
	if got := c.Sources(); !slices.Equal(got, []string{Modrinth, CurseForge}) {
		t.Fatalf("Sources = %v", got)
	}
	projects, err := c.Search(ctx, fabricTarget, "", " JAR & + ")
	if err != nil || len(projects) != 1 || projects[0].Source != Modrinth || projects[0].ProjectID != "project1" {
		t.Fatalf("Search = %+v, %v", projects, err)
	}
	versions, err := c.Versions(ctx, fabricTarget, "", "project1")
	if err != nil || len(versions) != 1 || len(versions[0].Files) != 1 {
		t.Fatalf("Versions = %+v, %v", versions, err)
	}
	file := versions[0].Files[0]
	if file.FileID != sha512 || file.Size != 1024 || len(file.Blockers) != 0 ||
		!slices.Equal(file.Required, []Dependency{{"depends", "depV1"}, {"other", ""}}) ||
		!slices.Equal(file.Conflicts, []Dependency{{"opposite", ""}}) {
		t.Fatalf("File = %+v", file)
	}
	assertNoSecrets(t, versions)
	selection := Selection{"", "project1", "release1", strings.ToUpper(sha512)}
	artifact, err := c.Resolve(ctx, fabricTarget, selection)
	if err != nil || artifact.Selection.Source != Modrinth || artifact.FileID != sha512 || artifact.Selection.FileID != sha512 ||
		artifact.Algorithm != "sha512" || artifact.Digest != sha512 || artifact.URL != testURL || !artifact.ServerSide {
		t.Fatal("未得到已核对的 Modrinth 发行文件", err)
	}
	assertNoSecrets(t, artifact)
	wrongFile := selection
	wrongFile.FileID = sha256
	if _, err := c.Resolve(ctx, fabricTarget, wrongFile); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "所选摘要") {
		t.Fatalf("不匹配的文件标识未被拒绝：%v", err)
	}
	if _, err := c.Resolve(ctx, fabricTarget, selection); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "客户端") {
		t.Fatalf("未重新复核已变化的版本：%v", err)
	}
}

func assertNoSecrets(t *testing.T, value any) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"https://", "download-secret", testKey, `"url"`, `"digest"`} {
		if strings.Contains(string(data), forbidden) {
			t.Fatal("公开 JSON 泄露内部市场取件信息")
		}
	}
}

func TestModrinthCompatibilityAndArtifactProof(t *testing.T) {
	noDependency := func(v *modrinthVersion) { v.Dependencies = []modrinthDependency{} }
	tests := []struct {
		name    string
		target  Target
		mutate  func(*modrinthVersion)
		blocker string
		algo    string
	}{
		{"forge", Target{"forge", "1.20.1"}, func(v *modrinthVersion) { v.Loaders = []string{"forge"} }, "", "sha512"},
		{"paper v2 plugin", Target{"paper", "1.20.1"}, func(v *modrinthVersion) {
			v.Loaders, v.Environment = []string{"paper"}, "unknown"
		}, "", "sha512"},
		{"spigot is not paper", Target{"paper", "1.20.1"}, func(v *modrinthVersion) {
			v.Loaders = []string{"spigot", "bukkit"}
		}, "目标加载器", "sha512"},
		{"client only", fabricTarget, func(v *modrinthVersion) { v.Environment = "client_only" }, "客户端", "sha512"},
		{"single player", fabricTarget, func(v *modrinthVersion) { v.Environment = "singleplayer_only" }, "客户端", "sha512"},
		{"missing environment", fabricTarget, func(v *modrinthVersion) { v.Environment = "" }, "服务端兼容", "sha512"},
		{"dedicated server", fabricTarget, func(v *modrinthVersion) { v.Environment = "dedicated_server_only" }, "", "sha512"},
		{"version not prefix match", fabricTarget, func(v *modrinthVersion) {
			v.GameVersions = []string{"1.20.10", "1.20"}
		}, "Minecraft 版本", "sha512"},
		{"client or server", fabricTarget, func(v *modrinthVersion) { v.Environment = "client_or_server" }, "", "sha512"},
		{"dependency proof missing", fabricTarget, func(v *modrinthVersion) { v.Dependencies = nil }, "清单缺失", "sha512"},
		{"conflict cannot identify", fabricTarget, func(v *modrinthVersion) {
			v.Dependencies = []modrinthDependency{{Type: "incompatible", VersionID: "missing"}}
		}, "冲突清单", "sha512"},
		{"wrong dependency owner", fabricTarget, func(v *modrinthVersion) {
			v.Dependencies = []modrinthDependency{{Type: "required", VersionID: "depV1", ProjectID: "wrong"}}
		}, "必需依赖", "sha512"},
		{"cleartext", fabricTarget, func(v *modrinthVersion) { v.Files[0].URL = "http://cdn.example.test/file.jar" }, "HTTPS", "sha512"},
		{"userinfo", fabricTarget, func(v *modrinthVersion) { v.Files[0].URL = "https://key@cdn.example.test/file.jar" }, "HTTPS", "sha512"},
		{"out of range", fabricTarget, func(v *modrinthVersion) { v.Files[0].Size = (256 << 20) + 1 }, "文件大小", "sha512"},
		{"max size accepted", fabricTarget, func(v *modrinthVersion) { v.Files[0].Size = 256 << 20 }, "", "sha512"},
		{"traversal filename", fabricTarget, func(v *modrinthVersion) { v.Files[0].Name = "../valid.jar" }, "文件名", "sha512"},
		{"device filename", fabricTarget, func(v *modrinthVersion) { v.Files[0].Name = "com¹.jar" }, "文件名", "sha512"},
		{"ordinary filename", fabricTarget, func(v *modrinthVersion) { v.Files[0].Name = "mod release 1.jar" }, "", "sha512"},
		{"supplementary file", fabricTarget, func(v *modrinthVersion) { v.Files[0].Type = "optional-resource-pack" }, "附加资源", "sha512"},
		{"duplicate identity", fabricTarget, func(v *modrinthVersion) { v.Files = append(v.Files, v.Files[0]) }, "标识重复", "sha512"},
		{"sha256 fallback", fabricTarget, func(v *modrinthVersion) { delete(v.Files[0].Hashes, "sha512") }, "", "sha256"},
		{"sha1 fallback", fabricTarget, func(v *modrinthVersion) {
			v.Files[0].Hashes = map[string]string{"sha1": sha1}
		}, "", "sha1"},
		{"malformed stronger hash", fabricTarget, func(v *modrinthVersion) { v.Files[0].Hashes["sha512"] = "broken" }, "摘要", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := modrinthFixture()
			noDependency(&v)
			tt.mutate(&v)
			for _, got := range modrinthArtifacts(tt.target, v, map[string]string{"depV1": "correct"}) {
				joined := strings.Join(got.Blockers, "，")
				if got.Algorithm != tt.algo || (tt.blocker == "" && joined != "") ||
					!strings.Contains(joined, tt.blocker) || got.ServerSide != (tt.blocker == "") {
					t.Fatalf("摘要算法 = %q，服务端 = %v，阻塞 = %q", got.Algorithm, got.ServerSide, joined)
				}
			}
		})
	}
}

func TestCurseForgeCatalogAndFailClosed(t *testing.T) {
	var selectedFile atomic.Bool
	c := localMarket(t, testKey, func(w http.ResponseWriter, r *http.Request) {
		project := map[string]any{"id": 10, "gameId": 432, "classId": 6, "name": "Example", "allowModDistribution": true}
		release := map[string]any{
			"id": 21, "modId": 10, "gameId": 432, "fileName": "example.jar", "displayName": "v1",
			"downloadUrl": testURL, "isAvailable": true, "fileLength": 10,
			"gameVersions": []string{"1.20.1", "Fabric"}, "hashes": []map[string]any{{"algo": 1, "value": sha1}},
			"dependencies": []map[string]int{{"modId": 11, "relationType": 3}, {"modId": 12, "relationType": 5}},
		}
		switch r.URL.Path {
		case "/v1/mods/search":
			q := r.URL.Query()
			if q.Get("gameId") != "432" || q.Get("modLoaderType") != "4" || q.Get("classId") != "6" || q.Get("gameVersion") != "1.20.1" {
				t.Error("CurseForge 查询未限制目标")
			}
			respondJSON(t, w, map[string]any{"data": []any{project}})
		case "/v1/mods/10":
			respondJSON(t, w, map[string]any{"data": project})
		case "/v1/mods/10/files":
			respondJSON(t, w, map[string]any{"data": []any{release}})
		case "/v1/mods/10/files/21":
			selectedFile.Store(true)
			delete(release, "downloadUrl")
			delete(release, "dependencies")
			release["hashes"] = []map[string]any{{"algo": 2, "value": strings.Repeat("d", 32)}}
			release["serverPackFileId"] = 342
			respondJSON(t, w, map[string]any{"data": release})
		default:
			t.Error("不应查询替代地址或未选文件")
			w.WriteHeader(404)
		}
	})
	ctx := context.Background()
	projects, err := c.Search(ctx, fabricTarget, CurseForge, "Example")
	if err != nil || len(projects) != 1 || projects[0].ProjectID != "10" {
		t.Fatalf("CurseForge Search = %+v, %v", projects, err)
	}
	versions, err := c.Versions(ctx, fabricTarget, CurseForge, "10")
	if err != nil || len(versions) != 1 || len(versions[0].Files) != 1 || versions[0].VersionID != "21" {
		t.Fatalf("CurseForge Versions = %+v, %v", versions, err)
	}
	file := versions[0].Files[0]
	if file.FileID != "21" || !slices.Equal(file.Required, []Dependency{{ProjectID: "11"}}) ||
		!slices.Equal(file.Conflicts, []Dependency{{ProjectID: "12"}}) || len(file.Blockers) != 1 || !strings.Contains(file.Blockers[0], "服务端兼容") {
		t.Fatalf("CurseForge File = %+v", file)
	}
	assertNoSecrets(t, versions)
	artifact, err := c.Resolve(ctx, fabricTarget, Selection{CurseForge, "10", "21", "21"})
	if !selectedFile.Load() || !errors.Is(err, ErrInvalid) || artifact.URL != "" {
		t.Fatal("CurseForge 文件未被安全拒绝", err)
	}
	for _, expected := range []string{"服务端兼容", "第三方分发", "依赖", "摘要"} {
		if !strings.Contains(err.Error(), expected) {
			t.Errorf("缺少阻塞原因 %s", expected)
		}
	}
	if got := New("").Sources(); !slices.Equal(got, []string{Modrinth}) {
		t.Fatalf("未授权源被暴露：%v", got)
	}
	if _, err := New("").Search(ctx, fabricTarget, CurseForge, "Example"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("无凭据未拒绝 CurseForge：%v", err)
	}
}

func TestOfficialHTTPErrorBoundsAndRedaction(t *testing.T) {
	var redirects atomic.Int32
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirects.Add(1)
		t.Error("收到了禁止跟随的官方市场重定向")
	}))
	t.Cleanup(receiver.Close)
	for _, tt := range []struct {
		name   string
		status int
		body   string
		want   error
	}{
		{"redirect", 302, "", ErrUnavailable},
		{"not found", 404, testURL + testKey, ErrInvalid},
		{"unauthorized", 403, testURL + testKey, ErrUnavailable},
		{"rate limited", 429, testURL + testKey, ErrUnavailable},
		{"upstream down", 503, testURL + testKey, ErrUnavailable},
		{"invalid JSON", 200, `{"data": ` + testURL, ErrUnavailable},
		{"incomplete JSON", 200, `{}`, ErrUnavailable},
		{"trailing JSON", 200, `{"data": []} {}`, ErrUnavailable},
		{"too large", 200, strings.Repeat(" ", maxResponse+1), ErrUnavailable},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c := localMarket(t, testKey, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", receiver.URL+"?key="+testKey)
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.body))
			})
			_, err := c.Search(context.Background(), fabricTarget, CurseForge, "request-query-secret")
			if !errors.Is(err, tt.want) {
				t.Fatalf("错误类别 = %v；预期 %v", err, tt.want)
			}
			for _, secret := range []string{"https://", receiver.URL, "request-query-secret", testKey, "download-secret"} {
				if strings.Contains(err.Error(), secret) {
					t.Fatal("市场错误回显了请求地址、凭据或原始响应")
				}
			}
		})
	}
	if redirects.Load() != 0 {
		t.Fatal("官方接口重定向不应被发送")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 130*time.Millisecond)
	defer cancel()
	c := localMarket(t, testKey, func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	if _, err := c.Search(ctx, fabricTarget, CurseForge, "timeout"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("市场查询未保留请求期限：%v", err)
	}
}

func TestResolveRejectsCrossProjectAndInvalidSelections(t *testing.T) {
	ctx := context.Background()
	var gets atomic.Int32
	c := localMarket(t, "", func(w http.ResponseWriter, r *http.Request) {
		gets.Add(1)
		switch r.URL.Path {
		case "/v2/project/project1":
			respondJSON(t, w, map[string]string{"id": "project1", "project_type": "mod"})
		case "/v2/version/release1":
			v := modrinthFixture()
			v.ProjectID = "otherProject"
			respondJSON(t, w, v)
		default:
			t.Error("非法选择发起了市场请求")
			w.WriteHeader(404)
		}
	})
	for _, s := range []Selection{{"", "../project1", "release1", sha512}, {"", "project1", "release1", "arbitrary.jar"}, {"https://example.test", "project1", "release1", sha512}} {
		if _, err := c.Resolve(ctx, fabricTarget, s); !errors.Is(err, ErrInvalid) {
			t.Fatalf("非法选择未被拒绝：%v", err)
		}
	}
	if _, err := c.Resolve(ctx, Target{"vanilla", "1.20.1"}, Selection{"", "project1", "release1", sha512}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("不支持的实例未被拒绝：%v", err)
	}
	if gets.Load() != 0 {
		t.Fatal("非法输入不应访问市场")
	}
	if _, err := c.Resolve(ctx, fabricTarget, Selection{"", "project1", "release1", sha512}); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "不属于") {
		t.Fatalf("跨项目版本未被拒绝：%v", err)
	}
}
