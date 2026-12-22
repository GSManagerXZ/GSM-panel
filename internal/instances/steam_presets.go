package instances

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
)

const legacySteamPresetsFilename = "steam-launch-presets.json"

const steamMissingLaunchNotice = "由于当前游戏缺少启动命令，您需要自行尝试在编辑实例中填写启动命令。"

type steamPresetsFile struct {
	Version int                          `json:"version"`
	Games   map[string]map[string]string `json:"games"`
}

func (c SteamCatalog) steamLaunchPreset(p market.Preset) market.Preset {
	if c.Platform != "linux" || !c.native() {
		return p
	}
	p.ProcessType = "pty"
	// 这些路径只在项目镜像内有定义，不能当成宿主机上的默认路径执行。
	for _, arg := range append([]string{p.Program}, p.Args...) {
		if strings.Contains(arg, steamGameDir) || strings.Contains(arg, "/home/steam/") || strings.Contains(arg, steamRunNonRoot) {
			p.Program, p.Args = "", nil
			break
		}
	}
	return p
}

func steamDefaultLaunchPreset(p market.Preset, platform string) market.Preset {
	if p.Program != "" {
		return p
	}
	if platform == "windows" {
		// 直接使用系统解释器，不能让游戏目录里的同名程序抢先被运行。
		p.Program = `\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`
		p.Args = []string{"-NoLogo", "-NoProfile", "-NoExit", "-Command", "Write-Host '" + steamMissingLaunchNotice + "'"}
	} else {
		p.Program = "/bin/bash"
		p.Args = []string{"-c", "echo '" + steamMissingLaunchNotice + "'; exec /bin/bash --noprofile --norc -i"}
	}
	return p
}

func steamPresetCommand(p market.Preset) string {
	if p.Program == "" {
		return ""
	}
	parts := []string{quoteStartArgument(p.Program)}
	for _, arg := range p.Args {
		parts = append(parts, quoteStartArgument(arg))
	}
	return strings.Join(parts, " ")
}

func steamCommandPreset(p market.Preset, command string) (market.Preset, error) {
	args, err := splitStartCommand(command)
	if err != nil {
		return p, err
	}
	p.Program, p.Args = "", []string{}
	if len(args) > 0 {
		p.Program = args[0].(string)
		if strings.TrimSpace(p.Program) == "" {
			return p, catalogInvalid("启动命令的程序不能为空，请修改后重试")
		}
		for _, arg := range args[1:] {
			p.Args = append(p.Args, arg.(string))
		}
	}
	return p, nil
}

func migrateSteamPresets(data []byte) ([]byte, error) {
	var settings steamPresetsFile
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&settings); err != nil {
		return nil, fmt.Errorf("解析 Steam 启动预设失败，请修正 JSON 后重试：%w", err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, fmt.Errorf("Steam 启动预设含多余内容，请保留一个 JSON 对象后重试")
	}
	if settings.Version != 1 || settings.Games == nil {
		return nil, fmt.Errorf("Steam 启动预设需要 version: 1 和 games 对象，请修正后重试")
	}
	base := market.BuiltinData()
	games, err := market.Parse(base)
	if err != nil {
		return nil, err
	}
	// 只改启动预设，保留清单中未参与运行的来源和导入信息。
	var catalog map[string]json.RawMessage
	if err := json.Unmarshal(base, &catalog); err != nil {
		return nil, err
	}
	var entries []map[string]json.RawMessage
	if err := json.Unmarshal(catalog["games"], &entries); err != nil {
		return nil, err
	}
	byID := make(map[string]int, len(games))
	for i, g := range games {
		byID[g.ID()] = i
	}
	for id, commands := range settings.Games {
		i, exists := byID[id]
		if !exists || commands == nil {
			return nil, fmt.Errorf("Steam 启动预设游戏 %q 不存在或配置为空，请核对市场 ID 后重试", id)
		}
		g := &games[i]
		changed := false
		for platform, command := range commands {
			p, exists := g.LaunchPresets[platform]
			if !exists {
				return nil, fmt.Errorf("Steam 启动预设 %s 不支持平台 %q，请核对清单后重试", id, platform)
			}
			if command == steamPresetCommand(p) {
				continue
			}
			p, err := steamCommandPreset(p, command)
			if err != nil {
				return nil, fmt.Errorf("Steam 启动预设 %s/%s 无效：%w", id, platform, err)
			}
			g.LaunchPresets[platform] = p
			if p.Program != "" {
				delete(g.Unavailable, platform)
			}
			changed = true
		}
		if changed {
			entries[i]["launchPresets"], err = json.Marshal(g.LaunchPresets)
			if err != nil {
				return nil, err
			}
			entries[i]["unavailable"], err = json.Marshal(g.Unavailable)
			if err != nil {
				return nil, err
			}
		}
	}
	catalog["games"], err = json.Marshal(entries)
	if err != nil {
		return nil, err
	}
	return json.MarshalIndent(catalog, "", "  ")
}
