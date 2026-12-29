package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetInstanceBackupOptions(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.DirectoryBackupOptions(c.Request.Context(), a, string(id))
	s.saveResponse(c, http.StatusOK, out, err)
}

func (s *Server) ListInstanceBackups(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.InstanceBackups(c.Request.Context(), a, string(id))
	s.saveResponse(c, http.StatusOK, gin.H{"backups": out}, err)
}

func (s *Server) CreateInstanceBackup(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.BackupInput
	if !ok || !bindJSONLimit(c, &in, 16<<10, "备份请求过长，请缩短名称或备注") {
		return
	}
	out, err := s.Instances.CreateInstanceBackup(c.Request.Context(), a, string(id), "", "backup", in, 0)
	s.saveResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) DeleteInstanceBackup(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	var in struct {
		RequestID string `json:"requestId"`
		Version   int64  `json:"version"`
	}
	if !ok || !bindJSONLimit(c, &in, 16<<10, "备份删除请求过长") {
		return
	}
	out, err := s.Instances.CreateInstanceBackup(c.Request.Context(), a, string(id), key, "delete", instances.BackupInput{RequestID: in.RequestID}, in.Version)
	s.saveResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) IssueInstanceBackupDownload(c *gin.Context, id api.InstancePath, key string) {
	a, ok := s.instanceActor(c, false, true)
	if !ok {
		return
	}
	out, err := s.Instances.InstanceBackupDownload(c.Request.Context(), a, string(id), key, s.HTTPS)
	s.saveResponse(c, http.StatusCreated, out, err)
}

func (s *Server) ListInstanceBackupOperations(c *gin.Context, id api.InstancePath, params api.ListInstanceBackupOperationsParams) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	req := ""
	if params.RequestId != nil {
		req = *params.RequestId
	}
	out, err := s.Instances.InstanceBackupOperations(c.Request.Context(), a, string(id), req)
	s.saveResponse(c, http.StatusOK, gin.H{"operations": out}, err)
}

func (s *Server) GetInstanceBackupOperation(c *gin.Context, id api.InstancePath, key string) {
	s.instanceBackupOperation(c, id, key, "get")
}

func (s *Server) CancelInstanceBackupOperation(c *gin.Context, id api.InstancePath, key string) {
	s.instanceBackupOperation(c, id, key, "cancel")
}

func (s *Server) RecheckInstanceBackupOperation(c *gin.Context, id api.InstancePath, key string) {
	s.instanceBackupOperation(c, id, key, "recover")
}

func (s *Server) instanceBackupOperation(c *gin.Context, id api.InstancePath, key, action string) {
	a, ok := s.instanceActor(c, false, action != "get")
	if !ok {
		return
	}
	status := http.StatusOK
	if action != "get" {
		status = http.StatusAccepted
	}
	out, err := s.Instances.InstanceBackupOperation(c.Request.Context(), a, string(id), key, action)
	s.saveResponse(c, status, out, err)
}
