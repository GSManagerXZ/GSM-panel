package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	openapi_types "github.com/oapi-codegen/runtime/types"
)

func (s *Server) environmentAdmin(c *gin.Context, write bool) (store.User, bool) {
	c.Header("Cache-Control", "no-store")
	if write && !s.sameOrigin(c) {
		return store.User{}, false
	}
	u, ok := s.admin(c)
	if !ok {
		return u, false
	}
	if s.Environments == nil {
		writeError(c, 503, "节点环境管理服务不可用，请稍后重试")
		return u, false
	}
	return u, true
}

func (s *Server) environmentError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, environments.ErrInvalid):
		writeError(c, 400, err.Error())
	case errors.Is(err, environments.ErrUnavailable):
		writeError(c, 503, err.Error())
	case errors.Is(err, environments.ErrOperationNotFound), errors.Is(err, environments.ErrEnvironmentOperationNotFound):
		writeError(c, 404, err.Error())
	case errors.Is(err, store.ErrEnvironmentClaim), errors.Is(err, instancewire.ErrRegistrationChanged):
		writeError(c, 409, err.Error())
	default:
		s.nodeError(c, err)
	}
}

func (s *Server) GetNodeEnvironments(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, false)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 22*time.Second)
	defer cancel()
	out, err := s.Environments.Read(ctx, id)
	if err == nil {
		err = s.recheckActor(c, u)()
	}
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}

func (s *Server) ResolveNodeJavaCatalog(c *gin.Context, id api.NodePath, p api.ResolveNodeJavaCatalogParams) {
	u, ok := s.environmentAdmin(c, false)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 18*time.Second)
	defer cancel()
	out, err := s.Environments.Catalog(ctx, id, environments.Target{Provider: p.Provider, Major: p.Major, Channel: p.Channel})
	if err == nil {
		err = s.recheckActor(c, u)()
	}
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}

func (s *Server) InstallNodeJava(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, true)
	var in api.JavaInstallInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Environments.InstallJava(c.Request.Context(), u, c.ClientIP(), id, in.RequestId, environments.Target{Provider: string(in.Target.Provider), Major: in.Target.Major, Channel: string(in.Target.Channel)}, viaMCP, s.recheckActor(c, u))
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}

func (s *Server) GetNodeJavaInstallOperation(c *gin.Context, id api.NodePath, operationID openapi_types.UUID) {
	u, ok := s.environmentAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.Environments.JavaInstallStatus(c.Request.Context(), u, id, operationID.String())
	if err == nil {
		err = s.recheckActor(c, u)()
	}
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}

func (s *Server) GetNodeEnvironmentOperation(c *gin.Context, id api.NodePath, operationID openapi_types.UUID) {
	u, ok := s.environmentAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.Environments.OperationStatus(c.Request.Context(), u, id, operationID.String())
	if err == nil {
		err = s.recheckActor(c, u)()
	}
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}

func (s *Server) UninstallNodeJava(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, true)
	var in api.JavaUninstallInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Environments.UninstallJava(c.Request.Context(), u, c.ClientIP(), id, in.RequestId, in.EnvironmentId, viaMCP, s.recheckActor(c, u))
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}

func (s *Server) InstallNodeSteamcmd(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, true)
	var in api.SteamcmdInstallInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Environments.InstallSteamcmd(c.Request.Context(), u, c.ClientIP(), id, in.RequestId, viaMCP, s.recheckActor(c, u))
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}

func (s *Server) InstallNodeDockerImage(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, true)
	var in api.DockerImageInstallInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Environments.InstallImage(c.Request.Context(), u, c.ClientIP(), id, in.RequestId, string(in.ImageId), in.Update != nil && *in.Update, viaMCP, s.recheckActor(c, u))
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}

func (s *Server) RemoveNodeDockerImage(c *gin.Context, id api.NodePath) {
	u, ok := s.environmentAdmin(c, true)
	var in api.DockerImageRemoveInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Environments.RemoveImage(c.Request.Context(), u, c.ClientIP(), id, in.RequestId, string(in.ImageId), in.ExpectedImageId, viaMCP, s.recheckActor(c, u))
	if err != nil {
		s.environmentError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}

func (s *Server) GetStarDownloadKeyStatus(c *gin.Context) {
	if _, ok := s.environmentAdmin(c, false); !ok {
		return
	}
	configured, err := s.Environments.StarConfigured()
	if err != nil {
		writeError(c, 500, "读取星辰加速 Key 的配置状态失败，请重新保存或清除配置")
		return
	}
	c.JSON(http.StatusOK, api.StarDownloadKeyStatus{Configured: configured})
}

func (s *Server) SetStarDownloadKey(c *gin.Context) {
	u, ok := s.environmentAdmin(c, true)
	var in api.StarDownloadKeyInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.environmentError(c, err)
		return
	}
	if in.Key == nil {
		writeError(c, http.StatusBadRequest, "请填写星辰加速 Key；清除请使用清除入口")
		return
	}
	changed, err := s.Environments.SetStarKey(*in.Key)
	if errors.Is(err, environments.ErrInvalid) {
		s.environmentError(c, err)
		return
	}
	if err != nil {
		writeError(c, 500, "未能确认星辰加速 Key 已保存，请先刷新配置状态并核对面板数据目录权限")
		return
	}
	if changed {
		s.recordOperation(c, u, started, "setStarDownloadKey", "保存星辰加速 Key", "star-download-key", "success")
	}
	c.JSON(http.StatusOK, api.StarDownloadKeyStatus{Configured: true})
}

func (s *Server) ClearStarDownloadKey(c *gin.Context) {
	u, ok := s.environmentAdmin(c, true)
	if !ok {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, u)(); err != nil {
		s.environmentError(c, err)
		return
	}
	changed, err := s.Environments.ClearStarKey()
	if err != nil {
		writeError(c, 500, "未能确认星辰加速 Key 已清除，请先刷新配置状态并核对面板数据目录权限")
		return
	}
	if changed {
		s.recordOperation(c, u, started, "clearStarDownloadKey", "清除星辰加速 Key", "star-download-key", "success")
	}
	c.Status(http.StatusNoContent)
}
