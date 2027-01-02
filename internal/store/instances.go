package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

// 实例定义由节点保存。面板记录跨重启需要的身份、分配、目录归属和原操作回执。
const instanceSchema = `
CREATE TABLE IF NOT EXISTS panel_instances (
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES panel_nodes(id), provider TEXT NOT NULL, remote_id TEXT NOT NULL, data BLOB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_instances_target ON panel_instances(node_id,provider,remote_id) WHERE remote_id<>'';
CREATE TABLE IF NOT EXISTS panel_instance_storage (
 instance_id TEXT PRIMARY KEY REFERENCES panel_instances(id) ON DELETE CASCADE, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_instance_operations (
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL, instance_id TEXT NOT NULL, status TEXT NOT NULL, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_instance_ops_instance ON panel_instance_operations(instance_id,status);
CREATE INDEX IF NOT EXISTS panel_instance_ops_node ON panel_instance_operations(node_id,status);
CREATE TABLE IF NOT EXISTS panel_instance_power_batches (
 id TEXT PRIMARY KEY, settled INTEGER NOT NULL, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_instance_power_batches_active ON panel_instance_power_batches(id) WHERE settled=0;
CREATE TABLE IF NOT EXISTS panel_instance_delete_batches (
 id TEXT PRIMARY KEY, settled INTEGER NOT NULL, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_instance_delete_batches_active ON panel_instance_delete_batches(id) WHERE settled=0;
CREATE TABLE IF NOT EXISTS panel_instance_bases (node_id TEXT PRIMARY KEY REFERENCES panel_nodes(id) ON DELETE CASCADE,path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS panel_instance_file_receipts (
 id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, renew_at INTEGER, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_instance_file_receipts_expiry ON panel_instance_file_receipts(expires_at);
CREATE INDEX IF NOT EXISTS panel_instance_file_receipts_due ON panel_instance_file_receipts(renew_at) WHERE renew_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS panel_instance_schedules (
 id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, node_id TEXT NOT NULL, owner_id INTEGER NOT NULL,
 owner_role TEXT NOT NULL CHECK(owner_role IN ('admin','user')), owner_generation INTEGER NOT NULL,
 version INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, request_id TEXT NOT NULL, request_owner_id INTEGER NOT NULL, payload_digest TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','paused','completed','deleted','detached')),
 next_sec INTEGER, next_nano INTEGER, remaining_count INTEGER CHECK(remaining_count>=0),
 created_sec INTEGER NOT NULL, created_nano INTEGER NOT NULL, updated_sec INTEGER NOT NULL, updated_nano INTEGER NOT NULL,
 last_sec INTEGER, last_nano INTEGER, data BLOB NOT NULL,
 UNIQUE(instance_id,request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_instance_schedule_active_name ON panel_instance_schedules(instance_id,name_key) WHERE status IN ('active','paused');
CREATE INDEX IF NOT EXISTS panel_instance_schedule_due ON panel_instance_schedules(next_sec,next_nano,id) WHERE status='active' AND next_sec IS NOT NULL;
CREATE INDEX IF NOT EXISTS panel_instance_schedule_node ON panel_instance_schedules(node_id);
CREATE TABLE IF NOT EXISTS panel_instance_schedule_runs (
 id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, instance_id TEXT NOT NULL, node_id TEXT NOT NULL,
 schedule_version INTEGER NOT NULL, trigger_sec INTEGER NOT NULL, trigger_nano INTEGER NOT NULL,
 status TEXT NOT NULL, revision INTEGER NOT NULL, updated_sec INTEGER NOT NULL, updated_nano INTEGER NOT NULL,
 operation_id TEXT NOT NULL DEFAULT '', data BLOB NOT NULL,
 UNIQUE(schedule_id,trigger_sec,trigger_nano)
);
CREATE INDEX IF NOT EXISTS panel_instance_schedule_live_runs ON panel_instance_schedule_runs(instance_id,id)
 WHERE status NOT IN ('completed','failed','skipped','cancelled');
CREATE INDEX IF NOT EXISTS panel_instance_schedule_run_node ON panel_instance_schedule_runs(node_id);
DROP TRIGGER IF EXISTS panel_node_pending_instance;
`

const instanceIdentityUpsert = ` ON CONFLICT(id) DO UPDATE SET remote_id=excluded.remote_id,data=excluded.data WHERE node_id=excluded.node_id AND provider=excluded.provider AND (remote_id='' OR remote_id=excluded.remote_id)`

func (s *Store) SaveInstance(ctx context.Context, id, node, provider, remote string, data []byte) error {
	r, err := s.sql.Exec(ctx, "SaveInstance", `INSERT INTO panel_instances(id,node_id,provider,remote_id,data) VALUES(?,?,?,?,?)`+instanceIdentityUpsert, id, node, provider, remote, data)
	return nodeChanged(r, err, errors.New("已记录的实例身份不匹配，拒绝更换目标"))
}

// UpdateInstance 保存整条实例记录。实例记住的模组版本只由安装流程经 RememberMinecraftModVersion 更新：
// 库内已有该字段时，任何整行回写（包括带着过期旧版本或没有该字段的旧记录）都原子保留库内现值，
// 避免读取节点快照期间并发安装刚记下的版本被覆盖或回退。
func (s *Store) UpdateInstance(ctx context.Context, id, node, provider, remote string, data []byte) error {
	const remembered = `json_extract(CAST(data AS TEXT),'$.minecraftModVersion')`
	r, err := s.sql.Exec(ctx, "UpdateInstance", `UPDATE panel_instances SET data=CASE
 WHEN NOT json_valid(CAST(data AS TEXT)) OR `+remembered+` IS NULL THEN ?
 ELSE CAST(json_set(CAST(? AS TEXT),'$.minecraftModVersion',`+remembered+`) AS BLOB) END
 WHERE id=? AND node_id=? AND provider=? AND remote_id=?`, data, data, id, node, provider, remote)
	return nodeChanged(r, err, sql.ErrNoRows)
}

func (s *Store) PublishInstance(ctx context.Context, operation, id, node, provider, remote string, data []byte) error {
	r, err := s.sql.Exec(ctx, "PublishInstance", `INSERT INTO panel_instances(id,node_id,provider,remote_id,data)
 SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM panel_instance_operations WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed'))`+instanceIdentityUpsert, id, node, provider, remote, data, operation, node, id)
	return nodeChanged(r, err, sql.ErrNoRows)
}

// PublishInstanceOperation 与 PublishInstance 相同，但操作行归属另一实例（实例克隆的操作挂在源实例上）。
// 克隆发布可能因崩溃或写失败重入：已发布查验与首次插入放进同一 BEGIN IMMEDIATE 事务，
// 同编号且同 node/provider/remote 的实例行已发布时绝不覆写——保留已发布记录及其后续
// 并发修改的成员分配与到期配置，仅等待调用方补写操作步骤确认；未发布时才在同一事务内插入。
// 步骤 3 仍按操作里保留的原始版本与新实例当前版本比对，识别发布后的并发修改。
func (s *Store) PublishInstanceOperation(ctx context.Context, operation, ownerInstance, id, node, provider, remote string, data []byte, library *CloneSaveLibrary) error {
	return s.sql.Write(ctx, "PublishInstanceOperation", func(tx paneldb.Tx) error {
		var published bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instances WHERE id=? AND node_id=? AND provider=? AND remote_id=?)`, id, node, provider, remote).Scan(&published); err != nil {
			return err
		}
		if published {
			return nil
		}
		r, err := tx.ExecContext(ctx, `INSERT INTO panel_instances(id,node_id,provider,remote_id,data)
 SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM panel_instance_operations WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed'))`+instanceIdentityUpsert, id, node, provider, remote, data, operation, node, ownerInstance)
		if err = nodeChanged(r, err, sql.ErrNoRows); err != nil {
			return err
		}
		if err := library.publish(ctx, tx, ownerInstance, id); err != nil {
			return err
		}
		return nil
	})
}

func (s *Store) Instance(ctx context.Context, id string) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instances WHERE id=?`, id).Scan(&b)
	return
}

// RememberMinecraftModVersion 只记录实例最近一次安装所选的 Minecraft 版本；
// 不改写实例策略版本，也不覆盖并发写入的其他实例字段。
func (s *Store) RememberMinecraftModVersion(ctx context.Context, id, version string) error {
	_, err := s.sql.Exec(ctx, "RememberMinecraftModVersion", `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.minecraftModVersion',?) AS BLOB)
 WHERE id=? AND COALESCE(json_extract(CAST(data AS TEXT),'$.minecraftModVersion'),'')<>?`, version, id, version)
	return err
}
func (s *Store) LookupInstance(ctx context.Context, node, provider, id string) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instances WHERE node_id=? AND provider=? AND remote_id=? AND remote_id<>''`, node, provider, id).Scan(&b)
	return
}
func blobs(rows *sql.Rows, err error) ([][]byte, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][]byte
	for rows.Next() {
		var b []byte
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}
func (s *Store) Instances(ctx context.Context) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instances ORDER BY id`))
}
func (s *Store) WriteInstanceOperation(ctx context.Context, id, node, instance, status string, data []byte, insert bool) error {
	var r sql.Result
	var err error
	if insert {
		r, err = s.sql.Exec(ctx, "WriteInstanceOperation", `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM panel_nodes WHERE id=?)`, id, node, instance, status, data, node)
	} else {
		r, err = s.sql.Exec(ctx, "WriteInstanceOperation", `UPDATE panel_instance_operations SET status=?,data=?,instance_id=? WHERE id=? AND node_id=? AND (instance_id='' OR instance_id=?) AND status NOT IN ('completed','failed')`, status, data, instance, id, node, instance)
	}
	return nodeChanged(r, err, sql.ErrNoRows)
}

func (s *Store) SetInstanceDeleting(ctx context.Context, id, node, instance string, deleting bool) error {
	flag := "false"
	if deleting {
		flag = "true"
	}
	r, err := s.sql.Exec(ctx, "SetInstanceDeleting", `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT),'$.deleting',json(?)) AS BLOB)
 WHERE id=? AND node_id=? AND EXISTS(SELECT 1 FROM panel_instance_operations WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed'))`, flag, instance, node, id, node, instance)
	return nodeChanged(r, err, sql.ErrNoRows)
}

func (s *Store) InstanceOperation(ctx context.Context, id string) (b []byte, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_operations WHERE id=?`, id).Scan(&b)
	return
}
func (s *Store) InstanceOperations(ctx context.Context, instance string, activeOnly bool) ([][]byte, error) {
	query := `SELECT data FROM panel_instance_operations WHERE 1=1`
	var args []any
	if instance != "" {
		query += ` AND instance_id=?`
		args = append(args, instance)
	}
	if activeOnly {
		query += ` AND status NOT IN ('completed','failed')`
	}
	return blobs(s.db.QueryContext(ctx, query+` ORDER BY rowid`, args...))
}
func (s *Store) InstanceBase(ctx context.Context, node string) (path string, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT path FROM panel_instance_bases WHERE node_id=?`, node).Scan(&path)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return
}
func (s *Store) SetInstanceBase(ctx context.Context, node, path string) error {
	_, err := s.sql.Exec(ctx, "SetInstanceBase", `INSERT INTO panel_instance_bases(node_id,path) VALUES(?,?) ON CONFLICT(node_id) DO UPDATE SET path=excluded.path`, node, path)
	return err
}

// 持久操作只保存会话行号，不能用于登录；到期、登出或封禁后不可补派新的写动作。
func (s *Store) InstanceSessionID(ctx context.Context, token string, userID int64) (id string, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT id FROM sessions WHERE token_hash=? AND user_id=? AND revoked=0 AND expires_at>unixepoch()`, tokenHash(token), userID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrSessionNotFound
	} else if IsSQLiteBusy(err) {
		err = fmt.Errorf("%w：%w", ErrSessionUnavailable, err)
	}
	return
}

const instanceKeyPrefix = "key:"

func IsInstanceAPIKeyID(id string) bool { return strings.HasPrefix(id, instanceKeyPrefix) }

// InstanceAPIKeyID 只返回不可用于登录的密钥行号，区分浏览器会话和 MCP 调用。
func (s *Store) InstanceAPIKeyID(ctx context.Context, key string, userID int64) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT k.id FROM api_keys k LEFT JOIN user_login_state st ON st.user_id=k.user_id
WHERE k.key_hash=? AND k.user_id=? AND k.revoked=0 AND st.locked_password_hash IS NULL`, tokenHash(key), userID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrSessionNotFound
	}
	if err != nil {
		return "", err
	}
	return instanceKeyPrefix + id, nil
}

func (s *Store) CheckInstanceSession(ctx context.Context, id string, userID int64) error {
	_, err := s.InstanceSessionUntil(ctx, id, userID)
	return err
}
func (s *Store) InstanceSessionUntil(ctx context.Context, id string, userID int64) (time.Time, error) {
	if keyID, ok := strings.CutPrefix(id, instanceKeyPrefix); ok {
		var active int
		err := s.db.QueryRowContext(ctx, `SELECT 1 FROM api_keys k LEFT JOIN user_login_state st ON st.user_id=k.user_id
WHERE k.id=? AND k.user_id=? AND k.revoked=0 AND st.locked_password_hash IS NULL`, keyID, userID).Scan(&active)
		if errors.Is(err, sql.ErrNoRows) {
			err = ErrSessionNotFound
		}
		// API Key 无固定截止时间；调用者仍需周期复查撤销和封禁。
		return time.Time{}, err
	}
	var seconds int64
	err := s.db.QueryRowContext(ctx, `SELECT s.expires_at FROM sessions s LEFT JOIN user_login_state st ON st.user_id=s.user_id WHERE s.id=? AND s.user_id=? AND s.revoked=0 AND s.expires_at>unixepoch() AND st.locked_password_hash IS NULL`, id, userID).Scan(&seconds)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, ErrSessionNotFound
	}
	return time.Unix(seconds, 0).UTC(), err
}
func (s *Store) InstanceUser(ctx context.Context, id int64) (u User, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT u.id,u.username,u.role FROM users u LEFT JOIN user_login_state st ON u.id=st.user_id WHERE u.id=? AND st.locked_password_hash IS NULL`, id).Scan(&u.ID, &u.Username, &u.Role)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrUserNotFound
	}
	return
}
func (s *Store) ActiveOrdinary(ctx context.Context, id int64) (bool, error) {
	var ok bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM users u LEFT JOIN user_login_state st ON u.id=st.user_id WHERE u.id=? AND u.role='user' AND st.locked_password_hash IS NULL)`, id).Scan(&ok)
	return ok, err
}
