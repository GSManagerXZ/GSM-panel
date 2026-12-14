//go:build !windows

package systemupgrade

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPluginDeploymentMarkerRejectsInvalidManagedState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "unsigned-plugins.lock")
	if locked, err := pluginDeploymentLocked(path); locked || err != nil {
		t.Fatal(locked, err)
	}
	if err := os.WriteFile(path, []byte("locked-v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if locked, err := pluginDeploymentLocked(path); !locked || err != nil {
		t.Fatal(locked, err)
	}
	if err := os.WriteFile(path, []byte("bad\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if locked, err := pluginDeploymentLocked(path); locked || err == nil {
		t.Fatal("配置无效不能按未锁定放行", locked, err)
	}
	if locked, err := pluginDeploymentLocked(filepath.Join(filepath.Dir(path), "missing", "unsigned-plugins.lock")); locked || err == nil {
		t.Fatal("受管路径不可用不能按未锁定放行", locked, err)
	}
}
