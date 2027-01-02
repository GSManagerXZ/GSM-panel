package instancewire

import (
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"slices"
	"strconv"
	"strings"
)

func jsonObject(input map[string]any) (map[string]any, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	var data map[string]any
	err = json.Unmarshal(raw, &data)
	return data, err
}

func badField(key string) error {
	return fmt.Errorf("实例配置字段 %s 无效或当前方式不支持，请修改后重试", key)
}

func only(data map[string]any, keys ...string) error {
	for key := range data {
		if !slices.Contains(keys, key) {
			return badField(key)
		}
	}
	return nil
}

func text(v any) bool { s, ok := v.(string); return ok && !strings.ContainsRune(s, 0) }

func integer(v any, low, high float64) bool {
	n, ok := v.(float64)
	return ok && low <= n && n <= high && math.Trunc(n) == n
}

func absoluteUnix(v any) bool { s, _ := v.(string); return strings.HasPrefix(s, "/") && text(s) }

// ValidateConfig 校验 Agent 已声明的字段、类型与模式，宿主路径/资源是否可实际执行仍由 Agent 确认。
func ValidateConfig(mode string, config map[string]any, caps Caps) error {
	if !slices.Contains(caps.Modes, mode) {
		return fmt.Errorf("节点当前未确认 %s 运行方式，请重新读取能力", mode)
	}
	config, err := jsonObject(config)
	if err != nil {
		return badField("config")
	}
	if wireString(config, "mode") != mode {
		return badField("mode")
	}
	m := caps.ByMode[mode]
	m.Limits = m.Limits || slices.Contains(caps.Limits, mode)
	if raw, has := config["cpuCores"]; has {
		cores, ok := raw.([]any)
		if !ok || mode == "pty" || !m.CPUCores {
			return badField("cpuCores")
		}
		seen := make(map[float64]struct{}, len(cores))
		for _, rawCore := range cores {
			if !integer(rawCore, 0, 65535) {
				return badField("cpuCores")
			}
			core := rawCore.(float64)
			if _, duplicate := seen[core]; duplicate {
				return badField("cpuCores")
			}
			seen[core] = struct{}{}
		}
	}
	if mode == "docker" {
		if err := only(config, "mode", "image", "args", "mounts", "ports", "env", "workingDir", "limits", "cpuCores", "networkMode"); err != nil {
			return err
		}
		if !text(config["image"]) || strings.TrimSpace(wireString(config, "image")) == "" {
			return badField("image")
		}
		if raw, has := config["networkMode"]; has {
			mode, ok := raw.(string)
			if !ok || !m.NetworkMode || mode != "bridge" && mode != "host" {
				return badField("networkMode")
			}
			if mode == "host" {
				ports, _ := config["ports"].([]any)
				if len(ports) != 0 {
					return badField("ports")
				}
			}
		}
		if err := validateDocker(config, m); err != nil {
			return err
		}
	} else if mode == "native" || mode == "pty" {
		if err := only(config, "mode", "program", "args", "cwd", "recordLogs", "cols", "rows", "limits", "stopOnStdinEof", "cpuCores", "managedStdin", "environmentId"); err != nil {
			return err
		}
		if v, has := config["environmentId"]; has && (!caps.JavaHome || v != nil && !validID(wireString(config, "environmentId"))) {
			return fmt.Errorf("JDK 绑定须是本节点的 UUID 或 null，并需要兼容的原生 Runner；请刷新节点能力")
		}
		if !text(config["program"]) || strings.TrimSpace(wireString(config, "program")) == "" {
			return badField("program")
		}
		if _, has := config["args"]; !has {
			return badField("args")
		}
		if v, has := config["cwd"]; has && (!text(v) || v == "") {
			return badField("cwd")
		}
		if v, has := config["recordLogs"]; has {
			if _, ok := v.(bool); !ok {
				return badField("recordLogs")
			}
		}
		for field, high := range map[string]float64{"cols": 500, "rows": 300} {
			if v, has := config[field]; has && (mode != "pty" || !integer(v, 1, high)) {
				return badField(field)
			}
		}
		if v, has := config["stopOnStdinEof"]; has {
			if _, ok := v.(bool); !ok || mode != "native" || !m.StopOnStdinEof {
				return badField("stopOnStdinEof")
			}
		}
		if v, has := config["managedStdin"]; has {
			if _, ok := v.(bool); !ok || mode != "native" || !m.ManagedStdin {
				return badField("managedStdin")
			}
		}
	} else {
		return badField("mode")
	}
	if args, has := config["args"]; has {
		values, ok := args.([]any)
		if !ok {
			return badField("args")
		}
		for _, arg := range values {
			if !text(arg) {
				return badField("args")
			}
		}
	}
	if raw, has := config["limits"]; has {
		limits, ok := raw.(map[string]any)
		if !ok || len(limits) > 0 && (!m.Limits || mode == "pty") {
			return badField("limits")
		}
		if err := only(limits, "cpuMillicores", "memoryBytes", "taskLimit"); err != nil {
			return err
		}
		const dockerMaxMillicores = math.MaxInt64 / 100_000_000_000
		if cpu, has := limits["cpuMillicores"]; has && mode == "docker" && !integer(cpu, 10, dockerMaxMillicores) {
			return fmt.Errorf("Docker CPU 限额 cpuMillicores 需为 10–%d 整数毫核（1000 毫核 = 1 核）；请修改后重试", dockerMaxMillicores)
		}
		for _, key := range []string{"cpuMillicores", "taskLimit"} {
			if v, has := limits[key]; has && !integer(v, 1, math.MaxUint32) {
				return badField(key)
			}
		}
		if memory, has := limits["memoryBytes"]; has {
			s, _ := memory.(string)
			bytes, err := strconv.ParseUint(s, 10, 64)
			if mode == "docker" && (err != nil || len(s) > 20 || bytes < 6*1024*1024 || bytes > math.MaxInt64) {
				return fmt.Errorf("Docker 内存限额 memoryBytes 需为十进制字节字符串，范围为 6 MiB 至 %d 字节；请修改后重试", int64(math.MaxInt64))
			}
			if err != nil || bytes == 0 || len(s) > 20 {
				return badField("memoryBytes")
			}
		}
	}
	return nil
}

func validateDocker(config map[string]any, m ModeCaps) error {
	if raw, has := config["workingDir"]; has && (!m.WorkingDir || !absoluteUnix(raw)) {
		return badField("workingDir")
	}
	if raw, has := config["env"]; has {
		env, ok := raw.(map[string]any)
		if !ok || !m.Env {
			return badField("env")
		}
		for key, value := range env {
			if key == "" || strings.ContainsAny(key, "=\x00") || !text(value) {
				return badField("env")
			}
		}
	}
	if raw, has := config["ports"]; has {
		ports, ok := raw.([]any)
		if !ok {
			return badField("ports")
		}
		for _, item := range ports {
			port, ok := item.(map[string]any)
			if !ok || !integer(port["hostPort"], 1, 65535) || !integer(port["containerPort"], 1, 65535) {
				return badField("ports")
			}
			if err := only(port, "hostPort", "containerPort", "hostIp", "protocol"); err != nil {
				return err
			}
			if raw, has := port["hostIp"]; has {
				host, _ := raw.(string)
				addr, err := netip.ParseAddr(host)
				if err != nil || addr.Zone() != "" {
					return badField("hostIp")
				}
			}
			if protocol, has := port["protocol"]; has && protocol != "tcp" && !(protocol == "udp" && m.UDP) {
				return badField("protocol")
			}
		}
	}
	if raw, has := config["mounts"]; has {
		mounts, ok := raw.([]any)
		if !ok {
			return badField("mounts")
		}
		for _, item := range mounts {
			mount, ok := item.(map[string]any)
			if !ok || !absoluteUnix(mount["source"]) || !absoluteUnix(mount["target"]) {
				return badField("mounts")
			}
			if err := only(mount, "source", "target", "readOnly"); err != nil {
				return err
			}
			if raw, has := mount["readOnly"]; has {
				if _, ok := raw.(bool); !ok {
					return badField("readOnly")
				}
			}
		}
	}
	return nil
}
