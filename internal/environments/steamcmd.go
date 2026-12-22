package environments

import (
	"context"
	"encoding/hex"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

const steamcmdKind = "steamcmd"

type steamcmdAction struct {
	Enabled bool   `json:"enabled"`
	Reason  string `json:"reason,omitempty"`
}

type steamcmdView struct {
	State     string `json:"state"`
	Directory string `json:"directory,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Actions   struct {
		Install steamcmdAction `json:"install"`
	} `json:"actions"`
	input      map[string]any
	managed    bool
	readFailed bool
}

func readSteamcmd(ctx context.Context, wire *instancewire.Service, n store.Node, caps instancewire.Caps) steamcmdView {
	view := steamcmdView{State: "unavailable"}
	if (caps.OS != "windows" && caps.OS != "linux") || !isX64(caps.Architecture) {
		view.Reason = "仅 Windows 和 Linux x86_64 节点支持安装受管 SteamCMD"
		return view
	}
	if !caps.SupportsAction(instancewire.Steam, "environment.get", false) {
		_, view.Reason = caps.EnvironmentPluginState(instancewire.Steam)
		view.Actions.Install.Reason = view.Reason
		return view
	}
	view.input = map[string]any{}
	if caps.OS == "linux" {
		if !caps.SteamNative {
			view.Reason = "当前 Steam 游戏部署插件不支持 Linux 原生 SteamCMD，请更新插件后刷新"
			view.Actions.Install.Reason = view.Reason
			return view
		}
		view.input["runtime"] = instancewire.SteamRuntimeNative
	} else if n.SteamCMDDirectory != "" {
		view.input["steamcmdDirectory"] = n.SteamCMDDirectory
	}
	report, err := wire.Call(ctx, n.ID, instancewire.Steam, "environment.get", uuid.NewString(), view.input)
	if err != nil || report["platform"] != caps.OS {
		view.readFailed = err != nil
		view.Reason = "无法核实目标节点的 SteamCMD，请检查连接或 Steam 游戏部署插件后刷新"
		view.Actions.Install.Reason = view.Reason
		return view
	}
	view.Directory = text(report, "steamcmdDirectory")
	view.managed = report["steamcmdManaged"] == true
	switch text(report, "steamcmdProblem") {
	case "directoryMissing":
		view.State, view.Reason = "missing", "目标节点未检测到 SteamCMD"
	case "notInitialized":
		view.Reason = "SteamCMD 尚未完成首次初始化，请先检查插件中的安装目录和自身更新设置后刷新"
	case "directoryInvalid":
		view.Reason = "SteamCMD 目录或程序不可用，请检查插件配置、文件及访问权限后刷新"
	case "":
		if view.Directory != "" && (report["ready"] == true || report["probeRequired"] == true) {
			view.State, view.Reason = "installed", "已在目标节点检测到 SteamCMD"
			if report["probeRequired"] == true {
				view.Reason += "，部署前请在游戏部署页完成环境探测"
			}
		}
	}
	if view.Reason == "" {
		view.Reason = "节点未返回可核实的 SteamCMD 状态，请更新 Steam 游戏部署插件后刷新"
	}
	switch {
	case !caps.DeclaresSteamcmdInstall():
		view.Actions.Install.Reason = "当前 Steam 游戏部署插件不支持受管安装，请更新插件后刷新"
	case view.State != "missing":
		view.Actions.Install.Reason = view.Reason
	default:
		token := text(report, "steamcmdConfigToken")
		view.Actions.Install.Reason = "无法核实 SteamCMD 配置版本，请更新 Steam 游戏部署插件后刷新"
		if len(token) == 64 {
			if _, err := hex.DecodeString(token); err == nil {
				view.Actions.Install = steamcmdAction{Enabled: true}
				view.input["expectedSteamcmdConfigToken"] = token
			}
		}
	}
	return view
}
