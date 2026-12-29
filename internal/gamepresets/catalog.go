package gamepresets

import (
	_ "embed"
	"encoding/json"
	"slices"
)

// 目录和字段说明衍生自 MCSManager（Copyright 2025 MCSManager，Apache-2.0）
// da1cb82382750bbceed0783e54269cdf994042a6；许可和改动声明随 Web 资源分发。
//
//go:embed mcsm_fields.json
var fieldData []byte

func Catalog() []Preset {
	var metadata map[string]FileDefinition
	if err := json.Unmarshal(fieldData, &metadata); err != nil {
		panic("内置游戏预设字段数据无效")
	}
	makeFile := func(id, path, parser, group, desc string) FileDefinition {
		f, ok := metadata[id]
		if ok {
			desc = f.Description
		}
		return FileDefinition{ID: id, Path: path, Parser: parser, Group: group, Description: desc, Fields: f.Fields}
	}
	files := []FileDefinition{
		makeFile("minecraft-java-server-properties", "server.properties", ParserProperties, "Minecraft Java", "服务器属性"),
		makeFile("minecraft-java-eula", "eula.txt", ParserProperties, "Minecraft Java", "EULA 状态"),
		makeFile("spigot-config", "spigot.yml", ParserYAML, "Spigot", "Spigot 配置"),
		makeFile("bukkit-config", "bukkit.yml", ParserYAML, "Bukkit", "Bukkit 配置"),
		makeFile("bungeecord-config", "config.yml", ParserYAML, "BungeeCord", "BungeeCord 配置"),
		makeFile("velocity-config", "velocity.toml", ParserTOML, "Velocity", "Velocity 配置"),
		makeFile("minecraft-bedrock-server-properties", "server.properties", ParserProperties, "Bedrock", "Bedrock 服务器属性"),
		makeFile("mohist-config", "mohist-config/mohist.yml", ParserYAML, "Mohist", "Mohist 配置"),
		makeFile("paper-legacy-config", "paper.yml", ParserYAML, "Paper", "Paper 旧版配置"),
		makeFile("paper-global-config", "config/paper-global.yml", ParserYAML, "Paper", "Paper 全局配置"),
		makeFile("paper-world-defaults", "config/paper-world-defaults.yml", ParserYAML, "Paper", "Paper 世界默认配置"),
		makeFile("purpur-config", "purpur.yml", ParserYAML, "Purpur", "Purpur 配置"),
		makeFile("pufferfish-config", "pufferfish.yml", ParserYAML, "Pufferfish", "Pufferfish 配置"),
		makeFile("geyser-config", "config.yml", ParserYAML, "Geyser", "Geyser 配置"),
		makeFile("mcdr-config", "config.yml", ParserYAML, "MCDR", "MCDR 配置"),
		makeFile("mcdr-permission", "permission.yml", ParserYAML, "MCDR", "MCDR 权限配置"),
		makeFile("tshock-config", "tshock/config.json", ParserJSON, "TShock", "TShock 配置"),
		makeFile("forge-config", "config/fml.toml", ParserTOML, "Forge", "Forge 配置"),
		makeFile("neoforge-server", "config/neoforge-server.toml", ParserTOML, "NeoForge", "NeoForge 服务端配置"),
		makeFile("neoforge-common", "config/neoforge-common.toml", ParserTOML, "NeoForge", "NeoForge 通用配置"),
		makeFile("leaves-config", "leaves.yml", ParserYAML, "Leaves", "Leaves 配置"),
		makeFile("terraria-serverconfig", "serverconfig.txt", ParserLineKV, "Terraria", "Terraria 行式配置"),
		makeFile("hytale-config", "config.json", ParserJSON, "Hytale", "Hytale 配置"),
	}
	groups := []struct {
		id, name string
		indices  []int
	}{
		{"minecraft-java", "Minecraft（Java）", []int{1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21}},
		{"bukkit", "Minecraft（Bukkit）", []int{1, 2, 3, 4}},
		{"spigot", "Minecraft（Spigot）", []int{1, 2, 3, 4}},
		{"paper", "Minecraft（Paper）", []int{1, 2, 3, 4, 9, 10, 11, 12}},
		{"folia", "Minecraft（Folia）", []int{1, 2, 3, 4, 10, 11}},
		{"leaves", "Minecraft（Leaves）", []int{1, 2, 3, 4, 10, 11, 21}},
		{"pufferfish", "Minecraft（Pufferfish）", []int{1, 2, 3, 4, 10, 11, 13, 21}},
		{"purpur", "Minecraft（Purpur）", []int{1, 2, 3, 4, 10, 11, 12, 21}},
		{"forge", "Minecraft（Forge）", []int{1, 2, 18}},
		{"neoforge", "Minecraft（NeoForge）", []int{1, 2, 19, 20}},
		{"fabric", "Minecraft（Fabric）", []int{1, 2}},
		{"sponge", "Minecraft（Sponge）", []int{1, 2}},
		{"mohist", "Minecraft（Mohist）", []int{1, 2, 3, 4, 8}},
		{"bungeecord", "Minecraft（BungeeCord）", []int{5}},
		{"velocity", "Minecraft（Velocity）", []int{6}},
		{"geyser", "Minecraft（Geyser）", []int{14}},
		{"mcdr", "MCDR", []int{15, 16}},
		{"minecraft-bedrock", "Minecraft（Bedrock）", []int{7}},
		{"bds", "Minecraft（BDS）", []int{7}},
		{"terraria", "Terraria", []int{17, 22}},
		{"hytale", "Hytale", []int{23}},
	}
	out := make([]Preset, 0, len(groups))
	for _, g := range groups {
		p := Preset{Summary: Summary{ID: "builtin:" + g.id, Source: "builtin", TypeName: g.name, DisplayName: g.name, Version: "mcsm-da1cb823", Revision: 1}, BackupDirectories: []string{}}
		for _, i := range g.indices {
			p.Files = append(p.Files, files[i-1])
		}
		out = append(out, p)
	}
	return out
}

func clonePreset(p Preset) Preset {
	p.Files = slices.Clone(p.Files)
	p.BackupDirectories = normalizedBackupDirectories(p.BackupDirectories)
	for i := range p.Files {
		p.Files[i].Fields = slices.Clone(p.Files[i].Fields)
		for j := range p.Files[i].Fields {
			p.Files[i].Fields[j].Options = slices.Clone(p.Files[i].Fields[j].Options)
		}
	}
	return p
}
