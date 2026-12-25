package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

var (
	ErrInstanceScheduleNotFound      = errors.New("定时任务或执行记录不存在")
	ErrInstanceScheduleConflict      = errors.New("定时任务、执行记录或原实例状态已变化，请刷新核对")
	ErrInstanceScheduleBusy          = errors.New("实例仍有未结束的操作，本步骤未派发")
	ErrInstanceScheduleRequest       = errors.New("原创建请求编号已绑定不同规则，请核对原任务")
	ErrInstanceScheduleName          = errors.New("该实例已有同名未结束的定时任务")
	ErrInstanceScheduleLimit         = errors.New("每个实例最多 8 个未结束的定时任务")
	ErrInstanceScheduleAuthorization = errors.New("原实例定时任务授权已失效，请核对并重新保存")
)

type InstanceSchedule struct {
	ID, InstanceID, NodeID, Name, NameKey, RequestID, PayloadDigest, Status, OwnerRole string
	OwnerID, OwnerGeneration, Version                                                  int64
	NextAt                                                                             *time.Time
	Remaining                                                                          *int64
	CreatedAt, UpdatedAt                                                               time.Time
	Data                                                                               []byte
}

type InstanceScheduleRun struct {
	ID, ScheduleID, InstanceID, NodeID, Status, OperationID string
	ScheduleVersion, Revision                               int64
	TriggerAt, UpdatedAt                                    time.Time
	Data                                                    []byte
}

type InstanceScheduleClaim struct {
	Plan      InstanceSchedule
	Run, Skip InstanceScheduleRun
	Offline   bool
	NextAt    *time.Time
}

const scheduleColumns = `id,instance_id,node_id,owner_id,owner_role,owner_generation,version,name,name_key,request_id,payload_digest,status,next_sec,next_nano,remaining_count,created_sec,created_nano,updated_sec,updated_nano,data`
const scheduleRunColumns = `id,schedule_id,instance_id,node_id,schedule_version,trigger_sec,trigger_nano,status,revision,updated_sec,updated_nano,operation_id,data`
const scheduleRunLive = `status NOT IN ('completed','failed','skipped','cancelled')`
const scheduleRunInFlight = scheduleRunLive + ` AND (status<>'needsReview' OR json_extract(data,'$.finishedAt') IS NULL)`

// 分开保存秒和纳秒；UnixNano 只能表示约 1678 至 2262 年。
func scheduleTime(t *time.Time) (sec, nano any) {
	if t == nil {
		return nil, nil
	}
	return t.Unix(), t.Nanosecond()
}

func scanInstanceSchedule(row interface{ Scan(...any) error }) (p InstanceSchedule, err error) {
	var sec, nano, left sql.NullInt64
	var created, createdNano, updated, updatedNano int64
	err = row.Scan(&p.ID, &p.InstanceID, &p.NodeID, &p.OwnerID, &p.OwnerRole, &p.OwnerGeneration, &p.Version, &p.Name, &p.NameKey, &p.RequestID, &p.PayloadDigest, &p.Status,
		&sec, &nano, &left, &created, &createdNano, &updated, &updatedNano, &p.Data)
	if errors.Is(err, sql.ErrNoRows) {
		return p, ErrInstanceScheduleNotFound
	}
	if err == nil {
		if sec.Valid {
			next := time.Unix(sec.Int64, nano.Int64).UTC()
			p.NextAt = &next
		}
		if left.Valid {
			p.Remaining = &left.Int64
		}
		p.CreatedAt = time.Unix(created, createdNano).UTC()
		p.UpdatedAt = time.Unix(updated, updatedNano).UTC()
	}
	return p, err
}

func scanInstanceScheduleRun(row interface{ Scan(...any) error }) (r InstanceScheduleRun, err error) {
	var trigger, triggerNano, updated, updatedNano int64
	err = row.Scan(&r.ID, &r.ScheduleID, &r.InstanceID, &r.NodeID, &r.ScheduleVersion, &trigger, &triggerNano,
		&r.Status, &r.Revision, &updated, &updatedNano, &r.OperationID, &r.Data)
	if errors.Is(err, sql.ErrNoRows) {
		return r, ErrInstanceScheduleNotFound
	}
	if err == nil {
		r.TriggerAt = time.Unix(trigger, triggerNano).UTC()
		r.UpdatedAt = time.Unix(updated, updatedNano).UTC()
	}
	return r, err
}

func scheduleRows[T any](rows *sql.Rows, err error, scan func(interface{ Scan(...any) error }) (T, error)) ([]T, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) InstanceSchedule(ctx context.Context, instanceID, id string) (InstanceSchedule, error) {
	return scanInstanceSchedule(s.db.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules WHERE instance_id=? AND id=?`, instanceID, id))
}

func (s *Store) InstanceScheduleByRequest(ctx context.Context, instanceID, requestID, digest string, ownerID int64) (InstanceSchedule, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules
 WHERE instance_id=? AND request_id=? AND request_owner_id=? AND payload_digest=?`, instanceID, requestID, ownerID, digest)
	p, err := scanInstanceSchedule(row)
	if !errors.Is(err, ErrInstanceScheduleNotFound) {
		return p, err
	}
	var exists bool
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_schedules WHERE instance_id=? AND request_id=?)`, instanceID, requestID).Scan(&exists); err != nil {
		return p, err
	}
	if exists {
		return p, ErrInstanceScheduleRequest
	}
	return p, err
}

type InstanceScheduleSummary struct {
	Plan    InstanceSchedule
	LastRun *InstanceScheduleRun
}

// 列表和详情在同一只读快照中读取计划与最近一次执行，避免两次查询跨过收尾提交。
// id 为 nil 时返回实例的全部可见计划。
func (s *Store) InstanceScheduleSummaries(ctx context.Context, instanceID string, id *string) ([]InstanceScheduleSummary, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	query := `SELECT ` + scheduleColumns + ` FROM panel_instance_schedules
 WHERE instance_id=? AND status NOT IN ('deleted','detached')`
	args := []any{instanceID}
	if id != nil {
		query += " AND id=?"
		args = append(args, *id)
	}
	rows, err := tx.QueryContext(ctx, query+" ORDER BY created_sec,created_nano,id", args...)
	plans, err := scheduleRows(rows, err, scanInstanceSchedule)
	if err != nil {
		return nil, err
	}
	out := make([]InstanceScheduleSummary, len(plans))
	for i, plan := range plans {
		out[i].Plan = plan
		last, err := scanInstanceScheduleRun(tx.QueryRowContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs
 WHERE instance_id=? AND schedule_id=? ORDER BY trigger_sec DESC,trigger_nano DESC,id DESC LIMIT 1`, instanceID, plan.ID))
		if errors.Is(err, ErrInstanceScheduleNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out[i].LastRun = &last
	}
	return out, tx.Commit()
}

func (s *Store) DueInstanceSchedules(ctx context.Context, now time.Time, limit int) ([]InstanceSchedule, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules
 WHERE status='active' AND next_sec IS NOT NULL AND (next_sec,next_nano)<=(?,?) ORDER BY next_sec,next_nano,id LIMIT ?`, now.Unix(), now.Nanosecond(), limit)
	return scheduleRows(rows, err, scanInstanceSchedule)
}

func (s *Store) InstanceScheduleRun(ctx context.Context, id string) (InstanceScheduleRun, error) {
	return scanInstanceScheduleRun(s.db.QueryRowContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs WHERE id=?`, id))
}

func (s *Store) InstanceScheduleRuns(ctx context.Context, instanceID, scheduleID string) ([]InstanceScheduleRun, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs
 WHERE instance_id=? AND schedule_id=? ORDER BY trigger_sec DESC,trigger_nano DESC,id DESC`, instanceID, scheduleID)
	return scheduleRows(rows, err, scanInstanceScheduleRun)
}

func (s *Store) ActiveInstanceScheduleRuns(ctx context.Context) ([]InstanceScheduleRun, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs r WHERE `+scheduleRunInFlight+`
 AND EXISTS(SELECT 1 FROM panel_instance_schedules p WHERE p.id=r.schedule_id AND p.status<>'detached')
 ORDER BY trigger_sec,trigger_nano,id`)
	return scheduleRows(rows, err, scanInstanceScheduleRun)
}

func (s *Store) CreateInstanceSchedule(ctx context.Context, p InstanceSchedule) (InstanceSchedule, bool, error) {
	result := p
	created := false
	err := s.sql.Write(ctx, "CreateInstanceSchedule", func(tx paneldb.Tx) error {
		prior, err := scanInstanceSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules WHERE instance_id=? AND request_id=?`, p.InstanceID, p.RequestID))
		switch {
		case err == nil:
			var requestOwner int64
			if err := tx.QueryRowContext(ctx, `SELECT request_owner_id FROM panel_instance_schedules WHERE id=?`, prior.ID).Scan(&requestOwner); err != nil {
				return err
			}
			if prior.PayloadDigest != p.PayloadDigest || prior.NodeID != p.NodeID || requestOwner != p.OwnerID {
				return ErrInstanceScheduleRequest
			}
			if _, err := scheduleAccess(ctx, tx, &p, p.UpdatedAt, true); err != nil {
				return err
			}
			result = prior
			return nil
		case !errors.Is(err, ErrInstanceScheduleNotFound):
			return err
		}
		p.Version = 1
		if err := checkScheduleWrite(ctx, tx, &p); err != nil {
			return err
		}
		sec, nano := scheduleTime(p.NextAt)
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_schedules(`+scheduleColumns+`,request_owner_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			p.ID, p.InstanceID, p.NodeID, p.OwnerID, p.OwnerRole, p.OwnerGeneration, p.Version, p.Name, p.NameKey, p.RequestID, p.PayloadDigest, p.Status, sec, nano, p.Remaining,
			p.CreatedAt.Unix(), p.CreatedAt.Nanosecond(), p.UpdatedAt.Unix(), p.UpdatedAt.Nanosecond(), p.Data, p.OwnerID); err != nil {
			return err
		}
		result = p
		created = true
		return nil
	})
	if err != nil {
		return p, false, err
	}
	return result, created, nil
}

func (s *Store) UpdateInstanceSchedule(ctx context.Context, p InstanceSchedule) error {
	return s.sql.Write(ctx, "UpdateInstanceSchedule", func(tx paneldb.Tx) error {
		prior, err := scanInstanceSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules WHERE id=? AND instance_id=?`, p.ID, p.InstanceID))
		if err != nil {
			return err
		}
		if prior.Version != p.Version || prior.NodeID != p.NodeID || prior.Status == "deleted" || prior.Status == "detached" {
			return ErrInstanceScheduleConflict
		}
		if err = checkScheduleWrite(ctx, tx, &p); err != nil {
			return err
		}
		sec, nano := scheduleTime(p.NextAt)
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedules SET owner_id=?,owner_role=?,owner_generation=?,version=version+1,name=?,name_key=?,
 status=?,next_sec=?,next_nano=?,remaining_count=?,updated_sec=?,updated_nano=?,data=? WHERE id=? AND instance_id=? AND version=?`,
			p.OwnerID, p.OwnerRole, p.OwnerGeneration, p.Name, p.NameKey, p.Status, sec, nano, p.Remaining, p.UpdatedAt.Unix(), p.UpdatedAt.Nanosecond(), p.Data, p.ID, p.InstanceID, p.Version)
		return nodeChanged(res, err, ErrInstanceScheduleConflict)
	})
}

func (s *Store) DeleteInstanceSchedule(ctx context.Context, instanceID, id string, version int64, now time.Time) error {
	res, err := s.sql.Exec(ctx, "DeleteInstanceSchedule", `UPDATE panel_instance_schedules SET status='deleted',version=version+1,next_sec=NULL,next_nano=NULL,updated_sec=?,updated_nano=?
 WHERE id=? AND instance_id=? AND version=? AND status NOT IN ('deleted','detached')`, now.Unix(), now.Nanosecond(), id, instanceID, version)
	return nodeChanged(res, err, ErrInstanceScheduleConflict)
}

func checkScheduleWrite(ctx context.Context, tx paneldb.Tx, p *InstanceSchedule) error {
	if _, err := scheduleAccess(ctx, tx, p, p.UpdatedAt, true); err != nil {
		return err
	}
	if p.NameKey == "" {
		p.NameKey = strings.ToLower(strings.TrimSpace(p.Name))
	}
	if p.Status == "active" || p.Status == "paused" {
		var count, same int
		err := tx.QueryRowContext(ctx, `SELECT count(*),coalesce(sum(name_key=?),0) FROM panel_instance_schedules
 WHERE instance_id=? AND id<>? AND status IN ('active','paused')`, p.NameKey, p.InstanceID, p.ID).Scan(&count, &same)
		if err != nil {
			return err
		}
		if same > 0 {
			return ErrInstanceScheduleName
		}
		if count >= 8 {
			return ErrInstanceScheduleLimit
		}
	}
	return nil
}

// 在调用方的主库写事务内读取当前节点、授权账号和实例绑定，不使用原登录会话。
func scheduleAccess(ctx context.Context, tx paneldb.Tx, p *InstanceSchedule, now time.Time, saving bool) (offline bool, err error) {
	var raw []byte
	var role string
	var generation int64
	err = tx.QueryRowContext(ctx, `SELECT i.data,u.role,n.maintenance,coalesce(st.generation,0) FROM panel_instances i JOIN panel_nodes n ON n.id=i.node_id
 JOIN users u ON u.id=? LEFT JOIN user_login_state st ON st.user_id=u.id
 WHERE i.id=? AND i.node_id=? AND i.remote_id<>'' AND st.locked_password_hash IS NULL`, p.OwnerID, p.InstanceID, p.NodeID).Scan(&raw, &role, &offline, &generation)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrInstanceScheduleAuthorization
	}
	if err != nil {
		return false, err
	}
	var policy struct {
		MemberIDs []int64
		ExpiresAt *time.Time
		Deleting  bool
	}
	if err := json.Unmarshal(raw, &policy); err != nil {
		return false, err
	}
	if role != p.OwnerRole || !saving && generation != p.OwnerGeneration || policy.Deleting || policy.ExpiresAt != nil && !now.Before(*policy.ExpiresAt) ||
		role != "admin" && (role != "user" || !slices.Contains(policy.MemberIDs, p.OwnerID)) {
		return false, ErrInstanceScheduleAuthorization
	}
	if saving {
		p.OwnerGeneration = generation
	}
	return offline, nil
}

// ClaimInstanceSchedule 在短写事务内认领一个已到时点。Plan.NextAt 是预期原时点，NextAt 是推进后的时点。
func (s *Store) ClaimInstanceSchedule(ctx context.Context, in InstanceScheduleClaim) (InstanceScheduleRun, error) {
	var result InstanceScheduleRun
	paused, seen := false, false
	err := s.sql.Write(ctx, "ClaimInstanceSchedule", func(tx paneldb.Tx) error {
		p, err := scanInstanceSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules WHERE id=? AND instance_id=?`, in.Plan.ID, in.Plan.InstanceID))
		if err != nil {
			return err
		}
		now := in.Run.UpdatedAt
		if p.Status != "active" || p.Version != in.Plan.Version || p.NodeID != in.Plan.NodeID || p.NextAt == nil || in.Plan.NextAt == nil ||
			!p.NextAt.Equal(*in.Plan.NextAt) || p.NextAt.After(now) || in.NextAt != nil && !in.NextAt.After(*p.NextAt) || p.Remaining != nil && *p.Remaining <= 0 {
			return ErrInstanceScheduleConflict
		}
		offline, err := scheduleAccess(ctx, tx, &p, now, false)
		if errors.Is(err, ErrInstanceScheduleAuthorization) {
			if err := pauseSchedule(ctx, tx, p.ID, now); err != nil {
				return err
			}
			paused = true
			return nil
		}
		if err != nil {
			return err
		}
		var busy bool
		err = tx.QueryRowContext(ctx, `SELECT
 (EXISTS(SELECT 1 FROM panel_instance_schedule_runs WHERE instance_id=? AND `+scheduleRunInFlight+`)
 OR EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed'))),
 EXISTS(SELECT 1 FROM panel_instance_schedules WHERE id=? AND (last_sec,last_nano)>=(?,?))`,
			p.InstanceID, p.InstanceID, p.ID, p.NextAt.Unix(), p.NextAt.Nanosecond()).Scan(&busy, &seen)
		if err != nil {
			return err
		}

		r := in.Run
		if busy || offline || in.Offline {
			r = in.Skip
			r.Status = "skipped"
		}
		r.ScheduleID, r.InstanceID, r.NodeID, r.ScheduleVersion, r.Revision = p.ID, p.InstanceID, p.NodeID, p.Version, 1
		r.TriggerAt, r.UpdatedAt, r.OperationID = *p.NextAt, now, ""
		if !seen {
			res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_schedule_runs(`+scheduleRunColumns+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(schedule_id,trigger_sec,trigger_nano) DO NOTHING`,
				r.ID, r.ScheduleID, r.InstanceID, r.NodeID, r.ScheduleVersion, r.TriggerAt.Unix(), r.TriggerAt.Nanosecond(), r.Status,
				r.Revision, now.Unix(), now.Nanosecond(), r.OperationID, r.Data)
			if err != nil {
				return err
			}
			n, err := res.RowsAffected()
			if err != nil {
				return err
			}
			seen = n == 0
		}

		if !seen && r.Status != "skipped" && p.Remaining != nil {
			*p.Remaining--
		}
		next := in.NextAt
		if p.Remaining != nil && *p.Remaining == 0 {
			next = nil
		}
		// 不再到期不等于执行已结束；最后一次仍在途时继续占用名称与配额。
		sec, nano := scheduleTime(next)
		_, err = tx.ExecContext(ctx, `UPDATE panel_instance_schedules SET next_sec=?,next_nano=?,remaining_count=?,updated_sec=?,updated_nano=?,
 last_sec=CASE WHEN ? THEN last_sec ELSE ? END,last_nano=CASE WHEN ? THEN last_nano ELSE ? END WHERE id=?`,
			sec, nano, p.Remaining, now.Unix(), now.Nanosecond(), seen, r.TriggerAt.Unix(), seen, r.TriggerAt.Nanosecond(), p.ID)
		if err != nil {
			return err
		}
		if !seen {
			if err := finishInstanceScheduleRun(ctx, tx, r); err != nil {
				return err
			}
		}
		result = r
		return nil
	})
	if err != nil {
		return InstanceScheduleRun{}, err
	}
	if paused {
		return InstanceScheduleRun{}, ErrInstanceScheduleAuthorization
	}
	if seen {
		// 规则编辑或墙钟回拨指回曾消费的时点；只推进，不再次记录或扣次。
		return InstanceScheduleRun{}, ErrInstanceScheduleConflict
	}
	return result, nil
}

func pauseSchedule(ctx context.Context, tx paneldb.Tx, id string, now time.Time) error {
	_, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedules SET status='paused',version=version+1,next_sec=NULL,next_nano=NULL,updated_sec=?,updated_nano=?
 WHERE id=? AND status='active'`, now.Unix(), now.Nanosecond(), id)
	return err
}

func scheduleRunIsLive(status string) bool {
	switch status {
	case "completed", "failed", "skipped", "cancelled":
		return false
	}
	return true
}

func trimInstanceScheduleRuns(ctx context.Context, tx paneldb.Tx, scheduleID string) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM panel_instance_schedule_runs WHERE id IN
 (SELECT id FROM panel_instance_schedule_runs WHERE schedule_id=? AND NOT (`+scheduleRunLive+`)
  ORDER BY trigger_sec DESC,trigger_nano DESC,id DESC LIMIT -1 OFFSET 100)`, scheduleID)
	return err
}

func (s *Store) UpdateInstanceScheduleRun(ctx context.Context, run InstanceScheduleRun) error {
	return s.saveInstanceScheduleRun(ctx, run, false, nil, nil)
}

const exhaustedSchedule = `p.status='active' AND p.next_sec IS NULL AND NOT EXISTS(
 SELECT 1 FROM panel_instance_schedule_runs r WHERE r.instance_id=p.instance_id AND r.schedule_id=p.id AND ` + scheduleRunInFlight + `)`

// 在插入或按 revision 更新执行记录的同一事务中收尾，避免终态可见后计划仍占用名称与配额。
// needsReview 是否还在途由 exhaustedSchedule 按 finishedAt 判断，待核查记录始终保留。
func finishInstanceScheduleRun(ctx context.Context, tx paneldb.Tx, run InstanceScheduleRun) error {
	live := scheduleRunIsLive(run.Status)
	if live && run.Status != "needsReview" {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedules AS p SET status='completed',updated_sec=?,updated_nano=?
 WHERE p.id=? AND p.instance_id=? AND p.node_id=? AND p.version=? AND `+exhaustedSchedule,
		run.UpdatedAt.Unix(), run.UpdatedAt.Nanosecond(), run.ScheduleID, run.InstanceID, run.NodeID, run.ScheduleVersion)
	if err != nil || live {
		return err
	}
	return trimInstanceScheduleRuns(ctx, tx, run.ScheduleID)
}

// CompleteExhaustedInstanceSchedules 恢复执行终态已持久、但面板来不及标记计划结束的记录。
func (s *Store) CompleteExhaustedInstanceSchedules(ctx context.Context, now time.Time) error {
	_, err := s.sql.Exec(ctx, "CompleteExhaustedInstanceSchedules", `UPDATE panel_instance_schedules AS p SET status='completed',updated_sec=?,updated_nano=? WHERE `+exhaustedSchedule,
		now.Unix(), now.Nanosecond())
	return err
}

// SaveInstanceScheduleDispatch 在授权复核后的同一事务保存节点动作的原派发意图。
func (s *Store) SaveInstanceScheduleDispatch(ctx context.Context, run InstanceScheduleRun) error {
	return s.saveInstanceScheduleRun(ctx, run, true, nil, nil)
}

// SaveInstanceSchedulePower 在同一事务新增原生命周期操作、写入执行记录及关联编号。
func (s *Store) SaveInstanceSchedulePower(ctx context.Context, run InstanceScheduleRun, op InstancePowerBatchOperation) error {
	return s.saveInstanceScheduleRun(ctx, run, true, &op, nil)
}

type scheduledPowerRecord struct {
	ID, InstanceID, NodeID, Action, Status, Provider, RemoteID string
	RunID, RunMode, ScheduleRunID, OriginalOperationID         string
	Steps                                                      []struct{ Action, Status, RequestID string }
}

func scheduledOperationNext(op scheduledPowerRecord) int {
	for i, step := range op.Steps {
		if step.Status != "completed" && step.Status != "leftUnchanged" {
			return i
		}
	}
	return -1
}

// WriteScheduledInstanceOperationIntent 复核排队后仍有效的授权和当前步骤；只有提交成功才可调用节点。
func (s *Store) WriteScheduledInstanceOperationIntent(ctx context.Context, runID string, op InstancePowerBatchOperation, now time.Time) error {
	var next scheduledPowerRecord
	if err := json.Unmarshal(op.Data, &next); err != nil {
		return err
	}
	if runID == "" || next.ScheduleRunID != runID || next.ID != op.ID || next.InstanceID != op.InstanceID || next.NodeID != op.NodeID || next.Status != "running" {
		return ErrInstanceScheduleConflict
	}
	paused := false
	err := s.sql.Write(ctx, "WriteScheduledInstanceOperationIntent", func(tx paneldb.Tx) error {
		r, err := scanInstanceScheduleRun(tx.QueryRowContext(ctx, `SELECT `+scheduleRunColumns+` FROM panel_instance_schedule_runs WHERE id=?`, runID))
		if err != nil {
			return err
		}
		if r.InstanceID != op.InstanceID || r.NodeID != op.NodeID || r.OperationID != op.ID || !scheduleRunIsLive(r.Status) {
			return ErrInstanceScheduleConflict
		}
		if err := checkScheduleDispatch(ctx, tx, r, now); err != nil {
			if errors.Is(err, ErrInstanceScheduleAuthorization) {
				paused = true
				return nil
			}
			return err
		}
		var priorData []byte
		var priorStatus string
		err = tx.QueryRowContext(ctx, `SELECT o.data,o.status FROM panel_instance_operations o
 JOIN panel_instances i ON i.id=o.instance_id AND i.node_id=o.node_id
 WHERE o.id=? AND o.instance_id=? AND o.node_id=? AND i.provider=? AND i.remote_id=? AND o.status IN ('pending','running')`,
			op.ID, op.InstanceID, op.NodeID, next.Provider, next.RemoteID).Scan(&priorData, &priorStatus)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInstanceScheduleConflict
		}
		if err != nil {
			return err
		}
		var prior scheduledPowerRecord
		if err := json.Unmarshal(priorData, &prior); err != nil {
			return err
		}
		i := scheduledOperationNext(prior)
		if prior.ID != next.ID || prior.InstanceID != next.InstanceID || prior.NodeID != next.NodeID || prior.ScheduleRunID != runID || prior.Action != next.Action ||
			prior.OriginalOperationID != next.OriginalOperationID || prior.Provider != next.Provider || prior.RemoteID != next.RemoteID || prior.RunID != next.RunID || prior.RunMode != next.RunMode ||
			i < 0 || i != scheduledOperationNext(next) || prior.Steps[i].Status != "pending" || next.Steps[i].Status != "needsReview" ||
			prior.Steps[i].RequestID == "" || prior.Steps[i].RequestID != next.Steps[i].RequestID || prior.Steps[i].Action != next.Steps[i].Action {
			return ErrInstanceScheduleConflict
		}
		if err := checkScheduledPowerCollision(ctx, tx, next, op.ID); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status='running',data=? WHERE id=? AND node_id=? AND instance_id=? AND status=?`,
			op.Data, op.ID, op.NodeID, op.InstanceID, priorStatus)
		if err = nodeChanged(res, err, ErrInstanceScheduleConflict); err != nil {
			return err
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

func checkScheduleDispatch(ctx context.Context, tx paneldb.Tx, run InstanceScheduleRun, now time.Time) error {
	p, err := scanInstanceSchedule(tx.QueryRowContext(ctx, `SELECT `+scheduleColumns+` FROM panel_instance_schedules WHERE id=? AND instance_id=?`, run.ScheduleID, run.InstanceID))
	if err != nil {
		return err
	}
	if p.Version != run.ScheduleVersion || p.NodeID != run.NodeID || p.Status != "active" {
		return ErrInstanceScheduleConflict
	}
	offline, err := scheduleAccess(ctx, tx, &p, now, false)
	if errors.Is(err, ErrInstanceScheduleAuthorization) {
		if err := pauseSchedule(ctx, tx, p.ID, now); err != nil {
			return err
		}
		return ErrInstanceScheduleAuthorization
	}
	if err != nil {
		return err
	}
	if offline {
		return ErrNodeMaintenance
	}
	return nil
}

func checkScheduledPowerCollision(ctx context.Context, tx paneldb.Tx, op scheduledPowerRecord, self string) error {
	parent := ""
	if op.Action == "forceStop" || op.Action == "kill" && op.OriginalOperationID != "" {
		parent = op.OriginalOperationID
		if parent == "" || parent == self || op.RunID == "" {
			return ErrInstanceScheduleConflict
		}
		var data []byte
		err := tx.QueryRowContext(ctx, `SELECT data FROM panel_instance_operations WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed')`,
			parent, op.NodeID, op.InstanceID).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInstanceScheduleConflict
		}
		if err != nil {
			return err
		}
		var original scheduledPowerRecord
		if err := json.Unmarshal(data, &original); err != nil {
			return err
		}
		i := scheduledOperationNext(original)
		if original.ScheduleRunID != op.ScheduleRunID || original.Action != "stop" ||
			original.RunID != op.RunID || original.RunMode != op.RunMode || original.Provider != op.Provider || original.RemoteID != op.RemoteID || i < 0 {
			return ErrInstanceScheduleConflict
		}
		step := original.Steps[i]
		if (step.Action != "instance.stop" && step.Action != "instance.stopGracefully") || (step.Status != "running" && step.Status != "needsReview") {
			return ErrInstanceScheduleConflict
		}
	}
	busy, err := schedulePowerBusy(ctx, tx, op.InstanceID, self, parent)
	if err != nil {
		return err
	}
	if busy {
		return ErrInstanceScheduleConflict
	}
	return nil
}

func schedulePowerBusy(ctx context.Context, tx paneldb.Tx, instance, self, parent string) (busy bool, err error) {
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations
 WHERE instance_id=? AND status NOT IN ('completed','failed') AND id<>? AND id<>?)`, instance, self, parent).Scan(&busy)
	return busy, err
}

func (s *Store) saveInstanceScheduleRun(ctx context.Context, run InstanceScheduleRun, dispatch bool, op *InstancePowerBatchOperation, backup *SaveOp) error {
	paused := false
	err := s.sql.Write(ctx, "SaveInstanceScheduleRun", func(tx paneldb.Tx) error {
		if dispatch {
			if err := checkScheduleDispatch(ctx, tx, run, run.UpdatedAt); err != nil {
				if errors.Is(err, ErrInstanceScheduleAuthorization) {
					paused = true
					return nil
				}
				return err
			}
			if op == nil {
				busy, err := schedulePowerBusy(ctx, tx, run.InstanceID, "", "")
				if err != nil {
					return err
				}
				if busy {
					return ErrInstanceScheduleBusy
				}
			}
		}
		if backup != nil {
			if backup.RunID != run.ID || backup.InstanceID != run.InstanceID || backup.NodeID != run.NodeID || backup.Kind != "backup" {
				return ErrInstanceScheduleConflict
			}
			if err := insertSaveOp(ctx, tx, *backup); err != nil {
				return err
			}
		}
		childID := ""
		if op != nil {
			var child scheduledPowerRecord
			if err := json.Unmarshal(op.Data, &child); err != nil {
				return err
			}
			if op.ID == "" || op.ID != child.ID || op.InstanceID != run.InstanceID || op.InstanceID != child.InstanceID || op.NodeID != run.NodeID ||
				op.NodeID != child.NodeID || child.ScheduleRunID != run.ID || child.Status != "pending" {
				return ErrInstanceScheduleConflict
			}
			if err := checkScheduledPowerCollision(ctx, tx, child, ""); err != nil {
				return err
			}
			res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data)
 SELECT ?,?,?,'pending',? WHERE EXISTS(SELECT 1 FROM panel_instances WHERE id=? AND node_id=? AND provider=? AND remote_id=?)`,
				op.ID, op.NodeID, op.InstanceID, op.Data, op.InstanceID, op.NodeID, child.Provider, child.RemoteID)
			if err = nodeChanged(res, err, ErrInstanceScheduleConflict); err != nil {
				return err
			}
			childID = op.ID
		}
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedule_runs SET status=?,revision=revision+1,updated_sec=?,updated_nano=?,
 operation_id=CASE WHEN ?<>'' THEN ? ELSE operation_id END,data=? WHERE id=? AND schedule_id=? AND instance_id=? AND node_id=? AND schedule_version=? AND revision=? AND `+scheduleRunLive+`
 AND EXISTS(SELECT 1 FROM panel_instance_schedules p WHERE p.id=schedule_id AND p.status<>'detached')`,
			run.Status, run.UpdatedAt.Unix(), run.UpdatedAt.Nanosecond(), childID, childID, run.Data, run.ID,
			run.ScheduleID, run.InstanceID, run.NodeID, run.ScheduleVersion, run.Revision)
		if err = nodeChanged(res, err, ErrInstanceScheduleConflict); err != nil {
			return err
		}
		if err := finishInstanceScheduleRun(ctx, tx, run); err != nil {
			return err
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

type InstanceAssignmentUpdate struct {
	Version         int64
	MemberIDs       []int64 // nil 保留原分配，空切片清空分配。
	UpdateExpiry    bool
	ExpiresAt       *time.Time
	AutoDelete      bool
	DeleteAfterDays int
}

// UpdateInstanceAndInvalidateSchedules 只改本次编辑的字段，并同时撤销已移除成员的计划授权。
func (s *Store) UpdateInstanceAndInvalidateSchedules(ctx context.Context, id, node, provider, remote string, update InstanceAssignmentUpdate, now time.Time) ([]byte, error) {
	fields := `,'$.Version',?`
	args := []any{update.Version + 1}
	if update.MemberIDs != nil {
		members, err := json.Marshal(update.MemberIDs)
		if err != nil {
			return nil, err
		}
		fields += `,'$.MemberIDs',json(?)`
		args = append(args, string(members))
	}
	if update.UpdateExpiry {
		expiry, err := json.Marshal(update.ExpiresAt)
		if err != nil {
			return nil, err
		}
		fields += `,'$.ExpiresAt',json(?),'$.AutoDelete',json(?),'$.DeleteAfterDays',?`
		args = append(args, string(expiry), strconv.FormatBool(update.AutoDelete), update.DeleteAfterDays)
	}
	args = append(args, id, node, provider, remote, update.Version)
	var committed []byte
	err := s.sql.Write(ctx, "UpdateInstanceAndInvalidateSchedules", func(tx paneldb.Tx) error {
		if err := tx.QueryRowContext(ctx, `UPDATE panel_instances SET data=CAST(json_set(CAST(data AS TEXT)`+fields+`) AS BLOB)
 WHERE id=? AND node_id=? AND provider=? AND remote_id=?
	AND CASE WHEN json_valid(CAST(data AS TEXT)) THEN COALESCE(json_extract(CAST(data AS TEXT),'$.Version'),0) END=?
 RETURNING data`, args...).Scan(&committed); err != nil {
			return err
		}
		if update.MemberIDs == nil {
			return nil
		}
		rows, err := tx.QueryContext(ctx, `SELECT p.id,p.owner_id FROM panel_instance_schedules p WHERE p.instance_id=? AND p.node_id=? AND p.owner_role='user'
 AND (p.status='active' OR (p.status='completed' AND EXISTS(SELECT 1 FROM panel_instance_schedule_runs r WHERE r.schedule_id=p.id AND r.schedule_version=p.version AND `+scheduleRunLive+`)))`, id, node)
		if err != nil {
			return err
		}
		var revoked []string
		for rows.Next() {
			var plan string
			var owner int64
			if err := rows.Scan(&plan, &owner); err != nil {
				rows.Close()
				return err
			}
			if !slices.Contains(update.MemberIDs, owner) {
				revoked = append(revoked, plan)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, plan := range revoked {
			if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedules SET status=CASE WHEN status='active' THEN 'paused' ELSE status END,
 version=version+1,next_sec=NULL,next_nano=NULL,updated_sec=?,updated_nano=? WHERE id=?`, now.Unix(), now.Nanosecond(), plan); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return committed, nil
}

func detachInstanceSchedules(ctx context.Context, tx paneldb.Tx, byNode bool, id string, now time.Time) error {
	column := "instance_id"
	if byNode {
		column = "node_id"
	}
	// 脱离登记只结束本地跟踪，保留已有 JSON 及原任务编号，不能报告远端成功。
	if _, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedule_runs SET status='needsReview',revision=revision+1,updated_sec=?,updated_nano=?
 WHERE `+column+`=? AND `+scheduleRunLive+` AND EXISTS(SELECT 1 FROM panel_instance_schedules p WHERE p.id=schedule_id AND p.status<>'detached')`,
		now.Unix(), now.Nanosecond(), id); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE panel_instance_schedules SET status='detached',version=version+1,next_sec=NULL,next_nano=NULL,
 updated_sec=?,updated_nano=? WHERE `+column+`=? AND status<>'detached'`, now.Unix(), now.Nanosecond(), id)
	return err
}
