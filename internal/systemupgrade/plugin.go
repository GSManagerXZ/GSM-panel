package systemupgrade

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"regexp"
	"strconv"
	"strings"
)

// 顺序和省略规则参与 Agent 的 packageDigest，不能按输入键顺序或 map 序列化。
type pluginManifest struct {
	PluginID                string             `json:"pluginId"`
	Version                 string             `json:"version"`
	OS                      string             `json:"os"`
	Arch                    string             `json:"arch"`
	Entry                   string             `json:"entry"`
	IPCMajor                uint32             `json:"ipcMajor"`
	Name                    *string            `json:"name,omitempty"`
	Description             *string            `json:"description,omitempty"`
	DefaultEnabled          *bool              `json:"defaultEnabled,omitempty"`
	SupportedTargets        []pluginTarget     `json:"supportedTargets,omitempty"`
	Dependencies            []pluginDependency `json:"dependencies,omitempty"`
	AgentVersionRequirement *string            `json:"agentVersionRequirement,omitempty"`
}

type pluginTarget struct {
	OS   string `json:"os"`
	Arch string `json:"arch"`
}

type pluginDependency struct {
	ID                 string  `json:"id"`
	VersionRequirement *string `json:"versionRequirement,omitempty"`
}

type checkedPlugin struct {
	id, version, os, arch, entry string
	ipcMajor                     uint32
	canonicalDigest              [32]byte
	packageHash                  hash.Hash
	manifest                     pluginManifest
}

func inspectPlugin(data []byte) (checkedPlugin, error) {
	var p pluginManifest
	if !strictJSON(data, &p) || !p.valid() {
		return checkedPlugin{}, errors.New("插件内层清单 JSON 或元数据无效")
	}
	canonical := canonicalPlugin(p)
	h := sha256.New()
	_, _ = h.Write(canonical)
	return checkedPlugin{p.PluginID, p.Version, p.OS, p.Arch, p.Entry, p.IPCMajor, sha256.Sum256(canonical), h, p}, nil
}

type PluginRequirements struct {
	IPCMajor uint32
	Agent    *string
	Plugins  map[string]*string
}

func (r Result) Requirements(id string) PluginRequirements {
	p := r.plugins[id]
	out := PluginRequirements{IPCMajor: p.IPCMajor, Agent: p.AgentVersionRequirement, Plugins: make(map[string]*string, len(p.Dependencies))}
	for _, d := range p.Dependencies {
		out.Plugins[d.ID] = d.VersionRequirement
	}
	return out
}

func (c *catalog) validatePlugin(p releaseComponent, m releaseManifest) error {
	switch strings.ToLower(p.ID) {
	case "gsm-agent", "gsm-dev-client", "gsm-panel", "gsm-file-executor":
		return errors.New("插件 ID 占用系统组件保留编号")
	}
	if p.Path != "plugins/"+p.ID || p.PackageDigest == nil || !validDigest(*p.PackageDigest) || len(p.Dependencies) != 1 ||
		p.Dependencies[0].ID != "gsm-agent" || p.Dependencies[0].IPCMajor == nil || *p.Dependencies[0].IPCMajor == 0 || len(p.Files) != 2 {
		return errors.New("插件入口、包摘要、载荷数量或 Agent IPC 依赖无效")
	}
	manifest := p.Path + "/plugin.json"
	inner, ok := c.plugins[manifest]
	if !ok || inner.id != p.ID || inner.version != p.Version || inner.os != m.OS || inner.arch != m.Arch || inner.ipcMajor != *p.Dependencies[0].IPCMajor {
		return errors.New("插件内层清单与发行声明不符")
	}
	var entryDigest string
	var declared bool
	for _, f := range p.Files {
		switch f.Path {
		case manifest:
			declared = true
		case p.Path + "/" + inner.entry:
			entryDigest = f.SHA256
		}
	}
	if !declared || entryDigest == "" {
		return errors.New("插件载荷须准确声明内层清单及单一入口")
	}
	_, _ = inner.packageHash.Write([]byte(entryDigest))
	if hex.EncodeToString(inner.packageHash.Sum(nil)) != *p.PackageDigest {
		return errors.New("插件 packageDigest 与宿主摘要算法不符")
	}
	if p.PluginManifest != nil && sha256.Sum256(canonicalPlugin(*p.PluginManifest)) != inner.canonicalDigest {
		return errors.New("插件外层清单镜像与内层不一致")
	}
	return nil
}

func (p pluginManifest) valid() bool {
	if !validID(p.PluginID) || !validVersion(p.Version) || !validID(p.Entry) || strings.EqualFold(p.Entry, "plugin.json") ||
		!pluginID(p.OS) || !pluginID(p.Arch) || p.IPCMajor == 0 || !validRequirement(p.AgentVersionRequirement) {
		return false
	}
	seenTargets := make(map[pluginTarget]bool)
	for _, t := range p.SupportedTargets {
		if !pluginID(t.OS) || !pluginID(t.Arch) || seenTargets[t] {
			return false
		}
		seenTargets[t] = true
	}
	if len(seenTargets) > 0 && !seenTargets[pluginTarget{p.OS, p.Arch}] {
		return false
	}
	seenDeps := make(map[string]bool)
	for _, d := range p.Dependencies {
		if !pluginID(d.ID) || seenDeps[d.ID] || !validRequirement(d.VersionRequirement) {
			return false
		}
		seenDeps[d.ID] = true
	}
	return true
}

func pluginID(s string) bool {
	return len(s) > 0 && len(s) <= 120 && asciiAlnum(s[0]) && asciiSet(s, ".-_")
}

func canonicalPlugin(p pluginManifest) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(p) // 此处只有已校验的字符串、整数、布尔值及其列表。
	data := b.Bytes()[:b.Len()-1]
	// Go 仍会转义两个 JavaScript 行分隔符；Serde 写入原始 UTF-8。
	out := data[:0]
	for i := 0; i < len(data); i++ {
		if data[i] == '\\' && i+1 < len(data) {
			if i+6 <= len(data) && (string(data[i:i+6]) == "\\u2028" || string(data[i:i+6]) == "\\u2029") {
				out = append(out, 0xe2, 0x80, 0xa8+data[i+5]-'8')
				i += 5
				continue
			}
			out = append(out, data[i], data[i+1])
			i++
			continue
		}
		out = append(out, data[i])
	}
	return out
}

var versionComparator = regexp.MustCompile(`^(?:<=|>=|[=<>~^])? *(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*|[xX*])(?:\.(0|[1-9][0-9]*|[xX*]))?)?(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$`)

// 按 Rust semver 1.0.28 的 VersionReq::parse 校验语法；带操作符的比较器也允许次版本或补丁版本使用通配符。
func validRequirement(req *string) bool {
	if req == nil {
		return true
	}
	value := strings.Trim(*req, " ")
	if wildcard(value) {
		return true
	}
	if strings.Count(value, ",") >= 32 {
		return false
	}
	for _, part := range strings.Split(value, ",") {
		m := versionComparator.FindStringSubmatch(strings.Trim(part, " "))
		if m == nil {
			return false
		}
		minor, patch, prerelease, build := m[2], m[3], m[4], m[5]
		if wildcard(minor) && patch != "" && !wildcard(patch) {
			return false
		}
		if (prerelease != "" || build != "") && (patch == "" || wildcard(patch)) {
			return false
		}
		for _, n := range m[1:4] {
			if n != "" && !wildcard(n) {
				if _, err := strconv.ParseUint(n, 10, 64); err != nil {
					return false
				}
			}
		}
		for _, ident := range strings.Split(prerelease, ".") {
			if len(ident) > 1 && ident[0] == '0' && strings.Trim(ident, "0123456789") == "" {
				return false
			}
		}
	}
	return true
}

func wildcard(s string) bool {
	return s == "*" || s == "x" || s == "X"
}
