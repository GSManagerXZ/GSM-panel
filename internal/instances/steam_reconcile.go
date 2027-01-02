package instances

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func steamDone(phase string) bool {
	return phase == "failed" || phase == "cancelled" || phase == "succeeded"
}

func (s *Service) runSteam(ctx context.Context) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		rows, err := s.db.DueSteamOperations(ctx)
		s.lifecycleDiagnosticIf(ctx, "读取待核对游戏部署任务失败", err)
		var wg sync.WaitGroup
		slots := make(chan struct{}, 8)
		for _, row := range rows {
			if ctx.Err() != nil {
				break
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				s.lifecycleDiagnosticIf(ctx, "核对原游戏部署操作失败", s.reconcileSteam(ctx, row.ID))
			})
		}
		wg.Wait()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) reconcileSteam(ctx context.Context, id string) error {
	defer s.lock("steam:" + id)()
	row, err := s.db.SteamOperation(ctx, id)
	if err != nil {
		return err
	}
	var op steamOperation
	if err = json.Unmarshal(row.Data, &op); err != nil {
		return err
	}
	if steamDone(row.Status) {
		s.mirrorSteam(ctx, row, op)
		return nil
	}
	if op.SaveSent || op.Phase == "savingInstance" {
		return s.saveSteamInstance(ctx, &row, &op)
	}
	wire := s.deploymentWire(op.registration())
	result, err := wire.Task(ctx, row.NodeID, op.plugin(), steamActions[op.Action].submit, id, op.TaskID)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if op.tracksNodeResponse() && agentclient.TransportUnavailable(ctx, err) {
		op.NodeUnresponsive = true
		op.ReceiptMissingSince = nil
		return s.writeSteam(ctx, &row, op)
	}
	op.NodeUnresponsive = false
	if err != nil || !catalogRemoteID(result.TaskID) || op.TaskID != "" && result.TaskID != op.TaskID {
		if op.Phase == "needsReview" {
			s.mirrorSteam(ctx, row, op)
			return nil
		}
		op.waitTask()
		if errors.Is(err, instancewire.ErrRegistrationChanged) {
			op.unconfirmedTask()
		} else if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) {
			now := s.now().UTC()
			if op.ReceiptMissingSince == nil {
				op.ReceiptMissingSince = &now
			} else if !now.Before(op.ReceiptMissingSince.Add(time.Minute)) {
				op.unconfirmedTask()
			}
		} else {
			op.ReceiptMissingSince = nil
		}
		return s.writeSteam(ctx, &row, op)
	}
	op.ReceiptMissingSince = nil
	op.Progress = nil
	op.TaskID, op.Error = result.TaskID, ""
	switch result.State {
	case "running":
		if result.Queued {
			op.Phase = "pending"
			break
		}
		op.Phase = "running"
		if p := result.Progress; p != nil {
			phase, counted := steamProgressPhase(op.Action, p.Phase)
			if op.Action == minecraftInstall {
				phase, counted = minecraftProgress(p.Phase)
			} else if op.Action == minecraftBedrockInstall {
				phase, counted = minecraftBedrockProgress(p.Phase)
			}
			if phase != "" {
				op.Progress = &SteamProgress{Phase: phase}
				if counted && p.GetTotalBytes() > 0 && p.BytesTransferred <= p.GetTotalBytes() {
					op.Progress.Bytes = strconv.FormatUint(p.BytesTransferred, 10)
					op.Progress.TotalBytes = strconv.FormatUint(p.GetTotalBytes(), 10)
				}
			}
		}
	case "failed":
		op.Phase, op.Error = "failed", steamFailure(op.Action, result.Message)
		if op.Action == minecraftInstall {
			op.Error = minecraftFailure(result.Message)
		} else if op.Action == minecraftBedrockInstall {
			op.Error = minecraftBedrockFailure(result.Message)
		}
		if result.Cancelled {
			op.Phase, op.Error = "cancelled", "节点已确认取消原任务"
		}
	case "succeeded":
		if !steamReceipt(&op, result.Result) {
			op.unconfirmedTask()
			break
		}
		if op.Action == "install" || isMinecraftInstall(op.Action) {
			op.Phase = "savingInstance"
			if err := s.writeSteam(ctx, &row, op); err != nil {
				return err
			}
			return s.saveSteamInstance(ctx, &row, &op)
		}
		op.Phase = "succeeded"
	default:
		if result.TerminalUnknown {
			op.unconfirmedTask()
		} else {
			op.waitTask()
		}
		if op.Action == minecraftInstall && strings.HasPrefix(result.Message, "[MC_HELPER_UNKNOWN]") {
			op.Phase = "needsReview"
			op.Error = "节点未确认原 Minecraft 安装容器已清理；保留目录与端口占用，请核查原任务，不要重发"
		}
	}
	if op.Phase == "succeeded" || op.Phase == "failed" || op.Phase == "cancelled" {
		switch op.Action {
		case "update", "validate", "reinstall":
			if err := s.markStorageReview(ctx, row.InstanceID, row.NodeID, op.RemoteID); err != nil {
				return err
			}
		}
	}
	return s.writeSteam(ctx, &row, op)
}

func (op *steamOperation) waitTask() {
	op.Phase, op.Error = "running", "暂时无法读取原节点任务；连接恢复后按原编号查询，不会重发"
	if op.TaskID == "" {
		op.Phase = "pending"
	}
}

func (op *steamOperation) unconfirmedTask() {
	if op.Action == "probe" || op.Action == "auth" {
		op.Phase, op.Error = "failed", "节点已无法确认原任务结果；请刷新 SteamCMD 或账号状态后重新操作"
		return
	}
	op.Phase, op.Error = "needsReview", "节点无法确认已派发操作的结果；保留原记录和占用，不会重发"
}

func steamReceipt(op *steamOperation, out map[string]any) bool {
	switch op.Action {
	case minecraftInstall:
		return minecraftReceipt(op, out)
	case minecraftBedrockInstall:
		return minecraftBedrockReceipt(op, out)
	case "auth":
		account, _ := out["account"].(map[string]any)
		id := catalogString(account, "accountId")
		if out["cacheVerified"] != true || !catalogRemoteID(id) || op.AccountID != "" && op.AccountID != id {
			return false
		}
		op.AccountID = id
		return true
	case "probe":
		return out["ready"] == true && out["platform"] == op.Platform
	case "deleteAccount":
		return out["deleted"] == true && out["accountId"] == op.AccountID
	default:
		account, ok := out["accountId"]
		if !(ok && (account == nil && op.AccountID == "" || account == op.AccountID) && out["completed"] == true && out["appId"] == op.AppID && catalogPathKey(op.Platform, catalogString(out, "directory")) == catalogPathKey(op.Platform, op.Directory)) {
			return false
		}
		layout, present := out["directoryLayout"]
		if present != (op.DirectoryLayout != "") || present && layout != op.DirectoryLayout {
			return false
		}
		// 分支是可选回执：旧节点不返回时沿用请求值；本次带了分支且回执有值时必须一致，
		// 否则目录里的文件可能不是所选分支。本次未带分支时只采纳合法的回执值。
		if branch, ok := out["branch"].(string); ok && branch != "" {
			if op.Branch != "" {
				if branch != op.Branch {
					return false
				}
			} else if validSteamBranch(branch) {
				op.Branch = branch
			}
		}
		return true
	}
}

// 任务卡只保存固定阶段。能否输入以原任务的实时挑战为准。
func steamProgressPhase(action, phase string) (string, bool) {
	if text := (map[string]string{
		"checkingSteamCMD":    "正在检查 SteamCMD 更新",
		"downloadingSteamCMD": "正在下载 SteamCMD 更新",
		"installingSteamCMD":  "正在安装 SteamCMD 更新",
		"loadingSteamAPI":     "正在加载 Steam API",
		"unloadingSteamAPI":   "正在卸载 Steam API，等待进程退出",
		"probing":             "正在检测 SteamCMD 启动",
		"verifyingCache":      "正在验证此节点能否复用登录状态",
		"connecting":          "正在连接 Steam",
	})[phase]; text != "" {
		return text, false
	}
	if action == "install" {
		switch phase {
		case "connectingForVerification":
			return "正在为校验连接 Steam", false
		case "waitingForVerification":
			return "已连接 Steam，等待校验进度", false
		}
	}
	switch action {
	case "auth":
		return map[string]string{
			"authenticating":     "正在等待 Steam 返回登录结果",
			"waitingForInput":    "正在等待认证应答，请查看当前认证窗口",
			"waitingForApproval": "请在 Steam 手机应用中确认本次登录",
		}[phase], false
	case "install", "update", "validate", "reinstall":
		if phase == "checkingInstances" {
			return "正在核对实例状态和部署目录", false
		}
		return map[string]string{
			"downloading":   "正在下载游戏",
			"verifying":     "正在校验游戏文件",
			"preallocating": "正在分配空间",
			"preparing":     "正在准备游戏文件",
			"committing":    "正在写入游戏文件",
		}[phase], true
	}
	return "", false
}

func steamExitMessage(text, message string) string {
	const marker = "（退出码 "
	if i := strings.LastIndex(message, marker); i >= 0 {
		if number, _, found := strings.Cut(message[i+len(marker):], "）"); found {
			if code, err := strconv.ParseInt(number, 10, 32); err == nil {
				return fmt.Sprintf("%s（退出码 %d）", text, code)
			}
		}
	}
	return text
}

func steamToolFailure(message string) string {
	switch {
	case strings.Contains(message, "[STEAM_LINUX_RUNTIME]"):
		return "节点无法执行 Linux SteamCMD；请检查 32 位系统运行库、SteamCMD 文件及执行权限后重试"
	case strings.HasPrefix(message, "[STEAM_CONFIG_CHANGED]"):
		return steamToolConfigChanged
	case strings.HasPrefix(message, "[STEAM_SELF_UPDATE_UNSUPPORTED]"):
		return steamToolHelperOld
	case strings.HasPrefix(message, "[STEAM_NOT_INITIALIZED]"):
		return steamToolNotInit
	case strings.HasPrefix(message, "[STEAM_CONFIG_CONFLICT]"):
		return steamToolConfigClash
	default:
		return ""
	}
}

// 只映射可识别的原因，SteamCMD 输出和 RPC 原文不会写入面板。
func steamFailure(action, message string) string {
	if reason := steamToolFailure(message); reason != "" {
		return reason
	}
	switch {
	case strings.HasPrefix(message, "[STEAM_DIRECTORY_DENIED]"):
		return "节点服务账号无权访问或创建部署目录。请检查各级父目录的通行权限和目标位置的读写权限，或换用可写目录后重试"
	case strings.HasPrefix(message, "[STEAM_DISK_FULL]"):
		return steamExitMessage("SteamCMD 报告磁盘空间不足；请检查 SteamCMD 工作目录和游戏目录所在磁盘，释放空间后重试。已下载文件保留", message)
	case strings.HasPrefix(message, "[STEAM_DISK_WRITE]"):
		return steamExitMessage("SteamCMD 报告磁盘写入失败；请检查磁盘状态、可用空间和写入权限后重试。已下载文件保留", message)
	case strings.HasPrefix(message, "[STEAM_ACCESS_DENIED]"):
		return steamExitMessage("SteamCMD 报告访问被拒绝；请检查 SteamCMD 工作目录及游戏目录的权限后重试。已下载文件保留", message)
	case strings.Contains(message, "Permission denied (os error 13)") || strings.Contains(message, "Access is denied. (os error 5)"):
		return "操作系统拒绝了节点服务账号的访问。请核查部署目录及其父目录、工具目录和节点数据目录权限后重试"
	case strings.HasPrefix(message, "[STEAM_START_FAILED]") || strings.Contains(message, "无法启动节点私有 SteamCMD 会话"):
		return "节点无法启动 SteamCMD 私有会话。请核对部署插件版本、程序执行权限及进程限制后重试"
	case strings.HasPrefix(message, "[STEAM_PROBE_FAILED]") || strings.Contains(message, "启动检测返回非零退出码"):
		return "SteamCMD 启动检测未通过。请检查工具安装是否完整、能否完成自更新后重试"
	case action == "auth" && strings.HasPrefix(message, "[STEAM_LOGIN_CREDENTIALS_INVALID]"):
		return "Steam 账号或密码错误。请核对 Steam 登录名和密码后重新发起认证"
	case strings.HasPrefix(message, "[STEAM_AUTH_PROCESS_FAILED]"):
		return "SteamCMD 认证进程异常结束，未确认本次登录或缓存；请核对节点 SteamCMD 工具和原任务状态，再用新操作重新认证"
	case strings.HasPrefix(message, "[STEAM_AUTH_REJECTED]"):
		return "SteamCMD 未确认本次登录成功；请核对认证信息和 Steam Guard 状态，并用新操作重新认证"
	case strings.HasPrefix(message, "[STEAM_CHALLENGE_EXPIRED]"):
		return "本次 Steam 验证已过期，请重新认证，不要重复提交之前的验证码"
	case strings.HasPrefix(message, "[STEAM_PROMPT_UNSUPPORTED]"):
		return "节点无法识别 SteamCMD 的认证提示，已停止输入。请核对 SteamCMD 和插件版本后重新认证"
	case strings.HasPrefix(message, "[STEAM_CONNECTION_FAILED]"):
		return "SteamCMD 未能连接 Steam，请检查节点网络和 Steam 服务状态后重试"
	case strings.HasPrefix(message, "[STEAM_NATIVE_CHECK_FAILED]"):
		return "原生进程插件未确认目标目录可用。请核查插件、实例停止状态和目录占用后重试"
	case strings.HasPrefix(message, "[STEAM_DOCKER_CHECK_FAILED]"):
		return "Docker 插件未确认目标目录可用。请核查插件、容器状态和挂载占用后重试"
	case strings.HasPrefix(message, "[STEAM_LAYOUT_MISMATCH]"):
		return "部署目录布局与原实例不符，未清理或写入文件；请核对面板和节点插件版本，不要手动移动目录"
	case strings.HasPrefix(message, "[STEAM_APP_MANIFEST_BRANCH_REQUIRED]"):
		return "无法确认旧 Steam 游戏文件清单的分支，未移出清单或启动下载；请明确选择原分支或默认分支后重新提交"
	case strings.HasPrefix(message, "[STEAM_APP_MANIFEST_MOVE_FAILED]"):
		return "节点未能安全移出旧 Steam 游戏文件清单，未开始下载；请检查清单所在目录的访问权限和备份状态，再按原任务核对"
	case strings.HasPrefix(message, "[STEAM_BRANCH_MISMATCH]"):
		return "目标 Steam 分支未生效（所选分支不存在或当前账号无权访问）"
	case strings.HasPrefix(message, "[STEAM_MISSING_CONFIGURATION]"):
		return steamExitMessage("SteamCMD 报告游戏配置缺失（Missing configuration），未完成下载或校验；已下载文件保留。请稍后重试，若仍失败请核查该游戏的 Steam 服务端配置", message)
	case strings.HasPrefix(message, "[STEAM_INSTALL_FAILED]") || strings.Contains(message, "SteamCMD 下载或校验失败（退出码"):
		return steamExitMessage("SteamCMD 已启动，但下载或校验失败，具体原因未确认；已下载文件不自动清理", message)
	case strings.Contains(message, "STEAM_NO_SUBSCRIPTION"):
		return steamExitMessage("此账号没有该游戏的下载许可，请显式选择有权的 Steam 账号", message)
	case strings.Contains(message, "STEAM_AUTH_REQUIRED"):
		return "Steam 登录已失效，请重新认证该节点账号"
	case strings.Contains(message, "超时"):
		return "SteamCMD 等待超时，请核查网络及认证挑战后重试"
	case strings.Contains(message, "原对象身份") || strings.Contains(message, "没有足够证据"):
		return "未证实原目录身份或独占归属，节点拒绝清理，请核查原目录"
	case strings.Contains(message, "已有 Steam 部署回执"):
		return "目录已有部署回执，请核查原实例，不要再次首次安装"
	case strings.Contains(message, "重叠") || strings.Contains(message, "占用"):
		return "目标或工具目录重叠或正在使用，请核查后重试"
	case strings.Contains(message, "挑战") || strings.Contains(message, "回显"):
		return "Steam 认证挑战过期、被拒绝或未能安全识别，请重新认证"
	case action == "auth":
		return "未能确认 Steam 登录及缓存复用，请检查账号授权和节点网络后重新认证"
	case action == "probe":
		return "节点 SteamCMD 执行探测失败，请核查工具目录、权限和网络后重试"
	case action == "deleteAccount":
		return "节点未完成账号缓存删除，请核实账号及在途任务后重试"
	case action == "reinstall":
		return "重装清理或下载失败，目录可能已部分变更，请核查原任务和备份"
	default:
		return "节点未完成 SteamCMD 下载或校验，请核查原任务、目录权限和网络；已有文件不自动清理"
	}
}

func (s *Service) writeSteam(ctx context.Context, row *store.SteamRow, op steamOperation) error {
	persist, cancel := operationPersist(ctx)
	defer cancel()
	op.SteamView = op.view()
	b, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if !bytes.Equal(b, row.Data) {
		row.Data, row.Status = b, op.Phase
		if op.Phase == "succeeded" && op.Template != nil {
			tpl, err := s.templateDeploymentRow(&op)
			if err != nil {
				return err
			}
			if err := s.db.FinishTemplateDeployment(persist, *row, tpl); err != nil {
				return err
			}
		} else if op.Phase == "succeeded" && row.InstanceID != "" {
			var creation []byte
			var port *store.DeployPortResult
			if op.Action == "install" || isMinecraftInstall(op.Action) {
				rec := Record{ID: row.InstanceID, RemoteID: op.RemoteID, NodeID: op.NodeID, NodeName: op.NodeName, Name: op.Name, Provider: op.Provider, Mode: catalogString(op.Config, "mode"), State: "stopped", Version: 1, Revision: 1, WorkDir: op.Directory, Directories: []Directory{{Path: op.Directory}}}
				if isMinecraftInstall(op.Action) {
					rec.GamePresetID, rec.StopInput = "builtin:"+deploymentMinecraftPreset(op.Minecraft.Core), minecraftStopInput
					if op.Minecraft.Runtime != nil {
						rec.StopInput, rec.Ports = op.Minecraft.StopInput, op.Minecraft.Ports
						_, rec.Directories = catalogReferences(op.Platform, op.Config, &Directory{Path: op.Directory})
						if rec.Ports != nil {
							settings := *rec.Ports
							settings.Digest, err = catalogConfigDigest(rec.Mode, op.Config)
							if err != nil {
								return err
							}
							rec.Ports = &settings
						}
						port = &store.DeployPortResult{Target: portTarget(rec), Assignments: savedPorts(rec).Assignments, Bindings: ports.DockerBindings(op.Config)}
					}
				} else {
					rec.MarketGameID, rec.MarketGameName = op.MarketID, op.GameName
					rec.SteamAccountID, rec.SteamBranch, rec.SteamDirectory, rec.SteamAppID, rec.SteamPorts = op.AccountID, op.Branch, op.Directory, op.AppID, op.Ports
					rec.SteamDirectoryLayout = op.DirectoryLayout
					rec.SteamCatalogSHA256 = op.CatalogSHA256
				}
				creation, err = json.Marshal(rec)
				if err != nil {
					return err
				}
			}
			if err := s.db.FinishSteamGame(persist, *row, op.Provider, op.RemoteID, creation, op.AccountID, op.Branch, port); err != nil {
				return err
			}
		} else {
			ok, err := s.db.UpdateSteamOperation(persist, *row)
			if err != nil {
				return err
			}
			if !ok {
				return store.ErrSteamBusy
			}
		}
		row.Revision++
		if steamDone(op.Phase) {
			spec := steamActions[op.Action]
			code, label, target := spec.code, spec.label, strings.Join([]string{op.NodeID, row.InstanceID, op.MarketID, op.AccountID, op.OperationID}, "/")
			if op.Template != nil {
				// 模板部署没有实例身份；审计以原操作、节点和模板对象核对结果。
				code, label, target = "deployAsInstanceTemplate", "部署为实例模板", strings.Join([]string{op.NodeID, op.Template.ID, op.OperationID}, "/")
			}
			if op.DeleteAppManifest {
				label += "（选中删除 Steam 游戏文件清单）"
			}
			outcome := "failure"
			if op.Phase == "succeeded" {
				outcome = "success"
			} else if op.Phase == "cancelled" {
				outcome = "cancelled"
			}
			s.record(persist, Actor{User: op.User, IP: op.IP, ViaMCP: op.ViaMCP || op.Minecraft != nil && op.Minecraft.ViaMCP}, code, label+"："+strings.TrimSpace(op.NodeName+" "+op.GameName+" "+op.Name), target, outcome)
			s.changed()
		}
	}
	s.mirrorSteam(persist, *row, op)
	return nil
}

func (s *Service) mirrorSteam(ctx context.Context, row store.SteamRow, op steamOperation) {
	if row.MirroredRevision == row.Revision {
		return
	}
	spec := steamActions[op.Action]
	label := spec.label
	if op.Template != nil {
		label = "部署为实例模板"
	}
	title := []rune(strings.TrimSpace(label + "：" + op.NodeName + " " + op.Name))
	key, kind := "steam:"+row.ID, "steam."+strings.ToLower(op.Action)
	if isMinecraftInstall(op.Action) {
		key, kind = "minecraft:"+row.ID, "minecraft.install"
	}
	update := store.ExternalTaskUpdate{ExternalKey: key, OwnerID: row.OwnerID, TaskType: kind, Title: string(title[:min(len(title), 240)]), Status: "running", Message: "正在核对节点任务"}
	switch op.Phase {
	case "pending":
		update.Status, update.Message = "queued", "已受理，等待节点调度"
	case "savingInstance":
		update.Message = "下载已确认，正在保存实例"
		if op.Template != nil {
			update.Message = "下载已确认，正在登记实例模板"
		}
		if op.Error != "" {
			update.Message = op.Error
		}
	case "needsReview":
		update.Message = op.Error
	case "failed", "cancelled":
		update.Status, update.Error, update.Message = "failed", op.Error, ""
	case "succeeded":
		update.Status, update.Progress, update.Message = "succeeded", 100, "操作已完成"
	default:
		if p := op.Progress; p != nil {
			update.Message = p.Phase
			b, _ := strconv.ParseUint(p.Bytes, 10, 64)
			t, _ := strconv.ParseUint(p.TotalBytes, 10, 64)
			if t > 0 && b <= t {
				update.Progress = min(99, int(float64(b)*100/float64(t)))
				update.Message += fmt.Sprintf("（%d/%d 字节）", b, t)
			}
		}
	}
	if (op.Phase == "pending" || op.Phase == "running") && op.Error != "" {
		update.Message = op.Error
	}
	if op.view().NodeUnresponsive {
		update.Message += " · 节点无响应"
	}
	update.Message = strings.TrimSpace(update.Message + " 操作编号：" + row.ID)
	s.lifecycleDiagnosticIf(ctx, "同步游戏部署任务卡失败，稍后只重试同步", s.db.SyncSteamTask(ctx, row, update))
}
