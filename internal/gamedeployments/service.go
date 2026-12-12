// Package gamedeployments 持有只读的市场快照和按平台导入的启动预设。
package gamedeployments

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
)

//go:embed catalog_data.json
var catalogData []byte

type Port struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}
type Preset struct {
	Program       string
	Args          []string
	ProcessType   string
	Architectures []string
}
type Game struct {
	Key, Name, AppID, StoreAppID, ImageURL, StoreURL, DocsURL, Hint string
	Anonymous, LinuxNonRoot                                         bool
	System                                                          []string
	LaunchPresets                                                   map[string]Preset
	Unavailable                                                     map[string]string
	Ports                                                           []Port
	SourceCommands, LaunchWarnings                                  map[string]string
}

var Catalog = sync.OnceValues(func() ([]Game, error) { return parse(catalogData) })

func parse(data []byte) ([]Game, error) {
	var file struct {
		Games  []Game
		Source struct{ RecordCount int }
	}
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, err
	}
	if len(file.Games) == 0 || len(file.Games) != file.Source.RecordCount {
		return nil, fmt.Errorf("Steam 内置清单条数不符")
	}
	// 旧清单缺失或空 system 时按所有已实现平台导入。
	for i := range file.Games {
		if len(file.Games[i].System) == 0 {
			file.Games[i].System = []string{"windows", "linux"}
		}
	}
	seen := map[string]bool{}
	for _, g := range file.Games {
		invalid := fmt.Errorf("Steam 内置清单条目 %q 结构或预设不完整", g.Key)
		if g.Key == "" || seen[g.Key] || g.Name == "" || g.Ports == nil || g.LinuxNonRoot && !slices.Contains(g.System, "linux") {
			return nil, invalid
		}
		seen[g.Key] = true
		app, err := strconv.ParseUint(g.AppID, 10, 32)
		if err != nil || app == 0 || strconv.FormatUint(app, 10) != g.AppID {
			return nil, invalid
		}
		for _, link := range []string{g.ImageURL, g.StoreURL, g.DocsURL} {
			if link == "" {
				continue
			}
			u, e := url.Parse(link)
			if e != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" {
				return nil, invalid
			}
		}
		for _, p := range g.Ports {
			if p.Port < 1 || p.Port > 65535 || p.Protocol != "tcp" && p.Protocol != "udp" {
				return nil, invalid
			}
		}
		for os, mode := range map[string]string{"windows": "pty", "linux": "docker"} {
			p, ok := g.LaunchPresets[os]
			if !ok {
				if g.Unavailable[os] == "" {
					return nil, invalid
				}
				continue
			}
			if !slices.Contains(g.System, os) || g.Unavailable[os] != "" || p.ProcessType != mode || !slices.Equal(p.Architectures, []string{"amd64"}) || p.Program == "" || p.Args == nil {
				return nil, invalid
			}
			for _, v := range append([]string{p.Program}, p.Args...) {
				if strings.ContainsAny(v, "\x00\r\n") {
					return nil, invalid
				}
			}
		}
		for os := range g.LaunchPresets {
			if os != "windows" && os != "linux" {
				return nil, invalid
			}
		}
	}
	// 清单平台决定收录范围；源缺启动命令时由部署表单明确要求填写。
	for i := range file.Games {
		g := &file.Games[i]
		for platform, mode := range map[string]string{"windows": "pty", "linux": "docker"} {
			if slices.Contains(g.System, platform) {
				if g.LaunchPresets == nil {
					g.LaunchPresets = map[string]Preset{}
				}
				if _, exists := g.LaunchPresets[platform]; !exists {
					g.LaunchPresets[platform] = Preset{ProcessType: mode, Architectures: []string{"amd64"}, Args: []string{}}
				}
			}
		}
	}
	return file.Games, nil
}

func (g Game) ID() string { return "steam:" + g.Key }
func Find(id, platform string) (Game, Preset, error) {
	games, err := Catalog()
	if err != nil {
		return Game{}, Preset{}, err
	}
	return FindIn(games, id, platform)
}

// FindIn 使用一次配置读取的快照，部署期间不重新读取管理员修改的预设。
func FindIn(games []Game, id, platform string) (Game, Preset, error) {
	for _, g := range games {
		if g.ID() == id {
			p, ok := g.LaunchPresets[platform]
			if !ok {
				return Game{}, Preset{}, fmt.Errorf("该游戏在目标平台不可部署：%s", g.Unavailable[platform])
			}
			return g, p, nil
		}
	}
	return Game{}, Preset{}, fmt.Errorf("未知的市场游戏编号")
}
