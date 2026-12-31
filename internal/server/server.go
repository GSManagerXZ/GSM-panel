package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/runlog"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/tasks"
	"github.com/GSManagerXZ/GSM-panel/internal/tunnels"
	"github.com/gin-gonic/gin"
)

const sessionCookie = "gsm_session"

const sessionTTL = 7 * 24 * time.Hour
const maxConcurrentPasswordChecks = 4

var loginSlots = make(chan struct{}, maxConcurrentPasswordChecks)

type Server struct {
	Store          *store.Store
	Tasks          *tasks.Runner
	SystemUpgrade  *systemupgrade.Manager
	PanelUpdater   *systemupgrade.Updater
	PluginSigning  *systemupgrade.PluginSigning
	Deployment     systemupgrade.DeploymentPolicy
	Instances      *instances.Service
	Environments   *environments.Service
	Tunnels        *tunnels.Service
	GamePresets    *gamepresets.Service
	Nodes          *nodes.Service
	NodeUpgrade    *nodeupgrade.Service
	upgradeApplyMu sync.Mutex
	Audit          *audit.Store
	RunLog         *runlog.Writer
	Logger         *slog.Logger
	Version        string
	WebReady       bool
	HTTPS          bool
	ImageManaged   bool
	PublicOrigin   string
	MCPTools       []string
	Assistant      *assistant.Service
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
	if !s.sameOrigin(c) {
		return
	}
	var request api.LoginJSONRequestBody
	if !bindJSON(c, &request) {
		return
	}
	if !validAccountInput(c, request.Username, request.Password) {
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
	if !acquirePasswordSlot(c) {
		return
	}
	defer func() { <-loginSlots }()
	started := time.Now()
	user, token, err := s.Store.Login(request.Username, request.Password, sessionTTL)
	if errors.Is(err, store.ErrAccountBanned) {
		c.Status(http.StatusUnauthorized)
		s.recordOperation(c, store.User{}, started, "login", "登录面板（账号已封禁）", "", "failure")
		writeError(c, http.StatusUnauthorized, "账号已被封禁，请联系管理员")
		return
	}
	if errors.Is(err, store.ErrInvalidCredentials) {
		c.Status(http.StatusUnauthorized)
		s.recordOperation(c, store.User{}, started, "login", "登录面板（凭据无效）", "", "failure")
		writeError(c, http.StatusUnauthorized, "用户名或密码不正确")
		return
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "登录失败：无法校验凭据或保存会话，可重试")
		return
	}
	payload, ok := s.sessionPayload(c, user)
	if !ok {
		return
	}
	s.recordOperation(c, user, started, "login", "登录面板", "", "success")
	setSessionCookie(c, token, s.HTTPS)
	c.JSON(http.StatusOK, payload)
}

func (s *Server) GetSession(c *gin.Context) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	payload, ok := s.sessionPayload(c, user)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, payload)
}

func (s *Server) Logout(c *gin.Context) {
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	started := time.Now()
	token, _ := c.Cookie(sessionCookie)
	if err := s.Store.RevokeSession(token); err != nil {
		writeError(c, http.StatusInternalServerError, "退出登录失败：无法撤销会话，可重试")
		return
	}
	s.Instances.NotifyAccessChange()
	setSessionCookieValue(c, "", -1, s.HTTPS)
	c.Status(http.StatusNoContent)
	s.recordOperation(c, user, started, "logout", "退出登录", "", "success")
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
		Version:        s.Version,
		Ready:          initialized && s.WebReady,
		DeploymentMode: api.StatusResponseDeploymentMode(s.Deployment.Mode()),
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

func (s *Server) GetOpenAPIDocument(c *gin.Context) {
	if _, ok := s.session(c); !ok {
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", []byte(api.OpenAPIJSON()))
}

func (s *Server) GetPanelVersion(c *gin.Context) {
	if _, ok := s.apiKey(c); !ok {
		return
	}
	c.JSON(http.StatusOK, api.VersionResponse{Version: s.Version})
}

func (s *Server) CreateAPIKey(c *gin.Context) {
	if !s.sameOrigin(c) {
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
	token, _ := c.Cookie(sessionCookie)
	started := time.Now()
	key, err := s.Store.CreateAPIKey(user.ID, token, name)
	if errors.Is(err, store.ErrSessionNotFound) {
		setSessionCookieValue(c, "", -1, s.HTTPS)
		writeError(c, http.StatusUnauthorized, "会话无效或已过期，请重新登录")
		return
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "保存 API Key 失败，可重试")
		return
	}
	c.Status(http.StatusCreated)
	s.recordOperation(c, user, started, "createAPIKey", "创建 API 令牌：「"+key.Name+"」", key.ID, "success")
	c.JSON(http.StatusCreated, api.APIKeyResponse{Id: key.ID, Name: key.Name, Key: key.Key})
}

func (s *Server) RevokeAPIKey(c *gin.Context, keyID string) {
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	started := time.Now()
	name, err := s.Store.RevokeAPIKey(user.ID, keyID)
	if errors.Is(err, store.ErrKeyNotFound) {
		writeError(c, http.StatusNotFound, err.Error())
		return
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "撤销 API Key 失败，可重试")
		return
	}
	c.Status(http.StatusNoContent)
	s.recordOperation(c, user, started, "revokeAPIKey", "撤销 API 令牌：「"+name+"」", keyID, "success")
}

func (s *Server) session(c *gin.Context) (store.User, bool) {
	if user, ok := mcpPrincipal(c.Request.Context()); ok {
		return user, true
	}
	token, err := c.Cookie(sessionCookie)
	if err != nil || token == "" {
		writeError(c, http.StatusUnauthorized, "需要有效的浏览器会话")
		return store.User{}, false
	}
	user, err := s.Store.SessionContext(c.Request.Context(), token)
	if errors.Is(err, store.ErrSessionNotFound) {
		setSessionCookieValue(c, "", -1, s.HTTPS)
		writeError(c, http.StatusUnauthorized, "会话无效或已过期，请重新登录")
		return store.User{}, false
	}
	if errors.Is(err, store.ErrSessionUnavailable) {
		writeSessionUnavailable(c)
		return store.User{}, false
	}
	if err != nil {
		s.logSessionReadError("读取浏览器会话失败", err)
		writeError(c, http.StatusInternalServerError, "读取会话失败，可重试")
		return store.User{}, false
	}
	return user, true
}

func writeSessionUnavailable(c *gin.Context) {
	c.Header("Retry-After", "1")
	writeError(c, http.StatusServiceUnavailable, "面板会话数据库暂时繁忙，请稍后重试，无需重新登录")
}

func (s *Server) logSessionReadError(operation string, err error) {
	if s.Logger != nil {
		s.Logger.Error(operation, "sqliteCode", store.SQLiteErrorCode(err), "errorType", fmt.Sprintf("%T", err))
	}
}

func bearerKey(value string) string {
	scheme, key, ok := strings.Cut(strings.TrimSpace(value), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(key)
}

func AuthenticateAPIKeyHeader(value string, data *store.Store) (store.User, error) {
	key := bearerKey(value)
	if key == "" {
		return store.User{}, store.ErrKeyNotFound
	}
	return data.APIKey(key)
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
	return user, true
}

func setSessionCookie(c *gin.Context, token string, secure bool) {
	setSessionCookieValue(c, token, int(sessionTTL/time.Second), secure)
}

func setSessionCookieValue(c *gin.Context, token string, maxAge int, secure bool) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(sessionCookie, token, maxAge, "/", "", secure, true)
}

func (s *Server) sessionPayload(c *gin.Context, user store.User) (api.SessionResponse, bool) {
	prefs, err := s.Store.UserPreferences(c.Request.Context(), user.ID)
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("读取个人偏好失败", "userID", user.ID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "读取个人偏好失败，可重试")
		return api.SessionResponse{}, false
	}
	return api.SessionResponse{
		Username:             user.Username,
		Role:                 api.SessionResponseRole(user.Role),
		AssistantDockVisible: prefs.AssistantDockVisible,
		PageBackgroundUrl:    prefs.PageBackgroundURL,
	}, true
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
	return bindJSONLimit(c, target, 16<<10, "请求正文超过 16 KiB，上限内可重试")
}

func bindJSONLimit(c *gin.Context, target any, limit int64, limitMessage string) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(c, http.StatusRequestEntityTooLarge, limitMessage)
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
			writeError(c, http.StatusRequestEntityTooLarge, limitMessage)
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

func (s *Server) sameOrigin(c *gin.Context) bool {
	if _, ok := mcpPrincipal(c.Request.Context()); ok {
		return true
	}
	origins := c.Request.Header.Values("Origin")
	if len(origins) != 1 || strings.TrimSpace(origins[0]) == "" {
		writeError(c, http.StatusForbidden, "请求需要唯一有效的浏览器来源，未执行；请从面板页面重试")
		return false
	}
	origin := strings.TrimSpace(origins[0])
	scheme := "http"
	if s.HTTPS {
		scheme = "https"
	}
	if origin == scheme+"://"+c.Request.Host || origin == s.PublicOrigin {
		return true
	}
	writeError(c, http.StatusForbidden, "请求来源不是当前面板地址，浏览器请求未执行；请从面板页面重试。若使用 CDN 或反向代理，请在本机安装／管理入口核对面板外部访问地址")
	return false
}
