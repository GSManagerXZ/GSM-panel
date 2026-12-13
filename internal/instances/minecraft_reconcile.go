package instances

import (
	"fmt"
	"maps"
	"path"
	"strings"
)

func minecraftReceipt(op *steamOperation, out map[string]any) bool {
	m := op.Minecraft
	dir := catalogString(out, "directory")
	eula, _ := out["eula"].(map[string]any)
	java, _ := out["java"].(map[string]any)
	program := catalogString(java, "program")
	if m == nil || out["status"] != "deployed" || out["core"] != m.Core || out["minecraftVersion"] != m.Version ||
		!sameMinecraftBuild(out, m.Build) || !catalogAbsolute(op.Platform, dir) || catalogPathKey(op.Platform, dir) != catalogPathKey(op.Platform, op.Directory) || eula["written"] != true {
		return false
	}
	properties, _ := out["serverProperties"].(map[string]any)
	written, _ := properties["written"].(bool)
	preserved, _ := properties["preserved"].(bool)
	if written == preserved {
		return false
	}
	if m.Runtime != nil {
		if !minecraftRuntimeReceipt(op, out, java) {
			return false
		}
		m.ServerPropertiesPreserved = preserved || out["reused"] == true
		return true
	}
	if !catalogAbsolute(op.Platform, program) || !minecraftCleanText(program) || minecraftNumber(java["major"], 1000) == 0 ||
		m.JavaPath != "" && catalogPathKey(op.Platform, m.JavaPath) != catalogPathKey(op.Platform, program) {
		return false
	}
	template, _ := out["instanceTemplate"].(map[string]any)
	input, _ := template["input"].(map[string]any)
	cfg, _ := input["config"].(map[string]any)
	args, _ := cfg["args"].([]any)
	cwd := catalogString(cfg, "cwd")
	if template["provider"] != op.Provider || template["action"] != "instance.save" || template["createIdRequired"] != true || template["name"] != op.Name || input["name"] != op.Name ||
		len(cfg) != 6 || cfg["mode"] != "native" || cfg["program"] != program || !catalogAbsolute(op.Platform, cwd) || catalogPathKey(op.Platform, cwd) != catalogPathKey(op.Platform, dir) ||
		cfg["managedStdin"] != true || cfg["recordLogs"] != true || len(args) < 3 || args[0] != fmt.Sprintf("-Xms%dM", m.Memory.MinMB) || args[1] != fmt.Sprintf("-Xmx%dM", m.Memory.MaxMB) {
		return false
	}
	for _, arg := range args {
		if text, ok := arg.(string); !ok || !minecraftCleanText(text) {
			return false
		}
	}
	m.ServerPropertiesPreserved = preserved || out["reused"] == true
	op.Config = cfg
	return true
}

func minecraftRuntimeReceipt(op *steamOperation, out, java map[string]any) bool {
	m := op.Minecraft
	binding, _ := out["runtime"].(map[string]any)
	runtime := MinecraftRuntime{Kind: catalogString(binding, "kind"), EnvironmentID: catalogString(binding, "environmentId"), EngineID: catalogString(binding, "engineId"), ExpectedImageID: catalogString(binding, "expectedImageId")}
	if runtime != *m.Runtime || !runtime.valid() || minecraftNumber(java["major"], 1000) != m.JavaMajor || m.JavaMajor == 0 {
		return false
	}
	program := "java"
	docker := runtime.Kind == "image"
	if docker {
		program = fmt.Sprintf("java%d", m.JavaMajor)
	}
	launch, _ := out["launch"].(map[string]any)
	if launch["program"] != program || java["program"] != program {
		return false
	}
	artifact, _ := out["artifact"].(map[string]any)
	file := catalogString(artifact, "file")
	files, _ := launch["relativeArtifacts"].([]any)
	args, _ := launch["args"].([]any)
	if file == "" || path.IsAbs(file) || file == "." || path.Clean(file) != file || strings.ContainsAny(file, `\:`) || file == ".." || strings.HasPrefix(file, "../") || !minecraftCleanText(file) ||
		len(files) != 1 || files[0] != file || len(args) < 4 || args[0] != fmt.Sprintf("-Xms%dM", m.Memory.MinMB) || args[1] != fmt.Sprintf("-Xmx%dM", m.Memory.MaxMB) || args[len(args)-1] != "nogui" {
		return false
	}
	switch {
	case len(args) == 5 && args[2] == "-jar" && args[3] == file && strings.HasSuffix(file, ".jar"):
	case len(args) == 4 && m.Core == "forge" && args[2] == "@"+file:
		name := "unix_args.txt"
		if op.Platform == "windows" && !docker {
			name = "win_args.txt"
		}
		if !strings.HasPrefix(file, "libraries/") || path.Base(file) != name {
			return false
		}
	default:
		return false
	}
	if m.CustomCommand {
		return true
	}
	cfg := maps.Clone(op.Config)
	if docker {
		cfg["args"] = append([]any{program}, args...)
	} else {
		cfg["program"], cfg["args"] = program, args
	}
	op.Config = cfg
	return true
}

func sameMinecraftBuild(out map[string]any, build string) bool {
	v, ok := out["build"]
	return ok && (v == nil && build == "" || build != "" && v == build)
}

func minecraftProgress(phase string) (string, bool) {
	return map[string]string{
		"checking":             "正在核对部署目录",
		"resolving":            "正在解析 Minecraft 版本与构建",
		"preparingJava":        "正在准备 Java 运行时",
		"downloading":          "正在下载部署文件",
		"verifying":            "正在校验部署文件",
		"installing":           "正在运行服务端安装器",
		"writingConfiguration": "正在写入 EULA 与服务端配置",
		"completed":            "节点已写入部署回执，等待核对",
	}[phase], phase == "downloading"
}

// Agent 诊断可含宿主目录、上游 URL 或安装器输出；任务卡和 REST 只返回可确认的固定分类。
func minecraftFailure(message string) string {
	switch {
	case strings.HasPrefix(message, "[MC_JAVA_ARCHIVE_UNSAFE]"), strings.Contains(message, "Java 运行时归档包含指向其他位置的链接条目"):
		return "节点在解压 Java 运行时归档时拒绝了链接或不安全路径，未创建实例；请更新部署插件或选用已安装的运行环境后重试"
	case strings.HasPrefix(message, "[MC_JAVA_ARCHIVE_FAILED]"):
		return "节点读取或解压 Java 运行时归档失败；请核对归档、磁盘和节点运行账号权限后重试"
	case strings.HasPrefix(message, "[MC_JAVA_REQUIREMENT_UNVERIFIED]"):
		return "节点未能确认所选版本和构建的 Java 主版本，请重新查询或选择有明确要求的构建"
	case strings.HasPrefix(message, "[MC_JDK_UNAVAILABLE]"):
		return "所选受管 JDK 未通过节点校验或正在维护；请在环境管理检查后重新选择"
	case strings.HasPrefix(message, "[MC_JAVA_MAJOR_MISMATCH]"):
		return "部署时核实的 Java 主版本与所选版本要求不符；请刷新节点环境后重新选择"
	case strings.HasPrefix(message, "[MC_IMAGE_UNAVAILABLE]"), strings.HasPrefix(message, "[MC_IMAGE_CHANGED]"):
		return "所选 Docker Engine 或项目镜像不可用或已变化；请在环境管理核实后重新选择，不会自动拉取"
	case strings.HasPrefix(message, "[MC_HELPER_FAILED]"):
		return "节点未能在所选项目镜像中完成 Java 校验或安装；请检查原任务、镜像与目录权限，已有文件保留"
	case strings.HasPrefix(message, "[MINECRAFT_DIRECTORY_DENIED]"):
		return "节点无权访问部署目录，请核查节点运行账号权限或另选可写目录"
	case strings.Contains(message, "非空且没有本插件的部署记录"), strings.Contains(message, "不能混用不同核心"):
		return "目标目录已有不匹配的文件或部署记录，请保留原文件并选择新的空目录"
	case strings.Contains(message, "重解析点"), strings.Contains(message, "符号链接"), strings.Contains(message, "私有状态目录重叠"):
		return "节点拒绝向不安全的目录写入，请核查目录身份或选择新的空目录"
	case strings.HasPrefix(message, "指定的 Java 主版本"), strings.Contains(message, "Temurin JRE 主版本"):
		return "节点 Java 主版本与 Minecraft 要求不符，请核对 Java 可执行文件和所选版本"
	case strings.Contains(message, "校验失败"):
		return "节点校验下载内容失败，未确认部署；请检查节点网络或上游后重试"
	default:
		return "节点未完成 Minecraft 部署，请核查原任务、目录权限和网络；已有文件不会自动清理"
	}
}
