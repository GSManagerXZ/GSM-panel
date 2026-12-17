package minecraftmarket

import (
	"context"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

const curseForgeMinecraft = 432

type curseForgeProject struct {
	ID                int    `json:"id"`
	GameID            int    `json:"gameId"`
	ClassID           int    `json:"classId"`
	Name              string `json:"name"`
	Summary           string `json:"summary"`
	AllowDistribution *bool  `json:"allowModDistribution"`
}

type curseForgeFile struct {
	ID           int      `json:"id"`
	GameID       int      `json:"gameId"`
	ModID        int      `json:"modId"`
	Name         string   `json:"fileName"`
	DisplayName  string   `json:"displayName"`
	Size         int64    `json:"fileLength"`
	URL          string   `json:"downloadUrl"`
	Available    bool     `json:"isAvailable"`
	IsServerPack bool     `json:"isServerPack"`
	GameVersions []string `json:"gameVersions"`
	Hashes       []struct {
		Algorithm int    `json:"algo"`
		Value     string `json:"value"`
	} `json:"hashes"`
	Dependencies []struct {
		ModID        int `json:"modId"`
		RelationType int `json:"relationType"`
	} `json:"dependencies"`
}

func curseForgeID(id string) bool {
	number, err := strconv.ParseInt(id, 10, 32)
	return err == nil && number > 0 && strconv.FormatInt(number, 10) == id
}

func curseForgeClass(core string) int {
	if IsPluginCore(core) {
		return 5 // Bukkit Plugins；此分类本身不是具体服务端分支的兼容证明。
	}
	return 6 // Minecraft Mods。
}

func curseForgeLoader(core string) string {
	switch core {
	case "forge":
		return "1"
	case "fabric":
		return "4"
	case "neoforge":
		return "6"
	default:
		return ""
	}
}

// curseForgeLoaderTags 是发行文件 gameVersions 中代表目标加载器的标记；
// Leaves、Pufferfish 是 Paper 分支，官方没有独立标记时按 Paper 核对。
func curseForgeLoaderTags(core string) []string {
	if core == "leaves" || core == "pufferfish" {
		return []string{core, "paper"}
	}
	return []string{core}
}

func (c *Client) searchCurseForge(ctx context.Context, t Target, query string) ([]Project, error) {
	filter := url.Values{
		"gameId": {strconv.Itoa(curseForgeMinecraft)}, "classId": {strconv.Itoa(curseForgeClass(t.Core))},
		"gameVersion": {t.MinecraftVersion}, "searchFilter": {query}, "pageSize": {"20"},
	}
	if loader := curseForgeLoader(t.Core); loader != "" {
		filter.Set("modLoaderType", loader)
	}
	var result struct {
		Data []curseForgeProject `json:"data"`
	}
	if err := c.get(ctx, CurseForge, "搜索项目", "/mods/search", filter, &result); err != nil {
		return nil, err
	}
	if result.Data == nil {
		return nil, unavailableMetadata("CurseForge 搜索响应缺少项目清单")
	}
	projects := make([]Project, 0, len(result.Data))
	for _, project := range result.Data {
		if project.ID > 0 && project.GameID == curseForgeMinecraft && project.ClassID == curseForgeClass(t.Core) {
			projects = append(projects, Project{CurseForge, strconv.Itoa(project.ID), project.Name, project.Summary})
		}
	}
	return projects, nil
}

func (c *Client) curseForgeProject(ctx context.Context, t Target, id string) (curseForgeProject, error) {
	var result struct {
		Data *curseForgeProject `json:"data"`
	}
	if err := c.get(ctx, CurseForge, "核对项目", "/mods/"+id, nil, &result); err != nil {
		return curseForgeProject{}, err
	}
	if result.Data == nil {
		return curseForgeProject{}, unavailableMetadata("CurseForge 响应缺少项目元数据")
	}
	project := *result.Data
	if strconv.Itoa(project.ID) != id || project.GameID != curseForgeMinecraft || project.ClassID != curseForgeClass(t.Core) {
		return curseForgeProject{}, invalid("CurseForge 项目编号、游戏或项目分类与所选目标不匹配")
	}
	return project, nil
}

func (c *Client) curseForgeVersions(ctx context.Context, t Target, id string) ([]Version, error) {
	project, err := c.curseForgeProject(ctx, t, id)
	if err != nil {
		return nil, err
	}
	filter := url.Values{"gameVersion": {t.MinecraftVersion}, "pageSize": {"50"}}
	if loader := curseForgeLoader(t.Core); loader != "" {
		filter.Set("modLoaderType", loader)
	}
	var result struct {
		Data []curseForgeFile `json:"data"`
	}
	if err := c.get(ctx, CurseForge, "查询发行文件", "/mods/"+id+"/files", filter, &result); err != nil {
		return nil, err
	}
	if result.Data == nil {
		return nil, unavailableMetadata("CurseForge 响应缺少发行文件清单")
	}
	versions := make([]Version, 0, len(result.Data))
	for _, release := range result.Data {
		if release.ID > 0 && release.ModID == project.ID && release.GameID == curseForgeMinecraft {
			file := curseForgeMetadata(t, project, release)
			// CurseForge 的发行记录就是文件，官方没有单独的发行版本编号。
			versions = append(versions, Version{file.FileID, release.DisplayName, []File{file}})
		}
	}
	return versions, nil
}

func (c *Client) resolveCurseForge(ctx context.Context, t Target, s Selection) (Artifact, error) {
	if s.FileID != s.VersionID {
		return Artifact{}, invalid("CurseForge 文件编号必须与发行版本编号一致，请刷新市场后重新选择")
	}
	project, err := c.curseForgeProject(ctx, t, s.ProjectID)
	if err != nil {
		return Artifact{}, err
	}
	var result struct {
		Data *curseForgeFile `json:"data"`
	}
	if err := c.get(ctx, CurseForge, "核对发行文件", "/mods/"+s.ProjectID+"/files/"+s.FileID, nil, &result); err != nil {
		return Artifact{}, err
	}
	if result.Data == nil {
		return Artifact{}, unavailableMetadata("CurseForge 响应缺少发行文件元数据")
	}
	release := *result.Data
	if strconv.Itoa(release.ID) != s.FileID || release.ModID != project.ID || release.GameID != curseForgeMinecraft {
		return Artifact{}, invalid("CurseForge 文件不属于所选项目及版本，请刷新市场后重新选择")
	}
	file := curseForgeMetadata(t, project, release)
	return Artifact{}, invalid(strings.Join(file.Blockers, "；"))
}

func curseForgeMetadata(t Target, project curseForgeProject, release curseForgeFile) File {
	file := File{strconv.Itoa(release.ID), release.Name, release.Size, []Dependency{}, []Dependency{}, []string{}}
	// 官方 v1 的 serverPackFileId / isServerPack 是整合包信息，不证明单个 JAR 的 Minecraft 服务端兼容性。
	file.Blockers = append(file.Blockers, "CurseForge 官方接口未提供可核验的单个 JAR 服务端兼容证据")
	if release.IsServerPack {
		file.Blockers = append(file.Blockers, "CurseForge 此发行文件是服务端整合包，不是单个模组或插件")
	}
	if !slices.Contains(release.GameVersions, t.MinecraftVersion) {
		file.Blockers = append(file.Blockers, "CurseForge 发行文件未明确支持目标 Minecraft 版本")
	}
	if !slices.ContainsFunc(release.GameVersions, func(version string) bool {
		return slices.ContainsFunc(curseForgeLoaderTags(t.Core), func(tag string) bool { return strings.EqualFold(version, tag) })
	}) {
		file.Blockers = append(file.Blockers, "CurseForge 官方元数据未明确标记目标加载器")
	}
	if project.AllowDistribution == nil || !*project.AllowDistribution || !release.Available || release.URL == "" {
		file.Blockers = append(file.Blockers, "CurseForge 发行者未允许第三方分发，或官方未提供可用下载地址")
	}
	dependenciesIncomplete := release.Dependencies == nil
	for _, dependency := range release.Dependencies {
		var target *[]Dependency
		switch dependency.RelationType {
		case 3:
			target = &file.Required
		case 5:
			target = &file.Conflicts
		case 2, 4:
			continue
		default:
			dependenciesIncomplete = true
			continue
		}
		if dependency.ModID <= 0 {
			dependenciesIncomplete = true
			continue
		}
		entry := Dependency{ProjectID: strconv.Itoa(dependency.ModID)}
		if !slices.Contains(*target, entry) {
			*target = append(*target, entry)
		}
	}
	if dependenciesIncomplete || len(file.Required) > 128 || len(file.Conflicts) > 128 {
		file.Blockers = append(file.Blockers, "CurseForge 必需依赖或冲突清单缺失、不完整或超出节点校验范围")
	}
	hashes := map[string]string{}
	for _, hash := range release.Hashes {
		if hash.Algorithm == 1 { // 官方枚举：1 为 SHA-1，2 为不受节点支持的 MD5。
			if prior, exists := hashes["sha1"]; exists && !strings.EqualFold(prior, hash.Value) {
				hashes["sha1"] = ""
			} else {
				hashes["sha1"] = hash.Value
			}
		}
	}
	_, digest := strongestHash(hashes)
	validateFile(&file, digest, release.URL)
	return file
}
