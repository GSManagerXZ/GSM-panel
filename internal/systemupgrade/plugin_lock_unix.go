//go:build !windows

package systemupgrade

import (
	"errors"
	"os"
	"path/filepath"
)

func pluginDeploymentLocked(path string) (bool, error) {
	if path == "" {
		return false, nil
	}
	if !filepath.IsAbs(path) {
		return false, ErrPluginPolicyUnavailable
	}
	parent, err := os.Lstat(filepath.Dir(path))
	if err != nil || !parent.IsDir() || parent.Mode().Perm()&0o022 != 0 {
		return false, ErrPluginPolicyUnavailable
	}
	data, err := readBounded(path, int64(len("locked-v1\n")))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || string(data) != "locked-v1\n" {
		return false, ErrPluginPolicyUnavailable
	}
	return true, nil
}
