package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

func (s *Server) nodeUpgradeAdmin(c *gin.Context, write bool) (store.User, bool) {
	u, ok := s.nodeAdmin(c, write)
	if !ok || (write && !s.allowUpgradeWrite(c)) {
		return u, false
	}
	if write {
		if _, err := s.upgradeBrowserSession(c, u); err != nil {
			s.nodeUpgradeError(c, err)
			return u, false
		}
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
	return nodeArchive(*i.Result)
}

func nodeArchive(r systemupgrade.Result) nodeupgrade.Inspection {
	part := r.MainArchive()
	out := nodeupgrade.Inspection{ArchiveSha256: part.SHA256, Size: part.Size, TargetOS: r.TargetOS, TargetArch: r.TargetArch, SignatureStatus: r.NodeSignatureStatus, SigningKeyID: r.NodeSigningKeyID}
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
	started := time.Now()
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	var in nodeupgrade.CreateRequest
	if !bindJSON(c, &in) {
		return
	}
	var rejectedSignature string
	out, err := s.NodeUpgrade.Create(ctx, u, id, in, func(commit func(nodeupgrade.Inspection, []store.Node) error) error {
		var preview nodeupgrade.Inspection
		if err := s.SystemUpgrade.WithNodeInspection(id, u.ID, func(i systemupgrade.Inspection) error { preview = nodeInspection(i); return nil }); err != nil {
			return err
		}
		if preview.ArchiveSha256 != in.ArchiveSha256 {
			return nodeupgrade.ErrInvalid
		}
		ns, err := s.Store.Nodes(ctx)
		if err != nil {
			return err
		}
		selected := slices.DeleteFunc(ns, func(n store.Node) bool { return !slices.Contains(in.NodeIDs, n.ID) })
		if len(selected) != len(in.NodeIDs) {
			return nodeupgrade.ErrConflict
		}
		options, err := s.NodeUpgrade.Targets(ctx, preview, selected, s.HTTPS, in.ComponentID, in.ComponentIDs...)
		if err != nil {
			return err
		}
		for _, target := range options.Targets {
			install := slices.Contains(in.InstallNodeIDs, target.NodeID)
			components := slices.Clone(in.InstallComponentsByNode[target.NodeID])
			slices.Sort(components)
			if !target.Eligible {
				switch preview.SignatureStatus {
				case "invalid":
					rejectedSignature = "发行签名无效"
				case "untrusted":
					rejectedSignature = "发行签名者不受信"
				case "trust_unavailable":
					rejectedSignature = "发行信任不可用"
				}
				return fmt.Errorf("%w：%s", nodeupgrade.ErrConflict, target.Reason)
			}
			if !slices.Equal(components, target.InstallComponentIDs) || (len(in.ComponentIDs) == 0 && (target.Operation == "install") != install) {
				return fmt.Errorf("%w：插件安装状态与确认不符，请刷新节点选择", nodeupgrade.ErrConflict)
			}
		}
		// 网络探测不持有预检锁；写入前确认当前仍是同一份服务端预检。
		return s.SystemUpgrade.WithNodeInspection(id, u.ID, func(i systemupgrade.Inspection) error {
			if err := s.nodeAuthorization(c, u)(); err != nil {
				return err
			}
			return commit(nodeInspection(i), selected)
		})
	})
	if err != nil {
		s.nodeUpgradeError(c, err)
		if rejectedSignature != "" && errors.Is(err, nodeupgrade.ErrConflict) {
			s.recordOperation(c, u, started, "rejectNodeUpgradeSignature", "拒绝节点组件确认："+rejectedSignature, id, "rejected")
		}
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
func (s *Server) upgradeBrowserSession(c *gin.Context, actor store.User) (string, error) {
	if _, ok := mcpPrincipal(c.Request.Context()); ok {
		return "", store.ErrSessionNotFound
	}
	token, _ := c.Cookie(sessionCookie)
	return s.Store.InstanceSessionID(c.Request.Context(), token, actor.ID)
}

func (s *Server) IssueNodeUpgradeTicket(c *gin.Context, id api.NodeBatchPath, node api.NodePath) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	session, err := s.upgradeBrowserSession(c, u)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	out, err := s.NodeUpgrade.Ticket(c.Request.Context(), u, session, id, node, s.HTTPS)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	c.Header("Referrer-Policy", "no-referrer")
	c.JSON(200, out)
}

func (s *Server) UploadNodeUpgradeViaPanel(c *gin.Context, id api.NodeBatchPath, node api.NodePath, upload string) {
	u, ok := s.nodeUpgradeAdmin(c, true)
	if !ok {
		return
	}
	r := c.Request
	if r.URL.ForceQuery || r.URL.RawQuery != "" || r.ContentLength <= 0 || r.Body == nil || len(r.TransferEncoding) != 0 ||
		r.Header.Get("Content-Type") != "application/octet-stream" || len(r.Header.Values("Content-Encoding")) != 0 ||
		len(r.Header.Values("Content-Range")) != 0 || len(r.Header.Values("Range")) != 0 {
		writeError(c, http.StatusBadRequest, "代理仅接受指定长度的原始归档，不接受查询、编码或分段，未消费本次票据")
		return
	}
	session, err := s.upgradeBrowserSession(c, u)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	claim, err := s.NodeUpgrade.ClaimUploadProxy(r.Context(), u, session, id, node, upload, r.ContentLength)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	ctx, cancel := context.WithDeadline(r.Context(), claim.Deadline)
	defer cancel()
	controller := http.NewResponseController(c.Writer)
	for _, set := range []func(time.Time) error{controller.SetReadDeadline, controller.SetWriteDeadline} {
		if err := set(claim.Deadline); err != nil && !errors.Is(err, http.ErrNotSupported) {
			writeError(c, http.StatusServiceUnavailable, "无法设置升级包代理传输时限，请核对原批次")
			return
		}
	}
	body := http.MaxBytesReader(c.Writer, r.Body, r.ContentLength)
	resp, err := claim.Open(ctx, body, r.ContentLength)
	if err != nil {
		writeError(c, http.StatusBadGateway, "面板未收到节点的升级包上传回执；请核对原批次，不要直接重传")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		code := resp.StatusCode
		if code < 400 || code >= 600 {
			code = http.StatusBadGateway
		}
		writeError(c, code, fmt.Sprintf("节点未确认收到升级包（HTTP %d）；请核对原批次，不要直接重传", resp.StatusCode))
		return
	}
	c.Status(http.StatusNoContent)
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
