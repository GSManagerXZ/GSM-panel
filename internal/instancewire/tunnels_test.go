package instancewire

import (
	"context"
	"errors"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/protobuf/types/known/structpb"
)

func TestTunnelTargetSecretUsesActualVerifiedTransport(t *testing.T) {
	for _, test := range []struct {
		endpoint     string
		token, allow bool
	}{
		{"http://192.0.2.17:8000", true, false},
		{"http://192.0.2.17:8000", false, true},
		{"http://127.0.0.1:8000", true, true},
		{"https://edge.example.org:8000", true, true},
	} {
		t.Run(test.endpoint+map[bool]string{true: "/令牌", false: "/无令牌"}[test.token], func(t *testing.T) {
			calls := 0
			wire := New(func(_ context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
				return run(store.Node{ID: id, Endpoint: test.endpoint, Registration: "same-registration"}, &agentclient.Client{Invoke: pluginStub(func(r *pb.InvokeRequest) (*pb.InvokeReply, error) {
					calls++
					if r.PluginId != "network.tunnel" || r.Action != "tunnel.target.save" {
						t.Fatalf("错误动作：%s/%s", r.PluginId, r.Action)
					}
					return &pb.InvokeReply{RequestId: r.RequestId, Output: &structpb.Struct{}}, nil
				})})
			}).ForRegistration("same-registration")
			input := map[string]any{"providerId": "frp"}
			if test.token {
				input["token"] = "fixture-only"
			}
			_, err := wire.SaveTunnelTarget(t.Context(), "node", "req", input)
			if test.allow && (err != nil || calls != 1) || !test.allow && (!errors.Is(err, ErrTunnelSecretTransport) || calls != 0) {
				t.Fatalf("敏感传输判断错误：调用 %d，错误 %v", calls, err)
			}
		})
	}
}
