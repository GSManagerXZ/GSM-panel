package runlog

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func seedFile(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

func checkBody(t *testing.T, dir, name, want string) {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil || string(body) != want {
		t.Fatalf("%s 内容 = %q，错误 = %v；期望 %q", name, body, err, want)
	}
}

func writeText(t *testing.T, w *Writer, body string) {
	t.Helper()
	if n, err := io.WriteString(w, body); err != nil || n != len(body) {
		t.Fatalf("写入 = %d, %v；期望 %d 字节", n, err, len(body))
	}
}

func TestWriteChinaDateAndAppend(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	// 北京时间 2026-12-08 23:59:59（UTC 仍是 12-08 15:59:59）：一秒后按北京时间进入 12-09。
	now := time.Date(2026, 12, 8, 23, 59, 59, 0, time.FixedZone("UTC+8", 8*60*60))
	clock := func() time.Time { return now }
	oldName, newName := "panel-2026-12-08.log", "panel-2026-12-09.log"
	w, err := open(dir, 2, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	checkBody(t, dir, oldName, "")
	if runtime.GOOS != "windows" {
		for path, mode := range map[string]fs.FileMode{dir: 0700, filepath.Join(dir, oldName): 0600} {
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if got := info.Mode().Perm(); got != mode {
				t.Fatalf("%s 权限 = %o；期望 %o", path, got, mode)
			}
		}
	}
	writeText(t, w, "{\"day\":7}\n")
	now = now.Add(time.Second)
	seedFile(t, dir, newName, "{\"preexisting\":true}\n")
	writeText(t, w, "{\"day\":8}\n")
	checkBody(t, dir, oldName, "{\"day\":7}\n")
	checkBody(t, dir, newName, "{\"preexisting\":true}\n{\"day\":8}\n")
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if n, err := w.Write([]byte("closed")); n != 0 || !errors.Is(err, fs.ErrClosed) {
		t.Fatalf("关闭后写入 = %d, %v", n, err)
	}
	if err := w.Prune(); !errors.Is(err, fs.ErrClosed) {
		t.Fatalf("关闭后清理 = %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestPruneAtStartupAndAfterIdle(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	expired, boundary, current := "panel-2026-12-30.log", "panel-2026-12-31.log", "panel-2027-01-01.log"
	unrelated := []string{"panel-2026-12-29.log.bak", "panel-2026-02-30.log", "panel-2026-2-01.log", "panel-2026-12-28.LOG", "other-2026-12-29.log", "panel-2027-01-06.log"}
	for _, name := range append([]string{expired, boundary}, unrelated...) {
		seedFile(t, dir, name, "保留测试")
	}
	directory := filepath.Join(dir, "panel-2026-12-20.log")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	w, err := open(dir, 2, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	checkBody(t, dir, expired, "保留测试")
	if err := w.Prune(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, expired)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("启动清理未删除过期日志：%v", err)
	}
	checkBody(t, dir, boundary, "保留测试")
	writeText(t, w, "{\"idle\":true}\n")
	now = now.AddDate(0, 0, 2)
	if err := w.Prune(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{boundary, current} {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("周期清理未删除 %q：%v", name, err)
		}
	}
	for _, name := range unrelated {
		checkBody(t, dir, name, "保留测试")
	}
	if info, err := os.Stat(directory); err != nil || !info.IsDir() {
		t.Fatalf("清理影响了同名目录：%v", err)
	}
	writeText(t, w, "{\"after_idle\":true}\n")
	checkBody(t, dir, "panel-2027-01-03.log", "{\"after_idle\":true}\n")
}

func TestRotationFailurePreservesOldLog(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	w, err := open(dir, 1, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	writeText(t, w, "{\"old\":true}\n")
	now = now.AddDate(0, 0, 1)
	blocked := filepath.Join(dir, "panel-2026-12-08.log")
	if err := os.Mkdir(blocked, 0700); err != nil {
		t.Fatal(err)
	}
	if n, err := w.Write([]byte("不应落盘")); n != 0 || err == nil {
		t.Fatalf("轮换写入 = %d, %v；期望真实错误且不写入", n, err)
	}
	checkBody(t, dir, "panel-2026-12-07.log", "{\"old\":true}\n")
	if err := os.Remove(blocked); err != nil {
		t.Fatal(err)
	}
	writeText(t, w, "{\"retry\":true}\n")
	checkBody(t, dir, "panel-2026-12-08.log", "{\"retry\":true}\n")
}

func TestDoesNotFollowLogSymlink(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	seedFile(t, dir, "target.txt", "不能修改")
	oldLink := filepath.Join(dir, "panel-2026-12-06.log")
	if err := os.Symlink("target.txt", oldLink); err != nil {
		if runtime.GOOS == "windows" && errors.Is(err, os.ErrPermission) {
			t.Skipf("当前 Windows 不允许创建符号链接：%v", err)
		}
		// Windows ERROR_PRIVILEGE_NOT_HELD 不一定映射到 os.ErrPermission。
		if runtime.GOOS == "windows" {
			t.Skipf("无法创建 Windows 符号链接测试夹具：%v", err)
		}
		t.Fatal(err)
	}
	w, err := open(dir, 1, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if err := w.Prune(); err != nil {
		t.Fatal(err)
	}
	if target, err := os.Readlink(oldLink); err != nil || target != "target.txt" {
		t.Fatalf("过期名称的符号链接被修改：%q, %v", target, err)
	}
	now = now.AddDate(0, 0, 1)
	if err := os.Symlink("target.txt", filepath.Join(dir, logName(now))); err != nil {
		t.Fatal(err)
	}
	if n, err := w.Write([]byte("不能修改目标")); n != 0 || err == nil {
		t.Fatalf("链接轮换写入 = %d, %v", n, err)
	}
	checkBody(t, dir, "target.txt", "不能修改")
	if f, _, err := w.OpenDownload(context.Background(), now.Format(time.DateOnly)); !errors.Is(err, ErrChanged) {
		if f != nil {
			f.Close()
		}
		t.Fatalf("日志下载未拒绝符号链接：%v", err)
	}
}

func TestConcurrentWriteAndPrune(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	w, err := open(dir, 1, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	const line = "{\"concurrent\":true}\n"
	var workers sync.WaitGroup
	for range 12 {
		workers.Go(func() {
			if n, err := io.WriteString(w, line); n != len(line) || err != nil {
				t.Errorf("并发写入 = %d, %v", n, err)
			}
			if err := w.Prune(); err != nil {
				t.Error(err)
			}
		})
	}
	workers.Wait()
	checkBody(t, dir, w.name, strings.Repeat(line, 12))
}
