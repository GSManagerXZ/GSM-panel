package server

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) SetAssistantDockVisibility(c *gin.Context) {
	if _, fromMCP := mcpPrincipal(c.Request.Context()); fromMCP {
		writeError(c, http.StatusForbidden, "AI 助手入口显示仅支持面板浏览器会话")
		return
	}
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	var in struct {
		Visible *bool `json:"visible"`
	}
	if !bindJSON(c, &in) {
		return
	}
	if in.Visible == nil {
		writeError(c, http.StatusBadRequest, "必须明确提供 visible 为 true 或 false，未保存任何修改")
		return
	}
	started := time.Now()
	changed, err := s.Store.SetAssistantDockVisible(c.Request.Context(), user.ID, *in.Visible)
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("保存 AI 助手入口设置失败", "userID", user.ID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "保存 AI 助手入口设置失败，无法确认是否已生效；请刷新个人中心核对后再重试")
		return
	}
	if changed {
		label := "开启 AI 助手右下角常驻入口"
		if !*in.Visible {
			label = "关闭 AI 助手右下角常驻入口"
		}
		s.recordOperation(c, user, started, "setAssistantDockVisibility", label, strconv.FormatInt(user.ID, 10), "success")
	}
	c.JSON(http.StatusOK, api.AssistantDockVisibility{Visible: *in.Visible})
}

func (s *Server) SetPageBackground(c *gin.Context) {
	if _, fromMCP := mcpPrincipal(c.Request.Context()); fromMCP {
		writeError(c, http.StatusForbidden, "页面背景设置仅支持面板浏览器会话")
		return
	}
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	var in struct {
		URL *string `json:"url"`
	}
	if !bindJSON(c, &in) {
		return
	}
	if in.URL == nil {
		writeError(c, http.StatusBadRequest, "必须明确提供 url 字段（空字符串表示恢复默认背景），未保存任何修改")
		return
	}
	started := time.Now()
	changed, savedURL, err := s.Store.SetPageBackgroundURL(c.Request.Context(), user.ID, *in.URL)
	if errors.Is(err, store.ErrInvalidPageBackgroundURL) {
		writeError(c, http.StatusBadRequest, err.Error()+"，未保存任何修改")
		return
	}
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("保存页面背景设置失败", "userID", user.ID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "保存页面背景设置失败，无法确认是否已生效；请刷新个人中心核对后再重试")
		return
	}
	if changed {
		// 审计不记录原始 URL，只记录当前账号的偏好变更动作
		label := "设置自定义页面背景"
		if savedURL == "" {
			label = "恢复默认页面背景"
		}
		s.recordOperation(c, user, started, "setPageBackground", label, strconv.FormatInt(user.ID, 10), "success")
	}
	c.JSON(http.StatusOK, api.PageBackgroundPreference{Url: savedURL})
}
