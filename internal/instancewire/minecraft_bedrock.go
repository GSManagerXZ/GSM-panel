package instancewire

const (
	BedrockImageID = "minecraft-bedrock"
	BedrockImage   = "docker.io/library/ubuntu:22.04"
	SteamImageID   = "steam-games"
	SteamImage     = "docker.io/xiaozhu674/game_container:steam-games-latest"
)

// Bedrock 是独立契约，不以 Java/JDK/Docker 可用性代替原生 BDS 能力。
func (c Caps) minecraftBedrockProblem() string {
	if !c.SupportsAction(Minecraft, "environment.get", false) || !c.SupportsAction(Minecraft, MinecraftBedrockCatalog, false) || !c.SupportsAction(Minecraft, MinecraftBedrockSubmit, false) || !c.SupportsAction(Minecraft, MinecraftBedrockDeploy, true) {
		return "Minecraft Bedrock 部署动作不完整或不兼容，请检查或更新 Minecraft 部署插件"
	}
	for _, action := range []string{MinecraftBedrockSubmit, MinecraftBedrockDeploy} {
		input := c.actions[Minecraft][action].GetInputSchema().AsMap()
		for _, field := range []string{"serverVersion", "directory"} {
			if property(input, field)["type"] != "string" {
				return "Bedrock 部署参数不兼容，请更新节点插件"
			}
		}
		if property(input, "acceptEula")["type"] != "boolean" {
			return "Bedrock EULA 参数不兼容，请更新节点插件"
		}
		for _, field := range []string{"serverName", "levelName"} {
			if property(input, "settings", field)["type"] != "string" {
				return "Bedrock 设置参数不兼容，请更新节点插件"
			}
		}
		for _, field := range []string{"maxPlayers", "serverPort", "serverPortV6"} {
			if property(input, "settings", field)["type"] != "integer" {
				return "Bedrock 设置参数不兼容，请更新节点插件"
			}
		}
		for _, field := range []string{"onlineMode", "allowCheats", "allowList", "enableLanVisibility"} {
			if property(input, "settings", field)["type"] != "boolean" {
				return "Bedrock 设置参数不兼容，请更新节点插件"
			}
		}
		for field, values := range map[string][]string{"gamemode": {"survival", "creative", "adventure"}, "difficulty": {"peaceful", "easy", "normal", "hard"}, "transport": {"raknet", "nethernet"}} {
			for _, value := range values {
				if !advertisedEnum(property(input, "settings", field), value) {
					return "Bedrock 设置枚举不兼容，请更新节点插件"
				}
			}
		}
	}
	return ""
}
