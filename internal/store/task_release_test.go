package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReleaseTaskConcurrentProjectionCannotReopenDeletion(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	a, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := a.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	if err := a.AddNode(ctx, Node{ID: "offline"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := a.SaveInstance(ctx, "game", "offline", "docker", "remote", []byte(`{"deleting":true}`)); err != nil {
		t.Fatal(err)
	}
	old := []byte(`{"action":"delete","status":"needsReview","steps":[{"taskId":"original-node-task"}]}`)
	if err := a.WriteInstanceOperation(ctx, "op", "offline", "game", "needsReview", old, true); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.ExecContext(ctx, `INSERT INTO panel_port_claims(node_id,port,instance_id,instance_name,remote_id,provider,operation_id,status,protocols,purpose,pending_operation,pending_protocols) VALUES
 ('offline',10001,'game','game','remote','docker','op','needsReview',1,'game','',0),
 ('offline',10002,'game','game','remote','docker','old','assigned',1,'game','op',2),
 ('offline',10003,'other','other','other','docker','unrelated','reserved',1,'game','',0)`); err != nil {
		t.Fatal(err)
	}
	u := ExternalTaskUpdate{ExternalKey: "instance-op:op", OwnerID: 1, TaskType: "instance.delete", Status: "running"}
	task, err := a.SyncExternalTask(ctx, u)
	if err != nil || !task.ReleaseSupported {
		t.Fatal(task, err)
	}
	updates, stop := a.SubscribeTasks()
	defer stop()
	inside, resume, synced := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		_, err := b.syncExternalTask(ctx, u, func(*sql.Tx) error { close(inside); <-resume; return nil })
		synced <- err
	}()
	select {
	case <-inside:
	case err := <-synced:
		t.Fatal(err)
	}
	started, released := make(chan struct{}), make(chan error, 1)
	go func() {
		close(started)
		got, target, change, err := a.ReleaseTask(ctx, task.ID, "")
		if err == nil && (!change || got.ID != task.ID || got.Status != "interrupted" || got.ReleaseSupported || target != u.ExternalKey) {
			err = errors.New("未更新原任务卡或未解除原业务")
		}
		released <- err
	}()
	<-started
	close(resume)
	if err := <-synced; err != nil {
		t.Fatal(err)
	}
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	select {
	case evt := <-updates:
		if evt.Status != "interrupted" || evt.ReleaseSupported {
			t.Fatal(evt)
		}
	default:
		t.Fatal("未发送解除事件")
	}
	// 后台随后持旧数据再次发来成功或标记删除，既不能覆盖任务卡，也不能重新占用。
	u.Status = "succeeded"
	if _, err := b.SyncExternalTask(ctx, u); err != nil {
		t.Fatal(err)
	}
	if err := b.WriteInstanceOperation(ctx, "op", "offline", "game", "running", old, false); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if err := b.SetInstanceDeleting(ctx, "op", "offline", "game", true); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	got, _, changed, err := b.ReleaseTask(ctx, task.ID, "")
	if err != nil || changed || got.Status != "interrupted" || !strings.Contains(got.Error, "结果未确认") {
		t.Fatal(got, changed, err)
	}
	if got, err := a.Instance(ctx, "game"); err != nil || strings.Contains(string(got), "deleting") {
		t.Fatal(string(got), err)
	}
	if got, err := a.InstanceOperation(ctx, "op"); err != nil || !strings.Contains(string(got), "original-node-task") {
		t.Fatal(string(got), err)
	}
	var reserved, assigned, unrelated int
	if err := a.db.QueryRowContext(ctx, `SELECT count(*) FILTER(WHERE port=10001), count(*) FILTER(WHERE port=10002 AND status='assigned' AND pending_operation=''),
 count(*) FILTER(WHERE port=10003 AND operation_id='unrelated') FROM panel_port_claims`).Scan(&reserved, &assigned, &unrelated); err != nil || reserved != 0 || assigned != 1 || unrelated != 1 {
		t.Fatal(reserved, assigned, unrelated, err)
	}
}

func TestReleaseTaskByOriginalOperationWithoutTaskCard(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	const setup = `
 INSERT INTO panel_environment_ops(id,node_id,registration,target,owner_id,next_ns,data) VALUES ('env','a','reg','image',1,0,'{"phase":"needsReview","taskId":"old-env"}');
 INSERT INTO panel_node_upgrade_batches(id,owner_id,username,inspection_id,archive_sha256,archive_size,target_os,target_arch,signing_key_id,created_at_ns)
 VALUES ('batch',1,'admin','i','sha',1,'linux','amd64','key',0),('child',1,'admin','i','sha',1,'linux','amd64','key',0);
 INSERT INTO panel_node_upgrade_targets(batch_id,node_id,name,status,deadline_ns,apply_task_id) VALUES
 ('batch','a','A','needsReview',0,'old-upgrade'),('batch','b','B','applying',0,'other-upgrade'),('child','c','C','preparing',0,'');
 INSERT INTO panel_release_upgrades(id,owner_id,username,session_id,phase,panel_selected,payload,created_at_ns) VALUES
 ('release',1,'admin','session','plugins',0,'{}',0),('updater',1,'admin','session','panelHandoff',1,'{}',0);
 INSERT INTO panel_release_children(batch_id,release_id,baseline) VALUES ('child','release','');
 INSERT INTO panel_release_nodes(node_id,release_id) VALUES ('c','release');
 INSERT INTO panel_steam_operations(id,node_id,owner_id,instance_id,directory_key,status,revision,data) VALUES
 ('steam','a',1,'game','dir','needsReview',1,'{"action":"install","phase":"needsReview"}'),
 ('mc','a',1,'game','mcd','savingInstance',1,'{"action":"minecraftBedrockInstall","phase":"savingInstance"}');
 INSERT INTO panel_minecraft_mod_operations(id,node_id,registration,instance_id,owner_id,status,data) VALUES ('mod','a','reg','game',1,'needsReview','{"status":"needsReview"}');
 INSERT INTO panel_instance_schedule_runs(id,schedule_id,instance_id,node_id,schedule_version,trigger_sec,trigger_nano,status,revision,updated_sec,updated_nano,operation_id,data)
 VALUES ('run','plan','game','a',1,0,0,'needsReview',1,0,0,'run-forcestop','{"status":"needsReview"}');
 INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES
 ('run-stop','a','game','needsReview','{"ScheduleRunID":"run","status":"needsReview"}'),
 ('run-forcestop','a','game','running','{"ScheduleRunID":"run","status":"running"}'),
 ('p1','a','other','running','{"PowerBatchID":"power","status":"running"}'),
 ('p2','b','third','completed','{"PowerBatchID":"power","status":"completed"}');
 INSERT INTO panel_instance_power_batches(id,settled,data) VALUES ('power',0,'{"Entries":[{"OperationID":"p1"},{"OperationID":"p2"}]}');`
	if _, err := s.db.ExecContext(ctx, setup); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := s.ReleaseTask(ctx, 0, "release-upgrade:updater"); !errors.Is(err, ErrTaskReleaseUnsupported) {
		t.Fatal("不得接管已交给面板独立更新器的事务：", err)
	}
	for _, tc := range []struct{ key, check string }{
		{"environment:env", `SELECT terminal=1 AND revision=2 AND json_extract(data,'$.taskId')='old-env' FROM panel_environment_ops WHERE id='env'`},
		{"node-upgrade:batch:a", `SELECT count(*)=2 FROM panel_node_upgrade_targets WHERE batch_id='batch' AND (node_id='a' AND status='failed' AND apply_task_id='old-upgrade' OR node_id='b' AND status='applying')`},
		{"release-upgrade:release", `SELECT NOT EXISTS(SELECT 1 FROM panel_release_nodes WHERE release_id='release') AND (SELECT status='failed' FROM panel_node_upgrade_targets WHERE batch_id='child')`},
		{"steam:steam", `SELECT status='failed' AND revision=2 FROM panel_steam_operations WHERE id='steam'`},
		{"minecraft:mc", `SELECT status='failed' AND revision=2 FROM panel_steam_operations WHERE id='mc'`},
		{"minecraft-mod:mod", `SELECT status='failed' AND revision=2 FROM panel_minecraft_mod_operations WHERE id='mod'`},
		{"schedule-run:run", `SELECT count(*)=2 FROM panel_instance_operations WHERE id IN ('run-stop','run-forcestop') AND status='failed'`},
		{"instance-power-batch:power", `SELECT count(*)=2 FROM panel_instance_operations WHERE id='p1' AND status='failed' OR id='p2' AND status='completed'`},
	} {
		t.Run(tc.key, func(t *testing.T) {
			if key := "steam:mc"; tc.key == "minecraft:mc" {
				if _, _, _, err := s.ReleaseTask(ctx, 0, key); !errors.Is(err, ErrTaskNotFound) {
					t.Fatal("错误业务类型被接受：", err)
				}
			}
			if task, _, changed, err := s.ReleaseTask(ctx, 0, tc.key); err != nil || !changed || task.ID != 0 {
				t.Fatal(task, changed, err)
			}
			if _, _, changed, err := s.ReleaseTask(ctx, 0, tc.key); err != nil || changed {
				t.Fatal(changed, err)
			}
			var ok bool
			if err := s.db.QueryRowContext(ctx, tc.check).Scan(&ok); err != nil || !ok {
				t.Fatal(ok, err)
			}
		})
	}
}
