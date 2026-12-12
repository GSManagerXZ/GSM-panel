package gamedeployments

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestSteamCatalog(t *testing.T) {
	games, err := Catalog()
	if err != nil {
		t.Fatal(err)
	}
	total := map[string]int{}
	for _, g := range games {
		for os := range g.LaunchPresets {
			total[os]++
		}
	}
	if len(games) != 74 || total["windows"] != 72 || total["linux"] != 46 {
		t.Fatal(len(games), total)
	}
	if _, _, err := Find("steam:Palworld", "linux"); err != nil {
		t.Fatal("支持平台的游戏应允许导入并编辑启动命令", err)
	}
	if _, _, err := Find("steam:Palworld", "macos"); err == nil {
		t.Fatal("不能把未实现的平台当作可部署")
	}
	if _, _, err := Find("steam:Rust", "linux"); err != nil {
		t.Fatal(err)
	}
}

func TestImportedSteamCommandsRetainSources(t *testing.T) {
	games, err := Catalog()
	if err != nil {
		t.Fatal(err)
	}
	commands, defaults := map[string]int{}, map[string]int{}
	for _, g := range games {
		for platform, command := range g.SourceCommands {
			if command != "" {
				commands[platform]++
			}
		}
		for platform, p := range g.LaunchPresets {
			if p.Program != "" {
				defaults[platform]++
			}
		}
	}
	if commands["windows"] != 26 || commands["linux"] != 30 || defaults["windows"] != 24 || defaults["linux"] != 27 {
		t.Fatal("导入的原始命令或默认预设遗漏", commands, defaults)
	}
	data, err := os.ReadFile("source_snapshot.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, ref := range []string{"github.com/GSManagerXZ/GameServerManager/", "web.files.xiaozhuhouses.asia", "GameServerManager/Instance/"} {
		if bytes.Contains(catalogData, []byte(ref)) || bytes.Contains(data, []byte(ref)) {
			t.Fatalf("本地清单或快照仍引用旧命令地址：%s", ref)
		}
	}
	var snapshot struct {
		InstanceMarkets  map[string]json.RawMessage `json:"instanceMarkets"`
		ImportedExamples struct {
			Windows, Linux map[string]string
		} `json:"importedExamples"`
	}
	if err := json.Unmarshal(data, &snapshot); err != nil {
		t.Fatal(err)
	}
	for platform, examples := range map[string]map[string]string{"windows": snapshot.ImportedExamples.Windows, "linux": snapshot.ImportedExamples.Linux} {
		for key, command := range examples {
			g, _, err := Find("steam:"+key, platform)
			if err != nil || command == "" || g.SourceCommands[platform] != command {
				t.Fatal("导入示例与本地清单不符", platform, key, err)
			}
		}
	}
	for platform, count := range map[string]int{"windows": 16, "linux": 31} {
		var rows struct {
			Instances       []struct{ Command string } `json:"instances"`
			GameKeysByIndex []*string                  `json:"gameKeysByIndex"`
		}
		raw, ok := snapshot.InstanceMarkets[platform]
		if !ok {
			t.Fatal("来源快照缺少平台", platform)
		}
		if err := json.Unmarshal(raw, &rows); err != nil || len(rows.Instances) != count || len(rows.GameKeysByIndex) != count {
			t.Fatal("来源快照行数不符", platform, err, len(rows.Instances), len(rows.GameKeysByIndex))
		}
		for i, key := range rows.GameKeysByIndex {
			if key == nil {
				continue
			}
			g, _, err := Find("steam:"+*key, platform)
			if err != nil || g.SourceCommands[platform] != rows.Instances[i].Command {
				t.Fatal("来源命令未按稳定游戏键完整保留", platform, i, *key, err)
			}
		}
	}
	for _, target := range []struct{ id, platform string }{{"steam:Garry's Mod", "windows"}, {"steam:Garry's Mod", "linux"}, {"steam:Half_Life2", "linux"}} {
		g, p, err := Find(target.id, target.platform)
		if err != nil || p.Program != "" || g.SourceCommands[target.platform] == "" || g.LaunchWarnings[target.platform] == "" {
			t.Fatal("错配或安装命令只能保留证据并提示手填", target, err)
		}
	}
}
