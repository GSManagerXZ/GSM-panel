package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/google/uuid"
)

// 部署 handler 必须把 destination 原样交给实例服务：非法值立即按参数错误拒绝，不能退化成默认实例目的地。
func TestDeploymentHandlersPassDestinationToService(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	post := func(path, body string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Origin", "http://example.com")
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.adminSession})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s 期望 %d，实际 %d：%s", path, want, w.Code, w.Body.String())
		}
	}
	steam := func(destination string) string {
		return `{"requestId":"` + uuid.NewString() + `","nodeId":"missing","marketGameId":"steam:Rust","name":"模板","destination":"` + destination + `"}`
	}
	post("/api/v1/game-deployments", steam("bogus"), http.StatusBadRequest)
	post("/api/v1/game-deployments", steam("template"), http.StatusNotFound)

	java := func(destination string) string {
		return `{"requestId":"` + uuid.NewString() + `","nodeId":"missing","instanceName":"模板","core":"vanilla","minecraftVersion":"1.21.4","acceptEula":true,"memory":{"minMb":512,"maxMb":1024},"runtime":{"kind":"managedJdk","environmentId":"jdk"},"instance":{"mode":"pty"},"destination":"` + destination + `"}`
	}
	post("/api/v1/game-deployments/minecraft", java("bogus"), http.StatusBadRequest)
	post("/api/v1/game-deployments/minecraft", java("template"), http.StatusNotFound)

	bedrock := func(destination string) string {
		return `{"requestId":"` + uuid.NewString() + `","nodeId":"missing","instanceName":"模板","serverVersion":"1.21.93.1","acceptEula":true,"settings":{"serverName":"B","levelName":"Bedrock level","gamemode":"survival","difficulty":"easy","maxPlayers":10,"serverPort":19132,"serverPortV6":19133,"transport":"nethernet","onlineMode":true,"allowCheats":false,"allowList":false,"enableLanVisibility":false},"destination":"` + destination + `"}`
	}
	post("/api/v1/game-deployments/minecraft/bedrock", bedrock("bogus"), http.StatusBadRequest)
	post("/api/v1/game-deployments/minecraft/bedrock", bedrock("template"), http.StatusNotFound)
}
