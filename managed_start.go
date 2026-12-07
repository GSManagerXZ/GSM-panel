package main

import (
	"fmt"
	"os"
	"time"
)

func waitForManagedStart() error {
	path := os.Getenv("GSM_PANEL_LAUNCH_ACK")
	if path == "" {
		return nil
	}
	// 安装器先持久化进程归属，再允许监听；安装器中断时本进程不成为孤儿服务。
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil && string(data) == "ready\n" {
			return os.Remove(path)
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = os.Remove(path)
	return fmt.Errorf("未收到安装器的面板进程登记确认，未启动监听")
}
