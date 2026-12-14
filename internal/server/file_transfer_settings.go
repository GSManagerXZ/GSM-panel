package server

import (
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetNodeFileTransferSettings(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, false)
	if !ok {
		return
	}
	n, err := s.Store.Node(c.Request.Context(), id)
	if errors.Is(err, store.ErrNodeNotFound) {
		s.nodeError(c, err)
		return
	}
	if err != nil {
		s.Logger.Error("读取节点文件传输设置失败", "node", id, "error", err)
		writeError(c, http.StatusInternalServerError, "读取节点文件传输设置失败，请稍后重试")
		return
	}
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(http.StatusOK, api.NodeFileTransferSettings{PanelProxyEnabled: n.FileProxyEnabled(), PanelDownloadLimitKiBps: n.PanelDownloadLimitKiBps})
}

func (s *Server) SetNodeFileTransferSettings(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, true)
	var input struct {
		Enabled *bool  `json:"panelProxyEnabled"`
		Limit   *int64 `json:"panelDownloadLimitKiBps"`
	}
	if !ok || !bindJSON(c, &input) {
		return
	}
	if input.Enabled == nil {
		writeError(c, http.StatusBadRequest, "请明确设置是否启用面板代理后重试")
		return
	}
	if input.Limit == nil || *input.Limit < 0 || *input.Limit > store.MaxUserFileDownloadLimitKiBps {
		writeError(c, http.StatusBadRequest, store.ErrInvalidPanelDownloadLimit.Error())
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	name, changed, err := s.Store.SetNodeFileTransferSettings(c.Request.Context(), id, *input.Enabled, *input.Limit)
	if errors.Is(err, store.ErrNodeNotFound) {
		s.nodeError(c, err)
		return
	}
	if err != nil {
		s.Logger.Error("保存节点文件传输设置失败", "node", id, "error", err)
		writeError(c, http.StatusInternalServerError, "未能确认节点文件传输设置已保存；请先刷新该节点设置，再决定是否重试")
		return
	}
	if changed {
		s.recordOperation(c, actor, started, "setNodeFileTransferProxy", "设置节点「"+name+"」的文件代理与面板下载限速", id, "success")
	}
	c.JSON(http.StatusOK, api.NodeFileTransferSettings{PanelProxyEnabled: *input.Enabled, PanelDownloadLimitKiBps: *input.Limit})
}
