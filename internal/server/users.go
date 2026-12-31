package server

import (
	"errors"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

func (s *Server) admin(c *gin.Context) (store.User, bool) {
	user, ok := s.session(c)
	if ok && user.Role != "admin" {
		writeError(c, http.StatusForbidden, "只有超级管理可以执行此操作")
		return store.User{}, false
	}
	return user, ok
}

func acquirePasswordSlot(c *gin.Context) bool {
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	select {
	case loginSlots <- struct{}{}:
		return true
	case <-timer.C:
		c.Header("Retry-After", "1")
		writeError(c, http.StatusTooManyRequests, "密码处理繁忙，请稍后重试")
	case <-c.Request.Context().Done():
	}
	return false
}

func validAccountInput(c *gin.Context, username, password string) bool {
	if err := store.ValidateUsername(username); err != nil {
		writeError(c, http.StatusBadRequest, err.Error())
		return false
	}
	if err := store.ValidatePassword(password); err != nil {
		writeError(c, http.StatusBadRequest, err.Error())
		return false
	}
	return true
}

func (s *Server) ListUsers(c *gin.Context, params api.ListUsersParams) {
	if _, ok := s.admin(c); !ok {
		return
	}
	role, before, limit := "", int64(0), 50
	if params.Role != nil {
		role = string(*params.Role)
		if role != "admin" && role != "user" {
			writeError(c, http.StatusBadRequest, "用户组必须是超级管理或普通用户")
			return
		}
	}
	if params.Before != nil {
		before = *params.Before
		if before < 1 {
			writeError(c, http.StatusBadRequest, "账号游标必须为正整数")
			return
		}
	}
	if params.Limit != nil {
		limit = *params.Limit
		if limit < 1 || limit > 100 {
			writeError(c, http.StatusBadRequest, "查询条数须为 1 到 100")
			return
		}
	}
	users, err := s.Store.ListUsers(role, before, limit+1)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取账号列表失败，可重试")
		return
	}
	page := api.UserPage{Items: make([]api.UserSummary, 0, min(len(users), limit))}
	if len(users) > limit {
		users = users[:limit]
		page.NextBefore = &users[limit-1].ID
	}
	for _, user := range users {
		page.Items = append(page.Items, userSummary(user))
	}
	c.JSON(http.StatusOK, page)
}

func (s *Server) CreateUser(c *gin.Context) {
	if !s.sameOrigin(c) {
		return
	}
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	var body api.CreateUserJSONRequestBody
	if !bindJSON(c, &body) {
		return
	}
	if body.Role != api.CreateUserRequestRoleAdmin && body.Role != api.CreateUserRequestRoleUser {
		writeError(c, http.StatusBadRequest, store.ErrInvalidRole.Error())
		return
	}
	if body.Password == nil {
		writeError(c, http.StatusBadRequest, store.ErrInvalidPassword.Error())
		return
	}
	if !validAccountInput(c, body.Username, *body.Password) || !acquirePasswordSlot(c) {
		return
	}
	defer func() { <-loginSlots }()
	started := time.Now()
	user, err := s.Store.CreateUser(body.Username, *body.Password, string(body.Role))
	if errors.Is(err, store.ErrUsernameTaken) {
		writeError(c, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		writeError(c, http.StatusInternalServerError, "创建账号失败，请先刷新列表核对结果再重试")
		return
	}
	c.Status(http.StatusCreated)
	roleLabel := "普通用户"
	if user.Role == "admin" {
		roleLabel = "超级管理"
	}
	s.recordOperation(c, actor, started, "createUser", "创建"+roleLabel+"：「"+user.Username+"」", strconv.FormatInt(user.ID, 10), "success")
	c.JSON(http.StatusCreated, userSummary(user))
}

func (s *Server) ResetUserPassword(c *gin.Context, userID int64) {
	actor, ok := s.allowUserChange(c, userID)
	if !ok {
		return
	}
	var body api.ResetUserPasswordJSONRequestBody
	if !bindJSON(c, &body) {
		return
	}
	if body.Password == nil {
		writeError(c, http.StatusBadRequest, store.ErrInvalidPassword.Error())
		return
	}
	if err := store.ValidatePassword(*body.Password); err != nil {
		writeError(c, http.StatusBadRequest, err.Error())
		return
	}
	if !acquirePasswordSlot(c) {
		return
	}
	defer func() { <-loginSlots }()
	started := time.Now()
	username, err := s.Store.UserName(userID)
	if err == nil {
		err = s.Store.ResetUserPassword(actor.ID, userID, *body.Password)
	}
	s.userChangeResult(c, actor, started, userID, "resetUserPassword", "重置密码", username, err)
}

func (s *Server) ChangeOwnPassword(c *gin.Context) {
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	var body api.ChangeOwnPasswordJSONRequestBody
	if !bindJSON(c, &body) {
		return
	}
	if body.CurrentPassword == nil || *body.CurrentPassword == "" {
		writeError(c, http.StatusBadRequest, "请输入当前密码")
		return
	}
	if body.NewPassword == nil {
		writeError(c, http.StatusBadRequest, store.ErrInvalidPassword.Error())
		return
	}
	if err := store.ValidatePassword(*body.NewPassword); err != nil {
		writeError(c, http.StatusBadRequest, err.Error())
		return
	}
	if !utf8.ValidString(*body.CurrentPassword) || len(*body.CurrentPassword) > 512 {
		writeError(c, http.StatusBadRequest, store.ErrInvalidCurrentPassword.Error())
		return
	}
	if !acquirePasswordSlot(c) {
		return
	}
	defer func() { <-loginSlots }()
	started := time.Now()
	err := s.Store.ChangeOwnPassword(user.ID, *body.CurrentPassword, *body.NewPassword)
	if errors.Is(err, store.ErrInvalidCurrentPassword) || errors.Is(err, store.ErrPasswordUnchanged) || errors.Is(err, store.ErrPasswordChanged) {
		writeError(c, http.StatusBadRequest, err.Error())
		return
	}
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("更改本人密码失败", "userID", user.ID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "重置密码失败：无法保存新密码，请刷新页面核对后再试")
		return
	}
	setSessionCookieValue(c, "", -1, s.HTTPS)
	c.Status(http.StatusNoContent)
	s.recordOperation(c, user, started, "changeOwnPassword", "重置密码：「"+user.Username+"」", strconv.FormatInt(user.ID, 10), "success")
}

func (s *Server) RevokeOwnSessions(c *gin.Context) {
	if _, fromMCP := mcpPrincipal(c.Request.Context()); fromMCP {
		writeError(c, http.StatusForbidden, "撤销所有设备会话仅支持面板浏览器会话")
		return
	}
	if !s.sameOrigin(c) {
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	started := time.Now()
	if err := s.Store.RevokeOwnSessions(user.ID); err != nil {
		if s.Logger != nil {
			s.Logger.Error("撤销本人设备会话失败", "userID", user.ID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "撤销所有设备会话失败：无法更新会话状态，请刷新页面核对后再试")
		return
	}
	s.Instances.NotifyAccessChange()
	setSessionCookieValue(c, "", -1, s.HTTPS)
	c.Status(http.StatusNoContent)
	s.recordOperation(c, user, started, "revokeOwnSessions", "撤销所有设备会话：「"+user.Username+"」", strconv.FormatInt(user.ID, 10), "success")
}

func (s *Server) BanUser(c *gin.Context, userID int64) {
	actor, ok := s.allowUserChange(c, userID)
	if ok {
		started := time.Now()
		target, err := s.Store.UserAccount(userID)
		if err == nil {
			err = s.Store.BanUser(actor.ID, userID)
		}
		s.userChangeResult(c, actor, started, userID, "banUser", "封禁"+managementRoleLabel(target.Role), target.Username, err)
	}
}

func (s *Server) UnbanUser(c *gin.Context, userID int64) {
	actor, ok := s.allowUserChange(c, userID)
	if ok {
		started := time.Now()
		target, err := s.Store.UserAccount(userID)
		if err == nil {
			err = s.Store.UnbanUser(actor.ID, userID)
		}
		s.userChangeResult(c, actor, started, userID, "unbanUser", "解除"+managementRoleLabel(target.Role)+"封禁", target.Username, err)
	}
}

func (s *Server) allowUserChange(c *gin.Context, userID int64) (store.User, bool) {
	if !s.sameOrigin(c) {
		return store.User{}, false
	}
	actor, ok := s.admin(c)
	if !ok {
		return store.User{}, false
	}
	if userID < 1 {
		writeError(c, http.StatusBadRequest, "账号编号必须为正整数")
		return store.User{}, false
	}
	return actor, true
}

func (s *Server) userChangeResult(c *gin.Context, actor store.User, started time.Time, userID int64, operation, action, username string, err error) {
	if err != nil {
		if errors.Is(err, store.ErrUserNotFound) {
			writeError(c, http.StatusNotFound, err.Error())
		} else if errors.Is(err, store.ErrAdminRequired) || errors.Is(err, store.ErrPrimaryAdminProtected) || errors.Is(err, store.ErrCannotManageSelf) {
			writeError(c, http.StatusForbidden, err.Error())
		} else {
			writeError(c, http.StatusInternalServerError, action+"失败，请先核对账号和会话状态再重试")
		}
		return
	}
	s.Instances.NotifyAccessChange()
	c.Status(http.StatusNoContent)
	s.recordOperation(c, actor, started, operation, action+"：「"+username+"」", strconv.FormatInt(userID, 10), "success")
}

func userSummary(user store.UserSummary) api.UserSummary {
	return api.UserSummary{Id: user.ID, Username: user.Username, Role: api.UserSummaryRole(user.Role), CreatedAt: user.CreatedAt, Banned: user.Banned, PrimaryAdmin: user.PrimaryAdmin}
}

func managementRoleLabel(role string) string {
	switch role {
	case "admin":
		return "超级管理"
	case "user":
		return "普通用户"
	default:
		return "账号"
	}
}

func (s *Server) ListAPIKeys(c *gin.Context) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	keys, err := s.Store.ListAPIKeys(user.ID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "读取 API Key 列表失败，可重试")
		return
	}
	page := api.APIKeyPage{Items: make([]api.APIKeySummary, 0, len(keys))}
	for _, key := range keys {
		page.Items = append(page.Items, api.APIKeySummary{Id: key.ID, Name: key.Name, CreatedAt: key.CreatedAt, Revoked: key.Revoked})
	}
	c.JSON(http.StatusOK, page)
}
