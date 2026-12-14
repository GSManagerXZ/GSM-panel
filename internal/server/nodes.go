package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

func (s *Server) nodeAdmin(c *gin.Context, write bool) (store.User, bool) {
	c.Header("Cache-Control", "no-store")
	if write && !sameOrigin(c, s.HTTPS) {
		return store.User{}, false
	}
	u, ok := s.admin(c)
	if !ok {
		return u, false
	}
	if s.Nodes == nil {
		writeError(c, http.StatusServiceUnavailable, "节点管理服务不可用，请稍后重试")
		return u, false
	}
	return u, true
}

func (s *Server) nodeAuthorization(c *gin.Context, actor store.User) func() error {
	return s.recheckActor(c, actor)
}

func (s *Server) nodeError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, store.ErrSessionNotFound):
		writeError(c, 401, "会话已失效，操作未提交；请重新登录")
	case errors.Is(err, nodes.ErrInvalid):
		writeError(c, 400, err.Error())
	case errors.Is(err, store.ErrNodeNotFound), errors.Is(err, nodes.ErrPluginNotFound):
		writeError(c, 404, err.Error())
	case errors.Is(err, store.ErrNodeMaintenance), errors.Is(err, store.ErrNodeExists), errors.Is(err, nodes.ErrIdentity), errors.Is(err, nodes.ErrStale), errors.Is(err, nodes.ErrPluginInstallEntry):
		writeError(c, 409, err.Error())
	case errors.Is(err, nodes.ErrPluginOfflineOnly):
		writeError(c, 403, err.Error())
	case errors.Is(err, nodes.ErrUnverified):
		writeError(c, 502, err.Error())
	case errors.Is(err, nodes.ErrOffline):
		writeError(c, 503, err.Error())
	default:
		writeError(c, 500, "节点操作未取得可用结果；请先查询面板和节点实际状态")
	}
}

func (s *Server) GetPanelNodeMode(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if _, ok := s.admin(c); !ok {
		return
	}
	out, err := s.Store.PanelNodeMode(c.Request.Context())
	if err != nil {
		writeError(c, 500, "读取面板节点模式失败，请刷新后重试")
		return
	}
	c.JSON(200, out)
}

func (s *Server) SetPanelNodeMode(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	actor, ok := s.admin(c)
	var input api.PanelNodeModeInput
	if !ok || !bindJSON(c, &input) {
		return
	}
	started := time.Now()
	if err := s.recheckActor(c, actor)(); err != nil {
		s.nodeError(c, err)
		return
	}
	out, changed, err := s.Store.SetPanelNodeMode(c.Request.Context(), string(input.Mode))
	switch {
	case errors.Is(err, store.ErrInvalidNodeMode):
		writeError(c, 400, err.Error())
	case errors.Is(err, store.ErrSingleNodeCount):
		writeError(c, 409, err.Error())
	case err != nil:
		writeError(c, 500, "保存面板节点模式失败，请重新读取当前模式再重试")
	default:
		if changed {
			label := "切换面板为多节点模式"
			if out.Mode == store.SingleNode {
				label = "切换面板为单节点模式"
			}
			s.recordOperation(c, actor, started, "setPanelNodeMode", label, "panel", "success")
		}
		c.JSON(200, out)
	}
}

func (s *Server) ListNodes(c *gin.Context) {
	if _, ok := s.nodeAdmin(c, false); !ok {
		return
	}
	out, err := s.Nodes.List(c.Request.Context())
	if err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(200, gin.H{"nodes": out})
}
func (s *Server) GetNode(c *gin.Context, id api.NodePath) {
	if _, ok := s.nodeAdmin(c, false); !ok {
		return
	}
	n, err := s.Nodes.Get(c.Request.Context(), id)
	if err != nil {
		s.nodeError(c, err)
		return
	}
	c.JSON(200, n)
}
func (s *Server) AddNode(c *gin.Context) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	var in nodes.Input
	if !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	n, err := s.Nodes.Add(c.Request.Context(), in, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
		return
	}
	c.Status(201)
	label := "登记节点：「" + n.Name + "」"
	if n.SwitchedToMulti {
		label += "（自动切换到多节点模式）"
	}
	s.recordOperation(c, u, started, "addNode", label, n.ID, "success")
	c.JSON(201, n)
}
func (s *Server) UpdateNode(c *gin.Context, id api.NodePath) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	var in nodes.Input
	if !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	n, err := s.Nodes.Update(c.Request.Context(), id, in, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
		return
	}
	s.recordOperation(c, u, started, "updateNode", "修改节点：「"+n.Name+"」", n.ID, "success")
	c.JSON(200, n)
}
func (s *Server) RemoveNode(c *gin.Context, id api.NodePath) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	started := time.Now()
	n, err := s.Nodes.Remove(c.Request.Context(), id, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
		return
	}
	s.Instances.NotifyAccessChange()
	c.Status(204)
	s.recordOperation(c, u, started, "removeNode", "移除节点登记：「"+n.Name+"」", n.ID, "success")
}
func (s *Server) SetNodeConnection(c *gin.Context, id api.NodePath) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	var in struct {
		Maintenance *bool `json:"maintenance"`
	}
	if !bindJSON(c, &in) {
		return
	}
	if in.Maintenance == nil {
		s.nodeError(c, nodes.ErrInvalid)
		return
	}
	started := time.Now()
	n, err := s.Nodes.SetMaintenance(c.Request.Context(), id, *in.Maintenance, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
		return
	}
	s.Instances.NotifyAccessChange()
	code, label := "reconnectNode", "恢复节点连接"
	if *in.Maintenance {
		code, label = "disconnectNode", "维护下线节点"
	}
	outcome := "success"
	if !*in.Maintenance && n.Status != "online" {
		outcome = "failure"
	}
	s.recordOperation(c, u, started, code, label+"：「"+n.Name+"」", n.ID, outcome)
	c.JSON(200, n)
}
func (s *Server) ListNodePlugins(c *gin.Context, id api.NodePath) {
	if _, ok := s.nodeAdmin(c, false); !ok {
		return
	}
	out, err := s.Nodes.Plugins(c.Request.Context(), id)
	if err != nil {
		s.nodeError(c, err)
		return
	}
	c.Data(200, "application/json; charset=utf-8", out)
}
func (s *Server) GetNodePluginConfig(c *gin.Context, id api.NodePath, pid api.PluginPath) {
	if _, ok := s.nodeAdmin(c, false); !ok {
		return
	}
	out, err := s.Nodes.GetConfig(c.Request.Context(), id, pid)
	if err != nil {
		s.nodeError(c, err)
		return
	}
	c.Data(200, "application/json; charset=utf-8", out)
}

// 节点插件动作有独立的 RPC 时限；不拉长其他 REST 请求的期限。
func nodeMutationContext(c *gin.Context) (context.Context, context.CancelFunc) {
	deadline := time.Now().Add(50 * time.Second)
	_ = http.NewResponseController(c.Writer).SetWriteDeadline(deadline.Add(3 * time.Second))
	return context.WithDeadline(c.Request.Context(), deadline)
}

func (s *Server) ActOnNodePlugin(c *gin.Context, id api.NodePath, pid api.PluginPath) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	var in nodes.Action
	if !bindJSON(c, &in) {
		return
	}
	if (in.Action == "install" || in.Action == "uninstall") && !s.allowUpgradeWrite(c) {
		return
	}
	started := time.Now()
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, op, err := s.Nodes.Mutate(ctx, id, pid, in, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
	}
	if op.Attempted {
		actions := map[string][3]string{
			"enable":    {"enableNodePlugin", "启用插件", "node-plugin.enable"},
			"disable":   {"disableNodePlugin", "禁用插件", "node-plugin.disable"},
			"reload":    {"reloadNodePlugin", "重载插件", "node-plugin.reload"},
			"forceStop": {"forceStopNodePlugin", "强停插件 Worker", "node-plugin.force-stop"},
			"uninstall": {"uninstallNodePlugin", "卸载插件", "node-plugin.uninstall"},
		}
		a := actions[in.Action]
		s.nodePluginAudit(c, u, started, op, pid, a[0], a[1])
		s.syncNodePluginTask(c.Request.Context(), u, op, pid, a[2], a[1], err)
	}
	if err == nil {
		c.Data(200, "application/json; charset=utf-8", out)
	}
}
func (s *Server) SaveNodePluginConfig(c *gin.Context, id api.NodePath, pid api.PluginPath) {
	u, ok := s.nodeAdmin(c, true)
	if !ok {
		return
	}
	var in nodes.SaveConfig
	if !bindJSON(c, &in) {
		return
	}
	started := time.Now()
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, op, err := s.Nodes.SaveConfig(ctx, id, pid, in, s.nodeAuthorization(c, u))
	if err != nil {
		s.nodeError(c, err)
	}
	s.nodePluginAudit(c, u, started, op, pid, "saveNodePluginConfig", "保存插件配置")
	s.syncNodePluginTask(c.Request.Context(), u, op, pid, "node-plugin.save-config", "保存插件配置", err)
	if err == nil {
		c.JSON(200, out)
	}
}
func (s *Server) syncNodePluginTask(ctx context.Context, u store.User, op nodes.Operation, pid, taskType, label string, callErr error) {
	if s.Store == nil || !op.Attempted || taskType == "" {
		return
	}
	name := op.Plugin
	if name == "" {
		name = pid
	}
	title := label + "：" + op.Node.Name + " / " + name
	status, progress, msg, errText := "succeeded", 100, "节点已确认"+label+"完成", ""
	switch op.Result {
	case "success":
	case "failure":
		status, progress, msg = "failed", 50, ""
		if callErr != nil {
			errText = callErr.Error()
		} else {
			errText = "节点未完成" + label + "，请核对插件状态"
		}
	default:
		status, progress, msg = "interrupted", 50, ""
		if callErr != nil {
			errText = callErr.Error()
		} else {
			errText = label + "结果尚未核实，请刷新节点插件清单确认"
		}
	}
	syncCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = s.Store.SyncExternalTask(syncCtx, store.ExternalTaskUpdate{
		ExternalKey: "node-plugin:" + uuid.NewString(),
		OwnerID:     u.ID,
		TaskType:    taskType,
		Title:       title,
		Status:      status,
		Progress:    progress,
		Message:     msg,
		Error:       errText,
	})
}
func (s *Server) nodePluginAudit(c *gin.Context, u store.User, at time.Time, op nodes.Operation, pid, code, label string) {
	if !op.Attempted {
		return
	}
	name := op.Plugin
	if name == "" {
		name = pid
	}
	s.recordOperation(c, u, at, code, label+"：「"+op.Node.Name+" / "+name+"」", op.Node.ID+"/"+pid, op.Result)
}
