package runlog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/chinatime"
)

var ErrChanged = errors.New("运行日志或专用目录已更换，请检查后重试")

type LogEntry struct {
	Date string
	Size int64
}

func parseDate(day string) (time.Time, error) {
	date, err := time.Parse(time.DateOnly, day)
	if err != nil || date.Format(time.DateOnly) != day {
		return time.Time{}, fs.ErrInvalid
	}
	return date, nil
}

func (w *Writer) retained(date, today time.Time) bool {
	return !date.After(today) && !date.Before(today.AddDate(0, 0, 1-w.retentionDays))
}

func (w *Writer) checkDirectory() error {
	if w.root == nil {
		return fs.ErrClosed
	}
	current, err := os.Lstat(w.root.Name())
	if errors.Is(err, fs.ErrNotExist) {
		return ErrChanged
	}
	if err != nil {
		return err
	}
	actual, err := w.root.Stat(".")
	if err != nil {
		return err
	}
	if !current.IsDir() || isReparsePoint(current) || !os.SameFile(current, actual) {
		return ErrChanged
	}
	return nil
}

func (w *Writer) List(ctx context.Context) ([]LogEntry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.checkDirectory(); err != nil {
		return nil, err
	}
	dir, err := w.root.Open(".")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	today := chinatime.Day(w.now())
	items := make([]LogEntry, 0)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		entries, err := dir.ReadDir(128)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			name := entry.Name()
			day, prefix := strings.CutPrefix(name, logPrefix)
			day, suffix := strings.CutSuffix(day, logSuffix)
			date, err := parseDate(day)
			if !prefix || !suffix || err != nil || !w.retained(date, today) {
				continue
			}
			info, err := w.root.Lstat(name)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, err
			}
			if info.Mode().IsRegular() && !isReparsePoint(info) {
				items = append(items, LogEntry{Date: day, Size: info.Size()})
			}
		}
	}
	if err := w.checkDirectory(); err != nil {
		return nil, err
	}
	slices.SortFunc(items, func(a, b LogEntry) int { return strings.Compare(b.Date, a.Date) })
	return items, nil
}

// OpenDownload 核对打开的句柄并固定长度，调用方关闭句柄且只读返回的字节数。
func (w *Writer) OpenDownload(ctx context.Context, day string) (*os.File, int64, error) {
	date, err := parseDate(day)
	if err != nil {
		return nil, 0, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if err := w.checkDirectory(); err != nil {
		return nil, 0, err
	}
	if !w.retained(date, chinatime.Day(w.now())) {
		return nil, 0, fs.ErrNotExist
	}
	name := logName(date)
	info, err := w.root.Lstat(name)
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() || isReparsePoint(info) {
		return nil, 0, ErrChanged
	}
	dir, err := w.root.Open(".")
	if err != nil {
		return nil, 0, err
	}
	defer dir.Close()
	file, err := openWithoutLinks(dir, name)
	if err != nil {
		return nil, 0, fmt.Errorf("%w：%w", ErrChanged, err)
	}
	actual, err := file.Stat()
	if err == nil && (!actual.Mode().IsRegular() || isReparsePoint(actual) || !os.SameFile(info, actual)) {
		err = ErrChanged
	}
	if err == nil && w.name == name {
		active, statErr := w.file.Stat()
		if statErr != nil || !os.SameFile(active, actual) {
			err = ErrChanged
		}
	}
	if err == nil {
		current, statErr := w.root.Lstat(name)
		if statErr != nil || isReparsePoint(current) || !os.SameFile(current, actual) {
			err = ErrChanged
		}
	}
	if err == nil {
		err = w.checkDirectory()
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		file.Close()
		return nil, 0, err
	}
	return file, actual.Size(), nil
}
