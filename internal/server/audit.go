package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

type auditContextKey struct{}

type requestAudit struct {
	actor    store.User
	targetID string

	mcpMu        sync.Mutex
	mcpOperation string
	mcpFailed    bool
}

func SetAuditActor(ctx context.Context, actor store.User) {
	if info, ok := ctx.Value(auditContextKey{}).(*requestAudit); ok {
		info.actor = actor
	}
}

func setAuditTarget(c *gin.Context, id string) {
	if info, ok := c.Request.Context().Value(auditContextKey{}).(*requestAudit); ok {
		info.targetID = id
	}
}

func SetAuditMCPTool(ctx context.Context, operation string, failed bool) {
	if info, ok := ctx.Value(auditContextKey{}).(*requestAudit); ok {
		info.mcpMu.Lock()
		defer info.mcpMu.Unlock()
		info.mcpOperation, info.mcpFailed = operation, failed
	}
}

func (s *Server) AuditRequests() (gin.HandlerFunc, error) {
	spec, err := api.GetSpec()
	if err != nil {
		return nil, err
	}
	type operationKey struct{ method, route string }
	type operationInfo struct{ id, route string }
	operations := make(map[operationKey]operationInfo)
	toGin := strings.NewReplacer("{", ":", "}", "")
	for route, item := range spec.Paths.Map() {
		switch route {
		case "/api/v1/health", "/api/v1/audit", "/api/v1/audit/{auditID}":
			continue
		}
		for method, op := range item.Operations() {
			if op.OperationID == "" {
				continue
			}
			// 嵌入契约的生成器将 operationId 的首字母转为大写。
			id := strings.ToLower(op.OperationID[:1]) + op.OperationID[1:]
			operations[operationKey{method, toGin.Replace(route)}] = operationInfo{id, route}
		}
	}
	return func(c *gin.Context) {
		method, route := c.Request.Method, c.FullPath()
		op, known := operations[operationKey{method, route}]
		transport := "rest"
		if route == "/mcp" {
			op, known, transport = operationInfo{"mcp", route}, true, "mcp"
		}
		if !known {
			c.Next()
			return
		}
		started := time.Now()
		ip := c.ClientIP()
		info := &requestAudit{}
		c.Request = c.Request.WithContext(context.WithValue(c.Request.Context(), auditContextKey{}, info))
		c.Next()

		entry := audit.Entry{
			OccurredAt: started.UTC(), UserID: info.actor.ID, Username: info.actor.Username, RequesterIP: ip,
			Operation: op.id, Transport: transport, Method: method, Route: op.route,
			Status: c.Writer.Status(), DurationMS: time.Since(started).Milliseconds(), Outcome: "success", TargetID: info.targetID,
		}
		info.mcpMu.Lock()
		if info.mcpOperation != "" {
			entry.Operation = info.mcpOperation
		}
		if info.mcpFailed || entry.Status >= http.StatusBadRequest {
			entry.Outcome = "failure"
		}
		info.mcpMu.Unlock()
		if entry.Status == http.StatusOK && !c.Writer.Written() && c.Request.Context().Err() != nil {
			entry.Status, entry.Outcome = 0, "cancelled"
		}
		if entry.Status >= http.StatusInternalServerError {
			s.Logger.Error("面板请求未完成", "operation", entry.Operation, "status", entry.Status)
		}
		// 即使客户端断开，也要尽力保留已经执行的操作。
		ctx, cancel := context.WithTimeout(context.WithoutCancel(c.Request.Context()), 2*time.Second)
		defer cancel()
		if err := s.Audit.Record(ctx, entry); err != nil {
			s.Logger.Error("保存操作审计失败", "operation", entry.Operation, "status", entry.Status, "error", err)
		}
	}, nil
}

func (s *Server) ListAudit(c *gin.Context, params api.ListAuditParams) {
	user, ok := s.session(c)
	if !ok {
		return
	}
	var userID, before int64
	limit := 50
	if params.Limit != nil {
		limit = *params.Limit
	}
	if limit < 1 || limit > 100 || params.Before != nil && *params.Before < 1 || params.UserId != nil && *params.UserId < 1 {
		writeError(c, http.StatusBadRequest, "用户编号和游标必须为正整数，查询条数须为 1 到 100")
		return
	}
	if params.Before != nil {
		before = *params.Before
	}
	if params.UserId != nil {
		userID = *params.UserId
	}
	if user.Role != "admin" {
		if userID != 0 && userID != user.ID {
			writeError(c, http.StatusForbidden, "只能查询自己的操作审计")
			return
		}
		userID = user.ID
	}
	entries, err := s.Audit.List(c.Request.Context(), userID, before, limit+1)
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
	if auditID < 1 {
		writeError(c, http.StatusBadRequest, "审计编号必须为正整数")
		return
	}
	var userID int64
	if user.Role != "admin" {
		userID = user.ID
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
	detail := api.AuditDetail{Request: auditSummary(entry), Transport: entry.Transport, Method: entry.Method,
		Route: entry.Route, Status: entry.Status, DurationMs: entry.DurationMS}
	if entry.TargetID != "" {
		detail.TargetId = &entry.TargetID
	}
	c.JSON(http.StatusOK, detail)
}

func auditSummary(entry audit.Entry) api.AuditSummary {
	result := api.AuditSummary{Id: entry.ID, OccurredAt: entry.OccurredAt, RequesterIp: entry.RequesterIP,
		Operation: entry.Operation, Outcome: entry.Outcome}
	if entry.UserID != 0 {
		result.UserId, result.Username = &entry.UserID, &entry.Username
	}
	return result
}
