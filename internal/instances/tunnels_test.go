package instances

import (
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func TestTunnelPortPlanUsesBridgeHostAndNeverGuesses(t *testing.T) {
	r := Record{Mode: "docker", GamePresetID: "builtin:minecraft-java"}
	p := instancewire.Snapshot{Mode: "docker", State: "running", Config: map[string]any{"ports": []any{
		map[string]any{"containerPort": float64(25565), "hostPort": float64(32001)},
		map[string]any{"containerPort": float64(19132), "hostPort": float64(32002), "protocol": "udp", "hostIp": "::"},
		map[string]any{"containerPort": float64(19133), "hostPort": float64(0)},
	}}}
	v, custom, e := tunnelPorts(r, p)
	if e != nil || custom || len(v) != 2 || !v[0].Verified || v[0].LocalPort != 32001 || v[0].Address != "127.0.0.1" || v[1].LocalPort != 32002 || v[1].Protocol != "udp" || v[1].Address != "::1" {
		t.Fatalf("错误的宿主映射：%+v %v %v", v, custom, e)
	}
	p.State = "unknown"
	if _, _, e = tunnelPorts(r, p); e == nil {
		t.Fatal("未核实的 Docker 配置不应允许提交")
	}
	p.State = "stopped"
	p.Config = map[string]any{"networkMode": "host"}
	v, custom, e = tunnelPorts(r, p)
	if e != nil || !custom || len(v) != 1 || v[0].Verified || v[0].LocalPort != 25565 {
		t.Fatalf("宿主网络 Minecraft 应仅建议默认端口：%+v %v %v", v, custom, e)
	}
	r.GamePresetID = ""
	v, _, e = tunnelPorts(r, p)
	if e != nil || len(v) != 0 {
		t.Fatalf("未知端口必须留空：%+v %v", v, e)
	}
}

func TestTunnelDestinationOnlyGuardsEditsThatMayChangeTarget(t *testing.T) {
	old := map[string]any{"mode": "docker", "networkMode": "bridge", "ports": []any{map[string]any{"containerPort": 25565, "hostPort": 32001, "protocol": "tcp"}}}
	next := map[string]any{"mode": "docker", "ports": []any{map[string]any{"containerPort": 25565, "hostPort": 32001}}, "cpuCores": []any{0, 1}}
	if tunnelDestinationChanged(old, next) {
		t.Fatal("等效端口及资源上限变化不应阻断")
	}
	next["ports"].([]any)[0].(map[string]any)["hostPort"] = 32002
	if !tunnelDestinationChanged(old, next) {
		t.Fatal("宿主端口变化须先撤销旧隧道")
	}
}
