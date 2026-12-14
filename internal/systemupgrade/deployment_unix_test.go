//go:build !windows

package systemupgrade

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStandardDeploymentMarker(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "gsm-panel")
	marker := filepath.Join(dir, standardMarker)
	if got := readDeploymentMode(exe, ""); got != DeploymentPlugins {
		t.Fatalf("未配置、无标记的独立程序默认普通模式：%s", got)
	}
	if got := readDeploymentMode(exe, "/different-location/unsigned-plugins.lock"); got != DeploymentUnavailable {
		t.Fatalf("受管路径与实际程序目录不匹配必须拒绝：%s", got)
	}
	managed := readStandardMarker(dir, true)
	if err := os.WriteFile(marker, []byte(standardMarkerBody), 0o644); err != nil {
		t.Fatal(err)
	}
	want := DeploymentUnavailable
	if managed == DeploymentPlugins {
		want = DeploymentStandard // 仅 root 且整个临时目录链受保护时才能读到标准模式。
	}
	if got := readDeploymentMode(exe, ""); got != want {
		t.Fatalf("同目录标记：%s，期望 %s", got, want)
	}
	link := filepath.Join(dir, "another-name")
	if err := os.Link(marker, link); err != nil {
		t.Fatal(err)
	}
	if got := readStandardMarker(dir, true); got != DeploymentUnavailable {
		t.Fatalf("不可信的硬链接标记必须拒绝：%s", got)
	}
}
