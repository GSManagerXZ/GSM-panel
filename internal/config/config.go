package config

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Version 是当前二进制的发行版本，不受运行环境覆盖。
var Version = "1.0.2"

type Config struct {
	Listen             string
	ListenNetwork      string
	DataDir            string
	Version            string
	TLSCert            string
	TLSKey             string
	ExternalHTTPS      bool
	ImageManaged       bool
	PublicOrigin       string
	TrustedProxies     []string
	AuditRetentionDays int
	LogRetentionDays   int
}

type Network struct {
	Listen        string `json:"listen"`
	TLSCert       string `json:"tlsCert"`
	TLSKey        string `json:"tlsKey"`
	ExternalHTTPS bool   `json:"externalHttps"`
	PublicOrigin  string `json:"publicOrigin"`
}

func Load() (Config, error) {
	dataDir := os.Getenv("GSM_PANEL_DATA_DIR")
	if dataDir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return Config{}, fmt.Errorf("确定面板数据目录失败：%w", err)
		}
		dataDir = filepath.Join(base, "GSManager", "panel")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return Config{}, fmt.Errorf("创建面板数据目录失败：%w", err)
	}
	listen := os.Getenv("GSM_PANEL_LISTEN")
	cert := os.Getenv("GSM_PANEL_TLS_CERT")
	key := os.Getenv("GSM_PANEL_TLS_KEY")
	publicOrigin := os.Getenv("GSM_PANEL_PUBLIC_ORIGIN")
	externalHTTPS := false
	if settings := os.Getenv("GSM_PANEL_SETTINGS"); settings != "" {
		network, err := readNetwork(settings)
		if err != nil {
			return Config{}, fmt.Errorf("读取受管面板配置失败：%w", err)
		}
		listen, cert, key = network.Listen, network.TLSCert, network.TLSKey
		externalHTTPS, publicOrigin = network.ExternalHTTPS, network.PublicOrigin
	} else if value := os.Getenv("GSM_PANEL_EXTERNAL_HTTPS"); value != "" {
		var err error
		externalHTTPS, err = strconv.ParseBool(value)
		if err != nil {
			return Config{}, fmt.Errorf("GSM_PANEL_EXTERNAL_HTTPS 必须是 true 或 false：%w", err)
		}
	}
	if listen == "" {
		listen = "127.0.0.1:2080"
	}
	listenNetwork := "tcp"
	if address, onlyIPv4 := strings.CutPrefix(listen, "tcp4://"); onlyIPv4 {
		host, port, err := net.SplitHostPort(address)
		ip, ipErr := netip.ParseAddr(host)
		if err != nil || ipErr != nil || !ip.Is4() || port == "" {
			return Config{}, fmt.Errorf("IPv4 监听地址无效，请使用 tcp4://IPv4地址:端口")
		}
		listen, listenNetwork = address, "tcp4"
	}
	if (cert == "") != (key == "") {
		return Config{}, fmt.Errorf("HTTPS 配置不完整：GSM_PANEL_TLS_CERT 和 GSM_PANEL_TLS_KEY 必须同时设置")
	}
	publicOrigin, err := normalizePublicOrigin(publicOrigin, externalHTTPS || cert != "")
	if err != nil {
		return Config{}, err
	}
	auditDays, err := retentionDays("GSM_PANEL_AUDIT_RETENTION_DAYS", 7)
	if err != nil {
		return Config{}, err
	}
	logDays, err := retentionDays("GSM_PANEL_LOG_RETENTION_DAYS", 30)
	if err != nil {
		return Config{}, err
	}
	var imageManaged bool
	if value := os.Getenv("GSM_PANEL_IMAGE_MANAGED"); value != "" {
		imageManaged, err = strconv.ParseBool(value)
		if err != nil {
			return Config{}, fmt.Errorf("GSM_PANEL_IMAGE_MANAGED 必须是 true 或 false：%w", err)
		}
	}
	var proxies []string
	if value := strings.TrimSpace(os.Getenv("GSM_PANEL_TRUSTED_PROXIES")); value != "" {
		for _, item := range strings.Split(value, ",") {
			item = strings.TrimSpace(item)
			if net.ParseIP(item) == nil {
				_, network, err := net.ParseCIDR(item)
				if err != nil {
					return Config{}, fmt.Errorf("GSM_PANEL_TRUSTED_PROXIES 必须是逗号分隔的代理 IP 或网段")
				}
				if size, _ := network.Mask.Size(); size == 0 {
					return Config{}, fmt.Errorf("GSM_PANEL_TRUSTED_PROXIES 不能信任整个地址空间")
				}
			}
			proxies = append(proxies, item)
		}
	}
	return Config{Listen: listen, ListenNetwork: listenNetwork, DataDir: dataDir, Version: Version, TLSCert: cert, TLSKey: key,
		ExternalHTTPS: externalHTTPS, ImageManaged: imageManaged, PublicOrigin: publicOrigin, TrustedProxies: proxies, AuditRetentionDays: auditDays, LogRetentionDays: logDays}, nil
}

var originHostname = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$`)

func normalizePublicOrigin(value string, https bool) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", nil
	}
	u, err := url.Parse(value)
	invalid := fmt.Errorf("面板外部访问地址无效，请填写完整 HTTP 或 HTTPS 地址，例如 https://panel.example.com，可带端口")
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		u.Host == "" || strings.HasSuffix(u.Host, ":") || (u.Path != "" && u.Path != "/") ||
		u.RawPath != "" || strings.ContainsAny(value, "?#") {
		return "", invalid
	}
	host := strings.ToLower(u.Hostname())
	if strings.HasPrefix(u.Host, "[") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return "", invalid
		}
		host = "[" + ip.String() + "]"
	} else if len(host) > 254 || !originHostname.MatchString(host) {
		return "", invalid
	}
	if p := u.Port(); p != "" {
		port, err := strconv.ParseUint(p, 10, 16)
		if err != nil || port == 0 {
			return "", invalid
		}
		if !(u.Scheme == "http" && port == 80 || u.Scheme == "https" && port == 443) {
			host += ":" + strconv.FormatUint(port, 10)
		}
	}
	if (u.Scheme == "https") != https {
		return "", fmt.Errorf("面板外部访问地址的协议与面板传输模式不一致，请核对浏览器地址；代理对外 HTTPS、回源 HTTP 时请选择反向代理 HTTPS")
	}
	return u.Scheme + "://" + host, nil
}

func retentionDays(key string, fallback int) (int, error) {
	value := os.Getenv(key)
	if value == "" {
		return fallback, nil
	}
	days, err := strconv.Atoi(value)
	if err != nil || days < 1 || days > 3650 {
		return 0, fmt.Errorf("%s 必须是 1 到 3650 之间的整数天数", key)
	}
	return days, nil
}

func readNetwork(path string) (Network, error) {
	file, err := os.Open(path)
	if err != nil {
		return Network{}, err
	}
	defer file.Close()
	const maxSettings = 16 * 1024
	data, err := io.ReadAll(io.LimitReader(file, maxSettings+1))
	if err != nil {
		return Network{}, err
	}
	if len(data) > maxSettings {
		return Network{}, fmt.Errorf("网络配置超过 %d 字节", maxSettings)
	}
	var network Network
	if err := json.Unmarshal(data, &network); err != nil {
		return Network{}, err
	}
	return network, nil
}

func (c Config) NativeHTTPS() bool { return c.TLSCert != "" && c.TLSKey != "" }

func (c Config) HTTPS() bool { return c.ExternalHTTPS || c.NativeHTTPS() }

func (c Config) DatabasePath() string { return filepath.Join(c.DataDir, "panel.sqlite") }
