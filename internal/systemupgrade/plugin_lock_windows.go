package systemupgrade

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

func pluginDeploymentLocked(_ string) (bool, error) {
	exe, err := os.Executable()
	if err != nil {
		return false, err
	}
	dir := filepath.Dir(filepath.Clean(exe))
	if len(dir) > 6 && strings.HasPrefix(dir, `\\?\`) && dir[5] == ':' {
		dir = dir[4:]
	}
	if !filepath.IsAbs(dir) {
		return false, ErrPluginPolicyUnavailable
	}
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\GSManager\Panel\PluginPolicy`, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if errors.Is(err, registry.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer key.Close()
	value, kind, err := key.GetIntegerValue(dir)
	if errors.Is(err, registry.ErrNotExist) {
		return false, nil
	}
	if err != nil || value != 1 || kind != registry.DWORD {
		return false, ErrPluginPolicyUnavailable
	}
	return true, nil
}
