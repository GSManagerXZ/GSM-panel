package instances

import (
	"context"
	"errors"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Service) saveSteamInstance(ctx context.Context, row *store.SteamRow, op *steamOperation) error {
	if op.Template != nil {
		// 模板部署没有实例身份，不锁实例编号；目录锁仍与模板维护、其他部署互斥。
		defer s.lock("dirs:" + row.NodeID)()
		return s.saveTemplateDeployment(ctx, row, op)
	}
	defer s.lock(row.InstanceID)()
	defer s.lock("dirs:" + row.NodeID)()
	fail := func(phase, message string) error {
		if op.Phase == "needsReview" && phase == "savingInstance" {
			s.mirrorSteam(ctx, *row, *op)
			return nil
		}
		op.Phase, op.Error = phase, message
		return s.writeSteam(ctx, row, *op)
	}
	wire := s.deploymentWire(op.registration())
	var minecraftRuntime *MinecraftRuntime
	if op.Minecraft != nil {
		minecraftRuntime = op.Minecraft.Runtime
	}
	var snap instancewire.Snapshot
	var err error
	if op.SaveSent {
		snap, err = wire.Get(ctx, row.NodeID, op.Provider, op.RemoteID)
	} else {
		active, e := s.db.ActiveAdmin(row.OwnerID)
		if e != nil {
			return e
		}
		if !active {
			return fail("failed", "原管理员已失去权限；下载已保留，未创建实例")
		}
		c, e := wire.Capabilities(ctx, row.NodeID)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(e, instancewire.ErrRegistrationChanged) {
			return fail("needsReview", "原节点登记已变化；下载结果已确认，不向新登记派发保存")
		}
		canCreate := c.SteamCreate
		mode := catalogString(op.Config, "mode")
		waiting := "下载已完成，等待原节点、实例提供方或本地镜像恢复；未派发保存"
		if op.Platform == "linux" && op.Provider == instancewire.Native {
			canCreate = c.NativeCreate
			waiting = "下载已完成，等待原节点和原生实例提供方恢复；未派发保存"
		}
		if isMinecraftInstall(op.Action) {
			canCreate = c.NativeCreate
			waiting = "Minecraft 文件已就绪，等待原节点和原生实例提供方恢复；未派发保存"
			if op.Provider == instancewire.Docker {
				canCreate = c.MinecraftDockerCreate
				waiting = "Minecraft 文件已就绪，等待原节点和 Docker 实例提供方恢复；未派发保存"
			}
			if op.Action == minecraftBedrockInstall {
				canCreate = bedrockModeReady(c, mode)
			}
		}
		if e != nil || !canCreate || c.OS != op.Platform || instancewire.ValidateConfig(mode, op.Config, c) != nil || op.Provider == instancewire.Docker && minecraftRuntime == nil && !steamHasImage(c.Images, catalogString(op.Config, "image")) {
			op.NodeUnresponsive = agentclient.TransportUnavailable(ctx, e) || c.ConnectionInterrupted(op.Provider)
			return fail("savingInstance", waiting)
		}
		op.Error, op.NodeUnresponsive = "", false
		op.SaveSent = true
		if err = s.writeSteam(ctx, row, *op); err != nil {
			return err
		}
		in := map[string]any{"createId": op.RemoteID, "name": op.Name, "config": op.Config}
		if minecraftRuntime != nil && minecraftRuntime.Kind == "image" {
			in["expectedEngineId"], in["expectedImageId"] = minecraftRuntime.EngineID, minecraftRuntime.ExpectedImageID
		}
		var out map[string]any
		out, err = wire.Call(ctx, row.NodeID, op.Provider, "instance.save", op.OperationID, in)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			snap, err = instancewire.DecodeSnapshot(op.Provider, out)
			if (minecraftRuntime != nil || op.Action == minecraftBedrockInstall) && err == nil && steamMatchesSaved(op, snap) {
				snap, err = wire.Get(ctx, row.NodeID, op.Provider, op.RemoteID)
			}
		} else if agentclient.TransportUnavailable(ctx, err) && instancewire.NotDispatched(err) {
			// 连接核验失败时没有调用 instance.save；只恢复原首次保存资格。
			op.SaveSent, op.NodeUnresponsive = false, true
			return fail("savingInstance", "下载已完成，等待原节点恢复；未派发保存")
		} else if instancewire.DefiniteRejection(err) {
			if minecraftRuntime != nil || op.Action == minecraftBedrockInstall {
				st := status.Convert(err)
				text := st.Message()
				if st.Code() == codes.AlreadyExists || strings.HasPrefix(text, "[MC_CREATE_ID_EXISTS]") || text == "createId 对应的实例已存在，未修改定义；请查询原实例" {
					return fail("needsReview", "节点报告原创建编号已有实例；只核查原编号和配置，不重新创建")
				}
				if strings.HasPrefix(text, "[MC_IMAGE_CHANGED]") || strings.HasPrefix(text, "[MC_IMAGE_UNAVAILABLE]") {
					return fail("failed", minecraftFailure(text))
				}
				return fail("failed", "Minecraft 文件已就绪，但节点拒绝保存实例；文件已保留，请检查所选运行环境和实例提供方后重试")
			}
			return fail("failed", "游戏下载已完成，节点拒绝保存实例；文件已保留，请核查原实例及提供方版本")
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	op.NodeUnresponsive = agentclient.TransportUnavailable(ctx, err)
	if err != nil {
		if status.Code(err) != codes.NotFound && !errors.Is(err, instancewire.ErrRegistrationChanged) {
			return fail("savingInstance", "尚未读到原实例保存回执；按原编号核对，不重新创建")
		}
		return fail("needsReview", "游戏下载已完成，实例保存结果未知；只核查原编号，不重新创建")
	}
	if !steamMatchesSaved(op, snap) {
		return fail("needsReview", "原实例的身份、停止状态或启动配置与部署请求不符，请核查原操作")
	}
	op.InstanceID, op.Phase, op.Error = row.InstanceID, "succeeded", ""
	if err = s.writeSteam(ctx, row, *op); err != nil {
		if minecraftRuntime != nil && errors.Is(err, ports.ErrConflict) {
			op.InstanceID = ""
			return fail("needsReview", "原实例已确认保存，但端口存在其他占用；保留原实例和预留，请核查，不要重发")
		}
		return err
	}
	if isMinecraftInstall(op.Action) {
		return nil
	}
	return s.observeDockerPorts(ctx, Record{ID: row.InstanceID, NodeID: op.NodeID, Provider: op.Provider, RemoteID: op.RemoteID, Name: op.Name}, snap)
}

func steamMatchesSaved(op *steamOperation, snap instancewire.Snapshot) bool {
	mode := catalogString(op.Config, "mode")
	before, e1 := catalogConfigDigest(mode, op.Config)
	after, e2 := catalogConfigDigest(mode, snap.Config)
	return snap.ID == op.RemoteID && snap.Name == op.Name && snap.Mode == mode && snap.Revision == 1 && snap.State == "stopped" && snap.RunID == "" && e1 == nil && e2 == nil && before == after
}
