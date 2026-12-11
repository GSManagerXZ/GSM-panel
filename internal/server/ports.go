package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetNodePortPool(c *gin.Context, id api.NodePath) {
	a, ok := s.instanceActor(c, true, false)
	if !ok {
		return
	}
	out, err := s.Instances.NodePortPool(c.Request.Context(), a, string(id))
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) SetNodePortPool(c *gin.Context, id api.NodePath) {
	a, ok := s.instanceActor(c, true, true)
	var in struct {
		Version     *int64        `json:"version"`
		TCP         []ports.Range `json:"tcp"`
		UDP         []ports.Range `json:"udp"`
		DisplayHost *string       `json:"displayHost"`
	}
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.Version == nil || in.TCP == nil || in.UDP == nil || in.DisplayHost == nil {
		writeError(c, http.StatusBadRequest, "保存端口池须完整提交 version、tcp、udp 和 displayHost；未配置的协议使用空数组，未配置的显示地址使用空字符串")
		return
	}
	out, err := s.Instances.SetNodePortPool(c.Request.Context(), a, string(id), ports.Pool{
		Version: *in.Version, TCP: in.TCP, UDP: in.UDP, DisplayHost: *in.DisplayHost,
	})
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) ListNodePorts(c *gin.Context, id api.NodePath, params api.ListNodePortsParams) {
	a, ok := s.instanceActor(c, true, false)
	if !ok {
		return
	}
	page, pageSize := 1, 50
	if params.Page != nil {
		page = *params.Page
	}
	if params.PageSize != nil {
		pageSize = *params.PageSize
	}
	if page < 1 || pageSize < 1 || pageSize > 100 {
		writeError(c, http.StatusBadRequest, "页码须为正整数，每页端口数须为 1 到 100 的整数")
		return
	}
	out, err := s.Instances.NodePorts(c.Request.Context(), a, string(id), page, pageSize)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) PreviewNodePorts(c *gin.Context, id api.NodePath) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.PortPreviewInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.PreviewPorts(c.Request.Context(), a, string(id), in)
	s.instanceResponse(c, http.StatusOK, out, err)
}
