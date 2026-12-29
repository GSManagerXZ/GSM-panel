package gamepresets

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

type Service struct{ db *store.Store }

var builtin = func() map[string]Preset {
	out := map[string]Preset{}
	for _, p := range Catalog() {
		out[p.ID] = p
	}
	return out
}()

func New(db *store.Store) *Service { return &Service{db: db} }

func (s *Service) List(ctx context.Context, includeArchived bool) ([]Preset, error) {
	rows, err := s.db.GamePresetRecords(ctx, includeArchived)
	if err != nil {
		return nil, err
	}
	out := make([]Preset, 0, len(builtin)+len(rows))
	appendPreview := func(p Preset) {
		p.Files = slices.Clone(p.Files)
		for i := range p.Files {
			p.Files[i].Fields = nil
		}
		p.BackupDirectories = normalizedBackupDirectories(p.BackupDirectories)
		out = append(out, p)
	}
	for _, p := range builtin {
		appendPreview(p)
	}
	for _, row := range rows {
		p, err := decodeRecord(row)
		if err != nil {
			return nil, err
		}
		appendPreview(p)
	}
	slices.SortFunc(out, func(a, b Preset) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.DisplayName), strings.ToLower(b.DisplayName)), strings.Compare(a.ID, b.ID))
	})
	return out, nil
}

func (s *Service) Get(ctx context.Context, id string, includeArchived bool) (Preset, error) {
	if p, ok := builtin[id]; ok {
		return clonePreset(p), nil
	}
	if !strings.HasPrefix(id, "local:") {
		return Preset{}, ErrNotFound
	}
	row, err := s.db.GamePresetRecord(ctx, id)
	if errors.Is(err, store.ErrGamePresetNotFound) {
		return Preset{}, ErrNotFound
	}
	if err != nil {
		return Preset{}, err
	}
	p, err := decodeRecord(row)
	if err == nil && p.Archived && !includeArchived {
		return Preset{}, ErrArchived
	}
	return p, err
}

func (s *Service) LookupSummary(ctx context.Context, id string) (Summary, error) {
	if p, ok := builtin[id]; ok {
		return p.Summary, nil
	}
	p, err := s.Get(ctx, id, true)
	return p.Summary, err
}

func (s *Service) Create(ctx context.Context, owner int64, in CreateInput) (Preset, bool, error) {
	u, err := uuid.Parse(in.RequestID)
	if owner <= 0 || err != nil || u.Version() != 4 || u.String() != in.RequestID {
		return Preset{}, false, fmt.Errorf("%w：requestId 必须是 UUID v4", ErrInvalid)
	}
	if err := in.Definition.validate(); err != nil {
		return Preset{}, false, fmt.Errorf("%w：%s", ErrInvalid, err)
	}
	payload, err := json.Marshal(in.Definition)
	if err != nil {
		return Preset{}, false, err
	}
	digest := sha256.Sum256(payload)
	p := localPreset("local:"+uuid.NewString(), 1, false, in.Definition)
	row, err := presetRecord(p)
	if err != nil {
		return Preset{}, false, err
	}
	data, created, err := s.db.CreateGamePreset(ctx, owner, in.RequestID, digest[:], row)
	if errors.Is(err, store.ErrGamePresetConflict) {
		return Preset{}, false, ErrConflict
	}
	if err != nil {
		return Preset{}, false, err
	}
	if err := json.Unmarshal(data, &p); err != nil {
		return Preset{}, false, fmt.Errorf("读取原预设创建回执失败：%w", err)
	}
	p.BackupDirectories = normalizedBackupDirectories(p.BackupDirectories)
	return p, created, nil
}

func (s *Service) Update(ctx context.Context, id string, in UpdateInput) (Preset, error) {
	if !strings.HasPrefix(id, "local:") {
		return Preset{}, fmt.Errorf("%w：只能修改本地预设", ErrInvalid)
	}
	if err := in.Definition.validate(); err != nil {
		return Preset{}, fmt.Errorf("%w：%s", ErrInvalid, err)
	}
	old, err := s.expected(ctx, id, in.ExpectedRevision)
	if err != nil {
		return Preset{}, err
	}
	next := localPreset(id, old.Revision+1, old.Archived, in.Definition)
	return s.update(ctx, next, !slices.Equal(old.BackupDirectories, next.BackupDirectories))
}

func (s *Service) Patch(ctx context.Context, id string, in PatchInput) (Preset, error) {
	if !strings.HasPrefix(id, "local:") {
		return Preset{}, fmt.Errorf("%w：只能修改本地预设", ErrInvalid)
	}
	if in.invalid != nil {
		return Preset{}, in.invalid
	}
	if in.Files == nil && in.BackupDirectories == nil {
		return Preset{}, fmt.Errorf("%w：至少提供 files 或 backupDirectories 其中一项；省略字段表示保留原值", ErrInvalid)
	}
	old, err := s.expected(ctx, id, in.ExpectedRevision)
	if err != nil {
		return Preset{}, err
	}
	next := old
	if in.Files != nil {
		next.Files = slices.Clone(*in.Files)
	}
	if in.BackupDirectories != nil {
		next.BackupDirectories = slices.Clone(*in.BackupDirectories)
	}
	d := Definition{TypeName: next.TypeName, DisplayName: next.DisplayName, Version: next.Version, Files: next.Files, BackupDirectories: next.BackupDirectories}
	if err := d.validate(); err != nil {
		return Preset{}, fmt.Errorf("%w：%s", ErrInvalid, err)
	}
	next.Revision = old.Revision + 1
	next.BackupDirectories = normalizedBackupDirectories(next.BackupDirectories)
	return s.update(ctx, next, !slices.Equal(old.BackupDirectories, next.BackupDirectories))
}

func (s *Service) Archive(ctx context.Context, id string, in ArchiveInput) (Preset, bool, error) {
	if !strings.HasPrefix(id, "local:") {
		return Preset{}, false, fmt.Errorf("%w：只能归档或恢复本地预设", ErrInvalid)
	}
	old, err := s.expected(ctx, id, in.ExpectedRevision)
	if err != nil {
		return Preset{}, false, err
	}
	archived := in.Archived == nil || *in.Archived
	if old.Archived == archived {
		return old, false, nil
	}
	old.Revision++
	old.Archived = archived
	p, err := s.update(ctx, old, false)
	return p, err == nil, err
}

func (s *Service) expected(ctx context.Context, id string, version int64) (Preset, error) {
	if version < 1 || version == math.MaxInt64 {
		return Preset{}, fmt.Errorf("%w：expectedVersion 不在有效范围内", ErrInvalid)
	}
	p, err := s.Get(ctx, id, true)
	if err == nil && p.Revision != version {
		return Preset{}, &VersionConflict{p.Revision}
	}
	return p, err
}

func (s *Service) update(ctx context.Context, p Preset, backupDirectoriesChanged bool) (Preset, error) {
	row, err := presetRecord(p)
	if err != nil {
		return Preset{}, err
	}
	err = s.db.UpdateGamePreset(ctx, row, p.Revision-1, backupDirectoriesChanged)
	if errors.Is(err, store.ErrGamePresetConflict) {
		current, e := s.Get(ctx, p.ID, true)
		if e != nil {
			return Preset{}, e
		}
		return Preset{}, &VersionConflict{current.Revision}
	}
	if errors.Is(err, store.ErrGamePresetNotFound) {
		return Preset{}, ErrNotFound
	}
	return p, err
}

func localPreset(id string, revision int64, archived bool, d Definition) Preset {
	return Preset{
		Summary:           Summary{ID: id, Source: "local", TypeName: strings.TrimSpace(d.TypeName), DisplayName: strings.TrimSpace(d.DisplayName), Version: d.Version, Revision: revision, Archived: archived},
		Files:             d.Files,
		BackupDirectories: normalizedBackupDirectories(d.BackupDirectories),
	}
}

func normalizedBackupDirectories(directories []string) []string {
	if directories == nil {
		return []string{}
	}
	return slices.Clone(directories)
}

func presetRecord(p Preset) (store.GamePresetRecord, error) {
	data, err := json.Marshal(p)
	return store.GamePresetRecord{ID: p.ID, Source: p.Source, Revision: p.Revision, Archived: p.Archived, UpdatedAt: time.Now().Unix(), Data: data}, err
}

func decodeRecord(row store.GamePresetRecord) (Preset, error) {
	var p Preset
	if err := json.Unmarshal(row.Data, &p); err != nil {
		return Preset{}, fmt.Errorf("读取游戏预设数据失败：%w", err)
	}
	if p.ID != row.ID || p.Source != "local" || p.Revision != row.Revision || p.Archived != row.Archived {
		return Preset{}, fmt.Errorf("游戏预设持久数据不一致")
	}
	p.BackupDirectories = normalizedBackupDirectories(p.BackupDirectories)
	return p, nil
}
