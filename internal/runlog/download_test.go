package runlog

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"syscall"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/chinatime"
)

func TestListAndOpenDownload(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	now := time.Date(2026, 12, 8, 1, 0, 0, 0, time.UTC)
	w, err := open(dir, 2, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	writeText(t, w, "current")
	for name, body := range map[string]string{
		"panel-2026-12-07.log": "old", "panel-2026-12-06.log": "expired",
		"panel-2026-12-09.log": "future", "panel-2026-12-5.log": "invalid", "other.log": "unrelated",
	} {
		seedFile(t, dir, name, body)
	}
	items, err := w.List(ctx)
	if err != nil || !reflect.DeepEqual(items, []LogEntry{{"2026-12-08", 7}, {"2026-12-07", 3}}) {
		t.Fatalf("日志列表 = %+v, %v", items, err)
	}
	for _, day := range []string{"2026-12-06", "2026-12-09"} {
		if _, _, err := w.OpenDownload(ctx, day); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("%s 未按保留期拒绝：%v", day, err)
		}
	}
	for _, day := range []string{"../2026-12-08", "2026-02-30", "2026-12-8"} {
		if _, _, err := w.OpenDownload(ctx, day); !errors.Is(err, fs.ErrInvalid) {
			t.Fatalf("%s 未按日期格式拒绝：%v", day, err)
		}
	}
	file, size, err := w.OpenDownload(ctx, "2026-12-08")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	writeText(t, w, " later")
	body, err := io.ReadAll(io.LimitReader(file, size))
	if err != nil || size != 7 || string(body) != "current" {
		t.Fatalf("下载快照 = %q, %d, %v", body, size, err)
	}
	if err := os.Rename(filepath.Join(dir, logName(now)), filepath.Join(dir, "moved.log")); err != nil {
		t.Fatal(err)
	}
	seedFile(t, dir, logName(now), "replacement")
	if _, _, err := w.OpenDownload(ctx, "2026-12-08"); !errors.Is(err, ErrChanged) {
		t.Fatalf("替换活跃文件未被拒绝：%v", err)
	}
}

func TestOpenDownloadRejectsReplacedDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "logs")
	w, err := Open(path, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if err := w.closeLog(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+"-old"); err != nil {
		if runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(32)) {
			t.Skipf("Windows 已阻止重命名持有根句柄的目录：%v", err)
		}
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	day := chinatime.DateOnly(time.Now())
	seedFile(t, path, "panel-"+day+".log", "replacement")
	if _, _, err := w.OpenDownload(context.Background(), day); !errors.Is(err, ErrChanged) {
		t.Fatalf("替换目录未被拒绝：%v", err)
	}
}
