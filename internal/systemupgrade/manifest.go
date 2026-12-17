package systemupgrade

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"
)

type releaseManifest struct {
	FormatVersion uint32             `json:"formatVersion"`
	OS            string             `json:"os"`
	Arch          string             `json:"arch"`
	Components    []releaseComponent `json:"components"`
	Files         []payload          `json:"files"`
}

type releaseComponent struct {
	ID              string          `json:"id"`
	Kind            string          `json:"kind"`
	Version         string          `json:"version"`
	Path            string          `json:"path"`
	PackageDigest   *string         `json:"packageDigest,omitempty"`
	PanelSchema     *uint32         `json:"panelSchema,omitempty"`
	PluginManifest  *pluginManifest `json:"pluginManifest,omitempty"`
	DefaultSelected *bool           `json:"defaultSelected,omitempty" strict:"nonull"`
	Dependencies    []Dependency    `json:"dependencies"`
	Files           []payload       `json:"files"`
}

type payload struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

func (c *catalog) result(archiveDigest, os string, current Target) (Result, error) {
	if len(c.manifest) == 0 {
		return Result{}, errors.New("归档缺少根发行清单")
	}
	var m releaseManifest
	if !strictJSON(c.manifest, &m) {
		return Result{}, errors.New("发行清单 JSON 无效、字段不符或重复")
	}
	if m.FormatVersion < 1 || m.FormatVersion > 3 || m.OS != os || !validID(m.Arch) {
		return Result{}, errors.New("发行清单版本或目标平台无效，或与归档格式不符")
	}
	if len(m.Components) == 0 {
		return Result{}, errors.New("发行清单未声明组件")
	}
	result := Result{ArchiveSHA256: archiveDigest, TargetOS: os, TargetArch: m.Arch, ManifestVersion: m.FormatVersion,
		SignatureStatus: "absent", NodeComponents: []Component{}, AuxiliaryComponents: []Component{}, manifest: m, plugins: map[string]pluginManifest{}}
	expected := map[string]bool{manifestPath: true}
	if _, signed := c.files[signaturePath]; signed {
		expected[signaturePath] = true
		result.SignatureStatus = "present_unverified"
	}
	allowedDirs := make(map[string]bool)
	register := func(p payload) error {
		if !safePath(p.Path) || !validDigest(p.SHA256) || expected[p.Path] {
			return errors.New("发行清单声明的载荷路径、摘要格式无效或重复")
		}
		actual, ok := c.files[p.Path]
		if !ok {
			return errors.New("归档缺少发行清单声明的载荷")
		}
		if actual != p.SHA256 {
			return errors.New("实际载荷的 SHA-256 与发行清单不符")
		}
		expected[p.Path] = true
		for i := 0; i < len(p.Path); i++ {
			if p.Path[i] == '/' {
				allowedDirs[p.Path[:i]] = true
			}
		}
		return nil
	}
	ids := make(map[string]bool)
	var fileExecutor bool
	for _, p := range m.Components {
		foldedID := strings.ToLower(p.ID)
		if !validID(p.ID) || ids[foldedID] || !validVersion(p.Version) {
			return Result{}, errors.New("发行组件 ID 或版本无效，或 ID 重复")
		}
		ids[foldedID] = true
		if p.DefaultSelected != nil && (m.FormatVersion < 2 || p.Kind != "plugin") {
			return Result{}, errors.New("只有 v2 及以上的插件可声明默认选择")
		}
		if p.Kind == "panel" {
			if m.FormatVersion != 3 || p.PanelSchema == nil || *p.PanelSchema == 0 {
				return Result{}, errors.New("面板组件须使用 v3 清单并声明有效的 schema")
			}
		} else if p.PanelSchema != nil {
			return Result{}, errors.New("非面板组件不能声明面板 schema")
		}
		for _, f := range p.Files {
			if err := register(f); err != nil {
				return Result{}, err
			}
		}
		if p.Kind == "plugin" {
			if err := c.validatePlugin(p, m); err != nil {
				return Result{}, err
			}
			result.plugins[p.ID] = c.plugins[p.Path+"/plugin.json"].manifest
		} else if !validSystemComponent(p, m) {
			return Result{}, errors.New("系统或辅助组件类型、ID、目标平台、入口或载荷声明无效")
		}
		component := Component{ID: p.ID, Kind: p.Kind, Version: p.Version, Dependencies: append([]Dependency{}, p.Dependencies...)}
		switch p.Kind {
		case "panel":
			result.Panel = panelSummary(p, m, current)
			result.componentSHA256 = p.Files[0].SHA256
		case "agent", "plugin":
			result.NodeComponents = append(result.NodeComponents, component)
		case "devClient", "fileExecutor":
			fileExecutor = fileExecutor || p.Kind == "fileExecutor"
			result.AuxiliaryComponents = append(result.AuxiliaryComponents, component)
		}
	}
	if os == "linux" && ids["file.manager"] && !fileExecutor {
		return Result{}, errors.New("Linux 文件管理发行包缺少独立文件执行器")
	}
	for _, p := range m.Files {
		root, _, _ := strings.Cut(p.Path, "/")
		if strings.EqualFold(root, "bin") || strings.EqualFold(root, "plugins") {
			return Result{}, errors.New("公共文件不能占用组件载荷位置")
		}
		if err := register(p); err != nil {
			return Result{}, err
		}
	}
	if len(expected) != len(c.files) {
		return Result{}, errors.New("归档包含未声明的载荷")
	}
	for dir := range c.dirs {
		if !allowedDirs[dir] {
			return Result{}, errors.New("归档包含不属于声明载荷的目录")
		}
	}
	result.Upgradeable = result.Panel != nil || len(result.NodeComponents) > 0
	return result, nil
}

func validSystemComponent(p releaseComponent, m releaseManifest) bool {
	var id string
	switch p.Kind {
	case "agent":
		id = "gsm-agent"
	case "devClient":
		id = "gsm-dev-client"
	case "panel":
		id = "gsm-panel"
	case "fileExecutor":
		if m.FormatVersion < 2 || m.OS != "linux" || m.Arch != "x86_64" {
			return false
		}
		id = "gsm-file-executor"
	default:
		return false
	}
	entry := "bin/" + id
	if m.OS == "windows" {
		entry += ".exe"
	}
	return p.ID == id && p.Path == entry && p.PackageDigest == nil && p.PluginManifest == nil &&
		len(p.Dependencies) == 0 && len(p.Files) == 1 && p.Files[0].Path == p.Path
}

func panelSummary(p releaseComponent, m releaseManifest, current Target) *Panel {
	panel := &Panel{Version: p.Version, PanelSchema: int(*p.PanelSchema), CurrentVersion: current.Version,
		CurrentSchema: current.Schema, CurrentOS: current.OS, CurrentArch: current.Arch, Mismatches: []string{}}
	if m.OS != current.OS {
		panel.Mismatches = append(panel.Mismatches, "目标操作系统与当前面板不同")
	}
	if m.Arch != current.Arch {
		panel.Mismatches = append(panel.Mismatches, "目标架构与当前面板不同")
	}
	if uint64(*p.PanelSchema) != uint64(current.Schema) {
		panel.Mismatches = append(panel.Mismatches, "面板数据库 schema 与当前版本不同")
	}
	panel.Compatible = len(panel.Mismatches) == 0
	return panel
}

// encoding/json 默认宽容地接受大小写别名、重复键、缺失字段和若干 null；先按类型逐项核对。
func strictJSON(data []byte, dst any) bool {
	if !utf8.Valid(data) || !validSurrogates(data) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if !jsonShape(d, reflect.TypeOf(dst).Elem(), false) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF && json.Unmarshal(data, dst) == nil
}

func jsonShape(d *json.Decoder, t reflect.Type, nonull bool) bool {
	token, err := d.Token()
	if err != nil {
		return false
	}
	if t.Kind() == reflect.Pointer {
		if token == nil {
			return !nonull
		}
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		if token != json.Delim('{') {
			return false
		}
		var seen uint64
		for d.More() {
			key, err := d.Token()
			if err != nil {
				return false
			}
			matched := false
			for i := 0; i < t.NumField(); i++ {
				field := t.Field(i)
				name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
				if key != name {
					continue
				}
				if seen&(1<<i) != 0 || !jsonShape(d, field.Type, field.Tag.Get("strict") == "nonull") {
					return false
				}
				seen |= 1 << i
				matched = true
				break
			}
			if !matched {
				return false
			}
		}
		for i := 0; i < t.NumField(); i++ {
			if seen&(1<<i) == 0 && !strings.HasSuffix(t.Field(i).Tag.Get("json"), ",omitempty") {
				return false
			}
		}
		token, err = d.Token()
		return err == nil && token == json.Delim('}')
	case reflect.Slice:
		if token != json.Delim('[') {
			return false
		}
		for d.More() {
			if !jsonShape(d, t.Elem(), false) {
				return false
			}
		}
		token, err = d.Token()
		return err == nil && token == json.Delim(']')
	case reflect.String:
		_, ok := token.(string)
		return ok
	case reflect.Bool:
		_, ok := token.(bool)
		return ok
	case reflect.Uint32:
		n, ok := token.(json.Number)
		if !ok {
			return false
		}
		_, err := strconv.ParseUint(string(n), 10, 32)
		return err == nil
	}
	return false
}

// Go 的 JSON 解码会替换孤立代理项，Serde 会拒绝它们；避免同一输入得到不同摘要。
func validSurrogates(data []byte) bool {
	code := func(p []byte) uint64 {
		v, _ := strconv.ParseUint(string(p), 16, 16)
		return v
	}
	for i := 0; i+1 < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		i++
		if data[i] != 'u' || i+4 >= len(data) {
			continue
		}
		n := code(data[i+1 : i+5])
		if n >= 0xd800 && n <= 0xdfff {
			if n >= 0xdc00 || i+10 >= len(data) || string(data[i+5:i+7]) != "\\u" {
				return false
			}
			low := code(data[i+7 : i+11])
			if low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
		i += 4
	}
	return true
}
