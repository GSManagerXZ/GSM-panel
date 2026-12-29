package instances

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func directoryBackupFixture(t *testing.T) (*Service, *saveTestWire, Actor, Record, BackupInput) {
	t.Helper()
	s, w, a, r := saveFixture(t)
	ctx := t.Context()
	p, _, err := gamepresets.New(s.db).Create(ctx, a.User.ID, gamepresets.CreateInput{RequestID: uuid.NewString(), Definition: gamepresets.Definition{
		TypeName: "Terraria", DisplayName: "测试本地预设", Version: "1", BackupDirectories: []string{"saves", "data/player"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	r.GamePresetID = p.ID
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	w.c.DirectoryBackupVersion = 1
	base := w.call
	w.call = func(action, key string, m map[string]any) (map[string]any, error) {
		if action != instancewire.SaveAction {
			return base(action, key, m)
		}
		if m["operation"] != "inspect" || m["edition"] != "directories" || m["layoutHint"] != "directories" || m["instanceId"] != r.ID {
			t.Fatalf("检查必须绑定原实例和目录备份协议：%v", m)
		}
		out := map[string]any{"library": map[string]any{"exists": false}, "pendingOps": []any{}}
		if key := m["saveId"]; key != nil {
			out["itemsScanned"] = true
			out["items"] = []any{map[string]any{"saveId": key, "zipExists": true, "metaValid": true, "sizeBytes": 123, "sha256": strings.Repeat("f", 64), "revision": "original-zip"}}
		}
		return out, nil
	}
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if node != r.NodeID || action != instancewire.SaveAction || request != w.last["opId"] {
			t.Fatalf("回执必须来自原节点与原派发键：%q %q %q", node, action, request)
		}
		out := map[string]any{"committed": true, "saveId": w.last["saveId"], "libraryId": r.ID, "instanceId": r.ID,
			"opId": request, "requestId": request, "sizeBytes": 123, "unpackedBytes": 104, "sha256": strings.Repeat("f", 64),
			"edition": "directories", "layout": "directories", "backupDirectories": w.last["backupDirectories"], "source": w.last["source"]}
		return instancewire.TaskResult{State: "succeeded", TaskID: task, Result: out}, nil
	}
	options, err := s.DirectoryBackupOptions(ctx, a, r.ID)
	if err != nil || !options.Supported || options.Kind != "directories" || options.ScopeVersion == "" || !reflect.DeepEqual(options.BackupDirectories, p.BackupDirectories) || !reflect.DeepEqual(options.AllowedModes, []string{"stopped", "stopAndResume"}) {
		t.Fatalf("目录备份选项：%+v %v", options, err)
	}
	return s, w, a, r, BackupInput{BackupPresetRef: options.BackupPresetRef, RequestID: uuid.NewString(), ScopeVersion: options.ScopeVersion}
}

func advanceBackupForTest(t *testing.T, s *Service, instance, id string, count int) store.SaveOp {
	t.Helper()
	for range count {
		o, err := s.findSaveOp(t.Context(), instance, id)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.advanceSave(t.Context(), o); err != nil {
			t.Fatal(err)
		}
	}
	o, err := s.findSaveOp(t.Context(), instance, id)
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestDirectoryBackupOriginalReceiptTicketAndSharedQuota(t *testing.T) {
	s, w, a, r, in := directoryBackupFixture(t)
	ctx := t.Context()
	if _, err := s.db.SetBackupLimit(ctx, "", new(int64(1)), 1); err != nil {
		t.Fatal(err)
	}
	w.submit = func(map[string]any) (string, error) {
		return "", status.Error(codes.Unavailable, "已执行但回执丢失")
	}
	out, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0)
	if err != nil || out.Status != "queued" {
		t.Fatal(out, err)
	}
	if again, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0); err != nil || again.ID != out.ID {
		t.Fatal(again, err)
	}
	listed, err := s.InstanceBackupOperations(ctx, a, r.ID, in.RequestID)
	if err != nil || len(listed) != 1 || listed[0].ID != out.ID {
		t.Fatal(listed, err)
	}
	final := advanceBackupForTest(t, s, r.ID, out.ID, 2)
	if final.Status != "succeeded" || w.SubmitCount() != 1 || !reflect.DeepEqual(w.last["backupDirectories"], []any{"saves", "data/player"}) {
		t.Fatal(final.Status, w.SubmitCount(), w.last)
	}
	items, err := s.InstanceBackups(ctx, a, r.ID)
	if err != nil || len(items) != 1 || items[0].ID != final.SaveID || items[0].Size != 123 {
		t.Fatal(items, err)
	}
	if mc, err := s.db.Saves(ctx, r.ID); err != nil || len(mc) != 0 {
		t.Fatal("通用 ZIP 不得混入 Minecraft 世界库", mc, err)
	}
	limit, err := s.DirectoryBackupOptions(ctx, a, r.ID)
	if err != nil || limit.Used != 1 || limit.Limit != 1 {
		t.Fatal(limit, err)
	}
	in.RequestID = uuid.NewString()
	if _, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0); !errors.As(err, new(*store.BackupFull)) {
		t.Fatal("已满不能受理手动备份", err)
	}
	path, calls := directoryBackupPath(r.ID, final.SaveID), 0
	w.transfer = func(node, p string, _ map[string]any, upload, _ bool, now, _ time.Time, _ uint64, revision string) (instancewire.FileTicket, error) {
		if node != r.NodeID || p != path || upload || revision != "original-zip" {
			t.Fatalf("下载必须绑定原节点、包和版本：%q %q %v %q", node, p, upload, revision)
		}
		calls++
		return instancewire.FileTicket{ID: uuid.NewString(), URL: "http://node.invalid/ticket", ExpiresAt: now.Add(time.Minute)}, nil
	}
	if _, err := s.IssueFileTransfer(ctx, a, r.ID, FileTransferInput{Direction: "download", Path: path, ScopeVersion: in.ScopeVersion}, false); !errors.Is(err, ErrConflict) || calls != 0 {
		t.Fatal("普通文件下载不应访问受管包", err, calls)
	}
	if got, err := s.InstanceBackupDownload(ctx, a, r.ID, final.SaveID, false); err != nil || calls != 1 || got.ID == "" {
		t.Fatal(got, calls, err)
	}
	if _, err := s.CreateInstanceBackup(ctx, a, r.ID, final.SaveID, "delete", BackupInput{RequestID: uuid.NewString()}, items[0].Version); !errors.Is(err, ErrConflict) {
		t.Fatal("有活跃票据时不能删除原包", err)
	}
}

func TestDirectoryBackupDispatchAfterConcurrentPresetEditOrRevocation(t *testing.T) {
	for _, edit := range []string{"preset", "session"} {
		t.Run(edit, func(t *testing.T) {
			s, w, a, r, in := directoryBackupFixture(t)
			ctx := t.Context()
			out, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0)
			if err != nil {
				t.Fatal(err)
			}
			// 卡在 freshInstance：预设/授权必须在节点读返回后的意图事务内再核对。
			gw := &blockingBackupGateway{saveTestWire: w, checked: make(chan struct{}), release: make(chan struct{})}
			s.wire = gw
			o, err := s.findSaveOp(ctx, r.ID, out.ID)
			if err != nil {
				t.Fatal(err)
			}
			ended := make(chan error, 1)
			go func() { ended <- s.advanceSave(ctx, o) }()
			select {
			case <-gw.checked:
			case <-time.After(5 * time.Second):
				t.Fatal("派发前检查未进入")
			}
			if edit == "preset" {
				_, err = gamepresets.New(s.db).Patch(ctx, in.PresetID, gamepresets.PatchInput{ExpectedRevision: in.PresetRevision,
					Files: new([]gamepresets.FileDefinition{{ID: "settings", Path: "settings.json", Parser: "json"}})})
			} else {
				r.MemberIDs = nil
				err = s.update(ctx, r)
			}
			close(gw.release)
			if err != nil {
				t.Fatal(err)
			}
			if err := <-ended; err != nil {
				t.Fatal(err)
			}
			last := advanceBackupForTest(t, s, r.ID, o.ID, 0)
			if last.Status != "failed" || w.SubmitCount() != 0 {
				t.Fatal("不得派发旧目录或已撤权的操作", last.Status, w.SubmitCount())
			}
		})
	}
}

func TestDirectoryBackupScheduleRotationAndStalePreset(t *testing.T) {
	s, w, a, r, in := directoryBackupFixture(t)
	ctx := t.Context()
	now := s.now()
	s.now = func() time.Time { return now }
	if _, err := s.db.SetBackupLimit(ctx, "", new(int64(1)), 1); err != nil {
		t.Fatal(err)
	}
	manual, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0)
	if err != nil {
		t.Fatal(err)
	}
	if last := advanceBackupForTest(t, s, r.ID, manual.ID, 2); last.Status != "succeeded" {
		t.Fatal(last)
	}
	plan, err := s.CreateSchedule(ctx, a, r.ID, CreateScheduleInput{RequestID: uuid.NewString(), SchedulePayload: SchedulePayload{
		Name: "目录备份", Rule: ScheduleRule{Type: "interval", IntervalSeconds: 3}, Actions: []ScheduleAction{{Type: "backup"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	claim := func() store.InstanceScheduleRun {
		t.Helper()
		row, err := s.db.InstanceSchedule(ctx, r.ID, plan.ID)
		if err != nil || row.NextAt == nil {
			t.Fatal(row, err)
		}
		started := now
		now = *row.NextAt
		if err = s.claimSchedule(ctx, row, started); err != nil {
			t.Fatal(err)
		}
		s.scheduleWG.Wait()
		runs, err := s.db.InstanceScheduleRuns(ctx, r.ID, plan.ID)
		if err != nil || len(runs) == 0 {
			t.Fatal(runs, err)
		}
		return runs[0]
	}
	runRow := claim()
	run, err := scheduleRunFromRow(runRow)
	if err != nil || run.DirectoryBackup == nil || run.DirectoryBackup.PresetRevision != in.PresetRevision || run.Steps[0].SaveOperationID == "" {
		t.Fatal(run, err)
	}
	if _, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", BackupInput{BackupPresetRef: in.BackupPresetRef, ScopeVersion: in.ScopeVersion, RequestID: uuid.NewString()}, 0); !errors.Is(err, ErrConflict) {
		t.Fatal("定时入队时手动不能夺占同一实例", err)
	}
	if op := advanceBackupForTest(t, s, r.ID, run.Steps[0].SaveOperationID, 2); op.Phase != "rotate" || !op.Published {
		t.Fatal(op)
	}
	before, err := s.InstanceBackups(ctx, a, r.ID)
	if err != nil || len(before) != 2 || before[0].State != "ready" || before[1].ID != manual.BackupID || before[1].State != "retiring" {
		t.Fatal("确认新包后才标记原包轮换", before, err)
	}
	if op := advanceBackupForTest(t, s, r.ID, run.Steps[0].SaveOperationID, 3); op.Status != "succeeded" || w.SubmitCount() != 3 {
		t.Fatal(op, w.SubmitCount())
	}
	row, err := s.db.InstanceScheduleRun(ctx, runRow.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.advanceScheduleRunStep(ctx, row, now); err != nil {
		t.Fatal(err)
	}
	after, err := s.InstanceBackups(ctx, a, r.ID)
	if err != nil || len(after) != 1 || after[0].ID != before[0].ID {
		t.Fatal("只保留新提交的定时备份", after, err)
	}
	if _, err := gamepresets.New(s.db).Patch(ctx, in.PresetID, gamepresets.PatchInput{ExpectedRevision: in.PresetRevision,
		Files: new([]gamepresets.FileDefinition{{ID: "settings", Path: "settings.json", Parser: "json"}})}); err != nil {
		t.Fatal(err)
	}
	stale, err := scheduleRunFromRow(claim())
	if err != nil || stale.Status != "failed" || stale.Steps[0].SaveOperationID != "" || !strings.Contains(stale.Steps[0].Message, "重新保存") || w.SubmitCount() != 3 {
		t.Fatal("旧计划不得使用新目录", stale, err, w.SubmitCount())
	}
}

func TestDirectoryBackupRechecksPublishedCleanup(t *testing.T) {
	s, w, a, r, in := directoryBackupFixture(t)
	ctx := t.Context()
	accepted, err := s.CreateInstanceBackup(ctx, a, r.ID, "", "backup", in, 0)
	if err != nil {
		t.Fatal(err)
	}
	baseTask := w.task
	var original map[string]any
	w.task = func(node, plugin, action, request, task string) (instancewire.TaskResult, error) {
		if w.last["operation"] == "recover" {
			if w.last["action"] != "finishCleanup" || w.last["targetOpId"] != original["opId"] || w.last["opId"] == original["opId"] {
				t.Fatal("已发布 ZIP 仅按原日志完成清理，不再打包", w.last)
			}
			return instancewire.TaskResult{State: "succeeded", Result: original}, nil
		}
		result, err := baseTask(node, plugin, action, request, task)
		original = result.Result
		result.Result["cleanupPending"] = true
		return result, err
	}
	o := advanceBackupForTest(t, s, r.ID, accepted.ID, 2)
	if o.Status != "needsReview" || !o.Published {
		t.Fatal(o)
	}
	if _, err := s.InstanceBackupOperation(ctx, a, r.ID, o.ID, "recover"); err != nil {
		t.Fatal(err)
	}
	original["cleanupPending"] = false
	if o = advanceBackupForTest(t, s, r.ID, o.ID, 2); o.Status != "succeeded" || w.SubmitCount() != 2 {
		t.Fatal(o, w.SubmitCount())
	}
	items, err := s.InstanceBackups(ctx, a, r.ID)
	if err != nil || len(items) != 1 || items[0].ID != o.SaveID {
		t.Fatal("恢复只收尾原 ZIP", items, err)
	}
}

type blockingBackupGateway struct {
	*saveTestWire
	getOnce          sync.Once
	checked, release chan struct{}
}

func (w *blockingBackupGateway) Get(ctx context.Context, node, provider, remote string) (instancewire.Snapshot, error) {
	// fileRoot 的第一读先通过，后续运行态读取才与预设编辑重叠。
	first := false
	w.getOnce.Do(func() { first = true })
	if !first {
		close(w.checked)
		select {
		case <-w.release:
		case <-ctx.Done():
			return instancewire.Snapshot{}, ctx.Err()
		}
	}
	return w.saveTestWire.Get(ctx, node, provider, remote)
}
