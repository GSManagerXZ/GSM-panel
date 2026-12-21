package store

import (
	"context"
	"database/sql"
	"errors"
)

const assistantSchema = `
CREATE TABLE IF NOT EXISTS assistant_settings (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 protocol TEXT NOT NULL,
 request_url TEXT NOT NULL,
 model TEXT NOT NULL,
 provider_secret BLOB NOT NULL,
 mcp_key_id TEXT NOT NULL REFERENCES api_keys(id),
 mcp_secret BLOB NOT NULL,
 generation INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_history (
 id TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 updated_at_ns INTEGER NOT NULL,
 title BLOB NOT NULL,
 entries BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS assistant_history_recent ON assistant_history(user_id,updated_at_ns DESC,id DESC);
`

const AssistantKeyName = "内置 AI 助手（仅面板内部）"

var ErrAssistantProviderKey = errors.New("首次保存或更改协议、请求地址时，请重新填写模型密钥")

// 和浏览器可签发的 Key 分域，即使回退到不认识助手类型的版本也不能作为公共 Bearer 使用。
func assistantKeyHash(key string) []byte { return tokenHash("assistant-mcp\x00" + key) }

type AssistantSettings struct {
	Protocol, RequestURL, Model string
	ProviderSecret, MCPSecret   []byte
	MCPKeyID                    string
	Generation                  int64
	MCPReady                    bool
}

type assistantQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readAssistantSettings(ctx context.Context, q assistantQueryer, userID int64) (AssistantSettings, error) {
	var v AssistantSettings
	err := q.QueryRowContext(ctx, `SELECT a.protocol,a.request_url,a.model,a.provider_secret,a.mcp_key_id,a.mcp_secret,a.generation,k.revoked=0
FROM assistant_settings a JOIN api_keys k ON k.id=a.mcp_key_id WHERE a.user_id=?`, userID).
		Scan(&v.Protocol, &v.RequestURL, &v.Model, &v.ProviderSecret, &v.MCPKeyID, &v.MCPSecret, &v.Generation, &v.MCPReady)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return v, err
}

func (s *Store) AssistantSettings(ctx context.Context, userID int64) (AssistantSettings, error) {
	return readAssistantSettings(ctx, s.db, userID)
}

// SaveAssistantSettings 原子更新配置及其专用 Key；不在事务内等待网络。
func (s *Store) SaveAssistantSettings(ctx context.Context, userID int64, sessionID string, in AssistantSettings, sealMCP func(string) []byte, canOpenMCP func([]byte) bool) (AssistantSettings, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return AssistantSettings{}, false, err
	}
	defer tx.Rollback()
	var active bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sessions ss LEFT JOIN user_login_state st ON st.user_id=ss.user_id
WHERE ss.id=? AND ss.user_id=? AND ss.revoked=0 AND ss.expires_at>unixepoch() AND st.locked_password_hash IS NULL)`, sessionID, userID).Scan(&active)
	if err != nil {
		return AssistantSettings{}, false, err
	}
	if !active {
		return AssistantSettings{}, false, ErrSessionNotFound
	}
	current, err := readAssistantSettings(ctx, tx, userID)
	if err != nil {
		return AssistantSettings{}, false, err
	}
	if len(in.ProviderSecret) == 0 {
		if current.Protocol != in.Protocol || current.RequestURL != in.RequestURL || len(current.ProviderSecret) == 0 {
			return AssistantSettings{}, false, ErrAssistantProviderKey
		}
		in.ProviderSecret = current.ProviderSecret
	}
	in.MCPKeyID, in.MCPSecret = current.MCPKeyID, current.MCPSecret
	issued := !current.MCPReady || !canOpenMCP(in.MCPSecret)
	if issued {
		if current.MCPReady {
			if _, err := tx.ExecContext(ctx, `UPDATE api_keys SET revoked=1 WHERE id=? AND user_id=?`, current.MCPKeyID, userID); err != nil {
				return AssistantSettings{}, false, err
			}
		}
		id, err := randomToken(12)
		if err != nil {
			return AssistantSettings{}, false, err
		}
		secret, err := randomToken(32)
		if err != nil {
			return AssistantSettings{}, false, err
		}
		in.MCPKeyID, in.MCPSecret = "assistant:"+id, sealMCP(secret)
		if _, err := tx.ExecContext(ctx, `INSERT INTO api_keys(id,user_id,name,key_hash,created_at) VALUES(?,?,?,?,unixepoch())`,
			in.MCPKeyID, userID, AssistantKeyName, assistantKeyHash(secret)); err != nil {
			return AssistantSettings{}, false, err
		}
	}
	in.Generation, in.MCPReady = current.Generation+1, true
	_, err = tx.ExecContext(ctx, `INSERT INTO assistant_settings(user_id,protocol,request_url,model,provider_secret,mcp_key_id,mcp_secret,generation)
VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET protocol=excluded.protocol,request_url=excluded.request_url,model=excluded.model,
provider_secret=excluded.provider_secret,mcp_key_id=excluded.mcp_key_id,mcp_secret=excluded.mcp_secret,generation=excluded.generation`,
		userID, in.Protocol, in.RequestURL, in.Model, in.ProviderSecret, in.MCPKeyID, in.MCPSecret, in.Generation)
	if err != nil {
		return AssistantSettings{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return AssistantSettings{}, false, err
	}
	return in, issued, nil
}

// AssistantMCPUser 只由私有进程内 MCP 通道调用，凭据本身不能作为公共 Bearer 使用。
func (s *Store) AssistantMCPUser(ctx context.Context, key string, owner int64, sessionID string, generation int64) (User, error) {
	var u User
	err := s.db.QueryRowContext(ctx, `SELECT u.id,u.username,u.role FROM assistant_settings a
JOIN api_keys k ON k.id=a.mcp_key_id AND k.user_id=a.user_id
JOIN users u ON u.id=a.user_id JOIN sessions ss ON ss.user_id=u.id
LEFT JOIN user_login_state st ON st.user_id=u.id
WHERE a.user_id=? AND a.generation=? AND ss.id=? AND ss.revoked=0 AND ss.expires_at>unixepoch()
AND k.key_hash=? AND k.revoked=0 AND st.locked_password_hash IS NULL`, owner, generation, sessionID, assistantKeyHash(key)).Scan(&u.ID, &u.Username, &u.Role)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrKeyNotFound
	}
	return u, err
}
