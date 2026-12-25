package store

import (
	"context"
	"time"
)

// 独立登记标识兼容旧版 Panel 的写入和回退；同 ID 重登不会复用标识。
const nodeResourcesSchema = `
CREATE TABLE IF NOT EXISTS panel_node_registrations (
 node_id TEXT PRIMARY KEY REFERENCES panel_nodes(id) ON DELETE CASCADE,
 registration TEXT NOT NULL UNIQUE
);
INSERT OR IGNORE INTO panel_node_registrations(node_id,registration) SELECT id,lower(hex(randomblob(16))) FROM panel_nodes;
CREATE TRIGGER IF NOT EXISTS panel_node_registrations_on_insert AFTER INSERT ON panel_nodes
BEGIN
 INSERT INTO panel_node_registrations(node_id,registration) VALUES(NEW.id,lower(hex(randomblob(16))));
END;
CREATE TABLE IF NOT EXISTS panel_node_resource_minutes (
 node_id TEXT NOT NULL REFERENCES panel_node_registrations(node_id) ON DELETE CASCADE,
 minute INTEGER NOT NULL CHECK(minute%60=0),
 cpu REAL, memory REAL, received TEXT, sent TEXT, disk_read TEXT, disk_written TEXT,
 PRIMARY KEY(node_id,minute)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS panel_node_resource_minutes_expiry ON panel_node_resource_minutes(minute);`

const NodeResourceHistoryLimit = 1440

type NodeResourcePoint struct {
	At                    time.Time `json:"at"`
	CPUUsagePercent       *float64  `json:"cpuUsagePercent"`
	MemoryUsagePercent    *float64  `json:"memoryUsagePercent"`
	ReceiveBytesPerSecond *string   `json:"receiveBytesPerSecond"`
	SendBytesPerSecond    *string   `json:"sendBytesPerSecond"`
	ReadBytesPerSecond    *string   `json:"readBytesPerSecond"`
	WriteBytesPerSecond   *string   `json:"writeBytesPerSecond"`
}

func NodeResourceWindow(now time.Time) (from, to time.Time) {
	to = now.UTC().Truncate(time.Minute).Add(time.Minute)
	return to.Add(-NodeResourceHistoryLimit * time.Minute), to
}

func (s *Store) SaveNodeResourceMinute(ctx context.Context, id, registration string, p NodeResourcePoint) error {
	// 不持锁等待节点：即便另一个数据库连接此刻删除并重登同 ID，旧采样也不会写入。
	_, err := s.sql.Exec(ctx, "SaveNodeResourceMinute", `INSERT INTO panel_node_resource_minutes(node_id,minute,cpu,memory,received,sent,disk_read,disk_written)
 SELECT node_id,?,?,?,?,?,?,? FROM panel_node_registrations WHERE node_id=? AND registration=?
 AND EXISTS(SELECT 1 FROM panel_nodes WHERE id=? AND maintenance=0)
 ON CONFLICT(node_id,minute) DO NOTHING`, p.At.Unix(), p.CPUUsagePercent, p.MemoryUsagePercent, p.ReceiveBytesPerSecond, p.SendBytesPerSecond, p.ReadBytesPerSecond, p.WriteBytesPerSecond, id, registration, id)
	return err
}

func (s *Store) NodeResourceMinutes(ctx context.Context, id, registration string, from, to time.Time) ([]NodeResourcePoint, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT m.minute,m.cpu,m.memory,m.received,m.sent,m.disk_read,m.disk_written
 FROM panel_node_resource_minutes m JOIN panel_node_registrations r ON m.node_id=r.node_id
 WHERE m.node_id=? AND r.registration=? AND m.minute>=? AND m.minute<? ORDER BY m.minute LIMIT ?`, id, registration, from.Unix(), to.Unix(), NodeResourceHistoryLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	points := []NodeResourcePoint{}
	for rows.Next() {
		var p NodeResourcePoint
		var at int64
		if err := rows.Scan(&at, &p.CPUUsagePercent, &p.MemoryUsagePercent, &p.ReceiveBytesPerSecond, &p.SendBytesPerSecond, &p.ReadBytesPerSecond, &p.WriteBytesPerSecond); err != nil {
			return nil, err
		}
		p.At = time.Unix(at, 0).UTC()
		points = append(points, p)
	}
	return points, rows.Err()
}

func (s *Store) PruneNodeResourceMinutes(ctx context.Context, before time.Time) error {
	_, err := s.sql.Exec(ctx, "PruneNodeResourceMinutes", `DELETE FROM panel_node_resource_minutes WHERE minute<?`, before.Unix())
	return err
}
