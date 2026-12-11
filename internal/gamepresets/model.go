package gamepresets

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	ParserProperties = "properties"
	ParserYAML       = "yaml"
	ParserTOML       = "toml"
	ParserJSON       = "json"
	ParserLineKV     = "line-kv"
)

type Field struct {
	Path    string   `json:"path"`
	Label   string   `json:"label"`
	Help    string   `json:"help,omitempty"`
	Type    string   `json:"type"`
	Options []string `json:"options,omitempty"`
	Minimum *int64   `json:"minimum,omitempty"`
	Maximum *int64   `json:"maximum,omitempty"`
}

type FileDefinition struct {
	ID          string  `json:"id"`
	Path        string  `json:"path"`
	Parser      string  `json:"parser"`
	Group       string  `json:"group,omitempty"`
	Description string  `json:"description,omitempty"`
	Fields      []Field `json:"fields,omitempty"`
}

type Summary struct {
	ID          string `json:"id"`
	Source      string `json:"source"`
	TypeName    string `json:"typeName"`
	DisplayName string `json:"displayName"`
	Version     string `json:"version"`
	Revision    int64  `json:"revision"`
	Archived    bool   `json:"archived,omitempty"`
}

type Preset struct {
	Summary
	Files []FileDefinition `json:"files"`
}

type Definition struct {
	TypeName    string           `json:"typeName"`
	DisplayName string           `json:"displayName"`
	Version     string           `json:"version"`
	Files       []FileDefinition `json:"files"`
}

type CreateInput struct {
	RequestID string `json:"requestId"`
	Definition
}

type UpdateInput struct {
	ExpectedRevision int64 `json:"expectedVersion"`
	Definition
}

type ArchiveInput struct {
	ExpectedRevision int64 `json:"expectedVersion"`
	Archived         *bool `json:"archived,omitempty"`
}

var (
	ErrNotFound = errors.New("游戏预设不存在")
	ErrConflict = errors.New("游戏预设版本或创建请求已变化，请刷新核对")
	ErrInvalid  = errors.New("游戏预设定义无效")
	ErrArchived = errors.New("游戏预设已归档，不能新绑定；请选择其他预设")
	fileID      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	decimal     = regexp.MustCompile(`^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$`)
)

type VersionConflict struct {
	CurrentVersion int64 `json:"currentVersion"`
}

func (*VersionConflict) Error() string {
	return "预设版本已变化，请读取当前版本后重试"
}
func (*VersionConflict) Unwrap() error { return ErrConflict }

func validParser(parser string) bool {
	return slices.Contains([]string{ParserProperties, ParserYAML, ParserTOML, ParserJSON, ParserLineKV}, parser)
}

func validRelativePath(path string) bool {
	if !cleanText(path, 1024) || strings.ContainsAny(path, `\:`) {
		return false
	}
	for part := range strings.SplitSeq(path, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func cleanText(text string, limit int) bool {
	return text != "" && strings.TrimSpace(text) != "" && len(text) <= limit && utf8.ValidString(text) && !strings.ContainsFunc(text, unicode.IsControl)
}

func ValidateDefinitions(files []FileDefinition) error {
	if len(files) == 0 || len(files) > 64 {
		return fmt.Errorf("预设至少需要 1 个、最多 64 个配置文件定义")
	}
	ids, paths := map[string]bool{}, map[string]bool{}
	for i, file := range files {
		p := strings.ToLower(file.Path)
		if !fileID.MatchString(file.ID) || ids[file.ID] {
			return fmt.Errorf("第 %d 个文件 ID 格式无效或重复", i+1)
		}
		if !validRelativePath(file.Path) || paths[p] {
			return fmt.Errorf("第 %d 个配置路径不是有效实例内相对路径，或已重复", i+1)
		}
		if !validParser(file.Parser) {
			return fmt.Errorf("第 %d 个文件的解析器不受支持", i+1)
		}
		if len(file.Description) > 2048 || len(file.Group) > 128 || len(file.Fields) > 256 {
			return fmt.Errorf("第 %d 个文件的说明或字段数量超过上限", i+1)
		}
		seen := map[string]bool{}
		for j, f := range file.Fields {
			if !cleanText(f.Path, 512) || !cleanText(f.Label, 256) || len(f.Help) > 2048 || seen[f.Path] || strings.Count(f.Path, ".")+strings.Count(f.Path, "[") > 64 {
				return fmt.Errorf("第 %d 个文件的第 %d 项字段路径、说明无效或重复", i+1, j+1)
			}
			seen[f.Path] = true
			if !slices.Contains([]string{"auto", "text", "boolean", "number", "select", "array", "object"}, f.Type) {
				return fmt.Errorf("第 %d 个文件的第 %d 项字段类型不受支持", i+1, j+1)
			}
			if f.Type == "select" && len(f.Options) == 0 || len(f.Options) > 128 || len(f.Options) > 0 && f.Type != "select" {
				return fmt.Errorf("第 %d 个文件的第 %d 项字段选项不符合类型", i+1, j+1)
			}
			options := map[string]bool{}
			for _, value := range f.Options {
				if !cleanText(value, 256) || options[value] {
					return fmt.Errorf("第 %d 个文件的第 %d 项枚举值无效或重复", i+1, j+1)
				}
				options[value] = true
			}
			if (f.Minimum != nil || f.Maximum != nil) && f.Type != "number" || f.Minimum != nil && f.Maximum != nil && *f.Minimum > *f.Maximum {
				return fmt.Errorf("第 %d 个文件的第 %d 项数值范围无效", i+1, j+1)
			}
		}
		ids[file.ID], paths[p] = true, true
	}
	return nil
}

func (d Definition) validate() error {
	if !cleanText(d.TypeName, 512) || !cleanText(d.DisplayName, 1024) || !cleanText(d.Version, 64) {
		return fmt.Errorf("请提供有效的游戏类型、显示名称及定义版本")
	}
	return ValidateDefinitions(d.Files)
}

func checkField(field Field, node *Node, value any) error {
	// 元数据只约束与当前标量兼容的控件，不改变文件中原有的数据类型。
	old, _ := node.Value.(string)
	switch field.Type {
	case "boolean":
		if node.Type != "boolean" && !(node.Type == "text" && (old == "true" || old == "false")) {
			return nil
		}
		if v, ok := value.(string); ok {
			if v == "true" || v == "false" {
				return nil
			}
		} else if _, ok := value.(bool); ok {
			return nil
		}
		return fmt.Errorf("请输入 true 或 false")
	case "select":
		if node.Type == "text" {
			if v, ok := value.(string); !ok || !slices.Contains(field.Options, v) {
				return fmt.Errorf("值不在预设允许的选项内")
			}
		}
	case "number":
		if node.Type != "number" && !(node.Type == "text" && decimal.MatchString(strings.TrimSpace(old))) {
			return nil
		}
		v, ok := value.(string)
		if !ok || len(v) > 128 || !decimal.MatchString(v) {
			return fmt.Errorf("请输入有效十进制数字")
		}
		if field.Minimum != nil || field.Maximum != nil {
			n, ok := new(big.Rat).SetString(v)
			if !ok {
				return fmt.Errorf("请输入有效十进制数字")
			}
			if field.Minimum != nil && n.Cmp(new(big.Rat).SetInt64(*field.Minimum)) < 0 {
				return fmt.Errorf("值不得小于 %s", strconv.FormatInt(*field.Minimum, 10))
			}
			if field.Maximum != nil && n.Cmp(new(big.Rat).SetInt64(*field.Maximum)) > 0 {
				return fmt.Errorf("值不得大于 %s", strconv.FormatInt(*field.Maximum, 10))
			}
		}
	}
	return nil
}
