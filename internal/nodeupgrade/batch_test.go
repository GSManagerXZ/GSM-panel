package nodeupgrade

import (
	"errors"
	"slices"
	"sync"
	"testing"

	v1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestPluginBatchResumesOriginalAndAppliesSelectionOnce(t *testing.T) {
	f := setup(t)
	const first, second = "process.native", "process.docker"
	a := f.nodes["A"]
	a.pluginID, a.secondPluginID = first, second
	a.losePrepare, a.loseApply = true, true
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{first, second, "other.plugin"}
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	options, err := f.s.Targets(f.ctx, i, nodes, false, "", first, second)
	if err != nil || !slices.Equal(options.ComponentIDs, []string{second, first}) || !options.Targets[0].Eligible || options.Targets[0].Operation != "mixed" || !slices.Equal(options.Targets[0].InstallComponentIDs, []string{second}) || options.Targets[1].Eligible {
		t.Fatalf("批量选点结果：%+v %v", options, err)
	}
	for _, invalid := range [][]string{{first, first}, {first, agentComponentID}, {first, fileExecutorID}, {first, "missing"}} {
		if _, err := f.s.Targets(f.ctx, i, nodes, false, "", invalid...); !errors.Is(err, ErrInvalid) {
			t.Fatalf("无效组合 %v：%v", invalid, err)
		}
	}
	b := f.nodes["B"]
	b.pluginID, b.secondPluginID, b.secondPluginInstalled = first, second, true
	req := CreateRequest{ConfirmationID: "confirmation-plugin-batch", ArchiveSha256: hash, ComponentIDs: []string{first, second}, NodeIDs: []string{"B", "A"}, InstallComponentsByNode: map[string][]string{"A": {second}}}
	ready := make(chan struct{}, 2)
	start := make(chan struct{})
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			_, err := f.s.Create(f.ctx, f.actor, "inspection", req, func(commit func(Inspection, []store.Node) error) error {
				ready <- struct{}{}
				<-start
				return commit(i, nodes)
			})
			results <- err
		})
	}
	<-ready
	<-ready
	close(start)
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	f.restart()
	list, err := f.s.List(f.ctx, f.actor)
	if err != nil || len(list) != 1 || list[0].ID != req.ConfirmationID || len(list[0].Targets) != 2 || list[0].Targets[0].Status != "pending" || !slices.Equal(list[0].Targets[0].InstallComponentIDs, []string{second}) || list[0].Targets[1].Operation != "upgrade" {
		t.Fatalf("重启后未恢复原待上传批次：%+v %v", list, err)
	}
	if _, err := f.s.Get(f.ctx, f.other, req.ConfirmationID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("其他管理员可查询原批次：%v", err)
	}
	req.ComponentIDs = []string{second, first}
	if _, err := f.s.Create(f.ctx, f.actor, "inspection", req, nil); err != nil {
		t.Fatal(err)
	}
	req.InstallComponentsByNode = map[string][]string{"A": {first}}
	if _, err := f.s.Create(f.ctx, f.actor, "inspection", req, nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("同确认号修改安装意图：%v", err)
	}
	f.ticket(t, req.ConfirmationID, "A")
	if _, err := f.s.Ticket(f.ctx, f.actor, "", req.ConfirmationID, "A", false); !errors.Is(err, ErrConflict) {
		t.Fatalf("已领票目标允许重新上传：%v", err)
	}
	f.s.reconcile(f.ctx)
	f.restart()
	f.target(t, req.ConfirmationID, "B", "pending")
	f.ticket(t, req.ConfirmationID, "B")
	f.s.reconcile(f.ctx)
	f.restart()
	f.s.reconcile(f.ctx)
	f.s.reconcile(f.ctx)
	for id, node := range f.nodes {
		f.target(t, req.ConfirmationID, id, "updated")
		if node.tickets != 1 || node.prepares != 1 || node.applies != 1 {
			t.Fatalf("节点 %s 重复收到提交：票据 %d，准备 %d，应用 %d", id, node.tickets, node.prepares, node.applies)
		}
	}
	tasks, err := f.db.ListTasks(f.ctx, f.actor.ID, 0, 10)
	if err != nil || len(tasks) != 2 || tasks[0].Status != "succeeded" || tasks[1].Status != "succeeded" {
		t.Fatalf("确认竞争后逐节点任务卡异常：%+v %v", tasks, err)
	}
	audit, err := f.log.List(f.ctx, f.actor.ID, 0, 10)
	if err != nil || len(audit) != 5 {
		t.Fatalf("提交、签票、完成审计异常：%+v %v", audit, err)
	}
}

func TestPluginBatchRejectsChangedPreparationAndPartialReceipt(t *testing.T) {
	f := setup(t)
	const first, second = "process.native", "process.docker"
	a := f.nodes["A"]
	a.pluginID, a.secondPluginID = first, second
	i := inspection()
	i.HasAgent, i.PluginIDs = false, []string{first, second}
	nodes, err := f.db.Nodes(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []string{"ticket", "prepare"} {
		a.secondPluginInstalled = false
		req := CreateRequest{ConfirmationID: "confirmation-" + step, ArchiveSha256: hash, ComponentIDs: i.PluginIDs, NodeIDs: []string{"A"}, InstallComponentsByNode: map[string][]string{"A": {second}}}
		b, err := f.s.Create(f.ctx, f.actor, "inspection", req, func(commit func(Inspection, []store.Node) error) error { return commit(i, nodes) })
		if err != nil {
			t.Fatal(err)
		}
		if step == "ticket" {
			a.secondPluginInstalled = true
			if _, err := f.s.Ticket(f.ctx, f.actor, "", b.ID, "A", false); !errors.Is(err, ErrConflict) || a.tickets != 0 {
				t.Fatalf("安装意图变化后仍签票：%d %v", a.tickets, err)
			}
			f.target(t, b.ID, "A", "notSubmitted")
			continue
		}
		f.ticket(t, b.ID, "A")
		a.secondPluginInstalled = true
		f.s.reconcile(f.ctx)
		f.s.reconcile(f.ctx)
		f.target(t, b.ID, "A", "failed")
		if a.applies != 0 {
			t.Fatal("节点安装状态变化后仍派发应用")
		}
	}
	for _, ids := range [][]any{{first}, {first, first}, {first, second, "extra"}, {first, second}} {
		r := &v1.TaskStatus{State: v1.TaskState_TASK_STATE_SUCCEEDED, Output: object(map[string]any{"archiveSha256": hash, "applied": ids, "agentRestarted": false})}
		want := "needsReview"
		if slices.Equal(ids, []any{first, second}) {
			want = "updated"
		}
		if state, _ := applyResult(r, hash, second+"+"+first); state != want {
			t.Fatalf("回执 %v 为 %s，应为 %s", ids, state, want)
		}
	}
}
