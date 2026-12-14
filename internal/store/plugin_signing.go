package store

import (
	"context"
	"errors"
	"time"
)

const pluginSigningSchema = `
CREATE TABLE IF NOT EXISTS panel_plugin_signing_policy (
 id INTEGER PRIMARY KEY CHECK (id=1),
 allow_unsigned INTEGER NOT NULL CHECK (allow_unsigned IN (0,1)),
 revision INTEGER NOT NULL CHECK (revision>=0),
 trust_key_id TEXT NOT NULL DEFAULT ''
);
INSERT INTO panel_plugin_signing_policy(id,allow_unsigned,revision) VALUES (1,0,0) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS panel_node_upgrade_signatures (
 batch_id TEXT PRIMARY KEY REFERENCES panel_node_upgrade_batches(id),
 status TEXT NOT NULL CHECK (status IN ('absent','verified')),
 policy_revision INTEGER NOT NULL CHECK (policy_revision>=0)
);
`

var ErrPluginSigningPolicyChanged = errors.New("未签名插件策略已变化，请重新确认")

type PluginSigningPolicy struct {
	AllowUnsigned bool
	Revision      int64
	TrustKeyID    string
}

const pluginPolicySelect = `SELECT allow_unsigned,revision,trust_key_id FROM panel_plugin_signing_policy WHERE id=1`

func (s *Store) PluginSigningPolicy(ctx context.Context) (PluginSigningPolicy, error) {
	var p PluginSigningPolicy
	err := s.db.QueryRowContext(ctx, pluginPolicySelect).Scan(&p.AllowUnsigned, &p.Revision, &p.TrustKeyID)
	return p, err
}

// SetPluginSigningPolicy 将会话校验与版本比较放在同一个短写事务中。
func (s *Store) SetPluginSigningPolicy(ctx context.Context, userID int64, session string, allow bool, expectedRevision int64, trustKeyID string) (PluginSigningPolicy, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PluginSigningPolicy{}, false, err
	}
	defer tx.Rollback()
	var active bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
 WHERE s.token_hash=? AND s.user_id=? AND u.role='admin' AND s.revoked=0 AND s.expires_at>?
 AND NOT EXISTS (SELECT 1 FROM user_login_state WHERE user_id=u.id AND locked_password_hash IS NOT NULL))`,
		tokenHash(session), userID, time.Now().Unix()).Scan(&active)
	if err != nil {
		return PluginSigningPolicy{}, false, err
	}
	if !active {
		return PluginSigningPolicy{}, false, ErrSessionNotFound
	}
	var current PluginSigningPolicy
	if err := tx.QueryRowContext(ctx, pluginPolicySelect).Scan(&current.AllowUnsigned, &current.Revision, &current.TrustKeyID); err != nil {
		return PluginSigningPolicy{}, false, err
	}
	if allow && (len(trustKeyID) != 64 || (current.AllowUnsigned && current.TrustKeyID == trustKeyID) || current.Revision != expectedRevision) {
		return current, false, ErrPluginSigningPolicyChanged
	}
	// 即使例外尚未开启，显式关闭也作废此前签出的挑战。
	next := PluginSigningPolicy{AllowUnsigned: allow, Revision: current.Revision + 1, TrustKeyID: trustKeyID}
	if _, err := tx.ExecContext(ctx, `UPDATE panel_plugin_signing_policy SET allow_unsigned=?,revision=?,trust_key_id=? WHERE id=1`, next.AllowUnsigned, next.Revision, next.TrustKeyID); err != nil {
		return current, false, err
	}
	if err := tx.Commit(); err != nil {
		return current, false, err
	}
	return next, next.AllowUnsigned != current.AllowUnsigned || (allow && trustKeyID != current.TrustKeyID), nil
}
