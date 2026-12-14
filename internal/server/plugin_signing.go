package server

import (
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

func (s *Server) pluginSigningAdmin(c *gin.Context, write bool) (store.User, string, bool) {
	c.Header("Cache-Control", "no-store")
	if _, fromMCP := mcpPrincipal(c.Request.Context()); fromMCP {
		writeError(c, http.StatusForbidden, "插件来源策略仅限超级管理的浏览器会话")
		return store.User{}, "", false
	}
	if write && !sameOrigin(c, s.HTTPS) {
		return store.User{}, "", false
	}
	u, ok := s.admin(c)
	if !ok {
		return store.User{}, "", false
	}
	session, _ := c.Cookie(sessionCookie)
	return u, session, true
}

func (s *Server) pluginSigningPolicy(c *gin.Context) systemupgrade.PluginPolicy {
	p := s.PluginSigning.Policy(c.Request.Context())
	switch s.Deployment.Mode() {
	case systemupgrade.DeploymentStandard:
		p.CanEnableUnsigned, p.DisabledReason = false, "offlineOnly"
	case systemupgrade.DeploymentUnavailable:
		p.CanEnableUnsigned, p.DisabledReason = false, "policyUnavailable"
	}
	return p
}

func (s *Server) GetPluginSigningPolicy(c *gin.Context) {
	if _, _, ok := s.pluginSigningAdmin(c, false); ok {
		c.JSON(http.StatusOK, s.pluginSigningPolicy(c))
	}
}

func (s *Server) CreatePluginSigningChallenge(c *gin.Context) {
	_, session, ok := s.pluginSigningAdmin(c, true)
	if !ok || !s.allowUpgradeWrite(c) {
		return
	}
	if s.PluginSigning == nil {
		s.pluginSigningError(c, systemupgrade.ErrPluginEnableUnavailable)
		return
	}
	challenge, err := s.PluginSigning.Challenge(c.Request.Context(), session)
	if err != nil {
		s.pluginSigningError(c, err)
		return
	}
	c.JSON(http.StatusCreated, challenge)
}

func (s *Server) CancelPluginSigningChallenge(c *gin.Context, challengeID string) {
	if _, session, ok := s.pluginSigningAdmin(c, true); ok {
		if s.PluginSigning != nil {
			s.PluginSigning.Cancel(session, challengeID)
		}
		c.Status(http.StatusNoContent)
	}
}

func (s *Server) SetPluginSigningPolicy(c *gin.Context) {
	started := time.Now()
	actor, session, ok := s.pluginSigningAdmin(c, true)
	if !ok {
		return
	}
	var request struct {
		AllowUnsigned *bool  `json:"allowUnsigned"`
		ChallengeID   string `json:"challengeId"`
	}
	if !bindJSON(c, &request) {
		return
	}
	if request.AllowUnsigned == nil || (*request.AllowUnsigned != (request.ChallengeID != "")) {
		writeError(c, http.StatusBadRequest, "请明确指定是否允许未签名插件；只有开启时才使用确认编号")
		return
	}
	if *request.AllowUnsigned && !s.allowUpgradeWrite(c) {
		return
	}
	if s.PluginSigning == nil {
		s.pluginSigningError(c, systemupgrade.ErrPluginEnableUnavailable)
		return
	}
	policy, changed, err := s.PluginSigning.Set(c.Request.Context(), actor.ID, session, *request.AllowUnsigned, request.ChallengeID)
	if err != nil {
		s.pluginSigningError(c, err)
		return
	}
	if s.Deployment.Mode() != systemupgrade.DeploymentPlugins {
		policy = s.pluginSigningPolicy(c)
	}
	c.JSON(http.StatusOK, policy)
	if changed {
		label := "关闭面板未签名插件安装例外"
		if *request.AllowUnsigned {
			label = "开启面板未签名插件安装例外"
		}
		s.recordOperation(c, actor, started, "setUnsignedPluginPolicy", label, "panel-plugin-signing", "success")
	}
}

func (s *Server) pluginSigningError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, store.ErrSessionNotFound):
		writeError(c, http.StatusUnauthorized, "确认时会话已失效，请重新登录")
	case errors.Is(err, systemupgrade.ErrPluginEnableUnavailable):
		p := s.PluginSigning.Policy(c.Request.Context())
		code := http.StatusForbidden
		if p.DisabledReason == "policyUnavailable" {
			code = http.StatusServiceUnavailable
		}
		writeError(c, code, p.UnavailableMessage())
	case errors.Is(err, systemupgrade.ErrPluginChallenge), errors.Is(err, store.ErrPluginSigningPolicyChanged), errors.Is(err, systemupgrade.ErrPluginAlreadyEnabled):
		writeError(c, http.StatusConflict, err.Error())
	case errors.Is(err, systemupgrade.ErrPluginChallengeBusy):
		writeError(c, http.StatusTooManyRequests, err.Error())
	default:
		writeError(c, http.StatusServiceUnavailable, "未确认插件来源策略的更新结果，请刷新设置后再决定是否重试")
	}
}
