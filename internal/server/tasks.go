package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/coder/websocket"
	"github.com/gin-gonic/gin"
)

const (
	tasksStreamProtocol = "gsm-tasks-v1"
	tasksSnapshotLimit  = 50
)

type taskStreamFrame struct {
	Type           string            `json:"type"`
	Items          []api.TaskSummary `json:"items,omitzero"`
	NextBefore     *int64            `json:"nextBefore,omitempty"`
	Task           *api.TaskSummary  `json:"task,omitempty"`
	TaskID         int64             `json:"taskId,omitempty"`
	RetainedFromID int64             `json:"retainedFromId,omitempty"`
	Code           string            `json:"code,omitempty"`
	Message        string            `json:"message,omitempty"`
}

func toAPITaskSummary(task store.Task, admin bool) api.TaskSummary {
	item := api.TaskSummary{
		Id: task.ID, OwnerId: task.OwnerID, Username: task.Username, Type: task.Type, Title: task.Title,
		Status: api.TaskStatus(task.Status), Progress: task.Progress, Message: task.Message, Error: task.Error,
		CreatedAt: task.CreatedAt, UpdatedAt: task.UpdatedAt,
	}
	item.StartedAt, item.FinishedAt = task.StartedAt, task.FinishedAt
	if admin && task.ReleaseSupported {
		item.ReleaseSupported = new(true)
	}
	if task.NodeUnresponsive {
		item.NodeUnresponsive = new(true)
	}
	return item
}

func (s *Server) ListTasks(c *gin.Context, params api.ListTasksParams) {
	user, ok := s.session(c)
	if !ok {
		return
	}

	scope := api.ListTasksParamsScopeMine
	if params.Scope != nil {
		scope = *params.Scope
	}
	if !scope.Valid() {
		writeError(c, http.StatusBadRequest, "任务查询范围无效，请使用 mine 或 all")
		return
	}

	ownerID := user.ID
	if scope == api.ListTasksParamsScopeAll {
		if user.Role != "admin" {
			writeError(c, http.StatusForbidden, "普通用户只能查询自己创建的任务")
			return
		}
		ownerID = 0
	}

	before, limit := int64(0), 50
	if params.Before != nil {
		before = *params.Before
	}
	if params.Limit != nil {
		limit = *params.Limit
	}
	if (params.Before != nil && before < 1) || limit < 1 || limit > 100 {
		writeError(c, http.StatusBadRequest, "任务游标必须为正整数，查询条数须为 1 到 100")
		return
	}

	tasks, err := s.Store.ListTasks(c.Request.Context(), ownerID, before, limit+1)
	if err != nil {
		if store.IsSQLiteBusy(err) {
			c.Header("Retry-After", "1")
			writeError(c, http.StatusServiceUnavailable, "面板任务数据库暂时繁忙，请稍后重试")
			return
		}
		if s.Logger != nil {
			s.Logger.Error("查询面板任务失败", "error", err)
		}
		writeError(c, http.StatusInternalServerError, "读取面板异步任务失败，可刷新重试")
		return
	}
	page := api.TaskPage{Items: make([]api.TaskSummary, 0, min(len(tasks), limit))}
	if len(tasks) > limit {
		tasks = tasks[:limit]
		nextBefore := tasks[limit-1].ID
		page.NextBefore = &nextBefore
	}
	for _, task := range tasks {
		page.Items = append(page.Items, toAPITaskSummary(task, user.Role == "admin"))
	}
	c.JSON(http.StatusOK, page)
}

func (s *Server) ReleaseTask(c *gin.Context, taskID int64) {
	actor, ok := s.admin(c)
	if !ok || !s.sameOrigin(c) {
		return
	}
	if taskID < 1 {
		writeError(c, http.StatusBadRequest, "任务编号须为正整数，请核对原编号")
		return
	}
	s.releaseTask(c, actor, taskID, "")
}

func (s *Server) ReleaseTaskOperation(c *gin.Context) {
	actor, ok := s.admin(c)
	if !ok || !s.sameOrigin(c) {
		return
	}
	var body api.ReleaseTaskOperationJSONRequestBody
	if !bindJSON(c, &body) {
		return
	}
	validID := func(id string) bool {
		return id != "" && len(id) <= 128 && strings.IndexFunc(id, func(r rune) bool { return r == ':' || unicode.IsSpace(r) || unicode.IsControl(r) }) == -1
	}
	if !body.Kind.Valid() || !validID(body.OperationId) || (body.Kind == "node-upgrade") != (body.NodeId != nil) || body.NodeId != nil && !validID(*body.NodeId) {
		writeError(c, http.StatusBadRequest, "请提供原业务类型、原操作编号；节点升级还必须提供原节点编号")
		return
	}
	key := string(body.Kind) + ":" + body.OperationId
	if body.NodeId != nil {
		key += ":" + *body.NodeId
	}
	s.releaseTask(c, actor, 0, key)
}

func (s *Server) releaseTask(c *gin.Context, actor store.User, taskID int64, key string) {
	started := time.Now()
	task, target, changed, err := s.Store.ReleaseTask(c.Request.Context(), taskID, key)
	label := "解除面板任务占用"
	if task.Title != "" {
		label += "：「" + task.Title + "」"
	}
	switch {
	case errors.Is(err, store.ErrTaskNotFound):
		writeError(c, http.StatusNotFound, "未找到原任务或活动占用，请核对原业务编号和状态")
	case errors.Is(err, store.ErrTaskReleaseUnsupported):
		writeError(c, http.StatusConflict, "这条任务没有可解除的面板业务占用，请核对原业务状态")
	case err != nil:
		if s.Logger != nil {
			s.Logger.Error("保存面板任务解除结果失败", "taskId", taskID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "保存解除占用结果失败，可用原编号刷新或重试")
		if target == "" {
			target = strconv.FormatInt(taskID, 10)
		}
		s.recordOperation(c, actor, started, "releaseTask", label, target, "failure")
	default:
		if changed && s.Instances != nil {
			s.Instances.NotifyAccessChange()
		}
		if taskID == 0 {
			c.Status(http.StatusNoContent)
		} else {
			c.JSON(http.StatusOK, toAPITaskSummary(task, true))
		}
		if changed {
			s.recordOperation(c, actor, started, "releaseTask", label, target, "success")
		}
	}
}

func (s *Server) ForceCancelTask(c *gin.Context, taskID int64) {
	started := time.Now()
	actor, ok := s.session(c)
	if !ok || !s.sameOrigin(c) {
		return
	}
	if taskID < 1 {
		writeError(c, http.StatusBadRequest, "任务编号须为正整数，请核对后重试")
		return
	}
	var body api.ForceCancelTaskJSONRequestBody
	if !bindJSON(c, &body) {
		return
	}
	if !body.ConfirmedBug {
		writeError(c, http.StatusBadRequest, "强制取消仅用于已确认由 Bug 引起的问题，请明确确认后重试")
		return
	}
	task, err := s.Store.RemoveTask(c.Request.Context(), actor, taskID)
	targetID := strconv.FormatInt(taskID, 10)
	switch {
	case errors.Is(err, store.ErrTaskNotFound):
		writeError(c, http.StatusNotFound, "任务不存在、已移除或无权操作，请刷新任务列表核对原编号")
	case err != nil:
		if s.Logger != nil {
			s.Logger.Error("移除面板任务记录失败", "taskId", taskID, "error", err)
		}
		writeError(c, http.StatusInternalServerError, "写入面板任务移除记录失败，请刷新核对原任务状态后重试")
		s.recordOperation(c, actor, started, "forceCancelTask", "强制取消面板任务", targetID, "failure")
	default:
		c.Status(http.StatusNoContent)
		s.recordOperation(c, actor, started, "forceCancelTask", "强制取消面板任务：「"+task.Title+"」", targetID, "success")
	}
}

func (s *Server) StreamTasks(c *gin.Context, params api.StreamTasksParams) {
	c.Header("Cache-Control", "no-store")
	if !s.sameOrigin(c) {
		return
	}
	if len(c.Request.Header.Values("Origin")) != 1 {
		writeError(c, http.StatusForbidden, "实时流必须来自当前面板页面，请刷新后重试")
		return
	}
	user, ok := s.session(c)
	if !ok {
		return
	}
	scope := api.StreamTasksParamsScopeMine
	if params.Scope != nil {
		scope = *params.Scope
	}
	if !scope.Valid() {
		writeError(c, http.StatusBadRequest, "任务订阅范围无效，请使用 mine 或 all")
		return
	}
	ownerID := user.ID
	if scope == api.StreamTasksParamsScopeAll {
		if user.Role != "admin" {
			writeError(c, http.StatusForbidden, "普通用户只能订阅自己创建的任务")
			return
		}
		ownerID = 0
	}
	if c.Request.ProtoMajor != 1 || !strings.EqualFold(c.GetHeader("Upgrade"), "websocket") {
		writeError(c, http.StatusUpgradeRequired, "实时流需要 WebSocket 升级，请从面板页面重试")
		return
	}
	if !instanceSocketProtocol(c.Request.Header, tasksStreamProtocol) {
		writeError(c, http.StatusBadRequest, "实时流子协议不匹配，请刷新面板页面后重试")
		return
	}

	token, _ := c.Cookie(sessionCookie)
	updates, unsubscribe := s.Store.SubscribeTasks()
	defer unsubscribe()

	initial, err := s.Store.ListTasks(c.Request.Context(), ownerID, 0, tasksSnapshotLimit+1)
	if err != nil {
		if store.IsSQLiteBusy(err) {
			c.Header("Retry-After", "1")
			writeError(c, http.StatusServiceUnavailable, "面板任务快照暂时无法读取，请稍后重试")
			return
		}
		if s.Logger != nil {
			s.Logger.Error("读取异步任务实时快照失败", "error", err)
		}
		writeError(c, http.StatusInternalServerError, "读取异步任务快照失败，可稍后重试")
		return
	}

	ws, err := s.acceptBrowserSocket(c, tasksStreamProtocol)
	if err != nil {
		return
	}
	ws.SetReadLimit(4096)
	ctx, cancel := context.WithCancelCause(c.Request.Context())
	defer func() {
		cancel(nil)
		_ = ws.CloseNow()
	}()

	writeFrame := func(frame taskStreamFrame) error {
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return writeInstanceSocket(ctx, ws, payload)
	}

	snapshot := taskStreamFrame{
		Type:  "snapshot",
		Items: make([]api.TaskSummary, 0, min(len(initial), tasksSnapshotLimit)),
	}
	if len(initial) > tasksSnapshotLimit {
		initial = initial[:tasksSnapshotLimit]
		nextBefore := initial[tasksSnapshotLimit-1].ID
		snapshot.NextBefore = &nextBefore
	}
	for _, task := range initial {
		snapshot.Items = append(snapshot.Items, toAPITaskSummary(task, user.Role == "admin"))
	}
	if err := writeFrame(snapshot); err != nil {
		return
	}

	go func() {
		for ctx.Err() == nil {
			if _, _, readErr := ws.Read(context.WithoutCancel(ctx)); readErr != nil {
				cancel(errInstanceSocketGone)
				return
			}
		}
	}()
	go pingInstanceSocket(ctx, cancel, ws)

	sessionTicker := time.NewTicker(5 * time.Second)
	defer sessionTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case task, open := <-updates:
			if !open {
				return
			}
			if ownerID != 0 && task.OwnerID != ownerID {
				continue
			}
			frame := taskStreamFrame{Type: "removed", TaskID: task.ID}
			if !task.Removed {
				summary := toAPITaskSummary(task, user.Role == "admin")
				frame = taskStreamFrame{Type: "task", Task: &summary, RetainedFromID: task.RetainedFromID}
			}
			if err := writeFrame(frame); err != nil {
				return
			}
		case <-sessionTicker.C:
			current, sessionErr := s.Store.SessionContext(ctx, token)
			if ctx.Err() != nil {
				return
			}
			if sessionErr != nil && !errors.Is(sessionErr, store.ErrSessionNotFound) {
				if !errors.Is(sessionErr, store.ErrSessionUnavailable) {
					s.logSessionReadError("重新核对任务实时流会话失败", sessionErr)
				}
				_ = writeFrame(taskStreamFrame{Type: "error", Code: "sessionUnavailable", Message: "面板暂时无法核对会话，将重连并读取最新任务"})
				_ = ws.Close(websocket.StatusTryAgainLater, "sessionUnavailable")
				return
			}
			if sessionErr != nil || current.ID != user.ID || current.Role != user.Role {
				_ = writeFrame(taskStreamFrame{
					Type:    "error",
					Code:    "sessionExpired",
					Message: "实时流已关闭：会话已失效或权限已变化，请重新登录",
				})
				_ = ws.Close(websocket.StatusPolicyViolation, "sessionExpired")
				return
			}
		}
	}
}
