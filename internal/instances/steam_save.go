package instances

import (
	"context"
	"slices"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func (s *Service) saveSteamInstance(ctx context.Context, row *store.SteamRow, op *steamOperation) error {
	defer s.lock(row.InstanceID)()
	defer s.lock("dirs:" + row.NodeID)()
	fail := func(phase, message string) error {
		op.Phase, op.Error = phase, message
		return s.writeSteam(ctx, row, *op)
	}
	var snap instancewire.Snapshot
	var err error
	if op.SaveSent {
		snap, err = s.wire.Get(ctx, row.NodeID, op.Provider, op.RemoteID)
	} else {
		active, e := s.db.ActiveAdmin(row.OwnerID)
		if e != nil {
			return e
		}
		if !active {
			return fail("failed", "原管理员已失去权限；下载已保留，未创建实例")
		}
		c, e := s.wire.Capabilities(ctx, row.NodeID)
		if e != nil || !c.SteamCreate || c.OS != op.Platform || instancewire.ValidateConfig(catalogString(op.Config, "mode"), op.Config, c) != nil || op.Provider == instancewire.Docker && !slices.Contains(c.Images, catalogString(op.Config, "image")) {
			return fail("savingInstance", "下载已完成，等待原节点、实例提供方或本地镜像恢复；未派发保存")
		}
		op.Error = ""
		op.SaveSent = true
		if err = s.writeSteam(ctx, row, *op); err != nil {
			return err
		}
		var out map[string]any
		out, err = s.wire.Call(ctx, row.NodeID, op.Provider, "instance.save", op.OperationID, map[string]any{"createId": op.RemoteID, "name": op.Name, "config": op.Config})
		if err == nil {
			snap, err = instancewire.DecodeSnapshot(op.Provider, out)
		} else if instancewire.DefiniteRejection(err) {
			return fail("failed", "游戏下载已完成，节点拒绝保存实例；文件已保留，请核查原实例及提供方版本")
		}
	}
	if err != nil {
		return fail("needsReview", "游戏下载已完成，实例保存结果未知；只核查原编号，不重新创建")
	}
	mode := catalogString(op.Config, "mode")
	before, e1 := catalogConfigDigest(mode, op.Config)
	after, e2 := catalogConfigDigest(mode, snap.Config)
	if snap.ID != op.RemoteID || snap.Name != op.Name || snap.Mode != mode || snap.Revision != 1 || snap.State != "stopped" || snap.RunID != "" || e1 != nil || e2 != nil || before != after {
		return fail("needsReview", "原实例的身份、停止状态或启动配置与部署请求不符，请核查原操作")
	}
	op.InstanceID, op.Phase, op.Error = row.InstanceID, "succeeded", ""
	if err = s.writeSteam(ctx, row, *op); err != nil {
		return err
	}
	return s.observeDockerPorts(ctx, Record{ID: row.InstanceID, NodeID: op.NodeID, Provider: op.Provider, RemoteID: op.RemoteID, Name: op.Name}, snap)
}
