package server

import (
	"context"
	"errors"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/gin-gonic/gin"
)

type mcpPrincipalContextKey struct{}

// WithMCPPrincipal 为一次进程内 REST 调用标记已核实的 API Key 用户。
func WithMCPPrincipal(ctx context.Context, user store.User) context.Context {
	return context.WithValue(ctx, mcpPrincipalContextKey{}, user)
}

func mcpPrincipal(ctx context.Context) (store.User, bool) {
	user, ok := ctx.Value(mcpPrincipalContextKey{}).(store.User)
	return user, ok
}

func (s *Server) recheckActor(c *gin.Context, actor store.User) func() error {
	_, fromMCP := mcpPrincipal(c.Request.Context())
	authorization := c.GetHeader("Authorization")
	token, _ := c.Cookie(sessionCookie)
	return func() error {
		var user store.User
		var err error
		if fromMCP {
			user, err = AuthenticateAPIKeyHeader(authorization, s.Store)
			if errors.Is(err, store.ErrKeyNotFound) {
				return store.ErrSessionNotFound
			}
		} else {
			user, err = s.Store.Session(token)
		}
		if err != nil {
			return err
		}
		if user.ID != actor.ID || user.Role != actor.Role {
			return store.ErrSessionNotFound
		}
		return nil
	}
}
