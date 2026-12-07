package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

const sessionCookie = "gsm_session"

const sessionTTL = 7 * 24 * time.Hour
const maxConcurrentPasswordChecks = 4

var loginSlots = make(chan struct{}, maxConcurrentPasswordChecks)

type Server struct {
	Store    *store.Store
	Audit    *audit.Store
	Logger   *slog.Logger
	Version  string
	WebReady bool
	HTTPS    bool
	MCPTools []string
}

func (s *Server) GetHealth(c *gin.Context) {
	initialized, err := s.Store.Initialized()
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取健康状态失败：数据库不可用")
		return
	}
	c.JSON(http.StatusOK, api.HealthResponse{
		Status:      api.HealthResponseStatusReady,
		Version:     s.Version,
		Initialized: initialized,
		WebReady:    s.WebReady,
	})
}

func (s *Server) Login(c *gin.Context) {
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	var request api.LoginJSONRequestBody
	if !bindJSON(c, &request) {
		return
	}
	username := strings.TrimSpace(request.Username)
	usernameLength := utf8.RuneCountInString(username)
	passwordLength := utf8.RuneCountInString(request.Password)
	if usernameLength == 0 || usernameLength > 64 || len(username) > 256 || len(request.Password) > 512 || passwordLength < 12 || passwordLength > 128 {
		writeError(c, http.StatusBadRequest, "用户名不能为空，密码长度必须为 12 到 128 个字符")
		return
	}
	initialized, err := s.Store.Initialized()
	if err != nil {
		writeError(c, http.StatusInternalServerError, "登录失败：无法读取初始化状态，可重试")
		return
	}
	if !initialized {
		writeError(c, http.StatusConflict, "面板尚未初始化管理员，请从本机入口执行初始化")
		return
	}
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	select {
	case loginSlots <- struct{}{}:
		defer func() { <-loginSlots }()
	case <-timer.C:
		c.Header("Retry-After", "1")
		writeError(c, http.StatusTooManyRequests, "登录校验繁忙，请稍后重试")
		return
	case <-c.Request.Context().Done():
		return
	}
	user, err := s.Store.Authenticate(request.Username, request.Password)
	if errors.Is(err, store.ErrInvalidCredentials) {
		writeError(c, http.StatusUnauthorized, "用户名或密码不正确")
		return
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "登录失败：读取用户凭据时发生错误，可重试")
		return
	}
	SetAuditActor(c.Request.Context(), user)
	token, err := s.Store.CreateSession(user.ID, sessionTTL)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "登录失败：无法保存会话，可重试")
		return
	}
	setSessionCookie(c, token, s.HTTPS)
	c.JSON(http.StatusOK, sessionResponse(user))
}

func (s *Server) GetSession(c *gin.Context) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, sessionResponse(user))
}

func (s *Server) Logout(c *gin.Context) {
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	if _, ok := s.session(c); !ok {
		return
	}
	if token, err := c.Cookie(sessionCookie); err == nil {
		if err := s.Store.RevokeSession(token); err != nil {
			writeError(c, http.StatusInternalServerError, "退出登录失败：无法撤销会话，可重试")
			return
		}
	}
	setSessionCookieValue(c, "", -1, s.HTTPS)
	c.Status(http.StatusNoContent)
}

func (s *Server) GetStatus(c *gin.Context) {
	if _, ok := s.session(c); !ok {
		return
	}
	initialized, err := s.Store.Initialized()
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取面板状态失败：数据库不可用，可重试")
		return
	}
	warning := ""
	if !s.HTTPS {
		warning = "当前使用 HTTP，登录凭据和传输内容未加密；公网部署建议启用 HTTPS。"
	}
	tools := s.MCPTools
	if tools == nil {
		tools = []string{}
	}
	c.JSON(http.StatusOK, api.StatusResponse{
		Version: s.Version,
		Ready:   initialized && s.WebReady,
		Components: api.StatusComponents{
			Panel:    api.VersionComponent{Status: api.VersionComponentStatusReady, Version: s.Version},
			Database: api.ComponentStatus{Status: componentStatus(initialized)},
			Rest:     api.ComponentStatus{Status: api.ComponentStatusStatusReady},
			Mcp: api.MCPStatus{
				Status:   api.MCPStatusStatusReady,
				Endpoint: "/mcp",
				Tools:    tools,
			},
			Federation: api.FederationStatus{
				Status:   api.FederationStatusStatusReady,
				RemoteId: "gsm_verify_remote",
				Endpoint: "/remote/remoteEntry.js",
			},
		},
		Transport: api.TransportStatus{Https: s.HTTPS, Warning: optionalWarning(warning)},
	})
}

func (s *Server) GetPanelVersion(c *gin.Context) {
	if _, ok := s.apiKey(c); !ok {
		return
	}
	c.JSON(http.StatusOK, api.VersionResponse{Version: s.Version})
}

func (s *Server) CreateAPIKey(c *gin.Context) {
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	var request api.CreateAPIKeyJSONRequestBody
	if !bindJSON(c, &request) {
		return
	}
	name := strings.TrimSpace(request.Name)
	if utf8.RuneCountInString(name) == 0 || utf8.RuneCountInString(name) > 64 || len(name) > 256 {
		writeError(c, http.StatusBadRequest, "API Key 名称不能为空且不能超过 64 个字符")
		return
	}
	key, err := s.Store.CreateAPIKey(user.ID, name)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "保存 API Key 失败，可重试")
		return
	}
	setAuditTarget(c, key.ID)
	c.JSON(http.StatusCreated, api.APIKeyResponse{Id: key.ID, Name: key.Name, Key: key.Key})
}

func (s *Server) RevokeAPIKey(c *gin.Context, keyID string) {
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	if err := s.Store.RevokeAPIKey(user.ID, keyID); errors.Is(err, store.ErrKeyNotFound) {
		writeError(c, http.StatusNotFound, err.Error())
		return
	} else if err != nil {
		writeError(c, http.StatusInternalServerError, "撤销 API Key 失败，可重试")
		return
	}
	setAuditTarget(c, keyID)
	c.Status(http.StatusNoContent)
}

func (s *Server) session(c *gin.Context) (store.User, bool) {
	token, err := c.Cookie(sessionCookie)
	if err != nil || token == "" {
		writeError(c, http.StatusUnauthorized, "需要有效的浏览器会话")
		return store.User{}, false
	}
	user, err := s.Store.Session(token)
	if errors.Is(err, store.ErrSessionNotFound) {
		setSessionCookieValue(c, "", -1, s.HTTPS)
		writeError(c, http.StatusUnauthorized, "会话无效或已过期，请重新登录")
		return store.User{}, false
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取会话失败，可重试")
		return store.User{}, false
	}
	SetAuditActor(c.Request.Context(), user)
	return user, true
}

func AuthenticateAPIKeyHeader(value string, data *store.Store) (store.User, error) {
	value = strings.TrimSpace(value)
	prefix := "Bearer "
	if !strings.HasPrefix(value, prefix) || strings.TrimSpace(strings.TrimPrefix(value, prefix)) == "" {
		return store.User{}, store.ErrKeyNotFound
	}
	return data.APIKey(strings.TrimSpace(strings.TrimPrefix(value, prefix)))
}

func (s *Server) apiKey(c *gin.Context) (store.User, bool) {
	user, err := AuthenticateAPIKeyHeader(c.GetHeader("Authorization"), s.Store)
	if errors.Is(err, store.ErrKeyNotFound) {
		writeError(c, http.StatusUnauthorized, "API Key 无效或已撤销")
		return store.User{}, false
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "验证 API Key 失败，可重试")
		return store.User{}, false
	}
	SetAuditActor(c.Request.Context(), user)
	return user, true
}

func setSessionCookie(c *gin.Context, token string, secure bool) {
	setSessionCookieValue(c, token, int(sessionTTL/time.Second), secure)
}

func setSessionCookieValue(c *gin.Context, token string, maxAge int, secure bool) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(sessionCookie, token, maxAge, "/", "", secure, true)
}

func sessionResponse(user store.User) api.SessionResponse {
	return api.SessionResponse{Username: user.Username, Role: api.SessionResponseRole(user.Role)}
}

func componentStatus(ready bool) api.ComponentStatusStatus {
	if ready {
		return api.ComponentStatusStatusReady
	}
	return api.ComponentStatusStatusUnavailable
}

func optionalWarning(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func bindJSON(c *gin.Context, target any) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(c, http.StatusRequestEntityTooLarge, "请求正文超过 16 KiB，上限内可重试")
		} else {
			writeError(c, http.StatusBadRequest, "JSON 请求格式无效或包含未声明字段，请修正后重试")
		}
		return false
	}
	var extra any
	if err := decoder.Decode(&extra); err == nil {
		writeError(c, http.StatusBadRequest, "请求正文必须包含一个 JSON 对象，请修正后重试")
		return false
	} else if !errors.Is(err, io.EOF) {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(c, http.StatusRequestEntityTooLarge, "请求正文超过 16 KiB，上限内可重试")
		} else {
			writeError(c, http.StatusBadRequest, "请求正文必须包含一个 JSON 对象，请修正后重试")
		}
		return false
	}
	return true
}

func writeError(c *gin.Context, status int, message string) {
	c.AbortWithStatusJSON(status, api.ErrorResponse{Error: message})
}

func sameOrigin(c *gin.Context, https bool) bool {
	origin := strings.TrimSpace(c.GetHeader("Origin"))
	if origin == "" {
		writeError(c, http.StatusForbidden, "写请求缺少来源校验信息，浏览器请求未执行；请从面板页面重试")
		return false
	}
	scheme := "http"
	if https {
		scheme = "https"
	}
	expected := fmt.Sprintf("%s://%s", scheme, c.Request.Host)
	if origin != expected {
		writeError(c, http.StatusForbidden, "请求来源不是当前面板地址，浏览器请求未执行；请从面板页面重试")
		return false
	}
	return true
}
