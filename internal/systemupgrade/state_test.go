package systemupgrade

import (
	"os"
	"path/filepath"
	"testing"
)

func TestManagerOwnsShortLivedInspectionAndArchive(t *testing.T) {
	dir := t.TempDir()
	manager, err := OpenManager(filepath.Join(dir, "system-upgrade"))
	if err != nil {
		t.Fatal(err)
	}
	if started, err := manager.Begin(); err != nil || !started {
		t.Fatalf("开始预检 = %t, %v", started, err)
	}
	id, file, err := manager.NewArchive()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteString("archive bytes"); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if err := manager.Create(id, 7); err != nil {
		t.Fatal(err)
	}
	manager.SetTaskID(id, 42)
	manager.SetRunning(id)
	manager.SetProgress(id, 20, "分析中")
	result := Result{ArchiveSHA256: "digest", NodeComponents: []Component{}, AuxiliaryComponents: []Component{}}
	if started, err := manager.Begin(); err != nil || started {
		t.Fatalf("分析期间不应再接收另一个包：%t %v", started, err)
	}
	if _, ok := manager.Get(id, 8); ok {
		t.Fatal("不同账号读取到了预检结果")
	}
	item, ok := manager.Get(id, 7)
	if !ok || item.TaskID != 42 || item.Status != "running" || item.Progress != 20 || item.Result != nil {
		t.Fatalf("预检状态不正确：%+v，%t", item, ok)
	}
	if err := manager.Finish(id, "succeeded", "分析完成", "", &result); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(manager.ArchivePath(id)); !os.IsNotExist(err) {
		t.Fatalf("终态暂存文件未清除：%v", err)
	}
	item, ok = manager.Get(id, 7)
	if !ok || item.Status != "succeeded" || item.Progress != 100 || item.Result == nil {
		t.Fatalf("终态结果未保留：%+v，%t", item, ok)
	}
	if err := os.WriteFile(manager.ArchivePath("0123456789abcdef0123456789abcdef"), []byte("abandoned"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenManager(filepath.Join(dir, "system-upgrade")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(manager.ArchivePath("0123456789abcdef0123456789abcdef")); !os.IsNotExist(err) {
		t.Fatalf("重启时遗留暂存文件未清理：%v", err)
	}
}

func TestManagerRejectsInvalidOwnerOrID(t *testing.T) {
	manager, err := OpenManager(filepath.Join(t.TempDir(), "system-upgrade"))
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		id      string
		ownerID int64
	}{
		{"../archive", 1},
		{"0123456789abcdef0123456789ABCDEF", 1},
		{"0123456789abcdef0123456789abcdef", 0},
	} {
		if err := manager.Create(test.id, test.ownerID); err == nil {
			t.Fatalf("应拒绝无效预检编号或操作者：%+v", test)
		}
	}
}
