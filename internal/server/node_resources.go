package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetNodeResources(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.Nodes.Resources(c.Request.Context(), id)
	if err != nil {
		s.nodeError(c, err)
		return
	}
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}

func (s *Server) GetNodeResourceHistory(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.Nodes.ResourceHistory(c.Request.Context(), id)
	if err != nil {
		s.nodeError(c, err)
		return
	}
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}
