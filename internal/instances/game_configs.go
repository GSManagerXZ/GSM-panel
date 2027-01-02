package instances

import (
	"context"
	"errors"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type GameConfigFileView struct {
	FileID       string              `json:"fileId"`
	Path         string              `json:"path"`
	Parser       string              `json:"parser"`
	Description  string              `json:"description,omitempty"`
	Status       string              `json:"status"`
	ScopeVersion string              `json:"scopeVersion,omitempty"`
	Revision     string              `json:"revision,omitempty"`
	Text         *string             `json:"text,omitempty"`
	Document     []*gamepresets.Node `json:"document"`
	Message      string              `json:"message,omitempty"`
}

type GameConfigsView struct {
	Preset gamepresets.Preset   `json:"preset"`
	Files  []GameConfigFileView `json:"files"`
}

type GameConfigSaveInput struct {
	RequestID      string               `json:"requestId"`
	PresetID       string               `json:"presetId"`
	PresetRevision int64                `json:"presetRevision"`
	ScopeVersion   string               `json:"scopeVersion"`
	Revision       string               `json:"revision"`
	Text           *string              `json:"text,omitempty"`
	Changes        []gamepresets.Change `json:"changes,omitempty"`
}

type SetGamePresetInput struct {
	Version      int64   `json:"version"`
	GamePresetID *string `json:"gamePresetId"`
}

func (s *Service) SetGamePreset(ctx context.Context, a Actor, id string, in SetGamePresetInput) (View, error) {
	if in.GamePresetID == nil {
		return View{}, catalogInvalid("请提供 gamePresetId；空字符串表示通用")
	}
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, true)
	if err != nil {
		return View{}, err
	}
	if r.Deleting || r.RemoteID == "" || r.Version != in.Version {
		return View{}, ErrConflict
	}
	if r.GamePresetID == *in.GamePresetID {
		v := s.catalogView(r, true, nil, instancewire.Caps{})
		if err := s.setGamePresetSummary(ctx, &v); err != nil {
			return View{}, err
		}
		err := s.setBackupHistory(ctx, &v)
		return v, err
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return View{}, err
	}
	if err := s.ensureInstanceIdle(ctx, id); err != nil {
		return View{}, err
	}
	if *in.GamePresetID != "" {
		_, err := gamepresets.New(s.db).Get(ctx, *in.GamePresetID, false)
		if err != nil {
			return View{}, err
		}
	}
	if err := a.check(true); err != nil {
		return View{}, err
	}
	data, err := s.db.UpdateInstanceGamePreset(ctx, id, *in.GamePresetID, r.Version)
	if err != nil {
		if errors.Is(err, store.ErrGamePresetConflict) {
			return View{}, fileConflict("实例版本、在途操作或游戏预设状态已变化，请刷新")
		}
		return View{}, err
	}
	s.record(ctx, a, "editInstance", "编辑实例游戏预设：「"+r.Name+"」", id, "success")
	committed, err := decodeRecord(data, nil)
	if err != nil {
		return View{}, err
	}
	// 只改变面板元数据，无需通知权限变更或唤醒节点任务调度。
	v := s.catalogView(committed, true, nil, instancewire.Caps{})
	if err := s.setGamePresetSummary(ctx, &v); err != nil {
		return View{}, err
	}
	err = s.setBackupHistory(ctx, &v)
	return v, err
}

func (s *Service) setGamePresetSummary(ctx context.Context, v *View) error {
	if v.GamePresetID == "" {
		return nil
	}
	p, err := gamepresets.New(s.db).Get(ctx, v.GamePresetID, true)
	if errors.Is(err, gamepresets.ErrNotFound) {
		return nil
	}
	if err == nil {
		v.GamePreset = &p.Summary
		v.HasGameConfigFiles = new(len(p.Files) != 0)
		if v.MinecraftSaveEdition != "" {
			v.BackupKind = "minecraft"
		} else if !p.Archived && len(p.BackupDirectories) != 0 {
			v.BackupKind = store.DirectoryBackupEdition
		}
	}
	return err
}

func (s *Service) setBackupHistory(ctx context.Context, v *View) error {
	exists, err := s.db.HasDirectoryBackups(ctx, v.ID)
	v.HasDirectoryBackups = exists
	return err
}

func (s *Service) checkPresetBinding(ctx context.Context, id string) error {
	if id == "" {
		return nil
	}
	_, err := gamepresets.New(s.db).Get(ctx, id, false)
	return err
}

func (s *Service) GameConfigs(ctx context.Context, a Actor, id string) (GameConfigsView, error) {
	defer s.lock(id)()
	r, scope, err := s.fileRoot(ctx, a, id)
	if err != nil {
		return GameConfigsView{}, err
	}
	if r.GamePresetID == "" {
		return GameConfigsView{}, catalogInvalid("实例未选择游戏预设")
	}
	preset, err := gamepresets.New(s.db).Get(ctx, r.GamePresetID, true)
	if err != nil {
		return GameConfigsView{}, err
	}
	op := GameConfigsView{Preset: preset, Files: make([]GameConfigFileView, 0, len(preset.Files))}
	counts := pathCounts(preset, scope.os)
	duplicateStatus := make(map[string]bool)
	budget := 2 << 20
	for _, def := range preset.Files {
		if err := ctx.Err(); err != nil {
			return GameConfigsView{}, err
		}
		file := GameConfigFileView{FileID: def.ID, Path: def.Path, Parser: def.Parser, Description: def.Description}
		key := configPathKey(scope.os, def.Path)
		if counts[key] > 1 {
			missing, probed := duplicateStatus[key]
			if !probed {
				_, err := s.readBoundText(ctx, r, scope, def.Path)
				missing = status.Code(err) == codes.NotFound
				duplicateStatus[key] = missing
			}
			if missing {
				file.Status, file.Message = "missing", "文件不存在；不会自动创建"
			} else {
				file.Status, file.Message = "duplicate", "同一路径对应多个定义，请在文件管理中核对，不按预设写入"
			}
		} else if text, err := s.readBoundText(ctx, r, scope, def.Path); err != nil {
			if status.Code(err) == codes.NotFound {
				file.Status, file.Message = "missing", "文件不存在；不会自动创建"
			} else {
				file.Status, file.Message = "unreadable", "未能读取文件，请检查权限、编码或大小"
			}
		} else if len(text.Text) > budget {
			file.Status, file.Message = "unreadable", "本次配置列表文本超过读取上限，请在文件管理中打开"
		} else {
			budget -= len(text.Text)
			file.Status, file.Text, file.Revision, file.ScopeVersion = "present", &text.Text, text.Revision, scope.version(id)
			file.Document, err = gamepresets.ParseDocument(def.Parser, text.Text)
			if errors.Is(err, gamepresets.ErrUnsupported) {
				file.Status, file.Message = "unsupported", err.Error()
			} else if err != nil {
				file.Status, file.Message = "parseError", "无法解析文件；请在原始文本中核对格式"
			}
		}
		op.Files = append(op.Files, file)
	}
	return op, s.CheckAccess(ctx, a, id)
}

func configPathKey(os, path string) string {
	if os == "windows" {
		return strings.ToLower(path)
	}
	return path
}
func pathCounts(p gamepresets.Preset, os string) map[string]int {
	counts := map[string]int{}
	for _, f := range p.Files {
		counts[configPathKey(os, f.Path)]++
	}
	return counts
}

func (s *Service) SaveGameConfig(ctx context.Context, a Actor, id, fileID string, in GameConfigSaveInput) (FileOperationView, error) {
	if !fileUUID(in.RequestID) || len(in.ScopeVersion) != 64 || in.Revision == "" || len(in.Revision) > 256 || in.PresetID == "" || in.PresetRevision < 1 || (in.Text == nil) == (len(in.Changes) == 0) {
		return FileOperationView{}, catalogInvalid("请回送读取时的版本及 UUID，并仅提交原始文本或字段修改")
	}
	request := struct {
		FileID string
		GameConfigSaveInput
	}{fileID, in}
	return s.fileOperation(ctx, a, id, in.RequestID, in.ScopeVersion, request, &store.GameConfigGuard{PresetID: in.PresetID, PresetRevision: in.PresetRevision}, func(r Record, scope fileScope) (FileOperationInput, error) {
		if r.GamePresetID != in.PresetID {
			return FileOperationInput{}, fileConflict("实例游戏预设已变化，请重新读取")
		}
		presets := gamepresets.New(s.db)
		preset, err := presets.Get(ctx, r.GamePresetID, true)
		if err != nil {
			return FileOperationInput{}, err
		}
		if preset.Revision != in.PresetRevision {
			return FileOperationInput{}, fileConflict("游戏预设版本已变化，请重新读取")
		}
		var def *gamepresets.FileDefinition
		for i := range preset.Files {
			if preset.Files[i].ID == fileID {
				def = &preset.Files[i]
				break
			}
		}
		if def == nil {
			return FileOperationInput{}, ErrNotFound
		}
		if pathCounts(preset, scope.os)[configPathKey(scope.os, def.Path)] != 1 {
			return FileOperationInput{}, fileConflict("预设文件路径重复，请使用文件管理器手动处理")
		}
		text := in.Text
		if text == nil {
			original, err := s.readBoundText(ctx, r, scope, def.Path)
			if status.Code(err) == codes.NotFound {
				return FileOperationInput{}, fileConflict("文件已不存在，未写入")
			}
			if err != nil {
				return FileOperationInput{}, err
			}
			if original.Revision != in.Revision {
				return FileOperationInput{}, fileConflict("文件版本已变化，请重新读取")
			}
			patched, err := gamepresets.PatchDocument(*def, original.Text, in.Changes)
			if err != nil {
				return FileOperationInput{}, catalogInvalid(err.Error())
			}
			text = &patched
		}
		return FileOperationInput{RequestID: in.RequestID, ScopeVersion: in.ScopeVersion, Action: "writeText", Path: def.Path, Text: text, Revision: in.Revision}, nil
	})
}
