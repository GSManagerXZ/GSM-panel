package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	openapi_types "github.com/oapi-codegen/runtime/types"
)

func (s *Server) instanceActor(c *gin.Context, adminOnly, requireOrigin bool) (instances.Actor, bool) {
	c.Header("Cache-Control", "no-store")
	if requireOrigin && !s.sameOrigin(c) {
		return instances.Actor{}, false
	}
	auth := s.session
	if adminOnly {
		auth = s.admin
	}
	u, ok := auth(c)
	if !ok {
		return instances.Actor{}, false
	}
	if s.Instances == nil {
		writeError(c, http.StatusServiceUnavailable, "实例服务不可用，请稍后重试")
		return instances.Actor{}, false
	}
	var sessionID string
	var err error
	local, fromAssistant := c.Request.Context().Value(assistantMCPContextKey{}).(assistantMCPContext)
	if fromAssistant {
		sessionID = local.binding.Owner.SessionID
	} else if _, ok := mcpPrincipal(c.Request.Context()); ok {
		sessionID, err = s.Store.InstanceAPIKeyID(c.Request.Context(), bearerKey(c.GetHeader("Authorization")), u.ID)
	} else {
		token, _ := c.Cookie(sessionCookie)
		sessionID, err = s.Store.InstanceSessionID(c.Request.Context(), token, u.ID)
	}
	if err != nil {
		s.instanceError(c, err)
		return instances.Actor{}, false
	}
	return instances.Actor{User: u, SessionID: sessionID, IP: c.ClientIP(), Recheck: s.recheckActor(c, u), ViaMCP: fromAssistant}, true
}

func (s *Server) instanceError(c *gin.Context, err error) {
	status := http.StatusInternalServerError
	message := "实例操作未取得可用结果；请先查询原操作或实例状态，不要重复提交"
	var conflict *gamepresets.VersionConflict
	var backupConflict *store.GamePresetBackupConflict
	switch {
	case errors.As(err, &conflict):
		c.AbortWithStatusJSON(http.StatusConflict, gin.H{"error": conflict.Error(), "currentVersion": conflict.CurrentVersion})
		return
	case errors.As(err, &backupConflict):
		c.AbortWithStatusJSON(http.StatusConflict, gin.H{"error": backupConflict.Error(), "currentVersion": backupConflict.CurrentVersion, "blockingInstanceId": backupConflict.InstanceID})
		return
	case errors.Is(err, gamepresets.ErrInvalid):
		status, message = http.StatusBadRequest, err.Error()
	case errors.Is(err, gamepresets.ErrNotFound):
		status, message = http.StatusNotFound, err.Error()
	case errors.Is(err, gamepresets.ErrArchived), errors.Is(err, gamepresets.ErrConflict), errors.Is(err, store.ErrGamePresetConflict):
		status, message = http.StatusConflict, err.Error()
	case errors.Is(err, store.ErrSessionNotFound):
		setSessionCookieValue(c, "", -1, s.HTTPS)
		status, message = http.StatusUnauthorized, "会话无效或已过期，请重新登录"
	case errors.Is(err, store.ErrSessionUnavailable):
		writeSessionUnavailable(c)
		return
	case errors.Is(err, instances.ErrInvalid), errors.Is(err, nodes.ErrInvalid):
		status, message = http.StatusBadRequest, err.Error()
	case errors.Is(err, instances.ErrForbidden):
		status, message = http.StatusForbidden, err.Error()
	case errors.Is(err, instances.ErrNotFound), errors.Is(err, store.ErrNodeNotFound), errors.Is(err, nodes.ErrPluginNotFound), errors.Is(err, store.ErrInstanceScheduleNotFound):
		status, message = http.StatusNotFound, err.Error()
	case errors.Is(err, store.ErrInstanceScheduleAuthorization):
		status, message = http.StatusForbidden, err.Error()
	case errors.Is(err, instances.ErrCloneConnectivity), errors.Is(err, instances.ErrConflict), errors.Is(err, store.ErrNodeMaintenance), errors.Is(err, nodes.ErrIdentity), errors.Is(err, nodes.ErrStale),
		errors.Is(err, store.ErrInstanceScheduleConflict), errors.Is(err, store.ErrInstanceScheduleRequest), errors.Is(err, store.ErrInstanceScheduleName), errors.Is(err, store.ErrInstanceScheduleLimit):
		status, message = http.StatusConflict, err.Error()
	case errors.Is(err, nodes.ErrUnverified):
		status, message = http.StatusBadGateway, "节点结果无法核实；请先查询原操作或实例状态"
	case errors.Is(err, nodes.ErrOffline):
		status, message = http.StatusServiceUnavailable, "节点当前失联；恢复连接后先核对原操作或实例状态"
	}
	writeError(c, status, message)
}

func (s *Server) instanceResponse(c *gin.Context, status int, out any, err error) {
	if err != nil {
		s.instanceError(c, err)
		return
	}
	c.JSON(status, out)
}

func (s *Server) ListInstances(c *gin.Context, params api.ListInstancesParams) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	q := instances.ListQuery{
		Page:     instances.DefaultListPage,
		PageSize: instances.DefaultListPageSize,
	}
	if params.Page != nil {
		if *params.Page < 1 {
			writeError(c, http.StatusBadRequest, "页码必须为大于等于 1 的整数")
			return
		}
		q.Page = *params.Page
	}
	if params.PageSize != nil {
		if *params.PageSize < 1 || *params.PageSize > instances.MaxListPageSize {
			writeError(c, http.StatusBadRequest, "每页数量须为 1 到 100 的整数")
			return
		}
		q.PageSize = *params.PageSize
	}
	if params.Query != nil {
		q.Query = *params.Query
	}
	// 状态与节点筛选值的取值范围和长度由实例服务统一校验，非法值返回 400。
	if params.Status != nil {
		q.Status = string(*params.Status)
	}
	if params.NodeId != nil {
		q.NodeID = *params.NodeId
	}
	out, err := s.Instances.List(c.Request.Context(), a, q)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstance(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	if _, fromAssistant := c.Request.Context().Value(assistantMCPContextKey{}).(assistantMCPContext); fromAssistant {
		out, err := s.Instances.AssistantDetail(c.Request.Context(), a, id)
		s.instanceResponse(c, http.StatusOK, out, err)
		return
	}
	out, err := s.Instances.Detail(c.Request.Context(), a, id)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) CreateInstance(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.CreateInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.Create(ctx, a, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) CloneInstance(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.CloneInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.Clone(ctx, a, id, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) CheckInstanceCloneConnectivity(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.CloneConnectivityInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.CheckCloneConnectivity(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) CancelInstanceOperation(c *gin.Context, op string) {
	a, ok := s.instanceActor(c, true, true)
	if !ok {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CancelCloneOperation(ctx, a, op)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) EditInstance(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.EditInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.Edit(ctx, a, id, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) SetInstanceStorageQuota(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.SetStorageQuotaInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.SetStorageQuota(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) SetInstanceAssignment(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.AssignmentInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.MemberIDs == nil {
		writeError(c, http.StatusBadRequest, "请提供成员列表；仅管理员可用时请发送空数组")
		return
	}
	out, err := s.Instances.Assign(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceLogs(c *gin.Context, id string, params api.GetInstanceLogsParams) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	var runID, afterSeq string
	if params.RunId != nil {
		runID = *params.RunId
	}
	if params.AfterSeq != nil {
		afterSeq = *params.AfterSeq
	}
	out, err := s.Instances.GetLogs(c.Request.Context(), a, id, runID, afterSeq)
	if errors.Is(err, instances.ErrLogsUnavailable) {
		writeError(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceTerminalOutput(c *gin.Context, id string, params api.GetInstanceTerminalOutputParams) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	var runID, after string
	if params.RunId != nil {
		runID = params.RunId.String()
	}
	if params.AfterSeq != nil {
		after = *params.AfterSeq
	}
	q := c.Request.URL.Query()
	if len(q["afterSeq"]) > 1 || len(q["runId"]) > 1 || q.Has("afterSeq") && after == "" || q.Has("runId") && runID == "" {
		writeError(c, http.StatusBadRequest, "运行代次或终端游标无效")
		return
	}
	var waitMs int
	if values, present := q["waitMs"]; present {
		if len(values) != 1 || values[0] == "" || params.WaitMs == nil || *params.WaitMs < 100 || *params.WaitMs > 4000 {
			writeError(c, http.StatusBadRequest, "waitMs 须为 100 到 4000 的整数")
			return
		}
		waitMs = *params.WaitMs
	}
	out, err := s.Instances.GetTerminalOutput(c.Request.Context(), a, id, runID, after, waitMs)
	s.instanceResponse(c, http.StatusOK, out, err)
}

// JSON 默认会把无效 UTF-8 替换为 U+FFFD。控制台输入须原样发送，显式 null 也不能当作省略代次。
type consoleField struct{ value *string }

func (f *consoleField) UnmarshalJSON(raw []byte) error {
	if !utf8.Valid(raw) || len(raw) == 0 || raw[0] != '"' {
		return instances.ErrInvalid
	}
	// 普通转义消耗两个字节，避免把字面量 \\u 当作 Unicode 转义。
	for i := 1; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if i >= len(raw) || raw[i] != 'u' {
			continue
		}
		unit, ok := consoleUnicodeEscape(raw[i-1:])
		if !ok || unit >= 0xdc00 && unit <= 0xdfff {
			return instances.ErrInvalid
		}
		i += 4
		if unit >= 0xd800 && unit <= 0xdbff {
			low, ok := consoleUnicodeEscape(raw[i+1:])
			if !ok || low < 0xdc00 || low > 0xdfff {
				return instances.ErrInvalid
			}
			i += 6
		}
	}
	return json.Unmarshal(raw, &f.value)
}

func consoleUnicodeEscape(raw []byte) (uint64, bool) {
	if len(raw) < 6 || raw[0] != '\\' || raw[1] != 'u' {
		return 0, false
	}
	unit, err := strconv.ParseUint(string(raw[2:6]), 16, 16)
	return unit, err == nil
}

func (s *Server) SendInstanceConsoleCommand(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var body struct {
		Text      consoleField `json:"text"`
		RunID     consoleField `json:"runId"`
		RequestID consoleField `json:"requestId"`
	}
	if !ok || !bindJSONLimit(c, &body, 32<<10, "控制台命令请求超过 32 KiB") {
		return
	}
	if body.Text.value == nil {
		writeError(c, http.StatusBadRequest, "须提供控制台命令 text")
		return
	}
	in := instances.ConsoleInput{Text: *body.Text.value, RunID: body.RunID.value, RequestID: body.RequestID.value}
	out, err := s.Instances.SendConsoleCommand(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceEvents(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.GetEvents(c.Request.Context(), a, id)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) SaveInstanceEvents(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.EventsInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.SaveEvents(c.Request.Context(), a, id, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) ListInstanceSchedules(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.ListSchedules(c.Request.Context(), a, string(id))
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) CreateInstanceSchedule(c *gin.Context, id api.InstancePath) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.CreateScheduleInput
	if !ok || !bindJSONLimit(c, &in, 256<<10, "定时任务 JSON 正文超过 256 KiB，请减少动作参数后重试") {
		return
	}
	out, err := s.Instances.CreateSchedule(c.Request.Context(), a, string(id), in)
	s.instanceResponse(c, http.StatusCreated, out, err)
}

func (s *Server) GetInstanceSchedule(c *gin.Context, id api.InstancePath, scheduleID openapi_types.UUID) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.GetSchedule(c.Request.Context(), a, string(id), scheduleID.String())
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) UpdateInstanceSchedule(c *gin.Context, id api.InstancePath, scheduleID openapi_types.UUID) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.UpdateScheduleInput
	if !ok || !bindJSONLimit(c, &in, 256<<10, "定时任务 JSON 正文超过 256 KiB，请减少动作参数后重试") {
		return
	}
	out, err := s.Instances.UpdateSchedule(c.Request.Context(), a, string(id), scheduleID.String(), in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) DeleteInstanceSchedule(c *gin.Context, id api.InstancePath, scheduleID openapi_types.UUID) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.DeleteScheduleInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if err := s.Instances.DeleteSchedule(c.Request.Context(), a, string(id), scheduleID.String(), in); err != nil {
		s.instanceError(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (s *Server) ListInstanceScheduleRuns(c *gin.Context, id api.InstancePath, scheduleID openapi_types.UUID) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.ScheduleRuns(c.Request.Context(), a, string(id), scheduleID.String())
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) ActOnInstancePower(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var in api.InstancePowerInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if local, fromAssistant := c.Request.Context().Value(assistantMCPContextKey{}).(assistantMCPContext); fromAssistant {
		p := local.power
		if p == nil || p.InstanceID != id || p.Action != string(in.Action) {
			writeError(c, http.StatusForbidden, "未取得此目标和动作的人工确认，未提交电源操作")
			return
		}
		out, err := s.Instances.PowerConfirmed(c.Request.Context(), a, id, p.Action, instances.PowerTarget{NodeID: p.NodeID, Version: p.Version, Revision: p.Revision, RunID: p.RunID})
		s.instanceResponse(c, http.StatusAccepted, out, err)
		return
	}
	out, err := s.Instances.Power(c.Request.Context(), a, id, string(in.Action))
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) ActOnInstancePowerBatch(c *gin.Context) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.PowerBatchInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.BatchPower(c.Request.Context(), a, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) GetInstancePowerBatch(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.InstancePowerBatch(c.Request.Context(), a, id)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) PreviewInstanceDeletion(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in struct {
		Thorough *bool `json:"thorough"`
	}
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.Thorough == nil {
		writeError(c, http.StatusBadRequest, "请明确指定是否彻底删除，再预览删除范围")
		return
	}
	out, err := s.Instances.PreviewDelete(c.Request.Context(), a, id, *in.Thorough)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) DeleteInstance(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in api.InstanceDeleteInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.Delete(c.Request.Context(), a, id, in.Token)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) PreviewInstanceDeletionBatch(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.DeleteBatchPreviewInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.PreviewDeleteBatch(c.Request.Context(), a, in)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) DeleteInstanceBatch(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in instances.DeleteBatchInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.DeleteInstanceBatch(c.Request.Context(), a, in)
	s.instanceResponse(c, http.StatusAccepted, out, err)
}

func (s *Server) GetInstanceDeleteBatch(c *gin.Context, requestId string) {
	a, ok := s.instanceActor(c, true, false)
	if !ok {
		return
	}
	out, err := s.Instances.InstanceDeleteBatch(c.Request.Context(), a, requestId)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetInstanceOperation(c *gin.Context, op string) {
	a, ok := s.instanceActor(c, false, false)
	if !ok {
		return
	}
	out, err := s.Instances.Operation(c.Request.Context(), a, op)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) ReconcileInstanceEdit(c *gin.Context, op openapi_types.UUID) {
	a, ok := s.instanceActor(c, true, true)
	if !ok {
		return
	}
	out, err := s.Instances.ReconcileEdit(c.Request.Context(), a, op.String())
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) GetNodeInstanceOptions(c *gin.Context, nodeID api.NodePath) {
	a, ok := s.instanceActor(c, true, false)
	if !ok {
		return
	}
	out, err := s.Instances.Options(c.Request.Context(), a, nodeID)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) SetNodeInstanceOptions(c *gin.Context, nodeID api.NodePath) {
	a, ok := s.instanceActor(c, true, true)
	var in struct {
		BasePath *string `json:"basePath"`
	}
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.BasePath == nil {
		writeError(c, http.StatusBadRequest, "请提供目录建议起点 basePath")
		return
	}
	out, err := s.Instances.SetBase(c.Request.Context(), a, nodeID, *in.BasePath)
	s.instanceResponse(c, http.StatusOK, out, err)
}

func (s *Server) ListNodeInstanceDirectories(c *gin.Context, nodeID api.NodePath, params api.ListNodeInstanceDirectoriesParams) {
	a, ok := s.instanceActor(c, true, false)
	if !ok {
		return
	}
	var path, cursor string
	if params.Path != nil {
		path = *params.Path
	}
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	out, err := s.Instances.Directories(c.Request.Context(), a, nodeID, path, cursor)
	s.instanceResponse(c, http.StatusOK, out, err)
}
