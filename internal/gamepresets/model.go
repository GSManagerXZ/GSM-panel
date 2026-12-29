package gamepresets

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	Files             []FileDefinition `json:"files"`
	BackupDirectories []string         `json:"backupDirectories"`
}

type Definition struct {
	TypeName          string           `json:"typeName"`
	DisplayName       string           `json:"displayName"`
	Version           string           `json:"version"`
	Files             []FileDefinition `json:"files"`
	BackupDirectories []string         `json:"backupDirectories,omitempty"`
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

// PatchInput 只携带要替换的区；字段省略表示保留，空数组表示清空。
type PatchInput struct {
	ExpectedRevision  int64             `json:"expectedVersion"`
	Files             *[]FileDefinition `json:"files,omitempty"`
	BackupDirectories *[]string         `json:"backupDirectories,omitempty"`
	invalid           error
}

func (in *PatchInput) UnmarshalJSON(data []byte) error {
	var fields struct {
		ExpectedRevision  int64           `json:"expectedVersion"`
		Files             json.RawMessage `json:"files"`
		BackupDirectories json.RawMessage `json:"backupDirectories"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&fields); err != nil {
		return err
	}
	*in = PatchInput{ExpectedRevision: fields.ExpectedRevision}
	if fields.Files != nil {
		if bytes.Equal(bytes.TrimSpace(fields.Files), []byte("null")) {
			in.invalid = fmt.Errorf("%w：files 不能为 null；清空请传 []，保留请省略该字段", ErrInvalid)
		} else {
			var files []FileDefinition
			if err := decodeStrict(fields.Files, &files); err != nil {
				return err
			}
			in.Files = &files
		}
	}
	if fields.BackupDirectories != nil {
		if bytes.Equal(bytes.TrimSpace(fields.BackupDirectories), []byte("null")) {
			if in.invalid == nil {
				in.invalid = fmt.Errorf("%w：backupDirectories 不能为 null；清空请传 []，保留请省略该字段", ErrInvalid)
			}
		} else {
			var directories []string
			if err := decodeStrict(fields.BackupDirectories, &directories); err != nil {
				return err
			}
			in.BackupDirectories = &directories
		}
	}
	return nil
}

func decodeStrict(raw json.RawMessage, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("JSON 值后存在多余内容")
	}
	return nil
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

func validRelativePathLimits(path string) bool {
	if !cleanText(path, 4096) {
		return false
	}
	levels := 0
	for part := range strings.SplitSeq(path, "/") {
		levels++
		if part == "" || len(part) > 255 {
			return false
		}
	}
	return levels <= 64
}

func reservedBackupName(part string) bool {
	lower := strings.ToLower(part)
	return lower == ".gsm-game-backups" || lower == ".gsm-mc-saves"
}

func windowsDeviceName(part string) bool {
	stem, _, _ := strings.Cut(part, ".")
	stem = strings.ToUpper(strings.TrimRightFunc(stem, unicode.IsSpace))
	switch stem {
	case "CON", "AUX", "PRN", "NUL", "CONIN$", "CONOUT$", "CLOCK$":
		return true
	}
	if strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT") {
		suffix := stem[3:]
		return utf8.RuneCountInString(suffix) == 1 && strings.Contains("123456789¹²³", suffix)
	}
	return false
}

func validBackupDirectory(path string) bool {
	if !validRelativePathLimits(path) || strings.ContainsAny(path, `\:*?"<>|[]`) {
		return false
	}
	for part := range strings.SplitSeq(path, "/") {
		if part == "" || part == "." || part == ".." || strings.TrimRight(part, ".") != part || strings.TrimSpace(part) != part {
			return false
		}
		if reservedBackupName(part) || windowsDeviceName(part) {
			return false
		}
	}
	return true
}

func implicitAncestorSpellingConflict(a, b []string) bool {
	for i := range min(len(a), len(b)) {
		if a[i] == b[i] {
			continue
		}
		return strings.EqualFold(a[i], b[i])
	}
	return false
}

func validateBackupDirectories(directories []string) error {
	if len(directories) == 0 {
		return nil
	}
	if len(directories) > 64 {
		return fmt.Errorf("备份目录最多 64 个")
	}
	type seenDirectory struct {
		lower string
		parts []string
	}
	seen := make([]seenDirectory, 0, len(directories))
	for i, directory := range directories {
		if !validBackupDirectory(directory) {
			return fmt.Errorf("第 %d 个备份目录不是有效的实例内相对路径（最多 4096 字节、64 层，单段最多 255 字节），或使用了保留目录、通配符、Windows 设备名", i+1)
		}
		normalized := strings.ToLower(directory)
		parts := strings.Split(directory, "/")
		for j, previous := range seen {
			if normalized == previous.lower || strings.HasPrefix(normalized, previous.lower+"/") || strings.HasPrefix(previous.lower, normalized+"/") {
				return fmt.Errorf("第 %d 个备份目录与第 %d 个重复或互为父子目录", i+1, j+1)
			}
			if implicitAncestorSpellingConflict(parts, previous.parts) {
				return fmt.Errorf("第 %d 个备份目录与第 %d 个存在大小写等价但拼写不同的共同上级目录，输出归档会冲突", i+1, j+1)
			}
		}
		seen = append(seen, seenDirectory{lower: normalized, parts: parts})
	}
	return nil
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
	if len(d.Files) == 0 && len(d.BackupDirectories) == 0 {
		return fmt.Errorf("至少需要 1 个配置文件定义或 1 个备份目录")
	}
	if len(d.Files) > 0 {
		if err := ValidateDefinitions(d.Files); err != nil {
			return err
		}
	}
	return validateBackupDirectories(d.BackupDirectories)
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
