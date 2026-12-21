package nodes

import (
	"context"
	"sync"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type fileAccessKey struct{}

type fileAccess struct {
	mu     sync.Mutex
	owner  *Service
	node   store.Node
	client *agentclient.Client
	bootID string
}

// WithFileAccess 仅供同一次文件操作使用；各步仍检查当前登记和维护状态。
// Dial 不允许 Client 换 TCP 连接，断线后本次操作不得改派到新连接。
func WithFileAccess(ctx context.Context) (context.Context, func() error) {
	a := &fileAccess{}
	return context.WithValue(ctx, fileAccessKey{}, a), func() error {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.owner == nil {
			return ctx.Err()
		}
		_, _, err := a.lookup(ctx, a.owner, a.node.ID)
		return err
	}
}

// 调用方持有本次文件操作的锁；节点锁只保护登记检查和连接快照，不覆盖业务 RPC。
func (a *fileAccess) lookup(ctx context.Context, s *Service, id string) (store.Node, *agentclient.Client, error) {
	if a.owner != nil && (a.owner != s || a.node.ID != id) {
		return store.Node{}, nil, ErrIdentity
	}
	defer s.lock(id)()
	if err := ctx.Err(); err != nil {
		return store.Node{}, nil, err
	}
	n, err := s.db.Node(ctx, id)
	if err != nil {
		return store.Node{}, nil, err
	}
	if n.Maintenance {
		return store.Node{}, nil, store.ErrNodeMaintenance
	}
	c := s.state(id)
	if a.owner == nil {
		if err := s.refresh(ctx, n, c, false); err != nil {
			return store.Node{}, nil, err
		}
		a.owner, a.node, a.client, a.bootID = s, n, c.client, c.info.GetBootId()
	} else if c.client != a.client || c.info.GetBootId() != a.bootID || n.Registration != a.node.Registration ||
		n.Endpoint != a.node.Endpoint || n.Token != a.node.Token || n.Fingerprint != a.node.Fingerprint {
		return store.Node{}, nil, ErrIdentity
	}
	return n, a.client, nil
}
