package systemupgrade

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

const installedUpdater = "gsm-panel-updater.exe"

func updaterReady(dir string) bool {
	info, err := os.Lstat(filepath.Join(dir, installedUpdater))
	return err == nil && info.Mode().IsRegular()
}

func (u *Updater) Wake() error {
	command := exec.Command(filepath.Join(u.dir, installedUpdater), "--panel-package-update")
	command.Dir = u.dir
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP}
	if err := command.Start(); err != nil {
		return err
	}
	go func() { _ = command.Wait() }()
	return nil
}

func syncDir(string) error { return nil } // 文件 Sync 和 MoveFileEx WRITE_THROUGH 保证交接落盘。

func publishRequest(source, dest string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(dest)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_WRITE_THROUGH)
}
