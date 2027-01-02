package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

const instanceTemplateSchema = `
CREATE TABLE IF NOT EXISTS panel_instance_template_roots (
 node_id TEXT PRIMARY KEY REFERENCES panel_nodes(id) ON DELETE CASCADE,
 registration TEXT NOT NULL, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_instance_templates (
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES panel_nodes(id) ON DELETE CASCADE,
 registration TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
 work_dir TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('ready','deleting','needsReview')),
 version INTEGER NOT NULL, updated_ns INTEGER NOT NULL, data BLOB NOT NULL,
 UNIQUE(node_id,id), UNIQUE(node_id,work_dir)
);
CREATE UNIQUE INDEX IF NOT EXISTS panel_instances_template_node ON panel_instances(node_id,id);
CREATE TABLE IF NOT EXISTS panel_instance_template_links (
 instance_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, template_id TEXT NOT NULL,
 FOREIGN KEY(node_id,instance_id) REFERENCES panel_instances(node_id,id) ON DELETE CASCADE,
 FOREIGN KEY(node_id,template_id) REFERENCES panel_instance_templates(node_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS panel_instance_template_links_template ON panel_instance_template_links(node_id,template_id);
CREATE INDEX IF NOT EXISTS panel_instance_ops_template ON panel_instance_operations(node_id,json_extract(CAST(data AS TEXT),'$.templateId'))
 WHERE status NOT IN ('completed','failed') AND json_valid(CAST(data AS TEXT));
`

var (
	ErrInstanceTemplateMode = errors.New("实例模板仅在正式多节点模式提供，请刷新面板模式")
	ErrInstanceTemplateBusy = errors.New("模板、原目录或实例已有在途操作或状态已变化，请按原编号核对")
)

type InstanceTemplateRow struct {
	ID, NodeID, Registration, Name, Description, WorkDir, Status string
	Version                                                      int64
	UpdatedAt                                                    time.Time
	Data                                                         []byte
	InstanceCount                                                int
}

const instanceTemplateFields = `t.id,t.node_id,t.registration,t.name,t.description,t.work_dir,t.status,t.version,t.updated_ns,t.data,
 (SELECT COUNT(*) FROM panel_instance_template_links l WHERE l.node_id=t.node_id AND l.template_id=t.id)`

func scanInstanceTemplate(row interface{ Scan(...any) error }) (r InstanceTemplateRow, err error) {
	var nanos int64
	err = row.Scan(&r.ID, &r.NodeID, &r.Registration, &r.Name, &r.Description, &r.WorkDir, &r.Status, &r.Version, &nanos, &r.Data, &r.InstanceCount)
	r.UpdatedAt = time.Unix(0, nanos).UTC()
	return
}

func (s *Store) InstanceTemplates(ctx context.Context, node string) ([]InstanceTemplateRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+instanceTemplateFields+` FROM panel_instance_templates t
 WHERE t.node_id=? ORDER BY t.name COLLATE NOCASE,t.id`, node)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []InstanceTemplateRow{}
	for rows.Next() {
		r, err := scanInstanceTemplate(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) InstanceTemplate(ctx context.Context, node, id string) (InstanceTemplateRow, error) {
	return scanInstanceTemplate(s.db.QueryRowContext(ctx, `SELECT `+instanceTemplateFields+` FROM panel_instance_templates t WHERE t.node_id=? AND t.id=?`, node, id))
}

func (s *Store) InstanceTemplateLink(ctx context.Context, instance string) (InstanceTemplateRow, error) {
	return scanInstanceTemplate(s.db.QueryRowContext(ctx, `SELECT `+instanceTemplateFields+` FROM panel_instance_templates t
 JOIN panel_instance_template_links f ON f.node_id=t.node_id AND f.template_id=t.id WHERE f.instance_id=?`, instance))
}

func (s *Store) InstanceTemplateRoot(ctx context.Context, node, registration string) ([]byte, error) {
	var data []byte
	err := s.db.QueryRowContext(ctx, `SELECT data FROM panel_instance_template_roots WHERE node_id=? AND registration=?`, node, registration).Scan(&data)
	return data, err
}

func (s *Store) SetInstanceTemplateRoot(ctx context.Context, node, registration string, data []byte) error {
	result, err := s.sql.Exec(ctx, "SetInstanceTemplateRoot", `INSERT INTO panel_instance_template_roots(node_id,registration,data)
 SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)`, node, registration, data, node, registration)
	return nodeChanged(result, err, ErrInstanceTemplateBusy)
}

func checkInstanceTemplateMode(ctx context.Context, tx paneldb.Tx) error {
	mode, _, err := readPanelNodeMode(ctx, tx)
	if err != nil {
		return err
	}
	if mode.Mode != MultiNode {
		return ErrInstanceTemplateMode
	}
	return nil
}

func insertInstanceTemplate(ctx context.Context, tx paneldb.Tx, r InstanceTemplateRow) error {
	res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_templates(id,node_id,registration,name,description,work_dir,status,version,updated_ns,data)
 SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)`, r.ID, r.NodeID,
		r.Registration, r.Name, r.Description, r.WorkDir, r.Status, r.Version, r.UpdatedAt.UnixNano(), r.Data, r.NodeID, r.Registration)
	return nodeChanged(res, err, ErrInstanceTemplateBusy)
}

const activeTemplateOperation = `node_id=? AND json_valid(CAST(data AS TEXT))
 AND json_extract(CAST(data AS TEXT),'$.templateId')=? AND status NOT IN ('completed','failed')
 AND json_type(CAST(data AS TEXT),'$.TemplateRequest') IS NULL`

func (s *Store) InstanceTemplateBusy(ctx context.Context, node, id string) (busy bool, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE `+activeTemplateOperation+`)`, node, id).Scan(&busy)
	return
}

func (s *Store) InstanceTemplateWriteBusy(ctx context.Context, instance string) (busy bool, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=?
 AND status NOT IN ('completed','failed') AND json_valid(CAST(data AS TEXT)) AND json_extract(CAST(data AS TEXT),'$.templateId') IS NOT NULL)`, instance).Scan(&busy)
	return
}

func (s *Store) InstanceTemplateOperations(ctx context.Context) ([][]byte, error) {
	return blobs(s.db.QueryContext(ctx, `SELECT data FROM panel_instance_operations WHERE status NOT IN ('completed','failed')
 AND json_valid(CAST(data AS TEXT)) AND (json_extract(CAST(data AS TEXT),'$.templateId') IS NOT NULL
 OR json_type(CAST(data AS TEXT),'$.TemplateRequest') IS NOT NULL)
 ORDER BY json_type(CAST(data AS TEXT),'$.TemplateRequest') IS NOT NULL,rowid`))
}

func (s *Store) InstanceTemplateCreating(ctx context.Context, node, remote string) (creating bool, err error) {
	err = s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE node_id=?
 AND status NOT IN ('completed','failed') AND json_valid(CAST(data AS TEXT))
 AND json_extract(CAST(data AS TEXT),'$.action')='createInstanceFromTemplate' AND json_extract(CAST(data AS TEXT),'$.RemoteID')=?)`, node, remote).Scan(&creating)
	return
}

func (s *Store) EditInstanceTemplate(ctx context.Context, r InstanceTemplateRow) error {
	return s.sql.Write(ctx, "EditInstanceTemplate", func(tx paneldb.Tx) error {
		if err := checkInstanceTemplateMode(ctx, tx); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_templates SET name=?,description=?,updated_ns=?,data=?,version=version+1
 WHERE node_id=? AND id=? AND version=? AND status='ready' AND registration=?
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE `+activeTemplateOperation+`)`,
			r.Name, r.Description, r.UpdatedAt.UnixNano(), r.Data, r.NodeID, r.ID, r.Version, r.Registration, r.NodeID, r.ID)
		return nodeChanged(res, err, ErrInstanceTemplateBusy)
	})
}

type InstanceTemplateOperationRow struct {
	ID, NodeID, Registration, InstanceID, TemplateID string
	TemplateVersion                                  int64
	Delete                                           bool
	Promote                                          bool
	ConsumePreview                                   string
}

func (s *Store) QueueInstanceTemplateOperation(ctx context.Context, id, node, registration string, data []byte) error {
	return s.sql.Write(ctx, "QueueInstanceTemplateOperation", func(tx paneldb.Tx) error {
		if err := checkInstanceTemplateMode(ctx, tx); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data)
 SELECT ?,?,'','pending',? WHERE EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)`,
			id, node, data, node, registration)
		return nodeChanged(res, err, ErrInstanceTemplateBusy)
	})
}

// 在同一短事务内登记模板任务和端口预留，避免先确认目标后被另一项写操作抢占。
func (s *Store) ReserveInstanceTemplateOperation(ctx context.Context, r InstanceTemplateOperationRow, t PortTarget, preset string, prepare func(PortSnapshot) ([]byte, []ports.Assignment, error)) error {
	return s.sql.Write(ctx, "ReserveInstanceTemplateOperation", func(tx paneldb.Tx) error {
		if err := checkInstanceTemplateMode(ctx, tx); err != nil {
			return err
		}
		var exists, eligible bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE id=?),
 EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE `+activeTemplateOperation+`)
 AND (?='' OR NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed')))`,
			r.ID, r.NodeID, r.Registration, r.NodeID, r.TemplateID, r.InstanceID, r.InstanceID).Scan(&exists, &eligible); err != nil {
			return err
		}
		if exists && !r.Promote {
			return ErrCatalogOperationExists
		}
		if !eligible {
			return ErrInstanceTemplateBusy
		}
		if r.TemplateVersion > 0 {
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_templates WHERE node_id=? AND id=? AND registration=? AND version=? AND status='ready')`,
				r.NodeID, r.TemplateID, r.Registration, r.TemplateVersion).Scan(&eligible); err != nil {
				return err
			}
			if !eligible {
				return ErrInstanceTemplateBusy
			}
		}
		var snapshot PortSnapshot
		if t.ID != "" {
			if err := checkActiveGamePreset(ctx, tx, preset); err != nil {
				return err
			}
			var err error
			snapshot, err = portSnapshot(ctx, tx, r.NodeID)
			if err != nil {
				return err
			}
		}
		data, claims, err := prepare(snapshot)
		if err != nil {
			return err
		}
		if r.ConsumePreview != "" {
			res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations
 SET data=CAST(json_set(CAST(data AS TEXT),'$.TemplatePreviewUsed',json('true')) AS BLOB)
 WHERE id=? AND status='completed' AND json_extract(CAST(data AS TEXT),'$.action')='previewInstanceTemplateMaintenance'
 AND json_extract(CAST(data AS TEXT),'$.TemplatePreviewUsed') IS NULL`, r.ConsumePreview)
			if err := nodeChanged(res, err, ErrInstanceTemplateBusy); err != nil {
				return err
			}
		}
		if r.Promote {
			res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET instance_id=?,status='pending',data=?
 WHERE id=? AND node_id=? AND instance_id='' AND status='running'
 AND json_type(CAST(data AS TEXT),'$.TemplateRequest') IS NOT NULL`, r.InstanceID, data, r.ID, r.NodeID)
			if err := nodeChanged(res, err, ErrInstanceTemplateBusy); err != nil {
				return err
			}
		} else if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES(?,?,?,'pending',?)`,
			r.ID, r.NodeID, r.InstanceID, data); err != nil {
			return err
		}
		if r.Delete {
			res, err := tx.ExecContext(ctx, `UPDATE panel_instance_templates SET status='deleting' WHERE node_id=? AND id=?`, r.NodeID, r.TemplateID)
			return nodeChanged(res, err, ErrInstanceTemplateBusy)
		}
		if t.ID != "" {
			return reservePortClaims(ctx, tx, t, r.ID, claims)
		}
		return nil
	})
}

type InstanceTemplateFinish struct {
	Operation          InstanceTemplateOperationRow
	Status             string
	Data               []byte
	Publish            *InstanceTemplateRow
	Instance           PortTarget
	InstanceData       []byte
	Claims             []ports.Assignment
	Bindings           map[int]ports.Mask
	RemovedBackupScope string
	UpdatedAt          time.Time
	SteamUpdated       bool
}

func (s *Store) FinishInstanceTemplateOperation(ctx context.Context, f InstanceTemplateFinish) error {
	return s.sql.Write(ctx, "FinishInstanceTemplateOperation", func(tx paneldb.Tx) error {
		o := f.Operation
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status=?,data=? WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed')
 AND EXISTS(SELECT 1 FROM panel_node_registrations WHERE node_id=? AND registration=?)`,
			f.Status, f.Data, o.ID, o.NodeID, o.InstanceID, o.NodeID, o.Registration)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return err
		}
		if o.Delete {
			if f.Status == "completed" {
				res, err := tx.ExecContext(ctx, `DELETE FROM panel_instance_templates WHERE node_id=? AND id=? AND version=? AND status IN ('deleting','needsReview')`, o.NodeID, o.TemplateID, o.TemplateVersion)
				return nodeChanged(res, err, ErrInstanceTemplateBusy)
			}
			templateStatus := "ready"
			if f.Status == "needsReview" {
				templateStatus = "needsReview"
			}
			res, err := tx.ExecContext(ctx, `UPDATE panel_instance_templates SET status=? WHERE node_id=? AND id=? AND version=?`, templateStatus, o.NodeID, o.TemplateID, o.TemplateVersion)
			return nodeChanged(res, err, ErrInstanceTemplateBusy)
		}
		if f.SteamUpdated {
			res, err := tx.ExecContext(ctx, `UPDATE panel_instance_templates SET version=version+1,updated_ns=?
 WHERE node_id=? AND id=? AND version=? AND registration=? AND status='ready'`, f.UpdatedAt.UnixNano(), o.NodeID, o.TemplateID, o.TemplateVersion, o.Registration)
			return nodeChanged(res, err, ErrInstanceTemplateBusy)
		}
		if f.Publish != nil {
			if err := insertInstanceTemplate(ctx, tx, *f.Publish); err != nil {
				return err
			}
		}
		if f.Instance.ID != "" {
			t := f.Instance
			if f.Status != "completed" {
				return endPortClaims(ctx, tx, o.NodeID, t.ID, o.ID, f.Status)
			}
			if err := checkPortPublication(ctx, tx, t, f.Claims); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instances(id,node_id,provider,remote_id,data) VALUES(?,?,?,?,?)`, t.ID, t.Node, t.Provider, t.Remote, f.InstanceData); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_template_links(instance_id,node_id,template_id) VALUES(?,?,?)`, t.ID, o.NodeID, o.TemplateID); err != nil {
				return err
			}
			if err := publishPortClaims(ctx, tx, o.ID, t, f.Claims, f.Bindings); err != nil {
				return err
			}
		}
		if f.RemovedBackupScope != "" {
			if err := clearInstanceTemplateBackups(ctx, tx, o, f.RemovedBackupScope); err != nil {
				return err
			}
			return expireTargetFileReceipts(ctx, tx, o.InstanceID, "instance", f.RemovedBackupScope, f.UpdatedAt)
		}
		return nil
	})
}

func clearInstanceTemplateBackups(ctx context.Context, tx paneldb.Tx, o InstanceTemplateOperationRow, scope string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM panel_directory_backups WHERE instance_id=? AND node_id=? AND registration=? AND scope_digest=?`,
		o.InstanceID, o.NodeID, o.Registration, scope); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM mc_saves WHERE instance_id=? AND library_id IN
 (SELECT library_id FROM mc_save_libraries WHERE instance_id=? AND scope_digest=?)`, o.InstanceID, o.InstanceID, scope); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM mc_save_libraries WHERE instance_id=? AND scope_digest=?`, o.InstanceID, scope)
	return err
}
