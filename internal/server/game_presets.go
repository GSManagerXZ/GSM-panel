package server

import (
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) presetActor(c *gin.Context, write bool) (store.User, bool) {
	if write && !s.sameOrigin(c) {
		return store.User{}, false
	}
	auth := s.session
	if write {
		auth = s.admin
	}
	user, ok := auth(c)
	if !ok {
		return user, false
	}
	if s.GamePresets == nil {
		writeError(c, http.StatusServiceUnavailable, "游戏预设服务不可用，请稍后重试")
		return user, false
	}
	return user, true
}

func (s *Server) ListGamePresets(c *gin.Context, params api.ListGamePresetsParams) {
	u, ok := s.presetActor(c, false)
	if !ok {
		return
	}
	list, err := s.GamePresets.List(c.Request.Context(), u.Role == "admin" && params.IncludeArchived != nil && *params.IncludeArchived)
	s.instanceResponse(c, http.StatusOK, gin.H{"presets": list}, err)
}

func (s *Server) GetGamePreset(c *gin.Context, id string) {
	if _, ok := s.presetActor(c, false); !ok {
		return
	}
	p, err := s.GamePresets.Get(c.Request.Context(), id, true)
	s.instanceResponse(c, http.StatusOK, p, err)
}

func (s *Server) CreateLocalGamePreset(c *gin.Context) {
	u, ok := s.presetActor(c, true)
	var in gamepresets.CreateInput
	if !ok || !bindJSONLimit(c, &in, 256<<10, "游戏预设定义超过 256 KiB，请减少字段说明后重试") {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.instanceError(c, err)
		return
	}
	p, created, err := s.GamePresets.Create(c.Request.Context(), u.ID, in)
	s.instanceResponse(c, http.StatusCreated, p, err)
	if err == nil && created {
		s.recordOperation(c, u, started, "createLocalGamePreset", "创建本地游戏预设：「"+p.TypeName+"」", p.ID, "success")
	}
}

func (s *Server) UpdateLocalGamePreset(c *gin.Context, id string) {
	u, ok := s.presetActor(c, true)
	var in gamepresets.UpdateInput
	if !ok || !bindJSONLimit(c, &in, 256<<10, "游戏预设定义超过 256 KiB，请减少字段说明后重试") {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.instanceError(c, err)
		return
	}
	p, err := s.GamePresets.Update(c.Request.Context(), id, in)
	s.instanceResponse(c, http.StatusOK, p, err)
	if err == nil {
		s.recordOperation(c, u, started, "updateLocalGamePreset", "修改本地游戏预设：「"+p.TypeName+"」", p.ID, "success")
	}
}

func (s *Server) PatchLocalGamePreset(c *gin.Context, id string) {
	u, ok := s.presetActor(c, true)
	var in gamepresets.PatchInput
	if !ok || !bindJSONLimit(c, &in, 256<<10, "游戏预设定义超过 256 KiB，请减少字段说明后重试") {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.instanceError(c, err)
		return
	}
	p, err := s.GamePresets.Patch(c.Request.Context(), id, in)
	s.instanceResponse(c, http.StatusOK, p, err)
	if err == nil {
		s.recordOperation(c, u, started, "patchLocalGamePreset", "修改本地游戏预设：「"+p.TypeName+"」", p.ID, "success")
	}
}

func (s *Server) ArchiveLocalGamePreset(c *gin.Context, id string) {
	u, ok := s.presetActor(c, true)
	var in gamepresets.ArchiveInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.instanceError(c, err)
		return
	}
	p, changed, err := s.GamePresets.Archive(c.Request.Context(), id, in)
	s.instanceResponse(c, http.StatusOK, p, err)
	if err == nil && changed {
		label := "恢复"
		if p.Archived {
			label = "归档"
		}
		s.recordOperation(c, u, started, "archiveLocalGamePreset", label+"本地游戏预设：「"+p.TypeName+"」", p.ID, "success")
	}
}

func (s *Server) SetInstanceGamePreset(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.SetGamePresetInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.SetGamePreset(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceGameConfigs(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.GameConfigs(c.Request.Context(), a, id)
	s.fileResponse(c, http.StatusOK, out, err)
}

func (s *Server) SaveInstanceGameConfig(c *gin.Context, id, fileID string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.GameConfigSaveInput
	if !ok || !bindJSONLimit(c, &in, 1600<<10, "游戏配置请求过大；保存后的文件不得超过 256 KiB") {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.SaveGameConfig(ctx, a, id, fileID, in)
	if errors.Is(err, store.ErrGamePresetConflict) {
		writeError(c, http.StatusConflict, "文件写入前预设版本或实例状态已变化，请重新读取")
		return
	}
	code := http.StatusOK
	if out.Status == "pending" || out.Status == "running" {
		code = http.StatusAccepted
	}
	s.fileResponse(c, code, out, err)
}
