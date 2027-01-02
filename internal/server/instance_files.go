package server

import (
	"errors"
	"net/http"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/gin-gonic/gin"
)

func (s *Server) fileResponse(c *gin.Context, code int, out any, err error) {
	if err != nil {
		if errors.Is(err, instances.ErrFileScope) {
			writeError(c, http.StatusConflict, instances.ErrFileScope.Error())
			return
		}
		if status, message := instances.FileHTTPError(err); status != 0 {
			writeError(c, status, message)
			return
		}
	}
	s.instanceResponse(c, code, out, err)
}

func (s *Server) CheckInstanceFileAccess(c *gin.Context, id string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		locked, reason, err := s.Instances.FileStorageAccess(c.Request.Context(), a, id)
		s.fileResponse(c, http.StatusOK, gin.H{"available": true, "storageLocked": locked, "storageReason": reason}, err)
	}
}

func (s *Server) ListInstanceFiles(c *gin.Context, id string, q api.ListInstanceFilesParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		val := func(p *string) string {
			if p == nil {
				return ""
			}
			return *p
		}
		out, err := s.Instances.ListFiles(c.Request.Context(), a, id, val(q.Path), val(q.Cursor), val(q.ScopeVersion))
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) ReadInstanceFileText(c *gin.Context, id string, q api.ReadInstanceFileTextParams) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.ReadFileText(c.Request.Context(), a, id, q.Path, q.ScopeVersion)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) SubmitInstanceFileOperation(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileOperationInput
	// JSON 可将每个 UTF-8 单字节编码为六个字符；应用层还会按解码后的字节校验正文。
	if !ok || !bindJSONLimit(c, &in, 1600<<10, "文件操作的 JSON 请求过大；文本最多 256 KiB，大文件请使用上传") {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.FileOperation(ctx, a, id, in)
	code := http.StatusOK
	if out.Status == "pending" || out.Status == "running" {
		code = http.StatusAccepted
	}
	s.fileResponse(c, code, out, err)
}

func (s *Server) GetInstanceFileOperation(c *gin.Context, id, op string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.FileOperationStatus(c.Request.Context(), a, id, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) CreateInstanceFileUploadBatch(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileUploadBatchInput
	if !ok || !bindJSONLimit(c, &in, 3<<20, "上传批次清单过大，请分批或压缩后上传") {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.CreateFileUploadBatch(ctx, a, id, in)
	s.fileResponse(c, http.StatusOK, out, err)
}

func (s *Server) FinishInstanceFileUploadBatch(c *gin.Context, id, op string) {
	if a, ok := s.instanceActor(c, false, true); ok {
		out, err := s.Instances.FinishFileUploadBatch(c.Request.Context(), a, id, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}

func (s *Server) IssueInstanceFileTransfer(c *gin.Context, id string) {
	a, ok := s.instanceActor(c, false, true)
	var in instances.FileTransferInput
	if !ok || !bindJSON(c, &in) {
		return
	}
	ctx, cancel := nodeMutationContext(c)
	defer cancel()
	out, err := s.Instances.IssueFileTransfer(ctx, a, id, in, s.HTTPS)
	s.fileResponse(c, http.StatusCreated, out, err)
}

func (s *Server) GetInstanceFileTransfer(c *gin.Context, id, op string) {
	if a, ok := s.instanceActor(c, false, false); ok {
		out, err := s.Instances.TransferStatus(c.Request.Context(), a, id, op)
		s.fileResponse(c, http.StatusOK, out, err)
	}
}
