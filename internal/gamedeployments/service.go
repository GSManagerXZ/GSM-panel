// Package gamedeployments 校验 Steam 部署清单和按平台导入的启动预设。
package gamedeployments

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const Filename = "steam-deployment-catalog.json"

//go:embed steam-deployment-catalog.json
var catalogData []byte

func BuiltinData() []byte { return bytes.Clone(catalogData) }

type Port struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}
type Preset struct {
	Program       string   `json:"program"`
	Args          []string `json:"args"`
	ProcessType   string   `json:"processType"`
	Architectures []string `json:"architectures"`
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

var Catalog = sync.OnceValues(func() ([]Game, error) { return Parse(catalogData) })

func Parse(data []byte) ([]Game, error) {
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("Steam 清单不是有效的 UTF-8")
	}
	var file struct {
		Games  []Game
		Source struct{ FormatVersion, RecordCount int }
	}
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, fmt.Errorf("Steam 清单 JSON 无效：%w", err)
	}
	if file.Source.FormatVersion != 1 {
		return nil, fmt.Errorf("Steam 清单格式版本不受支持，需要 source.formatVersion 为 1")
	}
	if len(file.Games) == 0 || len(file.Games) != file.Source.RecordCount {
		return nil, fmt.Errorf("Steam 清单条数与 source.recordCount 不符")
	}
	platforms := map[string]string{"windows": "pty", "linux": "docker"}
	seen := map[string]bool{}
	for _, g := range file.Games {
		invalid := fmt.Errorf("Steam 清单条目 %q 的结构或启动预设无效", g.Key)
		if g.Key == "" || strings.TrimSpace(g.Key) != g.Key || strings.IndexFunc(g.Key, unicode.IsControl) >= 0 || seen[g.Key] || strings.TrimSpace(g.Name) == "" || g.Ports == nil || len(g.System) == 0 || g.LinuxNonRoot && !slices.Contains(g.System, "linux") {
			return nil, invalid
		}
		seen[g.Key] = true
		for i, platform := range g.System {
			if platforms[platform] == "" || slices.Contains(g.System[:i], platform) {
				return nil, invalid
			}
		}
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
		for platform, p := range g.LaunchPresets {
			if !slices.Contains(g.System, platform) || p.ProcessType != platforms[platform] || !slices.Equal(p.Architectures, []string{"amd64"}) || p.Args == nil ||
				p.Program == "" && len(p.Args) != 0 || p.Program != "" && (strings.TrimSpace(p.Program) == "" || g.Unavailable[platform] != "") {
				return nil, invalid
			}
			for _, v := range append([]string{p.Program}, p.Args...) {
				if strings.ContainsRune(v, 0) {
					return nil, invalid
				}
			}
		}
	}
	// 清单平台决定收录范围；源缺启动命令时由部署表单明确要求填写。
	for i := range file.Games {
		g := &file.Games[i]
		for _, platform := range g.System {
			if g.LaunchPresets == nil {
				g.LaunchPresets = map[string]Preset{}
			}
			if _, exists := g.LaunchPresets[platform]; !exists {
				g.LaunchPresets[platform] = Preset{ProcessType: platforms[platform], Architectures: []string{"amd64"}, Args: []string{}}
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
