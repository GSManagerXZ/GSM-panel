//go:build !windows

package environments

import (
	"errors"
	"os"
	"path/filepath"
)

func privateDir(path string) error {
	if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	stat, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !stat.IsDir() || stat.Mode().Perm()&0o077 != 0 {
		return errors.New("本机凭据目录不是私有目录，请核对权限")
	}
	return nil
}

func replaceKey(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	return syncKeyDir(filepath.Dir(to))
}

func syncKeyDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
