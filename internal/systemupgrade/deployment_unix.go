//go:build !windows

package systemupgrade

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

const (
	standardMarker     = "standard-deployment.lock"
	standardMarkerBody = "offline-only-v1\n"
	managedPanelRoot   = "/opt/GSManager-panel"
)

func readDeploymentMode(exe, managedPolicyPath string) DeploymentMode {
	dir := filepath.Dir(exe)
	if !filepath.IsAbs(dir) {
		return DeploymentUnavailable
	}
	if managedPolicyPath != "" && (!filepath.IsAbs(managedPolicyPath) || filepath.Dir(managedPolicyPath) != dir) {
		return DeploymentUnavailable
	}
	return readStandardMarker(dir, managedPolicyPath != "" || dir == managedPanelRoot)
}

func readStandardMarker(dir string, managed bool) DeploymentMode {
	name := filepath.Join(dir, standardMarker)
	info, err := os.Lstat(name)
	missing := errors.Is(err, os.ErrNotExist)
	if missing && !managed {
		return withoutStandardMarker(dir)
	}
	for root := dir; ; root = filepath.Dir(root) {
		parent, err := os.Lstat(root)
		if err != nil || !parent.IsDir() || !rootProtected(parent) {
			return DeploymentUnavailable
		}
		if root == filepath.Dir(root) {
			break
		}
	}
	if missing {
		return withoutStandardMarker(dir)
	}
	if err != nil || !info.Mode().IsRegular() || !rootProtected(info) || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return DeploymentUnavailable
	}
	data, err := readBounded(name, int64(len(standardMarkerBody)))
	if err != nil || string(data) != standardMarkerBody {
		return DeploymentUnavailable
	}
	return DeploymentStandard
}

func rootProtected(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == 0 && info.Mode().Perm()&0o022 == 0
}
