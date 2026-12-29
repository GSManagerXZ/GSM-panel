package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

var (
	ErrGamePresetNotFound = errors.New("游戏预设不存在")
	ErrGamePresetConflict = errors.New("游戏预设版本冲突")
)

type GamePresetBackupConflict struct {
	InstanceID     string
	CurrentVersion int64
}

func (*GamePresetBackupConflict) Error() string {
	return "未修改备份目录：仍有受管备份或未结案的目录备份操作。请先核对阻塞实例的原操作并清空受管备份，再重试"
}

type GamePresetRecord struct {
	ID        string
	Source    string
	Revision  int64
	Archived  bool
	UpdatedAt int64
	Data      []byte
}

const gamePresetSchema = `
CREATE TABLE IF NOT EXISTS panel_game_presets (
 id TEXT PRIMARY KEY,
 source TEXT NOT NULL CHECK(source='local'),
 revision INTEGER NOT NULL CHECK(revision>0),
 archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
 updated_at INTEGER NOT NULL,
 data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_game_presets_visible ON panel_game_presets(archived, updated_at, id);
CREATE TABLE IF NOT EXISTS panel_game_preset_requests (
 owner_id INTEGER NOT NULL, request_id TEXT NOT NULL, digest BLOB NOT NULL, result BLOB NOT NULL,
 PRIMARY KEY(owner_id,request_id)
);
`

func (s *Store) GamePresetRecords(ctx context.Context, includeArchived bool) ([]GamePresetRecord, error) {
	query := `SELECT id,source,revision,archived,updated_at,data FROM panel_game_presets`
	if !includeArchived {
		query += ` WHERE archived=0`
	}
	query += ` ORDER BY lower(id)`
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("读取游戏预设列表失败：%w", err)
	}
	defer rows.Close()
	var out []GamePresetRecord
	for rows.Next() {
		var row GamePresetRecord
		var archived int
		if err := rows.Scan(&row.ID, &row.Source, &row.Revision, &archived, &row.UpdatedAt, &row.Data); err != nil {
			return nil, fmt.Errorf("读取游戏预设记录失败：%w", err)
		}
		row.Archived = archived != 0
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *Store) GamePresetRecord(ctx context.Context, id string) (GamePresetRecord, error) {
	var row GamePresetRecord
	var archived int
	err := s.db.QueryRowContext(ctx, `SELECT id,source,revision,archived,updated_at,data FROM panel_game_presets WHERE id=?`, id).Scan(&row.ID, &row.Source, &row.Revision, &archived, &row.UpdatedAt, &row.Data)
	if errors.Is(err, sql.ErrNoRows) {
		return GamePresetRecord{}, ErrGamePresetNotFound
	}
	if err != nil {
		return GamePresetRecord{}, fmt.Errorf("读取游戏预设失败：%w", err)
	}
	row.Archived = archived != 0
	return row, nil
}

func (s *Store) CreateGamePreset(ctx context.Context, owner int64, requestID string, digest []byte, row GamePresetRecord) ([]byte, bool, error) {
	var result []byte
	created := false
	err := s.sql.Write(ctx, "CreateGamePreset", func(tx paneldb.Tx) error {
		var previousDigest, previousResult []byte
		err := tx.QueryRowContext(ctx, `SELECT digest,result FROM panel_game_preset_requests WHERE owner_id=? AND request_id=?`, owner, requestID).Scan(&previousDigest, &previousResult)
		if err == nil {
			if !bytes.Equal(previousDigest, digest) {
				return ErrGamePresetConflict
			}
			result = previousResult
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("检查预设创建请求失败：%w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_game_presets(id,source,revision,archived,updated_at,data) VALUES(?,?,?,?,?,?)`, row.ID, row.Source, row.Revision, boolInt(row.Archived), row.UpdatedAt, row.Data); err != nil {
			return fmt.Errorf("保存本地游戏预设失败：%w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_game_preset_requests(owner_id,request_id,digest,result) VALUES(?,?,?,?)`, owner, requestID, digest, row.Data); err != nil {
			return fmt.Errorf("保存预设创建请求失败：%w", err)
		}
		result, created = row.Data, true
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	return result, created, nil
}

func (s *Store) UpdateGamePreset(ctx context.Context, row GamePresetRecord, expected int64, backupDirectoriesChanged bool) error {
	// 保存与冲突判定共用同一写事务，避免写后读看到另一版本的状态。
	return s.sql.Write(ctx, "UpdateGamePreset", func(tx paneldb.Tx) error {
		result, err := tx.ExecContext(ctx, `UPDATE panel_game_presets SET revision=?,archived=?,updated_at=?,data=? WHERE id=? AND source='local' AND revision=?`, row.Revision, boolInt(row.Archived), row.UpdatedAt, row.Data, row.ID, expected)
		if err != nil {
			return fmt.Errorf("保存本地游戏预设失败：%w", err)
		}
		count, err := result.RowsAffected()
		if err != nil {
			return fmt.Errorf("核对本地游戏预设保存结果失败：%w", err)
		}
		if count != 1 {
			var exists int
			if scanErr := tx.QueryRowContext(ctx, `SELECT 1 FROM panel_game_presets WHERE id=?`, row.ID).Scan(&exists); errors.Is(scanErr, sql.ErrNoRows) {
				return ErrGamePresetNotFound
			} else if scanErr != nil {
				return fmt.Errorf("核对本地游戏预设是否存在失败：%w", scanErr)
			}
			return ErrGamePresetConflict
		}
		if backupDirectoriesChanged {
			return checkGamePresetBackups(ctx, tx, row.ID, expected)
		}
		return nil
	})
}

// UpdateInstanceGamePreset 在写事务内核对预设仍然启用，并只改实例的预设绑定与版本号。
// 调用方读到的其余实例字段可能已过期，不能整份覆盖，否则会丢掉并发写入的成员、到期或目录状态。
// 返回提交后的完整实例数据，供调用方直接构造视图。
func (s *Store) UpdateInstanceGamePreset(ctx context.Context, id, presetID string, version int64) ([]byte, error) {
	var data []byte
	err := s.sql.Write(ctx, "UpdateInstanceGamePreset", func(tx paneldb.Tx) error {
		if err := checkActiveGamePreset(ctx, tx, presetID); err != nil {
			return err
		}
		const guard = ` WHERE id=? AND json_extract(CAST(data AS TEXT),'$.Version')=?
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed')) RETURNING data`
		var row *sql.Row
		if presetID == "" {
			// 空预设不写 gamePresetId 字段，与实例 JSON 的 omitempty 形状保持一致。
			row = tx.QueryRowContext(ctx, `UPDATE panel_instances SET data=CAST(json_remove(json_set(CAST(data AS TEXT),'$.Version',?),'$.gamePresetId') AS BLOB)`+guard, version+1, id, version, id)
		} else {
			row = tx.QueryRowContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.Version',?,'$.gamePresetId',?) AS BLOB)`+guard, version+1, presetID, id, version, id)
		}
		if err := row.Scan(&data); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrGamePresetConflict
			}
			return fmt.Errorf("核对实例预设绑定结果失败：%w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return data, nil
}

func checkActiveGamePreset(ctx context.Context, tx paneldb.Tx, id string) error {
	if !strings.HasPrefix(id, "local:") {
		return nil
	}
	var enabled bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_game_presets WHERE id=? AND archived=0)`, id).Scan(&enabled); err != nil {
		return err
	}
	if !enabled {
		return ErrGamePresetConflict
	}
	return nil
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
