package instances

import (
	"context"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

type bedrockImage struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Reference string `json:"reference"`
	ImageID   string `json:"imageId"`
	engine    string
}

var bedrockImages = []bedrockImage{
	{ID: instancewire.BedrockImageID, Name: "Minecraft Bedrock（Ubuntu 22.04 LTS）", Reference: instancewire.BedrockImage},
	{ID: instancewire.SteamImageID, Name: "Steam Games", Reference: instancewire.SteamImage},
}

func inspectBedrockImage(ctx context.Context, wire Gateway, node string, image bedrockImage) (bedrockImage, bool) {
	out, err := wire.Call(ctx, node, instancewire.Docker, "image.inspect", operationID(), map[string]any{"reference": image.Reference})
	if err != nil || out["reference"] != image.Reference || out["os"] != "linux" || out["architecture"] != "amd64" {
		return bedrockImage{}, false
	}
	image.engine, image.ImageID = catalogString(out, "engineId"), catalogString(out, "id")
	return image, image.runtime().valid()
}

func (image bedrockImage) runtime() MinecraftRuntime {
	return MinecraftRuntime{Kind: "image", EngineID: image.engine, ExpectedImageID: image.ImageID}
}

// 容器先读取绑定目录在其命名空间里的属主，再以该身份启动；不更改宿主目录权限。
const bedrockDockerLaunch = `owner=$(/usr/bin/stat -c '%u:%g' -- .)
case "$owner" in
  0:*|*:0|65534:*|*:65534) echo '无法用非 root 身份写入基岩版目录：容器看到的属主是 root 或未映射；请核对节点和 Docker 的用户映射。' >&2; exit 1 ;;
esac
exec /usr/bin/setpriv --reuid="${owner%:*}" --regid="${owner#*:}" --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- /bin/sh -ec '
  if [ ! -w . ] || [ ! -x . ]; then echo "无法写入基岩版目录，请检查挂载权限或是否只读。" >&2; exit 1; fi
  export HOME=/data LD_LIBRARY_PATH=.
  exec ./bedrock_server
'`

func minecraftBedrockDockerConfig(image, directory string, settings MinecraftBedrockSettings) map[string]any {
	binding := func(port int, protocol string) map[string]any {
		return map[string]any{"hostPort": port, "containerPort": port, "protocol": protocol}
	}
	bindings := []any{binding(settings.ServerPort, "udp")}
	if settings.ServerPortV6 != settings.ServerPort {
		bindings = append(bindings, binding(settings.ServerPortV6, "udp"))
	}
	if settings.Transport == "nethernet" {
		bindings = append(bindings, binding(settings.ServerPort, "tcp"))
	}
	return map[string]any{
		"mode": "docker", "image": image, "workingDir": "/data",
		"args":   []any{"/bin/sh", "-ec", bedrockDockerLaunch},
		"mounts": []any{map[string]any{"source": directory, "target": "/data", "readOnly": false}},
		"ports":  bindings,
	}
}
