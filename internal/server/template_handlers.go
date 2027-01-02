package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

// 模板业务只对正式多节点超级管理开放；模式、权限和节点登记都在 instances 服务内再次核对。

func (s *Server) ListInstanceTemplates(c *gin.Context, nodeId api.NodePath) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.ListInstanceTemplates(c.Request.Context(), a, nodeId)
		if err != nil {
			s.instanceError(c, err)
			return
		}
		c.JSON(http.StatusOK, gin.H{"templates": out})
	}
}

func (s *Server) CreateEmptyInstanceTemplate(c *gin.Context, nodeId api.NodePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateNewInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CreateEmptyInstanceTemplate(ctx, a, nodeId, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) GetInstanceTemplate(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	if a, ok := s.instanceActor(c, true, false); ok {
		ctx, cancel := nodeMutationContext(c)
		defer cancel()
		out, err := s.Instances.GetInstanceTemplate(ctx, a, nodeId, templateId)
		s.instanceResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) UpdateInstanceTemplate(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateEditInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.EditInstanceTemplate(ctx, a, nodeId, templateId, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) UpdateInstanceTemplateSteam(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateSteamUpdateInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.UpdateInstanceTemplateSteam(ctx, a, nodeId, templateId, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) PreviewDeleteInstanceTemplate(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	a, ok := s.instanceActor(c, true, true)
	var in struct {
		Version *int64 `json:"version"`
	}
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.Version == nil || *in.Version < 1 {
		writeError(c, http.StatusBadRequest, "须提交刚读取的模板版本 version，且为大于等于 1 的整数")
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.PreviewDeleteInstanceTemplate(ctx, a, nodeId, templateId, *in.Version)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) DeleteInstanceTemplate(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateConfirmInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.Mode != "" {
		writeError(c, http.StatusBadRequest, "删除模板不接受 mode；请仅提交 requestId 与 previewDeleteInstanceTemplate 返回的 confirmation")
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.DeleteInstanceTemplate(ctx, a, nodeId, templateId, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) CreateInstanceFromTemplate(c *gin.Context, nodeId api.NodePath, templateId api.TemplatePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateCreateInstanceInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.TemplateVersion < 1 {
		writeError(c, http.StatusBadRequest, "须提交刚读取的模板版本 templateVersion，且为大于等于 1 的整数")
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CreateInstanceFromTemplate(ctx, a, nodeId, templateId, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) CloneInstanceToTemplate(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateNewInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CloneInstanceToTemplate(ctx, a, id, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) PreviewInstanceTemplateMaintenance(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateMaintenancePreviewInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.PreviewInstanceTemplateMaintenance(ctx, a, id, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) MaintainInstanceTemplate(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.TemplateConfirmInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.MaintainInstanceTemplate(ctx, a, id, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}
