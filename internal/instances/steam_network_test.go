package instances

import (
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func TestSteamCatalogSearchPreservesDeploymentDefaults(t *testing.T) {
	ctx := t.Context()
	s, w, a, in := steamFixture(t)
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: true, NetworkMode: true}
	full, err := s.SteamCatalog(ctx, a, in.NodeID, "")
	if err != nil || len(full.Games) <= 8 || full.HasMoreGames {
		t.Fatal(len(full.Games), full.Blockers, err)
	}
	for _, search := range []string{" 幻兽帕鲁 ", "PALWORLD", "steam:Palworld", "2394010", "1623730", "帕鲁"} {
		got, err := s.SteamCatalog(ctx, a, in.NodeID, search)
		if err != nil || !got.Ready || got.NodeID != in.NodeID || got.CatalogSHA256 != full.CatalogSHA256 || got.HasMoreGames || len(got.Games) != 1 ||
			got.Games[0]["marketGameId"] != "steam:Palworld" || got.Games[0]["defaultNetworkMode"] != "host" || !strings.Contains(catalogString(got.Games[0], "startCommand"), "PalServer.sh") {
			t.Fatal(search, got.Games, got.Blockers, err)
		}
	}
	if err := s.db.AddNode(ctx, store.Node{ID: "another-node", Name: "另一节点"}, s.now()); err != nil {
		t.Fatal(err)
	}
	filtered, err := s.SteamCatalog(ctx, a, in.NodeID, "幻兽帕鲁")
	if err != nil || len(filtered.Games) != 1 || filtered.Games[0]["defaultNetworkMode"] != "bridge" {
		t.Fatal(filtered.Games, filtered.Blockers, err)
	}
	if broad, err := s.SteamCatalog(ctx, a, in.NodeID, "a"); err != nil || len(broad.Games) != 8 || !broad.HasMoreGames {
		t.Fatal(len(broad.Games), broad.HasMoreGames, err)
	}
	if missing, err := s.SteamCatalog(ctx, a, in.NodeID, "不存在的游戏"); err != nil || !missing.Ready || len(missing.Games) != 0 || missing.CatalogSHA256 != full.CatalogSHA256 {
		t.Fatal(missing, err)
	}
	if _, err := s.SteamCatalog(ctx, a, in.NodeID, strings.Repeat("帕", 101)); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestSteamNetworkCatalogAndDeployment(t *testing.T) {
	for _, tc := range []struct {
		name, mode, defaultNetwork, selected, saved string
		os                                          string
		host, udp                                   bool
		modes                                       []string
	}{
		{"单节点默认 Host", store.SingleNode, "host", "", "host", "linux", true, true, []string{"bridge", "host"}},
		{"多节点默认桥接", store.MultiNode, "bridge", "", "bridge", "linux", true, true, []string{"bridge", "host"}},
		{"单节点显式改桥接", store.SingleNode, "host", "bridge", "bridge", "linux", true, true, []string{"bridge", "host"}},
		{"多节点预览显式 Host", store.MultiNode, "bridge", "host", "host", "linux", true, true, []string{"bridge", "host"}},
		{"旧插件降级到桥接", store.SingleNode, "bridge", "", "bridge", "linux", false, true, []string{"bridge"}},
		{"旧插件可显式使用桥接", store.SingleNode, "bridge", "bridge", "bridge", "linux", false, true, []string{"bridge"}},
		{"旧插件拒绝显式 Host", store.SingleNode, "bridge", "host", "", "linux", false, true, []string{"bridge"}},
		{"没有桥接时不静默改为 Host", store.MultiNode, "", "", "", "linux", true, false, []string{"host"}},
		{"没有桥接时可显式确认 Host", store.MultiNode, "", "host", "host", "linux", true, false, []string{"host"}},
		{"没有网络方式时不列出游戏", store.MultiNode, "", "", "", "linux", false, false, nil},
		{"Windows 不提供网络", store.SingleNode, "", "", "native", "windows", false, false, nil},
		{"Windows 拒绝选择网络", store.MultiNode, "", "bridge", "", "windows", false, false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			s, w, a, in := steamFixture(t)
			if _, _, err := s.db.SetPanelNodeMode(ctx, tc.mode); err != nil {
				t.Fatal(err)
			}
			w.c.OS = tc.os
			w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: tc.udp, NetworkMode: tc.host}
			if tc.os == "windows" {
				n, err := s.db.Node(ctx, in.NodeID)
				if err != nil {
					t.Fatal(err)
				}
				n.SteamCMDDirectory = `C:\Tools`
				if err := s.db.UpdateNode(ctx, n); err != nil {
					t.Fatal(err)
				}
				w.c.Modes = []string{"pty"}
				w.c.ByMode["pty"] = instancewire.ModeCaps{}
				in.Directory = `C:\Games\Rust`
			}
			catalog, err := s.SteamCatalog(ctx, a, in.NodeID, "")
			if err != nil || !catalog.Ready {
				t.Fatal(catalog.Blockers, err)
			}
			idx := slices.IndexFunc(catalog.Games, func(row map[string]any) bool { return row["marketGameId"] == in.MarketGameID })
			wantItem := tc.os == "windows" || tc.modes != nil
			if (idx >= 0) != wantItem {
				t.Fatal("游戏清单资格异常", idx)
			}
			if idx >= 0 {
				item := catalog.Games[idx]
				got, _ := item["networkModes"].([]string)
				if !reflect.DeepEqual(got, tc.modes) || catalogString(item, "defaultNetworkMode") != tc.defaultNetwork {
					t.Fatal(item)
				}
			}
			if tc.selected != "" {
				in.NetworkMode = &tc.selected
			}
			w.submit = func(action, id string, body map[string]any) (string, error) {
				game := body["game"].(map[string]any)
				if action != "deployment.submit" || body["networkMode"] != nil || game["networkMode"] != nil || game["ports"] != nil {
					t.Fatal("最终实例网络设置不能传给 SteamCMD helper", body)
				}
				return w.task.TaskID, nil
			}
			v, err := s.StartSteam(ctx, a, in)
			if tc.saved == "" {
				if !errors.Is(err, ErrInvalid) || w.submits != 0 {
					t.Fatal(v, err, w.submits)
				}
				return
			}
			if err != nil || w.submits != 1 {
				t.Fatal(v, err, w.submits)
			}
			row, err := s.db.SteamOperation(ctx, v.OperationID)
			var op steamOperation
			if err != nil || json.Unmarshal(row.Data, &op) != nil {
				t.Fatal(row, err)
			}
			switch tc.saved {
			case "host":
				if op.Config["networkMode"] != "host" || op.Config["ports"] != nil || len(op.Ports) == 0 {
					t.Fatal(op.Config, op.Ports)
				}
			case "bridge":
				ports, _ := op.Config["ports"].([]any)
				if len(ports) != 4 || ports[0].(map[string]any)["protocol"] != "tcp" || ports[1].(map[string]any)["protocol"] != "udp" {
					t.Fatal(op.Config)
				}
			case "native":
				if op.Config["mode"] != "pty" || op.Config["networkMode"] != nil || op.Config["ports"] != nil {
					t.Fatal(op.Config)
				}
			}
			if tc.saved == "host" {
				changed := in
				changed.NetworkMode = new("bridge")
				if _, err := s.StartSteam(ctx, a, changed); !errors.Is(err, ErrConflict) || w.submits != 1 {
					t.Fatal("同编号改网络不能重放", err)
				}
			}
		})
	}
}

func TestSteamHostRecoveryKeepsAcceptedConfig(t *testing.T) {
	ctx := t.Context()
	s, w, a, req := steamFixture(t)
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: true, NetworkMode: true}
	v, err := s.StartSteam(ctx, a, req)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.db.SetPanelNodeMode(ctx, store.MultiNode); err != nil {
		t.Fatal(err)
	}
	if again, err := s.StartSteam(ctx, a, req); err != nil || again != v || w.submits != 1 {
		t.Fatal("正式模式变更不能重算原操作", again, err)
	}
	w.task.State = "succeeded"
	w.task.Result = map[string]any{"appId": "258550", "directory": req.Directory, "accountId": nil, "completed": true, "directoryLayout": steamRootLayout}
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: true}
	poll := func(want string, saves int) SteamView {
		t.Helper()
		if err := s.reconcileSteam(ctx, v.OperationID); err != nil {
			t.Fatal(err)
		}
		got, err := s.SteamStatus(ctx, a, v.OperationID)
		if err != nil || got.Phase != want || w.saves != saves || w.submits != 1 {
			t.Fatal(got, err, w.saves, w.submits)
		}
		return got
	}
	poll("savingInstance", 0)
	w.c.ByMode["docker"] = instancewire.ModeCaps{WorkingDir: true, UDP: true, NetworkMode: true}
	poll("savingInstance", 1)
	if w.snap.Config["networkMode"] != "host" || w.snap.ID == "" {
		t.Fatal(w.snap)
	}
	if got := poll("succeeded", 1); got.InstanceID != w.snap.ID {
		t.Fatal(got)
	}
}
