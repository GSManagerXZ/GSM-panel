package environments

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
)

const maxStarKey = 4096

// Key 与任务、审计数据库分开；仅当前 Panel 服务账号和本机管理员持有。
type starKey struct {
	dir string
	mu  sync.RWMutex
}

func validStarKey(value string) bool {
	return value != "" && len(value) <= maxStarKey && strings.IndexFunc(value, unicode.IsControl) < 0
}

func (k *starKey) read() (string, error) {
	f, err := os.Open(filepath.Join(k.dir, "star-download-key"))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxStarKey+1))
	if err != nil {
		return "", err
	}
	if !validStarKey(string(raw)) {
		return "", errors.New("星辰加速 Key 本地凭据不可用，请重新保存")
	}
	return string(raw), nil
}

func (s *Service) StarConfigured() (bool, error) {
	s.key.mu.RLock()
	defer s.key.mu.RUnlock()
	info, err := os.Lstat(filepath.Join(s.key.dir, "star-download-key"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > maxStarKey {
		return false, errors.New("星辰加速 Key 本地凭据不可用，请重新保存")
	}
	return true, nil
}

func (s *Service) SetStarKey(value string) (bool, error) {
	value = strings.TrimSpace(value)
	if !validStarKey(value) {
		return false, invalid("星辰加速 Key 不能为空、含控制字符或超过 4096 字节")
	}
	k := &s.key
	k.mu.Lock()
	defer k.mu.Unlock()
	if err := privateDir(k.dir); err != nil {
		return false, err
	}
	if current, err := k.read(); err == nil && current == value {
		return false, nil
	}
	f, err := os.CreateTemp(k.dir, ".star-key-*")
	if err != nil {
		return false, err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(value)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return false, err
	}
	if err := replaceKey(f.Name(), filepath.Join(k.dir, "star-download-key")); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Service) ClearStarKey() (bool, error) {
	k := &s.key
	k.mu.Lock()
	defer k.mu.Unlock()
	err := os.Remove(filepath.Join(k.dir, "star-download-key"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, syncKeyDir(k.dir)
}
