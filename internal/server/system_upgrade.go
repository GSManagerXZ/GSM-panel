package server

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"runtime"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/tasks"
	"github.com/gin-gonic/gin"
)

const (
	systemUpgradeUploadTimeout = 15 * time.Minute
	multipartOverheadLimit     = 1 << 20
)

func (s *Server) allowUpgradeWrite(c *gin.Context) bool {
	mode := s.Deployment.Mode()
	if reason := mode.UpgradeBlockReason(); reason != "" {
		code := http.StatusForbidden
		if mode == systemupgrade.DeploymentUnavailable {
			code = http.StatusServiceUnavailable
		}
		writeError(c, code, reason)
		return false
	}
	return true
}

func (s *Server) SubmitSystemUpgradeInspection(c *gin.Context) {
	if !sameOrigin(c, s.HTTPS) {
		return
	}
	actor, ok := s.admin(c)
	if !ok || !s.allowUpgradeWrite(c) {
		return
	}
	session, err := s.upgradeBrowserSession(c, actor)
	if err != nil {
		s.nodeUpgradeError(c, err)
		return
	}
	if s.SystemUpgrade == nil || s.Tasks == nil {
		writeError(c, http.StatusServiceUnavailable, "提交系统升级包分析失败：分析暂存或面板任务服务不可用，可稍后重试")
		return
	}
	mediaType, params, err := mime.ParseMediaType(c.GetHeader("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		writeError(c, http.StatusUnsupportedMediaType, "上传系统升级包失败：请求必须是有效的 multipart/form-data")
		return
	}
	if c.Request.ContentLength > systemupgrade.MaxCompressed+multipartOverheadLimit {
		writeError(c, http.StatusRequestEntityTooLarge, "上传系统升级包失败：请求超过 1 GiB 上限，请缩小归档后重试")
		return
	}
	started, err := s.SystemUpgrade.Begin()
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("清理遗留系统升级暂存文件失败", "error", err)
		}
		writeError(c, http.StatusInsufficientStorage, "上传系统升级包失败：暂存目录清理未完成，请检查目录权限后重试")
		return
	}
	if !started {
		writeError(c, http.StatusConflict, "上传系统升级包失败：当前已有接收或分析任务，请稍后重试")
		return
	}
	release := true
	defer func() {
		if release {
			s.SystemUpgrade.Release()
		}
	}()
	deadline := time.Now().Add(systemUpgradeUploadTimeout)
	controller := http.NewResponseController(c.Writer)
	if err := controller.SetReadDeadline(deadline); err != nil {
		writeError(c, http.StatusServiceUnavailable, "上传系统升级包失败：无法为该连接设置有限读取时限")
		return
	}
	if err := controller.SetWriteDeadline(deadline.Add(15 * time.Second)); err != nil {
		writeError(c, http.StatusServiceUnavailable, "上传系统升级包失败：无法为该连接设置有限响应时限")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, systemupgrade.MaxCompressed+multipartOverheadLimit)
	inspectionID, file, err := s.SystemUpgrade.NewArchive()
	if err != nil {
		if s.Logger != nil {
			s.Logger.Error("创建系统升级私有暂存文件失败", "error", err)
		}
		writeError(c, http.StatusInsufficientStorage, "创建系统升级私有暂存文件失败：请检查数据目录权限和磁盘空间后重试")
		return
	}
	archivePath := file.Name()
	defer func() {
		_ = file.Close()
		if release {
			_ = os.Remove(archivePath)
		}
	}()
	multipartReader, err := c.Request.MultipartReader()
	if err != nil {
		writeError(c, http.StatusBadRequest, "上传系统升级包失败：multipart 请求格式无效，请重新选择归档")
		return
	}
	part, err := multipartReader.NextPart()
	if err != nil {
		s.uploadMultipartError(c, err)
		return
	}
	if part.FormName() != "archive" || part.FileName() == "" {
		writeError(c, http.StatusBadRequest, "上传系统升级包失败：请求必须且只能包含文件字段 archive")
		return
	}
	written, copyErr := io.Copy(file, io.LimitReader(part, systemupgrade.MaxCompressed+1))
	if copyErr != nil {
		var diskErr *os.PathError
		if errors.As(copyErr, &diskErr) && diskErr.Path == archivePath {
			writeError(c, http.StatusInsufficientStorage, "写入系统升级暂存归档失败：请检查磁盘空间与数据目录权限后重试")
		} else {
			s.uploadMultipartError(c, copyErr)
		}
		return
	}
	if written > systemupgrade.MaxCompressed {
		writeError(c, http.StatusRequestEntityTooLarge, "上传系统升级包失败：归档超过 1 GiB 上限")
		return
	}
	partErr := part.Close()
	if partErr != nil {
		s.uploadMultipartError(c, partErr)
		return
	}
	if written < 4 {
		writeError(c, http.StatusBadRequest, "上传系统升级包失败：归档为空或不完整")
		return
	}
	if extra, extraErr := multipartReader.NextPart(); extraErr != io.EOF || extra != nil {
		if extraErr != nil {
			s.uploadMultipartError(c, extraErr)
		} else {
			writeError(c, http.StatusBadRequest, "上传系统升级包失败：请求只能包含一个 archive 文件字段")
		}
		return
	}
	if err := file.Sync(); err != nil {
		writeError(c, http.StatusInsufficientStorage, "封存系统升级包失败：无法写入私有暂存文件，请检查磁盘空间后重试")
		return
	}
	if err := file.Close(); err != nil {
		writeError(c, http.StatusInsufficientStorage, "封存系统升级包失败：暂存文件关闭失败，可重试")
		return
	}
	err = s.Store.CheckInstanceSession(c.Request.Context(), session, actor.ID)
	active, activeErr := s.Store.ActiveAdmin(actor.ID)
	if err != nil || activeErr != nil || !active {
		if err != nil && !errors.Is(err, store.ErrSessionNotFound) && s.Logger != nil {
			s.Logger.Error("核对系统升级包上传结束时的会话失败", "error", err)
		}
		writeError(c, http.StatusUnauthorized, "上传结束时浏览器会话已失效或账号状态已变化，归档未入队；请重新登录后重试")
		return
	}
	if !s.allowUpgradeWrite(c) {
		return
	}
	if err := s.SystemUpgrade.Create(inspectionID, actor.ID); err != nil {
		writeError(c, http.StatusServiceUnavailable, err.Error())
		return
	}
	var safeAnalysisError string
	var preview *systemupgrade.Result
	option := tasks.SubmitOption{
		Audit: &tasks.AuditEvents{
			SubmitCode: "submitUpgradeInspection", SubmitLabel: "提交系统升级包分析：「" + inspectionID + "」",
			FinishCode: "finishUpgradeInspection", FinishLabel: "完成系统升级包分析：「" + inspectionID + "」", TargetID: inspectionID,
		},
		OnAccepted: func(task store.Task) { s.SystemUpgrade.SetTaskID(inspectionID, task.ID) },
		OnFinish: func(status, safeError string) {
			if safeAnalysisError != "" {
				safeError = safeAnalysisError
			}
			message := "离线包校验完成；未执行升级"
			if status == "failed" {
				message = "离线包分析失败"
			} else if status == "interrupted" {
				message = "分析已中断；未执行升级"
			}
			if err := s.SystemUpgrade.Finish(inspectionID, status, message, safeError, preview); err != nil && s.Logger != nil {
				s.Logger.Error("结束系统升级包预检时清理暂存文件失败", "inspectionId", inspectionID, "error", err)
			}
		},
	}
	work := func(ctx context.Context, report tasks.Report) error {
		s.SystemUpgrade.SetRunning(inspectionID)
		if err := report(10, "正在检查离线包归档结构"); err != nil {
			safeAnalysisError = "任务进度更新失败；请查询预检状态后再决定是否重试"
			return err
		}
		input, err := os.Open(s.SystemUpgrade.ArchivePath(inspectionID))
		if err != nil {
			safeAnalysisError = "读取私有暂存归档失败；请重新上传后重试"
			return err
		}
		defer input.Close()
		info, err := input.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() != written {
			safeAnalysisError = "私有暂存归档状态已变化；请重新上传后重试"
			return errors.New("系统升级私有暂存归档核验失败")
		}
		if err := report(20, "正在核对清单、组件与文件摘要"); err != nil {
			safeAnalysisError = "任务进度更新失败；请查询预检状态后再决定是否重试"
			return err
		}
		result, err := s.PanelUpdater.InspectWithPluginSigning(ctx, input, info.Size(), currentPanelTarget(s.Version), s.PluginSigning)
		if err != nil {
			safeAnalysisError = "离线包校验失败：" + err.Error()
			return err
		}
		if err := report(95, "归档与清单校验完成，正在保存分析摘要"); err != nil {
			safeAnalysisError = "任务进度更新失败；请查询预检状态后再决定是否重试"
			return err
		}
		preview = &result
		return nil
	}
	// 完整归档已封存；任务交接不再因浏览器在最后一个响应前断开而丢失。
	task, err := s.Tasks.Submit(context.WithoutCancel(c.Request.Context()), actor, "system-upgrade.inspection", "分析离线升级包", work, option)
	if err != nil {
		s.SystemUpgrade.Remove(inspectionID)
		if errors.Is(err, tasks.ErrBusy) {
			writeError(c, http.StatusConflict, "提交系统升级包分析失败：面板任务繁忙，请稍后重试")
		} else {
			writeError(c, http.StatusServiceUnavailable, "提交系统升级包分析失败：归档未入队，请稍后重试")
		}
		return
	}
	release = false
	c.JSON(http.StatusAccepted, api.SystemUpgradeInspectionAccepted{InspectionId: inspectionID, TaskId: task.ID})
}

func (s *Server) uploadMultipartError(c *gin.Context, err error) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeError(c, http.StatusRequestEntityTooLarge, "上传系统升级包失败：请求超过 1 GiB 上限，请缩小归档后重试")
		return
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		writeError(c, http.StatusRequestTimeout, "上传系统升级包超时，归档未入队；可重新选择文件重试")
		return
	}
	if c.Request.Context().Err() != nil {
		return
	}
	writeError(c, http.StatusBadRequest, "上传系统升级包失败：multipart 归档不完整或请求格式无效，请检查文件后重试")
}

func (s *Server) GetSystemUpgradeInspection(c *gin.Context, inspectionID string) {
	actor, ok := s.admin(c)
	if !ok {
		return
	}
	if s.SystemUpgrade == nil {
		writeError(c, http.StatusNotFound, "系统升级预检不存在、已过期或面板已重启；请重新上传")
		return
	}
	item, ok := s.SystemUpgrade.Get(inspectionID, actor.ID)
	if !ok {
		writeError(c, http.StatusNotFound, "系统升级预检不存在、已过期或面板已重启；请重新上传")
		return
	}
	response := api.SystemUpgradeInspection{
		InspectionId: item.ID, TaskId: item.TaskID, Status: api.TaskStatus(item.Status), Progress: item.Progress,
		Message: item.Message, CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt,
	}
	if item.Error != "" {
		response.Error = &item.Error
	}
	if item.Result != nil {
		response.Result = toAPIUpgradeResult(*item.Result)
		if reason := s.Deployment.Mode().UpgradeBlockReason(); reason != "" {
			response.Result.ApplyAvailable = false
			response.Result.ApplyUnavailableReason = &reason
		}
	}
	c.JSON(http.StatusOK, response)
}

func toAPIUpgradeResult(result systemupgrade.Result) *api.SystemUpgradeInspectionResult {
	converted := &api.SystemUpgradeInspectionResult{
		ArchiveSha256: result.ArchiveSHA256, TargetOS: result.TargetOS, TargetArch: result.TargetArch,
		ManifestVersion: int(result.ManifestVersion), SignatureStatus: api.SystemUpgradeInspectionResultSignatureStatus(result.SignatureStatus),
		ApplyAvailable: result.ApplyAvailable,
		Upgradeable:    result.Upgradeable, NodeComponents: toAPIUpgradeComponents(result.NodeComponents),
		AuxiliaryComponents: toAPIUpgradeComponents(result.AuxiliaryComponents),
	}
	if result.NodeSignatureStatus != "" {
		value := api.SystemUpgradeInspectionResultNodeSignatureStatus(result.NodeSignatureStatus)
		converted.NodeSignatureStatus = &value
	}
	if result.NodeSigningKeyID != "" {
		converted.NodeSigningKeyId = &result.NodeSigningKeyID
	}
	if result.ApplyUnavailableReason != "" {
		converted.ApplyUnavailableReason = &result.ApplyUnavailableReason
	}
	if d := result.Distribution; d != nil {
		converted.Distribution = &api.ReleaseDistribution{Main: api.ReleaseArchiveSlice{Offset: d.Main.Offset, Size: d.Main.Size, Sha256: d.Main.SHA256}}
		if f := d.FileComponents; f != nil {
			converted.Distribution.FileComponents = &api.ReleaseArchiveSlice{Offset: f.Offset, Size: f.Size, Sha256: f.SHA256}
		}
	}
	if result.Panel != nil {
		converted.Panel = &api.SystemUpgradePanelComponent{
			Version: result.Panel.Version, PanelSchema: result.Panel.PanelSchema, CurrentVersion: result.Panel.CurrentVersion,
			CurrentSchema: result.Panel.CurrentSchema, CurrentOS: result.Panel.CurrentOS, CurrentArch: result.Panel.CurrentArch,
			Compatible: result.Panel.Compatible, Mismatches: append([]string{}, result.Panel.Mismatches...),
		}
	}
	return converted
}

func toAPIUpgradeComponents(components []systemupgrade.Component) []api.SystemUpgradeComponent {
	converted := make([]api.SystemUpgradeComponent, 0, len(components))
	for _, component := range components {
		item := api.SystemUpgradeComponent{Id: component.ID, Kind: api.SystemUpgradeComponentKind(component.Kind), Version: component.Version, Dependencies: make([]api.SystemUpgradeDependency, 0, len(component.Dependencies))}
		for _, dependency := range component.Dependencies {
			dep := api.SystemUpgradeDependency{Id: dependency.ID}
			if dependency.IPCMajor != nil {
				value := int(*dependency.IPCMajor)
				dep.IpcMajor = &value
			}
			item.Dependencies = append(item.Dependencies, dep)
		}
		converted = append(converted, item)
	}
	return converted
}

func currentPanelTarget(version string) systemupgrade.Target {
	osName := runtime.GOOS
	if osName != "windows" && osName != "linux" {
		osName = "unsupported"
	}
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x86_64"
	case "arm64":
		arch = "aarch64"
	}
	return systemupgrade.Target{OS: osName, Arch: arch, Version: version, Schema: store.SchemaVersion}
}

var _ api.ServerInterface = (*Server)(nil)
