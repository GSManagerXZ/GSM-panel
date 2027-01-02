package assistant

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestAssistantDefaultDirectoryUsesNodeSuggestionAndPreservesExplicitPath(t *testing.T) {
	const suggestion = `D:\游戏\suggested-name`
	var options int
	s := New(nil, nil, nil, func(_ context.Context, _ Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		options++
		if name != "getNodeInstanceOptions" || !strings.Contains(string(args), `"nodeId":"windows-node"`) {
			t.Fatalf("目录建议应读取目标 Windows 节点：%s %s", name, args)
		}
		return PanelResult{HTTPStatus: 200, Body: json.RawMessage(toolOutput(directoryDefault{
			NodeID: "windows-node", OS: "windows", DirectoryBinding: true, BasePath: `D:\游戏`, SuggestedPath: suggestion,
		}))}
	}, []Tool{{Name: "getNodeInstanceOptions", Method: http.MethodGet}}, "")
	c := &conversation{}
	redact := func(s string) string { return s }
	first := ToolCall{Name: "createInstance", Arguments: json.RawMessage(`{"body":{"nodeId":"windows-node","requestId":"first","workDir":""}}`)}
	retry := ToolCall{Name: first.Name, Arguments: json.RawMessage(`{"body":{"nodeId":"windows-node","requestId":"retry","createDirectory":true}}`)}
	for _, call := range []*ToolCall{&first, &retry} {
		in, _ := parsePanelArguments(call.Arguments)
		dir, msg := s.applyDirectoryDefault(t.Context(), Binding{}, c, call, in, redact)
		updated, ok := parsePanelArguments(call.Arguments)
		if dir != suggestion || msg != "" || !ok || updated.Body["createDirectory"] != true ||
			updated.Body["workDir"] != suggestion || updated.Body["directoryView"] != nil {
			t.Fatal("Windows 默认目录应使用节点给出的独立宿主路径", dir, msg, string(call.Arguments))
		}
	}
	if options != 1 || decisionKey(first) != decisionKey(retry) {
		t.Fatal("更换请求号不能生成第二个目录绕过重复确认")
	}
	for _, name := range []string{"createInstance", "deployMinecraftGame", "deployMinecraftBedrockServer", "deploySteamGame", "editInstance"} {
		body := `{"body":{"nodeId":"no-query","workDir":"D:\\custom","directory":"D:\\custom"}}`
		call := ToolCall{Name: name, Arguments: json.RawMessage(body)}
		in, _ := parsePanelArguments(call.Arguments)
		if dir, msg := s.applyDirectoryDefault(t.Context(), Binding{}, c, &call, in, redact); dir != "" || msg != "" || string(call.Arguments) != body || options != 1 {
			t.Fatal("明确指定的目录和既有实例不应被改填", name, msg)
		}
	}
}

func TestOnlyAssistantToolAllowsOmittingDirectory(t *testing.T) {
	const schema = `{"properties":{"body":{"required":["requestId","workDir","createDirectory"]}}}`
	tool := Tool{Name: "createInstance", Schema: json.RawMessage(schema)}
	s := New(nil, nil, nil, nil, []Tool{tool}, "")
	if string(tool.Schema) != schema || string(s.catalog[tool.Name].Schema) != `{"properties":{"body":{"required":["requestId"]}}}` {
		t.Fatal("仅内置助手放宽自动填入的字段，公共工具契约和其他必填参数不变")
	}
}

// 模板部署目的地不创建实例目录，自动目录不得写入模板请求（否则服务端会按目录字段拒绝）。
func TestAssistantTemplateDeploymentSkipsAutomaticDirectory(t *testing.T) {
	var options int
	s := New(nil, nil, nil, func(context.Context, Binding, string, json.RawMessage, *PowerApproval) PanelResult {
		options++
		return PanelResult{}
	}, []Tool{{Name: "getNodeInstanceOptions", Method: http.MethodGet}}, "")
	c := &conversation{}
	redact := func(s string) string { return s }
	for _, name := range []string{"deploySteamGame", "deployMinecraftGame", "deployMinecraftBedrockServer"} {
		body := `{"body":{"nodeId":"linux-node","requestId":"r1","destination":"template","name":"模板"}}`
		call := ToolCall{Name: name, Arguments: json.RawMessage(body)}
		in, _ := parsePanelArguments(call.Arguments)
		dir, msg := s.applyDirectoryDefault(t.Context(), Binding{}, c, &call, in, redact)
		updated, _ := parsePanelArguments(call.Arguments)
		if dir != "" || msg != "" || string(call.Arguments) != body || options != 0 ||
			updated.Body["directory"] != nil || updated.Body["directoryView"] != nil || updated.Body["directoryGeneration"] != nil {
			t.Fatalf("%s 模板目的地不应查询或填入工作目录：%v %q %s", name, msg, dir, call.Arguments)
		}
	}
}
