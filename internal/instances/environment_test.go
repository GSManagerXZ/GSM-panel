package instances

import (
	"errors"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func TestJavaEnvironmentCreateEditPreserveExplicitClear(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	ctx := t.Context()
	w.c.JavaHome = true
	id, other := operationID(), operationID()
	in.Config["environmentId"] = id
	var saved string
	rev := int64(0)
	javaReads := 0
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		if action == "java.list" {
			javaReads++
			return map[string]any{"installations": []any{map[string]any{"environmentId": id, "state": "ready", "version": "21.0.7", "os": "linux", "arch": "x86_64"}}}, nil
		}
		if action != "instance.save" {
			t.Fatal(action)
		}
		cfg := maps.Clone(input["config"].(map[string]any))
		if v, present := cfg["environmentId"]; present {
			saved, _ = v.(string)
		}
		if saved == "" {
			delete(cfg, "environmentId")
		} else {
			cfg["environmentId"] = saved
		}
		rev++
		out := catalogReply(w.saveID, rev, map[string]any{"name": input["name"], "config": cfg})
		var err error
		w.snap, err = instancewire.DecodeSnapshot(instancewire.Native, out)
		if err != nil {
			t.Fatal(err)
		}
		return out, nil
	}
	v, err := s.Create(ctx, a, in)
	if err != nil || v.Status != opCompleted || saved != id || javaReads != 1 {
		t.Fatal(v, err, saved, javaReads)
	}
	edit := EditInput{Version: 1, Name: "原绑定保留", WorkDir: in.WorkDir, Config: map[string]any{"mode": "pty", "startCommand": "java -jar server.jar", "cols": 80, "rows": 24}}
	w.c.JavaHome = false // 不能新增或清除，但旧客户端的省略不造成变更。
	after, err := s.Edit(ctx, a, v.InstanceID, edit)
	if err != nil || after.Status != opCompleted || saved != id || javaReads != 1 {
		t.Fatal(after, err, saved, javaReads)
	}
	detail, err := s.Detail(ctx, a, v.InstanceID)
	if err != nil || detail.Config["environmentId"] != id || detail.Config["startCommand"] != "java -jar server.jar" {
		t.Fatal(detail, err)
	}
	edit.Version = detail.Version
	edit.Config["environmentId"] = nil
	if _, err := s.Edit(ctx, a, v.InstanceID, edit); !errors.Is(err, ErrInvalid) {
		t.Fatalf("old runner allowed mutation: %v", err)
	}
	w.c.JavaHome = true
	edit.Config["environmentId"] = other
	if _, err := s.Edit(ctx, a, v.InstanceID, edit); !errors.Is(err, ErrInvalid) || rev != 2 {
		t.Fatalf("different node or missing JDK allowed: %v", err)
	}
	edit.Config["environmentId"] = nil
	after, err = s.Edit(ctx, a, v.InstanceID, edit)
	if err != nil || after.Status != opCompleted || saved != "" || javaReads != 2 {
		t.Fatal(after, err, saved, javaReads)
	}
}

func TestJavaEnvironmentSaveAndRestartKeepsOriginalWhenChanged(t *testing.T) {
	s, w, a, in := catalogFixture(t)
	ctx := t.Context()
	if err := s.db.CreateAdmin("admin", "fixture-long-password"); err != nil {
		t.Fatal(err)
	}
	u, token, err := s.db.Login("admin", "fixture-long-password", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	a.User = u
	a.SessionID, err = s.db.InstanceSessionID(ctx, token, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	w.c.JavaHome = true
	id, run := operationID(), operationID()
	r := Record{ID: operationID(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: w.saveID, Name: in.Name,
		Mode: "pty", State: "running", RunID: run, RunMode: "pty", WorkDir: in.WorkDir, Version: 1, Revision: 1}
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	cfg := map[string]any{"mode": "pty", "program": "java", "args": []any{"-jar", "server.jar"}, "environmentId": id}
	w.snap = instancewire.Snapshot{ID: r.RemoteID, Name: r.Name, Mode: "pty", State: "running", RunID: run, RunMode: "pty", Revision: 1, Config: cfg}
	checkRevision := float64(1)
	checks := 0
	w.call = func(action, _ string, input map[string]any) (map[string]any, error) {
		switch action {
		case "instance.save":
			config := expectedEnvironmentConfig(input["config"].(map[string]any), id)
			out := catalogReply(w.saveID, w.snap.Revision+1, map[string]any{"config": config, "name": input["name"]})
			out["state"] = "running"
			out["run"] = map[string]any{"runId": run, "mode": "pty", "state": "running", "terminalCapable": true}
			w.snap, _ = instancewire.DecodeSnapshot(instancewire.Native, out)
			return out, nil
		case "instance.environmentCheck":
			checks++
			return map[string]any{"instanceId": r.RemoteID, "revision": checkRevision, "environmentId": id, "ready": true}, nil
		default:
			t.Fatalf("不应派发电源动作：%s", action)
			return nil, nil
		}
	}
	edit := EditInput{Version: 1, Name: in.Name, WorkDir: in.WorkDir, Config: map[string]any{"mode": "pty", "startCommand": "java -jar server.jar"}, Restart: true}
	v, err := s.Edit(ctx, a, r.ID, edit)
	if err != nil || v.Action != "edit" || v.Status != opCompleted || !strings.Contains(v.Message, "配置已保存") || checks != 1 || w.snap.RunID != run {
		t.Fatal(v, err, checks, w.snap)
	}
	edit.Version = 2
	checkRevision = 3
	v, err = s.Edit(ctx, a, r.ID, edit)
	if err != nil || v.Action != "restart" || checks != 2 {
		t.Fatal(v, err, checks)
	}
	checkRevision = 2
	if err := s.advanceOperation(ctx, v.ID, r.ID); err != nil {
		t.Fatal(err)
	}
	op, err := s.readOperation(ctx, v.ID)
	if err != nil || op.Status != opFailed || checks != 3 || w.snap.RunID != run {
		t.Fatal(op, err, checks, w.snap)
	}
}
