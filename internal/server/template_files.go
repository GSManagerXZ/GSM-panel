package server

import (
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

// 模板文件接口镜像实例文件接口的形状：授权、作用域、回执与票据全部绑定节点和模板编号。
// 处理器只做协议适配，业务规则在 instances.Service。

func (s *Server) CheckInstanceTemplateFileAccess(c *gin.Context, nodeID, templateID string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		err := s.Instances.TemplateFileAccess(c.Request.Context(), a, nodeID, templateID)
		s.fileResponse(c, http.StatusOK, gin.H{"available": true}, err)
	}
}

func (s *Server) ListInstanceTemplateFiles(c *gin.Context, nodeID, templateID string, q api.ListInstanceTemplateFilesParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		val := func(p *string) string {
			if p == nil {
				return ""
			}
			return *p
		}
		out, err := s.Instances.ListTemplateFiles(c.Request.Context(), a, nodeID, templateID, val(q.Path), val(q.Cursor), val(q.ScopeVersion))
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) ReadInstanceTemplateFileText(c *gin.Context, nodeID, templateID string, q api.ReadInstanceTemplateFileTextParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.ReadTemplateFileText(c.Request.Context(), a, nodeID, templateID, q.Path, q.ScopeVersion)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) SubmitInstanceTemplateFileOperation(c *gin.Context, nodeID, templateID string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileOperationInput
	// JSON 可将每个 UTF-8 单字节编码为六个字符；应用层还会按解码后的字节校验正文。
	if !ok || !bindJSONLimit(c, &in, 1600<<10, "文件操作的 JSON 请求过大；文本最多 256 KiB，大文件请使用上传") {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.TemplateFileOperation(ctx, a, nodeID, templateID, in)
	code := http.StatusOK
	if out.Status == "pending" || out.Status == "running" {
		code = http.StatusAccepted
	}
	s.fileResponse(c, code, out, err)
}

func (s *Server) GetInstanceTemplateFileOperation(c *gin.Context, nodeID, templateID, op string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.TemplateFileOperationStatus(c.Request.Context(), a, nodeID, templateID, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) CreateInstanceTemplateFileUploadBatch(c *gin.Context, nodeID, templateID string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileUploadBatchInput
	if !ok || !bindJSONLimit(c, &in, 3<<20, "上传批次清单过大，请分批或压缩后上传") {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CreateTemplateFileUploadBatch(ctx, a, nodeID, templateID, in)
	s.fileResponse(c, http.StatusOK, out, err)
}

func (s *Server) FinishInstanceTemplateFileUploadBatch(c *gin.Context, nodeID, templateID, op string) {
	if a, ok := s.instanceActor(c, false, true); ok {
		out, err := s.Instances.FinishTemplateFileUploadBatch(c.Request.Context(), a, nodeID, templateID, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) IssueInstanceTemplateFileTransfer(c *gin.Context, nodeID, templateID string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileTransferInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.IssueTemplateFileTransfer(ctx, a, nodeID, templateID, in, s.HTTPS)
	s.fileResponse(c, http.StatusCreated, out, err)
}

func (s *Server) GetInstanceTemplateFileTransfer(c *gin.Context, nodeID, templateID, op string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.TemplateFileTransferStatus(c.Request.Context(), a, nodeID, templateID, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) DownloadInstanceTemplateFileViaPanel(c *gin.Context, nodeID, templateID, op string) {
	s.proxyTemplateFile(c, nodeID, templateID, op, false)
}

func (s *Server) UploadInstanceTemplateFileViaPanel(c *gin.Context, nodeID, templateID, op string) {
	s.proxyTemplateFile(c, nodeID, templateID, op, true)
}

func (s *Server) proxyTemplateFile(c *gin.Context, nodeID, templateID, op string, upload bool) {
	s.proxyFile(c, op, func(a instances.Actor, method string) (instances.FileProxyClaim, error) {
		return s.Instances.ClaimTemplateFileProxy(c.Request.Context(), a, nodeID, templateID, op, method)
	}, upload)
}
