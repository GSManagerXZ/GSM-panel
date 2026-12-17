package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestMinecraftSessionAndExplicitEULABoundary(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	const root = "/api/v1/game-deployments/minecraft"
	f.get(t, root+"/environment?nodeId=missing", f.userSession, 403)
	f.get(t, root+"/environment?nodeId=missing", f.adminSession, 404)
	f.get(t, root+"/catalog?nodeId=missing&core=forge", "", 401)
	f.get(t, root+"/operations/44444444-4444-4444-8444-444444444444", f.adminSession, 404)
	const eula = `{"requestId":"44444444-4444-4444-8444-444444444444","nodeId":"node","core":"vanilla","minecraftVersion":"1.21.4","memory":{"minMb":1024,"maxMb":2048},"instanceName":"Minecraft","directory":"/srv/mc","acceptEula":false}`
	for _, tc := range []struct {
		session, origin, body, fragment string
		want                            int
	}{
		{f.userSession, "http://example.com", eula, "", 403},
		{f.adminSession, "http://elsewhere.invalid", eula, "", 403},
		{f.adminSession, "http://example.com", eula, "EULA", 400},
		{f.adminSession, "http://example.com", `{"installerUrl":"https://example.invalid/jar"}`, "未声明字段", 400},
	} {
		req := httptest.NewRequest(http.MethodPost, root, strings.NewReader(tc.body))
		req.Header.Set("Origin", tc.origin)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: tc.session})
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, req)
		if w.Code != tc.want || !strings.Contains(w.Body.String(), tc.fragment) {
			t.Fatal(w.Code, w.Body)
		}
	}
	if rows, err := f.app.Audit.List(t.Context(), 0, 0, 10); err != nil || len(rows) != 0 {
		t.Fatal("只读或未受理的请求不记业务审计", rows, err)
	}
}

func TestMinecraftModPresetRoutesBindOptionalVersion(t *testing.T) {
	f := newDownloadFixture(t)
	f.app.Instances = instances.New(f.app.Store, nil, f.app.Audit, f.app.Logger)
	ctx := t.Context()
	if err := f.app.Store.AddNode(ctx, store.Node{ID: "node", Name: "节点"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	save := func(id, remote, extra string) {
		t.Helper()
		record := `{"ID":"` + id + `","NodeID":"node","Provider":"process.native","RemoteID":"` + remote + `","Name":"手工实例","Mode":"native","Version":1,"gamePresetId":"builtin:purpur","WorkDir":"/srv/game"` + extra + `}`
		if err := f.app.Store.SaveInstance(ctx, id, "node", "process.native", remote, []byte(record)); err != nil {
			t.Fatal(err)
		}
	}
	const id, remote = "50000000-0000-4000-8000-000000000010", "60000000-0000-4000-8000-000000000010"
	save(id, remote, "")
	root := func(id string) string { return "/api/v1/instances/" + id + "/minecraft" }
	// 没有节点连接时如实说明原因，但仍按预设给出核心和目标目录。
	if body := f.get(t, root(id)+"/maintenance", f.adminSession, 200).Body.String(); !strings.Contains(body, `"core":"purpur"`) ||
		!strings.Contains(body, `"folder":"plugins"`) || !strings.Contains(body, `"eligible":false`) || !strings.Contains(body, "离线") {
		t.Fatal(body)
	}
	// 未分配的普通用户仍不能访问；预设匹配不改变既有授权。
	f.get(t, root(id)+"/maintenance", f.userSession, 404)
	f.get(t, root(id)+"/mods/catalog?source=modrinth&query=Example&minecraftVersion=1.21.1", f.userSession, 404)
	for path, fragment := range map[string]string{
		"/mods/catalog?source=modrinth&query=Example&minecraftVersion=1.21.1":        "离线",
		"/mods/catalog?source=modrinth&query=Example":                                "离线",
		"/mods/versions?projectId=example&minecraftVersion=1.21.1":                   "离线",
		"/mods/catalog?source=modrinth&query=Example&minecraftVersion=bad%20version": "格式无效",
	} {
		if body := f.get(t, root(id)+path, f.adminSession, 400).Body.String(); !strings.Contains(body, fragment) {
			t.Fatalf("%s 应返回 %s：%s", path, fragment, body)
		}
	}
	if body := f.get(t, "/api/v1/instances/"+id, f.adminSession, 200).Body.String(); !strings.Contains(body, `"minecraftCore":"purpur"`) {
		t.Fatal("详情按预设显示加载器", body)
	}
	// 删除中或没有有效远端实例编号的实例提前阻断，不访问节点；详情也不显示加载器。
	const deleting, deletingRemote = "50000000-0000-4000-8000-000000000011", "60000000-0000-4000-8000-000000000011"
	save(deleting, deletingRemote, `,"Deleting":true`)
	const detached, detachedRemote = "50000000-0000-4000-8000-000000000012", "60000000-0000-4000-8000-000000000012"
	save(detached, detachedRemote, "")
	// 直接改写库内记录：面板不允许经正常入口把实例改成无效的远端编号。
	if err := f.app.Store.UpdateInstance(ctx, detached, "node", "process.native", detachedRemote,
		[]byte(`{"ID":"`+detached+`","NodeID":"node","Provider":"process.native","RemoteID":"not-a-uuid","Name":"手工实例","Mode":"native","Version":1,"gamePresetId":"builtin:purpur","WorkDir":"/srv/game"}`)); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, fragment string }{{deleting, "正在删除"}, {detached, "尚未关联"}} {
		if body := f.get(t, root(tc.id)+"/maintenance", f.adminSession, 200).Body.String(); !strings.Contains(body, `"eligible":false`) ||
			!strings.Contains(body, `"canInstall":false`) || !strings.Contains(body, tc.fragment) {
			t.Fatalf("%s 的预检须说明不能安装的原因：%s", tc.id, body)
		}
		if body := f.get(t, root(tc.id)+"/mods/catalog?source=modrinth&query=Example&minecraftVersion=1.21.1", f.adminSession, 400).Body.String(); !strings.Contains(body, tc.fragment) {
			t.Fatalf("%s 的搜索须被阻断：%s", tc.id, body)
		}
		if body := f.get(t, "/api/v1/instances/"+tc.id, f.adminSession, 200).Body.String(); strings.Contains(body, `"minecraftCore"`) {
			t.Fatalf("%s 的详情不应显示模组入口：%s", tc.id, body)
		}
	}
}
