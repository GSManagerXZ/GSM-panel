package server

import (
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) GetNodeFileDownloadSettings(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, false)
	if !ok {
		return
	}
	value, err := s.Store.NodeUserFileDownloadLimit(c.Request.Context(), id)
	if errors.Is(err, store.ErrNodeNotFound) {
		s.nodeError(c, err)
		return
	}
	if err != nil {
		s.Logger.Error("读取节点下载限速失败", "node", id, "error", err)
		writeError(c, http.StatusInternalServerError, "读取节点下载限速失败，请稍后重试")
		return
	}
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(http.StatusOK, api.NodeFileDownloadSettings{UserFileDownloadLimitKiBps: value})
}

func (s *Server) SetNodeFileDownloadSettings(c *gin.Context, id api.NodePath) {
	actor, ok := s.nodeAdmin(c, true)
	var input struct {
		Limit *int64 `json:"userFileDownloadLimitKiBps"`
	}
	if !ok || !bindJSON(c, &input) {
		return
	}
	if input.Limit == nil || *input.Limit < 0 || *input.Limit > store.MaxUserFileDownloadLimitKiBps {
		writeError(c, http.StatusBadRequest, store.ErrInvalidFileDownloadLimit.Error())
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	name, changed, err := s.Store.SetNodeUserFileDownloadLimit(c.Request.Context(), id, *input.Limit)
	if errors.Is(err, store.ErrNodeNotFound) {
		s.nodeError(c, err)
		return
	}
	if err != nil {
		s.Logger.Error("保存节点下载限速失败", "node", id, "error", err)
		writeError(c, http.StatusInternalServerError, "未能确认节点下载限速已保存；请先刷新该节点设置，再决定是否重试")
		return
	}
	if changed {
		s.recordOperation(c, actor, started, "setUserFileDownloadLimit", "设置节点「"+name+"」的普通用户文件下载限速", id, "success")
	}
	c.JSON(http.StatusOK, api.NodeFileDownloadSettings{UserFileDownloadLimitKiBps: *input.Limit})
}
