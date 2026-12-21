package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) assistantOwner(c *gin.Context, write bool) (store.User, assistant.Owner, bool) {
	c.Header("Cache-Control", "no-store")
	if _, fromMCP := mcpPrincipal(c.Request.Context()); fromMCP {
		writeError(c, http.StatusForbidden, "助手配置与确认仅支持面板浏览器会话")
		return store.User{}, assistant.Owner{}, false
	}
	if write && !s.sameOrigin(c) {
		return store.User{}, assistant.Owner{}, false
	}
	user, ok := s.session(c)
	if !ok {
		return store.User{}, assistant.Owner{}, false
	}
	if s.Assistant == nil {
		writeError(c, http.StatusServiceUnavailable, "助手密钥存储不可用，请让面板管理员检查后端日志后重试")
		return store.User{}, assistant.Owner{}, false
	}
	token, _ := c.Cookie(sessionCookie)
	id, err := s.Store.InstanceSessionID(c.Request.Context(), token, user.ID)
	if errors.Is(err, store.ErrSessionNotFound) {
		writeError(c, http.StatusUnauthorized, "会话无效或已过期，请重新登录")
		return store.User{}, assistant.Owner{}, false
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "核对助手所属会话失败，可重试")
		return store.User{}, assistant.Owner{}, false
	}
	return user, assistant.Owner{UserID: user.ID, SessionID: id}, true
}

func (s *Server) GetAssistantSettings(c *gin.Context) {
	_, owner, ok := s.assistantOwner(c, false)
	if !ok {
		return
	}
	v, err := s.Assistant.Settings(c.Request.Context(), owner.UserID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取助手模型设置失败，可重试")
		return
	}
	c.JSON(http.StatusOK, v)
}

func (s *Server) SaveAssistantSettings(c *gin.Context) {
	u, owner, ok := s.assistantOwner(c, true)
	var in struct {
		Protocol   string `json:"protocol"`
		RequestURL string `json:"requestUrl"`
		Model      string `json:"model"`
		APIKey     string `json:"apiKey"`
	}
	if !ok || !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	v, issuedID, err := s.Assistant.SaveSettings(c.Request.Context(), owner, assistant.Settings{Protocol: in.Protocol, RequestURL: in.RequestURL, Model: in.Model, APIKey: in.APIKey})
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, store.ErrSessionNotFound) {
			status = http.StatusUnauthorized
		} else if assistant.IsSettingsStorageError(err) {
			status = http.StatusInternalServerError
		}
		writeError(c, status, err.Error())
		return
	}
	s.recordOperation(c, u, started, "saveAssistantSettings", "保存 AI 助手模型设置", strconv.FormatInt(u.ID, 10), "success")
	if issuedID != "" {
		s.recordOperation(c, u, started, "createAPIKey", "签发内置 AI 助手专用 MCP Key", issuedID, "success")
	}
	c.JSON(http.StatusOK, v)
}

func (s *Server) StepAssistantTurn(c *gin.Context) {
	u, owner, ok := s.assistantOwner(c, true)
	var in assistant.TurnInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	// 只延长助手的单步写入时限，让单次模型响应和只读复试有机会返回。
	deadline := started.Add(105 * time.Second)
	if err := http.NewResponseController(c.Writer).SetWriteDeadline(deadline); err != nil && !errors.Is(err, http.ErrNotSupported) {
		writeError(c, http.StatusServiceUnavailable, "无法设置助手响应时限，本次未执行，可重试")
		return
	}
	ctx, cancel := context.WithDeadline(c.Request.Context(), deadline.Add(-4*time.Second))
	defer cancel()
	v, err := s.Assistant.Step(ctx, owner, c.ClientIP(), in, func(d assistant.Decision) {
		outcome, label := "rejected", "拒绝 AI 助手"
		if d.Approved {
			outcome, label = "success", "批准 AI 助手"
		}
		s.recordOperation(c, u, started, "decideAssistantOperation", label+d.Operation+"：「"+d.Target+"」", d.TargetID, outcome)
	})
	if err != nil {
		writeError(c, assistant.Status(err), err.Error())
		return
	}
	if v.HistoryWarning != "" && s.Logger != nil {
		s.Logger.Warn("助手历史保存失败", "userID", owner.UserID, "conversationID", v.ConversationID)
	}
	c.JSON(http.StatusOK, v)
}

func (s *Server) ListAssistantHistory(c *gin.Context) {
	_, owner, ok := s.assistantOwner(c, false)
	if !ok {
		return
	}
	result, err := s.Assistant.ListHistory(c.Request.Context(), owner.UserID)
	if err != nil {
		writeError(c, assistant.Status(err), err.Error())
		return
	}
	c.JSON(http.StatusOK, gin.H{"conversations": result})
}

func (s *Server) GetAssistantHistory(c *gin.Context, id string) {
	_, owner, ok := s.assistantOwner(c, false)
	if !ok {
		return
	}
	result, err := s.Assistant.History(c.Request.Context(), owner.UserID, id)
	if err != nil {
		writeError(c, assistant.Status(err), err.Error())
		return
	}
	c.JSON(http.StatusOK, result)
}

func (s *Server) DeleteAssistantHistory(c *gin.Context, id string) {
	u, owner, ok := s.assistantOwner(c, true)
	if !ok {
		return
	}
	started := time.Now()
	if err := s.Assistant.DeleteHistory(c.Request.Context(), owner, id); err != nil {
		writeError(c, assistant.Status(err), err.Error())
		return
	}
	s.recordOperation(c, u, started, "deleteAssistantHistory", "删除 AI 助手历史对话", id, "success")
	c.Status(http.StatusNoContent)
}
