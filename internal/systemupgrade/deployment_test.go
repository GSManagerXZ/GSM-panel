package systemupgrade

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStandardDeploymentPendingFailsClosed(t *testing.T) {
	dir := t.TempDir()
	if got := withoutStandardMarker(dir); got != DeploymentPlugins {
		t.Fatalf("没有切换意图的普通安装应可使用在线更新：%s", got)
	}
	// 异常文件也不能被误认成“没有切换意图”。
	if err := os.WriteFile(filepath.Join(dir, "standard-deployment.pending"), []byte("中断的写入"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := withoutStandardMarker(dir); got != DeploymentUnavailable {
		t.Fatalf("切换未确认完成前必须阻止产品在线写入：%s", got)
	}
}
