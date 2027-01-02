package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

// 不级联节点/实例删除：解除登记不会让原端口变成可用。
const portSchema = `
CREATE TABLE IF NOT EXISTS panel_node_port_pools (
 node_id TEXT PRIMARY KEY, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_port_claims (
 node_id TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
 instance_id TEXT NOT NULL, instance_name TEXT NOT NULL, remote_id TEXT NOT NULL, provider TEXT NOT NULL,
 operation_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('reserved','assigned','needsReview')),
 protocols INTEGER NOT NULL CHECK(protocols BETWEEN 1 AND 3), purpose TEXT NOT NULL,
 pending_operation TEXT NOT NULL DEFAULT '', pending_protocols INTEGER NOT NULL DEFAULT 0 CHECK(pending_protocols BETWEEN 0 AND 3),
 PRIMARY KEY(node_id,port)
);
CREATE INDEX IF NOT EXISTS panel_port_claims_operation ON panel_port_claims(operation_id);
CREATE INDEX IF NOT EXISTS panel_port_claims_instance ON panel_port_claims(instance_id);
CREATE TABLE IF NOT EXISTS panel_docker_port_bindings (
 node_id TEXT NOT NULL, remote_id TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
 instance_id TEXT NOT NULL, instance_name TEXT NOT NULL, protocols INTEGER NOT NULL CHECK(protocols BETWEEN 1 AND 3),
 PRIMARY KEY(node_id,remote_id,port)
);
`

var ErrCatalogOperationExists = errors.New("已存在相同编号的实例操作，请核对原请求")

type portReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type PortTarget struct {
	Node, ID, Name, Remote, Provider string
}

type PortClaim struct {
	PortTarget
	Port                       int
	Protocols                  ports.Mask
	Operation, Status, Purpose string
}

type PortSnapshot struct {
	Pool           ports.Pool
	Name, Endpoint string
	Maintenance    bool
	Claims         map[int][]PortClaim
}

// 单条查询不会看到一半的预留或发布；已占用数字的新增协议也锁到原操作终态。
func portSnapshot(ctx context.Context, db portReader, node string) (PortSnapshot, error) {
	result := PortSnapshot{Pool: ports.Pool{TCP: []ports.Range{}, UDP: []ports.Range{}}, Claims: map[int][]PortClaim{}}
	rows, err := db.QueryContext(ctx, `WITH n AS (SELECT id,name,endpoint,maintenance FROM panel_nodes WHERE id=?)
 SELECT 0,n.name,n.endpoint,n.maintenance,COALESCE(p.data,X''),'','','','',0,'' FROM n LEFT JOIN panel_node_port_pools p ON p.node_id=n.id
 UNION ALL
 SELECT c.port,c.instance_id,c.instance_name,0,X'',c.remote_id,c.provider,
 COALESCE(o.id,c.operation_id),CASE WHEN c.status='needsReview' OR o.status='needsReview' THEN 'needsReview' WHEN o.id IS NOT NULL THEN 'reserved' ELSE c.status END,
 c.protocols|c.pending_protocols,c.purpose FROM panel_port_claims c JOIN n ON n.id=c.node_id
 LEFT JOIN panel_instance_operations o ON o.id=c.pending_operation AND o.status NOT IN ('completed','failed')
 UNION ALL
 SELECT b.port,COALESCE(i.id,b.instance_id),b.instance_name,0,X'',b.remote_id,'process.docker','','',b.protocols,'' FROM panel_docker_port_bindings b JOIN n ON n.id=b.node_id
 LEFT JOIN panel_instances i ON i.node_id=b.node_id AND i.provider='process.docker' AND i.remote_id=b.remote_id`, node)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	found := false
	for rows.Next() {
		var c PortClaim
		var data []byte
		var maintenance bool
		c.Node = node
		if err := rows.Scan(&c.Port, &c.ID, &c.Name, &maintenance, &data, &c.Remote, &c.Provider, &c.Operation, &c.Status, &c.Protocols, &c.Purpose); err != nil {
			return result, err
		}
		if c.Port == 0 {
			found = true
			result.Name, result.Endpoint, result.Maintenance = c.ID, c.Name, maintenance
			if len(data) > 0 {
				if err := json.Unmarshal(data, &result.Pool); err != nil {
					return result, err
				}
			}
		} else {
			result.Claims[c.Port] = append(result.Claims[c.Port], c)
		}
	}
	if err := rows.Err(); err != nil {
		return result, err
	}
	if !found {
		return result, ErrNodeNotFound
	}
	return result, nil
}

func (s *Store) PortSnapshot(ctx context.Context, node string) (PortSnapshot, error) {
	return portSnapshot(ctx, s.db, node)
}

func (s *Store) NodePortPool(ctx context.Context, node string) (pool ports.Pool, name, endpoint string, err error) {
	pool.TCP, pool.UDP = []ports.Range{}, []ports.Range{}
	var raw []byte
	err = s.db.QueryRowContext(ctx, `SELECT n.name,n.endpoint,p.data FROM panel_nodes n LEFT JOIN panel_node_port_pools p ON p.node_id=n.id WHERE n.id=?`, node).Scan(&name, &endpoint, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNodeNotFound
	}
	if err == nil && len(raw) > 0 {
		err = json.Unmarshal(raw, &pool)
	}
	return
}

func (s *Store) SetPortPool(ctx context.Context, node string, in ports.Pool) (old, result ports.Pool, name string, err error) {
	err = s.sql.Write(ctx, "SetPortPool", func(tx paneldb.Tx) error {
		snapshot, err := portSnapshot(ctx, tx, node)
		if err != nil {
			return err
		}
		old, name = snapshot.Pool, snapshot.Name
		if in.Version != old.Version {
			return ports.Conflict("节点端口池版本已变化；请刷新设置后重试")
		}
		if old.DisplayHost == in.DisplayHost && slices.Equal(old.TCP, in.TCP) && slices.Equal(old.UDP, in.UDP) {
			result = old
			return nil
		}
		before, after := old.Space(), in.Space()
		for port, claims := range snapshot.Claims {
			if before[port] == 0 {
				continue
			}
			for _, claim := range claims {
				if after[port] == 0 || (claim.Protocols&before[port])&^after[port] != 0 {
					return ports.Conflict("端口 %d 仍有占用或待核查；请先迁移或释放相关分配，再缩小范围", port)
				}
			}
		}
		in.Version++
		if err := writePortPool(ctx, tx, node, in); err != nil {
			return err
		}
		result = in
		return nil
	})
	return old, result, name, err
}

func writePortPool(ctx context.Context, tx paneldb.Tx, node string, pool ports.Pool) error {
	data, err := json.Marshal(pool)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO panel_node_port_pools(node_id,data) VALUES(?,?) ON CONFLICT(node_id) DO UPDATE SET data=excluded.data`, node, data)
	return err
}

// Docker 旧配置只保存端口、协议和实例身份；外部变化不能当作已确认的面板释放。
func (s *Store) ObserveDockerPorts(ctx context.Context, target PortTarget, bindings map[int]ports.Mask) error {
	if len(bindings) == 0 {
		return nil
	}
	return s.sql.Write(ctx, "ObserveDockerPorts", func(tx paneldb.Tx) error {
		return writeDockerPorts(ctx, tx, target, bindings, false)
	})
}

func writeDockerPorts(ctx context.Context, tx paneldb.Tx, t PortTarget, bindings map[int]ports.Mask, replace bool) error {
	if t.Provider != "process.docker" || t.Remote == "" {
		return nil
	}
	if replace {
		if _, err := tx.ExecContext(ctx, `DELETE FROM panel_docker_port_bindings WHERE node_id=? AND remote_id=?`, t.Node, t.Remote); err != nil {
			return err
		}
	}
	for port, mask := range bindings {
		_, err := tx.ExecContext(ctx, `INSERT INTO panel_docker_port_bindings(node_id,remote_id,port,instance_id,instance_name,protocols)
 SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM panel_nodes WHERE id=?)
 ON CONFLICT(node_id,remote_id,port) DO UPDATE SET instance_name=excluded.instance_name,
 instance_id=CASE WHEN excluded.instance_id='' THEN instance_id ELSE excluded.instance_id END,protocols=protocols|excluded.protocols`, t.Node, t.Remote, port, t.ID, t.Name, mask, t.Node)
		if err != nil {
			return err
		}
	}
	return nil
}

// ReserveCatalogOperation 在同一个 BEGIN IMMEDIATE 事务里读取当前池、写入原操作和新预留。
// 构造器只做内存运算，不允许 RPC 或另开数据库连接。
func (s *Store) ReserveCatalogOperation(ctx context.Context, t PortTarget, op string, version int64, newPreset string, prepare func(PortSnapshot) ([]byte, []ports.Assignment, error)) error {
	return s.reserveCatalogOperation(ctx, t, t.ID, op, version, newPreset, prepare)
}

// ReserveCatalogOperationOnBehalfOf 与 ReserveCatalogOperation 相同，但操作行归属另一实例
// （实例克隆的操作挂在源实例上，端口预占归属新实例）。newPreset 是新实例绑定的游戏预设，
// 与普通创建共用同一「本地预设必须未归档」的事务内复核。
func (s *Store) ReserveCatalogOperationOnBehalfOf(ctx context.Context, t PortTarget, ownerInstance, op, newPreset string, prepare func(PortSnapshot) ([]byte, []ports.Assignment, error)) error {
	return s.reserveCatalogOperation(ctx, t, ownerInstance, op, 0, newPreset, prepare)
}

func (s *Store) reserveCatalogOperation(ctx context.Context, t PortTarget, ownerInstance, op string, version int64, newPreset string, prepare func(PortSnapshot) ([]byte, []ports.Assignment, error)) error {
	return s.sql.Write(ctx, "ReserveCatalogOperation", func(tx paneldb.Tx) error {
		var operationExists bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instance_operations WHERE id=?)`, op).Scan(&operationExists); err != nil {
			return err
		}
		if operationExists {
			return ErrCatalogOperationExists
		}
		snapshot, err := portSnapshot(ctx, tx, t.Node)
		if err != nil {
			return err
		}
		if t.Remote != "" {
			var current bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instances WHERE id=? AND node_id=? AND provider=? AND remote_id=?
 AND json_extract(CAST(data AS TEXT),'$.Version')=? AND COALESCE(json_extract(CAST(data AS TEXT),'$.Deleting'),0)=0)
 AND NOT EXISTS(SELECT 1 FROM panel_instance_operations WHERE instance_id=? AND status NOT IN ('completed','failed'))`, t.ID, t.Node, t.Provider, t.Remote, version, t.ID).Scan(&current); err != nil {
				return err
			}
			if !current {
				return ports.Conflict("实例版本或在途操作已变化；请刷新后重试")
			}
		}
		if err := checkActiveGamePreset(ctx, tx, newPreset); err != nil {
			return err
		}
		data, desired, err := prepare(snapshot)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_instance_operations(id,node_id,instance_id,status,data) VALUES(?,?,?,'pending',?)`, op, t.Node, ownerInstance, data); err != nil {
			return err
		}
		if err := reservePortClaims(ctx, tx, t, op, desired); err != nil {
			return err
		}
		return nil
	})
}

func reservePortClaims(ctx context.Context, tx paneldb.Tx, t PortTarget, op string, desired []ports.Assignment) error {
	for _, a := range desired {
		var existing string
		var mask ports.Mask
		desiredMask := ports.ProtocolMask(a.Protocols)
		err := tx.QueryRowContext(ctx, `SELECT instance_id,protocols FROM panel_port_claims WHERE node_id=? AND port=?`, t.Node, a.Port).Scan(&existing, &mask)
		if err == nil && existing == t.ID {
			if added := desiredMask &^ mask; added != 0 {
				if _, err := tx.ExecContext(ctx, `UPDATE panel_port_claims SET pending_operation=?,pending_protocols=? WHERE node_id=? AND port=?`, op, added, t.Node, a.Port); err != nil {
					return err
				}
			}
			continue
		}
		if err == nil {
			return ports.Conflict("端口 %d 已被其他实例占用，请重新预览后重试", a.Port)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO panel_port_claims(node_id,port,instance_id,instance_name,remote_id,provider,operation_id,status,protocols,purpose) VALUES(?,?,?,?,?,?,?,?,?,?)`, t.Node, a.Port, t.ID, t.Name, t.Remote, t.Provider, op, ports.Reserved, desiredMask, a.Purpose); err != nil {
			return err
		}
	}
	return nil
}

// PublishCatalogPorts 写入确认的实例和端口终态。没有可信回执时保留原端口。
func (s *Store) PublishCatalogPorts(ctx context.Context, op string, t PortTarget, data []byte, desired []ports.Assignment, bindings map[int]ports.Mask) error {
	return s.publishCatalogPorts(ctx, op, t.ID, t, data, desired, bindings, false, nil)
}

// PublishCloneCatalogPorts 与 PublishCatalogPorts 相同，但操作行归属另一实例（克隆挂在源实例上）。
// 克隆发布在崩溃恢复时可重入：同一事务内先核实同编号且同 node/provider/remote 的实例行
// 是否已发布，已发布就保留记录与端口归属并直接提交（绝不覆写并发保存的成员、到期或端口），
// 仅等待调用方补写操作步骤确认；未发布时才执行首次插入与端口归属提交。
func (s *Store) PublishCloneCatalogPorts(ctx context.Context, op, ownerInstance string, t PortTarget, data []byte, desired []ports.Assignment, bindings map[int]ports.Mask, library *CloneSaveLibrary) error {
	return s.publishCatalogPorts(ctx, op, ownerInstance, t, data, desired, bindings, true, library)
}

func (s *Store) publishCatalogPorts(ctx context.Context, op, ownerInstance string, t PortTarget, data []byte, desired []ports.Assignment, bindings map[int]ports.Mask, keepPublished bool, library *CloneSaveLibrary) error {
	return s.sql.Write(ctx, "PublishCatalogPorts", func(tx paneldb.Tx) error {
		if keepPublished {
			var published bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM panel_instances WHERE id=? AND node_id=? AND provider=? AND remote_id=?)`, t.ID, t.Node, t.Provider, t.Remote).Scan(&published); err != nil {
				return err
			}
			if published {
				return nil
			}
		}
		if err := checkPortPublication(ctx, tx, t, desired); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO panel_instances(id,node_id,provider,remote_id,data)
 SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM panel_instance_operations WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed'))`+instanceIdentityUpsert, t.ID, t.Node, t.Provider, t.Remote, data, op, t.Node, ownerInstance)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return err
		}
		if err := library.publish(ctx, tx, ownerInstance, t.ID); err != nil {
			return err
		}
		if err := publishPortClaims(ctx, tx, op, t, desired, bindings); err != nil {
			return err
		}
		return nil
	})
}

func checkPortPublication(ctx context.Context, tx paneldb.Tx, t PortTarget, desired []ports.Assignment) error {
	if len(desired) == 0 {
		return nil
	}
	snapshot, err := portSnapshot(ctx, tx, t.Node)
	if err != nil {
		return err
	}
	for _, a := range desired {
		for _, holder := range snapshot.Claims[a.Port] {
			if !t.Owns(holder) {
				return ports.Conflict("端口 %d 发布前发现另一实例的占用，请核查，不自动更改或释放端口", a.Port)
			}
		}
	}
	return nil
}

func publishPortClaims(ctx context.Context, tx paneldb.Tx, op string, t PortTarget, desired []ports.Assignment, bindings map[int]ports.Mask) error {
	keys := []any{t.Node, t.ID}
	query := `DELETE FROM panel_port_claims WHERE node_id=? AND instance_id=?`
	if len(desired) > 0 {
		// JSON 数组避免大池超过 SQLite 绑定变量数量上限。
		ids := make([]int, 0, len(desired))
		for _, p := range desired {
			ids = append(ids, p.Port)
		}
		raw, _ := json.Marshal(ids)
		query += ` AND port NOT IN (SELECT value FROM json_each(?))`
		keys = append(keys, string(raw))
	}
	if _, err := tx.ExecContext(ctx, query, keys...); err != nil {
		return err
	}
	for _, a := range desired {
		res, err := tx.ExecContext(ctx, `UPDATE panel_port_claims SET instance_name=?,remote_id=?,operation_id=?,status='assigned',protocols=?,purpose=?,pending_operation='',pending_protocols=0
 WHERE node_id=? AND port=? AND instance_id=?`, t.Name, t.Remote, op, ports.ProtocolMask(a.Protocols), a.Purpose, t.Node, a.Port, t.ID)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return fmt.Errorf("发布端口 %d 的原预留失败：%w", a.Port, err)
		}
	}
	return writeDockerPorts(ctx, tx, t, bindings, true)
}

func (s *Store) EndCatalogPorts(ctx context.Context, id, node, instance, status string, data []byte) error {
	return s.sql.Write(ctx, "EndCatalogPorts", func(tx paneldb.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE panel_instance_operations SET status=?,data=? WHERE id=? AND node_id=? AND instance_id=? AND status NOT IN ('completed','failed')`, status, data, id, node, instance)
		if err = nodeChanged(res, err, sql.ErrNoRows); err != nil {
			return err
		}
		return endPortClaims(ctx, tx, node, instance, id, status)
	})
}

func endPortClaims(ctx context.Context, tx paneldb.Tx, node, instance, id, status string) error {
	var err error
	switch status {
	case "failed", "cancelled":
		// 预占只由原操作创建；按操作编号释放，兼容克隆等操作行归属另一实例的场景。
		if _, err := tx.ExecContext(ctx, `UPDATE panel_port_claims SET pending_operation='',pending_protocols=0 WHERE node_id=? AND pending_operation=?`, node, id); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM panel_port_claims WHERE node_id=? AND operation_id=? AND status IN ('reserved','needsReview')`, node, id)
	case "needsReview":
		_, err = tx.ExecContext(ctx, `UPDATE panel_port_claims SET status='needsReview' WHERE node_id=? AND operation_id=? AND status='reserved'`, node, id)
	}
	return err
}

// NodePortNumbers 用于可信删除后的审计，不包含非本实例的重复占用。
func (s *Store) NodePortNumbers(ctx context.Context, t PortTarget) ([]int, error) {
	snapshot, err := s.PortSnapshot(ctx, t.Node)
	if err != nil {
		return nil, err
	}
	pool := snapshot.Pool.Space()
	var result []int
	for n, claims := range snapshot.Claims {
		if slices.ContainsFunc(claims, func(c PortClaim) bool {
			return t.Owns(c) && (c.Status != "" || pool[n] != 0)
		}) {
			result = append(result, n)
		}
	}
	slices.Sort(result)
	return result, nil
}

func (t PortTarget) Owns(c PortClaim) bool {
	return t.ID != "" && t.ID == c.ID || t.Remote != "" && t.Remote == c.Remote && t.Provider == c.Provider
}

func (s PortSnapshot) Blocked(t PortTarget) map[int]bool {
	out := map[int]bool{}
	for port, claims := range s.Claims {
		for _, c := range claims {
			if c.Status == ports.NeedsReview || c.Status == ports.Reserved || !t.Owns(c) {
				out[port] = true
				break
			}
		}
	}
	return out
}

func (s PortSnapshot) Page(page, size int, online bool) ports.Page {
	out := ports.Page{Items: []ports.Row{}, Page: page, PageSize: size}
	space := s.Pool.Space()
	for n := 1; n <= ports.MaxPort; n++ {
		claims := s.Claims[n]
		if space[n] == 0 && !slices.ContainsFunc(claims, func(c PortClaim) bool { return c.Status != "" }) {
			continue
		}
		index := out.Total/size + 1
		out.Total++
		if index != page {
			continue
		}
		item := ports.Row{Port: n, PoolProtocols: space[n].Names(), Protocols: []string{}, Status: ports.Available}
		if len(claims) > 0 {
			owner := claims[0]
			for _, c := range claims {
				if c.Status != "" {
					owner = c
					break
				}
			}
			item.Status, item.InstanceID, item.OperationID, item.Purpose = owner.Status, owner.ID, owner.Operation, owner.Purpose
			if item.Status == "" {
				item.Status = ports.Assigned
				if owner.ID == "" || !online {
					item.Status = ports.NeedsReview
				}
			}
			var mask ports.Mask
			names := []string{}
			for _, c := range claims {
				mask |= c.Protocols
				if c.Name != "" && !slices.Contains(names, c.Name) {
					names = append(names, c.Name)
				}
				if !owner.Owns(c) {
					item.Status, item.InstanceID = ports.NeedsReview, ""
				} else if owner.Status != "" && c.Protocols&^owner.Protocols != 0 {
					item.Status = ports.NeedsReview
				}
			}
			item.Protocols, item.InstanceName = mask.Names(), strings.Join(names, " / ")
		}
		out.Items = append(out.Items, item)
	}
	return out
}

// InsertPortClaimForTest 仅用于测试登记一个已分配端口占用。
func (s *Store) InsertPortClaimForTest(node string, port int, instance, name, remote, provider string, protocols int) error {
	_, err := s.sql.Exec(context.Background(), "InsertPortClaimForTest", `INSERT INTO panel_port_claims(node_id,port,instance_id,instance_name,remote_id,provider,operation_id,status,protocols,purpose,pending_operation,pending_protocols)
 VALUES(?,?,?,?,?,?,'seed-op','assigned',?,'game','',0)`, node, port, instance, name, remote, provider, protocols)
	return err
}
