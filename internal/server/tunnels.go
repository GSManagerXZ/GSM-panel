package server

import (
	"errors"
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/tunnels"
	"github.com/gin-gonic/gin"
)

func (s *Server) tunnelActor(c *gin.Context, admin, write bool) (instances.Actor, bool) {
	a, ok := s.instanceActor(c, admin, write)
	if ok && s.Tunnels == nil {
		writeError(c, 503, "内网穿透服务不可用，请稍后重试")
		ok = false
	}
	return a, ok
}

func (s *Server) tunnelResponse(c *gin.Context, code int, body any, err error) {
	if err == nil {
		c.JSON(code, body)
		return
	}
	if errors.Is(err, tunnels.ErrTargetSaveUnconfirmed) {
		writeError(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	if errors.Is(err, store.ErrTunnelConflict) || errors.Is(err, instancewire.ErrRegistrationChanged) {
		writeError(c, 409, err.Error())
		return
	}
	s.instanceError(c, err)
}

func (s *Server) ListTunnels(c *gin.Context)                              { s.listTunnels(c, "") }
func (s *Server) ListInstanceTunnels(c *gin.Context, id api.InstancePath) { s.listTunnels(c, id) }
func (s *Server) listTunnels(c *gin.Context, id string) {
	a, ok := s.tunnelActor(c, id == "", false)
	if !ok {
		return
	}
	out, err := s.Tunnels.List(c.Request.Context(), a, id)
	s.tunnelResponse(c, http.StatusOK, gin.H{"tunnels": out}, err)
}

func (s *Server) GetNodeTunnelOptions(c *gin.Context, id api.NodePath) {
	a, ok := s.tunnelActor(c, true, false)
	if !ok {
		return
	}
	_, viaMCP := mcpPrincipal(c.Request.Context())
	out, err := s.Tunnels.NodeOptions(c.Request.Context(), a, id, !viaMCP)
	s.tunnelResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceTunnelOptions(c *gin.Context, id api.InstancePath) {
	a, ok := s.tunnelActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Tunnels.InstanceOptions(c.Request.Context(), a, id)
	s.tunnelResponse(c, http.StatusOK, out, err)
}

func (s *Server) ManageTunnelClient(c *gin.Context, id api.NodePath) {
	a, ok := s.tunnelActor(c, true, true)
	var in tunnels.ClientInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Tunnels.Client(c.Request.Context(), a, id, in)
	s.tunnelResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) SaveTunnelTarget(c *gin.Context, id api.NodePath) {
	a, ok := s.tunnelActor(c, true, true)
	if !ok {
		return
	}
	if _, viaMCP := mcpPrincipal(c.Request.Context()); viaMCP {
		writeError(c, http.StatusForbidden, "请由超级管理员在穿透页面保存服务端凭据")
		return
	}
	var in tunnels.TargetInput
	if !bindJSONLimit(c, &in, 96<<10, "服务端配置正文超过 96 KiB，请缩小 CA 证书链后重试") {
		return
	}
	out, err := s.Tunnels.SaveTarget(c.Request.Context(), a, id, in)
	s.tunnelResponse(c, http.StatusOK, out, err)
}

func (s *Server) VerifyTunnelTarget(c *gin.Context, id api.NodePath, target string) {
	a, ok := s.tunnelActor(c, true, true)
	var in tunnels.VerifyInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Tunnels.Verify(c.Request.Context(), a, id, target, in)
	s.tunnelResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) CreateInstanceTunnels(c *gin.Context, id api.InstancePath) {
	a, ok := s.tunnelActor(c, false, true)
	var in tunnels.CreateInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Tunnels.Create(c.Request.Context(), a, id, in)
	s.tunnelResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) ManageTunnel(c *gin.Context, id string) {
	a, ok := s.tunnelActor(c, false, true)
	var in tunnels.ManageInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Tunnels.Manage(c.Request.Context(), a, id, in)
	s.tunnelResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) GetTunnelOperation(c *gin.Context, id string) {
	a, ok := s.tunnelActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Tunnels.Operation(c.Request.Context(), a, id)
	s.tunnelResponse(c, http.StatusOK, out, err)
}
