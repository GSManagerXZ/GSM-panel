package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const MaxUserFileDownloadLimitKiBps = 2147483647

var ErrInvalidFileDownloadLimit = errors.New("普通用户文件下载限速须为 0 到 2147483647 的整数（KiB/s），请修改后重试")

func migrateNodeFileDownloadSettings(tx paneldb.Tx) error {
	var hasColumn bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_table_info('panel_nodes') WHERE name='user_file_download_limit_kibps')`).Scan(&hasColumn); err != nil {
		return err
	}
	if hasColumn {
		return nil
	}
	if _, err := tx.Exec(`ALTER TABLE panel_nodes ADD COLUMN user_file_download_limit_kibps INTEGER NOT NULL DEFAULT 0
 CHECK(typeof(user_file_download_limit_kibps)='integer' AND user_file_download_limit_kibps BETWEEN 0 AND 2147483647)`); err != nil {
		return err
	}
	// 只在新增列的事务中迁移旧值；保留原全局表供旧版回退使用。
	var hasLegacy bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='panel_file_download_settings')`).Scan(&hasLegacy); err != nil {
		return err
	}
	if !hasLegacy {
		return nil
	}
	_, err := tx.Exec(`UPDATE panel_nodes SET user_file_download_limit_kibps=COALESCE((SELECT user_limit_kibps FROM panel_file_download_settings WHERE id=1),0)`)
	return err
}

func (s *Store) NodeUserFileDownloadLimit(ctx context.Context, node string) (int64, error) {
	var value int64
	err := s.db.QueryRowContext(ctx, `SELECT user_file_download_limit_kibps FROM panel_nodes WHERE id=?`, node).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNodeNotFound
	}
	if err == nil && (value < 0 || value > MaxUserFileDownloadLimitKiBps) {
		return 0, ErrInvalidFileDownloadLimit
	}
	return value, err
}

func (s *Store) SetNodeUserFileDownloadLimit(ctx context.Context, node string, value int64) (name string, changed bool, err error) {
	if value < 0 || value > MaxUserFileDownloadLimitKiBps {
		return "", false, ErrInvalidFileDownloadLimit
	}
	updated := false
	err = s.sql.Write(ctx, "SetNodeUserFileDownloadLimit", func(tx paneldb.Tx) error {
		var current int64
		err := tx.QueryRowContext(ctx, `SELECT name,user_file_download_limit_kibps FROM panel_nodes WHERE id=?`, node).Scan(&name, &current)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNodeNotFound
		}
		if err != nil || current == value {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_nodes SET user_file_download_limit_kibps=? WHERE id=?`, value, node); err != nil {
			return err
		}
		updated = true
		return nil
	})
	if err != nil {
		return name, false, err
	}
	return name, updated, nil
}
