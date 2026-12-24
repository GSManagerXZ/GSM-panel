package tunnels

import (
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/instances"
)

func TestTunnelTargetAddressChecksPortProtocolAndOwnership(t *testing.T) {
	ps := []instances.TunnelPort{{Protocol: "tcp", LocalPort: 32001, Address: "127.0.0.1", Verified: true}, {Protocol: "udp", LocalPort: 25565, Address: "::1"}}
	if p, e := targetAddress(ps, false, false, "tcp", 32001); e != nil || p != "127.0.0.1" {
		t.Fatalf("拒绝合法宿主端口：%s %v", p, e)
	}
	for _, n := range []int{25565, 32001, 33000} {
		if _, e := targetAddress(ps, true, false, "udp", n); e == nil {
			t.Fatalf("普通用户可发布未核实或跨协议端口：%d", n)
		}
	}
	if p, e := targetAddress(ps, true, true, "udp", 25565); e != nil || p != "::1" {
		t.Fatalf("管理员目标地址错误：%s %v", p, e)
	}
}

func TestTunnelTaskDoesNotConfuseRegistrationAndLocalRevocation(t *testing.T) {
	x := work{Item: Item{TunnelID: "t1"}, RequestID: "submit-1", Payload: map[string]any{"providerId": frp}}
	out := map[string]any{"tunnelId": "t1", "providerId": frp, "requestId": "submit-1", "state": "error", "enabled": true, "reason": "公网端口已被占用"}
	change, ok := proveOutput("tunnel.create", &x, out)
	if !ok || x.Phase != "failed" || !change.Guarded || change.Remove || x.Error != out["reason"] {
		t.Fatalf("注册失败仍保留可撤销的意图：%+v %+v", x, change)
	}
	out["requestId"] = "another"
	if _, ok = proveOutput("tunnel.create", &x, out); ok {
		t.Fatal("串用另一请求的回执")
	}
	out["requestId"], out["enabled"], out["state"] = "submit-1", false, "unknown"
	x.Payload["enabled"] = false
	if _, ok = proveOutput("tunnel.setEnabled", &x, out); ok {
		t.Fatal("仅保存关闭意图不是撤销已确认")
	}
	out["state"] = "disabled"
	change, ok = proveOutput("tunnel.setEnabled", &x, out)
	if !ok || change.Guarded || x.Phase != "succeeded" {
		t.Fatalf("关闭未释放保护：%+v %+v", x, change)
	}
}
