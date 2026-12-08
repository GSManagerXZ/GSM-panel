package nodes

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/emptypb"
)

var (
	ErrStale          = errors.New("节点或插件状态已变化；请刷新后重试，未确认的操作先核对实际结果")
	ErrPluginNotFound = errors.New("节点上没有对应插件或配置")
)

const mutationTimeout = 30 * time.Second

var wire = protojson.MarshalOptions{EmitDefaultValues: true}

type Action struct {
	Action        string `json:"action"`
	ArchiveSHA256 string `json:"archiveSha256"`
	PackageDigest string `json:"packageDigest"`
	BootID        string `json:"bootId"`
	Generation    string `json:"generation"`
}

type SaveConfig struct {
	ExpectedRevision string  `json:"expectedRevision"`
	JSONText         *string `json:"jsonText"`
}

type ConfigResult struct {
	Outcome  string `json:"outcome"`
	Revision string `json:"revision,omitempty"`
	Message  string `json:"message,omitempty"`
}

type Operation struct {
	Node      store.Node
	Plugin    string
	Attempted bool
	Result    string
}

func (s *Service) Plugins(ctx context.Context, id string) ([]byte, error) {
	var out []byte
	err := s.access(ctx, id, func(_ store.Node, c *connection) error {
		i, err := readInventory(ctx, c)
		if err != nil {
			return err
		}
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		capabilities, err := c.client.Node.ListCapabilities(call, &emptypb.Empty{})
		if err != nil {
			return rpcFailure(err, false)
		}
		// 公开 UI 只使用动作元数据，不发送可能较大的 schema。
		for _, p := range capabilities.GetPlugins() {
			for _, a := range p.GetActions() {
				a.InputSchema = nil
				a.OutputSchema = nil
			}
		}
		raw, err := wire.Marshal(i)
		if err != nil {
			return err
		}
		caps, err := wire.Marshal(capabilities)
		if err != nil {
			return err
		}
		var inventory map[string]json.RawMessage
		var listed struct {
			Plugins json.RawMessage `json:"plugins"`
		}
		if err := json.Unmarshal(raw, &inventory); err != nil {
			return err
		}
		if err := json.Unmarshal(caps, &listed); err != nil {
			return err
		}
		inventory["capabilities"] = listed.Plugins
		out, err = json.Marshal(inventory)
		return err
	})
	return out, err
}

func readInventory(ctx context.Context, c *connection) (*pb.PluginInventory, error) {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	i, err := c.client.Plugins.ListPlugins(ctx, &emptypb.Empty{})
	if err != nil {
		return nil, rpcFailure(err, false)
	}
	if i.GetBootId() != c.info.GetBootId() {
		return nil, ErrStale
	}
	c.target = i.GetNodeTarget()
	return i, nil
}

func installedByID(i *pb.PluginInventory, id string) *pb.InstalledPlugin {
	for _, p := range i.GetInstalled() {
		if p.GetMetadata().GetPluginId() == id {
			return p
		}
	}
	return nil
}
func digest(s string) bool {
	_, err := hex.DecodeString(s)
	return len(s) == 64 && strings.ToLower(s) == s && err == nil
}

func (s *Service) Mutate(ctx context.Context, id, pid string, in Action, authorize func() error) ([]byte, Operation, error) {
	var out []byte
	var op Operation
	if !nodeKey(pid) {
		return nil, op, ErrInvalid
	}
	err := s.access(ctx, id, func(n store.Node, c *connection) error {
		i, err := readInventory(ctx, c)
		if err != nil {
			return err
		}
		op.Node = n
		p := installedByID(i, pid)
		op.Plugin = p.GetMetadata().GetName()
		var generation uint64
		switch in.Action {
		case "install":
			if !digest(in.ArchiveSHA256) || !digest(in.PackageDigest) {
				return ErrInvalid
			}
			found := false
			for _, candidate := range i.GetCandidates() {
				if candidate.GetMetadata().GetPluginId() == pid && candidate.GetArchiveSha256() == in.ArchiveSHA256 && candidate.GetPackageDigest() == in.PackageDigest && candidate.GetSelectable() {
					op.Plugin = candidate.GetMetadata().GetName()
					found = true
					break
				}
			}
			if !found {
				return ErrStale
			}
		case "enable", "disable", "reload", "forceStop", "uninstall":
			if p == nil {
				return ErrPluginNotFound
			}
			if in.Action == "reload" && !i.GetSupportsReload() {
				return ErrStale
			}
			if in.Action == "forceStop" {
				generation, err = strconv.ParseUint(in.Generation, 10, 64)
				if err != nil || generation == 0 || in.BootID == "" {
					return ErrInvalid
				}
				if in.BootID != i.GetBootId() || generation != p.GetWorkerGeneration() {
					return ErrStale
				}
			}
		default:
			return ErrInvalid
		}
		if err := authorize(); err != nil {
			return err
		}
		call, cancel := context.WithTimeout(ctx, mutationTimeout)
		defer cancel()
		key := uuid.NewString()
		api := c.client.Plugins
		var reply *pb.PluginMutationReply
		op.Attempted = true
		op.Result = "unknown"
		switch in.Action {
		case "install":
			reply, err = api.InstallPlugin(call, &pb.InstallPluginRequest{RequestId: key, PluginId: pid, ArchiveSha256: in.ArchiveSHA256, PackageDigest: in.PackageDigest})
		case "enable", "disable":
			enabled := in.Action == "enable"
			reply, err = api.SetPluginEnabled(call, &pb.SetPluginEnabledRequest{RequestId: key, PluginId: pid, Enabled: &enabled})
		case "reload":
			reply, err = api.ReloadPlugin(call, &pb.ReloadPluginRequest{RequestId: key, PluginId: pid})
		case "forceStop":
			reply, err = api.ForceStopPlugin(call, &pb.ForceStopPluginRequest{RequestId: key, PluginId: pid, Generation: generation, BootId: in.BootID})
		case "uninstall":
			reply, err = api.UninstallPlugin(call, &pb.UninstallPluginRequest{RequestId: key, PluginId: pid})
		}
		if err != nil {
			if status.Code(err) == codes.Aborted {
				return ErrUnverified
			}
			err = rpcFailure(err, true)
			if !errors.Is(err, ErrUnverified) {
				op.Result = "failure"
			}
			return err
		}
		if reply.GetRequestId() != key {
			return ErrUnverified
		}
		if reply.GetApplied() && reply.GetProblem() == nil {
			op.Result = "success"
		} else {
			op.Result = "failure"
		}
		out, err = wire.Marshal(reply)
		return err
	})
	return out, op, err
}

func configAllowed(ctx context.Context, c *connection, pid string) (*pb.InstalledPlugin, error) {
	i, err := readInventory(ctx, c)
	if err != nil {
		return nil, err
	}
	p := installedByID(i, pid)
	if p == nil {
		return nil, ErrPluginNotFound
	}
	if !i.GetSupportsConfigEdit() || !p.GetHasEditableConfig() {
		return nil, ErrStale
	}
	return p, nil
}

func (s *Service) GetConfig(ctx context.Context, id, pid string) ([]byte, error) {
	var out []byte
	if !nodeKey(pid) {
		return nil, ErrInvalid
	}
	err := s.access(ctx, id, func(_ store.Node, c *connection) error {
		if _, err := configAllowed(ctx, c, pid); err != nil {
			return err
		}
		call, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		reply, err := c.client.Plugins.GetPluginConfig(call, &pb.GetPluginConfigRequest{PluginId: pid})
		if err != nil {
			return rpcFailure(err, false)
		}
		if reply.GetPluginId() != pid || reply.GetRevision() == "" || reply.JsonText == nil {
			return ErrStale
		}
		out, err = wire.Marshal(reply)
		return err
	})
	return out, err
}

func (s *Service) SaveConfig(ctx context.Context, id, pid string, in SaveConfig, authorize func() error) (ConfigResult, Operation, error) {
	var out ConfigResult
	var op Operation
	if !nodeKey(pid) || in.ExpectedRevision == "" || len(in.ExpectedRevision) > 512 || in.JSONText == nil {
		return out, op, ErrInvalid
	}
	err := s.access(ctx, id, func(n store.Node, c *connection) error {
		p, err := configAllowed(ctx, c, pid)
		if err != nil {
			return err
		}
		op.Node = n
		op.Plugin = p.GetMetadata().GetName()
		if err := authorize(); err != nil {
			return err
		}
		call, cancel := context.WithTimeout(ctx, mutationTimeout)
		defer cancel()
		key := uuid.NewString()
		op.Attempted = true
		op.Result = "unknown"
		reply, err := c.client.Plugins.SavePluginConfig(call, &pb.SavePluginConfigRequest{RequestId: key, PluginId: pid, ExpectedRevision: in.ExpectedRevision, JsonText: in.JSONText})
		if err != nil {
			err = rpcFailure(err, true)
			if !errors.Is(err, ErrUnverified) {
				op.Result = "failure"
			}
			return err
		}
		if reply.GetRequestId() != key {
			return ErrUnverified
		}
		out.Revision = reply.GetRevision()
		switch reply.GetOutcome() {
		case pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_RELOADED:
			out.Outcome = "reloaded"
			op.Result = "success"
		case pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_SAVED:
			out.Outcome = "saved"
			op.Result = "success"
		case pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_UNCHANGED:
			out.Outcome = "unchanged"
			op.Result = "success"
		case pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_RESTORED:
			out.Outcome = "restored"
			out.Message = "保存后启用失败，节点已恢复原配置"
			op.Result = "failure"
		case pb.PluginConfigOutcome_PLUGIN_CONFIG_OUTCOME_NEEDS_REVIEW:
			out.Outcome = "needsReview"
			out.Message = "节点未能确认配置已恢复，请重新读取配置和插件状态"
		default:
			return ErrUnverified
		}
		return nil
	})
	return out, op, err
}
