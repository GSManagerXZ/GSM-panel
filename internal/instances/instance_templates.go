package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const templateNamespace = ".gsm-instance-templates"

type TemplateSource struct {
	Kind  string `json:"kind"`
	Label string `json:"label,omitempty"`
}

type TemplateSpec struct {
	Mode         string         `json:"mode"`
	GamePresetID string         `json:"gamePresetId,omitempty"`
	StopInput    string         `json:"stopInput,omitempty"`
	Config       map[string]any `json:"config"`
}

type TemplateView struct {
	ID            string             `json:"id"`
	NodeID        string             `json:"nodeId"`
	Name          string             `json:"name"`
	Description   string             `json:"description,omitempty"`
	WorkDir       string             `json:"workDir"`
	Status        string             `json:"status"`
	Version       int64              `json:"version"`
	UpdatedAt     time.Time          `json:"updatedAt"`
	Source        TemplateSource     `json:"source"`
	Spec          *TemplateSpec      `json:"spec,omitempty"`
	InstanceCount int                `json:"instanceCount"`
	HasFiles      *bool              `json:"hasFiles,omitempty"`
	FileReason    string             `json:"fileReason,omitempty"`
	Steam         *TemplateSteamView `json:"steam,omitempty"`
}

type TemplateReference struct {
	ID      string `json:"id"`
	NodeID  string `json:"nodeId"`
	Name    string `json:"name"`
	Version int64  `json:"version"`
}

type TemplateNewInput struct {
	RequestID   string `json:"requestId"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type TemplateEditInput struct {
	Version     int64         `json:"version"`
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Spec        *TemplateSpec `json:"spec,omitempty"`
}

type templateData struct {
	Directory Directory
	Source    TemplateSource
	Spec      *TemplateSpec
}

func encodeTemplateData(d Directory, source TemplateSource, spec *TemplateSpec) ([]byte, error) {
	return json.Marshal(templateData{Directory: d, Source: source, Spec: spec})
}

func decodeTemplateData(r store.InstanceTemplateRow) (d templateData, err error) {
	err = json.Unmarshal(r.Data, &d)
	if err == nil && (d.Directory.Binding == nil || d.Directory.Path != r.WorkDir) {
		err = catalogInvalid("模板登记的工作目录或目录证明不完整，请按原操作核对")
	}
	return
}

func templateView(r store.InstanceTemplateRow, data templateData) TemplateView {
	return TemplateView{ID: r.ID, NodeID: r.NodeID, Name: r.Name, Description: r.Description, WorkDir: r.WorkDir,
		Status: r.Status, Version: r.Version, UpdatedAt: r.UpdatedAt, Source: data.Source, Spec: data.Spec, InstanceCount: r.InstanceCount}
}

func templateServiceError(err error) error {
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return ErrNotFound
	case errors.Is(err, store.ErrInstanceTemplateMode), errors.Is(err, store.ErrInstanceTemplateBusy):
		return fmt.Errorf("%w：%s", ErrConflict, err)
	default:
		return err
	}
}

func (s *Service) templateMode(ctx context.Context, a Actor) error {
	if err := a.check(true); err != nil {
		return err
	}
	m, err := s.db.PanelNodeMode(ctx)
	if err == nil && m.Mode != store.MultiNode {
		err = store.ErrInstanceTemplateMode
	}
	return templateServiceError(err)
}

func (s *Service) readInstanceTemplate(ctx context.Context, node, id string) (store.InstanceTemplateRow, templateData, error) {
	r, err := s.db.InstanceTemplate(ctx, node, id)
	if err != nil {
		return r, templateData{}, templateServiceError(err)
	}
	d, err := decodeTemplateData(r)
	return r, d, err
}

func (s *Service) ListInstanceTemplates(ctx context.Context, a Actor, node string) ([]TemplateView, error) {
	if err := s.templateMode(ctx, a); err != nil {
		return nil, err
	}
	if _, err := s.db.Node(ctx, node); err != nil {
		return nil, err
	}
	rows, err := s.db.InstanceTemplates(ctx, node)
	if err != nil {
		return nil, err
	}
	out := make([]TemplateView, 0, len(rows))
	for _, row := range rows {
		d, err := decodeTemplateData(row)
		if err != nil {
			return nil, err
		}
		out = append(out, templateView(row, d))
	}
	return out, s.templateMode(ctx, a)
}

func (s *Service) GetInstanceTemplate(ctx context.Context, a Actor, node, id string) (TemplateView, error) {
	if err := s.templateMode(ctx, a); err != nil {
		return TemplateView{}, err
	}
	r, d, err := s.readInstanceTemplate(ctx, node, id)
	if err != nil {
		return TemplateView{}, err
	}
	v := templateView(r, d)
	if op, err := s.originalTemplateSteam(ctx, r, d); err != nil {
		return TemplateView{}, err
	} else if op != nil {
		v.Steam = &TemplateSteamView{AppID: op.AppID, Branch: normalizeSteamBranch(op.Branch), RequiresAccount: op.AccountID != ""}
	}
	if r.Status == "ready" {
		has, e := s.templateHasFiles(ctx, r, d.Directory)
		if e == nil {
			v.HasFiles = &has
		} else {
			v.FileReason = "暂不能核实模板文件：" + e.Error()
		}
	}
	return v, s.templateMode(ctx, a)
}

func (s *Service) authorizeTemplateFiles(ctx context.Context, a Actor, node, id string, write bool) (store.InstanceTemplateRow, Directory, error) {
	if err := s.templateMode(ctx, a); err != nil {
		return store.InstanceTemplateRow{}, Directory{}, err
	}
	r, d, err := s.readInstanceTemplate(ctx, node, id)
	if err == nil && r.Status != "ready" {
		err = store.ErrInstanceTemplateBusy
	}
	if err == nil && write {
		busy, e := s.db.InstanceTemplateBusy(ctx, node, id)
		if e != nil {
			err = e
		} else if busy {
			err = store.ErrInstanceTemplateBusy
		}
	}
	return r, d.Directory, templateServiceError(err)
}

func templateLabels(name, description string) (string, string, error) {
	name, description = strings.TrimSpace(name), strings.TrimSpace(description)
	if name == "" || len(name) > 512 || !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return "", "", catalogInvalid("请填写有效的模板名称，不超过 512 字节且不能包含控制字符")
	}
	if len(description) > 4096 || !utf8.ValidString(description) || strings.ContainsRune(description, 0) {
		return "", "", catalogInvalid("模板说明不能超过 4096 字节或包含空字符")
	}
	return name, description, nil
}

func (s *Service) EditInstanceTemplate(ctx context.Context, a Actor, node, id string, in TemplateEditInput) (TemplateView, error) {
	defer s.lock(templateLockKey(id))()
	r, dir, err := s.authorizeTemplateFiles(ctx, a, node, id, true)
	if err != nil {
		return TemplateView{}, err
	}
	if r.Version != in.Version {
		return TemplateView{}, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	name, description, err := templateLabels(in.Name, in.Description)
	if err != nil {
		return TemplateView{}, err
	}
	d, err := decodeTemplateData(r)
	if err != nil {
		return TemplateView{}, err
	}
	if in.Spec != nil {
		wire := s.deploymentWire(r.Registration)
		caps, err := wire.Capabilities(ctx, node)
		if err != nil {
			return TemplateView{}, err
		}
		if err := templateVerifyBound(ctx, wire, node, caps, dir); err != nil {
			return TemplateView{}, err
		}
		previousImage := ""
		if d.Spec != nil && d.Spec.Mode == "docker" {
			previousImage = catalogString(d.Spec.Config, "image")
		}
		checked, err := s.validateTemplateSpec(ctx, wire, node, caps, dir.Path, *in.Spec, previousImage)
		if err != nil {
			return TemplateView{}, err
		}
		d.Spec = &checked
	}
	r.Name, r.Description, r.UpdatedAt = name, description, s.now().UTC()
	r.Data, err = encodeTemplateData(dir, d.Source, d.Spec)
	if err != nil {
		return TemplateView{}, err
	}
	if err := a.check(true); err != nil {
		return TemplateView{}, err
	}
	if err := s.db.EditInstanceTemplate(ctx, r); err != nil {
		return TemplateView{}, templateServiceError(err)
	}
	r.Version++
	s.record(ctx, a, "updateInstanceTemplate", "编辑实例模板", r.Name, "completed")
	return templateView(r, d), nil
}

func templateLockKey(id string) string { return "template:" + id }

func templateSpecFromConfig(mode, presetID, stopInput, root, osName string, config map[string]any) TemplateSpec {
	// 只携带创建表单识别的运行规格；不把部署认证或节点实例身份存入模板。
	clean := map[string]any{"mode": mode}
	var keys []string
	if mode == "docker" {
		keys = []string{"image", "args", "startCommand", "mounts", "ports", "env", "workingDir", "limits", "cpuCores", "networkMode"}
	} else {
		keys = []string{"program", "args", "startCommand", "recordLogs", "cols", "rows", "limits", "stopOnStdinEof", "cpuCores", "managedStdin", "environmentId"}
	}
	for _, key := range keys {
		if v, ok := config[key]; ok {
			clean[key] = v
		}
	}
	if mode == "docker" {
		var mounts []any
		for _, raw := range templateArray(clean["mounts"]) {
			m, _ := raw.(map[string]any)
			path := catalogString(m, "source")
			if m["useWorkDir"] == true || templateContainsPath(osName, root, path) {
				mounts = append(mounts, m)
			}
		}
		clean["mounts"] = mounts
	}
	return TemplateSpec{Mode: mode, GamePresetID: presetID, StopInput: stopInput, Config: clean}
}

func templateArray(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	if ss, ok := v.([]string); ok {
		a := make([]any, len(ss))
		for i := range ss {
			a[i] = ss[i]
		}
		return a
	}
	return nil
}

func templateContainsPath(osName, root, candidate string) bool {
	if !catalogAbsolute(osName, candidate) || !catalogAbsolute(osName, root) {
		return false
	}
	base, key := catalogPathKey(osName, root), catalogPathKey(osName, candidate)
	return key == base || strings.HasPrefix(key, strings.TrimRight(base, "/")+"/")
}

func templateRelocate(osName, source, target string, config map[string]any) map[string]any {
	relocate := func(candidate string, mount bool) string {
		if !templateContainsPath(osName, source, candidate) {
			return candidate
		}
		if catalogPathKey(osName, candidate) == catalogPathKey(osName, source) {
			return target
		}
		// 按路径段取后缀，不用 Windows 大小写折叠过的路径改写文件名。
		base, path := source, candidate
		if osName == "windows" {
			base, path = templateWindowsPath(base), templateWindowsPath(path)
		}
		key := strings.TrimRight(base, "/")
		if len(path) > len(key)+1 && (strings.HasPrefix(path, key+"/") || osName == "windows" && strings.EqualFold(path[:len(key)+1], key+"/")) {
			relative := path[len(key)+1:]
			for _, part := range strings.Split(relative, "/") {
				if part == "" || part == "." || part == ".." || !mount && strings.ContainsAny(part, "\r\n;&|<>`$") {
					return candidate
				}
			}
			if osName == "windows" {
				relative = strings.ReplaceAll(relative, "/", `\`)
			}
			return catalogJoin(osName, target, relative)
		}
		return candidate
	}
	out := maps.Clone(config)
	if out["mode"] != "docker" {
		for _, k := range []string{"cwd", "program"} {
			if v, ok := out[k].(string); ok {
				out[k] = relocate(v, false)
			}
		}
		if rows := templateArray(out["args"]); rows != nil {
			rows = slices.Clone(rows)
			opaque := false
			for i, raw := range rows {
				if v, ok := raw.(string); ok {
					if opaque {
						// shell 的脚本文本不是结构化路径（即使碰巧以宿主路径开头）。
						opaque = false
						continue
					}
					switch strings.ToLower(v) {
					case "-c", "/c", "/k", "-command", "-encodedcommand":
						opaque = true
					default:
						rows[i] = relocate(v, false)
					}
				}
			}
			out["args"] = rows
		}
	}
	if rows := templateArray(out["mounts"]); rows != nil {
		rows = slices.Clone(rows)
		for i, raw := range rows {
			if v, ok := raw.(map[string]any); ok {
				m := maps.Clone(v)
				if v, ok := m["source"].(string); ok {
					m["source"] = relocate(v, true)
				}
				rows[i] = m
			}
		}
		out["mounts"] = rows
	}
	return out
}

func templateRelocateCommand(osName, mode, source, target, command string) string {
	if mode == "docker" || source == target {
		return command
	}
	structured, err := catalogCommandForAgent(mode, map[string]any{"mode": mode, "startCommand": command})
	if err != nil {
		return command
	}
	relocated := templateRelocate(osName, source, target, structured)
	return catalogString(catalogCommandForView(relocated), "startCommand")
}

func templateWindowsPath(p string) string {
	p = strings.ReplaceAll(p, `\`, "/")
	if strings.HasPrefix(strings.ToLower(p), "//?/unc/") {
		return "//" + p[8:]
	}
	if strings.HasPrefix(p, "//?/") {
		return p[4:]
	}
	return p
}
