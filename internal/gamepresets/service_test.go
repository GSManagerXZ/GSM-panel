package gamepresets

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

func TestPresetCreationIdempotencyAndVersion(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := New(db)
	in := CreateInput{RequestID: uuid.NewString(), Definition: Definition{TypeName: "游戏", DisplayName: "本地游戏", Version: "1", Files: []FileDefinition{{ID: "file", Path: "server.properties", Parser: ParserProperties}}}}
	first, created, err := s.Create(t.Context(), 1, in)
	if err != nil || !created {
		t.Fatal(first, created, err)
	}
	again, created, err := s.Create(t.Context(), 1, in)
	if err != nil || created || again.ID != first.ID {
		t.Fatal(again, created, err)
	}
	in.DisplayName = "不同内容"
	if _, _, err := s.Create(t.Context(), 1, in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	update := UpdateInput{ExpectedRevision: 1, Definition: Definition{TypeName: "游戏", DisplayName: "更新", Version: "2", Files: in.Files}}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() { defer wg.Done(); _, e := s.Update(t.Context(), first.ID, update); errs <- e }()
	}
	wg.Wait()
	close(errs)
	var ok, conflict int
	for e := range errs {
		if e == nil {
			ok++
		} else if errors.Is(e, ErrConflict) {
			conflict++
		} else {
			t.Fatal(e)
		}
	}
	if ok != 1 || conflict != 1 {
		t.Fatalf("成功=%d 冲突=%d", ok, conflict)
	}
	archived, changed, err := s.Archive(t.Context(), first.ID, ArchiveInput{ExpectedRevision: 2})
	if err != nil || !changed || !archived.Archived {
		t.Fatal(archived, err)
	}
	if _, err := s.Get(t.Context(), first.ID, false); !errors.Is(err, ErrArchived) {
		t.Fatal(err)
	}
	if _, err := s.Get(t.Context(), first.ID, true); err != nil {
		t.Fatal(err)
	}
	restored, changed, err := s.Archive(t.Context(), first.ID, ArchiveInput{ExpectedRevision: 3, Archived: new(false)})
	if err != nil || !changed || restored.Archived || restored.Revision != 4 {
		t.Fatal(restored, changed, err)
	}
}

func TestPresetPathValidation(t *testing.T) {
	for _, path := range []string{"/root/file", "../file", "a/../file", `C:\\data`, "a//b"} {
		if err := ValidateDefinitions([]FileDefinition{{ID: "a", Path: path, Parser: ParserJSON}}); err == nil {
			t.Errorf("应拒绝 %q", path)
		}
	}
	if err := ValidateDefinitions([]FileDefinition{{ID: "a", Path: "config/a.json", Parser: ParserJSON}}); err != nil {
		t.Fatal(err)
	}
}

func TestCatalogCoverage(t *testing.T) {
	presets := Catalog()
	if len(presets) != 21 {
		t.Fatalf("预设数量=%d", len(presets))
	}
	counts := map[string]int{"minecraft-java-server-properties": 60, "minecraft-java-eula": 1, "bukkit-config": 24, "minecraft-bedrock-server-properties": 72, "spigot-config": 136, "bungeecord-config": 33, "paper-legacy-config": 84, "purpur-config": 1134}
	count := 0
	files := map[string]FileDefinition{}
	for _, p := range presets {
		count += len(p.Files)
		for _, f := range p.Files {
			files[f.ID] = f
			if len(f.Fields) != counts[f.ID] {
				t.Fatalf("%s 字段数=%d", f.ID, len(f.Fields))
			}
		}
		if p.ID == "builtin:paper" && len(p.Files) != 8 {
			t.Fatal(p.ID, len(p.Files))
		}
	}
	if count != 87 || len(files) != 23 {
		t.Fatalf("文件定义=%d，关联=%d", len(files), count)
	}
	for id := range counts {
		if files[id].Description == "" {
			t.Fatal("缺少文件说明", id)
		}
	}
}
