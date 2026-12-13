package instances

import (
	"slices"
	"strings"
	"unicode/utf8"
)

// MaxListNodeIDRunes 是节点筛选值的长度上限，与搜索关键词一致，避免超长参数进入比较。
const MaxListNodeIDRunes = 200

// 状态筛选值。它们把每个实例恰好归入一个桶，汇总（ListSummary）和状态筛选共用同一口径：
// 面板维护状态不是 normal 的实例按该状态归类（节点离线优先于创建、删除和部署），
// normal 的实例再按节点核实的进程状态归类。未知不会被当作已停止。
const (
	FilterRunning          = "running"          // 正常，进程运行中
	FilterStopped          = "stopped"          // 正常，已停止或已退出
	FilterTransitioning    = "transitioning"    // 正常，启动中或停止中
	FilterUnknown          = "unknown"          // 正常，但进程状态未知、异常或未返回
	FilterCreating         = "creating"         // 创建中
	FilterDeleting         = "deleting"         // 删除中
	FilterNodeOffline      = "nodeOffline"      // 节点离线
	FilterDeploying        = "deploying"        // Steam 部署中
	FilterDeploymentFailed = "deploymentFailed" // 部署失败
)

// ListStatusFilters 列出全部可用的状态筛选值，顺序即界面展示顺序。
var ListStatusFilters = []string{
	FilterRunning, FilterStopped, FilterTransitioning, FilterUnknown,
	FilterCreating, FilterDeleting, FilterNodeOffline, FilterDeploying, FilterDeploymentFailed,
}

// ListNode 是筛选下拉用的节点选项，只来自当前用户可访问的实例，
// 不暴露其没有实例的节点；不受本次搜索和筛选影响，已选节点不会从选项里消失。
type ListNode struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// listFilter 是校验并去除首尾空白后的列表查询条件。
type listFilter struct {
	page, pageSize int
	query          string
	tokens         []string
	status         string
	nodeID         string
}

// setFilters 校验状态与节点筛选值；两者为空表示不筛选。
// 节点只按稳定编号精确匹配，不按名称猜；不存在的编号得到空结果，不报错也不泄露其他节点。
func (f *listFilter) setFilters(status, nodeID string) error {
	f.status = strings.TrimSpace(status)
	if f.status != "" && !slices.Contains(ListStatusFilters, f.status) {
		return catalogInvalid("状态筛选值无效，可选：" + strings.Join(ListStatusFilters, "、"))
	}
	if len(nodeID) > MaxListNodeIDRunes*4+256 {
		return catalogInvalid("节点筛选值长度不能超过 200 个字符")
	}
	f.nodeID = strings.TrimSpace(nodeID)
	if utf8.RuneCountInString(f.nodeID) > MaxListNodeIDRunes {
		return catalogInvalid("节点筛选值长度不能超过 200 个字符")
	}
	return nil
}

// instanceFilterBucket 返回实例所属的唯一状态桶。
// 未识别的面板状态按未知处理，不当作正常，也不猜成已停止。
func instanceFilterBucket(v View) string {
	switch v.Status {
	case StatusNormal:
	case StatusCreating, StatusDeleting, StatusNodeOffline, "deploying", "deploymentFailed":
		return string(v.Status)
	default:
		return FilterUnknown
	}
	switch strings.ToLower(strings.TrimSpace(v.State)) {
	case "running":
		return FilterRunning
	case "stopped", "exited":
		return FilterStopped
	case "starting", "stopping":
		return FilterTransitioning
	default:
		return FilterUnknown
	}
}

// matchesInstanceFilter 在关键词搜索之外应用节点与状态筛选；条件为空时放行。
func matchesInstanceFilter(v View, f listFilter) bool {
	if f.nodeID != "" && v.NodeID != f.nodeID {
		return false
	}
	return f.status == "" || instanceFilterBucket(v) == f.status
}

// listNodeOptions 汇总实例所在的节点，按名称再按编号稳定排序；名称缺失时回退为编号。
func listNodeOptions(views []View) []ListNode {
	names := map[string]string{}
	for _, v := range views {
		if v.NodeID == "" {
			continue
		}
		if name := strings.TrimSpace(v.NodeName); names[v.NodeID] == "" {
			names[v.NodeID] = name
		}
	}
	out := make([]ListNode, 0, len(names))
	for id, name := range names {
		if name == "" {
			name = id
		}
		out = append(out, ListNode{ID: id, Name: name})
	}
	slices.SortFunc(out, func(a, b ListNode) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out
}
