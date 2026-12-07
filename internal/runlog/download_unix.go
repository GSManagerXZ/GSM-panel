//go:build unix

package runlog

import (
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

func isReparsePoint(os.FileInfo) bool { return false }

func openWithoutLinks(dir *os.File, name string) (*os.File, error) {
	// NONBLOCK 防止常规文件在检查后被换成 FIFO 而阻塞写日志的锁。
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	runtime.KeepAlive(dir)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}
