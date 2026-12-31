package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadExternalHTTPSAndDefaults(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "panel-data")
	t.Setenv("GSM_PANEL_DATA_DIR", dataDir)
	t.Setenv("GSM_PANEL_LISTEN", "127.0.0.1:2090")
	t.Setenv("GSM_PANEL_VERSION", "0.1.2")
	t.Setenv("GSM_PANEL_TLS_CERT", "")
	t.Setenv("GSM_PANEL_TLS_KEY", "")
	t.Setenv("GSM_PANEL_EXTERNAL_HTTPS", "true")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.HTTPS() || cfg.NativeHTTPS() || cfg.Listen != "127.0.0.1:2090" || cfg.ListenNetwork != "tcp" || cfg.Version != Version {
		t.Fatalf("外部 HTTPS 配置错误：%+v", cfg)
	}
	if cfg.DatabasePath() != filepath.Join(dataDir, "panel.sqlite") {
		t.Fatalf("数据库路径错误：%s", cfg.DatabasePath())
	}
}

func TestLoadIPv4OnlyListener(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", t.TempDir())
	t.Setenv("GSM_PANEL_SETTINGS", "")
	t.Setenv("GSM_PANEL_LISTEN", "tcp4://0.0.0.0:2080")
	cfg, err := Load()
	if err != nil || cfg.ListenNetwork != "tcp4" || cfg.Listen != "0.0.0.0:2080" {
		t.Fatalf("仅 IPv4 监听配置不符：%+v %v", cfg, err)
	}
	for _, address := range []string{"tcp4://[::]:2080", "tcp4://:2080", "tcp4://0.0.0.0"} {
		t.Setenv("GSM_PANEL_LISTEN", address)
		if _, err := Load(); err == nil {
			t.Fatalf("应拒绝无效的仅 IPv4 监听地址：%q", address)
		}
	}
	t.Setenv("GSM_PANEL_LISTEN", "[::]:2080")
	cfg, err = Load()
	if err != nil || cfg.ListenNetwork != "tcp" || cfg.Listen != "[::]:2080" {
		t.Fatalf("双栈监听配置不符：%+v %v", cfg, err)
	}
}

func TestLoadLogRetentionAndTrustedProxies(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", t.TempDir())
	t.Setenv("GSM_PANEL_AUDIT_RETENTION_DAYS", "")
	t.Setenv("GSM_PANEL_LOG_RETENTION_DAYS", "")
	t.Setenv("GSM_PANEL_TRUSTED_PROXIES", "")
	cfg, err := Load()
	if err != nil || cfg.AuditRetentionDays != 7 || cfg.LogRetentionDays != 30 || len(cfg.TrustedProxies) != 0 {
		t.Fatalf("日志配置默认值错误：%+v, %v", cfg, err)
	}
	t.Setenv("GSM_PANEL_AUDIT_RETENTION_DAYS", "14")
	t.Setenv("GSM_PANEL_LOG_RETENTION_DAYS", "60")
	t.Setenv("GSM_PANEL_TRUSTED_PROXIES", "127.0.0.1, 2001:db8::/64")
	cfg, err = Load()
	if err != nil || cfg.AuditRetentionDays != 14 || cfg.LogRetentionDays != 60 || len(cfg.TrustedProxies) != 2 {
		t.Fatalf("自定义日志配置错误：%+v, %v", cfg, err)
	}
	for _, value := range []string{"proxy.example", "0.0.0.0/0", "2001:db8::/0", "127.0.0.1,"} {
		t.Setenv("GSM_PANEL_TRUSTED_PROXIES", value)
		if _, err := Load(); err == nil {
			t.Fatalf("不应接受代理配置 %q", value)
		}
	}
	t.Setenv("GSM_PANEL_TRUSTED_PROXIES", "")
	t.Setenv("GSM_PANEL_LOG_RETENTION_DAYS", "0")
	if _, err := Load(); err == nil {
		t.Fatal("不应接受 0 天保留期")
	}
}

func TestLoadNativeHTTPSUsesLocalTLS(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", filepath.Join(t.TempDir(), "panel-data"))
	t.Setenv("GSM_PANEL_TLS_CERT", "cert.pem")
	t.Setenv("GSM_PANEL_TLS_KEY", "key.pem")
	t.Setenv("GSM_PANEL_EXTERNAL_HTTPS", "false")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.HTTPS() || !cfg.NativeHTTPS() {
		t.Fatalf("本机 HTTPS 配置错误：%+v", cfg)
	}
}

func TestLoadRejectsPartialTLSAndInvalidExternalHTTPS(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", filepath.Join(t.TempDir(), "panel-data"))
	t.Setenv("GSM_PANEL_TLS_CERT", "cert.pem")
	t.Setenv("GSM_PANEL_TLS_KEY", "")
	t.Setenv("GSM_PANEL_EXTERNAL_HTTPS", "false")
	if _, err := Load(); err == nil {
		t.Fatal("只配置证书或密钥应失败")
	}

	t.Setenv("GSM_PANEL_TLS_CERT", "")
	t.Setenv("GSM_PANEL_EXTERNAL_HTTPS", "maybe")
	if _, err := Load(); err == nil {
		t.Fatal("无效的外部 HTTPS 布尔值应失败")
	}
}

func TestLoadPanelImageManagement(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", t.TempDir())
	for _, tc := range []struct {
		value string
		want  bool
	}{
		{"", false}, {"false", false}, {"true", true},
	} {
		t.Setenv("GSM_PANEL_IMAGE_MANAGED", tc.value)
		cfg, err := Load()
		if err != nil || cfg.ImageManaged != tc.want {
			t.Fatalf("镜像标志 %q：%t, %v", tc.value, cfg.ImageManaged, err)
		}
	}
	t.Setenv("GSM_PANEL_IMAGE_MANAGED", "maybe")
	if _, err := Load(); err == nil {
		t.Fatal("不应忽略格式错误的镜像管理标志")
	}
}

func TestLoadPublicOrigin(t *testing.T) {
	t.Setenv("GSM_PANEL_DATA_DIR", t.TempDir())
	t.Setenv("GSM_PANEL_SETTINGS", "")
	t.Setenv("GSM_PANEL_TLS_CERT", "")
	t.Setenv("GSM_PANEL_TLS_KEY", "")
	t.Setenv("GSM_PANEL_EXTERNAL_HTTPS", "true")
	t.Setenv("GSM_PANEL_PUBLIC_ORIGIN", " HTTPS://Panel.Example:443/ ")
	cfg, err := Load()
	if err != nil || cfg.PublicOrigin != "https://panel.example" || !cfg.HTTPS() || cfg.NativeHTTPS() {
		t.Fatalf("反代配置错误：%+v，%v", cfg, err)
	}
	path := filepath.Join(t.TempDir(), "settings.json")
	t.Setenv("GSM_PANEL_SETTINGS", path)
	for _, tc := range []struct{ json, expected string }{
		{`{"listen":"127.0.0.1:2080","externalHttps":false}`, ""},
		{`{"externalHttps":true,"publicOrigin":"https://[2001:0db8::1]:8443"}`, "https://[2001:db8::1]:8443"},
		{`{"publicOrigin":"http://192.0.2.30:80/"}`, "http://192.0.2.30"},
	} {
		if err := os.WriteFile(path, []byte(tc.json), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := Load()
		if err != nil || cfg.PublicOrigin != tc.expected {
			t.Fatalf("受管设置 %s 加载错误：%q，%v", tc.json, cfg.PublicOrigin, err)
		}
	}
}

func TestRejectInvalidPublicOrigin(t *testing.T) {
	for _, value := range []string{
		"http://panel.example", "https://panel.example/login", "https://panel.example/%2f",
		"https://panel.example/?", "https://panel.example/#", "https://user@panel.example",
		"https://*.example", "https://[example]", "https://panel.example:", "https://panel.example:65536",
		"https://one.example,https://two.example", "null",
	} {
		if _, err := normalizePublicOrigin(value, true); err == nil {
			t.Errorf("不应接受外部访问地址 %q", value)
		}
	}
}
