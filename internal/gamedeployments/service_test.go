package gamedeployments

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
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

func TestSteamStoreMetadata(t *testing.T) {
	games, err := Catalog()
	if err != nil {
		t.Fatal(err)
	}
	// 仅核对内嵌清单，不发网络请求。商店链接和封面应指向同一游戏。
	store := regexp.MustCompile(`^https://store\.steampowered\.com/app/([1-9][0-9]*)(/|$)`)
	cover := regexp.MustCompile(`^https://[^/]+/store_item_assets/steam/apps/([1-9][0-9]*)/`)
	for _, g := range games {
		if g.StoreAppID == "" {
			if g.StoreURL != "" || g.ImageURL != "" {
				t.Errorf("%s 缺少商店编号却提供了商店链接或封面", g.Key)
			}
			continue
		}
		if m := store.FindStringSubmatch(g.StoreURL); m == nil || m[1] != g.StoreAppID {
			t.Errorf("%s 商店编号 %s 与链接不符：%s", g.Key, g.StoreAppID, g.StoreURL)
		}
		if m := cover.FindStringSubmatch(g.ImageURL); m == nil || m[1] != g.StoreAppID {
			t.Errorf("%s 商店编号 %s 与封面不符：%s", g.Key, g.StoreAppID, g.ImageURL)
		}
	}
}

func TestSteamServerAndStoreIDs(t *testing.T) {
	games, err := Catalog()
	if err != nil {
		t.Fatal(err)
	}
	byKey := make(map[string]Game, len(games))
	for _, g := range games {
		byKey[g.Key] = g
	}
	// 即使链接、封面和商店编号一起错指续作或同名游戏，也要能发现。
	for _, tc := range []struct{ key, server, store, name string }{
		{"No_More_Room_in_Hell", "317670", "224260", "地狱已满"},
		{"Insurgency_2014", "237410", "222880", "叛乱2"},
		{"Insurgency_Sandstorm", "581330", "581320", "叛乱：沙漠风暴"},
		{"SCP: Containment Breach Multiplayer", "1801280", "1782380", "SCP:收容失效"},
		{"Outworlder", "1738800", "1363900", "Farworld Pioneers"},
		{"Hurtworld", "405100", "393420", "伤害世界"},
		{"Half_Life2", "232370", "320", "半条命2：死亡竞赛"},
		{"Half_Life", "90", "70", "半条命"},
		{"Half-Life Dedicated Server", "90", "", "半条命专用服务器（HLDS）"},
	} {
		g := byKey[tc.key]
		if g.AppID != tc.server || g.StoreAppID != tc.store || g.Name != tc.name {
			t.Errorf("%s 服务端、商店或名称不符：%s / %s / %s", tc.key, g.AppID, g.StoreAppID, g.Name)
		}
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
	if commands["windows"] != 26 || commands["linux"] != 30 || defaults["windows"] != 25 || defaults["linux"] != 28 {
		t.Fatal("导入的原始命令或默认预设遗漏", commands, defaults)
	}
	for _, ref := range []string{"github.com/GSManagerXZ/GameServerManager/", "web.files.xiaozhuhouses.asia", "GameServerManager/Instance/", "catalog_data.json", "source_snapshot.json"} {
		if bytes.Contains(catalogData, []byte(ref)) {
			t.Fatalf("统一清单仍引用旧命令地址或文件：%s", ref)
		}
	}
	var catalog struct {
		CommandSnapshot struct {
			Catalog struct {
				RecordCount                    int
				CommandSources, DefaultPresets map[string]int
			} `json:"catalog"`
			InstanceMarkets  map[string]json.RawMessage `json:"instanceMarkets"`
			ImportedExamples struct {
				SourceLicense  string
				Windows, Linux map[string]string
			} `json:"importedExamples"`
		} `json:"commandSnapshot"`
	}
	if err := json.Unmarshal(catalogData, &catalog); err != nil {
		t.Fatal(err)
	}
	snapshot := catalog.CommandSnapshot
	if snapshot.Catalog.RecordCount != len(games) || snapshot.ImportedExamples.SourceLicense != "GPL-3.0" {
		t.Fatal("统一清单中的来源快照缺少游戏计数或来源许可证")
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
		if snapshot.Catalog.CommandSources[platform] != commands[platform] || snapshot.Catalog.DefaultPresets[platform] != defaults[platform] {
			t.Fatal("来源快照中的命令或默认预设计数与实际清单不符", platform)
		}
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
	g, p, err := Find("steam:Half_Life2", "linux")
	if err != nil || p.Program != "" || g.SourceCommands["linux"] == "" || g.LaunchWarnings["linux"] == "" {
		t.Fatal("安装命令只能保留证据并提示手填", err)
	}
}

func TestGarrysModAndBarotraumaPresets(t *testing.T) {
	for _, tc := range []struct{ platform, program, barotrauma string }{
		{"windows", `.\srcds.exe`, `.\DedicatedServer.exe`},
		{"linux", "./srcds_run", "./DedicatedServer"},
	} {
		g, p, err := Find("steam:Garry's Mod", tc.platform)
		if err != nil || g.AppID != "4020" || g.StoreAppID != "4000" || !g.Anonymous {
			t.Fatal(tc.platform, g.AppID, g.StoreAppID, err)
		}
		if p.Program != tc.program || g.SourceCommands[tc.platform] != tc.barotrauma {
			t.Fatal("旧导入命令应保留在快照中，运行时使用 SRCDS", tc.platform, p)
		}
		if !slices.Contains(g.Ports, Port{Port: 27015, Protocol: "udp"}) {
			t.Fatal("缺少游戏端口", tc.platform, g.Ports)
		}
		if !slices.Contains(p.Args, "gm_construct") || slices.Contains(p.Args, "+sv_setsteamaccount") {
			t.Fatal("核对默认地图和令牌参数", tc.platform, p.Args)
		}
		b, bp, err := Find("steam:Barotrauma", tc.platform)
		usesDedicatedServer := bp.Program == tc.barotrauma || slices.Contains(bp.Args, "exec "+tc.barotrauma)
		if err != nil || b.AppID != "1026340" || b.StoreAppID != "602960" || !usesDedicatedServer {
			t.Fatal("潜渊症的下载目标和入口应保持不变", tc.platform, b.AppID, bp, err)
		}
	}
}
