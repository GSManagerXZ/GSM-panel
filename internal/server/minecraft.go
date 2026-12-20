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

func (s *Server) GetMinecraftBedrockEnvironment(c *gin.Context, p api.GetMinecraftBedrockEnvironmentParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.MinecraftBedrockEnvironment(c.Request.Context(), a, p.NodeId)
		s.instanceResponse(c, 200, out, err)
	}
}

func (s *Server) GetMinecraftBedrockCatalog(c *gin.Context, p api.GetMinecraftBedrockCatalogParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.MinecraftBedrockCatalog(c.Request.Context(), a, p.NodeId)
		s.instanceResponse(c, 200, out, err)
	}
}

func (s *Server) DeployMinecraftBedrockServer(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var body struct {
		instances.MinecraftBedrockRequest
		Settings struct {
			instances.MinecraftBedrockSettings
			ServerName          *string `json:"serverName"`
			OnlineMode          *bool   `json:"onlineMode"`
			AllowCheats         *bool   `json:"allowCheats"`
			AllowList           *bool   `json:"allowList"`
			EnableLanVisibility *bool   `json:"enableLanVisibility"`
		} `json:"settings"`
	}
	if !ok || !bindJSON(c, &body) {
		return
	}
	v := body.Settings
	// 缺省不能当成 false，尤其不能在没选在线验证时静默关闭它。
	if v.ServerName == nil || v.OnlineMode == nil || v.AllowCheats == nil || v.AllowList == nil || v.EnableLanVisibility == nil {
		writeError(c, 400, "Bedrock 服务器设置不完整，请填写服务器名称并明确传入全部开关后重试")
		return
	}
	in := body.MinecraftBedrockRequest
	in.Settings = v.MinecraftBedrockSettings
	in.Settings.ServerName, in.Settings.OnlineMode = *v.ServerName, *v.OnlineMode
	in.Settings.AllowCheats, in.Settings.AllowList, in.Settings.EnableLanVisibility = *v.AllowCheats, *v.AllowList, *v.EnableLanVisibility
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.StartMinecraftBedrock(ctx, a, in)
	s.instanceResponse(c, 202, out, err)
}

func (s *Server) GetMinecraftOperation(c *gin.Context, id string) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.MinecraftStatus(c.Request.Context(), a, id)
		s.instanceResponse(c, 200, out, err)
	}
}
