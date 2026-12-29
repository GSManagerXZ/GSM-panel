package store

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestInstanceGamePresetBindingPreservesConcurrentFields(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	other, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := s.AddNode(ctx, Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	const instanceID = "instance"
	initial := []byte(`{"ID":"instance","NodeID":"node","Name":"旧名","Version":1,"Revision":7,"MemberIDs":[1]}`)
	if _, err := s.sql.Exec(ctx, "TestFixture", `INSERT INTO panel_instances(id,node_id,provider,remote_id,data) VALUES(?,?,?,?,?)`, instanceID, "node", "native", "remote-1", initial); err != nil {
		t.Fatal(err)
	}
	// 调用方读到 Version=1 的旧实例，随后另一连接只改成员（不改 Version）。
	// 绑定预设不得整份覆盖，把并发写入的成员回滚成旧值。
	if _, err := other.sql.Exec(ctx, "TestFixture", `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.MemberIDs',json('[2]')) AS BLOB) WHERE id=?`, instanceID); err != nil {
		t.Fatal(err)
	}
	load := func() []byte {
		t.Helper()
		var stored []byte
		if err := s.db.QueryRowContext(ctx, `SELECT data FROM panel_instances WHERE id=?`, instanceID).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		return stored
	}
	written, err := s.UpdateInstanceGamePreset(ctx, instanceID, "builtin:paper", 1)
	if err != nil {
		t.Fatal(err)
	}
	if string(written) != string(load()) {
		t.Fatalf("绑定预设返回的数据与提交后不一致：%s / %s", written, load())
	}
	var got struct {
		GamePresetID string  `json:"gamePresetId"`
		Version      int64   `json:"Version"`
		Revision     int64   `json:"Revision"`
		Name         string  `json:"Name"`
		MemberIDs    []int64 `json:"MemberIDs"`
	}
	if err := json.Unmarshal(load(), &got); err != nil {
		t.Fatal(err)
	}
	if got.GamePresetID != "builtin:paper" || got.Version != 2 || got.Revision != 7 || got.Name != "旧名" || len(got.MemberIDs) != 1 || got.MemberIDs[0] != 2 {
		t.Fatalf("绑定预设改动了并发字段：%+v", got)
	}
	if _, err := s.UpdateInstanceGamePreset(ctx, instanceID, "", 1); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("旧版本绑定应冲突：%v", err)
	}
	written, err = s.UpdateInstanceGamePreset(ctx, instanceID, "", 2)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(written, &fields); err != nil {
		t.Fatal(err)
	}
	if _, exists := fields["gamePresetId"]; exists {
		t.Fatalf("清空预设仍保留 gamePresetId：%v", fields)
	}
	if fields["Version"] != float64(3) || fields["Name"] != "旧名" || fields["Revision"] != float64(7) {
		t.Fatalf("清空预设改动了其它字段：%v", fields)
	}
	// 在途操作仍拒绝绑定，且失败不留下版本变化。
	if _, err := s.sql.Exec(ctx, "TestFixture", `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES('op','node',?,'pending','{}')`, instanceID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateInstanceGamePreset(ctx, instanceID, "builtin:paper", 3); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("在途操作期间绑定应冲突：%v", err)
	}
	if _, err := s.sql.Exec(ctx, "TestFixture", `UPDATE panel_instance_operations SET status='completed' WHERE id='op'`); err != nil {
		t.Fatal(err)
	}
	// 未启用的本地预设仍拒绝绑定。
	if _, err := s.sql.Exec(ctx, "TestFixture", `INSERT INTO panel_game_presets(id,source,revision,archived,updated_at,data) VALUES('local:archived','local',1,1,1,'{}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateInstanceGamePreset(ctx, instanceID, "local:archived", 3); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("归档预设绑定应冲突：%v", err)
	}
	if err := json.Unmarshal(load(), &fields); err != nil {
		t.Fatal(err)
	}
	if fields["Version"] != float64(3) || fields["gamePresetId"] != nil {
		t.Fatalf("失败的绑定不应提交：%v", fields)
	}
}

func TestGamePresetCreateReplayAndUpdateConflictWithinWrite(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	row := GamePresetRecord{ID: "local:sample", Source: "local", Revision: 1, UpdatedAt: 1, Data: []byte(`{"id":"local:sample"}`)}
	data, created, err := s.CreateGamePreset(ctx, 1, "request-1", []byte("digest"), row)
	if err != nil || !created || string(data) != string(row.Data) {
		t.Fatal(data, created, err)
	}
	same, created, err := s.CreateGamePreset(ctx, 1, "request-1", []byte("digest"), row)
	if err != nil || created || string(same) != string(row.Data) {
		t.Fatalf("同摘要重放应返回原回执：%q created=%v err=%v", same, created, err)
	}
	if _, _, err := s.CreateGamePreset(ctx, 1, "request-1", []byte("other"), row); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("同请求号不同摘要应冲突：%v", err)
	}
	next := row
	next.Revision = 2
	next.Data = []byte(`{"id":"local:sample","revision":2}`)
	if err := s.UpdateGamePreset(ctx, next, 0, false); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("过期版本应冲突：%v", err)
	}
	if err := s.UpdateGamePreset(ctx, next, 1, false); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateGamePreset(ctx, next, 1, false); !errors.Is(err, ErrGamePresetConflict) {
		t.Fatalf("已提交后的旧版本应冲突：%v", err)
	}
	missing := next
	missing.ID = "local:missing"
	if err := s.UpdateGamePreset(ctx, missing, 2, false); !errors.Is(err, ErrGamePresetNotFound) {
		t.Fatalf("不存在的预设应报告不存在：%v", err)
	}
	stored, err := s.GamePresetRecord(ctx, row.ID)
	if err != nil || stored.Revision != 2 || string(stored.Data) != string(next.Data) {
		t.Fatalf("保存后的预设 = %+v，错误 %v", stored, err)
	}
}

func TestGamePresetConcurrentCreateAndUpdate(t *testing.T) {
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
	row := GamePresetRecord{ID: "local:race", Source: "local", Revision: 1, UpdatedAt: 1, Data: []byte(`{"id":"local:race"}`)}
	type createResult struct {
		data    []byte
		created bool
		err     error
	}
	created := make(chan createResult, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, s := range []*Store{a, b} {
		wg.Add(1)
		go func(s *Store) {
			defer wg.Done()
			<-start
			data, fresh, err := s.CreateGamePreset(ctx, 1, "request-race", []byte("digest"), row)
			created <- createResult{data, fresh, err}
		}(s)
	}
	close(start)
	wg.Wait()
	close(created)
	fresh := 0
	for r := range created {
		if r.err != nil {
			t.Fatal(r.err)
		}
		if r.created {
			fresh++
		}
		if string(r.data) != string(row.Data) {
			t.Fatalf("并发创建回执不一致：%q", r.data)
		}
	}
	if fresh != 1 {
		t.Fatalf("同一请求号并发创建必须恰有一路新建，实际 %d", fresh)
	}
	next := row
	next.Revision = 2
	next.Data = []byte(`{"id":"local:race","revision":2}`)
	errs := make(chan error, 2)
	start = make(chan struct{})
	for _, s := range []*Store{a, b} {
		wg.Add(1)
		go func(s *Store) {
			defer wg.Done()
			<-start
			errs <- s.UpdateGamePreset(ctx, next, 1, false)
		}(s)
	}
	close(start)
	wg.Wait()
	close(errs)
	ok := 0
	for err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrGamePresetConflict):
		default:
			t.Fatal(err)
		}
	}
	if ok != 1 {
		t.Fatalf("同一版本并发更新必须恰有一路成功，实际 %d", ok)
	}
	stored, err := a.GamePresetRecord(ctx, row.ID)
	if err != nil || stored.Revision != 2 || string(stored.Data) != string(next.Data) {
		t.Fatalf("并发后的预设 = %+v，错误 %v", stored, err)
	}
}

func TestGamePresetBackupDirectoryEditRacesWithBackupAdmission(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "panel.sqlite")
	editDB, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer editDB.Close()
	backupDB, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer backupDB.Close()
	if err := editDB.AddNode(ctx, Node{ID: "node"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	row := GamePresetRecord{ID: "local:sample", Source: "local", Revision: 1, Data: []byte(`{"backupDirectories":["old"]}`)}
	if _, _, err = editDB.CreateGamePreset(ctx, 1, "request-create", []byte("digest"), row); err != nil {
		t.Fatal(err)
	}
	if err := editDB.SaveInstance(ctx, "instance", "node", "native", "remote", []byte(`{"gamePresetId":"local:sample","WorkDir":"/work","RemoteID":"remote"}`)); err != nil {
		t.Fatal(err)
	}
	op := SaveOp{SaveView: SaveView{ID: "op", RequestID: "request-backup", Kind: "backup", Status: "queued", Revision: 1, SaveID: "entry"},
		InstanceID: "instance", NodeID: "node", Edition: DirectoryBackupEdition, PresetID: row.ID, PresetRevision: row.Revision, BackupWorkDir: "/work", BackupRemoteID: "remote"}
	next := row
	next.Revision++
	next.Data = []byte(`{"backupDirectories":["new"]}`)
	start := make(chan struct{})
	editResult, backupResult := make(chan error, 1), make(chan error, 1)
	go func() { <-start; editResult <- editDB.UpdateGamePreset(ctx, next, row.Revision, true) }()
	go func() { <-start; backupResult <- backupDB.AddSaveOp(ctx, op) }()
	close(start)
	editErr, backupErr := <-editResult, <-backupResult
	stored, err := editDB.GamePresetRecord(ctx, row.ID)
	if err != nil {
		t.Fatal(err)
	}
	if editErr == nil {
		if stored.Revision != next.Revision || !errors.Is(backupErr, ErrGamePresetConflict) {
			t.Fatal("先提交目录更新不得再受理旧目录", stored, backupErr)
		}
	} else {
		var blocked *GamePresetBackupConflict
		if backupErr != nil || !errors.As(editErr, &blocked) || blocked.InstanceID != op.InstanceID || stored.Revision != row.Revision {
			t.Fatal("先受理备份必须回滚整个预设更新", editErr, backupErr, stored)
		}
	}
}
