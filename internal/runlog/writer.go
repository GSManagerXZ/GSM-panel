package runlog

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/chinatime"
)

const (
	logPrefix = "panel-"
	logSuffix = ".log"
)

// Writer 将调用方提供的日志字节追加到对应北京时间自然日的文件。
type Writer struct {
	mu            sync.Mutex
	root          *os.Root
	file          *os.File
	name          string
	retentionDays int
	now           func() time.Time
}

var _ io.WriteCloser = (*Writer)(nil)

// Open 打开当天日志。调用者在启动后和运行期间显式调用 Prune，以分别处理写入和清理错误。
// dir 必须是面板专用日志目录；Windows 权限继承自宿主数据目录。
func Open(dir string, retentionDays int) (*Writer, error) {
	return open(dir, retentionDays, time.Now)
}

func open(dir string, retentionDays int, now func() time.Time) (*Writer, error) {
	if retentionDays < 1 {
		return nil, fmt.Errorf("打开运行日志失败：保留天数必须至少为 1，实际为 %d", retentionDays)
	}
	if dir == "" {
		return nil, fmt.Errorf("打开运行日志失败：日志目录不能为空：%w", fs.ErrInvalid)
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("解析运行日志目录失败：%w", err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("创建运行日志目录失败：%w", err)
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("检查运行日志目录失败：%w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("打开运行日志目录 %q 失败：必须是实际目录，不能是链接", dir)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("打开运行日志目录失败：%w", err)
	}
	w := &Writer{root: root, retentionDays: retentionDays, now: now}
	actual, err := root.Stat(".")
	if err != nil {
		return nil, errors.Join(fmt.Errorf("核对运行日志目录失败：%w", err), w.Close())
	}
	if !os.SameFile(info, actual) {
		return nil, errors.Join(fmt.Errorf("打开运行日志目录 %q 失败：目录已更换，可重试", dir), w.Close())
	}
	if runtime.GOOS != "windows" && actual.Mode().Perm() != 0700 {
		if err := root.Chmod(".", 0700); err != nil {
			return nil, errors.Join(fmt.Errorf("设置运行日志目录权限失败：%w", err), w.Close())
		}
	}
	if err := w.rotate(logName(now())); err != nil {
		return nil, errors.Join(err, w.Close())
	}
	return w, nil
}

func logName(t time.Time) string {
	return logPrefix + chinatime.DateOnly(t) + logSuffix
}

func openLog(root *os.Root, name string) (*os.File, error) {
	const appendFlags = os.O_WRONLY | os.O_APPEND
	info, err := root.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return root.OpenFile(name, appendFlags|os.O_CREATE|os.O_EXCL, 0600)
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("日志路径不是普通文件，不能追加")
	}
	file, err := root.OpenFile(name, appendFlags, 0600)
	if err != nil {
		return nil, err
	}
	actual, err := file.Stat()
	if err == nil && (!actual.Mode().IsRegular() || !os.SameFile(info, actual)) {
		err = errors.New("日志文件已更换，可重试")
	}
	if err == nil && runtime.GOOS != "windows" && actual.Mode().Perm() != 0600 {
		err = file.Chmod(0600)
	}
	if err != nil {
		return nil, errors.Join(err, file.Close())
	}
	return file, nil
}

func (w *Writer) rotate(name string) error {
	file, err := openLog(w.root, name)
	if err != nil {
		return fmt.Errorf("打开运行日志 %q 失败：%w", name, err)
	}
	closeErr := w.closeLog()
	w.file, w.name = file, name
	return closeErr
}

func (w *Writer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.root == nil {
		return 0, fmt.Errorf("写入运行日志失败：%w", fs.ErrClosed)
	}
	if name := logName(w.now()); name != w.name {
		if err := w.rotate(name); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	if err != nil {
		return n, fmt.Errorf("写入运行日志 %q 失败：%w", w.name, err)
	}
	return n, nil
}

// Prune 只清理已过期且名称完全匹配的普通日志文件。
func (w *Writer) Prune() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.root == nil {
		return fmt.Errorf("清理运行日志失败：%w", fs.ErrClosed)
	}
	entries, err := fs.ReadDir(w.root.FS(), ".")
	if err != nil {
		return fmt.Errorf("列出运行日志目录失败：%w", err)
	}
	today := chinatime.Day(w.now())
	var errs []error
	for _, entry := range entries {
		name := entry.Name()
		day, ok := strings.CutPrefix(name, logPrefix)
		if !ok {
			continue
		}
		day, ok = strings.CutSuffix(day, logSuffix)
		if !ok {
			continue
		}
		date, err := time.Parse(time.DateOnly, day)
		if err != nil || logName(date) != name || (today.Unix()-date.Unix())/86400 < int64(w.retentionDays) {
			continue
		}
		info, err := w.root.Lstat(name)
		if err == nil && info.Mode().IsRegular() {
			if w.name == name {
				// 进程可能整日未写入，清理前释放已过期的活跃句柄。
				if err := w.closeLog(); err != nil {
					errs = append(errs, err)
					continue
				}
			}
			if err := w.root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
				errs = append(errs, fmt.Errorf("删除过期运行日志 %q 失败：%w", name, err))
			}
		} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, fmt.Errorf("检查过期运行日志 %q 失败：%w", name, err))
		}
	}
	return errors.Join(errs...)
}

func (w *Writer) closeLog() error {
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	name := w.name
	w.file, w.name = nil, ""
	if err != nil {
		return fmt.Errorf("关闭运行日志 %q 失败：%w", name, err)
	}
	return nil
}

func (w *Writer) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.root == nil {
		return nil
	}
	logErr := w.closeLog()
	dirErr := w.root.Close()
	w.root = nil
	if dirErr != nil {
		dirErr = fmt.Errorf("关闭运行日志目录失败：%w", dirErr)
	}
	return errors.Join(logErr, dirErr)
}
