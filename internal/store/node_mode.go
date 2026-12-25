package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

const (
	SingleNode = "single"
	MultiNode  = "multi"
)

var (
	ErrInvalidNodeMode = errors.New("节点模式必须为单节点或多节点")
	ErrSingleNodeCount = errors.New("仅登记一个节点时可切换到单节点；请刷新节点列表后重试")
)

type PanelNodeMode struct {
	Mode         string `json:"mode"`
	NodeCount    int    `json:"nodeCount"`
	SingleNodeID string `json:"singleNodeId,omitempty"`
	LocalNodeID  string `json:"localNodeId,omitempty"`
}

func (s *Store) PanelNodeMode(ctx context.Context) (PanelNodeMode, error) {
	mode, _, err := readPanelNodeMode(ctx, s.db)
	return mode, err
}

func readPanelNodeMode(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}) (mode PanelNodeMode, pinnedMulti bool, err error) {
	var nodeID string
	err = q.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(MIN(id),''),
 COALESCE((SELECT multi FROM panel_node_mode WHERE id=1),0),
 COALESCE((SELECT local_node_id FROM panel_node_mode WHERE id=1),'') FROM panel_nodes`).
		Scan(&mode.NodeCount, &nodeID, &pinnedMulti, &mode.LocalNodeID)
	if err != nil {
		return
	}
	mode.Mode = MultiNode
	if mode.NodeCount == 1 && !pinnedMulti {
		mode.Mode, mode.SingleNodeID = SingleNode, nodeID
	}
	return
}

func (s *Store) SetPanelNodeMode(ctx context.Context, requested string) (PanelNodeMode, bool, error) {
	if requested != SingleNode && requested != MultiNode {
		return PanelNodeMode{}, false, ErrInvalidNodeMode
	}
	var mode PanelNodeMode
	changed := false
	err := s.sql.Write(ctx, "SetPanelNodeMode", func(tx paneldb.Tx) error {
		m, pinnedMulti, err := readPanelNodeMode(ctx, tx)
		if err != nil {
			return err
		}
		if requested == SingleNode && m.NodeCount != 1 {
			return ErrSingleNodeCount
		}
		pin := requested == MultiNode
		if pin == pinnedMulti {
			mode = m
			return nil
		}
		if _, err := tx.ExecContext(ctx, `UPDATE panel_node_mode SET multi=? WHERE id=1`, pin); err != nil {
			return err
		}
		m, _, err = readPanelNodeMode(ctx, tx)
		if err != nil {
			return err
		}
		mode, changed = m, true
		return nil
	})
	if err != nil {
		return PanelNodeMode{}, false, err
	}
	return mode, changed, nil
}
