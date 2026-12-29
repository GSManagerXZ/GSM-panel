package gamepresets

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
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
	if err := ValidateDefinitions([]FileDefinition{{ID: "a", Path: strings.Repeat("a/", 512) + "b", Parser: ParserJSON}}); err == nil {
		t.Fatal("既有配置路径保持 1024 字节上限")
	}
}

func TestBackupDirectoryValidation(t *testing.T) {
	reject := []string{
		"", "   ", "/abs", "abs/", ".", "..", "./a", "a/./b", "a/../b", "a//b",
		`a\b`, `C:/a`, `C:\a`, `\\server\share`, "a:b", "a*", "a?", "a[0]", "a<b", `a"b`, "a|b",
		".gsm-game-backups", "a/.gsm-game-backups/b", ".gsm-mc-saves", ".GSM-MC-SAVES/x",
		"CON", "con.txt", "a/NUL", "a/COM1", "a/LPT9.txt", "a/COM¹", "a/LPT³",
		"trail.", "a/trail. ", " leading", "trail ", "a/b\x00c", "a/b\n",
	}
	for _, path := range reject {
		if err := validateBackupDirectories([]string{path}); err == nil {
			t.Errorf("应拒绝备份目录 %q", path)
		}
	}
	accept := [][]string{
		{"world"}, {"world_nether", "world_the_end"}, {"saves/world", "saves/world2"},
		{"levels/a", "levels/b"}, {"data/存档 目录"}, {".hidden"}, {"backup-2026"}, {"a", "a2"},
	}
	for _, paths := range accept {
		if err := validateBackupDirectories(paths); err != nil {
			t.Errorf("应接受备份目录 %v：%v", paths, err)
		}
	}
	for _, paths := range [][]string{
		{"world", "world"}, {"World", "world"}, {"world", "world/nether"},
		{"world/nether", "world"}, {"a/b", "a/b/c"},
		{"a/b", "A/c"}, {"x/a/b", "x/A/c"}, {"a/b/c", "A/d/e"},
	} {
		if err := validateBackupDirectories(paths); err == nil {
			t.Errorf("应拒绝重复或父子备份目录 %v", paths)
		}
	}
	for _, paths := range [][]string{{"a/b", "a/c"}, {"a/b/c", "a/d/e"}, {"a/b", "a/Bc"}} {
		if err := validateBackupDirectories(paths); err != nil {
			t.Errorf("拼写相同的共同上级目录应接受：%v %v", paths, err)
		}
	}
	if err := validateBackupDirectories([]string{strings.Repeat("a", 255), strings.Repeat("界", 85)}); err != nil {
		t.Fatalf("单段 255 UTF-8 字节应接受：%v", err)
	}
	for _, path := range []string{strings.Repeat("a", 256), strings.Repeat("界", 86)} {
		if err := validateBackupDirectories([]string{path}); err == nil {
			t.Errorf("单段超过 255 UTF-8 字节应拒绝：%q", path)
		}
	}
	deep := func(levels int) string {
		return strings.Join(slices.Repeat([]string{"d"}, levels), "/")
	}
	if err := validateBackupDirectories([]string{deep(64)}); err != nil {
		t.Errorf("64 层目录应接受：%v", err)
	}
	if err := validateBackupDirectories([]string{deep(65)}); err == nil {
		t.Error("65 层目录应拒绝")
	}
	parts := slices.Repeat([]string{strings.Repeat("a", 255)}, 15)
	parts = append(parts, strings.Repeat("b", 128), strings.Repeat("c", 127))
	longPath := strings.Join(parts, "/")
	if len(longPath) != 4096 {
		t.Fatal(len(longPath))
	}
	if err := validateBackupDirectories([]string{longPath}); err != nil {
		t.Errorf("4096 字节相对路径应接受：%v", err)
	}
	parts[16] = strings.Repeat("c", 128)
	if len(strings.Join(parts, "/")) != 4097 {
		t.Fatal(len(strings.Join(parts, "/")))
	}
	if err := validateBackupDirectories([]string{strings.Join(parts, "/")}); err == nil {
		t.Error("4097 字节相对路径应拒绝")
	}
	var many []string
	for i := range 64 {
		many = append(many, fmt.Sprintf("dir-%d", i))
	}
	if err := validateBackupDirectories(many); err != nil {
		t.Fatal(err)
	}
	if err := validateBackupDirectories(append(many, "dir-64")); err == nil {
		t.Fatal("应拒绝超过 64 个备份目录")
	}
}

func TestDefinitionRequiresFilesOrBackupDirectories(t *testing.T) {
	files := []FileDefinition{{ID: "main", Path: "server.properties", Parser: ParserProperties}}
	valid := []Definition{
		{TypeName: "游戏", DisplayName: "仅配置", Version: "1", Files: files},
		{TypeName: "游戏", DisplayName: "仅备份", Version: "1", BackupDirectories: []string{"world"}},
		{TypeName: "游戏", DisplayName: "两者", Version: "1", Files: files, BackupDirectories: []string{"world"}},
	}
	for _, definition := range valid {
		if err := definition.validate(); err != nil {
			t.Errorf("应接受 %+v：%v", definition, err)
		}
	}
	if err := (Definition{TypeName: "游戏", DisplayName: "空定义", Version: "1"}).validate(); err == nil {
		t.Fatal("应拒绝既无配置文件也无备份目录的定义")
	}
	old := store.GamePresetRecord{
		ID: "local:legacy", Source: "local", Revision: 1,
		Data: []byte(`{"id":"local:legacy","source":"local","typeName":"旧","displayName":"旧","version":"1","revision":1,"files":[{"id":"main","path":"server.properties","parser":"properties"}]}`),
	}
	legacy, err := decodeRecord(old)
	if err != nil || legacy.BackupDirectories == nil || len(legacy.BackupDirectories) != 0 {
		t.Fatalf("旧记录应读出空备份目录数组：%+v %v", legacy, err)
	}
}

func TestPresetPatchSemanticsAndFullReplacement(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := New(db)
	ctx := t.Context()
	files := []FileDefinition{{ID: "main", Path: "server.properties", Parser: ParserProperties}}
	p, created, err := s.Create(ctx, 1, CreateInput{
		RequestID:  uuid.NewString(),
		Definition: Definition{TypeName: "游戏", DisplayName: "仅备份", Version: "1", BackupDirectories: []string{"world", "saves/data"}},
	})
	if err != nil || !created || p.Revision != 1 || len(p.Files) != 0 || !slices.Equal(p.BackupDirectories, []string{"world", "saves/data"}) {
		t.Fatalf("仅备份预设创建失败：%+v %v", p, err)
	}
	got, err := s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 1, Files: &files})
	if err != nil || got.Revision != 2 || len(got.Files) != 1 || !slices.Equal(got.BackupDirectories, []string{"world", "saves/data"}) {
		t.Fatalf("只补配置文件应保留备份目录：%+v %v", got, err)
	}
	replacement := []string{"world", "saves/new"}
	got, err = s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 2, BackupDirectories: &replacement})
	if err != nil || got.Revision != 3 || len(got.Files) != 1 || !slices.Equal(got.BackupDirectories, replacement) {
		t.Fatalf("只改备份目录应保留配置文件：%+v %v", got, err)
	}
	emptyFiles := []FileDefinition{}
	got, err = s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 3, Files: &emptyFiles})
	if err != nil || got.Revision != 4 || len(got.Files) != 0 || !slices.Equal(got.BackupDirectories, replacement) {
		t.Fatalf("空数组应清空配置文件：%+v %v", got, err)
	}
	got, err = s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 4, Files: &files})
	if err != nil || got.Revision != 5 || !slices.Equal(got.BackupDirectories, replacement) {
		t.Fatalf("恢复配置文件失败：%+v %v", got, err)
	}
	emptyDirectories := []string{}
	got, err = s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 5, BackupDirectories: &emptyDirectories})
	if err != nil || got.Revision != 6 || len(got.Files) != 1 || len(got.BackupDirectories) != 0 {
		t.Fatalf("空数组应清空备份目录：%+v %v", got, err)
	}
	if _, err := s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 6, Files: &emptyFiles}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("完整结果为空时应拒绝：%v", err)
	}
	if _, err := s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 6}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("两个区都省略时应拒绝：%v", err)
	}
	var conflict *VersionConflict
	if _, err := s.Patch(ctx, p.ID, PatchInput{ExpectedRevision: 2, Files: &files}); !errors.As(err, &conflict) || conflict.CurrentVersion != 6 {
		t.Fatalf("旧版本应返回当前版本：%v", err)
	}
	for _, raw := range []string{`{"expectedVersion":6,"files":null}`, `{"expectedVersion":6,"backupDirectories":null}`} {
		var in PatchInput
		if err := json.Unmarshal([]byte(raw), &in); err != nil {
			t.Fatalf("null 应留到业务校验并说明原因：%s %v", raw, err)
		}
		if _, err := s.Patch(ctx, p.ID, in); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "null") {
			t.Fatalf("应拒绝 null：%s %v", raw, err)
		}
	}
	for _, raw := range []string{
		`{"expectedVersion":6,"files":[],"extra":true}`,
		`{"expectedVersion":6,"files":[{"id":"x","path":"a.json","parser":"json","extra":true}]}`,
	} {
		var in PatchInput
		if err := json.Unmarshal([]byte(raw), &in); err == nil {
			t.Fatalf("应拒绝未知字段：%s", raw)
		}
	}
	got, err = s.Update(ctx, p.ID, UpdateInput{ExpectedRevision: 6, Definition: Definition{
		TypeName: "游戏", DisplayName: "更新", Version: "2", BackupDirectories: []string{"world"},
	}})
	if err != nil || got.Revision != 7 || len(got.Files) != 0 || !slices.Equal(got.BackupDirectories, []string{"world"}) {
		t.Fatalf("PUT 全量替换应清空未提交的配置文件：%+v %v", got, err)
	}
	got, err = s.Update(ctx, p.ID, UpdateInput{ExpectedRevision: 7, Definition: Definition{
		TypeName: "游戏", DisplayName: "更新", Version: "3", Files: files,
	}})
	if err != nil || got.Revision != 8 || len(got.Files) != 1 || len(got.BackupDirectories) != 0 {
		t.Fatalf("旧 PUT 省略备份目录应按全量替换清空：%+v %v", got, err)
	}
}

func TestPresetPatchConcurrentVersionConflict(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := New(db)
	ctx := t.Context()
	initial := []FileDefinition{{ID: "main", Path: "server.properties", Parser: ParserProperties}}
	p, _, err := s.Create(ctx, 1, CreateInput{RequestID: uuid.NewString(), Definition: Definition{
		TypeName: "游戏", DisplayName: "并发", Version: "1", Files: initial,
	}})
	if err != nil {
		t.Fatal(err)
	}
	replacementFiles := []FileDefinition{{ID: "other", Path: "config.json", Parser: ParserJSON}}
	directories := []string{"world"}
	start := make(chan struct{})
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	for _, patch := range []PatchInput{{ExpectedRevision: 1, Files: &replacementFiles}, {ExpectedRevision: 1, BackupDirectories: &directories}} {
		wg.Add(1)
		go func(in PatchInput) {
			defer wg.Done()
			<-start
			_, err := s.Patch(ctx, p.ID, in)
			errs <- err
		}(patch)
	}
	close(start)
	wg.Wait()
	close(errs)
	var ok, conflicted int
	for err := range errs {
		var conflict *VersionConflict
		switch {
		case err == nil:
			ok++
		case errors.As(err, &conflict) && conflict.CurrentVersion == 2:
			conflicted++
		default:
			t.Fatal(err)
		}
	}
	if ok != 1 || conflicted != 1 {
		t.Fatalf("并发局部更新应一成一冲突：成功=%d 冲突=%d", ok, conflicted)
	}
	current, err := s.Get(ctx, p.ID, true)
	if err != nil || current.Revision != 2 {
		t.Fatal(current, err)
	}
	retry := PatchInput{ExpectedRevision: 2, Files: &replacementFiles}
	if len(current.BackupDirectories) > 0 {
		retry = PatchInput{ExpectedRevision: 2, Files: &replacementFiles}
	} else {
		retry = PatchInput{ExpectedRevision: 2, BackupDirectories: &directories}
	}
	if _, err := s.Patch(ctx, p.ID, retry); err != nil {
		t.Fatal(err)
	}
	current, err = s.Get(ctx, p.ID, true)
	if err != nil || current.Revision != 3 || len(current.Files) != 1 || current.Files[0].ID != "other" || !slices.Equal(current.BackupDirectories, directories) {
		t.Fatalf("冲突后按当前版本重试不应丢失另一个区的修改：%+v %v", current, err)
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
