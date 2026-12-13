package instances

import (
	"reflect"
	"slices"
	"testing"
)

// 状态桶只看视图本身，不依赖节点、数据库或网络。
func TestInstanceFilterBucket(t *testing.T) {
	for _, tc := range []struct {
		name string
		view View
		want string
	}{
		{"正常运行", View{Status: StatusNormal, State: "running"}, FilterRunning},
		{"状态大小写与空白不影响", View{Status: StatusNormal, State: " Running "}, FilterRunning},
		{"已停止", View{Status: StatusNormal, State: "stopped"}, FilterStopped},
		{"已退出归入已停止", View{Status: StatusNormal, State: "exited"}, FilterStopped},
		{"启动中", View{Status: StatusNormal, State: "starting"}, FilterTransitioning},
		{"停止中", View{Status: StatusNormal, State: "stopping"}, FilterTransitioning},
		{"进程状态未知不当作已停止", View{Status: StatusNormal, State: "unknown"}, FilterUnknown},
		{"异常状态", View{Status: StatusNormal, State: "error"}, FilterUnknown},
		{"未返回状态", View{Status: StatusNormal}, FilterUnknown},
		{"离线优先于运行状态", View{Status: StatusNodeOffline, State: "running"}, FilterNodeOffline},
		{"创建中", View{Status: StatusCreating, State: "stopped"}, FilterCreating},
		{"删除中不按运行状态归类", View{Status: StatusDeleting, State: "running"}, FilterDeleting},
		{"部署中", View{Status: "deploying", State: "stopped"}, FilterDeploying},
		{"部署失败", View{Status: "deploymentFailed", State: "stopped"}, FilterDeploymentFailed},
		{"未识别的面板状态按未知处理", View{Status: "weird", State: "running"}, FilterUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := instanceFilterBucket(tc.view); got != tc.want {
				t.Fatalf("状态桶 = %q，期望 %q", got, tc.want)
			}
			if !slices.Contains(ListStatusFilters, tc.want) {
				t.Fatalf("状态桶 %q 不在可筛选的取值里，界面无法选中", tc.want)
			}
		})
	}
}

// 汇总与筛选共用状态桶：每个桶的数量与汇总口径一致。
func TestSummaryAgreesWithFilterBuckets(t *testing.T) {
	views := []View{
		{Status: StatusNormal, State: "running"},
		{Status: StatusNormal, State: "stopped"},
		{Status: StatusNormal, State: "exited"},
		{Status: StatusNormal, State: "starting"},
		{Status: StatusNormal, State: "unknown"},
		{Status: StatusNodeOffline, State: "running"},
		{Status: StatusDeleting, State: "running"},
	}
	if got, want := summarizeInstanceViews(views), (ListSummary{Total: 7, Running: 1, Stopped: 2, Other: 4}); got != want {
		t.Fatalf("汇总 = %+v，期望 %+v", got, want)
	}
	for _, status := range ListStatusFilters {
		matched := 0
		for _, v := range views {
			if matchesInstanceFilter(v, listFilter{status: status}) {
				matched++
			}
		}
		want := map[string]int{
			FilterRunning: 1, FilterStopped: 2, FilterTransitioning: 1, FilterUnknown: 1,
			FilterNodeOffline: 1, FilterDeleting: 1,
		}[status]
		if matched != want {
			t.Fatalf("状态 %s 命中 %d 个，期望 %d", status, matched, want)
		}
	}
}

func TestMatchesInstanceFilterNodeIsExactID(t *testing.T) {
	v := View{NodeID: "node-1", NodeName: "node-2", Status: StatusNormal, State: "running"}
	for _, tc := range []struct {
		f    listFilter
		want bool
	}{
		{listFilter{}, true},
		{listFilter{nodeID: "node-1"}, true},
		{listFilter{nodeID: "node-2"}, false}, // 名称不是编号
		{listFilter{nodeID: "NODE-1"}, false},
		{listFilter{nodeID: "node"}, false}, // 不做前缀或子串匹配
		{listFilter{nodeID: "node-1", status: FilterRunning}, true},
		{listFilter{nodeID: "node-1", status: FilterStopped}, false},
		{listFilter{nodeID: "node-3", status: FilterRunning}, false},
	} {
		if got := matchesInstanceFilter(v, tc.f); got != tc.want {
			t.Fatalf("%+v 匹配 = %v，期望 %v", tc.f, got, tc.want)
		}
	}
}

func TestListNodeOptions(t *testing.T) {
	got := listNodeOptions([]View{
		{NodeID: "n-b", NodeName: "Beta"},
		{NodeID: "n-a", NodeName: "alpha"},
		{NodeID: "n-b", NodeName: "Beta"},
		{NodeID: "n-c", NodeName: "  "},      // 名称缺失回退为编号
		{NodeID: "n-d", NodeName: ""},        // 先缺名称，后出现的名称补上
		{NodeID: "n-d", NodeName: "Delta"},   //
		{NodeID: "", NodeName: "no id"},      // 没有编号的行不进选项
		{NodeID: "n-e", NodeName: "alpha"},   // 同名按编号稳定排序
		{NodeID: "n-a", NodeName: "renamed"}, // 已有名称不被后来的覆盖
	})
	want := []ListNode{
		{ID: "n-a", Name: "alpha"},
		{ID: "n-e", Name: "alpha"},
		{ID: "n-b", Name: "Beta"},
		{ID: "n-d", Name: "Delta"},
		{ID: "n-c", Name: "n-c"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("节点选项 = %+v，期望 %+v", got, want)
	}
	if empty := listNodeOptions(nil); empty == nil || len(empty) != 0 {
		t.Fatalf("无实例时应返回非 nil 的空数组：%#v", empty)
	}
}
