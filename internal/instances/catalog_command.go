package instances

import (
	"maps"
	"strings"
	"unicode"
	"unicode/utf8"
)

// splitStartCommand 只确定参数边界，不执行变量替换、通配或 Shell 操作。
func splitStartCommand(command string) ([]any, error) {
	if !utf8.ValidString(command) || strings.ContainsRune(command, 0) {
		return nil, catalogInvalid("启动命令须为不含空字符的 UTF-8 文本，请修改后重试")
	}
	args := []any{}
	var word strings.Builder
	var quote rune
	started := false
	for len(command) > 0 {
		r, size := utf8.DecodeRuneInString(command)
		command = command[size:]
		switch {
		case quote == 0 && unicode.IsSpace(r):
			if started {
				args = append(args, word.String())
				word.Reset()
				started = false
			}
			continue
		case quote == 0 && (r == '\'' || r == '"'):
			quote = r
		case r == quote:
			quote = 0
		case quote == '"' && r == '\\':
			// 只在双引号前解释反斜杠，保留普通 Windows 路径和 UNC 前缀。
			rest := strings.TrimLeft(command, `\`)
			n := 1 + len(command) - len(rest)
			command = rest
			if strings.HasPrefix(rest, `"`) {
				word.WriteString(strings.Repeat(`\`, n/2))
				command = rest[1:]
				if n%2 == 0 {
					quote = 0
				} else {
					word.WriteByte('"')
				}
			} else {
				word.WriteString(strings.Repeat(`\`, n))
			}
		default:
			word.WriteRune(r)
		}
		started = true
	}
	if quote != 0 {
		return nil, catalogInvalid("启动命令的引号未闭合，请补齐后重试")
	}
	if started {
		args = append(args, word.String())
	}
	return args, nil
}

func catalogCommandForAgent(mode string, config map[string]any) (map[string]any, error) {
	raw, present := config["startCommand"]
	if !present {
		return config, nil // 保留旧 REST 请求使用拆分字段的方式。
	}
	_, hasProgram := config["program"]
	_, hasArgs := config["args"]
	if hasProgram || hasArgs {
		return nil, catalogInvalid("启动命令不能与旧的程序或参数字段同时提交")
	}
	command, ok := raw.(string)
	if !ok {
		return nil, catalogInvalid("启动命令必须是文本，请修改后重试")
	}
	args, err := splitStartCommand(command)
	if err != nil {
		return nil, err
	}
	cfg := maps.Clone(config)
	delete(cfg, "startCommand")
	if mode != "docker" {
		if len(args) == 0 || strings.TrimSpace(args[0].(string)) == "" {
			return nil, catalogInvalid("请在启动命令的第一项填写要运行的程序")
		}
		cfg["program"], args = args[0], args[1:]
	}
	cfg["args"] = args
	return cfg, nil
}

func catalogCommandForView(config map[string]any) map[string]any {
	if config == nil {
		return nil
	}
	parts := []string{}
	if mode := catalogString(config, "mode"); mode == "native" || mode == "pty" {
		parts = append(parts, quoteStartArgument(catalogString(config, "program")))
	}
	if args, ok := config["args"].([]any); ok {
		for _, v := range args {
			if arg, ok := v.(string); ok {
				parts = append(parts, quoteStartArgument(arg))
			}
		}
	}
	out := maps.Clone(config)
	out["startCommand"] = strings.Join(parts, " ")
	delete(out, "program")
	delete(out, "args")
	return out
}

func quoteStartArgument(arg string) string {
	if arg != "" && strings.IndexFunc(arg, unicode.IsSpace) < 0 && !strings.ContainsAny(arg, `'"`) {
		return arg
	}
	return "'" + strings.ReplaceAll(arg, "'", `'"'"'`) + "'"
}
