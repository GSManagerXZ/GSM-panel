package config

import (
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
	if !cfg.HTTPS() || cfg.NativeHTTPS() || cfg.Listen != "127.0.0.1:2090" || cfg.Version != Version {
		t.Fatalf("外部 HTTPS 配置错误：%+v", cfg)
	}
	if cfg.DatabasePath() != filepath.Join(dataDir, "panel.sqlite") {
		t.Fatalf("数据库路径错误：%s", cfg.DatabasePath())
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
