package assistant

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// 模板异步受理统一按原 requestId 用 getInstanceOperation 查证；模板文件操作走节点/模板绑定的文件回执。
func TestAssistantTemplateAcceptedTaskUsesOriginalNumber(t *testing.T) {
	const opID = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const node, template, instance = "node-a", "11111111-2222-4333-8444-555555555555", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	s := New(nil, nil, nil, nil, []Tool{
		{Name: "getInstanceOperation", Method: http.MethodGet},
		{Name: "getInstanceTemplateFileOperation", Method: http.MethodGet},
	}, "")
	tests := []struct {
		name      string
		tool      string
		args      string
		wantRead  string
		wantPath  map[string]string
		wantWait  bool
		wantMatch map[string]string
	}{
		{
			name: "新建空模板", tool: "createEmptyInstanceTemplate",
			args:     `{"pathParams":{"nodeId":"` + node + `"},"body":{"requestId":"` + opID + `","name":"空模板"}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "从模板创建实例", tool: "createInstanceFromTemplate",
			args:     `{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"` + opID + `","nodeId":"` + node + `","templateVersion":3}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "克隆实例为模板", tool: "cloneInstanceToTemplate",
			args:     `{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"` + opID + `","name":"克隆模板"}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "删除模板", tool: "deleteInstanceTemplate",
			args:     `{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"` + opID + `","confirmation":"preview"}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "预览更新影响", tool: "previewInstanceTemplateMaintenance",
			args:     `{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"` + opID + `","mode":"update"}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "按模板维护实例", tool: "maintainInstanceTemplate",
			args:     `{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"` + opID + `","mode":"reinstall","confirmed":true,"instanceVersion":1,"templateVersion":2}}`,
			wantRead: "getInstanceOperation", wantPath: map[string]string{"op": opID}, wantWait: true,
		},
		{
			name: "提交模板文件操作", tool: "submitInstanceTemplateFileOperation",
			args:     `{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"` + opID + `","action":"copy"}}`,
			wantRead: "getInstanceTemplateFileOperation", wantWait: true,
			wantPath: map[string]string{"nodeId": node, "templateId": template, "op": opID},
		},
		{
			// 不带模板编号的请求不能拼出错误路径自动等待。
			name: "模板文件操作缺模板编号", tool: "submitInstanceTemplateFileOperation",
			args:     `{"pathParams":{"nodeId":"` + node + `"},"body":{"requestId":"` + opID + `"}}`,
			wantRead: "getInstanceTemplateFileOperation", wantWait: false,
		},
		{
			// 一次性的「提交即完成」场景：200 不进入等待。
			name: "普通模板读取不等待", tool: "createEmptyInstanceTemplate",
			args:     `{"pathParams":{"nodeId":"` + node + `"},"body":{"requestId":"` + opID + `","name":"x"}}`,
			wantRead: "", wantWait: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			call := ToolCall{Name: tc.tool, Arguments: json.RawMessage(tc.args)}
			p := &pendingInteraction{calls: []ToolCall{call}}
			status := http.StatusAccepted
			body := json.RawMessage(`{"id":"` + opID + `","instanceId":"","status":"pending"}`)
			if tc.tool == "previewInstanceTemplateMaintenance" {
				p.targetID = instance
				body = json.RawMessage(`{"id":"` + opID + `","instanceId":"` + instance + `","status":"pending","action":"previewInstanceTemplateMaintenance"}`)
			}
			if tc.wantRead == "" {
				status, body = http.StatusOK, json.RawMessage(`{"id":"`+opID+`","status":"completed"}`)
			}
			out := PanelResult{HTTPStatus: status, Body: body}
			w := s.awaitAcceptedTask(p, call.Arguments, out, func(s string) string { return s })
			if !tc.wantWait {
				if w != nil {
					t.Fatalf("不应进入原号等待：%+v", w)
				}
				return
			}
			if w == nil {
				t.Fatal("受理后应按原编号等待")
			}
			if w.read != tc.wantRead || w.view.RequestID != opID {
				t.Fatalf("等待读回执工具或编号错误：read=%s request=%s", w.read, w.view.RequestID)
			}
			var args struct {
				PathParams map[string]string `json:"pathParams"`
			}
			if err := json.Unmarshal(w.args, &args); err != nil {
				t.Fatalf("等待参数不是合法 JSON：%v %s", err, w.args)
			}
			if len(args.PathParams) != len(tc.wantPath) {
				t.Fatalf("等待参数应只含原查询编号：%v，期望 %v", args.PathParams, tc.wantPath)
			}
			for k, v := range tc.wantPath {
				if args.PathParams[k] != v {
					t.Fatalf("等待参数 %s=%q，期望 %q", k, args.PathParams[k], v)
				}
			}
		})
	}
}

// 部署回执按目的地分开核对：模板回执只认 templateId，不要求 instanceId、不建立实例入口。
func TestAssistantTemplateDeploymentReceiptIsNotAnInstance(t *testing.T) {
	const opID = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const node = "node-a"
	const instanceID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	identity := func(s string) string { return s }
	for _, tc := range []struct {
		name       string
		tool, read string
		args       string
		receipt    string
		wantStatus string
		wantLinks  int
		wantNotice string
		extraRead  func(t *testing.T, name string) PanelResult
	}{
		{
			name: "Steam 模板部署成功", tool: "deploySteamGame", read: "getSteamDeploymentOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `","destination":"template"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"template","templateId":"` + opID + `"}`,
			wantStatus: "success",
		},
		{
			name: "Minecraft 模板部署成功", tool: "deployMinecraftGame", read: "getMinecraftOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `","destination":"template"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"template","templateId":"` + opID + `"}`,
			wantStatus: "success",
		},
		{
			name: "模板回执缺少模板编号", tool: "deploySteamGame", read: "getSteamDeploymentOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `","destination":"template"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"template"}`,
			wantStatus: "error", wantNotice: "模板",
		},
		{
			name: "模板回执又带实例编号应拒绝", tool: "deploySteamGame", read: "getSteamDeploymentOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `","destination":"template"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"template","templateId":"` + opID + `","instanceId":"` + instanceID + `"}`,
			wantStatus: "error", wantNotice: "模板",
		},
		{
			name: "实例目的地缺少实例编号", tool: "deploySteamGame", read: "getSteamDeploymentOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"instance"}`,
			wantStatus: "error", wantNotice: "实例",
		},
		{
			name: "实例目的地成功仍要求实例编号", tool: "deploySteamGame", read: "getSteamDeploymentOperation",
			args:       `{"body":{"requestId":"` + opID + `","nodeId":"` + node + `"}}`,
			receipt:    `{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"succeeded","destination":"instance","instanceId":"` + instanceID + `"}`,
			wantStatus: "success", wantLinks: 1,
			extraRead: func(t *testing.T, name string) PanelResult {
				if name != "getInstance" {
					t.Fatalf("实例结果应读取实例入口：%s", name)
				}
				return PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"id":"` + instanceID + `","nodeId":"` + node + `","name":"实例"}`)}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := New(nil, nil, nil, nil, []Tool{
				{Name: tc.read, Method: http.MethodGet},
				{Name: "getInstance", Method: http.MethodGet},
			}, "")
			call := ToolCall{Name: tc.tool, Arguments: json.RawMessage(tc.args)}
			p := &pendingInteraction{calls: []ToolCall{call}}
			w := s.awaitAcceptedTask(p, call.Arguments, PanelResult{HTTPStatus: http.StatusAccepted,
				Body: json.RawMessage(`{"operationId":"` + opID + `","nodeId":"` + node + `","phase":"pending","destination":"template"}`)}, identity)
			if w == nil {
				t.Fatal("部署受理后应等待原号")
			}
			w.activity = ToolActivity{ID: "call-1", Name: tc.tool, Status: "waiting"}
			w.next = time.Now().Add(-time.Second)
			s.mcp = func(ctx context.Context, _ Binding, name string, _ json.RawMessage, _ *PowerApproval) PanelResult {
				switch name {
				case tc.read:
					return PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(tc.receipt)}
				default:
					if tc.extraRead == nil {
						t.Fatalf("模板回执不应读取其他入口：%s", name)
					}
					return tc.extraRead(t, name)
				}
			}
			c := &conversation{task: w, history: []Message{{Role: "assistant", ToolCallID: "call-1", Text: `{"submission":{}}`}}}
			reply := &TurnReply{}
			s.pollTask(context.Background(), Binding{}, c, reply, identity)
			if c.task != nil {
				t.Fatalf("终态后应结束等待：%+v", c.task)
			}
			if len(reply.Tools) != 1 || reply.Tools[0].Status != tc.wantStatus {
				t.Fatalf("工具状态=%v，期望 %s", reply.Tools, tc.wantStatus)
			}
			if len(reply.Links) != tc.wantLinks {
				t.Fatalf("链接数=%d，期望 %d", len(reply.Links), tc.wantLinks)
			}
			if tc.wantNotice != "" && !strings.Contains(reply.Notice, tc.wantNotice) {
				t.Fatalf("提示应说明未核实原因：%q", reply.Notice)
			}
			if tc.wantNotice == "" && reply.Notice != "" {
				t.Fatalf("成功时不应提示待核查：%q", reply.Notice)
			}
			if tc.wantStatus == "success" && !strings.Contains(c.history[0].Text, "taskResult") {
				t.Fatalf("终态回执应归入原工具结果：%s", c.history[0].Text)
			}
		})
	}
}

// 从模板创建实例的终态必须取得新实例编号；仅有 completed 不算成功。
func TestAssistantCreateInstanceFromTemplateRequiresInstanceID(t *testing.T) {
	const opID = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const node = "node-a"
	const instanceID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	for _, tc := range []struct {
		name       string
		operation  string
		wantStatus string
	}{
		{"completed 且取得实例编号", `{"id":"` + opID + `","instanceId":"` + instanceID + `","status":"completed"}`, "success"},
		{"completed 但实例编号为空", `{"id":"` + opID + `","instanceId":"","status":"completed"}`, "error"},
		{"completed 但实例编号不可信", `{"id":"` + opID + `","instanceId":"bad/../id","status":"completed"}`, "error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := New(nil, nil, nil, nil, []Tool{{Name: "getInstanceOperation", Method: http.MethodGet}, {Name: "getInstance", Method: http.MethodGet}}, "")
			call := ToolCall{Name: "createInstanceFromTemplate", Arguments: json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"11111111-2222-4333-8444-555555555555"},"body":{"requestId":"` + opID + `","templateVersion":1}}`)}
			p := &pendingInteraction{calls: []ToolCall{call}}
			w := s.awaitAcceptedTask(p, call.Arguments, PanelResult{HTTPStatus: http.StatusAccepted, Body: json.RawMessage(`{"id":"` + opID + `","status":"pending"}`)}, func(s string) string { return s })
			if w == nil {
				t.Fatal("从模板创建实例受理后应等待原号")
			}
			w.activity = ToolActivity{ID: "call-1", Name: call.Name, Status: "waiting"}
			w.next = time.Now().Add(-time.Second)
			s.mcp = func(ctx context.Context, _ Binding, name string, _ json.RawMessage, _ *PowerApproval) PanelResult {
				if name == "getInstanceOperation" {
					return PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(tc.operation)}
				}
				if name == "getInstance" {
					return PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"id":"` + instanceID + `","nodeId":"` + node + `","name":"新实例"}`)}
				}
				t.Fatalf("不应调用 %s", name)
				return PanelResult{}
			}
			c := &conversation{task: w, history: []Message{{Role: "assistant", ToolCallID: "call-1", Text: `{"submission":{}}`}}}
			reply := &TurnReply{}
			s.pollTask(context.Background(), Binding{}, c, reply, func(s string) string { return s })
			if len(reply.Tools) != 1 || reply.Tools[0].Status != tc.wantStatus {
				t.Fatalf("工具状态=%v，期望 %s", reply.Tools, tc.wantStatus)
			}
			if tc.wantStatus == "success" && len(reply.Links) != 1 {
				t.Fatalf("新实例应给出站内入口：%+v", reply.Links)
			}
			if tc.wantStatus == "error" && reply.Notice == "" {
				t.Fatal("缺少实例编号时应提示核对原号")
			}
		})
	}
}

// 模板文件操作完成条件与实例文件操作一致；按节点/模板/原号查证，不重发。
func TestAssistantTemplateFileOperationTerminalReceipt(t *testing.T) {
	const opID = "980d06fd-9245-45fd-980f-84d2668bcf13"
	const node, template = "node-a", "11111111-2222-4333-8444-555555555555"
	s := New(nil, nil, nil, nil, []Tool{{Name: "getInstanceTemplateFileOperation", Method: http.MethodGet}}, "")
	call := ToolCall{Name: "submitInstanceTemplateFileOperation", Arguments: json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"` + opID + `","action":"copy"}}`)}
	p := &pendingInteraction{calls: []ToolCall{call}}
	w := s.awaitAcceptedTask(p, call.Arguments, PanelResult{HTTPStatus: http.StatusAccepted, Body: json.RawMessage(`{"id":"` + opID + `","status":"pending"}`)}, func(s string) string { return s })
	if w == nil {
		t.Fatal("模板文件操作受理后应等待原号")
	}
	w.activity = ToolActivity{ID: "call-1", Name: call.Name, Status: "waiting"}
	w.next = time.Now().Add(-time.Second)
	reads := 0
	s.mcp = func(ctx context.Context, _ Binding, name string, args json.RawMessage, _ *PowerApproval) PanelResult {
		if name != "getInstanceTemplateFileOperation" {
			t.Fatalf("不应调用 %s", name)
		}
		reads++
		var in struct{ PathParams map[string]string }
		if json.Unmarshal(args, &in) != nil || in.PathParams["nodeId"] != node || in.PathParams["templateId"] != template || in.PathParams["op"] != opID {
			t.Fatalf("只应按原节点/模板/操作编号核对：%s", args)
		}
		return PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"id":"` + opID + `","status":"completed"}`)}
	}
	c := &conversation{task: w, history: []Message{{Role: "assistant", ToolCallID: "call-1", Text: `{"submission":{}}`}}}
	reply := &TurnReply{}
	s.pollTask(context.Background(), Binding{}, c, reply, func(s string) string { return s })
	if reads != 1 || c.task != nil || len(reply.Tools) != 1 || reply.Tools[0].Status != "success" {
		t.Fatalf("模板文件操作应完成并只查一次原号：reads=%d task=%+v reply=%+v", reads, c.task, reply)
	}
}

// 模板预览确认值只以别名交给模型；批准时才换回真实确认值，且绑定原预览的目标与模式。
func TestAssistantTemplatePreviewConfirmationBinding(t *testing.T) {
	const node, template, instance = "node-a", "11111111-2222-4333-8444-555555555555", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	redact := func(s string) string { return s }
	t.Run("删除模板预览", func(t *testing.T) {
		c := &conversation{}
		body := map[string]any{"confirmation": "real-delete-confirmation", "expiresAt": "2026-01-01T00:00:00Z", "templateName": "模板 A", "workDir": "/srv/tpl", "instanceCount": float64(1)}
		in, ok := parsePanelArguments(json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"version":2}}`))
		if !ok {
			t.Fatal("参数应可解析")
		}
		c.savePreview("previewDeleteInstanceTemplate", body, in, redact)
		alias, _ := body["confirmation"].(string)
		if alias == "" || alias == "real-delete-confirmation" {
			t.Fatalf("模型不应看到真实确认值：%v", body)
		}
		// 用真实确认值冒充别名必须失败。
		call := ToolCall{Name: "deleteInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","confirmation":"real-delete-confirmation"}}`)}
		bad, _ := parsePanelArguments(call.Arguments)
		if _, _, ok := c.approvalArguments(call, bad); ok {
			t.Fatal("真实确认值未被当成预览别名时必须拒绝")
		}
		// 正确别名换回真实值，并保留目标。
		approve := ToolCall{Name: "deleteInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"` + template + `"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","confirmation":"` + alias + `"}}`)}
		got, _ := parsePanelArguments(approve.Arguments)
		preview, prepared, ok := c.approvalArguments(approve, got)
		if !ok || !strings.Contains(string(prepared), `"confirmation":"real-delete-confirmation"`) || preview == "" {
			t.Fatalf("批准时应换回真实确认值并给出已核实预览：%v %s", ok, prepared)
		}
		// 换了模板编号的确认必须拒绝。
		other := ToolCall{Name: "deleteInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"nodeId":"` + node + `","templateId":"22222222-2222-4333-8444-555555555555"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","confirmation":"` + alias + `"}}`)}
		inOther, _ := parsePanelArguments(other.Arguments)
		if _, _, ok := c.approvalArguments(other, inOther); ok {
			t.Fatal("确认值绑定原模板，换目标必须拒绝")
		}
	})
	t.Run("维护实例预览", func(t *testing.T) {
		c := &conversation{}
		const previewID = "11111111-2222-4333-8444-555555555555"
		out := PanelResult{HTTPStatus: 200, Body: json.RawMessage(`{"id":"` + previewID + `","instanceId":"` + instance + `","action":"previewInstanceTemplateMaintenance","status":"completed","templatePreview":{"confirmation":"real-maint-confirmation","expiresAt":"` + time.Now().Add(time.Minute).Format(time.RFC3339) + `","templateName":"模板 A","workDir":"/srv/instance"}}`)}
		result := c.resultForCall(ToolCall{Name: "getInstanceOperation", Arguments: json.RawMessage(`{"pathParams":{"op":"` + previewID + `"}}`)}, out, redact)
		var alias string
		for key := range c.previews {
			alias = key
		}
		if alias == "" || strings.Contains(result, "real-maint-confirmation") || !strings.Contains(result, alias) {
			t.Fatalf("原号查询应只返回确认别名：%s", result)
		}
		approve := ToolCall{Name: "maintainInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","mode":"update","confirmation":"` + alias + `"}}`)}
		got, _ := parsePanelArguments(approve.Arguments)
		if _, prepared, ok := c.approvalArguments(approve, got); !ok || !strings.Contains(string(prepared), `"confirmation":"real-maint-confirmation"`) {
			t.Fatalf("批准时应换回真实确认值：%v %s", ok, prepared)
		}
		// 模式与预览不一致必须拒绝（避免按 update 预览却执行 reinstall）。
		wrongMode := ToolCall{Name: "maintainInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","mode":"reinstall","confirmed":true,"confirmation":"` + alias + `"}}`)}
		inWrong, _ := parsePanelArguments(wrongMode.Arguments)
		if _, _, ok := c.approvalArguments(wrongMode, inWrong); ok {
			t.Fatal("维护确认值绑定预览模式，换模式必须拒绝")
		}
		reinstall := ToolCall{Name: "maintainInstanceTemplate", Arguments: json.RawMessage(`{"pathParams":{"id":"` + instance + `"},"body":{"requestId":"980d06fd-9245-45fd-980f-84d2668bcf13","mode":"reinstall","confirmed":true,"instanceVersion":1,"templateVersion":2}}`)}
		inReinstall, _ := parsePanelArguments(reinstall.Arguments)
		if _, _, ok := c.approvalArguments(reinstall, inReinstall); !ok {
			t.Fatal("重装应能不经影响预览申请人工确认")
		}
	})
}
