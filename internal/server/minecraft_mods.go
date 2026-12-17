package server

import (
	"errors"
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetMinecraftMaintenance(c *gin.Context, id api.InstancePath) {
	if a, ok := s.instanceActor(c, false, false); ok {
		ctx, cancel := nodeMutationContext(c)
		defer cancel()
		out, err := s.Instances.MinecraftMaintenance(ctx, a, id)
		s.instanceResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) SearchMinecraftMods(c *gin.Context, id api.InstancePath, p api.SearchMinecraftModsParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		var source, query, minecraftVersion string
		if p.Source != nil {
			source = string(*p.Source)
		}
		if p.Query != nil {
			query = *p.Query
		}
		if p.MinecraftVersion != nil {
			minecraftVersion = string(*p.MinecraftVersion)
		}
		ctx, cancel := nodeMutationContext(c)
		defer cancel()
		out, err := s.Instances.SearchMinecraftMods(ctx, a, id, source, query, minecraftVersion)
		s.minecraftModResponse(c, http.StatusOK, gin.H{"projects": out}, err)
	}
}

func (s *Server) GetMinecraftModVersions(c *gin.Context, id api.InstancePath, p api.GetMinecraftModVersionsParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		var source, minecraftVersion string
		if p.Source != nil {
			source = string(*p.Source)
		}
		if p.MinecraftVersion != nil {
			minecraftVersion = string(*p.MinecraftVersion)
		}
		ctx, cancel := nodeMutationContext(c)
		defer cancel()
		out, err := s.Instances.MinecraftModVersions(ctx, a, id, source, string(p.ProjectId), minecraftVersion)
		s.minecraftModResponse(c, http.StatusOK, gin.H{"versions": out}, err)
	}
}

func (s *Server) InstallMinecraftMod(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.MinecraftModRequest
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.InstallMinecraftMod(ctx, a, id, in)
	s.minecraftModResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) GetMinecraftMaintenanceOperation(c *gin.Context, id api.InstancePath, operationID string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.GetMinecraftModOperation(c.Request.Context(), a, id, operationID)
		s.instanceResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) CancelMinecraftMaintenanceOperation(c *gin.Context, id api.InstancePath, operationID string) {
	if a, ok := s.instanceActor(c, false, true); ok {
		ctx, cancel := nodeMutationContext(c)
		defer cancel()
		out, err := s.Instances.CancelMinecraftMod(ctx, a, id, operationID)
		s.instanceResponse(c, http.StatusAccepted, out, err)
	}
}

func (s *Server) minecraftModResponse(c *gin.Context, status int, out any, err error) {
	if errors.Is(err, instances.ErrMinecraftMarketUnavailable) {
		status := http.StatusBadGateway
		if errors.Is(err, instances.ErrConflict) {
			status = http.StatusConflict
		}
		writeError(c, status, instances.ErrMinecraftMarketUnavailable.Error())
		return
	}
	s.instanceResponse(c, status, out, err)
}
