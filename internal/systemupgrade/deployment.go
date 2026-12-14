package systemupgrade

import (
	"errors"
	"os"
	"path/filepath"
)

const StandardDeploymentProtocol = 1

type DeploymentMode string

const (
	DeploymentPlugins     DeploymentMode = "plugins"
	DeploymentStandard    DeploymentMode = "standard"
	DeploymentUnavailable DeploymentMode = "unavailable"

	OfflineOnlyMessage = "当前部署仅支持离线覆盖更新。请将新安装包与同批安装入口放在同一目录，通过安装入口更新。"
)

// 通知进程切换未完成的本机覆盖。任何不明确的状态都不授予在线写入。
func withoutStandardMarker(dir string) DeploymentMode {
	_, err := os.Lstat(filepath.Join(dir, "standard-deployment.pending"))
	if !errors.Is(err, os.ErrNotExist) {
		return DeploymentUnavailable
	}
	return DeploymentPlugins
}

type DeploymentPolicy func() DeploymentMode

func NewDeploymentPolicy(managedPolicyPath string) DeploymentPolicy {
	exe, err := os.Executable()
	if err != nil {
		return func() DeploymentMode { return DeploymentUnavailable }
	}
	return func() DeploymentMode { return readDeploymentMode(exe, managedPolicyPath) }
}

func (p DeploymentPolicy) Mode() DeploymentMode {
	if p == nil {
		return DeploymentPlugins
	}
	switch mode := p(); mode {
	case DeploymentPlugins, DeploymentStandard:
		return mode
	default:
		return DeploymentUnavailable
	}
}

func (m DeploymentMode) UpgradeBlockReason() string {
	switch m {
	case DeploymentPlugins:
		return ""
	case DeploymentStandard:
		return OfflineOnlyMessage
	default:
		return "无法核实部署策略，未提交产品安装或更新；请从本机安装入口检查后重试。"
	}
}
