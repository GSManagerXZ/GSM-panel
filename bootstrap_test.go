package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestBootstrapCLI(t *testing.T) {
	if os.Getenv("GSM_TEST_BOOTSTRAP_CHILD") == "1" {
		i := slices.Index(os.Args, "--")
		if i < 0 || i+1 == len(os.Args) || !slices.Contains([]string{"init-admin", "release-info"}, os.Args[i+1]) {
			t.Fatal("测试子进程必须显式选择初始化或查询元数据")
		}
		os.Args = append(os.Args[:1], os.Args[i+1:]...)
		main()
		os.Exit(0)
	}
	const password = " test-bootstrap-fixture "
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	invoke := func(dir, input string, args ...string) (string, error) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), exe, append([]string{"-test.run=^TestBootstrapCLI$", "--"}, args...)...)
		cmd.Env = append(os.Environ(), "GSM_TEST_BOOTSTRAP_CHILD=1", "GSM_PANEL_DATA_DIR="+dir, "GSM_PANEL_SETTINGS=", "GSM_PANEL_TLS_CERT=", "GSM_PANEL_TLS_KEY=")
		if input != "" {
			cmd.Stdin = strings.NewReader(input)
		}
		out, err := cmd.CombinedOutput()
		if strings.Contains(string(out), password) || strings.Contains(string(out), "管理员密码：") || strings.Contains(string(out), "管理员用户名：") {
			t.Fatal("非终端初始化不能显示凭据或提示输入")
		}
		return string(out), err
	}
	t.Run("发行元数据", func(t *testing.T) {
		out, err := invoke(t.TempDir(), "", "release-info")
		var metadata struct {
			MultiNodeBootstrapProtocol int `json:"multiNodeBootstrapProtocol"`
		}
		if err != nil || json.Unmarshal([]byte(out), &metadata) != nil || metadata.MultiNodeBootstrapProtocol != 1 {
			t.Fatalf("未声明首装协议：%s（%v）", out, err)
		}
	})
	for _, multi := range []bool{false, true} {
		want := store.SingleNode
		if multi {
			want = store.MultiNode
		}
		t.Run(want, func(t *testing.T) {
			dir := t.TempDir()
			args := []string{"init-admin", "--if-needed"}
			if multi {
				args = append(args, "--multi-node")
			}
			if out, err := invoke(dir, "", "init-admin", "--multi-node"); err == nil || !strings.Contains(out, "参数不受支持") {
				t.Fatalf("未拒绝单独的 --multi-node：%s（%v）", out, err)
			}
			if out, err := invoke(dir, "fixture\n", args...); err == nil || !strings.Contains(out, "读取管理员密码失败") {
				t.Fatalf("不完整的输入不应初始化：%s（%v）", out, err)
			}
			if out, err := invoke(dir, " fixture \r\n"+password+"\r\n", args...); err != nil {
				t.Fatalf("首次初始化失败：%s（%v）", out, err)
			}
			if out, err := invoke(dir, "unused\nunused-fixture-password\n", "init-admin", "--if-needed", "--multi-node"); err != nil || out != "" {
				t.Fatalf("已初始化时不应重新获取凭据或设置模式：%s（%v）", out, err)
			}
			if out, err := invoke(dir, "", "init-admin"); err == nil || !strings.Contains(out, store.ErrAlreadyInitialized.Error()) {
				t.Fatalf("旧命令未报告已经初始化：%s（%v）", out, err)
			}
			db, err := store.Open(filepath.Join(dir, "panel.sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if user, _, err := db.Login("fixture", password, time.Minute); err != nil || user.Role != "admin" {
				t.Fatalf("原管理员应保持可用：%v", err)
			}
			if _, err := db.RegisterNode(t.Context(), store.Node{ID: "first"}, time.Now(), !multi); err != nil {
				t.Fatal(err)
			}
			if mode, err := db.PanelNodeMode(t.Context()); err != nil || mode.Mode != want || mode.NodeCount != 1 {
				t.Fatalf("登记首节点后的模式应为 %s：%+v（%v）", want, mode, err)
			}
		})
	}
}
