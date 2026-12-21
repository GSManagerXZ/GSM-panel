package assistant

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAssistantOptionalInputAndMultiSelection(t *testing.T) {
	redact := strings.NewReplacer("fixture-secret", "[已隐藏]").Replace
	for _, tc := range []struct {
		name, args, kind string
		answer           TurnInput
		want             string
	}{
		{"ask_input", `{"prompt":"请输入玩家显示名"}`, "input", TurnInput{Action: "submit", Value: "测试"}, `{"value":"测试"}`},
		{"ask_selection", `{"prompt":"请选择目标","multiple":true,"options":[{"value":"a","label":"甲"},{"value":"b","label":"乙"}]}`, "select",
			TurnInput{Action: "submit", Selected: []string{"a", "b"}}, `{"selected":["a","b"]}`},
	} {
		p, err := makeQuestion(ToolCall{Name: tc.name, Arguments: json.RawMessage(tc.args)}, redact)
		if p == nil || p.interaction.Kind != tc.kind {
			t.Fatal("组件无法创建", err)
		}
		if got, ok := interactionAnswer(p.interaction, tc.answer, redact); !ok || got != tc.want {
			t.Fatalf("合法回答未被接收：%s", got)
		}
		if skipped, ok := interactionAnswer(p.interaction, TurnInput{Action: "skip"}, redact); !ok || skipped != `{"skipped":true}` {
			t.Fatalf("跳过不能视作批准或默认选择：%s", skipped)
		}
		for _, invalid := range []TurnInput{{Action: "approve"}, {Action: "submit", Selected: []string{"a", "a"}}, {Action: "submit", Selected: []string{"nonexistent"}}} {
			if _, ok := interactionAnswer(p.interaction, invalid, redact); ok {
				t.Fatalf("组件接受了不合法的回答：%+v", invalid)
			}
		}
	}
}
