package systemupgrade

import (
	"os"

	"golang.org/x/sys/unix"
)

func updaterReady(string) bool { return true }

func (*Updater) Wake() error { return nil } // 本机 systemd 监视原子发布的请求。

func syncDir(name string) error {
	f, err := os.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func publishRequest(source, dest string) error {
	return unix.Renameat2(unix.AT_FDCWD, source, unix.AT_FDCWD, dest, unix.RENAME_NOREPLACE)
}
