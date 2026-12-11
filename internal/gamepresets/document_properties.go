package gamepresets

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
)

func parseKeyValues(text string, unicodeWrites bool) ([]*Node, error) {
	var nodes []*Node
	seen := make(map[string]bool)
	for offset := 0; offset < len(text); {
		start := offset
		end, next := physicalLine(text, offset)
		offset = next
		line := strings.TrimLeft(text[start:end], " \t\f")
		start = end - len(line)
		if line == "" || line[0] == '#' || line[0] == '!' {
			continue
		}
		continued := false
		for trailingSlash(line) && offset < len(text) {
			end, offset = physicalLine(text, offset)
			line = line[:len(line)-1] + strings.TrimLeft(text[next:end], " \t\f")
			next = offset
			continued = true
			if len(line) > maxDocument {
				return nil, ErrUnsupported
			}
		}
		if trailingSlash(line) {
			return nil, ErrUnsupported
		}
		keyEnd := 0
		for keyEnd < len(line) {
			c := line[keyEnd]
			if c == '\\' {
				keyEnd += 2
				continue
			}
			if strings.ContainsRune(" \t\f=:", rune(c)) {
				break
			}
			keyEnd++
		}
		if keyEnd == 0 || keyEnd > len(line) {
			return nil, ErrUnsupported
		}
		valueStart := keyEnd
		for valueStart < len(line) && strings.ContainsRune(" \t\f", rune(line[valueStart])) {
			valueStart++
		}
		if valueStart < len(line) && (line[valueStart] == '=' || line[valueStart] == ':') {
			valueStart++
		}
		for valueStart < len(line) && strings.ContainsRune(" \t\f", rune(line[valueStart])) {
			valueStart++
		}
		key, err := propertyUnescape(line[:keyEnd])
		if err != nil {
			return nil, err
		}
		if seen[key] {
			return nil, ErrUnsupported
		}
		seen[key] = true
		value, err := propertyUnescape(line[valueStart:])
		if err != nil {
			return nil, err
		}
		n := &Node{Path: key, Type: "text", Value: value}
		// 没有可用分隔符或跨物理行时无法只替换单段值并保留布局。
		if !continued && valueStart > keyEnd {
			n.span = &valueSpan{start + valueStart, end, func(v any) (string, error) {
				s, ok := v.(string)
				if !ok {
					return "", fmt.Errorf("属性值必须为文本")
				}
				var b strings.Builder
				for i, r := range s {
					switch r {
					case '\\':
						b.WriteString(`\\`)
					case '\n':
						b.WriteString(`\n`)
					case '\r':
						b.WriteString(`\r`)
					case '\t':
						b.WriteString(`\t`)
					case '\f':
						b.WriteString(`\f`)
					case ' ':
						if i == 0 {
							b.WriteByte('\\')
						}
						b.WriteByte(' ')
					case '=', ':':
						if i == 0 {
							b.WriteByte('\\')
						}
						b.WriteRune(r)
					default:
						if r < 32 || r == 127 || unicodeWrites && r > 126 {
							for _, u := range utf16.Encode([]rune{r}) {
								fmt.Fprintf(&b, `\u%04X`, u)
							}
						} else {
							b.WriteRune(r)
						}
					}
				}
				return b.String(), nil
			}}
		}
		nodes = append(nodes, n)
	}
	return nodes, nil
}

func physicalLine(text string, offset int) (int, int) {
	i := strings.IndexAny(text[offset:], "\r\n")
	if i < 0 {
		return len(text), len(text)
	}
	end := offset + i
	next := end + 1
	if text[end] == '\r' && next < len(text) && text[next] == '\n' {
		next++
	}
	return end, next
}

func trailingSlash(s string) bool { return (len(s)-len(strings.TrimRight(s, `\`)))%2 == 1 }

func propertyUnescape(s string) (string, error) {
	var b strings.Builder
	for len(s) > 0 {
		i := strings.IndexByte(s, '\\')
		if i < 0 {
			b.WriteString(s)
			break
		}
		b.WriteString(s[:i])
		s = s[i+1:]
		if s == "" {
			return "", ErrUnsupported
		}
		c := s[0]
		s = s[1:]
		switch c {
		case 't':
			b.WriteByte('\t')
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 'f':
			b.WriteByte('\f')
		case 'u':
			if len(s) < 4 {
				return "", fmt.Errorf("属性文件 Unicode 转义不完整")
			}
			n, err := strconv.ParseUint(s[:4], 16, 16)
			if err != nil {
				return "", fmt.Errorf("属性文件 Unicode 转义无效")
			}
			s = s[4:]
			r := rune(n)
			if utf16.IsSurrogate(r) {
				if len(s) < 6 || !strings.HasPrefix(s, `\u`) {
					return "", ErrUnsupported
				}
				m, e := strconv.ParseUint(s[2:6], 16, 16)
				if e != nil {
					return "", ErrUnsupported
				}
				r = utf16.DecodeRune(r, rune(m))
				if r == '\ufffd' {
					return "", ErrUnsupported
				}
				s = s[6:]
			}
			b.WriteRune(r)
		default:
			b.WriteByte(c)
		}
	}
	return b.String(), nil
}
