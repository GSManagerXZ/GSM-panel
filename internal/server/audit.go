package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

// recordOperation 只由业务节点主动调用，HTTP 字段仅用于诊断已记录的事件。
func (s *Server) recordOperation(c *gin.Context, actor store.User, started time.Time, code, label, targetID, outcome string) {
	if s.Audit == nil {
		return
	}
	status := c.Writer.Status()
	if outcome == "cancelled" && !c.Writer.Written() {
		status = 0
	}
	route := strings.NewReplacer(":keyID", "{keyID}", ":userID", "{userID}", ":date", "{date}", ":taskId", "{taskId}").Replace(c.FullPath())
	transport := "rest"
	if _, ok := mcpPrincipal(c.Request.Context()); ok {
		transport = "mcp"
	}
	entry := audit.Entry{
		OccurredAt: started.UTC(), UserID: actor.ID, Username: actor.Username, RequesterIP: c.ClientIP(),
		Operation: code, OperationLabel: label, TargetID: targetID, Outcome: outcome,
		Transport: transport, Method: c.Request.Method, Route: route, Status: status, DurationMS: time.Since(started).Milliseconds(),
	}
	// 即使客户端断开，也要尽力保留已经执行的操作。
	ctx, cancel := context.WithTimeout(context.WithoutCancel(c.Request.Context()), 2*time.Second)
	defer cancel()
	if err := s.Audit.Record(ctx, entry); err != nil {
		s.Logger.Error("保存操作审计失败", "operation", code, "error", err)
	}
}

func (s *Server) ListAudit(c *gin.Context, params api.ListAuditParams) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	filter, ok := auditFilter(c, params.UserId, params.From, params.To)
	if !ok {
		return
	}
	if user.Role != "admin" {
		if filter.UserID != 0 && filter.UserID != user.ID {
			writeError(c, http.StatusForbidden, "只能查询自己的操作审计")
			return
		}
		filter.UserID = user.ID
	}
	s.listAudit(c, filter, params.Before, params.Limit)
}

func auditFilter(c *gin.Context, userID *int64, from, to *time.Time) (audit.Filter, bool) {
	filter := audit.Filter{From: from, To: to}
	if userID != nil {
		if *userID < 1 {
			writeError(c, http.StatusBadRequest, "用户编号必须为正整数")
			return filter, false
		}
		filter.UserID = *userID
	}
	if !filter.Valid() {
		writeError(c, http.StatusBadRequest, "审计时间超出可存储范围，或起始时间未早于结束时间，请调整后重试")
		return filter, false
	}
	return filter, true
}

func (s *Server) ListMyAudit(c *gin.Context, params api.ListMyAuditParams) {
	user, ok := s.session(c)
	if ok {
		s.listAudit(c, audit.Filter{UserID: user.ID}, params.Before, params.Limit)
	}
}

func (s *Server) listAudit(c *gin.Context, filter audit.Filter, cursor *int64, pageSize *int) {
	limit := 50
	if pageSize != nil {
		limit = *pageSize
	}
	if limit < 1 || limit > 100 || cursor != nil && *cursor < 1 {
		writeError(c, http.StatusBadRequest, "游标必须为正整数，查询条数须为 1 到 100")
		return
	}
	var before int64
	if cursor != nil {
		before = *cursor
	}
	entries, err := s.Audit.ListFiltered(c.Request.Context(), filter, before, limit+1)
	if err != nil {
		s.Logger.Error("查询操作审计列表失败", "error", err)
		writeError(c, http.StatusInternalServerError, "读取操作审计失败，可重试")
		return
	}
	page := api.AuditPage{Items: make([]api.AuditSummary, 0, min(len(entries), limit))}
	if len(entries) > limit {
		entries = entries[:limit]
		page.NextBefore = &entries[limit-1].ID
	}
	for _, entry := range entries {
		page.Items = append(page.Items, auditSummary(entry))
	}
	c.JSON(http.StatusOK, page)
}

func (s *Server) GetAudit(c *gin.Context, auditID int64) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	var userID int64
	if user.Role != "admin" {
		userID = user.ID
	}
	s.getAudit(c, auditID, userID)
}

func (s *Server) GetMyAudit(c *gin.Context, auditID int64) {
	user, ok := s.session(c)
	if ok {
		s.getAudit(c, auditID, user.ID)
	}
}

func (s *Server) getAudit(c *gin.Context, auditID, userID int64) {
	if auditID < 1 {
		writeError(c, http.StatusBadRequest, "审计编号必须为正整数")
		return
	}
	entry, err := s.Audit.Get(c.Request.Context(), auditID, userID)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(c, http.StatusNotFound, "该审计记录不存在或已过期")
		return
	}
	if err != nil {
		s.Logger.Error("查询操作审计详情失败", "error", err)
		writeError(c, http.StatusInternalServerError, "读取操作审计详情失败，可重试")
		return
	}
	c.JSON(http.StatusOK, auditDetail(entry))
}

func auditDetail(entry audit.Entry) api.AuditDetail {
	detail := api.AuditDetail{Request: auditSummary(entry), Transport: entry.Transport, Method: entry.Method,
		Route: entry.Route, Status: entry.Status, DurationMs: entry.DurationMS}
	if entry.TargetID != "" {
		detail.TargetId = &entry.TargetID
	}
	return detail
}

func auditSummary(entry audit.Entry) api.AuditSummary {
	result := api.AuditSummary{Id: entry.ID, OccurredAt: entry.OccurredAt, RequesterIp: entry.RequesterIP,
		Operation: entry.OperationLabel, OperationCode: entry.Operation, Outcome: entry.Outcome}
	if entry.UserID != 0 {
		result.UserId, result.Username = &entry.UserID, &entry.Username
	}
	return result
}
