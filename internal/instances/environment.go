package instances

import (
	"context"
	"maps"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
)

func (s *Service) validateEnvironmentChange(ctx context.Context, node, mode string, c instancewire.Caps, cfg map[string]any, previous string) error {
	raw, changed := cfg["environmentId"]
	if !changed {
		return nil
	}
	if mode != "native" && mode != "pty" {
		return catalogInvalid("Docker 使用镜像内的运行环境，不能绑定宿主 JDK")
	}
	if !c.JavaHome {
		return catalogInvalid("当前原生 Runner 未确认支持保存 JDK 绑定，请核对插件版本并在旧 Runner 排空后重载")
	}
	if raw == nil {
		return nil
	}
	id, ok := raw.(string)
	if !ok || !catalogRemoteID(id) {
		return catalogInvalid("运行环境必须是该节点的 JDK 编号；清除绑定请使用 null")
	}
	if id == previous {
		return nil
	}
	out, err := s.wire.Call(ctx, node, instancewire.Java, "java.list", operationID(), nil)
	if err != nil {
		return catalogInvalid("无法核实该节点已安装的 JDK，请刷新运行环境后重试")
	}
	rows, _ := out["installations"].([]any)
	for _, row := range rows {
		r, _ := row.(map[string]any)
		if r["environmentId"] == id && r["state"] == "ready" && r["os"] == c.OS && (r["arch"] == "x86_64" || r["arch"] == "amd64") && str(r, "version") != "" {
			return nil
		}
	}
	return catalogInvalid("所选 JDK 在此节点未就绪，请重新选择或完成安装后重试")
}

// 原生省略时按节点已观察到的旧引用校验保存结果，不把旧引用重新写入 Agent。
func expectedEnvironmentConfig(cfg map[string]any, previous string) map[string]any {
	if _, specified := cfg["environmentId"]; specified || previous == "" {
		return cfg
	}
	with := maps.Clone(cfg)
	with["environmentId"] = previous
	return with
}

// 只检查当前原生定义的明确绑定；旧节点和未绑定实例不额外要求新动作。
func (s *Service) checkLaunchEnvironment(ctx context.Context, r Record, c instancewire.Caps, p instancewire.Snapshot) error {
	id := str(p.Config, "environmentId")
	if r.Provider != instancewire.Native || id == "" {
		return nil
	}
	if !catalogRemoteID(id) || !c.JavaHome {
		return catalogInvalid("原生 Runner 未确认可使用已绑定的 JDK；未停止原运行，请核对节点版本和运行环境")
	}
	out, err := s.wire.Call(ctx, r.NodeID, instancewire.Native, "instance.environmentCheck", operationID(), map[string]any{"instanceId": r.RemoteID})
	if err != nil || out["instanceId"] != r.RemoteID || out["revision"] != float64(p.Revision) || out["environmentId"] != id || out["ready"] != true {
		return catalogInvalid("已绑定 JDK 或配置版本未通过节点预检；未派发此步骤，请检查该节点的运行环境")
	}
	return nil
}
