package server

import (
	"net/http"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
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
