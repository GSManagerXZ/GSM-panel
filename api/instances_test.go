package api

import (
	"strings"
	"testing"
)

func TestInstanceStorageQuotaOpenAPI(t *testing.T) {
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	path := spec.Paths.Find("/api/v1/instances/{id}/storage-quota")
	if path == nil || path.Put == nil || path.Put.OperationID != "setInstanceStorageQuota" || path.Put.Extensions["x-mcp-tool"] != path.Put.OperationID {
		t.Fatal("仅调额接口须显示声明 MCP 契约")
	}
	input := path.Put.RequestBody.Value.Content.Get("application/json").Schema.Value
	if err := input.VisitJSON(map[string]any{"version": float64(7), "storageQuotaMb": nil}); err != nil {
		t.Fatalf("允许显式清空配额：%v", err)
	}
	for _, value := range []map[string]any{
		{"version": float64(7)},
		{"version": float64(7), "storageQuotaMb": 0.0},
		{"version": float64(7), "storageQuotaMb": 1.5},
		{"version": float64(7), "storageQuotaMb": 50.0, "restart": true},
	} {
		if err := input.VisitJSON(value); err == nil {
			t.Fatalf("不应接受无限额字段、非法限额或额外配置：%+v", value)
		}
	}
}

func TestInstanceOpenAPIContract(t *testing.T) {
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	if err := spec.Validate(t.Context()); err != nil {
		t.Fatal(err)
	}
	config := spec.Components.Schemas["InstanceConfig"].Value
	mount := spec.Components.Schemas["InstanceMount"].Value
	if config.Properties["startCommand"] == nil || !config.Properties["program"].Value.WriteOnly || !config.Properties["args"].Value.WriteOnly || !mount.Properties["useWorkDir"].Value.WriteOnly {
		t.Fatal("实例契约未区分启动命令、旧参数和工作目录挂载引用")
	}
	listOp := spec.Paths.Find("/api/v1/instances").Get
	for _, name := range []string{"page", "pageSize", "query"} {
		if listOp.Parameters.GetByInAndName("query", name) == nil {
			t.Errorf("GET /api/v1/instances 缺少查询参数 %s", name)
		}
	}
	if pageSize := listOp.Parameters.GetByInAndName("query", "pageSize"); pageSize == nil || pageSize.Schema.Value.Default != float64(20) {
		t.Errorf("GET /api/v1/instances pageSize 默认值须为 20")
	}
	listSchema := spec.Components.Schemas["InstanceListPage"].Value
	for _, prop := range []string{"instances", "page", "pageSize", "total", "totalPages", "summary"} {
		if listSchema == nil || listSchema.Properties[prop] == nil {
			t.Errorf("InstanceListPage 缺少字段 %s", prop)
		}
	}
	for _, route := range []struct{ path, method, status string }{
		{"/instances", "GET", "200"}, {"/instances", "POST", "202"},
		{"/instances/{id}", "GET", "200"}, {"/instances/{id}", "PUT", "202"},
		{"/instances/{id}/assignment", "PUT", "200"}, {"/instances/{id}/power", "POST", "202"},
		{"/instances/power", "POST", "202"}, {"/instance-power-batches/{id}", "GET", "200"},
		{"/instances/{id}/delete-preview", "POST", "200"}, {"/instances/{id}/delete", "POST", "202"},
		{"/instance-operations/{op}", "GET", "200"},
		{"/nodes/{nodeId}/instance-options", "GET", "200"}, {"/nodes/{nodeId}/instance-options", "PUT", "200"},
		{"/nodes/{nodeId}/instance-directories", "GET", "200"},
		{"/instances/{id}/terminal", "GET", "101"}, {"/instances/{id}/resources", "GET", "101"},
	} {
		item := spec.Paths.Find("/api/v1" + route.path)
		if item == nil {
			t.Errorf("缺少实例路径 %s", route.path)
			continue
		}
		op := item.GetOperation(route.method)
		if op == nil || op.Responses.Value(route.status) == nil {
			t.Errorf("%s %s 缺少状态 %s", route.method, route.path, route.status)
			continue
		}
		if op.Security == nil || len(*op.Security) != 1 || len((*op.Security)[0]) != 1 {
			t.Errorf("%s %s 必须只接受面板会话", route.method, route.path)
		} else if _, ok := (*op.Security)[0]["sessionCookie"]; !ok {
			t.Errorf("%s %s 未声明会话 Cookie", route.method, route.path)
		}
		if route.status == "101" {
			run := item.Parameters.GetByInAndName("query", "runId")
			if run == nil || !run.Required || !strings.Contains(op.Description, "同源 Origin") {
				t.Errorf("%s 缺少运行代次或同源约束", route.path)
			}
		}
	}
}

func TestMinecraftBackup409ResponseSchemaAcceptsLimitAndConflict(t *testing.T) {
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	op := spec.Paths.Find("/api/v1/instances/{id}/minecraft/saves/backups").Post
	if op == nil || op.Responses.Value("409") == nil {
		t.Fatal("createMinecraftBackup 缺少 409 响应声明")
	}
	schema := op.Responses.Value("409").Value.Content.Get("application/json").Schema.Value
	for _, body := range []map[string]any{
		{"error": "备份数量已达上限，请先删除旧备份", "code": "backup_limit_reached", "used": 10, "limit": 10},
		{"error": "存档操作冲突，请刷新后重试"},
	} {
		if err := schema.VisitJSON(body); err != nil {
			t.Fatalf("409 响应 schema 必须兼容：%+v，%v", body, err)
		}
	}
	if err := schema.VisitJSON(map[string]any{"error": "x", "code": "other", "used": 1, "limit": 1}); err == nil {
		t.Fatal("未知 code 不得通过 backup_limit_reached 兼容 schema")
	}
}
