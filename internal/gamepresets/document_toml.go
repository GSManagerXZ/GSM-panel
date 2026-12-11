package gamepresets

import (
	"fmt"
	"strings"
	"unicode"

	"github.com/pelletier/go-toml/v2"
	"github.com/pelletier/go-toml/v2/unstable"
)

func parseTOML(text string) ([]*Node, error) {
	// AST 提供字节范围；常规解码器另外核对重定义与表语义。
	var validate map[string]any
	if err := toml.Unmarshal([]byte(text), &validate); err != nil {
		return nil, fmt.Errorf("TOML 语法或键定义无效")
	}
	var p unstable.Parser
	p.Reset([]byte(text))
	root := &Node{Type: "object"}
	groups := map[string]*Node{"": root}
	keys := func(raw *unstable.Node) []string {
		var out []string
		it := raw.Key()
		for it.Next() {
			out = append(out, string(it.Node().Data))
		}
		return out
	}
	parents := func(parent *Node, path []string) *Node {
		for _, key := range path {
			k := keyPath(parent.Path, key)
			n := groups[k]
			if n == nil {
				n = &Node{Path: k, Type: "object"}
				groups[k] = n
				parent.Children = append(parent.Children, n)
			}
			if n.Type == "array" {
				n = n.Children[len(n.Children)-1]
			}
			parent = n
		}
		return parent
	}
	var value func(*unstable.Node, string, int) (*Node, error)
	var insert func(*Node, *unstable.Node, int) error
	insert = func(parent *Node, expr *unstable.Node, depth int) error {
		parts := keys(expr)
		if len(parts) == 0 || len(parts)+depth > 64 {
			return ErrUnsupported
		}
		parent = parents(parent, parts[:len(parts)-1])
		path := keyPath(parent.Path, parts[len(parts)-1])
		n, err := value(expr.Value(), path, depth+len(parts))
		if err != nil {
			return err
		}
		parent.Children = append(parent.Children, n)
		return nil
	}
	value = func(raw *unstable.Node, path string, depth int) (*Node, error) {
		if depth > 64 {
			return nil, ErrUnsupported
		}
		n := &Node{Path: path}
		start, end := int(raw.Raw.Offset), int(raw.Raw.Offset)+int(raw.Raw.Length)
		switch raw.Kind {
		case unstable.InlineTable:
			n.Type = "object"
			it := raw.Children()
			for it.Next() {
				if err := insert(n, it.Node(), depth); err != nil {
					return nil, err
				}
			}
			return n, nil
		case unstable.Array:
			n.Type = "array"
			it := raw.Children()
			for it.Next() {
				if it.Node().Kind == unstable.Comment {
					continue
				}
				child, err := value(it.Node(), elementPath(path, len(n.Children)), depth+1)
				if err != nil {
					return nil, err
				}
				n.Children = append(n.Children, child)
			}
			return n, nil
		case unstable.String:
			n.Type, n.Value = "text", string(raw.Data)
		case unstable.Bool:
			n.Type, n.Value = "boolean", string(raw.Data) == "true"
			span := p.Range(raw.Data)
			start, end = int(span.Offset), int(span.Offset+span.Length)
		case unstable.Integer, unstable.Float:
			n.Type, n.Value = "number", string(raw.Data)
		default:
			n.Type, n.Value = "text", string(raw.Data)
			return n, nil
		}
		if start < 0 || start >= end || end > len(text) {
			return n, nil
		}
		lexeme := text[start:end]
		if strings.HasPrefix(lexeme, `"""`) || strings.HasPrefix(lexeme, "'''") {
			return n, nil
		}
		kind := raw.Kind
		n.span = &valueSpan{start, end, func(v any) (string, error) {
			switch n.Type {
			case "boolean":
				return jsonScalar(n.Type, v)
			case "number":
				if s, ok := v.(string); ok && s != "" && !strings.ContainsAny(s, "\n\r\t #") {
					var check map[string]any
					if toml.Unmarshal([]byte("v="+s), &check) == nil {
						if rawKind, ok := check["v"]; ok {
							if _, ok := rawKind.(int64); ok && kind == unstable.Integer {
								return s, nil
							}
							if _, ok := rawKind.(float64); ok && kind == unstable.Float {
								return s, nil
							}
						}
					}
				}
			case "text":
				if s, ok := v.(string); ok {
					if lexeme[0] == '\'' && !strings.ContainsRune(s, '\'') && !strings.ContainsFunc(s, unicode.IsControl) {
						return "'" + s + "'", nil
					}
					var b strings.Builder
					b.WriteByte('"')
					for _, r := range s {
						switch r {
						case '\\', '"':
							b.WriteByte('\\')
							b.WriteRune(r)
						default:
							if r < 32 || r == 127 {
								b.WriteString(fmt.Sprintf(`\u%04X`, r))
							} else {
								b.WriteRune(r)
							}
						}
					}
					b.WriteByte('"')
					return b.String(), nil
				}
			}
			return "", fmt.Errorf("TOML 字段值无效，须保留其数据类型")
		}}
		return n, nil
	}
	current := root
	for p.NextExpression() {
		expr := p.Expression()
		switch expr.Kind {
		case unstable.Table:
			current = parents(root, keys(expr))
		case unstable.ArrayTable:
			parts := keys(expr)
			if len(parts) == 0 || len(parts) > 64 {
				return nil, ErrUnsupported
			}
			parent := parents(root, parts[:len(parts)-1])
			path := keyPath(parent.Path, parts[len(parts)-1])
			group := groups[path]
			if group == nil {
				group = &Node{Path: path, Type: "array"}
				groups[path] = group
				parent.Children = append(parent.Children, group)
			}
			current = &Node{Path: elementPath(path, len(group.Children)), Type: "object"}
			group.Children = append(group.Children, current)
		case unstable.KeyValue:
			if err := insert(current, expr, 0); err != nil {
				return nil, err
			}
		}
	}
	if p.Error() != nil {
		return nil, fmt.Errorf("TOML 语法无效")
	}
	return root.Children, nil
}
