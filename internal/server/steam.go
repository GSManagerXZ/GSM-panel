package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/gin-gonic/gin"
)

func steamOptionalString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func steamAccountID(id *string) string {
	return steamOptionalString(id)
}

func steamOptionalRuntime(value *api.SteamNativeRuntime) string {
	if value == nil {
		return ""
	}
	return string(*value)
}

func steamBranchesContext(c *gin.Context) (context.Context, context.CancelFunc) {
	deadline := time.Now().Add(instances.SteamBranchesBudget + instances.SteamBranchesWaitBudget)
	_ = http.NewResponseController(c.Writer).SetWriteDeadline(deadline.Add(5 * time.Second))
	return context.WithDeadline(c.Request.Context(), deadline)
}

func (s *Server) ListGameDeploymentTypes(c *gin.Context) {
	if _, ok := s.instanceActor(c, true, false); ok {
		c.JSON(200, gin.H{"types": []gin.H{
			{"id": "steam", "label": "Steam"},
			{"id": "minecraft", "label": "Minecraft Java"},
			{"id": "minecraft-bedrock", "label": "Minecraft Bedrock"},
		}})
	}
}
func (s *Server) GetSteamDeploymentCatalog(c *gin.Context, p api.GetSteamDeploymentCatalogParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		if search := c.Request.URL.Query()["search"]; len(search) > 1 {
			writeError(c, http.StatusBadRequest, "Steam 游戏搜索只能提供一个关键词")
			return
		}
		out, err := s.Instances.SteamCatalogForRuntime(c.Request.Context(), a, p.NodeId, steamOptionalString(p.Search), steamOptionalRuntime(p.Runtime))
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) steamCatalogOnlineBlock() string {
	switch s.Deployment.Mode() {
	case systemupgrade.DeploymentPlugins:
		return ""
	case systemupgrade.DeploymentStandard:
		return "当前为标准离线部署，不能联网更新 Steam 部署清单；仍可使用本地或内置清单。"
	default:
		return "无法核实部署策略，不能联网更新 Steam 部署清单；请从本机安装入口检查后重试。"
	}
}
func (s *Server) GetSteamDeploymentCatalogStatus(c *gin.Context) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.SteamCatalogStatus(a, s.steamCatalogOnlineBlock())
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) UpdateSteamDeploymentCatalog(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in api.UpdateSteamDeploymentCatalogJSONRequestBody
	if !ok || !bindJSON(c, &in) {
		return
	}
	out, err := s.Instances.UpdateSteamCatalog(c.Request.Context(), a, in.ExpectedSha256, s.steamCatalogOnlineBlock)
	switch {
	case errors.Is(err, instances.ErrSteamCatalogDownload):
		writeError(c, http.StatusBadGateway, err.Error())
	case errors.Is(err, instances.ErrSteamCatalogWrite):
		if s.Logger != nil {
			s.Logger.Error("保存 Steam 部署清单失败", "error", err)
		}
		writeError(c, http.StatusInternalServerError, instances.ErrSteamCatalogWrite.Error())
	default:
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) GetSteamBranches(c *gin.Context, p api.GetSteamBranchesParams) {
	if a, ok := s.instanceActor(c, true, false); ok {
		ctx, cancel := steamBranchesContext(c)
		defer cancel()
		out, err := s.Instances.SteamBranchesForRuntime(
			ctx,
			a,
			p.NodeId,
			steamOptionalString(p.AppId),
			steamOptionalString(p.MarketGameId),
			p.Refresh != nil && *p.Refresh,
			steamOptionalRuntime(p.Runtime),
		)
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) startSteam(c *gin.Context, a instances.Actor, in instances.SteamRequest) {
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.StartSteam(ctx, a, in)
	if errors.Is(err, instances.ErrSteamCatalogStale) {
		writeError(c, http.StatusPreconditionFailed, err.Error())
		return
	}
	s.instanceResponse(c, 202, out, err)
}
func (s *Server) ProbeSteamDeployment(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in api.SteamProbeInput
	if ok && bindJSON(c, &in) {
		s.startSteam(c, a, instances.SteamRequest{RequestID: in.RequestId, Action: "probe", NodeID: in.NodeId, Runtime: steamOptionalRuntime(in.Runtime)})
	}
}
func (s *Server) DeploySteamGame(c *gin.Context) {
	a, ok := s.instanceActor(c, true, true)
	var in api.SteamDeploymentInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	r := instances.SteamRequest{RequestID: in.RequestId, Action: "install", NodeID: in.NodeId, Name: in.Name, MarketGameID: in.MarketGameId, Directory: steamOptionalString(in.Directory), Branch: steamOptionalString(in.Branch), StartCommand: in.StartCommand, Runtime: steamOptionalRuntime(in.Runtime)}
	if in.Destination != nil {
		r.Destination = string(*in.Destination)
	}
	r.CatalogSHA256 = steamOptionalString(in.CatalogSha256)
	if in.NetworkMode != nil {
		network := string(*in.NetworkMode)
		r.NetworkMode = &network
	}
	if in.DirectoryView != nil {
		r.DirectoryView = *in.DirectoryView
	}
	if in.DirectoryGeneration != nil {
		r.DirectoryGeneration = *in.DirectoryGeneration
	}
	if in.Login != nil {
		if !in.Login.Mode.Valid() {
			writeError(c, 400, "Steam 登录方式无效")
			return
		}
		r.AccountID = steamAccountID(in.Login.AccountId)
		r.LoginMode = string(in.Login.Mode)
	}
	s.startSteam(c, a, r)
}
func (s *Server) MaintainSteamGame(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in api.SteamMaintenanceInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if !in.Action.Valid() {
		writeError(c, 400, "请选择更新、校验完整性或重装")
		return
	}
	s.startSteam(c, a, instances.SteamRequest{
		RequestID: in.RequestId, Action: string(in.Action), InstanceID: id,
		AccountID: steamAccountID(in.SteamAccountId), Branch: steamOptionalString(in.Branch),
		ConfirmReinstall:  in.ConfirmReinstall != nil && *in.ConfirmReinstall,
		DeleteAppManifest: in.DeleteAppManifest != nil && *in.DeleteAppManifest,
	})
}
func (s *Server) GetSteamDeploymentOperation(c *gin.Context, id string) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.SteamStatus(c.Request.Context(), a, id)
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) ListSteamAccounts(c *gin.Context, node string) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.SteamAccounts(c.Request.Context(), a, node)
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) AddSteamAccount(c *gin.Context, node string) {
	a, ok := s.instanceActor(c, true, true)
	var in api.SteamAuthInput
	if ok && bindJSON(c, &in) {
		s.startSteam(c, a, instances.SteamRequest{RequestID: in.RequestId, Action: "auth", NodeID: node, AccountID: steamAccountID(in.AccountId), LoginName: in.LoginName, Runtime: steamOptionalRuntime(in.Runtime)})
	}
}
func (s *Server) DeleteSteamAccount(c *gin.Context, node, account string, p api.DeleteSteamAccountParams) {
	if a, ok := s.instanceActor(c, true, true); ok {
		s.startSteam(c, a, instances.SteamRequest{RequestID: p.RequestId, Action: "deleteAccount", NodeID: node, AccountID: account})
	}
}
func (s *Server) SwitchSteamAccount(c *gin.Context, node, account string) {
	if a, ok := s.instanceActor(c, true, true); ok {
		if err := s.Instances.SwitchSteamAccount(c.Request.Context(), a, node, account); err != nil {
			s.instanceError(c, err)
			return
		}
		c.Status(204)
	}
}
func (s *Server) GetSteamAuthOperation(c *gin.Context, node, id string) {
	if a, ok := s.instanceActor(c, true, false); ok {
		out, err := s.Instances.SteamAuthStatus(c.Request.Context(), a, node, id)
		s.instanceResponse(c, 200, out, err)
	}
}
func (s *Server) RespondSteamAuth(c *gin.Context, node, id string) {
	a, ok := s.instanceActor(c, true, true)
	var in api.SteamAuthResponseInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	if in.Value == nil {
		writeError(c, 400, "请填写当前挑战要求的内容")
		return
	}
	err := s.Instances.RespondSteamAuth(c.Request.Context(), a, node, id, in.AccountId, in.ChallengeId, *in.Value)
	in.Value = nil
	if err != nil {
		s.instanceError(c, err)
		return
	}
	c.Status(204)
}
func (s *Server) CancelSteamAuth(c *gin.Context, node, id string) {
	if a, ok := s.instanceActor(c, true, true); ok {
		out, err := s.Instances.CancelSteamAuth(c.Request.Context(), a, node, id)
		s.instanceResponse(c, 202, out, err)
	}
}
