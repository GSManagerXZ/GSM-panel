package systemupgrade

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func readDeploymentMode(exe, _ string) DeploymentMode {
	// 安装器按规范化目录登记；联接点和短路径不能另作一个普通安装。
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return DeploymentUnavailable
	}
	dir := filepath.Dir(resolved)
	if len(dir) > 6 && strings.HasPrefix(dir, `\\?\`) && dir[5] == ':' {
		dir = dir[4:]
	}
	if !filepath.IsAbs(dir) {
		return DeploymentUnavailable
	}
	path, err := windows.UTF16PtrFromString(`SOFTWARE\GSManager\Panel\StandardDeployment`)
	if err != nil {
		return DeploymentUnavailable
	}
	const openLink = 8 // REG_OPTION_OPEN_LINK：不跟随注册表链接。
	var handle windows.Handle
	err = windows.RegOpenKeyEx(windows.HKEY_LOCAL_MACHINE, path, openLink, windows.KEY_READ|registry.WOW64_64KEY, &handle)
	if errors.Is(err, registry.ErrNotExist) {
		return withoutStandardMarker(dir)
	}
	if err != nil {
		return DeploymentUnavailable
	}
	key := registry.Key(handle)
	defer key.Close()
	sd, err := windows.GetSecurityInfo(handle, windows.SE_REGISTRY_KEY, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || !protectedDeploymentKey(sd.String()) {
		return DeploymentUnavailable
	}
	value, kind, err := key.GetIntegerValue(dir)
	if errors.Is(err, registry.ErrNotExist) {
		return withoutStandardMarker(dir)
	}
	if err != nil || kind != registry.DWORD || value != 1 {
		return DeploymentUnavailable
	}
	return DeploymentStandard
}

func protectedDeploymentKey(sddl string) bool {
	dacl, ok := strings.CutPrefix(sddl, "O:BAD:")
	control, aces, found := strings.Cut(dacl, "(")
	if !ok || !found || !strings.HasPrefix(control, "P") {
		return false
	}
	grants := strings.Split(aces, "(")
	slices.Sort(grants)
	return slices.Equal(grants, []string{"A;;KA;;;BA)", "A;;KA;;;SY)", "A;;KR;;;BU)"})
}
