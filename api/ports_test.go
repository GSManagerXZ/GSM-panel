package api

import (
	"slices"
	"testing"
)

func TestNodePortsOpenAPIContract(t *testing.T) {
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range []struct{ path, method, operation string }{
		{"port-pool", "GET", "getNodePortPool"}, {"port-pool", "PUT", "setNodePortPool"},
		{"ports", "GET", "listNodePorts"}, {"port-preview", "POST", "previewNodePorts"},
	} {
		path := spec.Paths.Find("/api/v1/nodes/{nodeId}/" + route.path)
		if path == nil || path.Parameters.GetByInAndName("path", "nodeId") == nil {
			t.Fatalf("节点端口接口缺少路径或 nodeId 参数：%s", route.path)
		}
		op := path.GetOperation(route.method)
		if op == nil || op.OperationID != route.operation || op.Responses.Value("200") == nil {
			t.Fatalf("节点端口接口缺少操作名或成功响应：%s %s", route.method, route.path)
		}
		if op.Security == nil || len(*op.Security) != 1 || len((*op.Security)[0]) != 1 {
			t.Fatalf("节点端口直接 REST 接口必须使用面板会话：%s", route.operation)
		}
		if _, ok := (*op.Security)[0]["sessionCookie"]; !ok {
			t.Fatalf("节点端口接口未声明会话 Cookie：%s", route.operation)
		}
		if route.method != "GET" && (op.RequestBody == nil || !op.RequestBody.Value.Required) {
			t.Fatalf("节点端口写入或预览未要求请求体：%s", route.operation)
		}
	}
	pool := spec.Components.Schemas["NodePortPool"].Value
	for _, field := range []string{"version", "tcp", "udp"} {
		if !slices.Contains(pool.Required, field) || pool.Properties[field] == nil {
			t.Errorf("保存端口池必须完整提交 %s", field)
		}
	}
	// displayHost 已移至节点接入信息：保留旧兼容字段，但省略须保留原值，不能再要求提交。
	if pool.Properties["displayHost"] == nil || slices.Contains(pool.Required, "displayHost") {
		t.Error("displayHost 应为可选旧兼容字段，省略保留原值")
	}
	mapping := spec.Components.Schemas["InstancePort"].Value
	if mapping.Properties["autoHostPort"] == nil || slices.Contains(mapping.Required, "hostPort") {
		t.Error("自动分配宿主端口必须允许省略 hostPort")
	}
	if spec.Components.Schemas["InstanceEditInput"].Value.Properties["portChanges"] == nil {
		t.Error("实例编辑缺少显式端口变更字段")
	}
	view := spec.Components.Schemas["InstanceView"].Value
	for _, field := range []string{"connections", "portAssignments"} {
		if view.Properties[field] == nil {
			t.Errorf("实例详情缺少 %s", field)
		}
	}
}
