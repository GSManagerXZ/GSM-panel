package assistant

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestAssistantHistoryEncryptedAndRetainedAcrossStartup(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "panel.sqlite")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	u, err := db.CreateUser("history-user", "fixture-password-1", "user")
	if err != nil {
		t.Fatal(err)
	}
	vault, err := OpenVault(filepath.Join(dir, "assistant-seal.key"))
	if err != nil {
		t.Fatal(err)
	}
	s := New(db, vault, nil, nil, nil, "")
	ctx := t.Context()
	var first, last string
	for i := range 101 {
		id := uuid.NewString()
		if i == 0 {
			first = id
		}
		last = id
		c := &conversation{owner: Owner{UserID: u.ID}}
		if err := s.archive(ctx, c, id, HistoryEntry{UserMessage: fmt.Sprintf("原问题 %d", i), Messages: []string{"已显示给用户的回复"}}); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := db.AssistantHistory(ctx, u.ID, last)
	if err != nil || bytes.Contains(raw.Title, []byte("原问题")) || bytes.Contains(raw.Entries, []byte("已显示")) {
		t.Fatal("归档正文和标题应加密", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	secondDB, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = secondDB.Close() })
	s = New(secondDB, vault, nil, nil, nil, "")
	list, err := s.ListHistory(ctx, u.ID)
	if err != nil || len(list) != 100 || list[0].ID != last || list[0].Title != "原问题 100" || list[99].Title != "原问题 1" {
		t.Fatalf("重启后应按最近更新保留 100 项：%+v %v", list, err)
	}
	if _, err := s.History(ctx, u.ID, first); Status(err) != http.StatusNotFound {
		t.Fatal("最旧归档没有被移除", err)
	}
	detail, err := s.History(ctx, u.ID, last)
	if err != nil || len(detail.Entries) != 1 || detail.Entries[0].Messages[0] != "已显示给用户的回复" {
		t.Fatalf("重启后不能读回可见正文：%+v %v", detail, err)
	}
}

func TestAssistantPreviewCredentialNeverLeavesConversation(t *testing.T) {
	c := &conversation{}
	out := PanelResult{HTTPStatus: http.StatusOK, Body: json.RawMessage(`{"token":"原始短期凭证","instanceId":"panel-1","thorough":true,"paths":[{"path":"/worlds","remove":true}]}`)}
	redact := func(s string) string { return s }
	call := ToolCall{Name: "previewInstanceDeletion", Arguments: json.RawMessage(`{"pathParams":{"id":"panel-1"}}`)}
	result := c.resultForCall(call, out, redact)
	var body struct{ Body struct{ Token string } }
	if err := json.Unmarshal([]byte(result), &body); err != nil || !strings.HasPrefix(body.Body.Token, "panel-preview-") || strings.Contains(result, "原始短期凭证") {
		t.Fatal("短时凭证只能对模型返回不可跨会话的引用", result, err)
	}
	call.Name = "deleteInstance"
	call.Arguments = json.RawMessage(`{"pathParams":{"id":"panel-1"},"body":{"token":"` + body.Body.Token + `"}}`)
	in, ok := parsePanelArguments(call.Arguments)
	if !ok {
		t.Fatal("夹具参数无效")
	}
	detail, args, ok := c.approvalArguments(call, in)
	if !ok || !strings.Contains(detail, "/worlds") || strings.Contains(detail, "原始短期凭证") || !strings.Contains(string(args), "原始短期凭证") {
		t.Fatal("审核应显示真实范围，且仅派发时带原凭证", detail, string(args), ok)
	}
	in, _ = parsePanelArguments(call.Arguments)
	in.PathParams["id"] = "panel-2"
	if _, _, ok := c.approvalArguments(call, in); ok {
		t.Fatal("不能拿另一实例使用预览")
	}
	in, _ = parsePanelArguments(call.Arguments)
	if _, _, ok := (&conversation{}).approvalArguments(call, in); ok {
		t.Fatal("不能跨对话使用预览")
	}
}

func TestAssistantCredentialFieldsCannotUseCaseVariants(t *testing.T) {
	for _, test := range []struct {
		name, body string
		blocked    bool
	}{
		{"updateNode", `{"name":"新名称"}`, false},
		{"updateNode", `{"Token":"不可交给模型"}`, true},
		{"deleteInstance", `{"token":"会话内别名"}`, false},
		{"deleteInstance", `{"token":"会话内别名","TOKEN":"其他凭证"}`, true},
	} {
		in, ok := parsePanelArguments(json.RawMessage(`{"body":` + test.body + `}`))
		if !ok || hasPrivateToken(test.name, in) != test.blocked {
			t.Errorf("%s 未正确区分普通编辑、会话别名和凭据：%v", test.name, test.blocked)
		}
	}
}
