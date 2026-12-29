package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const minecraftSavesSchema = `
CREATE TABLE IF NOT EXISTS mc_save_settings(id INTEGER PRIMARY KEY CHECK(id=1), max_backups INTEGER NOT NULL CHECK(max_backups>0), version INTEGER NOT NULL);
INSERT OR IGNORE INTO mc_save_settings VALUES(1,10,1);
CREATE TABLE IF NOT EXISTS mc_save_overrides(instance_id TEXT PRIMARY KEY REFERENCES panel_instances(id) ON DELETE CASCADE,max_backups INTEGER CHECK(max_backups>0),version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mc_save_libraries(instance_id TEXT PRIMARY KEY REFERENCES panel_instances(id) ON DELETE CASCADE,library_id TEXT NOT NULL,edition TEXT NOT NULL,scope_digest TEXT NOT NULL,active_origin_id TEXT,active_level TEXT,active_at TEXT,revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mc_saves(instance_id TEXT REFERENCES panel_instances(id) ON DELETE CASCADE,id TEXT,library_id TEXT NOT NULL,source TEXT CHECK(source IN ('import','manual','scheduled','switchGuard')),name TEXT,note TEXT,created_at_utc TEXT,creation_seq INTEGER,size_bytes INTEGER,unpacked_bytes INTEGER,sha256 TEXT,edition TEXT,layout TEXT,original_level TEXT,creator_id INTEGER,schedule_run_id TEXT,state TEXT CHECK(state IN ('ready','retiring','missing','corrupt')),revision INTEGER,PRIMARY KEY(instance_id,id));
CREATE INDEX IF NOT EXISTS mc_saves_order ON mc_saves(instance_id,state,source,created_at_utc,id);
CREATE TABLE IF NOT EXISTS mc_save_ops(id TEXT PRIMARY KEY,instance_id TEXT REFERENCES panel_instances(id) ON DELETE CASCADE,node_id TEXT,registration TEXT,actor_id INTEGER,channel TEXT,request_id TEXT,digest TEXT,kind TEXT CHECK(kind IN ('import','backup','export','activate','delete','recover')),phase TEXT,status TEXT CHECK(status IN ('queued','running','succeeded','failed','canceled','needsReview')),scope_digest TEXT,task_id TEXT,save_id TEXT,run_id TEXT,step_index INTEGER,deadline TEXT,revision INTEGER,data BLOB,UNIQUE(instance_id,request_id));
CREATE UNIQUE INDEX IF NOT EXISTS mc_run_step ON mc_save_ops(run_id,step_index) WHERE run_id IS NOT NULL AND run_id!='';
CREATE UNIQUE INDEX IF NOT EXISTS mc_one_writer ON mc_save_ops(instance_id) WHERE status IN ('queued','running','needsReview');
CREATE INDEX IF NOT EXISTS mc_queue ON mc_save_ops(node_id,registration,status);
` + directoryBackupSchema

func migrateMinecraftSaveOverrides(tx paneldb.Tx) error {
	var notNull int
	err := tx.QueryRow(`SELECT "notnull" FROM pragma_table_info('mc_save_overrides') WHERE name='max_backups'`).Scan(&notNull)
	if errors.Is(err, sql.ErrNoRows) || err == nil && notNull == 0 {
		return nil
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(`ALTER TABLE mc_save_overrides RENAME TO mc_save_overrides_legacy`); err != nil {
		return err
	}
	if _, err = tx.Exec(`CREATE TABLE mc_save_overrides(instance_id TEXT PRIMARY KEY REFERENCES panel_instances(id) ON DELETE CASCADE,max_backups INTEGER CHECK(max_backups>0),version INTEGER NOT NULL)`); err != nil {
		return err
	}
	if _, err = tx.Exec(`INSERT INTO mc_save_overrides(instance_id,max_backups,version) SELECT instance_id,max_backups,version FROM mc_save_overrides_legacy`); err != nil {
		return err
	}
	_, err = tx.Exec(`DROP TABLE mc_save_overrides_legacy`)
	return err
}

var ErrSaveConflict = errors.New("存档操作冲突，请刷新后重试")
var ErrSaveNotFound = errors.New("存档操作不存在")
var ErrSaveAuthorization = errors.New("原授权或会话已失效，请重新登录或核对实例授权")

type BackupLimit struct {
	Max      int64  `json:"maxBackups"`
	Override *int64 `json:"override"`
	Used     int64  `json:"used"`
	Version  int64  `json:"version"`
}
type BackupFull struct{ BackupLimit }

func (*BackupFull) Error() string { return "备份数量已达上限，请先删除旧备份" }

type saveReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func backupLimit(ctx context.Context, q saveReader, id string) (b BackupLimit, e error) {
	var override sql.NullInt64
	e = q.QueryRowContext(ctx, `SELECT coalesce(o.max_backups,s.max_backups),o.max_backups,coalesce(o.version,0)+s.version,
 (SELECT count(*) FROM mc_saves WHERE instance_id=? AND state='ready' AND source IN ('manual','scheduled'))
 FROM mc_save_settings s LEFT JOIN mc_save_overrides o ON o.instance_id=? WHERE s.id=1`, id, id).Scan(&b.Max, &override, &b.Version, &b.Used)
	if override.Valid {
		v := override.Int64
		b.Override = &v
	}
	return
}

func (s *Store) BackupLimit(ctx context.Context, id string) (BackupLimit, error) {
	return backupLimit(ctx, s.db, id)
}

func (s *Store) SetBackupLimit(ctx context.Context, id string, max *int64, version int64) (BackupLimit, error) {
	var b BackupLimit
	e := s.sql.Write(ctx, "SetBackupLimit", func(tx paneldb.Tx) error {
		var e error
		b, e = backupLimit(ctx, tx, id)
		if e != nil {
			return e
		}
		if b.Version != version || max != nil && *max < 1 || id == "" && max == nil {
			return ErrSaveConflict
		}
		switch {
		case id == "":
			_, e = tx.ExecContext(ctx, "UPDATE mc_save_settings SET max_backups=?,version=version+1", max)
		case max == nil:
			_, e = tx.ExecContext(ctx, `INSERT INTO mc_save_overrides(instance_id,max_backups,version) VALUES(?,NULL,1)
 ON CONFLICT(instance_id) DO UPDATE SET max_backups=NULL,version=mc_save_overrides.version+1`, id)
		default:
			_, e = tx.ExecContext(ctx, `INSERT INTO mc_save_overrides(instance_id,max_backups,version) VALUES(?,?,1)
 ON CONFLICT(instance_id) DO UPDATE SET max_backups=excluded.max_backups,version=mc_save_overrides.version+1`, id, max)
		}
		if e != nil {
			return e
		}
		b, e = backupLimit(ctx, tx, id)
		return e
	})
	return b, e
}

type MCSave struct {
	ID       string `json:"id"`
	Source   string `json:"source"`
	Name     string `json:"name"`
	Note     string `json:"note"`
	Created  string `json:"createdAt"`
	Size     int64  `json:"sizeBytes"`
	Unpacked int64  `json:"unpackedBytes"`
	SHA      string `json:"sha256"`
	Edition  string `json:"edition"`
	Layout   string `json:"layout"`
	Level    string `json:"originalLevel"`
	State    string `json:"state"`
	Version  int64  `json:"version"`
}
type SaveView struct {
	Own          bool   `json:"own,omitempty"`
	TransferID   string `json:"transferId,omitempty"`
	BackupResult string `json:"backupResult,omitempty"`
	ID           string `json:"operationId"`
	RequestID    string `json:"requestId"`
	Kind         string `json:"kind"`
	Status       string `json:"status"`
	Phase        string `json:"phase"`
	SaveID       string `json:"saveId,omitempty"`
	Message      string `json:"message,omitempty"`
	Resume       string `json:"resume,omitempty"`
	Revision     int64  `json:"version"`
}
type SaveOp struct {
	ReviewerID      int64
	ReviewerSession string
	SaveView
	InstanceID, NodeID, Registration, Channel, Digest, Scope, TaskID, RunID, Library, Edition, Hint, Role, Username           string
	ActorID                                                                                                                   int64
	StepIndex                                                                                                                 int
	Deadline                                                                                                                  time.Time
	Name, Note, Mode, Level, Guard, Replace, SHA, Transfer, Power, Generation, Session, Retiring, Recovery, Dispatch, Outcome string
	Bytes                                                                                                                     int64
	Stopped, Published, Rotate                                                                                                bool
	Journal, ReviewPhase                                                                                                      string
	Binding                                                                                                                   map[string]any
	GenericBackup                                                                                                             bool
	PresetID, BackupWorkDir, BackupRemoteID, BackupInstanceName                                                               string
	PresetRevision                                                                                                            int64
	BackupDirectories                                                                                                         []string
}

func (s *Store) SaveLibrary(ctx context.Context, id string) (lib, edition, scope, active, level string, e error) {
	e = s.db.QueryRowContext(ctx, "SELECT library_id,edition,scope_digest,coalesce(active_origin_id,''),coalesce(active_level,'') FROM mc_save_libraries WHERE instance_id=?", id).Scan(&lib, &edition, &scope, &active, &level)
	if errors.Is(e, sql.ErrNoRows) {
		e = nil
	}
	return
}

func (s *Store) Saves(ctx context.Context, id string) ([]MCSave, error) {
	rows, e := s.db.QueryContext(ctx, "SELECT id,source,name,note,created_at_utc,size_bytes,unpacked_bytes,sha256,edition,layout,original_level,state,revision FROM mc_saves WHERE instance_id=? ORDER BY creation_seq,id", id)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []MCSave{}
	for rows.Next() {
		var v MCSave
		if e = rows.Scan(&v.ID, &v.Source, &v.Name, &v.Note, &v.Created, &v.Size, &v.Unpacked, &v.SHA, &v.Edition, &v.Layout, &v.Level, &v.State, &v.Version); e != nil {
			return nil, e
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) RenameSave(ctx context.Context, id, key, name, note string, version int64) error {
	res, e := s.sql.Exec(ctx, "RenameSave", "UPDATE mc_saves SET name=?,note=?,revision=revision+1 WHERE instance_id=? AND id=? AND revision=? AND state='ready'", name, note, id, key, version)
	return nodeChanged(res, e, ErrSaveConflict)
}

func (s *Store) SaveBusy(ctx context.Context, id string) (bool, error) {
	var b bool
	e := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM mc_save_ops WHERE instance_id=? AND status IN ('queued','running','needsReview'))", id).Scan(&b)
	return b, e
}

func (s *Store) GetSaveOp(ctx context.Context, instanceID, id string) (SaveOp, error) {
	var o SaveOp
	var b []byte
	e := s.db.QueryRowContext(ctx, `SELECT data FROM mc_save_ops WHERE instance_id=? AND id=?`, instanceID, id).Scan(&b)
	if errors.Is(e, sql.ErrNoRows) {
		return o, ErrSaveNotFound
	}
	if e != nil {
		return o, e
	}
	if e = json.Unmarshal(b, &o); e != nil {
		return SaveOp{}, e
	}
	if o.InstanceID != instanceID || o.ID != id {
		return SaveOp{}, ErrSaveNotFound
	}
	return o, nil
}

func (s *Store) SaveOps(ctx context.Context, id, key string) ([]SaveOp, error) {
	query := "SELECT data FROM mc_save_ops WHERE instance_id=? AND (?='' OR id=? OR request_id=?) ORDER BY rowid DESC LIMIT 60"
	args := []any{id, key, key, key}
	if id == "" {
		query = `SELECT data FROM mc_save_ops WHERE rowid IN (SELECT coalesce(min(rowid) FILTER (WHERE status='running'),min(rowid)) FROM mc_save_ops WHERE status IN ('queued','running') AND phase!='upload' GROUP BY node_id,registration)`
		args = nil
	}
	rows, e := s.db.QueryContext(ctx, query, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []SaveOp{}
	for rows.Next() {
		var b []byte
		var o SaveOp
		if e = rows.Scan(&b); e != nil {
			return nil, e
		}
		if e = json.Unmarshal(b, &o); e != nil {
			return nil, e
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func checkLimit(ctx context.Context, q saveReader, o SaveOp) error {
	if o.Kind != "backup" || o.RunID != "" || o.Retiring != "" {
		return nil
	}
	b, e := saveOpLimit(ctx, q, o)
	if e != nil {
		return e
	}
	if b.Used >= b.Max {
		return &BackupFull{b}
	}
	return nil
}

func insertSaveOp(ctx context.Context, tx paneldb.Tx, o SaveOp) error {
	if e := checkLimit(ctx, tx, o); e != nil {
		return e
	}
	if e := checkBackupTarget(ctx, tx, o, true); e != nil {
		return e
	}
	if o.Edition == DirectoryBackupEdition {
		b, e := json.Marshal(o)
		if e != nil {
			return e
		}
		res, e := tx.ExecContext(ctx, `INSERT OR IGNORE INTO mc_save_ops(id,instance_id,node_id,registration,actor_id,channel,request_id,digest,kind,phase,status,scope_digest,task_id,save_id,run_id,step_index,deadline,revision,data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, o.ID, o.InstanceID, o.NodeID, o.Registration, o.ActorID, o.Channel, o.RequestID, o.Digest, o.Kind, o.Phase, o.Status, o.Scope, o.TaskID, o.SaveID, o.RunID, o.StepIndex, o.Deadline, o.Revision, b)
		return nodeChanged(res, e, ErrSaveConflict)
	}
	_, e := tx.ExecContext(ctx, "INSERT OR IGNORE INTO mc_save_libraries(instance_id,library_id,edition,scope_digest,revision) VALUES(?,?,?,?,1)", o.InstanceID, o.Library, o.Edition, o.Scope)
	if e != nil {
		return e
	}
	b, e := json.Marshal(o)
	if e != nil {
		return e
	}
	res, e := tx.ExecContext(ctx, `INSERT OR IGNORE INTO mc_save_ops SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM mc_save_libraries WHERE instance_id=? AND library_id=? AND edition=? AND scope_digest=?`, o.ID, o.InstanceID, o.NodeID, o.Registration, o.ActorID, o.Channel, o.RequestID, o.Digest, o.Kind, o.Phase, o.Status, o.Scope, o.TaskID, o.SaveID, o.RunID, o.StepIndex, o.Deadline, o.Revision, b, o.InstanceID, o.Library, o.Edition, o.Scope)
	return nodeChanged(res, e, ErrSaveConflict)
}

func checkSaveScheduleIntent(ctx context.Context, tx paneldb.Tx, o SaveOp, now time.Time) error {
	if o.RunID == "" {
		return nil
	}
	r, err := scanInstanceScheduleRun(tx.QueryRowContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs WHERE id=?`, o.RunID))
	if err != nil {
		return err
	}
	if r.InstanceID != o.InstanceID || r.NodeID != o.NodeID || !scheduleRunIsLive(r.Status) {
		return ErrInstanceScheduleConflict
	}
	return checkScheduleDispatch(ctx, tx, r, now)
}

// checkSaveImportAuthorization 在派发意图的同一事务内原子复核普通导入的发起人：
// 网络回执期间账号、会话或实例授权被撤销时拒绝派发 normalize，避免失权后仍
// 消费暂存文件。校验语义与 authorized / CheckInstanceSession 一致。
func checkSaveImportAuthorization(ctx context.Context, tx paneldb.Tx, o SaveOp, now time.Time) error {
	if o.Recovery != "" || o.Retiring != "" || o.RunID != "" || o.Kind != "import" && !o.GenericBackup && o.Edition != DirectoryBackupEdition {
		return nil
	}
	// 发起人账号仍存在、未被封禁且角色未变化。
	var role string
	e := tx.QueryRowContext(ctx, `SELECT u.role FROM users u LEFT JOIN user_login_state st ON u.id=st.user_id WHERE u.id=? AND st.locked_password_hash IS NULL`, o.ActorID).Scan(&role)
	if errors.Is(e, sql.ErrNoRows) || e == nil && role != o.Role {
		return ErrSaveAuthorization
	}
	if e != nil {
		return e
	}
	// 会话（或 API Key）仍有效且属于原发起人；无会话的 MCP 用例仍复核账号与归属。
	if o.Session != "" {
		query, args := `SELECT 1 FROM sessions s LEFT JOIN user_login_state st ON st.user_id=s.user_id WHERE s.id=? AND s.user_id=? AND s.revoked=0 AND s.expires_at>unixepoch() AND st.locked_password_hash IS NULL`, []any{o.Session, o.ActorID}
		if keyID, ok := strings.CutPrefix(o.Session, instanceKeyPrefix); ok {
			query, args = `SELECT 1 FROM api_keys k LEFT JOIN user_login_state st ON st.user_id=k.user_id WHERE k.id=? AND k.user_id=? AND k.revoked=0 AND st.locked_password_hash IS NULL`, []any{keyID, o.ActorID}
		}
		var active int
		if e = tx.QueryRowContext(ctx, query, args...).Scan(&active); e != nil {
			if errors.Is(e, sql.ErrNoRows) {
				return ErrSaveAuthorization
			}
			return e
		}
	}
	// 普通用户仍须对实例持有效授权（未被撤权、未到期，与 ordinaryInstanceAccess 一致）。
	if o.Role != "admin" {
		var data []byte
		e := tx.QueryRowContext(ctx, `SELECT data FROM panel_instances WHERE id=? AND node_id=?`, o.InstanceID, o.NodeID).Scan(&data)
		if errors.Is(e, sql.ErrNoRows) {
			return ErrSaveAuthorization
		}
		if e != nil {
			return e
		}
		var r struct {
			Deleting  bool       `json:"Deleting"`
			MemberIDs []int64    `json:"MemberIDs"`
			ExpiresAt *time.Time `json:"ExpiresAt"`
		}
		if json.Unmarshal(data, &r) != nil {
			return ErrSaveAuthorization
		}
		// 实例行已按 node_id 匹配；此处复核未在删除中、未撤权且未到期。
		if r.Deleting || !slices.Contains(r.MemberIDs, o.ActorID) || r.ExpiresAt != nil && !now.Before(*r.ExpiresAt) {
			return ErrSaveAuthorization
		}
	}
	return nil
}

// Check the live limit and schedule authorization in the same transaction as the durable dispatch intent.
func (s *Store) BeginSaveTask(ctx context.Context, o SaveOp, now time.Time) error {
	paused := false
	err := s.sql.Write(ctx, "BeginSaveTask", func(tx paneldb.Tx) error {
		var e error
		if e = checkBackupTarget(ctx, tx, o, o.Recovery == "" && o.Retiring == ""); e != nil {
			return e
		}
		if o.Recovery != "" && o.Journal != "" {
			// 恢复已有私有日志：只核验原目录绑定仍一致，不要求旧计划仍活跃（计划可能已被暂停或修改）。
			var bound int
			if o.Edition == DirectoryBackupEdition {
				bound = 1 // 通用操作的原绑定由已持久化意图和插件日志确认。
			} else if e = tx.QueryRowContext(ctx, `SELECT count(*) FROM mc_save_libraries WHERE instance_id=? AND library_id=? AND edition=? AND scope_digest=?`, o.InstanceID, o.Library, o.Edition, o.Scope).Scan(&bound); e != nil {
				return e
			}
			if bound == 0 {
				return ErrSaveConflict
			}
		} else if o.Retiring != "" {
			// 已入库备份的淘汰收尾：事务内核实旧包仍处于 retiring 后跳过旧计划的
			// 版本/状态/主人授权校验——计划可能已被修改或原主人已被撤权，而旧包
			// 淘汰必须继续完成。普通新备份与停服/复开仍走完整计划授权校验。
			var retiring int
			if o.Edition == DirectoryBackupEdition {
				e = tx.QueryRowContext(ctx, `SELECT count(*) FROM panel_directory_backups WHERE instance_id=? AND node_id=? AND registration=? AND scope_digest=? AND id=? AND sha256=? AND state='retiring'`, o.InstanceID, o.NodeID, o.Registration, o.Scope, o.Retiring, o.SHA).Scan(&retiring)
			} else {
				e = tx.QueryRowContext(ctx, `SELECT count(*) FROM mc_saves WHERE instance_id=? AND id=? AND state='retiring'`, o.InstanceID, o.Retiring).Scan(&retiring)
			}
			if e != nil {
				return e
			}
			if retiring == 0 {
				return ErrSaveConflict
			}
		} else if o.Recovery != "cleanup" {
			if e = checkSaveScheduleIntent(ctx, tx, o, now); e != nil {
				if errors.Is(e, ErrInstanceScheduleAuthorization) {
					paused = true
					return nil
				}
				return e
			}
		}
		if o.Recovery == "" {
			if e = checkLimit(ctx, tx, o); e != nil {
				return e
			}
		}
		// 普通导入在派发 normalize 前原子复核发起人授权（RPC 期间可能已撤权/登出）。
		if e = checkSaveImportAuthorization(ctx, tx, o, now); e != nil {
			return e
		}
		if e = updateSaveOp(ctx, tx, o); e != nil {
			return e
		}
		return nil
	})
	if err != nil {
		return err
	}
	if paused {
		return ErrInstanceScheduleAuthorization
	}
	return nil
}

func (s *Store) AddSaveOp(ctx context.Context, o SaveOp) error {
	return s.sql.Write(ctx, "AddSaveOp", func(tx paneldb.Tx) error {
		return insertSaveOp(ctx, tx, o)
	})
}

func (s *Store) SaveInstanceScheduleBackup(ctx context.Context, run InstanceScheduleRun, o SaveOp) error {
	return s.saveInstanceScheduleRun(ctx, run, true, nil, &o)
}

func updateSaveOp(ctx context.Context, tx paneldb.Tx, o SaveOp) error {
	o.Revision++
	b, e := json.Marshal(o)
	if e != nil {
		return e
	}
	res, e := tx.ExecContext(ctx, "UPDATE mc_save_ops SET phase=?,status=?,task_id=?,revision=?,data=? WHERE id=? AND revision=?", o.Phase, o.Status, o.TaskID, o.Revision, b, o.ID, o.Revision-1)
	return nodeChanged(res, e, ErrSaveConflict)
}

// CommitSave publishes metadata, rotates backups and advances the receipt atomically.
func (s *Store) CommitSave(ctx context.Context, o SaveOp, item *MCSave, remove string, activate bool) error {
	return s.sql.Write(ctx, "CommitSave", func(tx paneldb.Tx) error {
		if o.Edition == DirectoryBackupEdition {
			return commitDirectoryBackup(ctx, tx, o, item, remove)
		}
		var e error
		if item != nil {
			if e = checkLimit(ctx, tx, o); e != nil {
				return e
			}
			_, e = tx.ExecContext(ctx, `INSERT INTO mc_saves SELECT ?,?,?,?,?,?,?,revision,?,?,?,?,?,?,?,?,'ready',1 FROM mc_save_libraries WHERE instance_id=?`, o.InstanceID, item.ID, o.Library, item.Source, item.Name, item.Note, time.Now().UTC().Format(time.RFC3339Nano), item.Size, item.Unpacked, item.SHA, o.Edition, item.Layout, item.Level, o.ActorID, o.RunID, o.InstanceID)
			if e != nil {
				return e
			}
			if _, e = tx.ExecContext(ctx, "UPDATE mc_save_libraries SET revision=revision+1 WHERE instance_id=?", o.InstanceID); e != nil {
				return e
			}
			if item.Source == "scheduled" {
				b, e := backupLimit(ctx, tx, o.InstanceID)
				if e != nil {
					return e
				}
				_, e = tx.ExecContext(ctx, `UPDATE mc_saves SET state='retiring',revision=revision+1 WHERE instance_id=? AND id IN (SELECT id FROM mc_saves WHERE instance_id=? AND source IN ('manual','scheduled') AND state='ready' ORDER BY creation_seq DESC,id DESC LIMIT -1 OFFSET ?)`, o.InstanceID, o.InstanceID, b.Max)
				if e != nil {
					return e
				}
			}
		}
		if remove != "" {
			if _, e = tx.ExecContext(ctx, "DELETE FROM mc_saves WHERE instance_id=? AND id=?", o.InstanceID, remove); e != nil {
				return e
			}
		}
		if activate {
			_, e = tx.ExecContext(ctx, "UPDATE mc_save_libraries SET active_origin_id=?,active_level=?,active_at=?,revision=revision+1 WHERE instance_id=?", o.SaveID, o.Level, time.Now().UTC(), o.InstanceID)
			if e != nil {
				return e
			}
		}
		if remove != "" || item != nil || activate {
			_, e = tx.ExecContext(ctx, `UPDATE mc_save_libraries SET active_origin_id=NULL,revision=revision+1 WHERE instance_id=? AND active_origin_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM mc_saves WHERE instance_id=? AND id=active_origin_id AND state='ready')`, o.InstanceID, o.InstanceID)
			if e != nil {
				return e
			}
		}
		if e = updateSaveOp(ctx, tx, o); e != nil {
			return e
		}
		return nil
	})
}

func (s *Store) ActiveSaveFile(ctx context.Context, id, path string, now time.Time) (bool, error) {
	var busy bool
	e := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_file_receipts WHERE renew_at IS NOT NULL AND expires_at>? AND json_extract(CAST(data AS TEXT),'$.Instance')=? AND ((?='' AND json_extract(CAST(data AS TEXT),'$.Action')!='download') OR json_extract(CAST(data AS TEXT),'$.FilePath')=?))`, now.Unix(), id, path, path).Scan(&busy)
	return busy, e
}

func (s *Store) ReconcileSaveStates(ctx context.Context, id string, states map[string]string) error {
	return s.sql.Write(ctx, "ReconcileSaveStates", func(tx paneldb.Tx) error {
		for key, state := range states {
			if _, e := tx.ExecContext(ctx, "UPDATE mc_saves SET state=?,revision=revision+1 WHERE instance_id=? AND id=? AND state NOT IN ('retiring',?)", state, id, key, state); e != nil {
				return e
			}
		}
		return nil
	})
}

// SavePowerIntent links the lifecycle child before either worker can observe it.
func (s *Store) SavePowerIntent(ctx context.Context, o SaveOp, data []byte, now time.Time) error {
	paused := false
	err := s.sql.Write(ctx, "SavePowerIntent", func(tx paneldb.Tx) error {
		var e error
		if e = checkBackupTarget(ctx, tx, o, o.Phase == "stop"); e != nil {
			return e
		}
		if (o.GenericBackup || o.Edition == DirectoryBackupEdition) && o.Phase == "stop" {
			if e = checkSaveImportAuthorization(ctx, tx, o, now); e != nil {
				return e
			}
		}
		if e = checkSaveScheduleIntent(ctx, tx, o, now); e != nil {
			if errors.Is(e, ErrInstanceScheduleAuthorization) {
				paused = true
				return nil
			}
			return e
		}
		if o.Phase == "stop" {
			if e = checkLimit(ctx, tx, o); e != nil {
				return e
			}
		}
		busy, e := schedulePowerBusy(ctx, tx, o.InstanceID, "", "")
		if e != nil {
			return e
		}
		if busy {
			return ErrSaveConflict
		}
		if e = updateSaveOp(ctx, tx, o); e != nil {
			return e
		}
		_, e = tx.ExecContext(ctx, "INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES(?,?,?,'pending',?)", o.Power, o.NodeID, o.InstanceID, data)
		if e != nil {
			return e
		}
		return nil
	})
	if err != nil {
		return err
	}
	if paused {
		return ErrInstanceScheduleAuthorization
	}
	return nil
}

// WriteSaveScheduleOperationIntent rechecks the original save schedule binding in the same
// transaction that first dispatches the child power step; it never claims the plan's own
// operation slot. Authorization loss pauses the plan and aborts the dispatch.
func (s *Store) WriteSaveScheduleOperationIntent(ctx context.Context, instanceID, saveOpID, opID, node, status string, data []byte, now time.Time) error {
	paused := false
	err := s.sql.Write(ctx, "WriteSaveScheduleOperationIntent", func(tx paneldb.Tx) error {
		var raw []byte
		e := tx.QueryRowContext(ctx, `SELECT data FROM mc_save_ops WHERE instance_id=? AND id=?`, instanceID, saveOpID).Scan(&raw)
		if errors.Is(e, sql.ErrNoRows) {
			return ErrSaveConflict
		}
		if e != nil {
			return e
		}
		var o SaveOp
		if e = json.Unmarshal(raw, &o); e != nil {
			return e
		}
		if o.InstanceID != instanceID || o.ID != saveOpID {
			return ErrSaveConflict
		}
		if e = checkBackupTarget(ctx, tx, o, o.Phase == "stop"); e != nil {
			return e
		}
		if (o.GenericBackup || o.Edition == DirectoryBackupEdition) && e == nil {
			if e = checkSaveImportAuthorization(ctx, tx, o, now); e != nil {
				return e
			}
		}
		if e = checkSaveScheduleIntent(ctx, tx, o, now); e != nil {
			if errors.Is(e, ErrInstanceScheduleAuthorization) {
				paused = true
				return nil
			}
			return e
		}
		res, e := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status=?,data=? WHERE id=? AND node_id=? AND (instance_id='' OR instance_id=?) AND status NOT IN ('completed','failed')`, status, data, opID, node, instanceID)
		if e = nodeChanged(res, e, sql.ErrNoRows); e != nil {
			return e
		}
		return nil
	})
	if err != nil {
		return err
	}
	if paused {
		return ErrInstanceScheduleAuthorization
	}
	return nil
}

// ExpiredSaveTransfersAfter lists abandoned imports and expired exports for the
// background reaper, page by page over a strictly advancing rowid cursor so early
// rows can never starve later ones.
func (s *Store) ExpiredSaveTransfersAfter(ctx context.Context, now time.Time, afterRowID int64, limit int) ([]SaveOp, int64, error) {
	rows, e := s.db.QueryContext(ctx, `SELECT rowid,data FROM mc_save_ops o WHERE rowid>? AND ((kind='export' AND status='succeeded' AND phase='succeeded') OR (kind='import' AND status='queued' AND phase IN ('upload','waiting'))) AND julianday(json_extract(CAST(data AS TEXT),'$.Deadline'))<=julianday(?) AND NOT EXISTS(SELECT 1 FROM mc_save_ops other WHERE other.id!=o.id AND other.instance_id=o.instance_id AND other.status IN ('queued','running','needsReview')) ORDER BY rowid LIMIT ?`, afterRowID, now.UTC().Format(time.RFC3339Nano), limit)
	if e != nil {
		return nil, 0, e
	}
	defer rows.Close()
	var ops []SaveOp
	next := int64(0)
	for rows.Next() {
		var b []byte
		var o SaveOp
		var rowID int64
		if e = rows.Scan(&rowID, &b); e != nil {
			return nil, 0, e
		}
		if e = json.Unmarshal(b, &o); e != nil {
			return nil, 0, e
		}
		ops = append(ops, o)
		next = rowID
	}
	return ops, next, rows.Err()
}

// CleanupSaveOpsAfter lists unfinished background cleanups: failed or canceled imports
// waiting for Agent staging cleanup and succeeded exports with pending package
// reclaim. Both terminal statuses stay non-blocking (never queued/running/
// needsReview) and keep being selected so the timeout branches remain reachable.
// Paging over a strictly advancing rowid cursor keeps long-stale rows (e.g. offline
// nodes) from permanently starving later cleanups.
func (s *Store) CleanupSaveOpsAfter(ctx context.Context, afterRowID int64, limit int) ([]SaveOp, int64, error) {
	rows, e := s.db.QueryContext(ctx, `SELECT rowid,data FROM mc_save_ops WHERE rowid>? AND ((status IN ('canceled','failed') AND phase='cleanup' AND kind='import') OR (status='succeeded' AND phase='expire' AND kind='export')) ORDER BY rowid LIMIT ?`, afterRowID, limit)
	if e != nil {
		return nil, 0, e
	}
	defer rows.Close()
	var ops []SaveOp
	next := int64(0)
	for rows.Next() {
		var b []byte
		var o SaveOp
		var rowID int64
		if e = rows.Scan(&rowID, &b); e != nil {
			return nil, 0, e
		}
		if e = json.Unmarshal(b, &o); e != nil {
			return nil, 0, e
		}
		ops = append(ops, o)
		next = rowID
	}
	return ops, next, rows.Err()
}

// CloneSaveLibrary 随克隆步骤持久化。磁盘 libraryId 随目录复制，面板按实例编号隔离库和条目。
type CloneSaveLibrary struct {
	ID, Edition, SourceScope, TargetScope string
}

// publish 只在首次发布实例的事务内执行，恢复重入不能覆盖副本后续的修改。
func (l *CloneSaveLibrary) publish(ctx context.Context, tx paneldb.Tx, source, target string) error {
	if l == nil {
		return nil
	}
	if l.TargetScope == "" || l.SourceScope == l.TargetScope || source == target {
		return ErrSaveConflict
	}
	result, err := tx.ExecContext(ctx, `INSERT INTO mc_save_libraries(instance_id,library_id,edition,scope_digest,active_origin_id,active_level,active_at,revision)
 SELECT ?,library_id,edition,?,active_origin_id,active_level,active_at,revision FROM mc_save_libraries
 WHERE instance_id=? AND library_id=? AND edition=? AND scope_digest=?`, target, l.TargetScope, source, l.ID, l.Edition, l.SourceScope)
	if err = nodeChanged(result, err, ErrSaveConflict); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO mc_saves(instance_id,id,library_id,source,name,note,created_at_utc,creation_seq,size_bytes,unpacked_bytes,sha256,edition,layout,original_level,creator_id,schedule_run_id,state,revision)
 SELECT ?,id,library_id,source,name,note,created_at_utc,creation_seq,size_bytes,unpacked_bytes,sha256,edition,layout,original_level,creator_id,schedule_run_id,state,revision
 FROM mc_saves WHERE instance_id=? AND library_id=?`, target, source, l.ID)
	return err
}
