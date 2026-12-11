package server

import (
	"errors"
	"net/http"
	"os"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

func (s *Server) nodeUpgradeAdmin(c *gin.Context, write bool) (store.User, bool) {
	u, ok := s.nodeAdmin(c, write)
	if !ok {
		return u, false
	}
	if s.NodeUpgrade == nil || s.SystemUpgrade == nil {
		writeError(c, 503, "节点包维护服务不可用，请稍后重试")
		return u, false
	}
	return u, true
}
func (s *Server) nodeUpgradeError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, store.ErrSessionNotFound):
		writeError(c, 401, "会话已失效，请重新登录后查询原批次")
	case errors.Is(err, os.ErrNotExist):
		writeError(c, 404, "预检不存在、已过期、被新上传替换或面板已重启；请重新上传")
	case errors.Is(err, nodeupgrade.ErrNotFound):
		writeError(c, 404, err.Error())
	case errors.Is(err, nodeupgrade.ErrInvalid):
		writeError(c, 400, err.Error())
	case errors.Is(err, nodeupgrade.ErrConflict):
		writeError(c, 409, err.Error())
	case errors.Is(err, nodeupgrade.ErrForbidden):
		writeError(c, 403, err.Error())
	default:
		writeError(c, 503, "节点组件操作未取得可靠回执；请查询原批次，不要重新上传或重复执行")
	}
}
func nodeInspection(i systemupgrade.Inspection) nodeupgrade.Inspection {
	r := i.Result
	out := nodeupgrade.Inspection{ArchiveSha256: r.ArchiveSHA256, Size: r.ArchiveSize, TargetOS: r.TargetOS, TargetArch: r.TargetArch, SignatureStatus: r.SignatureStatus, SigningKeyID: r.VerifiedSigningKeyID()}
	for _, n := range r.NodeComponents {
		if n.Kind == "agent" && n.ID == "gsm-agent" {
			out.HasAgent = true
		} else if n.Kind == "plugin" {
			out.PluginIDs = append(out.PluginIDs, n.ID)
		}
	}
	for _, n := range r.AuxiliaryComponents {
		out.HasFileExecutor = out.HasFileExecutor || n.Kind == "fileExecutor"
	}
	out.HasFileBundle = r.ManifestVersion == 2 && r.Panel == nil &&
		len(r.NodeComponents) == 1 && r.NodeComponents[0].Kind == "plugin" && r.NodeComponents[0].ID == "file.manager" &&
		len(r.AuxiliaryComponents) == 1 && r.AuxiliaryComponents[0].Kind == "fileExecutor" && r.AuxiliaryComponents[0].ID == "gsm-file-executor"
	return out
}
func (s *Server) ListNodeUpgradeTargets(c *gin.Context, id api.NodeInspectionPath, params api.ListNodeUpgradeTargetsParams) {
	u, ok := s.nodeUpgradeAdmin(c, false)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	var inspection nodeupgrade.Inspection
	err := s.SystemUpgrade.WithNodeInspection(id, u.ID, func(i systemupgrade.Inspection) error { inspection = nodeInspection(i); return nil })
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	ns, err := s.Store.Nodes(ctx)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	componentID := ""
	if params.ComponentId != nil {
		componentID = *params.ComponentId
	}
	var componentIDs []string
	if params.ComponentIds != nil {
		if params.ComponentId != nil {
			s.nodeUpgradeError(c, nodeupgrade.ErrInvalid)
			return
		}
		componentIDs = strings.Split(*params.ComponentIds, ",")
	}
	out, err := s.NodeUpgrade.Targets(ctx, inspection, ns, s.HTTPS, componentID, componentIDs...)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(200, out)
}
func (s *Server) SubmitNodeUpgrade(c *gin.Context, id api.NodeInspectionPath) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	var in nodeupgrade.CreateRequest
	if !bindJSON(c, &in) {
		return
	}
	out, err := s.NodeUpgrade.Create(ctx, u, id, in, func(commit func(nodeupgrade.Inspection, []store.Node) error) error {
		return s.SystemUpgrade.WithNodeInspection(id, u.ID, func(i systemupgrade.Inspection) error {
			if err := s.nodeAuthorization(c, u)(); err != nil {
				return err
			}
			ns, err := s.Store.Nodes(ctx)
			if err != nil {
				return err
			}
			return commit(nodeInspection(i), ns)
		})
	})
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, out)
}
func (s *Server) ListNodeUpgrades(c *gin.Context) {
	u, ok := s.nodeUpgradeAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.NodeUpgrade.List(c.Request.Context(), u)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(200, gin.H{"batches": out})
}
func (s *Server) GetNodeUpgrade(c *gin.Context, id api.NodeBatchPath) {
	u, ok := s.nodeUpgradeAdmin(c, false)
	if !ok {
		return
	}
	out, err := s.NodeUpgrade.Get(c.Request.Context(), u, id)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(200, out)
}
func (s *Server) IssueNodeUpgradeTicket(c *gin.Context, id api.NodeBatchPath, node api.NodePath) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	out, err := s.NodeUpgrade.Ticket(c.Request.Context(), u, id, node, s.HTTPS)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(200, out)
}
func (s *Server) CheckNodeUpgradeUpload(c *gin.Context, id api.NodeBatchPath, node api.NodePath) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	out, err := s.NodeUpgrade.Uploaded(c.Request.Context(), u, id, node)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.JSON(200, out)
}
