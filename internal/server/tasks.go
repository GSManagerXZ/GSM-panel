package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/gin-gonic/gin"
)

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
		item := api.TaskSummary{
			Id: task.ID, OwnerId: task.OwnerID, Username: task.Username, Type: task.Type, Title: task.Title,
			Status: api.TaskStatus(task.Status), Progress: task.Progress, Message: task.Message, Error: task.Error,
			CreatedAt: task.CreatedAt, UpdatedAt: task.UpdatedAt,
		}
		item.StartedAt, item.FinishedAt = task.StartedAt, task.FinishedAt
		page.Items = append(page.Items, item)
	}
	c.JSON(http.StatusOK, page)
}
