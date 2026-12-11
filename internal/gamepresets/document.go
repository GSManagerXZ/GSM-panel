package gamepresets

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const maxDocument = 256 << 10

var ErrUnsupported = errors.New("该文件结构不能安全编辑，请使用原始文本")

type Node struct {
	Path     string  `json:"path"`
	Type     string  `json:"type"`
	Value    any     `json:"value"`
	Children []*Node `json:"children,omitempty"`
	EditID   string  `json:"editId,omitempty"`
	span     *valueSpan
}

type valueSpan struct {
	start, end int
	encode     func(any) (string, error)
}

type Change struct {
	ID    string          `json:"id"`
	Value json.RawMessage `json:"value"`
}

func parse(parser, text string) ([]*Node, error) {
	if len(text) > maxDocument || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, ErrUnsupported
	}
	var nodes []*Node
	var err error
	body := strings.TrimPrefix(text, "\ufeff")
	base := len(text) - len(body)
	switch parser {
	case ParserJSON:
		nodes, err = parseJSON(body)
	case ParserYAML:
		nodes, err = parseYAML(body)
	case ParserTOML:
		nodes, err = parseTOML(body)
	case ParserProperties, ParserLineKV:
		nodes, err = parseKeyValues(body, parser == ParserProperties)
	default:
		return nil, ErrUnsupported
	}
	if err != nil {
		return nil, err
	}
	index := 0
	var visit func([]*Node, int) error
	visit = func(list []*Node, depth int) error {
		if depth > 64 {
			return ErrUnsupported
		}
		for _, node := range list {
			index++
			if index > 8192 || len(node.Path) > 4096 {
				return ErrUnsupported
			}
			if node.span != nil {
				if node.span.start < 0 || node.span.end < node.span.start || node.span.end > len(body) {
					return ErrUnsupported
				}
				node.span.start += base
				node.span.end += base
				node.EditID = strconv.Itoa(index)
			}
			if node.Children != nil {
				if err := visit(node.Children, depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := visit(nodes, 0); err != nil {
		return nil, err
	}
	if nodes == nil {
		nodes = []*Node{}
	}
	return nodes, nil
}

func ParseDocument(parser, text string) ([]*Node, error) { return parse(parser, text) }

func PatchDocument(file FileDefinition, text string, changes []Change) (string, error) {
	if len(changes) == 0 || len(changes) > 8192 {
		return "", fmt.Errorf("请提交至少一处有效字段修改")
	}
	nodes, err := parse(file.Parser, text)
	if err != nil {
		return "", err
	}
	fields := make(map[string]*Node)
	var flat func([]*Node)
	flat = func(list []*Node) {
		for _, n := range list {
			if n.span != nil {
				fields[n.EditID] = n
			}
			flat(n.Children)
		}
	}
	flat(nodes)
	metadata := make(map[string]Field, len(file.Fields))
	for _, f := range file.Fields {
		metadata[f.Path] = f
	}
	type replacement struct {
		start, end int
		text       string
	}
	patched := make([]replacement, 0, len(changes))
	seen := make(map[string]bool, len(changes))
	for i, change := range changes {
		n := fields[change.ID]
		if n == nil || seen[change.ID] {
			return "", fmt.Errorf("第 %d 项字段不可编辑或重复，请重新读取", i+1)
		}
		seen[change.ID] = true
		var value any
		if err := json.Unmarshal(change.Value, &value); err != nil {
			return "", fmt.Errorf("第 %d 项字段值无效", i+1)
		}
		if reflect.DeepEqual(n.Value, value) {
			continue
		}
		if err := checkField(metadata[n.Path], n, value); err != nil {
			return "", fmt.Errorf("第 %d 项字段：%w", i+1, err)
		}
		encoded, err := n.span.encode(value)
		if err != nil {
			return "", fmt.Errorf("第 %d 项字段：%w", i+1, err)
		}
		patched = append(patched, replacement{n.span.start, n.span.end, encoded})
		n.Value = value
	}
	slices.SortFunc(patched, func(a, b replacement) int { return a.start - b.start })
	var out strings.Builder
	end := 0
	for _, r := range patched {
		if r.start < end {
			return "", ErrUnsupported
		}
		if out.Len()+r.start-end+len(r.text) > maxDocument {
			return "", fmt.Errorf("保存后的文件超过 256 KiB")
		}
		out.WriteString(text[end:r.start])
		out.WriteString(r.text)
		end = r.end
	}
	if out.Len()+len(text)-end > maxDocument {
		return "", fmt.Errorf("保存后的文件超过 256 KiB")
	}
	out.WriteString(text[end:])
	result := out.String()
	if len(patched) == 0 {
		return text, nil
	}
	verified, err := parse(file.Parser, result)
	if err != nil || !sameNodes(nodes, verified) {
		return "", fmt.Errorf("修改后无法确认其余字段保持不变；请调整值或使用原始文本")
	}
	return result, nil
}

func sameNodes(a, b []*Node) bool {
	return slices.EqualFunc(a, b, func(x, y *Node) bool {
		return x.Path == y.Path && x.Type == y.Type && reflect.DeepEqual(x.Value, y.Value) && sameNodes(x.Children, y.Children)
	})
}

func keyPath(parent, key string) string {
	if key == "" || strings.ContainsAny(key, ".[]") {
		raw, _ := json.Marshal(key)
		return parent + "[" + string(raw) + "]"
	}
	if parent == "" {
		return key
	}
	return parent + "." + key
}

func elementPath(parent string, i int) string { return parent + "[" + strconv.Itoa(i) + "]" }

func quotedEnd(text string, start int, doubled bool) int {
	quote := text[start]
	for i := start + 1; i < len(text); i++ {
		switch {
		case text[i] == '\n' || text[i] == '\r':
			return -1
		case text[i] == '\\' && quote == '"':
			i++
		case text[i] == quote:
			if doubled && i+1 < len(text) && text[i+1] == quote {
				i++
				continue
			}
			return i + 1
		}
	}
	return -1
}

func jsonScalar(kind string, value any) (string, error) {
	switch kind {
	case "text":
		if s, ok := value.(string); ok {
			b, _ := json.Marshal(s)
			return string(b), nil
		}
	case "number":
		if s, ok := value.(string); ok && s != "" && (s[0] == '-' || s[0] >= '0' && s[0] <= '9') && json.Valid([]byte(s)) && strings.TrimSpace(s) == s {
			return s, nil
		}
	case "boolean":
		if v, ok := value.(bool); ok {
			return strconv.FormatBool(v), nil
		}
	case "null":
		if value == nil {
			return "null", nil
		}
	}
	return "", fmt.Errorf("不能更改字段的数据类型")
}

func parseJSON(text string) ([]*Node, error) {
	d := json.NewDecoder(strings.NewReader(text))
	d.UseNumber()
	var read func(string, int) (*Node, error)
	read = func(path string, depth int) (*Node, error) {
		if depth > 64 {
			return nil, ErrUnsupported
		}
		before := int(d.InputOffset())
		token, err := d.Token()
		if err != nil {
			return nil, err
		}
		end := int(d.InputOffset())
		start := before
		for start < end && strings.ContainsRune(" \t\r\n,:", rune(text[start])) {
			start++
		}
		n := &Node{Path: path}
		switch v := token.(type) {
		case json.Delim:
			seen := map[string]bool{}
			n.Type = "array"
			close := json.Delim(']')
			if v == '{' {
				n.Type = "object"
				close = '}'
			} else if v != '[' {
				return nil, fmt.Errorf("JSON 结构错误")
			}
			for d.More() {
				p := elementPath(path, len(n.Children))
				if n.Type == "object" {
					k, e := d.Token()
					if e != nil {
						return nil, e
					}
					key, ok := k.(string)
					if !ok || seen[key] {
						return nil, ErrUnsupported
					}
					seen[key] = true
					p = keyPath(path, key)
				}
				child, e := read(p, depth+1)
				if e != nil {
					return nil, e
				}
				n.Children = append(n.Children, child)
			}
			if v, e := d.Token(); e != nil || v != close {
				return nil, fmt.Errorf("JSON 容器未闭合")
			}
			return n, nil
		case string:
			n.Type, n.Value = "text", v
		case json.Number:
			n.Type, n.Value = "number", v.String()
		case bool:
			n.Type, n.Value = "boolean", v
		case nil:
			n.Type = "null"
			return n, nil
		}
		n.span = &valueSpan{start, end, func(v any) (string, error) { return jsonScalar(n.Type, v) }}
		return n, nil
	}
	n, err := read("", 0)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(text[d.InputOffset():]) != "" {
		return nil, fmt.Errorf("JSON 尾部包含额外内容")
	}
	return rootNodes(n), nil
}

func rootNodes(n *Node) []*Node {
	if n.Type == "object" || n.Type == "array" {
		return n.Children
	}
	return []*Node{n}
}
