package main

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestManagedStartConsumesReadyMarker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "start-test.ack")
	if err := os.WriteFile(path, []byte("ready\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GSM_PANEL_LAUNCH_ACK", path)
	if err := waitForManagedStart(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("确认标记没有消耗：%v", err)
	}
}

func TestMCPUsesOpenAPIToolNameAndAPIKeyGate(t *testing.T) {
	data, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	if err := data.CreateAdmin("admin", "correct horse battery staple"); err != nil {
		t.Fatal(err)
	}
	user, session, err := data.Login("admin", "correct horse battery staple", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	key, err := data.CreateAPIKey(user.ID, session, "mcp")
	if err != nil {
		t.Fatal(err)
	}
	app := &server.Server{Store: data, Version: "0.1.0", WebReady: true}
	mcpServer, tools, err := newMCPServer(app)
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) != 1 || tools[0] != "get_panel_version" {
		t.Fatalf("MCP 注册工具=%v", tools)
	}
	handler := mcp.NewStreamableHTTPHandler(func(_ *http.Request) *mcp.Server { return mcpServer }, &mcp.StreamableHTTPOptions{
		Stateless: true,
	})
	protected := apiKeyHandler(app, handler)

	unauthorized := httptest.NewRecorder()
	protected.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, "/mcp", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("未认证 MCP 状态=%d", unauthorized.Code)
	}

	authorized := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	request.Header.Set("Authorization", "Bearer "+key.Key)
	protected.ServeHTTP(authorized, request)
	if authorized.Code == http.StatusUnauthorized {
		t.Fatalf("有效 API Key 未通过 MCP 鉴权：%s", authorized.Body.String())
	}

	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	operation := spec.Paths.Find("/api/v1/version").Get
	if got := operation.Extensions["x-mcp-tool"]; got != "get_panel_version" {
		t.Fatalf("OpenAPI MCP 工具名=%v", got)
	}
}

func TestCheckWebRequiresBothEntrypoints(t *testing.T) {
	files := fstest.MapFS{
		"index.html": {Data: []byte("host")},
	}
	if err := checkWeb(files); err == nil {
		t.Fatal("缺少 Remote 时不能报告就绪")
	}
	files["remote/remoteEntry.js"] = &fstest.MapFile{Data: []byte("remote")}
	if err := checkWeb(files); err != nil {
		t.Fatal(err)
	}
}

func TestEmbeddedWebIncludesBuiltAssets(t *testing.T) {
	files, err := embeddedWeb()
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"assets", "remote/assets"} {
		err := fs.WalkDir(os.DirFS("web/dist"), dir, func(name string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() {
				return nil
			}
			if _, err := fs.Stat(files, name); err != nil {
				t.Errorf("构建产物未嵌入 %s：%v", name, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestStaticRoutesServeMFAssetsAndSPA(t *testing.T) {
	gin.SetMode(gin.TestMode)
	files := fstest.MapFS{
		"index.html":                  {Data: []byte("host")},
		"assets/main.js":              {Data: []byte("main")},
		"remote/remoteEntry.js":       {Data: []byte("remote")},
		"remote/assets/chunk.wasm":    {Data: []byte("wasm")},
		"remote/assets/remote.css":    {Data: []byte("css")},
		"remote/assets/icon.woff2":    {Data: []byte("font2")},
		"remote/assets/icon.woff":     {Data: []byte("font")},
		"remote/assets/icon.ttf":      {Data: []byte("ttf")},
		"assets/main.js.map":          {Data: []byte("map")},
		"remote/assets/remote.js.map": {Data: []byte("map")},
		"remote/remote.html":          {Data: []byte("placeholder")},
		"remote/@mf-types.d.ts":       {Data: []byte("types")},
		"remote/@mf-types.zip":        {Data: []byte("types")},
	}
	for _, test := range []struct {
		path         string
		status       int
		contentType  string
		cacheControl string
		body         string
	}{
		{path: "/", status: http.StatusOK, contentType: "text/html; charset=utf-8", cacheControl: "no-cache", body: "host"},
		{path: "/assets/main.js", status: http.StatusOK, contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "main"},
		{path: "/remote/assets/chunk.wasm", status: http.StatusOK, contentType: "application/wasm", body: "wasm"},
		{path: "/remote/assets/remote.css", status: http.StatusOK, contentType: "text/css; charset=utf-8", body: "css"},
		{path: "/remote/assets/icon.woff2", status: http.StatusOK, contentType: "font/woff2", cacheControl: "public, max-age=31536000, immutable", body: "font2"},
		{path: "/remote/assets/icon.woff", status: http.StatusOK, contentType: "font/woff", cacheControl: "public, max-age=31536000, immutable", body: "font"},
		{path: "/remote/assets/icon.ttf", status: http.StatusOK, contentType: "font/ttf", cacheControl: "public, max-age=31536000, immutable", body: "ttf"},
		{path: "/assets/main.js.map", status: http.StatusOK, contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "map"},
		{path: "/remote/assets/remote.js.map", status: http.StatusOK, contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=31536000, immutable", body: "map"},
		{path: "/remote/remoteEntry.js", status: http.StatusOK, contentType: "text/javascript; charset=utf-8", cacheControl: "no-cache", body: "remote"},
		{path: "/dashboard", status: http.StatusOK, contentType: "text/html; charset=utf-8", cacheControl: "no-cache", body: "host"},
		{path: "/remote/remote.html", status: http.StatusNotFound},
		{path: "/remote/@mf-types.d.ts", status: http.StatusNotFound},
		{path: "/remote/@mf-types.zip", status: http.StatusNotFound},
		{path: "/remote/missing.js", status: http.StatusNotFound},
		{path: "/api/v1/missing", status: http.StatusNotFound},
	} {
		t.Run(test.path, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(recorder)
			context.Request = httptest.NewRequest(http.MethodGet, test.path, nil)
			serveWeb(context, files)
			if recorder.Code != test.status {
				t.Fatalf("状态=%d，期望=%d，正文=%s", recorder.Code, test.status, recorder.Body.String())
			}
			if test.contentType != "" && recorder.Header().Get("Content-Type") != test.contentType {
				t.Fatalf("Content-Type=%q，期望=%q", recorder.Header().Get("Content-Type"), test.contentType)
			}
			if test.cacheControl != "" && recorder.Header().Get("Cache-Control") != test.cacheControl {
				t.Fatalf("Cache-Control=%q，期望=%q", recorder.Header().Get("Cache-Control"), test.cacheControl)
			}
			if test.body != "" && recorder.Body.String() != test.body {
				t.Fatalf("正文=%q，期望=%q", recorder.Body.String(), test.body)
			}
		})
	}
}
