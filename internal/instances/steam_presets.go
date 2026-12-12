package instances

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"strings"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
)

const SteamPresetsFilename = "steam-launch-presets.json"

type steamPresetsFile struct {
	Version int                          `json:"version"`
	Games   map[string]map[string]string `json:"games"`
}

// ConfigureSteamPresets 在服务启动前调用；既有配置不覆盖，读取时使用独立快照。
func (s *Service) ConfigureSteamPresets(path string) error {
	s.steamPresetsPath = path
	games, err := market.Catalog()
	if err != nil {
		return err
	}
	defaults := steamPresetsFile{Version: 1, Games: map[string]map[string]string{}}
	for _, g := range games {
		commands := map[string]string{}
		for platform, p := range g.LaunchPresets {
			commands[platform] = steamPresetCommand(p)
		}
		defaults.Games[g.ID()] = commands
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err == nil {
		encoder := json.NewEncoder(file)
		encoder.SetIndent("", "  ")
		err = encoder.Encode(defaults)
		closeErr := file.Close()
		if err == nil {
			err = closeErr
		}
	} else if errors.Is(err, os.ErrExist) {
		err = nil
	}
	if err != nil {
		return fmt.Errorf("创建 Steam 启动预设文件失败，请检查目录权限与磁盘后重试：%w", err)
	}
	_, err = loadSteamGames(path)
	return err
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

func loadSteamGames(path string) ([]market.Game, error) {
	games, err := market.Catalog()
	if err != nil || path == "" {
		return games, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("读取 Steam 启动预设失败，请检查文件后重试：%w", err)
	}
	defer file.Close()
	const maxSize = 4 * 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(file, maxSize+1))
	if err != nil {
		return nil, fmt.Errorf("读取 Steam 启动预设失败，请检查文件后重试：%w", err)
	}
	if len(data) > maxSize {
		return nil, fmt.Errorf("Steam 启动预设超过 4 MiB，请缩小文件后重试")
	}
	var settings steamPresetsFile
	decoder := json.NewDecoder(strings.NewReader(string(data)))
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
	byID := make(map[string]int, len(games))
	out := append([]market.Game(nil), games...)
	for i, g := range games {
		byID[g.ID()] = i
		out[i].LaunchPresets = maps.Clone(g.LaunchPresets)
	}
	for id, commands := range settings.Games {
		i, exists := byID[id]
		if !exists || commands == nil {
			return nil, fmt.Errorf("Steam 启动预设游戏 %q 不存在或配置为空，请核对市场 ID 后重试", id)
		}
		for platform, command := range commands {
			p, exists := out[i].LaunchPresets[platform]
			if !exists {
				return nil, fmt.Errorf("Steam 启动预设 %s 不支持平台 %q，请核对清单后重试", id, platform)
			}
			p, err := steamCommandPreset(p, command)
			if err != nil {
				return nil, fmt.Errorf("Steam 启动预设 %s/%s 无效：%w", id, platform, err)
			}
			out[i].LaunchPresets[platform] = p
		}
	}
	return out, nil
}
