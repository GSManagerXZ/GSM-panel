package minecraftmarket

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
)

type modrinthProject struct {
	ID          string `json:"id"`
	ProjectType string `json:"project_type"`
	Status      string `json:"status"`
}

type modrinthVersion struct {
	ID           string               `json:"id"`
	ProjectID    string               `json:"project_id"`
	Name         string               `json:"name"`
	Status       string               `json:"status"`
	Environment  string               `json:"environment"`
	Loaders      []string             `json:"loaders"`
	GameVersions []string             `json:"game_versions"`
	Files        []modrinthFile       `json:"files"`
	Dependencies []modrinthDependency `json:"dependencies"`
}

type modrinthFile struct {
	Name   string            `json:"filename"`
	Size   int64             `json:"size"`
	URL    string            `json:"url"`
	Type   string            `json:"file_type"`
	Hashes map[string]string `json:"hashes"`
}

type modrinthDependency struct {
	ProjectID string `json:"project_id"`
	VersionID string `json:"version_id"`
	Type      string `json:"dependency_type"`
}

// modrinthQueryLoader 是搜索和发行查询使用的 Modrinth 加载器标签。
// Leaves、Pufferfish 是 Paper 分支，Modrinth 没有独立标签，按 paper 查询。
func modrinthQueryLoader(core string) string {
	if core == "leaves" || core == "pufferfish" {
		return "paper"
	}
	return core
}

// modrinthLoaderTags 是发行版须明确声明、才可视为目标加载器的标签；
// 不按 Bukkit、Spigot、Paper 等其他服务端分支推断兼容。
func modrinthLoaderTags(core string) []string {
	if loader := modrinthQueryLoader(core); loader != core {
		return []string{core, loader}
	}
	return []string{core}
}

func modrinthLoaderMatched(core string, loaders []string) bool {
	return slices.ContainsFunc(modrinthLoaderTags(core), func(tag string) bool { return slices.Contains(loaders, tag) })
}

func (c *Client) searchModrinth(ctx context.Context, t Target, query string) ([]Project, error) {
	typ, loader := "mod", modrinthQueryLoader(t.Core)
	if IsPluginCore(t.Core) {
		typ = "plugin"
	}
	facets := [][]string{{"project_type:" + typ}, {"categories:" + loader}, {"versions:" + t.MinecraftVersion}}
	if typ == "mod" {
		var environments []string
		for _, e := range modrinthServerEnvironments {
			environments = append(environments, "environment:"+e)
		}
		facets = append(facets, environments)
	}
	filter, _ := json.Marshal(facets)
	var result struct {
		Hits []struct {
			ID          string `json:"project_id"`
			Title       string `json:"title"`
			Description string `json:"description"`
		} `json:"hits"`
	}
	err := c.get(ctx, Modrinth, "搜索项目", "/search", url.Values{
		"query": {query}, "facets": {string(filter)}, "limit": {"20"},
	}, &result)
	if err != nil {
		return nil, err
	}
	if result.Hits == nil {
		return nil, unavailableMetadata("Modrinth 搜索响应缺少项目清单")
	}
	projects := make([]Project, 0, len(result.Hits))
	for _, hit := range result.Hits {
		if marketID(Modrinth, hit.ID) {
			projects = append(projects, Project{Modrinth, hit.ID, hit.Title, hit.Description})
		}
	}
	return projects, nil
}

func (c *Client) checkModrinthProject(ctx context.Context, t Target, id string) error {
	var project modrinthProject
	if err := c.get(ctx, Modrinth, "核对项目", "/project/"+id, nil, &project); err != nil {
		return err
	}
	if project.ID != id {
		return invalid("Modrinth 项目编号与所选项目不一致，请刷新市场后重新选择")
	}
	// v2 会把 plugin 映射为 mod，因此服务端插件还须由发行版的加载器标签证明。
	if project.ProjectType != "mod" && !(IsPluginCore(t.Core) && project.ProjectType == "plugin") {
		return invalid("Modrinth 项目不是目标支持的服务端模组或插件")
	}
	if project.Status != "" && project.Status != "approved" && project.Status != "unlisted" {
		return invalid("Modrinth 项目未公开发行或已撤下，请重新选择")
	}
	return nil
}

func (c *Client) modrinthVersions(ctx context.Context, t Target, id string) ([]Version, error) {
	if err := c.checkModrinthProject(ctx, t, id); err != nil {
		return nil, err
	}
	var releases []modrinthVersion
	loaders, _ := json.Marshal([]string{modrinthQueryLoader(t.Core)})
	versions, _ := json.Marshal([]string{t.MinecraftVersion})
	err := c.get(ctx, Modrinth, "查询发行版本", "/project/"+id+"/version", url.Values{
		"loaders": {string(loaders)}, "game_versions": {string(versions)}, "include_changelog": {"false"},
	}, &releases)
	if err != nil {
		return nil, err
	}
	owners, err := c.modrinthDependencyOwners(ctx, t, id, releases)
	if err != nil {
		return nil, err
	}
	result := make([]Version, 0, len(releases))
	for _, release := range releases {
		if release.ProjectID != id || !marketID(Modrinth, release.ID) {
			continue
		}
		files := modrinthArtifacts(t, release, owners)
		entry := Version{release.ID, release.Name, make([]File, 0, len(files))}
		for _, file := range files {
			entry.Files = append(entry.Files, file.File)
		}
		result = append(result, entry)
	}
	return result, nil
}

func (c *Client) resolveModrinth(ctx context.Context, t Target, s Selection) (Artifact, error) {
	if err := c.checkModrinthProject(ctx, t, s.ProjectID); err != nil {
		return Artifact{}, err
	}
	var release modrinthVersion
	if err := c.get(ctx, Modrinth, "核对发行版本", "/version/"+s.VersionID, nil, &release); err != nil {
		return Artifact{}, err
	}
	if release.ID != s.VersionID || release.ProjectID != s.ProjectID {
		return Artifact{}, invalid("Modrinth 版本不属于所选项目，请刷新市场后重新选择")
	}
	if blockers := modrinthCompatibility(t, release); len(blockers) != 0 {
		return Artifact{}, invalid(strings.Join(blockers, "；"))
	}
	index := slices.IndexFunc(release.Files, func(file modrinthFile) bool {
		_, id := strongestHash(file.Hashes)
		return id == s.FileID
	})
	if index < 0 {
		return Artifact{}, invalid("Modrinth 版本未包含所选摘要标识的文件，请刷新市场后重新选择")
	}
	owners, err := c.modrinthDependencyOwners(ctx, t, s.ProjectID, []modrinthVersion{release})
	if err != nil {
		return Artifact{}, err
	}
	file := modrinthArtifacts(t, release, owners)[index]
	if len(file.Blockers) != 0 {
		return Artifact{}, invalid(strings.Join(file.Blockers, "；"))
	}
	file.Selection = s
	return file, nil
}

var modrinthServerEnvironments = []string{
	"client_and_server", "client_only_server_optional", "server_only", "server_only_client_optional",
	"dedicated_server_only", "client_or_server", "client_or_server_prefers_both",
}

func modrinthCompatibility(t Target, release modrinthVersion) []string {
	blockers := []string{}
	if !slices.Contains(release.GameVersions, t.MinecraftVersion) {
		blockers = append(blockers, "Modrinth 发行版本未明确支持目标 Minecraft 版本")
	}
	if !modrinthLoaderMatched(t.Core, release.Loaders) {
		blockers = append(blockers, "Modrinth 发行版本未明确支持目标加载器（不按其他服务端分支推断兼容）")
	}
	if release.Status != "" && release.Status != "listed" && release.Status != "unlisted" && release.Status != "archived" {
		blockers = append(blockers, "Modrinth 发行版本未发布或不可用")
	}
	// 项目侧别可能来自其他版本，不能证明当前发行文件可在专用服务端使用。
	switch release.Environment {
	case "client_only", "singleplayer_only":
		blockers = append(blockers, "Modrinth 发行版本仅支持客户端或单人游戏")
	default:
		// 插件类发行版常不填环境；声明了目标加载器即可视为服务端插件。
		plugin := IsPluginCore(t.Core) && modrinthLoaderMatched(t.Core, release.Loaders) &&
			(release.Environment == "" || release.Environment == "unknown")
		if !plugin && !slices.Contains(modrinthServerEnvironments, release.Environment) {
			blockers = append(blockers, "Modrinth 发行版本未明确提供服务端兼容信息")
		}
	}
	return blockers
}

// modrinthDependencyOwners 以官方版本对象补足及核对依赖的项目归属，不用展示名或文件名推断。
func (c *Client) modrinthDependencyOwners(ctx context.Context, t Target, projectID string, releases []modrinthVersion) (map[string]string, error) {
	owners := make(map[string]string)
	seen := make(map[string]bool)
	var ids []string
	for _, release := range releases {
		if release.ProjectID != projectID || len(modrinthCompatibility(t, release)) != 0 {
			continue
		}
		for _, dep := range release.Dependencies {
			if (dep.Type == "required" || dep.Type == "incompatible") && marketID(Modrinth, dep.VersionID) && !seen[dep.VersionID] {
				seen[dep.VersionID] = true
				ids = append(ids, dep.VersionID)
				if len(ids) == 256 {
					break
				}
			}
		}
		if len(ids) == 256 {
			break
		}
	}
	for batch := range slices.Chunk(ids, 32) {
		filter, _ := json.Marshal(batch)
		var matches []struct {
			ID        string `json:"id"`
			ProjectID string `json:"project_id"`
		}
		err := c.get(ctx, Modrinth, "核对依赖版本", "/versions", url.Values{"ids": {string(filter)}}, &matches)
		if errors.Is(err, ErrInvalid) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, match := range matches {
			if slices.Contains(batch, match.ID) && marketID(Modrinth, match.ProjectID) {
				if owner, exists := owners[match.ID]; exists && owner != match.ProjectID {
					owners[match.ID] = ""
				} else {
					owners[match.ID] = match.ProjectID
				}
			}
		}
	}
	return owners, nil
}

func modrinthArtifacts(t Target, release modrinthVersion, owners map[string]string) []Artifact {
	blockers := modrinthCompatibility(t, release)
	required, conflicts := []Dependency{}, []Dependency{}
	incomplete := release.Dependencies == nil
	for _, dependency := range release.Dependencies {
		var target *[]Dependency
		switch dependency.Type {
		case "required":
			target = &required
		case "incompatible":
			target = &conflicts
		case "optional", "embedded":
			continue
		default:
			incomplete = true
			continue
		}
		projectID := dependency.ProjectID
		if dependency.VersionID != "" {
			owner := owners[dependency.VersionID]
			if owner == "" || (projectID != "" && owner != projectID) {
				incomplete = true
				continue
			}
			projectID = owner
		}
		if !marketID(Modrinth, projectID) {
			incomplete = true
			continue
		}
		entry := Dependency{projectID, dependency.VersionID}
		if !slices.Contains(*target, entry) {
			*target = append(*target, entry)
		}
	}
	if incomplete || len(required) > 128 || len(conflicts) > 128 {
		blockers = append(blockers, "Modrinth 必需依赖或冲突清单缺失、不完整或超出节点校验范围")
	}
	artifacts := make([]Artifact, 0, len(release.Files))
	ids := make(map[string]int)
	for _, upstream := range release.Files {
		algorithm, digest := strongestHash(upstream.Hashes)
		file := File{digest, upstream.Name, upstream.Size, required, conflicts, slices.Clone(blockers)}
		if upstream.Type != "" {
			file.Blockers = append(file.Blockers, "Modrinth 标记此文件为附加资源、辅助文件或未知类型，不能用作服务端 JAR")
		}
		validateFile(&file, digest, upstream.URL)
		ids[file.FileID]++
		artifacts = append(artifacts, Artifact{File: file, Algorithm: algorithm, Digest: digest, URL: upstream.URL})
	}
	for i := range artifacts {
		file := &artifacts[i]
		if file.FileID != "" && ids[file.FileID] > 1 {
			file.Blockers = append(file.Blockers, "Modrinth 文件摘要标识重复，无法确定所选文件")
		}
		file.ServerSide = len(file.Blockers) == 0
	}
	return artifacts
}
