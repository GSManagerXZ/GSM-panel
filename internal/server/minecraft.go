package server

import (
	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetMinecraftEnvironment(c *gin.Context, p api.GetMinecraftEnvironmentParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.MinecraftEnvironment(c.Request.Context(), a, p.NodeId)
		s.instanceResponse(c, 200, out, err)
	}
}

func (s *Server) GetMinecraftCatalog(c *gin.Context, p api.GetMinecraftCatalogParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		var version, build string
		if p.MinecraftVersion != nil {
			version = *p.MinecraftVersion
		}
		if p.Build != nil {
			build = *p.Build
		}
		out, err := s.Instances.MinecraftCatalog(c.Request.Context(), a, p.NodeId, string(p.Core), version, build)
		s.instanceResponse(c, 200, out, err)
	}
}

func (s *Server) DeployMinecraftGame(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.MinecraftRequest
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.StartMinecraft(ctx, a, in)
	s.instanceResponse(c, 202, out, err)
}

func (s *Server) GetMinecraftOperation(c *gin.Context, id string) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.MinecraftStatus(c.Request.Context(), a, id)
		s.instanceResponse(c, 200, out, err)
	}
}
