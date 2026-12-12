package instances

import (
	"context"
	"fmt"
	"math"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/google/uuid"
)

type SteamAccount struct {
	AccountID string `json:"accountId"`
	LoginName string `json:"loginName"`
}

type SteamAccountList struct {
	Accounts        []SteamAccount `json:"accounts"`
	ActiveAccountID string         `json:"activeAccountId,omitempty"`
}

type SteamChallenge struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	ExpiresInMS int64  `json:"expiresInMs"`
}

func steamAuthUUID(id string) bool {
	u, err := uuid.Parse(id)
	return err == nil && u != uuid.Nil && u.String() == id
}

func steamAuthLoginName(name string) bool {
	return len(name) > 0 && len(name) <= 64 && !strings.EqualFold(name, "anonymous") && strings.IndexFunc(name, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_')
	}) < 0
}

func (s *Service) checkSteamAuthCapability(ctx context.Context, a Actor, node string) error {
	if err := a.check(true); err != nil {
		return err
	}
	caps, err := s.wire.Capabilities(ctx, node)
	if err != nil {
		return err
	}
	if caps.SteamProblem != "" {
		return fmt.Errorf("%w：节点 Steam 能力不可用：%s", ErrConflict, caps.SteamProblem)
	}
	return a.check(true)
}

func (s *Service) SteamAccounts(ctx context.Context, a Actor, node string) (SteamAccountList, error) {
	if err := s.checkSteamAuthCapability(ctx, a, node); err != nil {
		return SteamAccountList{}, err
	}
	out, err := s.wire.Call(ctx, node, instancewire.Steam, "accounts.list", uuid.NewString(), nil)
	if err != nil {
		return SteamAccountList{}, fmt.Errorf("%w：读取节点 Steam 账号失败，请刷新核对", ErrConflict)
	}
	if err := a.check(true); err != nil {
		return SteamAccountList{}, err
	}
	items, ok := out["accounts"].([]any)
	if !ok {
		return SteamAccountList{}, fmt.Errorf("%w：节点未返回可信的 Steam 账号列表", ErrConflict)
	}
	list := SteamAccountList{Accounts: make([]SteamAccount, 0, len(items))}
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		row, _ := item.(map[string]any)
		id, _ := row["accountId"].(string)
		name, _ := row["loginName"].(string)
		if !steamAuthUUID(id) || !steamAuthLoginName(name) || seen[id] {
			return SteamAccountList{}, fmt.Errorf("%w：节点返回的 Steam 账号身份无效或重复", ErrConflict)
		}
		seen[id] = true
		list.Accounts = append(list.Accounts, SteamAccount{AccountID: id, LoginName: name})
	}
	if active := out["activeAccountId"]; active != nil {
		id, ok := active.(string)
		if !ok || !seen[id] {
			return SteamAccountList{}, fmt.Errorf("%w：节点返回的当前 Steam 账号不在原列表中", ErrConflict)
		}
		list.ActiveAccountID = id
	}
	return list, nil
}

func (s *Service) SwitchSteamAccount(ctx context.Context, a Actor, node, account string) error {
	if err := a.check(true); err != nil {
		return err
	}
	if !steamAuthUUID(account) {
		return catalogInvalid("Steam 账号编号无效")
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return err
	}
	list, err := s.SteamAccounts(ctx, a, node)
	if err != nil {
		return err
	}
	for _, candidate := range list.Accounts {
		if candidate.AccountID != account {
			continue
		}
		if err := a.check(true); err != nil {
			return err
		}
		out, err := s.wire.Call(ctx, node, instancewire.Steam, "accounts.active.set", uuid.NewString(), map[string]any{"accountId": account})
		result := "success"
		if err != nil || out["activeAccountId"] != account {
			result = "unknown"
			if instancewire.DefiniteRejection(err) {
				result = "failure"
			}
		}
		s.record(ctx, a, "switchSteamAccount", "切换节点 Steam 账号："+n.Name, node+"/"+account, result)
		if result != "success" {
			return fmt.Errorf("%w：未确认 Steam 账号切换成功，请刷新节点账号列表，勿直接重试", ErrConflict)
		}
		return nil
	}
	return ErrNotFound
}

func (s *Service) steamAuthOperation(ctx context.Context, a Actor, node, id string) (SteamView, error) {
	v, err := s.SteamStatus(ctx, a, id)
	if err != nil {
		return SteamView{}, err
	}
	if v.NodeID != node || v.OperationID != id || v.Action != "auth" && v.Action != "deleteAccount" {
		return SteamView{}, ErrNotFound
	}
	if err := a.check(true); err != nil {
		return SteamView{}, err
	}
	v.Challenge = nil
	return v, nil
}

func (s *Service) SteamAuthStatus(ctx context.Context, a Actor, node, id string) (SteamView, error) {
	v, err := s.steamAuthOperation(ctx, a, node, id)
	if err != nil || !steamAuthInFlight(v) {
		return v, err
	}
	v, _, err = s.readSteamAuthInteraction(ctx, a, v)
	return v, err
}

func steamAuthInFlight(v SteamView) bool {
	return v.Action == "auth" && v.TaskID != "" && (v.Phase == "pending" || v.Phase == "running" || v.Phase == "needsReview")
}

// 仅从原任务读取实时挑战；不保存 Agent 的任务输出、错误或挑战。
func (s *Service) readSteamAuthInteraction(ctx context.Context, a Actor, v SteamView) (SteamView, bool, error) {
	if !steamAuthUUID(v.TaskID) {
		return SteamView{}, false, fmt.Errorf("%w：原 Steam 认证任务编号无效", ErrConflict)
	}
	if err := s.checkSteamAuthCapability(ctx, a, v.NodeID); err != nil {
		return SteamView{}, false, err
	}
	out, err := s.wire.Call(ctx, v.NodeID, instancewire.Steam, "auth.status", v.OperationID, map[string]any{"taskId": v.TaskID})
	if err != nil {
		return SteamView{}, false, fmt.Errorf("%w：读取原 Steam 认证任务失败，请刷新核对", ErrConflict)
	}
	if err := a.check(true); err != nil {
		return SteamView{}, false, err
	}
	task, _ := out["task"].(map[string]any)
	if task["taskId"] != v.TaskID || task["pluginId"] != instancewire.Steam || task["action"] != "auth.run" || task["requestId"] != v.OperationID {
		return SteamView{}, false, fmt.Errorf("%w：节点返回的 Steam 认证任务与原操作不符", ErrConflict)
	}
	if flag := task["cancellationRequested"]; flag != nil {
		if requested, ok := flag.(bool); !ok {
			return SteamView{}, false, fmt.Errorf("%w：节点未返回可信的 Steam 取消状态", ErrConflict)
		} else if requested {
			return v, false, nil
		}
	}
	switch task["state"] {
	case "queued":
		return v, true, nil
	case "succeeded", "failed", "outcomeUnknown", "cancelled":
		return v, false, nil
	case "running":
	default:
		return SteamView{}, false, fmt.Errorf("%w：节点未返回可信的 Steam 认证任务状态", ErrConflict)
	}
	if out["interaction"] == nil {
		return v, true, nil
	}
	interaction, _ := out["interaction"].(map[string]any)
	account, _ := interaction["accountId"].(string)
	if !steamAuthUUID(account) || v.AccountID != "" && v.AccountID != account {
		return SteamView{}, false, fmt.Errorf("%w：节点返回的 Steam 认证账号与原操作不符", ErrConflict)
	}
	v.AccountID = account
	if interaction["challenge"] == nil {
		return v, true, nil
	}
	challenge, _ := interaction["challenge"].(map[string]any)
	id, _ := challenge["id"].(string)
	kind, _ := challenge["kind"].(string)
	ttl, validTTL := challenge["expiresInMs"].(float64)
	if !steamAuthUUID(id) || kind == "" || !validTTL || !(ttl >= 0 && ttl <= 1<<53) || ttl != math.Trunc(ttl) {
		return SteamView{}, false, fmt.Errorf("%w：节点返回的 Steam 挑战信息无效", ErrConflict)
	}
	if ttl > 0 {
		switch kind {
		case "password", "emailCode", "guardCode", "deviceApproval":
		default:
			kind = "unknown"
		}
		v.Challenge = &SteamChallenge{ID: id, Kind: kind, ExpiresInMS: int64(ttl)}
	}
	return v, true, nil
}

func (s *Service) RespondSteamAuth(ctx context.Context, a Actor, node, id, account, challenge, value string) error {
	v, err := s.steamAuthOperation(ctx, a, node, id)
	if err != nil {
		return err
	}
	if v.Action != "auth" {
		return ErrNotFound
	}
	if !steamAuthUUID(account) || !steamAuthUUID(challenge) || len(value) == 0 || len(value) > 1024 || !utf8.ValidString(value) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return catalogInvalid("Steam 挑战账号、编号或一行应答无效")
	}
	if !steamAuthInFlight(v) {
		return fmt.Errorf("%w：没有可应答的原 Steam 认证任务，请刷新核对", ErrConflict)
	}
	v, _, err = s.readSteamAuthInteraction(ctx, a, v)
	if err != nil {
		return err
	}
	if v.Challenge == nil || v.AccountID != account || v.Challenge.ID != challenge {
		return fmt.Errorf("%w：原 Steam 挑战已变更、过期或被消费，请刷新，不要重发", ErrConflict)
	}
	switch v.Challenge.Kind {
	case "password", "emailCode", "guardCode":
	case "deviceApproval":
		return catalogInvalid("请在 Steam 官方应用上批准，面板无需输入应答")
	default:
		return catalogInvalid("当前 Steam 挑战类型不能安全应答，请查询原任务")
	}
	if err := a.check(true); err != nil {
		return err
	}
	// Agent 按任务、账号和挑战原子消费；不记录秘密或原始 RPC 错误，不重发。
	out, err := s.wire.Call(ctx, node, instancewire.Steam, "auth.respond", id, map[string]any{
		"taskId": v.TaskID, "accountId": account, "challengeId": challenge, "value": value,
	})
	if err != nil || out["accepted"] != true {
		return fmt.Errorf("%w：未确认 Steam 挑战应答已消费，请查询原任务，不要重发", ErrConflict)
	}
	return nil
}

func (s *Service) CancelSteamAuth(ctx context.Context, a Actor, node, id string) (SteamView, error) {
	v, err := s.steamAuthOperation(ctx, a, node, id)
	if err != nil {
		return SteamView{}, err
	}
	if v.Action != "auth" {
		return SteamView{}, ErrNotFound
	}
	if !steamAuthInFlight(v) {
		return SteamView{}, fmt.Errorf("%w：没有可取消的原 Steam 认证任务，请刷新核对", ErrConflict)
	}
	cancel, ok := s.wire.(interface {
		CancelSteamAuth(context.Context, string, string, string) error
	})
	if !ok {
		return SteamView{}, fmt.Errorf("%w：当前连接不支持取消 Steam 认证任务", ErrConflict)
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return SteamView{}, err
	}
	v, active, err := s.readSteamAuthInteraction(ctx, a, v)
	if err != nil {
		return SteamView{}, err
	}
	if !active {
		return SteamView{}, fmt.Errorf("%w：原 Steam 认证任务已结束或正在取消，请刷新核对", ErrConflict)
	}
	if err := a.check(true); err != nil {
		return SteamView{}, err
	}
	err = cancel.CancelSteamAuth(ctx, node, v.TaskID, id)
	result := "accepted"
	if err != nil {
		result = "unknown"
		if instancewire.DefiniteRejection(err) {
			result = "failure"
		}
	}
	s.record(ctx, a, "cancelSteamAuth", "取消 Steam 认证："+n.Name, node+"/"+id, result)
	if err != nil {
		return SteamView{}, fmt.Errorf("%w：未确认 Steam 认证取消请求已受理，请查询原任务，勿直接重试", ErrConflict)
	}
	v.Challenge = nil
	return v, nil
}
