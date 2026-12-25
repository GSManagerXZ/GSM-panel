package store

import (
	"context"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const minecraftModsSchema = `
CREATE TABLE IF NOT EXISTS panel_minecraft_mod_operations (
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL, registration TEXT NOT NULL,
 instance_id TEXT NOT NULL, owner_id INTEGER NOT NULL,
 status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 mirrored_revision INTEGER NOT NULL DEFAULT 0, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_minecraft_mod_instance ON panel_minecraft_mod_operations(instance_id);
CREATE UNIQUE INDEX IF NOT EXISTS panel_minecraft_mod_active ON panel_minecraft_mod_operations(instance_id,registration)
 WHERE status IN ('preparing','queued','running','needsReview');
`

const minecraftModActive = `status IN ('preparing','queued','running','needsReview')`
const minecraftModFields = `id,node_id,registration,instance_id,owner_id,status,revision,data`

var ErrMinecraftModConflict = errors.New("目标已变化或已有未结的 Minecraft 安装，请刷新并核对原操作")

type MinecraftModRow struct {
	ID, NodeID, Registration, InstanceID, Status string
	OwnerID, Revision                            int64
	Data                                         []byte
}

func scanMinecraftMod(q interface{ Scan(...any) error }) (r MinecraftModRow, err error) {
	err = q.Scan(&r.ID, &r.NodeID, &r.Registration, &r.InstanceID, &r.OwnerID, &r.Status, &r.Revision, &r.Data)
	return
}

func (s *Store) MinecraftModOperation(ctx context.Context, id string) (MinecraftModRow, error) {
	return scanMinecraftMod(s.db.QueryRowContext(ctx, `SELECT `+minecraftModFields+` FROM panel_minecraft_mod_operations WHERE id=?`, id))
}

// 认领在 RPC 前完成。跨面板连接、配置变更或重复点击都不能绕过此处。
func (s *Store) ClaimMinecraftMod(ctx context.Context, r MinecraftModRow, provider, remoteID string, version int64) error {
	return s.sql.Write(ctx, "ClaimMinecraftMod", func(tx paneldb.Tx) error {
		var eligible bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS(
 SELECT 1 FROM panel_instances i JOIN panel_nodes n ON n.id=i.node_id
 JOIN panel_node_registrations nr ON nr.node_id=n.id
 WHERE i.id=? AND n.id=? AND nr.registration=? AND n.maintenance=0 AND i.provider=? AND i.remote_id=?
 AND json_extract(CAST(i.data AS TEXT),'$.Version')=? AND COALESCE(json_extract(CAST(i.data AS TEXT),'$.Deleting'),0)=0
 ) AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed'))`,
			r.InstanceID, r.NodeID, r.Registration, provider, remoteID, version, r.InstanceID).Scan(&eligible)
		if err != nil {
			return err
		}
		if !eligible {
			return ErrMinecraftModConflict
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO panel_minecraft_mod_operations (`+minecraftModFields+`) VALUES(?,?,?,?,?,?,1,?) ON CONFLICT DO NOTHING`,
			r.ID, r.NodeID, r.Registration, r.InstanceID, r.OwnerID, r.Status, r.Data)
		return nodeChanged(res, err, ErrMinecraftModConflict)
	})
}

// QueueMinecraftMod 在同一条写语句中复核认领时的实例，票据 RPC 期间不占数据库锁。
func (s *Store) QueueMinecraftMod(ctx context.Context, r MinecraftModRow, remoteID string, version int64, presetID string) error {
	res, err := s.sql.Exec(ctx, "QueueMinecraftMod", `UPDATE panel_minecraft_mod_operations SET status='queued',data=?,revision=revision+1
 WHERE id=? AND revision=? AND status='preparing' AND EXISTS (
 SELECT 1 FROM panel_instances i JOIN panel_nodes n ON n.id=i.node_id
 JOIN panel_node_registrations nr ON nr.node_id=n.id
 WHERE i.id=? AND n.id=? AND nr.registration=? AND n.maintenance=0 AND i.remote_id=?
 AND json_extract(CAST(i.data AS TEXT),'$.Version')=?
 AND COALESCE(json_extract(CAST(i.data AS TEXT),'$.gamePresetId'),'')=?
 AND COALESCE(json_extract(CAST(i.data AS TEXT),'$.Deleting'),0)=0)`,
		r.Data, r.ID, r.Revision, r.InstanceID, r.NodeID, r.Registration, remoteID, version, presetID)
	return nodeChanged(res, err, ErrMinecraftModConflict)
}

func (s *Store) UpdateMinecraftMod(ctx context.Context, r MinecraftModRow) error {
	res, err := s.sql.Exec(ctx, "UpdateMinecraftMod", `UPDATE panel_minecraft_mod_operations SET status=?,data=?,revision=revision+1 WHERE id=? AND revision=? AND `+minecraftModActive,
		r.Status, r.Data, r.ID, r.Revision)
	return nodeChanged(res, err, ErrMinecraftModConflict)
}

func (s *Store) MinecraftModDue(ctx context.Context) ([]MinecraftModRow, error) {
	return s.minecraftMods(ctx, `WHERE (`+minecraftModActive+` AND COALESCE(json_extract(CAST(data AS TEXT),'$.TrackingEnded'),0)=0) OR mirrored_revision<>revision ORDER BY rowid`)
}

func (s *Store) MinecraftModLegacyReviews(ctx context.Context) ([]MinecraftModRow, error) {
	return s.minecraftMods(ctx, `WHERE status='needsReview'
  AND json_extract(CAST(data AS TEXT),'$.TrackingEnded')=1
  AND json_extract(CAST(data AS TEXT),'$.Target.mode')='docker'
  AND json_extract(CAST(data AS TEXT),'$.ReconcileID') IS NOT NULL
  AND json_extract(CAST(data AS TEXT),'$.LegacyReconcileID') IS NULL ORDER BY rowid`)
}

func (s *Store) MinecraftModHistory(ctx context.Context, instanceID string) ([]MinecraftModRow, error) {
	return s.minecraftMods(ctx, `WHERE instance_id=? ORDER BY (`+minecraftModActive+`) DESC,rowid DESC LIMIT 20`, instanceID)
}

func (s *Store) minecraftMods(ctx context.Context, query string, args ...any) ([]MinecraftModRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+minecraftModFields+` FROM panel_minecraft_mod_operations `+query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []MinecraftModRow
	for rows.Next() {
		r, err := scanMinecraftMod(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, r)
	}
	return result, rows.Err()
}

func (s *Store) SyncMinecraftModTask(ctx context.Context, r MinecraftModRow, update ExternalTaskUpdate) error {
	_, err := s.syncExternalTask(ctx, update, func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_minecraft_mod_operations SET mirrored_revision=? WHERE id=? AND revision=? AND owner_id=?`, r.Revision, r.ID, r.Revision, r.OwnerID)
		return nodeChanged(res, err, ErrMinecraftModConflict)
	})
	return err
}

func (s *Store) MinecraftModDeployment(ctx context.Context, instanceID string) (SteamRow, error) {
	return scanSteam(s.db.QueryRowContext(ctx, `SELECT `+steamReadFields+` FROM panel_steam_operations WHERE instance_id=? AND status='succeeded'
 AND json_extract(CAST(data AS TEXT),'$.action')='minecraftInstall' ORDER BY rowid DESC LIMIT 1`, instanceID))
}
