package instances

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const templateSteamUpdate = "updateInstanceTemplateSteam"
const templateSteamSubmit = "deployment.submit"

type TemplateSteamUpdateInput struct {
	RequestID string `json:"requestId"`
	Version   int64  `json:"version"`
	AccountID string `json:"accountId,omitempty"`
}

type TemplateSteamView struct {
	AppID           string `json:"appId"`
	Branch          string `json:"branch"`
	RequiresAccount bool   `json:"requiresAccount"`
}

// 模板编号就是首次部署原号；直接读持久回执，不从展示名称、当前市场清单或可编辑规格反查 AppID。
func (s *Service) originalTemplateSteam(ctx context.Context, t store.InstanceTemplateRow, d templateData) (*steamOperation, error) {
	if d.Source.Kind != "steam" {
		return nil, nil
	}
	row, err := s.db.SteamOperation(ctx, t.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var op steamOperation
	if err := json.Unmarshal(row.Data, &op); err != nil {
		return nil, err
	}
	if row.NodeID != t.NodeID || row.InstanceID != "" || row.Status != "succeeded" || op.Phase != "succeeded" ||
		op.Action != "install" || op.OperationID != t.ID || op.NodeID != t.NodeID || op.registration() != t.Registration ||
		op.Template == nil || op.Template.ID != t.ID || !catalogSamePath(op.Platform, op.Directory, t.WorkDir) ||
		!catalogSameBinding(op.Template.Directory, d.Directory) || !strings.HasPrefix(op.MarketID, "steam:") || !validSteamAppID(op.AppID) {
		return nil, nil
	}
	return &op, nil
}

func (s *Service) templateSteamProjection(ctx context.Context, v *View) error {
	t, err := s.db.InstanceTemplateLink(ctx, v.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	d, err := decodeTemplateData(t)
	if err != nil {
		return err
	}
	op, err := s.originalTemplateSteam(ctx, t, d)
	if err == nil && op != nil {
		v.MarketGameID, v.MarketGameName = op.MarketID, op.GameName
		v.MarketGameImageURL = s.steamMarketImageURL(op.MarketID)
	}
	return err
}

func (s *Service) UpdateInstanceTemplateSteam(ctx context.Context, a Actor, node, id string, in TemplateSteamUpdateInput) (OperationView, error) {
	defer s.cloneReqLock(in.RequestID)()
	v, digest, err := s.templateOp(ctx, a, in.RequestID, node+"/"+id, templateSteamUpdate, in)
	if err != nil || digest == "" {
		return v, err
	}
	if in.Version < 1 || in.AccountID != "" && !steamAuthUUID(in.AccountID) {
		return OperationView{}, catalogInvalid("请提供当前模板版本；若使用账号登录，请选择当前节点已认证的 Steam 账号")
	}
	defer s.lock(templateLockKey(id))()
	defer s.lock("dirs:" + node)()
	t, _, err := s.authorizeTemplateFiles(ctx, a, node, id, true)
	if err != nil {
		return OperationView{}, err
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return OperationView{}, err
	}
	if n.Registration != t.Registration || t.Version != in.Version {
		return OperationView{}, templateServiceError(store.ErrInstanceTemplateBusy)
	}
	d, err := decodeTemplateData(t)
	if err != nil {
		return OperationView{}, err
	}
	orig, err := s.originalTemplateSteam(ctx, t, d)
	if err != nil {
		return OperationView{}, err
	}
	proof, _ := d.Directory.Binding["proof"].(map[string]any)
	if orig == nil || str(proof, "identity") == "" || str(proof, "birth") == "" {
		return OperationView{}, catalogInvalid("只有能核实原 Steam 部署和目录对象的模板可用 SteamCMD 更新")
	}
	if orig.AccountID != "" && in.AccountID == "" {
		return OperationView{}, catalogInvalid("原部署使用了 Steam 账号；请为本次更新选择当前节点已认证的账号")
	}
	if err := s.templateFileIdle(ctx, id, "template"); err != nil {
		return OperationView{}, err
	}
	c := instancewire.Caps{OS: orig.Platform, DirectoryGeneration: str(d.Directory.Binding, "generation")}
	op := s.newTemplateOperation(a, Record{Name: t.Name}, n, c, in.RequestID, id, templateSteamUpdate, digest)
	p := op.TemplatePlan
	p.Name, p.TemplateVersion, p.From = t.Name, t.Version, d.Directory
	p.Steam = &templateSteamPlan{View: TemplateSteamView{AppID: orig.AppID, Branch: normalizeSteamBranch(orig.Branch)}, AccountID: in.AccountID, Provider: orig.Provider, Layout: orig.DirectoryLayout}
	addStep(&op, templateSteamSubmit, d.Directory.Path)
	return s.acceptTemplateOperation(ctx, a, &op, c, false, "")
}

type templateSteamPlan struct {
	View                        TemplateSteamView
	AccountID, Provider, Layout string
}

func (s *Service) templateSteamPayload(ctx context.Context, w Gateway, actor Actor, op *operationRecord) (map[string]any, error) {
	p := op.TemplatePlan
	if p.Steam == nil || !validSteamBranch(p.Steam.View.Branch) {
		return nil, catalogInvalid("原模板未登记有效 Steam 分支，未执行更新")
	}
	runtime := steamInstanceNative
	if p.Steam.Provider == instancewire.Docker {
		runtime = steamDocker
	}
	c, err := s.steamEnvironment(ctx, actor, op.NodeID, runtime)
	if err != nil {
		return nil, err
	}
	if c.node.Registration != p.Registration {
		return nil, instancewire.ErrRegistrationChanged
	}
	if !c.Ready {
		return nil, catalogInvalid(c.Blockers[0]["message"])
	}
	if !c.templateUpdate || !c.SupportsBetaBranch || p.Steam.Layout != "" && !c.rootLayout {
		return nil, catalogInvalid("节点 Steam 部署插件或 Docker 环境不支持按原布局和分支更新模板，请更新对应节点插件后重试")
	}
	if err := s.templateExclusive(ctx, w, Record{NodeID: op.NodeID}, p.From, c.caps); err != nil {
		return nil, err
	}
	login := map[string]any{"mode": "anonymous"}
	if id := p.Steam.AccountID; id != "" {
		login = map[string]any{"mode": "account", "accountId": id}
	}
	game := map[string]any{"action": "update", "appId": p.Steam.View.AppID, "branch": p.Steam.View.Branch, "directory": p.From.Path, "templateProof": p.From.Binding["proof"]}
	if p.Steam.Layout != "" {
		game["directoryLayout"] = p.Steam.Layout
	}
	return map[string]any{"environment": c.environment(), "login": login, "game": game}, nil
}

func templateSteamReceipt(p *templateOperation, out map[string]any) bool {
	if p.Steam == nil || out["branch"] != p.Steam.View.Branch {
		return false
	}
	op := steamOperation{SteamView: SteamView{Action: "update", AccountID: p.Steam.AccountID}, Platform: p.OS,
		Directory: p.From.Path, AppID: p.Steam.View.AppID, Branch: p.Steam.View.Branch, DirectoryLayout: p.Steam.Layout}
	return steamReceipt(&op, out)
}
