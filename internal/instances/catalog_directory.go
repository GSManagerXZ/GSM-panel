package instances

import (
	"context"
	"errors"
	"maps"
	"path"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type OptionsView struct {
	instancewire.Caps
	NodeID                string   `json:"nodeId"`
	NodeName              string   `json:"nodeName"`
	BasePath              string   `json:"basePath"`
	HostBasePath          string   `json:"hostBasePath,omitempty"`
	DirectoryGeneration   string   `json:"directoryGeneration,omitempty"`
	SuggestedPath         string   `json:"suggestedPath"`
	SuggestedFilePath     string   `json:"suggestedFilePath,omitempty"`
	RequestID             string   `json:"requestId"`
	StorageUsageSupported bool     `json:"storageUsageSupported,omitempty"`
	StorageQuotaModes     []string `json:"storageQuotaModes,omitempty"`
}

type DirectoryPage struct {
	instancewire.DirectoryPage
	Generation string `json:"generation"`
}

func (s *Service) Options(ctx context.Context, actor Actor, node string) (OptionsView, error) {
	if err := actor.check(true); err != nil {
		return OptionsView{}, err
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	c, err := s.wire.Capabilities(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	base, err := s.getBase(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	if err := actor.check(true); err != nil {
		return OptionsView{}, err
	}
	return s.catalogNodeOptions(ctx, actor, n.ID, n.Name, base, c)
}

func (s *Service) catalogEffectiveBase(ctx context.Context, actor Actor, node, base string, c instancewire.Caps) string {
	if c.OS != "linux" {
		return base
	}
	if c.FileRoot == "" || !c.DirectoryBinding {
		return ""
	}
	d, err := s.catalogResolve(ctx, actor, node, c, c.FileRoot, "file", c.DirectoryGeneration, false)
	if err != nil {
		return ""
	}
	return d.Path
}

func (s *Service) catalogNodeOptions(ctx context.Context, actor Actor, node, name, base string, c instancewire.Caps) (OptionsView, error) {
	base = s.catalogEffectiveBase(ctx, actor, node, base, c)
	options := catalogOptions(node, name, base, c)
	if c.OS == "linux" && base != "" {
		options.HostBasePath = base
		options.SuggestedFilePath = catalogJoin(c.OS, c.FileRoot, options.RequestID)
		options.DirectoryGeneration = c.DirectoryGeneration
	}
	if c.SupportsAction(instancewire.Files, storageCapabilitiesAction, false) {
		if capability, err := s.storageCapability(ctx, node); err == nil && capability.Enabled {
			options.StorageUsageSupported = true
			providers := make(map[string]bool)
			for _, mode := range c.Modes {
				provider := catalogProvider(mode)
				allowed, checked := providers[provider]
				if !checked && provider != "" {
					allowed, _ = s.storageControl(ctx, node, provider)
					providers[provider] = allowed
				}
				if allowed {
					options.StorageQuotaModes = append(options.StorageQuotaModes, mode)
				}
			}
		}
	}
	if err := actor.check(true); err != nil {
		return OptionsView{}, err
	}
	return options, nil
}

func catalogOptions(node, name, base string, c instancewire.Caps) OptionsView {
	key := uuid.NewString()
	return OptionsView{Caps: c, NodeID: node, NodeName: name, BasePath: base, SuggestedPath: catalogJoin(c.OS, base, key), RequestID: key}
}

func (s *Service) SetBase(ctx context.Context, actor Actor, node, base string) (OptionsView, error) {
	if err := actor.check(true); err != nil {
		return OptionsView{}, err
	}
	defer s.lock("dirs:" + node)()
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	c, err := s.wire.Capabilities(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	if c.OS == "linux" {
		return OptionsView{}, catalogInvalid("Linux 默认目录使用节点脚本授权根的文件视图，请在创建时填写根内路径或显式选择宿主路径")
	}
	if base != "" && !catalogAbsolute(c.OS, base) {
		return OptionsView{}, catalogInvalid("目录起点须为目标节点的宿主绝对路径")
	}
	if err := actor.check(true); err != nil {
		return OptionsView{}, err
	}
	current, err := s.getBase(ctx, node)
	if err != nil {
		return OptionsView{}, err
	}
	if current != base {
		if err := s.setBase(ctx, node, base); err != nil {
			return OptionsView{}, err
		}
		s.record(ctx, actor, "setInstanceDirectoryBase", "设置实例目录起点：「"+n.Name+"」", node, "success")
	}
	return s.catalogNodeOptions(ctx, actor, n.ID, n.Name, base, c)
}

func (s *Service) Directories(ctx context.Context, actor Actor, node, p, cursor string) (DirectoryPage, error) {
	if err := actor.check(true); err != nil {
		return DirectoryPage{}, err
	}
	raw, err := s.wire.Directories(ctx, node, p, cursor)
	if err != nil {
		return DirectoryPage{}, err
	}
	if err := actor.check(true); err != nil {
		return DirectoryPage{}, err
	}
	page, ok := raw.(instancewire.DirectoryPage)
	if !ok || page.Generation == "" {
		return DirectoryPage{}, errors.New("节点未返回可信目录分页与授权代次")
	}
	return DirectoryPage{DirectoryPage: page, Generation: page.Generation}, nil
}

func catalogAbsolute(os, p string) bool {
	if len(p) == 0 || strings.ContainsRune(p, 0) {
		return false
	}
	if os == "linux" {
		return strings.HasPrefix(p, "/")
	}
	if os != "windows" {
		return false
	}
	p = strings.ReplaceAll(p, "/", `\`)
	if strings.HasPrefix(p, `\\`) {
		server, share, found := strings.Cut(p[2:], `\`)
		return found && server != "" && share != "" && !strings.HasPrefix(share, `\`)
	}
	return len(p) >= 3 && (p[0] >= 'a' && p[0] <= 'z' || p[0] >= 'A' && p[0] <= 'Z') && p[1:3] == `:\`
}

func catalogSplit(os, p string) (string, string, bool) {
	normal := p
	if os == "windows" {
		normal = strings.ReplaceAll(p, `\`, "/")
	}
	i := strings.LastIndexByte(normal, '/')
	if i < 0 || i == len(p)-1 {
		return "", "", false
	}
	end := i
	if i == 0 || os == "windows" && i > 0 && p[i-1] == ':' {
		end++
	}
	parent, child := p[:end], p[i+1:]
	return parent, child, child != "." && child != ".." && catalogAbsolute(os, parent)
}

func catalogJoin(os, base, key string) string {
	if !catalogAbsolute(os, base) {
		return ""
	}
	if os == "windows" {
		return strings.TrimRight(base, `\/`) + `\` + key
	}
	return strings.TrimRight(base, "/") + "/" + key
}

func catalogPathKey(os, p string) string {
	if os == "windows" {
		p = strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
		if strings.HasPrefix(p, "//?/unc/") {
			p = "//" + strings.TrimPrefix(p, "//?/unc/")
		} else if strings.HasPrefix(p, "//?/") && len(p) >= 7 && p[5:7] == ":/" {
			p = p[4:]
		}
	}
	return path.Clean(p)
}

func catalogOverlap(os, a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	a, b = catalogPathKey(os, a), catalogPathKey(os, b)
	return a == b || strings.HasPrefix(a, strings.TrimRight(b, "/")+"/") || strings.HasPrefix(b, strings.TrimRight(a, "/")+"/")
}

func catalogString(m map[string]any, k string) string { v, _ := m[k].(string); return v }

func catalogReferences(os string, config map[string]any, primary *Directory) (string, []Directory) {
	refs := []Directory{}
	add := func(d Directory) {
		if d.Path == "" {
			return
		}
		for _, old := range refs {
			if catalogPathKey(os, old.Path) == catalogPathKey(os, d.Path) {
				return
			}
		}
		refs = append(refs, d)
	}
	work := catalogString(config, "cwd")
	if primary != nil {
		work = primary.Path
		add(*primary)
	} else if work != "" {
		add(Directory{Path: work})
	}
	if mounts, ok := config["mounts"].([]any); ok {
		for _, raw := range mounts {
			m, _ := raw.(map[string]any)
			add(Directory{Path: catalogString(m, "source")})
		}
	}
	return work, refs
}

func catalogWithDirectory(os, mode, entered, host string, config map[string]any) (map[string]any, error) {
	cfg := maps.Clone(config)
	if cfg == nil {
		cfg = map[string]any{}
	}
	if mode != "docker" {
		cfg["cwd"] = host
		return cfg, nil
	}
	raw, ok := cfg["mounts"].([]any)
	if !ok {
		return nil, catalogInvalid("Docker 工作目录必须声明明确的数据挂载")
	}
	mounts := make([]any, len(raw))
	found := false
	for i, v := range raw {
		m, ok := v.(map[string]any)
		if !ok {
			return nil, catalogInvalid("Docker 数据挂载格式无效")
		}
		m = maps.Clone(m)
		if use, hasReference := m["useWorkDir"]; hasReference {
			if _, hasSource := m["source"]; use != true || hasSource {
				return nil, catalogInvalid("Docker 挂载选择使用工作目录时不能同时填写宿主路径")
			}
			delete(m, "useWorkDir")
			m["source"] = host
		}
		source := catalogString(m, "source")
		if !catalogAbsolute(os, source) {
			return nil, catalogInvalid("Docker 挂载源必须使用工作目录或填写节点宿主绝对路径")
		}
		if strings.TrimRight(source, "/") == strings.TrimRight(host, "/") {
			m["source"] = host
			found = true
		}
		mounts[i] = m
	}
	if !found {
		// 旧版只会把所选工作目录直接放进 source；已明确绑定主目录时，不重写其他同名的宿主路径。
		for _, item := range mounts {
			m := item.(map[string]any)
			if strings.TrimRight(catalogString(m, "source"), "/") == strings.TrimRight(entered, "/") {
				m["source"] = host
				found = true
			}
		}
	}
	if !found {
		return nil, catalogInvalid("Docker 需要把所选工作目录用作至少一个数据挂载的来源，请修改后重试")
	}
	cfg["mounts"] = mounts
	return cfg, nil
}

func catalogBound(node, os, generation, entered, view string, out map[string]any, owned bool) (Directory, error) {
	b, ok := out["binding"].(map[string]any)
	proof, _ := b["proof"].(map[string]any)
	_, hasRemoval := b["canRemove"].(bool)
	host, file := catalogString(b, "hostPath"), catalogString(b, "filePath")
	expected := host
	if view == "file" {
		expected = file
	}
	if !ok || !instancewire.MatchesDirectoryNode(node, catalogString(out, "nodeId")) || generation == "" || catalogString(b, "generation") != generation ||
		!catalogAbsolute(os, host) || !catalogAbsolute(os, file) || catalogPathKey(os, entered) != catalogPathKey(os, expected) ||
		catalogString(proof, "identity") == "" || !hasRemoval {
		return Directory{}, errors.New("节点目录回执的节点、路径、文件授权或对象身份不符")
	}
	// 创建证明归属；canRemove 和出生信息只决定之后能否安全清理。
	return Directory{Path: host, Binding: b, Owned: owned}, nil
}

func (s *Service) catalogResolve(ctx context.Context, actor Actor, node string, c instancewire.Caps, p, view, generation string, create bool) (Directory, error) {
	return resolveCatalogDirectory(ctx, s.wire, actor, node, c, p, view, generation, create)
}

func resolveCatalogDirectory(ctx context.Context, wire Gateway, actor Actor, node string, c instancewire.Caps, p, view, generation string, create bool) (Directory, error) {
	if view == "" {
		view = "host"
	}
	if view != "host" && view != "file" || !catalogAbsolute(c.OS, p) {
		return Directory{}, catalogInvalid("工作目录必须是目标节点的绝对路径，且目录视图须为 host 或 file")
	}
	if view == "file" && (generation == "" || generation != c.DirectoryGeneration) {
		return Directory{}, catalogInvalid("目录授权代次已变化，请重新选择目录")
	}
	if view == "host" && generation != "" {
		return Directory{}, catalogInvalid("仅文件视图可提交预览代次")
	}
	if create {
		if !c.DirectoryBinding {
			return Directory{}, catalogInvalid("当前节点无法创建带身份绑定的新目录；可手填已存在的宿主目录")
		}
		return Directory{Path: p}, nil
	}
	if !c.DirectoryBinding {
		if view == "file" {
			return Directory{}, catalogInvalid("当前文件插件无法核实宿主映射，请手填已存在的宿主目录")
		}
		return Directory{Path: p}, nil
	}
	if err := actor.check(true); err != nil {
		return Directory{}, err
	}
	out, err := wire.Call(ctx, node, instancewire.Files, "file.resolveDirectory", uuid.NewString(), map[string]any{"path": p, "view": view})
	if err != nil {
		// 宿主可访问范围可能大于 Linux 文件授权；显式宿主路径不据此取得任何清理权。
		if view == "host" && c.OS == "linux" && status.Code(err) == codes.InvalidArgument && strings.HasSuffix(status.Convert(err).Message(), "宿主目录不在当前文件授权根内") {
			return Directory{Path: p}, nil
		}
		return Directory{}, err
	}
	return catalogBound(node, c.OS, c.DirectoryGeneration, p, view, out, false)
}

func (s *Service) catalogDirectoryGuards(ctx context.Context, r Record, os string, refs []Directory) error {
	if err := s.rejectTemplateDirectories(ctx, r.NodeID, os, refs); err != nil {
		return err
	}
	if err := s.rejectPendingTemplateInstanceDirectories(ctx, r.NodeID, os, refs, r.ID); err != nil {
		return err
	}
	if len(refs) != 0 {
		ops, err := s.operations(ctx, "", true)
		if err != nil {
			return err
		}
		for _, op := range ops {
			if op.Action != "clone" || op.ClonePlan == nil || op.CatalogRecord == nil || op.CatalogRecord.NodeID != r.NodeID || op.ClonedInstanceID == r.ID {
				continue
			}
			for _, d := range refs {
				if catalogOverlap(os, d.Path, op.ClonePlan.TargetHost) {
					return catalogInvalid("工作目录或挂载与在途克隆目标重叠；请先核对原克隆操作")
				}
			}
		}
	}
	for _, d := range refs {
		busy, err := s.db.SteamDirectoryBusy(ctx, r.NodeID, catalogPathKey(os, d.Path), "")
		if err != nil {
			return err
		}
		if busy {
			return catalogInvalid("工作目录或挂载与正在部署的目录重叠；请先核查原任务")
		}
	}
	records, err := s.all(ctx)
	if err != nil {
		return err
	}
	for _, other := range records {
		if other.ID == r.ID || other.NodeID != r.NodeID || !other.Deleting {
			continue
		}
		for _, own := range refs {
			for _, d := range other.Directories {
				if catalogOverlap(os, own.Path, d.Path) || catalogSameBinding(own, d) {
					return catalogInvalid("工作目录或挂载与正在清理的实例目录重叠；请先核查原清理操作")
				}
			}
		}
	}
	return nil
}

func catalogMergeDirectories(os string, previous, refs []Directory) []Directory {
	all := append([]Directory{}, previous...)
	for _, d := range refs {
		found := false
		for _, old := range all {
			if catalogPathKey(os, old.Path) == catalogPathKey(os, d.Path) && (!d.Owned || old.Owned && catalogSameBinding(d, old)) {
				// 同一路径重新创建时保留两次绑定；不能用当前对象替换旧清单。
				found = true
				break
			}
		}
		if !found {
			all = append(all, d)
		}
	}
	return all
}
