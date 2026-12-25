package store

import (
	"context"
	"errors"
	"net/netip"
	"net/url"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/paneldb"
)

var ErrInvalidPanelDownloadLimit = errors.New("面板下载限速须为 0 到 2147483647 的整数（KiB/s），请修改后重试")

func (n Node) FileProxyEnabled() bool {
	if n.fileProxyOverride.Valid {
		return n.fileProxyOverride.Bool
	}
	u, err := url.Parse(n.Endpoint)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		return ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()
	}
	// 只按登记地址作默认选择，不因 DNS、访问者网络或单/多节点模式改变策略。
	return host != "" && (!strings.ContainsAny(host, ".:") || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".lan") || strings.HasSuffix(host, ".home.arpa"))
}

func (s *Store) SetNodeFileTransferSettings(ctx context.Context, id string, enabled bool, limit int64) (name string, changed bool, err error) {
	if limit < 0 || limit > MaxUserFileDownloadLimitKiBps {
		return "", false, ErrInvalidPanelDownloadLimit
	}
	updated := false
	err = s.sql.Write(ctx, "SetNodeFileTransferSettings", func(tx paneldb.Tx) error {
		n, err := scanNode(tx.QueryRowContext(ctx, `SELECT `+nodeFields+` FROM panel_nodes WHERE id=?`, id))
		if err != nil {
			return err
		}
		name = n.Name
		if n.fileProxyOverride.Valid && n.fileProxyOverride.Bool == enabled && n.PanelDownloadLimitKiBps == limit {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO panel_node_file_transfer(node_id,proxy_enabled,panel_download_limit_kibps) VALUES(?,?,?)
 ON CONFLICT(node_id) DO UPDATE SET proxy_enabled=excluded.proxy_enabled,panel_download_limit_kibps=excluded.panel_download_limit_kibps`, id, enabled, limit); err != nil {
			return err
		}
		updated = true
		return nil
	})
	if err != nil {
		return "", false, err
	}
	return name, updated, nil
}
