package gamepresets

import (
	"errors"
	"fmt"
	"io"
	"strings"

	"go.yaml.in/yaml/v4"
)

func parseYAML(text string) ([]*Node, error) {
	decoder := yaml.NewDecoder(strings.NewReader(text))
	var doc, extra yaml.Node
	if err := decoder.Decode(&doc); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, nil
		}
		return nil, fmt.Errorf("YAML 语法无效")
	}
	if !errors.Is(decoder.Decode(&extra), io.EOF) {
		return nil, ErrUnsupported
	}
	if len(doc.Content) != 1 {
		return nil, ErrUnsupported
	}
	lines := []int{0}
	for i := 0; i < len(text); i++ {
		if text[i] == '\n' {
			lines = append(lines, i+1)
		}
	}
	var walk func(*yaml.Node, string, int, bool) (*Node, error)
	walk = func(raw *yaml.Node, path string, depth int, inFlow bool) (*Node, error) {
		if depth > 64 {
			return nil, ErrUnsupported
		}
		n := &Node{Path: path}
		flow := inFlow || raw.Style&yaml.FlowStyle != 0
		switch raw.Kind {
		case yaml.MappingNode:
			n.Type = "object"
			seen := map[string]bool{}
			for i := 0; i < len(raw.Content); i += 2 {
				k := raw.Content[i]
				if k.Kind != yaml.ScalarNode || k.ShortTag() == "!!merge" || seen[k.Value] {
					return nil, ErrUnsupported
				}
				seen[k.Value] = true
				child, err := walk(raw.Content[i+1], keyPath(path, k.Value), depth+1, flow)
				if err != nil {
					return nil, err
				}
				n.Children = append(n.Children, child)
			}
		case yaml.SequenceNode:
			n.Type = "array"
			for i, raw := range raw.Content {
				child, err := walk(raw, elementPath(path, i), depth+1, flow)
				if err != nil {
					return nil, err
				}
				n.Children = append(n.Children, child)
			}
		case yaml.ScalarNode:
			switch raw.ShortTag() {
			case "!!str":
				n.Type, n.Value = "text", raw.Value
			case "!!bool":
				n.Type, n.Value = "boolean", strings.EqualFold(raw.Value, "true")
			case "!!int", "!!float":
				n.Type, n.Value = "number", raw.Value
			case "!!null":
				n.Type = "null"
				return n, nil
			default:
				n.Type, n.Value = "text", raw.Value
				return n, nil
			}
			if raw.Line < 1 || raw.Line > len(lines) || raw.Column < 1 || raw.Anchor != "" || raw.Style&(yaml.TaggedStyle|yaml.LiteralStyle|yaml.FoldedStyle) != 0 {
				return n, nil
			}
			start := lines[raw.Line-1]
			col := 1
			for i := range text[start:] {
				if col == raw.Column {
					start += i
					break
				}
				col++
				if text[start+i] == '\n' {
					return n, nil
				}
			}
			if col != raw.Column || start >= len(text) {
				return n, nil
			}
			end := start + len(raw.Value)
			quote := byte(0)
			if raw.Style&(yaml.SingleQuotedStyle|yaml.DoubleQuotedStyle) != 0 {
				quote = text[start]
				if quote != '\'' && quote != '"' {
					return n, nil
				}
				end = quotedEnd(text, start, true)
			} else if raw.Value == "" || !strings.HasPrefix(text[start:], raw.Value) || strings.ContainsAny(raw.Value, "\r\n") {
				return n, nil
			}
			if end <= start || end > len(text) {
				return n, nil
			}
			if end < len(text) && !strings.ContainsRune(" \t\r\n,]}#", rune(text[end])) {
				return n, nil
			}
			n.span = &valueSpan{start, end, func(v any) (string, error) {
				if n.Type == "text" {
					if value, ok := v.(string); ok {
						if quote == '\'' && !strings.ContainsAny(value, "\r\n\t") && strings.TrimSpace(value) == value {
							return "'" + strings.ReplaceAll(value, "'", "''") + "'", nil
						}
						if quote == 0 && plainYAML(value, flow) {
							return value, nil
						}
					}
				}
				return jsonScalar(n.Type, v)
			}}
		default:
			return nil, ErrUnsupported
		}
		return n, nil
	}
	n, err := walk(doc.Content[0], "", 0, false)
	if err != nil {
		return nil, err
	}
	return rootNodes(n), nil
}

func plainYAML(value string, flow bool) bool {
	if value == "" || strings.TrimSpace(value) != value || strings.ContainsAny(value, "\r\n\t\x00") || strings.Contains(value, ": ") || strings.Contains(value, " #") || strings.ContainsRune("-?:,[]{}#&*!|>'\"%@`", rune(value[0])) || flow && strings.ContainsAny(value, ",[]{}") || strings.HasSuffix(value, ":") {
		return false
	}
	var doc yaml.Node
	return yaml.Unmarshal([]byte(value), &doc) == nil && len(doc.Content) == 1 && doc.Content[0].Kind == yaml.ScalarNode && doc.Content[0].ShortTag() == "!!str" && doc.Content[0].Value == value
}
