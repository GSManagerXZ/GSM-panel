package instances

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxFileBatch     = 64
	maxFileConflicts = 128
)

type FileBatchItem struct {
	Path   string `json:"path"`
	Target string `json:"target,omitempty"`
	Kind   string `json:"kind,omitempty"`
	Format string `json:"format,omitempty"`
}

type FileBatchDecision struct {
	Index    *int   `json:"index"`
	Path     string `json:"path"`
	Revision string `json:"revision"`
	Action   string `json:"action"`
}

type FileConflict struct {
	Index      int    `json:"index"`
	Path       string `json:"path"`
	Revision   string `json:"revision"`
	CanReplace bool   `json:"canReplace"`
}

type FileItemResult struct {
	Index   int    `json:"index"`
	Status  string `json:"status"`
	Message string `json:"message,omitempty"`
}

func fileBatchRevision(s string) bool {
	return s != "" && len(s) <= 256 && utf8.ValidString(s) && !strings.ContainsFunc(s, unicode.IsControl)
}

func fileArchiveFormat(action, format string) bool {
	switch format {
	case "zip", "7z", "tar", "tar.gz":
		return true
	case "tar.xz", "tar.bz2", "gz", "rar":
		return action == "extract"
	default:
		return false
	}
}

func (in FileOperationInput) batchParams() (map[string]any, bool, error) {
	invalid := func(msg string) (map[string]any, bool, error) { return nil, false, catalogInvalid(msg) }
	if !fileUUID(in.RequestID) || len(in.Items) == 0 || len(in.Items) > maxFileBatch ||
		in.Path != "" || in.Target != "" || in.Kind != "" || in.Format != "" || in.Text != nil || in.Revision != "" {
		return invalid("批量操作须使用 UUID v4 和 1 至 64 个条目，不能混用单项字段")
	}
	conflictAware := in.Action == "copy" || in.Action == "move" || in.Action == "extract"
	upload := in.Action == "upload"
	if !conflictAware && !upload && in.Action != "delete" && in.Action != "archive" {
		return invalid("不支持此批量文件操作")
	}
	if in.Preview && !conflictAware && !upload || len(in.Decisions) != 0 && (in.Preview || !conflictAware || len(in.Decisions) > maxFileConflicts) {
		return invalid("只能预检复制、移动、解压或上传；替换或跳过决策不能与预检一起提交")
	}
	items := make([]any, 0, len(in.Items))
	sources, targets := map[string]bool{}, map[string]bool{}
	for _, item := range in.Items {
		if !filePath(item.Path, false) || sources[item.Path] {
			return invalid("批量条目须使用不重复的实例内相对路径")
		}
		sources[item.Path] = true
		p := map[string]any{"path": item.Path}
		if upload {
			if item.Target != "" || item.Format != "" || item.Kind != "directory" && (!in.Preview || item.Kind != "file") {
				return invalid("上传预检须标明文件或目录；准备任务只接受目录，文件正文单独签票传输")
			}
			p["kind"] = item.Kind
		} else if in.Action == "delete" {
			if item.Kind != "file" && item.Kind != "directory" || item.Target != "" || item.Format != "" {
				return invalid("批量删除须明确每个条目的类型，且不能指定目标或格式")
			}
			p["kind"] = item.Kind
		} else {
			if item.Kind != "" || in.Action != "extract" && targets[item.Target] || !filePath(item.Target, in.Action == "extract") ||
				item.Path == item.Target || strings.HasPrefix(item.Target, item.Path+"/") {
				return invalid("批量目标须为实例内相对路径，不能是源或其子路径；只有解压允许共用目标目录")
			}
			targets[item.Target] = true
			p["target"] = item.Target
			if in.Action == "archive" || in.Action == "extract" {
				if !fileArchiveFormat(in.Action, item.Format) {
					return invalid("请选择节点支持的归档格式")
				}
				p["format"] = item.Format
			} else if item.Format != "" {
				return invalid("移动和复制不能指定归档格式")
			}
		}
		items = append(items, p)
	}
	params := map[string]any{"operation": "batch", "action": in.Action, "items": items}
	if in.Preview {
		params["preview"] = true
	}
	if len(in.Decisions) != 0 {
		decisions := make([]any, 0, len(in.Decisions))
		seen := map[fileConflictKey]bool{}
		for _, decision := range in.Decisions {
			if decision.Index == nil || *decision.Index < 0 || *decision.Index >= len(in.Items) ||
				!filePath(decision.Path, false) || !fileBatchRevision(decision.Revision) ||
				decision.Action != "skip" && decision.Action != "replace" {
				return invalid("冲突决策须包含原条目索引、冲突相对路径、原版本和替换或跳过")
			}
			index := *decision.Index
			target := in.Items[index].Target
			key := fileConflictKey{index, decision.Path}
			if seen[key] || decision.Path != target && (in.Action != "extract" || target != "" && !strings.HasPrefix(decision.Path, target+"/")) {
				return invalid("冲突决策重复，或不属于该条目的目标")
			}
			seen[key] = true
			decisions = append(decisions, map[string]any{"index": index, "path": decision.Path, "revision": decision.Revision, "action": decision.Action})
		}
		params["decisions"] = decisions
	}
	// 为 256 KiB 的节点任务载荷留出目录绑定和源身份信息的空间。
	if encoded, _ := json.Marshal(params); len(encoded) > 224<<10 {
		return invalid("批量文件路径和冲突决策过多，请减少本批条目")
	}
	return params, true, nil
}

type fileConflictKey struct {
	index int
	path  string
}

func fileBatchIndex(entry map[string]any, count int) (int, bool) {
	n, ok := entry["index"].(float64)
	if !ok || !(n >= 0 && n < float64(count)) || n != float64(int(n)) {
		return 0, false
	}
	return int(n), true
}

func (r *fileReceipt) readBatchResult(out map[string]any) {
	conflicts, conflictOK := out["conflicts"].([]any)
	results, resultOK := out["results"].([]any)
	invalid := func() {
		r.Status, r.Message = opReview, "节点批量文件回执不完整；请按原编号和目录核对，不要重新提交"
	}
	if out["conflicts"] != nil && !conflictOK || len(conflicts) > maxFileConflicts || !resultOK ||
		len(results) > r.BatchCount || !r.Preview && len(results) != r.BatchCount {
		invalid()
		return
	}
	var viewConflicts []FileConflict
	seenConflict := map[fileConflictKey]bool{}
	for _, v := range conflicts {
		entry, _ := v.(map[string]any)
		index, ok := fileBatchIndex(entry, r.BatchCount)
		path, revision := catalogString(entry, "path"), catalogString(entry, "revision")
		replace, hasReplace := entry["canReplace"].(bool)
		key := fileConflictKey{index, path}
		if !ok || !hasReplace || !filePath(path, false) || !fileBatchRevision(revision) || seenConflict[key] {
			invalid()
			return
		}
		seenConflict[key] = true
		viewConflicts = append(viewConflicts, FileConflict{index, path, revision, replace})
	}
	var viewResults []FileItemResult
	seenIndex := map[int]bool{}
	counts := map[string]int{}
	for _, v := range results {
		entry, _ := v.(map[string]any)
		index, ok := fileBatchIndex(entry, r.BatchCount)
		state := catalogString(entry, "status")
		if !ok || seenIndex[index] || state != opCompleted && state != opFailed && state != opReview && state != "skipped" {
			invalid()
			return
		}
		seenIndex[index] = true
		counts[state]++
		message := knownFileReason(catalogString(entry, "message"))
		if message == "" {
			switch state {
			case opFailed:
				message = "此项未全部完成；请刷新并核对源和目标"
			case opReview:
				message = "此项结果不明；请核对源和目标，不要重发"
			}
		}
		viewResults = append(viewResults, FileItemResult{index, state, message})
	}
	r.Conflicts, r.Results = viewConflicts, viewResults
	switch {
	case counts[opReview] != 0:
		r.Status, r.Message = opReview, "部分条目的结果待核查；请查看逐项回执，不要重发"
	case r.Preview && r.Action != "upload" && counts[opFailed] != 0:
		r.Status, r.Message = opFailed, "文件冲突预检未全部通过；未执行文件操作"
	case r.Preview:
		r.Message = fmt.Sprintf("预检结束：发现 %d 项冲突，%d 项无法核对；尚未执行文件操作", len(viewConflicts), counts[opFailed])
	default:
		if counts[opFailed] != 0 {
			r.Status = opFailed
		}
		r.Message = fmt.Sprintf("批量操作结束：完成 %d 项，跳过 %d 项，未完成 %d 项", counts[opCompleted], counts["skipped"], counts[opFailed])
	}
}
