package server

import (
	"encoding/json"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) saveResponse(c *gin.Context, status int, out any, e error) {
	var full *store.BackupFull
	if errors.As(e, &full) {
		c.AbortWithStatusJSON(409, gin.H{"error": full.Error(), "code": "backup_limit_reached", "used": full.Used, "limit": full.Max})
		return
	}
	if errors.Is(e, store.ErrSaveConflict) {
		writeError(c, 409, e.Error())
		return
	}
	s.instanceResponse(c, status, out, e)
}

func (s *Server) ListMinecraftSaves(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.SaveCatalog(c.Request.Context(), a, string(id), "", "list", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) GetMinecraftSave(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.SaveCatalog(c.Request.Context(), a, string(id), key, "get", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) UpdateMinecraftSave(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var body struct {
		Version *int64  `json:"version"`
		Name    *string `json:"name"`
		Note    *string `json:"note"`
	}
	if !bindJSON(c, &body) {
		return
	}
	if body.Version == nil || body.Name == nil || body.Note == nil {
		writeError(c, 400, "修改存档须明确提供 version、name 和 note；仅显式传空备注才会清空")
		return
	}
	in := instances.SaveInput{Version: *body.Version, Name: *body.Name, Note: *body.Note}
	out, e := s.Instances.SaveCatalog(c.Request.Context(), a, string(id), key, "update", in)
	s.saveResponse(c, 200, out, e)
}

func (s *Server) PreviewMinecraftSaveActivation(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	out, e := s.Instances.SaveCatalog(c.Request.Context(), a, string(id), key, "preview", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) ReconcileMinecraftSaves(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	out, e := s.Instances.SaveCatalog(c.Request.Context(), a, string(id), "", "reconcile", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) CreateMinecraftBackup(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.CreateSave(c.Request.Context(), a, string(id), "", "backup", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) CreateMinecraftSaveImport(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.CreateSave(c.Request.Context(), a, string(id), "", "import", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) ExportMinecraftCurrentSave(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.CreateSave(c.Request.Context(), a, string(id), "", "export", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) ActivateMinecraftSave(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.CreateSave(c.Request.Context(), a, string(id), key, "activate", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) DeleteMinecraftSave(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.CreateSave(c.Request.Context(), a, string(id), key, "delete", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) IssueMinecraftSaveTransfer(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.SaveTransfer(c.Request.Context(), a, string(id), in, s.HTTPS)
	s.saveResponse(c, 201, out, e)
}

func (s *Server) ListMinecraftSaveOperations(c *gin.Context, id api.InstancePath, params api.ListMinecraftSaveOperationsParams) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.SaveOperations(c.Request.Context(), a, string(id), c.Query("requestId"), "list", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) GetMinecraftSaveOperation(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.SaveOperations(c.Request.Context(), a, string(id), key, "get", instances.SaveInput{})
	s.saveResponse(c, 200, out, e)
}

func (s *Server) CancelMinecraftSaveOperation(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	out, e := s.Instances.SaveOperations(c.Request.Context(), a, string(id), key, "cancel", instances.SaveInput{})
	s.saveResponse(c, 202, out, e)
}

func (s *Server) RecoverMinecraftSaveOperation(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.SaveOperations(c.Request.Context(), a, string(id), key, "recover", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) FinalizeMinecraftSaveImport(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var in instances.SaveInput
	if !bindJSON(c, &in) {
		return
	}
	out, e := s.Instances.SaveOperations(c.Request.Context(), a, string(id), key, "finalize", in)
	s.saveResponse(c, 202, out, e)
}

func (s *Server) GetMinecraftBackupSettings(c *gin.Context) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.BackupSettings(c.Request.Context(), a, "", nil)
	s.saveResponse(c, 200, out, e)
}

func (s *Server) SetMinecraftBackupSettings(c *gin.Context) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var body struct {
		Version int64           `json:"version"`
		Max     json.RawMessage `json:"maxBackups"`
	}
	if !bindJSON(c, &body) {
		return
	}
	in := instances.SaveInput{Version: body.Version}
	if len(body.Max) == 0 || json.Unmarshal(body.Max, &in.Max) != nil {
		writeError(c, 400, "请明确指定 maxBackups")
		return
	}
	out, e := s.Instances.BackupSettings(c.Request.Context(), a, "", &in)
	s.saveResponse(c, 200, out, e)
}

func (s *Server) GetMinecraftBackupLimit(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, e := s.Instances.BackupSettings(c.Request.Context(), a, string(id), nil)
	s.saveResponse(c, 200, out, e)
}

func (s *Server) SetMinecraftBackupLimit(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	var body struct {
		Version int64           `json:"version"`
		Max     json.RawMessage `json:"maxBackups"`
	}
	if !bindJSON(c, &body) {
		return
	}
	in := instances.SaveInput{Version: body.Version}
	if len(body.Max) == 0 || json.Unmarshal(body.Max, &in.Max) != nil {
		writeError(c, 400, "请明确指定 maxBackups")
		return
	}
	out, e := s.Instances.BackupSettings(c.Request.Context(), a, string(id), &in)
	s.saveResponse(c, 200, out, e)
}
