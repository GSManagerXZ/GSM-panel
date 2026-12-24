package environments

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const environmentReceiptWindow = time.Minute

func (s *Service) Run(ctx context.Context) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		rows, err := s.db.DueEnvironments(ctx, time.Now())
		if err != nil && ctx.Err() == nil {
			s.logger.Error("读取待核对环境操作失败")
		}
		var wg sync.WaitGroup
		slots := make(chan struct{}, 6)
		for _, r := range rows {
			if ctx.Err() != nil {
				break
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				if err := s.reconcile(ctx, r); err != nil && ctx.Err() == nil && !errors.Is(err, store.ErrEnvironmentClaim) {
					s.logger.Warn("原环境任务对账或卡片同步失败，稍后只重查", "operationId", r.ID)
				}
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

func (s *Service) reconcile(ctx context.Context, row store.EnvironmentOperation) error {
	op, err := readOperation(row)
	if err != nil {
		return err
	}
	now := time.Now()
	next := now.Add(2 * time.Second)
	if !row.Terminal {
		n, err := s.db.Node(ctx, row.NodeID)
		if errors.Is(err, store.ErrNodeNotFound) || err == nil && n.Registration != row.Registration {
			row.Terminal = true
			op.Phase, op.Error, op.Message = "failed", "原节点已解除登记，无法确认结果；请在原节点核对任务和安装清单", ""
		} else if err != nil {
			return err
		} else {
			wire := s.wire.ForRegistration(row.Registration)
			plugin, action := op.action()
			result, err := wire.Task(ctx, row.NodeID, plugin, action, row.ID, op.TaskID)
			op.Bytes, op.TotalBytes, op.Message, op.Error = "", "", "", ""
			if err != nil || !isUUID(result.TaskID) {
				settleMissing := !now.Before(op.StartedAt.Add(environmentReceiptWindow)) || op.Action != "remove" && op.TaskID != ""
				if status.Code(err) == codes.NotFound && !instancewire.NotDispatched(err) && settleMissing {
					op.Phase, op.Error = "failed", "在线节点已查不到原任务，不能确认操作结果；刷新实际清单后可重新操作"
				} else {
					op.awaitReceipt("暂时无法读取原任务；连接恢复后按原编号查证，不会重发")
					next = now.Add(8 * time.Second)
				}
			} else {
				op.TaskID = result.TaskID
				switch result.State {
				case "running":
					op.VerifyUntil = nil
					op.Phase, op.Message = "running", "节点正在执行原环境任务"
					if result.Queued {
						op.Phase, op.Message = "pending", "节点已受理，等待调度"
					} else {
						projectProgress(&op, result)
					}
					if !result.Queued && op.Mode == "challenge" && !op.ChallengeTried && (result.Progress == nil || result.Progress.GetPhase() == "awaitingKey" || result.Progress.GetPhase() == "resolving") {
						if err := s.provideStarKey(ctx, wire, &row, &op); err != nil {
							s.logger.Debug("星辰短时应答未确认；不重发已认领应答", "operationId", row.ID)
						}
					}
				case "failed":
					op.Phase = "failed"
					switch {
					case result.Cancelled:
						op.Phase, op.Error = "cancelled", "节点已确认取消本次操作"
					case op.Action == "remove" && (strings.Contains(result.Message, "[JDK_OUTCOME_UNKNOWN]") || strings.Contains(result.Message, "[IMAGE_OUTCOME_UNKNOWN]")):
						op.Phase, op.Error = "needsReview", "节点未确认卸载结果，请核对原任务和实际清单，不要重发"
						next = time.Now().Add(15 * time.Second)
					case op.Action == "remove":
						op.Error = removeFailure(result.Message)
					default:
						op.Error = failure(op.Kind, result.Message)
					}
				case "succeeded":
					verified, inventoryUnavailable := s.acceptResult(ctx, wire, n, &op, result.Result)
					switch {
					case verified:
						op.Phase = "succeeded"
					case inventoryUnavailable:
						op.VerifyUntil = nil
						op.awaitReceipt("原任务已返回，暂时无法读取节点环境清单；连接恢复后继续核实")
						next = now.Add(8 * time.Second)
					default:
						if op.VerifyUntil == nil {
							until := now.Add(environmentReceiptWindow)
							op.VerifyUntil = &until
						}
						switch {
						case now.Before(*op.VerifyUntil):
							op.awaitReceipt("原任务已返回，正在核实节点环境清单，不会重发")
						case op.Action == "remove":
							op.Phase, op.Error = "needsReview", "原卸载回执与实际清单未能核实；不会重新卸载"
						default:
							op.Phase, op.Error = "failed", "原任务已结束，但未核实安装结果；请刷新实际清单后再决定是否操作"
						}
						next = now.Add(8 * time.Second)
					}
				default:
					switch {
					case result.TerminalUnknown && op.Action == "remove":
						op.Phase, op.Error = "needsReview", "节点结束了原卸载任务但不能确认清理结果；请核对实际清单，不要重发"
					case result.TerminalUnknown:
						op.Phase, op.Error = "failed", "节点已结束原任务但未确认安装结果；刷新实际清单后可重新操作"
					default:
						op.awaitReceipt("节点尚未提供原任务终态；将继续查询，不会重发")
					}
					next = now.Add(15 * time.Second)
				}
			}
		}
		if err := s.save(ctx, &row, op, next); err != nil {
			return err
		}
	}
	if err := s.syncTask(ctx, row, op); err != nil {
		return err
	}
	if row.Terminal {
		if err := s.auditTerminal(ctx, row, op); err != nil {
			return err
		}
	}
	return s.db.MarkEnvironmentMirrored(ctx, row, next)
}

func (op *operation) awaitReceipt(message string) {
	op.Phase, op.Message = "running", message
	if op.TaskID == "" {
		op.Phase = "pending"
	}
}

func (s *Service) provideStarKey(ctx context.Context, wire *instancewire.Service, row *store.EnvironmentOperation, op *operation) error {
	// 清除或替换可等待已开始的短时应答，不会把旧 Key 交给下一次下载。
	s.key.mu.RLock()
	defer s.key.mu.RUnlock()
	return wire.ProvideStarKey(ctx, row.NodeID, op.TaskID, func() (string, error) {
		actor, err := s.db.InstanceUser(ctx, row.OwnerID)
		if err != nil || actor.Role != "admin" {
			return "", err
		}
		value, err := s.key.read()
		if err != nil || value == "" {
			return "", err
		}
		op.ChallengeTried = true
		if err := s.save(ctx, row, *op, time.Now().Add(10*time.Second)); err != nil {
			op.ChallengeTried = false
			return "", err
		}
		return value, nil
	})
}

func (s *Service) acceptResult(ctx context.Context, wire *instancewire.Service, n store.Node, op *operation, out map[string]any) (verified, inventoryUnavailable bool) {
	if op.Kind == steamcmdKind {
		directory := text(out, "steamcmdDirectory")
		if out["installed"] != true || directory == "" {
			return false, false
		}
		caps, err := wire.Declarations(ctx, n.ID)
		if err != nil {
			return false, true
		}
		steamcmd := readSteamcmd(ctx, wire, n, caps)
		if steamcmd.readFailed {
			return false, true
		}
		if steamcmd.State != "installed" || !steamcmd.managed || steamcmd.Directory != directory {
			return false, false
		}
		op.Message = "已核实目标节点的受管 SteamCMD 安装"
		return true, false
	}
	if op.Kind == "java" {
		if op.Action == "remove" {
			if out["removed"] != true || text(out, "environmentId") != op.Target {
				return false, false
			}
			rows, ok := javaInstallations(ctx, wire, n.ID, op.Platform, op.ID)
			if !ok {
				return false, true
			}
			if slices.ContainsFunc(rows, func(item installation) bool { return item.ID == op.Target }) {
				return false, false
			}
			op.Message = "已核实受管 JDK 卸载，未更改系统 Java"
			return true, false
		}
		result, _ := out["installation"].(map[string]any)
		item, ok := decodeInstallation(result, op.Platform)
		chanName, why := text(out, "downloadChannel"), text(out, "fallbackReason")
		if !ok || item.State != "ready" || (Target{item.Provider, item.Major, item.Channel}) != op.JDK || !slices.Contains([]string{"existing", "public", "accelerated"}, chanName) || chanName == "accelerated" && op.Mode != "challenge" {
			return false, false
		}
		list, err := wire.Call(ctx, n.ID, instancewire.Java, "java.list", op.ID, nil)
		var rows []map[string]any
		if err != nil || !decode(list["installations"], &rows) {
			return false, true
		}
		if !slices.ContainsFunc(rows, func(r map[string]any) bool { v, ok := decodeInstallation(r, op.Platform); return ok && v == item }) {
			return false, false
		}
		op.DownloadChannel = chanName
		if chanName == "public" && slices.Contains([]string{"noKey", "plaintext", "challengeExpired", "sessionUnavailable", "acceleratorUnavailable"}, why) {
			op.FallbackReason = why
		}
		messages := map[string]string{"public": "JDK 已就绪，使用公开下载通道", "accelerated": "JDK 已就绪，使用星辰加速通道", "existing": "已核实节点已有此 JDK"}
		op.Message = messages[chanName]
		if why := fallbackLabel(op.FallbackReason); why != "" {
			op.Message += "（" + why + "）"
		}
		return true, false
	}
	ix := slices.IndexFunc(images, func(i projectImage) bool { return i.ID == op.Target })
	if ix < 0 {
		return false, false
	}
	reference, id := text(out, "reference"), text(out, "id")
	// 旧任务可能回报带域名的同一标签；仍拒绝不同仓库或标签的回执。
	if !sameDockerTag(reference, images[ix].Reference) || !imageDigest.MatchString(id) {
		return false, false
	}
	if op.Action == "remove" {
		if out["removed"] != true || text(out, "engineId") != op.Engine || id != op.ExpectedImageID {
			return false, false
		}
	} else if text(out, "platform") != "linux/amd64" {
		return false, false
	}
	updated, updateConfirmed := out["updated"].(bool)
	if op.Action == "update" && (!updateConfirmed || out["alreadyInstalled"] != true) {
		return false, false
	}
	caps, err := wire.Declarations(ctx, n.ID)
	if err != nil {
		return false, true
	}
	d := s.readDocker(ctx, wire, n, caps)
	i := d.image(op.Target)
	if d.Status != "ready" || i == nil {
		return false, true
	}
	if op.Engine != d.engine {
		return false, false
	}
	if op.Action == "remove" {
		if i.Status != "missing" {
			return false, false
		}
		op.Message = "已核实项目镜像标签移除，未删除容器或卷"
		return true, false
	}
	if i.ImageID != id {
		return false, false
	}
	op.ImageID = id
	var digests []string
	if decode(out["digests"], &digests) {
		repo, _, _ := strings.Cut(reference, ":")
		for _, r := range digests {
			name, hash, ok := strings.Cut(r, "@")
			if ok && sameDockerTag(name, repo) && imageDigest.MatchString(hash) {
				op.Digests = append(op.Digests, r)
			}
		}
	}
	switch {
	case op.Action == "update" && updated:
		op.Message = "项目镜像已更新；未重建现有容器"
	case op.Action == "update":
		op.Message = "已重新拉取，镜像 ID 未变化；未重建现有容器"
	case out["alreadyInstalled"] == true:
		op.Message = "已核实节点已有的项目镜像，未拉取更新"
	default:
		op.Message = "项目镜像已安装并核实平台"
	}
	return true, false
}

func projectProgress(op *operation, result instancewire.TaskResult) {
	p := result.Progress
	if p == nil {
		return
	}
	label := map[string]string{"resolving": "正在读取发行资产", "awaitingKey": "正在尝试获取星辰加速授权", "downloading": "正在下载", "extracting": "正在解包", "initializing": "正在初始化 SteamCMD", "probing": "正在探测 SteamCMD", "verifying": "正在校验安装结果", "publishing": "正在发布安装结果", "pulling": "Docker 正在拉取镜像"}[p.GetPhase()]
	if label != "" {
		op.Message = label
	}
	if p.GetPhase() == "downloading" {
		bytes, total := p.GetBytesTransferred(), p.GetTotalBytes()
		if total > 0 && bytes <= total {
			op.TotalBytes = strconv.FormatUint(total, 10)
		}
		if bytes > 0 || op.TotalBytes != "" {
			op.Bytes = strconv.FormatUint(bytes, 10)
		}
	}
}

func fallbackLabel(reason string) string {
	return map[string]string{"noKey": "未配置加速 Key", "plaintext": "节点使用明文连接，未发送 Key", "challengeExpired": "加速挑战已失效", "sessionUnavailable": "未获得加速会话", "acceleratorUnavailable": "加速下载不可用"}[reason]
}

func failure(kind, message string) string {
	// 只投影已知原因，不能将上游 URL、凭据、路径或错误原文写入面板。
	if kind == steamcmdKind {
		if strings.Contains(message, "[STEAM_LINUX_RUNTIME]") {
			return "节点无法启动 Linux SteamCMD，未发布；请检查 32 位系统运行库及执行权限后重试"
		}
		if strings.Contains(message, "[STEAM_INSTALL_DOWNLOAD]") && strings.Contains(message, "network.egress 未就绪或不兼容") {
			return "目标节点的出站联网插件未就绪或不兼容，请安装、启用或升级后重试"
		}
		for mark, label := range map[string]string{
			"[STEAM_CONFIG_CHANGED]":   "节点 SteamCMD 配置已变化，未安装；请刷新后重新确认",
			"[STEAM_INSTALL_BUSY]":     "节点已有安装任务或无法取得安装锁，请核对原任务和目录权限后再操作",
			"[STEAM_INSTALL_SOURCE]":   "安装前的 SteamCMD 来源核查失败，请检查节点插件配置和目录权限后刷新",
			"[STEAM_INSTALL_DOWNLOAD]": "下载 SteamCMD 失败，请检查目标节点到 Valve 下载服务的连接及磁盘后重试",
			"[STEAM_INSTALL_ARCHIVE]":  "SteamCMD 安装包校验或解包失败，未发布；请检查节点磁盘后重试",
			"[STEAM_INSTALL_INIT]":     "SteamCMD 首次初始化未完成，请检查目标节点网络和执行权限后重试",
			"[STEAM_INSTALL_VERIFY]":   "SteamCMD 未通过安装校验，请检查目标节点系统兼容性、网络及执行权限后重试",
			"[STEAM_INSTALL_PUBLISH]":  "节点无法发布 SteamCMD，请检查安装目录权限及磁盘后重试",
		} {
			if strings.Contains(message, mark) {
				return label
			}
		}
		return "节点未确认 SteamCMD 安装完成，请先核对原任务和实际环境状态"
	}
	if kind == "docker" {
		switch {
		case strings.Contains(message, "[IMAGE_MISSING]"):
			return "更新前节点已找不到目标标签，请刷新后选择安装镜像"
		case strings.Contains(message, "[IMAGE_ENGINE]"):
			return "目标 Docker Engine 的身份或平台已变化，请重新检测节点后再操作"
		case strings.Contains(message, "[IMAGE_BUSY]"):
			return "节点已有镜像拉取任务或无法加锁，请先核对原任务"
		}
		for mark, label := range map[string]string{
			"镜像源未找到该标签":         "镜像源未找到该标签，请核对发布状态或镜像加速器后重试",
			"镜像源连接或 TLS":        "镜像源连接或 TLS 校验失败，请检查网络与加速器后重试",
			"仓库拒绝访问":            "镜像仓库拒绝访问，请核对仓库权限后重试",
			"不是 linux/amd64":    "已存在的本地标签不是 linux/amd64；未替换该镜像，请在本机核查",
			"未提供匹配 linux/amd64": "镜像源未提供 linux/amd64 版本，请核对发布情况",
			"Permission denied": "Docker 没有访问权限，请核对本机安装入口的授权后重试",
		} {
			if strings.Contains(message, mark) {
				return label
			}
		}
		return "节点未完成镜像拉取，请核对本机 Docker、镜像源与原任务后重试"
	}
	switch {
	case strings.Contains(message, "正在安装或无法加锁"), strings.Contains(message, "JDK 已在安装"):
		return "同一 JDK 正在安装或节点无法加锁，请核对原任务及目录权限后再操作"
	case strings.HasPrefix(message, "[JDK_PREPARE]"):
		return "节点无法准备 JDK 安装目录，请检查目录权限和磁盘后重试"
	case strings.HasPrefix(message, "[JDK_RESOLVE]"):
		return "节点未能解析匹配的 JDK 发行资产，请核对发行源、版本和通道后重试"
	case strings.HasPrefix(message, "[JDK_DOWNLOAD]"):
		if strings.Contains(message, "摘要") {
			return "JDK 长度或摘要校验失败，请核对下载源后重试"
		}
		return "JDK 下载失败，请检查节点到所选下载源的连接及磁盘后重试"
	case strings.HasPrefix(message, "[JDK_ARCHIVE]"):
		return "JDK 归档解包失败，未发布到节点；请核对安装插件、发行包和磁盘后重试"
	case strings.HasPrefix(message, "[JDK_VERIFY]"):
		return "JDK 解包后未通过校验，未发布到节点；请核对发行包、系统兼容性和执行权限后重试"
	case strings.HasPrefix(message, "[JDK_PUBLISH]"):
		return "JDK 已通过校验，但无法发布到安装目录；请核对节点目录权限及磁盘后重试"
	case message == "No such file or directory (os error 2)":
		return "节点报告安装所需文件或目录不存在，旧插件未记录失败阶段；请更新 Java 插件后重试"
	case strings.Contains(message, "摘要"):
		return "JDK 长度或摘要校验失败，请核对下载源后重试"
	case strings.Contains(message, "归档"):
		return "JDK 归档未通过校验或解包失败，请核对来源及磁盘后重试"
	case strings.Contains(message, "JDK 下载"):
		return "JDK 下载失败，请核对节点到所选下载源的连接后重试"
	default:
		return "节点未完成 JDK 安装，请核对发行资产、网络、磁盘和原任务后重试"
	}
}

func removeFailure(message string) string {
	for _, item := range []struct{ mark, text string }{
		{"[JDK_BOUND]", "该 JDK 仍绑定到原生实例，请先解除绑定，再核对原运行是否已停止"},
		{"[JDK_IN_USE]", "仍有运行代次正在使用该 JDK，请停止对应实例并等待退出后再试"},
		{"[JDK_USAGE_UNKNOWN]", "节点无法确认旧运行代次或后台进程已退出，未卸载；请核对绑定和运行状态，必要时安排宿主重启后重试"},
		{"[JDK_BUSY]", "该 JDK 有进行中的安装或维护任务，请先核对原任务"},
		{"[JDK_GUARD_UNAVAILABLE]", "无法核实 JDK 使用保护，未卸载；请核对原生 Runner 的版本和状态"},
		{"[JDK_NOT_MANAGED]", "未找到可核实的受管 JDK，未卸载；请刷新安装清单"},
		{"[IMAGE_IN_USE]", "镜像仍被容器或实例引用，未卸载；请检查引用，系统不会强制移除"},
		{"[IMAGE_ENGINE]", "目标 Docker Engine 身份或平台已变化，未卸载；请刷新后重新确认"},
		{"[IMAGE_CHANGED]", "标签指向的镜像已变化，未卸载；请刷新并核对镜像 ID"},
		{"[IMAGE_MISSING]", "节点已找不到该镜像标签，请刷新本地镜像清单"},
		{"[IMAGE_BUSY]", "该镜像已有维护任务或无法加锁，请先核对原任务"},
		{"[IMAGE_UNAVAILABLE]", "无法核实本地镜像或容器清单，未卸载；请检查 Docker 后刷新"},
	} {
		if strings.Contains(message, item.mark) {
			return item.text
		}
	}
	return "节点未完成卸载，请先核对原任务和实际清单"
}

func (op operation) title() (code, label string) {
	if op.Kind == steamcmdKind {
		return "installNodeSteamcmd", "安装 SteamCMD：" + op.NodeName
	}
	if op.Kind == "java" {
		if op.Action == "remove" {
			return "uninstallJavaJdk", fmt.Sprintf("卸载 Java JDK：%s · %s", op.NodeName, op.TargetLabel)
		}
		return "installJavaJdk", fmt.Sprintf("安装 Java JDK：%s · %s", op.NodeName, op.Target)
	}
	code, label = "installDockerImage", "安装或核验 Docker 镜像："+op.NodeName
	switch op.Action {
	case "update":
		code, label = "updateDockerImage", "更新 Docker 镜像："+op.NodeName
	case "remove":
		code, label = "removeDockerImage", "卸载 Docker 镜像："+op.NodeName
	}
	for _, i := range images {
		if i.ID == op.Target {
			label += " · " + i.Name
			break
		}
	}
	return code, label
}

func (s *Service) syncTask(ctx context.Context, row store.EnvironmentOperation, op operation) error {
	_, label := op.title()
	update := store.ExternalTaskUpdate{ExternalKey: "environment:" + row.ID, OwnerID: row.OwnerID, TaskType: "environment." + op.Kind, Title: label, Status: "running", Message: op.Message}
	switch op.Phase {
	case "pending":
		update.Status = "queued"
	case "needsReview":
		update.Message = op.Error
		if row.Terminal {
			update.Status, update.Error = "interrupted", op.Error
		}
	case "succeeded":
		update.Status, update.Progress = "succeeded", 100
	case "failed", "cancelled":
		update.Status, update.Error = "failed", op.Error
	}
	if op.TotalBytes != "" {
		b, _ := strconv.ParseUint(op.Bytes, 10, 64)
		t, _ := strconv.ParseUint(op.TotalBytes, 10, 64)
		if t > 0 && b <= t {
			update.Progress = min(99, int(float64(b)*100/float64(t)))
			update.Message += "（" + op.Bytes + "/" + op.TotalBytes + " 字节）"
		}
	} else if op.Bytes != "" {
		update.Message += "（已下载 " + op.Bytes + " 字节）"
	}
	update.Message = strings.TrimSpace(update.Message + " 操作编号：" + row.ID)
	return s.db.SyncEnvironmentTask(ctx, row, update)
}

func (s *Service) auditTerminal(ctx context.Context, row store.EnvironmentOperation, op operation) error {
	if s.audit == nil {
		return nil
	}
	code, label := op.title()
	outcome := "failure"
	switch op.Phase {
	case "succeeded":
		outcome = "success"
	case "cancelled":
		outcome = "cancelled"
	}
	transport := "rest"
	if op.ViaMCP {
		transport = "mcp"
	}
	return s.audit.RecordOnce(ctx, audit.Entry{OccurredAt: time.Now().UTC(), UserID: row.OwnerID, Username: op.Username, RequesterIP: op.IP,
		Operation: code, OperationLabel: label, TargetID: op.NodeID + "/" + op.Target + "/" + row.ID, Outcome: outcome, Transport: transport, DurationMS: time.Since(op.StartedAt).Milliseconds()})
}
