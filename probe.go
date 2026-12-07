package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
)

func probe(cfg config.Config, pid, version string) error {
	addr, err := net.ResolveTCPAddr("tcp", cfg.Listen)
	if err != nil || addr.Port == 0 {
		return fmt.Errorf("无效的面板探测地址：%s", cfg.Listen)
	}
	if addr.IP.IsUnspecified() || addr.IP == nil {
		if addr.IP != nil && addr.IP.To4() == nil {
			addr.IP = net.IPv6loopback
		} else {
			addr.IP = net.IPv4(127, 0, 0, 1)
		}
	}
	transport := &http.Transport{DisableKeepAlives: true}
	if cfg.NativeHTTPS() {
		data, err := os.ReadFile(cfg.TLSCert)
		if err != nil {
			return fmt.Errorf("读取面板探测证书失败：%w", err)
		}
		leaf, _ := pem.Decode(data)
		if leaf == nil || leaf.Type != "CERTIFICATE" {
			return fmt.Errorf("面板探测证书不是有效 PEM 证书")
		}
		// 本机探测验证配置中确切的服务器证书，不依赖浏览器所用域名或公网 CA。
		transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true, VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || !bytes.Equal(cs.PeerCertificates[0].Raw, leaf.Bytes) {
				return fmt.Errorf("实际面板证书与本机配置不一致")
			}
			return nil
		}}
	}
	client := http.Client{Transport: transport, Timeout: 750 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Get(scheme(cfg.NativeHTTPS()) + "://" + addr.String() + "/api/v1/health")
	if err != nil {
		return fmt.Errorf("面板未响应健康探测：%w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("X-GSM-Panel-Pid") != pid {
		return fmt.Errorf("无法确认健康接口属于进程 %s（HTTP %d）", pid, response.StatusCode)
	}
	var health api.HealthResponse
	if err := json.NewDecoder(io.LimitReader(response.Body, 2048)).Decode(&health); err != nil {
		return fmt.Errorf("健康响应格式错误：%w", err)
	}
	if health.Status != api.HealthResponseStatusReady || !health.Initialized || !health.WebReady || health.Version != version {
		return fmt.Errorf("未确认候选版本、管理员和前端资源均就绪")
	}
	return nil
}

func healthOwner(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil || net.ParseIP(host) == nil {
		return ""
	}
	// 状态头只在本机请求中返回；内网地址可能是受管监听实际绑定的本机地址。
	remoteIP := net.ParseIP(host)
	if remoteIP.IsLoopback() {
		return strconv.Itoa(os.Getpid())
	}
	addresses, err := net.InterfaceAddrs()
	if err == nil {
		for _, address := range addresses {
			if ipnet, ok := address.(*net.IPNet); ok && ipnet.IP.Equal(remoteIP) {
				return strconv.Itoa(os.Getpid())
			}
		}
	}
	return ""
}
