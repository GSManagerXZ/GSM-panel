package instances

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestGameConfigsScopeVersionAuditAndReplay(t *testing.T) {
	s, w, a, _, r, binding := fileFixture(t)
	history, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer history.Close()
	s.history = history
	ctx := t.Context()
	r.GamePresetID = "builtin:minecraft-java"
	r.Version = 1
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	var writes, duplicateReads int
	duplicateExists := true
	text, rev := "# secret-fixture\r\nmotd=Old\r\nunknown=keep\r\n", "v1"
	w.call = func(action, key string, p map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": binding["generation"], "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			if p["path"] != "server.properties" {
				if p["operation"] != "readText" {
					t.Fatal("不应写入非目标文件")
				}
				if p["path"] == "config.yml" {
					duplicateReads++
					if duplicateExists {
						return map[string]any{"text": "option: true\n", "revision": "v1"}, nil
					}
				}
				return nil, status.Error(codes.NotFound, "缺失")
			}
			if p["operation"] == "readText" {
				return map[string]any{"text": text, "revision": rev}, nil
			}
			if p["operation"] == "writeText" && p["revision"] == rev {
				writes++
				text = p["text"].(string)
				rev = "v2"
				return map[string]any{"revision": rev}, nil
			}
		}
		t.Fatalf("意外调用：%s", action)
		return nil, nil
	}
	view, err := s.GameConfigs(ctx, a, r.ID)
	if err != nil {
		t.Fatal(err)
	}
	var first GameConfigFileView
	duplicate, missing := 0, 0
	for _, f := range view.Files {
		if f.Path == "server.properties" {
			first = f
		}
		if f.Status == "duplicate" {
			duplicate++
		}
		if f.Status == "missing" {
			missing++
		}
	}
	if first.Status != "present" || len(first.Document) != 2 || duplicate != 3 || missing == 0 || duplicateReads != 1 {
		t.Fatal(first, duplicate, missing, duplicateReads)
	}
	duplicateExists = false
	view, err = s.GameConfigs(ctx, a, r.ID)
	if err != nil || duplicateReads != 2 {
		t.Fatal(duplicateReads, err)
	}
	for _, f := range view.Files {
		if f.Path == "config.yml" && (f.Status != "missing" || f.Text != nil) {
			t.Fatal(f)
		}
	}
	rows, err := history.List(ctx, 0, 0, 10)
	if err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	in := GameConfigSaveInput{RequestID: uuid.NewString(), PresetID: r.GamePresetID, PresetRevision: 1, ScopeVersion: first.ScopeVersion, Revision: first.Revision, Changes: []gamepresets.Change{{ID: first.Document[0].EditID, Value: json.RawMessage(`"New"`)}}}
	for range 2 {
		out, err := s.SaveGameConfig(ctx, a, r.ID, first.FileID, in)
		if err != nil || out.Status != opCompleted || out.ID != in.RequestID {
			t.Fatal(out, err)
		}
	}
	if writes != 1 || text != "# secret-fixture\r\nmotd=New\r\nunknown=keep\r\n" {
		t.Fatal(writes, text)
	}
	in.RequestID = uuid.NewString()
	if _, err := s.SaveGameConfig(ctx, a, r.ID, first.FileID, in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	in.Revision = rev
	in.PresetRevision++
	if _, err := s.SaveGameConfig(ctx, a, r.ID, first.FileID, in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	in.PresetRevision--
	in.ScopeVersion = strings.Repeat("0", 64)
	if _, err := s.SaveGameConfig(ctx, a, r.ID, first.FileID, in); !errors.Is(err, ErrFileScope) {
		t.Fatal(err)
	}
	in.ScopeVersion = first.ScopeVersion
	if _, err := s.SaveGameConfig(ctx, a, r.ID, "bungeecord-config", in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	r.MemberIDs = nil
	if err := s.update(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveGameConfig(ctx, a, r.ID, first.FileID, in); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	rows, err = history.List(ctx, 0, 0, 10)
	if err != nil || len(rows) != 1 || rows[0].Operation != "writeInstanceFile" || strings.Contains(rows[0].OperationLabel, "secret-fixture") || writes != 1 {
		t.Fatal(rows, writes, err)
	}
}

func TestGameConfigPresetUpdatedDuringRead(t *testing.T) {
	s, w, a, _, r, binding := fileFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p := gamepresets.New(s.db)
	d := gamepresets.Definition{TypeName: "本地", DisplayName: "本地", Version: "1", Files: []gamepresets.FileDefinition{{ID: "settings", Path: "settings.json", Parser: gamepresets.ParserJSON}}}
	preset, _, err := p.Create(ctx, a.User.ID, gamepresets.CreateInput{RequestID: uuid.NewString(), Definition: d})
	if err != nil {
		t.Fatal(err)
	}
	r.GamePresetID, r.Version = preset.ID, 1
	if err := s.put(ctx, r); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	writes := 0
	w.call = func(action, key string, params map[string]any) (map[string]any, error) {
		switch action {
		case "file.instanceCapabilities":
			return map[string]any{"version": float64(1), "nodeId": r.NodeID, "generation": binding["generation"], "os": "linux"}, nil
		case "file.resolveDirectory":
			return map[string]any{"nodeId": r.NodeID, "binding": binding}, nil
		case fileAction:
			if params["operation"] == "readText" {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				return map[string]any{"text": `{"port":1}`, "revision": "v1"}, nil
			}
			writes++
		}
		return nil, status.Error(codes.Aborted, "测试不允许写入")
	}
	in := GameConfigSaveInput{RequestID: uuid.NewString(), PresetID: preset.ID, PresetRevision: 1, ScopeVersion: (fileScope{binding: binding}).version(r.ID), Revision: "v1", Changes: []gamepresets.Change{{ID: "1", Value: json.RawMessage(`"2"`)}}}
	done := make(chan error, 1)
	go func() { _, err := s.SaveGameConfig(ctx, a, r.ID, "settings", in); done <- err }()
	select {
	case <-entered:
	case e := <-done:
		t.Fatal(e)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	d.Version = "2"
	_, err = p.Update(ctx, preset.ID, gamepresets.UpdateInput{ExpectedRevision: 1, Definition: d})
	close(release)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, store.ErrGamePresetConflict) || writes != 0 {
		t.Fatal(writes, err)
	}
}

func TestSetGamePresetOnlyChangesPanelMetadata(t *testing.T) {
	s, wire, actor, in := catalogFixture(t)
	r := Record{ID: uuid.NewString(), NodeID: in.NodeID, Provider: instancewire.Native, RemoteID: uuid.NewString(), Name: "测试", Mode: "native", Version: 1, Revision: 7}
	if err := s.put(t.Context(), r); err != nil {
		t.Fatal(err)
	}
	wire.call = func(string, string, map[string]any) (map[string]any, error) {
		t.Fatal("仅更新预设时不得调用节点")
		return nil, nil
	}
	wake := s.Changes()
	view, err := s.SetGamePreset(t.Context(), actor, r.ID, SetGamePresetInput{Version: 1, GamePresetID: new("builtin:paper")})
	if err != nil || view.GamePresetID != "builtin:paper" || view.Version != 2 || view.Revision != 7 {
		t.Fatal(view, err)
	}
	select {
	case <-wake:
		t.Fatal("仅更新预设时不得唤醒节点任务调度")
	default:
	}
	stored, err := s.load(t.Context(), r.ID)
	if err != nil || stored.GamePresetID != "builtin:paper" || stored.Revision != 7 {
		t.Fatal(stored, err)
	}
	_, err = s.SetGamePreset(t.Context(), actor, r.ID, SetGamePresetInput{Version: 1, GamePresetID: new("")})
	if !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}
