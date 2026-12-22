package instancewire

import (
	"context"
	"errors"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/protobuf/types/known/emptypb"
)

const (
	Java           = "java.runtime"
	MinecraftImage = "docker.io/xiaozhu674/game_container:minecraft-java-latest"
)

var ErrRegistrationChanged = errors.New("节点登记已变化；不向新登记转交原操作")

func (s *Service) ForRegistration(registration string) *Service {
	return New(func(ctx context.Context, id string, run func(store.Node, *agentclient.Client) error) error {
		return s.access(ctx, id, func(n store.Node, c *agentclient.Client) error {
			if registration == "" || n.Registration != registration {
				return ErrRegistrationChanged
			}
			return run(n, c)
		})
	})
}

func (s *Service) Declarations(ctx context.Context, node string) (Caps, error) {
	var out Caps
	err := s.onNode(ctx, node, func(_ store.Node, c *agentclient.Client) error {
		var err error
		out, _, err = declaredCapabilities(ctx, c)
		return err
	})
	return out, err
}

func (c Caps) environmentSchema(plugin, action string) map[string]any {
	return c.actions[plugin][action].GetInputSchema().AsMap()
}

func (c Caps) DeclaresJavaBinding() bool {
	return c.SupportsAction(Native, "instance.save", false) && c.SupportsAction(Native, "instance.controlCapabilities", false) &&
		c.SupportsAction(Native, "instance.environmentCheck", false) && uuidOrNull(property(c.environmentSchema(Native, "instance.save"), "config", "environmentId"))
}

func uuidOrNull(schema map[string]any) bool {
	choices, _ := schema["oneOf"].([]any)
	var id, nullable bool
	for _, v := range choices {
		o, _ := v.(map[string]any)
		id = id || o["type"] == "string" && o["format"] == "uuid"
		nullable = nullable || o["type"] == "null"
	}
	return id && nullable
}

func (c Caps) DeclaresJavaInstall() bool {
	input := c.environmentSchema(Java, "java.install")
	target := property(input, "target")
	return c.SupportsAction(Java, "java.catalog", false) && c.SupportsAction(Java, "java.list", false) && c.SupportsAction(Java, "java.install", true) &&
		c.SupportsAction(Java, "java.challenge", false) && c.SupportsAction(Java, "java.respond", false) &&
		property(target, "major")["type"] == "integer" && advertisedEnum(property(input, "keyMode"), "challenge") && advertisedEnum(property(input, "keyMode"), "plaintext") && advertisedEnum(property(input, "keyMode"), "public") &&
		property(c.environmentSchema(Java, "java.respond"), "value")["writeOnly"] == true
}

func (c Caps) DeclaresJavaUninstall() bool {
	const probe, remove = "java.uninstallProbe", "java.uninstall"
	if !c.SupportsAction(Java, probe, false) || !c.SupportsAction(Java, remove, true) || !c.SupportsAction(Java, "java.list", false) {
		return false
	}
	id := property(c.environmentSchema(Java, remove), "environmentId")
	return id["type"] == "string" && id["format"] == "uuid" &&
		property(c.actions[Java][probe].GetOutputSchema().AsMap(), "ready")["type"] == "boolean"
}

const SteamRuntimeNative = "native"

func (c Caps) declaresSteamNative() bool {
	runtime := property(c.environmentSchema(Steam, "environment.get"), "runtime")
	return c.OS == "linux" && c.SupportsAction(Steam, "environment.get", false) &&
		runtime["type"] == "string" && advertisedEnum(runtime, SteamRuntimeNative)
}

func (c Caps) DeclaresSteamcmdInstall() bool {
	return (c.OS == "windows" || c.SteamNative) && (c.Architecture == "x86_64" || c.Architecture == "amd64") &&
		c.SupportsAction(Steam, "environment.get", false) && c.SupportsAction(Steam, SteamcmdInstallSubmit, false) && c.SupportsAction(Steam, steamcmdInstall, true)
}

func (c Caps) DeclaresDockerInstall() bool {
	return c.SupportsAction(Docker, "engine.probe", false) && c.SupportsAction(Docker, "image.list", false) &&
		c.SupportsAction(Docker, "image.pull", true) && property(c.environmentSchema(Docker, "image.pull"), "reference")["type"] == "string"
}

func (c Caps) DeclaresDockerUpdate() bool {
	input := c.environmentSchema(Docker, "image.pull")
	return c.DeclaresDockerInstall() && property(input, "update")["type"] == "boolean" && property(input, "engineId")["type"] == "string" &&
		property(c.actions[Docker]["image.pull"].GetOutputSchema().AsMap(), "updated")["type"] == "boolean"
}

func (c Caps) DeclaresDockerRemove() bool {
	const remove = "image.remove"
	if !c.DeclaresDockerInstall() || !c.SupportsAction(Docker, remove, true) {
		return false
	}
	input := c.environmentSchema(Docker, remove)
	return property(input, "reference")["type"] == "string" && property(input, "engineId")["type"] == "string" &&
		property(input, "expectedImageId")["type"] == "string"
}

func (c Caps) EnvironmentPluginState(id string) (state, reason string) {
	reason = c.unavailable(id)
	if c.actions[id] != nil {
		return "incompatible", reason
	}
	for _, item := range c.inventory.GetInstalled() {
		if item.GetMetadata().GetPluginId() != id {
			continue
		}
		switch item.GetProblem().GetCode() {
		case pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_PLATFORM_MISMATCH, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_AGENT_VERSION_MISMATCH, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_IPC_MISMATCH, pb.PluginProblemCode_PLUGIN_PROBLEM_CODE_MISSING_PLATFORM_BUILD:
			return "incompatible", reason
		}
		if !item.GetEnabled() {
			return "disabled", reason
		}
		return "unavailable", reason
	}
	for _, item := range c.inventory.GetCandidates() {
		if item.GetMetadata().GetPluginId() == id && pluginProblem(item.GetProblem()) != "" {
			return "incompatible", reason
		}
	}
	if c.InventoryKnown() {
		return "notInstalled", reason
	}
	return "unavailable", reason
}

// 查询和应答使用同一已核实身份的 TLS 底层连接。任何换代、回执丢失或挑战消费都不重放。
func (s *Service) ProvideStarKey(ctx context.Context, node, taskID string, take func() (string, error)) error {
	if !validID(taskID) {
		return errors.New("星辰挑战任务标识无效")
	}
	return s.onNode(ctx, node, func(n store.Node, c *agentclient.Client) error {
		if !strings.HasPrefix(n.Endpoint, "https://") {
			return nil
		}
		ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
		defer cancel()
		info, err := c.Node.GetNodeInfo(ctx, &emptypb.Empty{})
		if err != nil || info.GetNodeId() != node || !validID(info.GetBootId()) {
			return errors.New("未核实星辰挑战所在节点启动代次")
		}
		req, err := request(Java, "java.challenge", newRequestID(), map[string]any{"taskId": taskID})
		if err != nil {
			return err
		}
		reply, err := invoke(ctx, c, req)
		if err != nil || reply.GetTask() != nil {
			return errors.New("未取得星辰短时挑战")
		}
		fields := reply.GetOutput().GetFields()
		ch := fields["challenge"].GetStructValue().GetFields()
		if !validID(ch["challengeId"].GetStringValue()) || ch["bootId"].GetStringValue() != info.GetBootId() || ch["remainingMs"].GetNumberValue() <= 0 {
			return nil
		}
		value, err := take()
		if err != nil || value == "" {
			return err
		}
		req, err = request(Java, "java.respond", newRequestID(), map[string]any{"taskId": taskID, "bootId": info.GetBootId(), "challengeId": ch["challengeId"].GetStringValue(), "value": value})
		if err != nil {
			return errors.New("未能构造星辰短时应答")
		}
		reply, err = invoke(ctx, c, req)
		if err != nil || reply.GetTask() != nil || !reply.GetOutput().GetFields()["accepted"].GetBoolValue() {
			return errors.New("星辰应答未获确认，等待原任务选择公开通道")
		}
		return nil
	})
}
