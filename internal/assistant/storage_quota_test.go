package assistant

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestStorageQuotaAssistantProjection(t *testing.T) {
	const body = `{"id":"instance","nodeId":"node","version":5,"workDir":"/private/volume","config":{"secret":"secret-test"},"storage":{"quotaMb":10,"usedBytes":"99999999999999999","syncStatus":"pending","locked":true}}`
	c := new(conversation)
	for _, name := range []string{"getInstance", "setInstanceStorageQuota"} {
		r := c.resultForCall(ToolCall{Name: name}, PanelResult{HTTPStatus: 200, Body: json.RawMessage(body)}, func(v string) string { return v })
		if !strings.Contains(r, `"usedBytes":"99999999999999999"`) || !strings.Contains(r, `"syncStatus":"pending"`) || strings.Contains(r, "/private/volume") || strings.Contains(r, "secret-test") {
			t.Fatalf("%s: 助手只能读取配额和有限实例身份，不带运行配置：%s", name, r)
		}
	}
}
