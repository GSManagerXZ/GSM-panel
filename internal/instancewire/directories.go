package instancewire

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
)

// GetNodeInfo 使用 32 位十六进制编号，文件插件回执使用带连字符的 UUID；仍须匹配同一个节点。
func MatchesDirectoryNode(node, reported string) bool {
	if node == "" {
		return false
	}
	if node == reported {
		return true
	}
	if len(node) != 32 {
		return false
	}
	id, err := uuid.Parse(node)
	return err == nil && id.String() == reported
}

type DirectoryEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

type DirectoryPage struct {
	Path       string           `json:"path"`
	Parent     string           `json:"parent"`
	Entries    []DirectoryEntry `json:"entries"`
	NextCursor string           `json:"nextCursor"`
	Generation string           `json:"-"`
}

func (s *Service) Directories(ctx context.Context, node, path, cursor string) (any, error) {
	input := map[string]any{}
	if path != "" {
		input["path"] = path
	}
	if cursor != "" {
		input["cursor"] = cursor
	}
	out, err := s.Call(ctx, node, Files, "file.list", newRequestID(), input)
	if err != nil {
		return nil, err
	}
	if path == "" {
		// 只有 Linux Agent 接受省略 path，且此时返回授权文件视图的根。
		path = "/"
	}
	return decodeDirectory(path, out)
}

func decodeDirectory(path string, out map[string]any) (DirectoryPage, error) {
	page := DirectoryPage{Path: path, Parent: DirectoryParent(path), Entries: []DirectoryEntry{}, Generation: wireString(out, "generation")}
	rows, ok := out["entries"].([]any)
	if !ok || page.Generation == "" {
		return DirectoryPage{}, errors.New("Agent 目录列表缺少条目或文件授权代次")
	}
	if raw, present := out["nextCursor"]; present {
		page.NextCursor, ok = raw.(string)
		if !ok {
			return DirectoryPage{}, errors.New("Agent 目录分页游标格式无效")
		}
	}
	for _, raw := range rows {
		row, ok := raw.(map[string]any)
		kind := wireString(row, "kind")
		if !ok || kind != "directory" && kind != "file" && kind != "other" {
			return DirectoryPage{}, errors.New("Agent 目录条目格式无效")
		}
		if kind != "directory" {
			continue
		}
		entry := DirectoryEntry{Name: wireString(row, "name"), Path: wireString(row, "path")}
		if entry.Name == "" || entry.Path == "" {
			return DirectoryPage{}, errors.New("Agent 目录条目缺少名称或路径")
		}
		page.Entries = append(page.Entries, entry)
	}
	return page, nil
}

// DirectoryParent 返回节点路径的父目录；卷或共享根没有父目录。
func DirectoryParent(p string) string {
	// 用节点路径的分隔符和卷边界；面板自身可能在另一种系统上。
	if strings.HasPrefix(p, "/") && !strings.HasPrefix(p, "//") {
		start := strings.TrimRight(p, "/")
		if start == "" {
			return ""
		}
		return p[:max(1, strings.LastIndexByte(start, '/'))]
	}
	normal := strings.ReplaceAll(p, `\`, "/")
	root := 0
	switch {
	case strings.HasPrefix(strings.ToUpper(normal), "//?/UNC/"):
		root = uncRoot(normal, 8)
	case strings.HasPrefix(normal, "//?/") && len(normal) >= 7 && normal[5:7] == ":/":
		root = 7
	case strings.HasPrefix(normal, "//"):
		root = uncRoot(normal, 2)
	case len(normal) >= 3 && normal[1:3] == ":/":
		root = 3
	}
	end := len(strings.TrimRight(normal, "/"))
	if root == 0 || end <= root {
		return ""
	}
	return p[:max(root, strings.LastIndexByte(normal[:end], '/'))]
}

func uncRoot(p string, offset int) int {
	server := strings.IndexByte(p[offset:], '/')
	if server <= 0 {
		return 0
	}
	share := strings.IndexByte(p[offset+server+1:], '/')
	if share <= 0 {
		return 0
	}
	return offset + server + 1 + share + 1
}
