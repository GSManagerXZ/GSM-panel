package environments

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

type Target struct {
	Provider string `json:"provider"`
	Major    int    `json:"major"`
	Channel  string `json:"channel"`
}

func (t Target) valid() bool {
	return t.Major >= 1 && t.Major <= 65535 && (t.Provider == "sponsor" && t.Channel == "ga" || (t.Provider == "adoptium" || t.Provider == "azul") && (t.Channel == "ga" || t.Channel == "ea"))
}
func (t Target) input() map[string]any {
	return map[string]any{"provider": t.Provider, "major": t.Major, "channel": t.Channel}
}
func (t Target) label() string { return fmt.Sprintf("%s:%d:%s", t.Provider, t.Major, t.Channel) }

type CatalogMatch struct {
	Available bool   `json:"available"`
	Archive   string `json:"archive,omitempty"`
}

type provider struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Channels []string `json:"channels"`
	Majors   []int    `json:"majors,omitempty"`
	Custom   bool     `json:"custom,omitempty"`
}

type installation struct {
	ID       string `json:"environmentId"`
	Version  string `json:"version,omitempty"`
	Major    int    `json:"major,omitempty"`
	Provider string `json:"provider,omitempty"`
	Channel  string `json:"channel,omitempty"`
	State    string `json:"state"`
	Reason   string `json:"reason,omitempty"`
	OS       string `json:"-"`
	Arch     string `json:"-"`
}

type javaView struct {
	Status             string         `json:"status"`
	Reason             string         `json:"reason,omitempty"`
	BindingReady       bool           `json:"bindingReady"`
	ImageManaged       bool           `json:"imageManaged,omitempty"`
	UninstallSupported bool           `json:"uninstallSupported,omitempty"`
	UninstallReason    string         `json:"uninstallReason,omitempty"`
	Presets            []int          `json:"presets"`
	Providers          []provider     `json:"providers"`
	Installations      []installation `json:"installations"`
}

type projectImage struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Reference string   `json:"reference"`
	Status    string   `json:"status"`
	ImageID   string   `json:"imageId,omitempty"`
	Digests   []string `json:"digests,omitempty"`
}

// Docker Hub 镜像可用短名交给 Engine 默认解析，其他仓库保留完整引用。
var images = []projectImage{
	{ID: instancewire.SteamImageID, Name: "Steam Games", Reference: strings.TrimPrefix(instancewire.SteamImage, "docker.io/"), Status: "missing"},
	{ID: "minecraft-java", Name: "Minecraft Java", Reference: strings.TrimPrefix(instancewire.MinecraftImage, "docker.io/"), Status: "missing"},
	{ID: instancewire.BedrockImageID, Name: "Minecraft Bedrock（Ubuntu 22.04 LTS）", Reference: strings.TrimPrefix(instancewire.BedrockImage, "docker.io/library/"), Status: "missing"},
}

type dockerView struct {
	Status          string         `json:"status"`
	Reason          string         `json:"reason,omitempty"`
	Mirrors         []string       `json:"registryMirrors"`
	Images          []projectImage `json:"images"`
	UpdateSupported bool           `json:"updateSupported,omitempty"`
	RemoveSupported bool           `json:"removeSupported,omitempty"`
	engine          string
}

func (v *dockerView) image(id string) *projectImage {
	for i := range v.Images {
		if v.Images[i].ID == id {
			return &v.Images[i]
		}
	}
	return nil
}

type View struct {
	NodeID       string        `json:"nodeId"`
	NodeName     string        `json:"nodeName"`
	OS           string        `json:"os,omitempty"`
	Arch         string        `json:"arch,omitempty"`
	Java         javaView      `json:"java"`
	Docker       *dockerView   `json:"docker,omitempty"`
	Steamcmd     *steamcmdView `json:"steamcmd,omitempty"`
	Configured   bool          `json:"starKeyConfigured"`
	StarKeyError string        `json:"starKeyError,omitempty"`
	Operations   []Operation   `json:"operations"`
}

var (
	archiveName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+%-]{0,254}\.(zip|tar\.gz)$`)
	jdkVersion  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+\-]{0,95}$`)
	imageDigest = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

func isUUID(s string) bool {
	id, err := uuid.Parse(s)
	return err == nil && id != uuid.Nil && id.String() == s
}
func isX64(arch string) bool                     { return arch == "x86_64" || arch == "amd64" }
func text(out map[string]any, key string) string { v, _ := out[key].(string); return v }
func decode(out any, v any) bool {
	b, e := json.Marshal(out)
	return e == nil && json.Unmarshal(b, v) == nil
}

func (s *Service) Read(ctx context.Context, nodeID string) (View, error) {
	n, err := s.db.Node(ctx, nodeID)
	if err != nil {
		return View{}, err
	}
	configured, err := s.StarConfigured()
	v := View{NodeID: n.ID, NodeName: n.Name, Configured: configured, Operations: []Operation{}}
	if err != nil {
		v.StarKeyError = "无法核实星辰加速 Key，请在设置中重新保存或清除；公开下载仍可使用"
	}
	rows, err := s.db.NodeEnvironmentOperations(ctx, n.Registration)
	if err != nil {
		return View{}, err
	}
	for _, r := range rows {
		op, err := readOperation(r)
		if err != nil {
			return View{}, err
		}
		v.Operations = append(v.Operations, op.Operation)
	}
	wire := s.wire.ForRegistration(n.Registration)
	caps, err := wire.Declarations(ctx, n.ID)
	if err != nil {
		state, reason := "offline", "无法核实目标节点能力，请恢复连接后刷新"
		if errors.Is(err, store.ErrNodeMaintenance) {
			state, reason = "maintenance", "目标节点维护下线，请在节点管理恢复连接"
		}
		v.Java = newJava(state, reason)
	} else {
		v.OS, v.Arch = caps.OS, caps.Architecture
		v.Java = readJava(ctx, wire, n.ID, caps)
		if v.OS == "linux" {
			d := s.readDocker(ctx, wire, n, caps)
			v.Docker = &d
		}
		if (v.OS == "windows" || v.OS == "linux") && isX64(v.Arch) {
			steamcmd := readSteamcmd(ctx, wire, n, caps)
			v.Steamcmd = &steamcmd
		}
	}
	current, err := s.db.Node(ctx, n.ID)
	if err != nil {
		return View{}, err
	}
	if current.Registration != n.Registration {
		return View{}, instancewire.ErrRegistrationChanged
	}
	return v, nil
}

func newJava(status, reason string) javaView {
	return javaView{Status: status, Reason: reason, Presets: []int{}, Providers: []provider{}, Installations: []installation{}}
}

func javaStatus(c instancewire.Caps) (string, string) {
	if c.OS == "" || c.Architecture == "" {
		return "unavailable", "无法核实节点平台，不能选择 JDK"
	}
	if c.OS != "linux" && c.OS != "windows" || !isX64(c.Architecture) {
		return "notApplicable", "此节点平台不支持本批 Java JDK"
	}
	if c.DeclaresJavaInstall() {
		return "ready", ""
	}
	return c.EnvironmentPluginState(instancewire.Java)
}

func readJava(ctx context.Context, wire *instancewire.Service, node string, c instancewire.Caps) javaView {
	out := newJava(javaStatus(c))
	// 清除已有绑定只依赖 Runner，不要求 Java 安装插件仍在运行。
	if c.DeclaresJavaBinding() {
		control, err := wire.Call(ctx, node, instancewire.Native, "instance.controlCapabilities", uuid.NewString(), nil)
		out.BindingReady = err == nil && control["javaHome"] == true
	}
	if out.Status != "ready" {
		return out
	}
	catalog, err := wire.Call(ctx, node, instancewire.Java, "java.catalog", uuid.NewString(), nil)
	var pd struct {
		Presets   []int
		Providers []provider
	}
	if err != nil || text(catalog, "os") != c.OS || !isX64(text(catalog, "arch")) || !decode(catalog, &pd) || pd.Providers == nil || pd.Presets == nil {
		out.Status, out.Reason = "unavailable", "节点未返回匹配的 JDK 目录，请核对 Java 插件后刷新"
		return out
	}
	out.ImageManaged = catalog["imageManaged"] == true
	if out.ImageManaged {
		out.Reason = "此节点的 JDK 由镜像提供。可绑定列表中已就绪的 JDK；需要其他版本时请更换镜像。"
	} else {
		known := map[string]string{"sponsor": "星辰全球下载源", "adoptium": "Eclipse Temurin", "azul": "Azul Zulu"}
		for _, p := range pd.Providers {
			label := known[p.ID]
			if label == "" {
				continue
			}
			p.Label = label
			p.Channels = slices.DeleteFunc(p.Channels, func(ch string) bool { return !((Target{p.ID, 1, ch}).valid()) })
			if len(p.Channels) != 0 {
				out.Providers = append(out.Providers, p)
			}
		}
		out.Presets = slices.DeleteFunc(pd.Presets, func(n int) bool { return n < 1 || n > 65535 })
	}
	rows, ok := javaInstallations(ctx, wire, node, c.OS, uuid.NewString())
	if !ok {
		out.Status, out.Reason = "unavailable", "读取节点已安装 JDK 失败，请刷新后重试"
		return out
	}
	out.Installations = rows
	if !out.ImageManaged && slices.ContainsFunc(rows, func(i installation) bool { return i.State == "ready" }) {
		out.UninstallReason = javaUninstallBlocked(ctx, wire, node, c)
		out.UninstallSupported = out.UninstallReason == ""
	}
	return out
}

func javaUninstallBlocked(ctx context.Context, wire *instancewire.Service, node string, caps instancewire.Caps) string {
	if state, reason := javaStatus(caps); state != "ready" {
		return reason
	}
	if !caps.DeclaresJavaUninstall() {
		return "节点尚不支持卸载受管 JDK，请更新 Java 和原生进程插件后刷新"
	}
	out, err := wire.Call(ctx, node, instancewire.Java, "java.uninstallProbe", uuid.NewString(), nil)
	if err != nil || out["ready"] != true {
		return "未能核实节点的 JDK 使用保护，请核对原生 Runner 版本和运行状态后刷新"
	}
	return ""
}

func javaInstallations(ctx context.Context, wire *instancewire.Service, node, platform, requestID string) ([]installation, bool) {
	list, err := wire.Call(ctx, node, instancewire.Java, "java.list", requestID, nil)
	var rows []map[string]any
	if err != nil || !decode(list["installations"], &rows) || rows == nil {
		return nil, false
	}
	out := make([]installation, 0, len(rows))
	for _, r := range rows {
		item, ok := decodeInstallation(r, platform)
		if !ok {
			return nil, false
		}
		out = append(out, item)
	}
	return out, true
}

func decodeInstallation(r map[string]any, platform string) (installation, bool) {
	var i installation
	if !decode(r, &i) || !isUUID(i.ID) {
		return i, false
	}
	if i.State == "unavailable" {
		return installation{ID: i.ID, State: i.State, Reason: "JDK 目录、清单或可执行文件未通过节点校验"}, true
	}
	i.OS, i.Arch = text(r, "os"), text(r, "arch")
	return i, i.State == "ready" && i.OS == platform && isX64(i.Arch) && jdkVersion.MatchString(i.Version) && (Target{i.Provider, i.Major, i.Channel}).valid()
}

func (s *Service) Catalog(ctx context.Context, node string, target Target) (CatalogMatch, error) {
	if !target.valid() {
		return CatalogMatch{}, invalid("请选择有效的 JDK 发行源、主版本和通道")
	}
	n, err := s.db.Node(ctx, node)
	if err != nil {
		return CatalogMatch{}, err
	}
	wire := s.wire.ForRegistration(n.Registration)
	caps, err := wire.Declarations(ctx, node)
	if err != nil {
		return CatalogMatch{}, err
	}
	if status, reason := javaStatus(caps); status != "ready" {
		return CatalogMatch{}, invalid(reason)
	}
	return resolveJava(ctx, wire, node, target)
}

func resolveJava(ctx context.Context, wire *instancewire.Service, node string, target Target) (CatalogMatch, error) {
	answer, err := wire.Call(ctx, node, instancewire.Java, "java.catalog", uuid.NewString(), target.input())
	if err != nil {
		if instancewire.DefiniteRejection(err) {
			return CatalogMatch{}, invalid("节点不支持所选 JDK 版本、发行源或通道，请刷新目录")
		}
		return CatalogMatch{}, unavailable("查询 JDK 资产失败，请核对节点联网插件和下载源后重试")
	}
	var found Target
	available, ok := answer["available"].(bool)
	archive := text(answer, "archive")
	if !ok || !decode(answer["target"], &found) || found != target || available && !archiveName.MatchString(archive) {
		return CatalogMatch{}, unavailable("JDK 资产回执与所选目标不符，请刷新后重试")
	}
	if !available {
		archive = ""
	}
	return CatalogMatch{Available: available, Archive: archive}, nil
}

func (s *Service) readDocker(ctx context.Context, wire *instancewire.Service, n store.Node, c instancewire.Caps) dockerView {
	d := dockerView{Mirrors: []string{}, Images: []projectImage{}}
	if c.OS != "linux" || !isX64(c.Architecture) {
		d.Status, d.Reason = "unsupportedPlatform", "项目镜像仅支持 Linux x86_64"
		return d
	}
	if !c.DeclaresDockerInstall() {
		d.Status, d.Reason = c.EnvironmentPluginState(instancewire.Docker)
		return d
	}
	probe, err := wire.Call(ctx, n.ID, instancewire.Docker, "engine.probe", uuid.NewString(), nil)
	state := text(probe, "status")
	if err != nil || state != "ready" || probe["ready"] != true {
		reasons := map[string]string{"permissionDenied": "Agent 没有访问 Docker Engine 的权限，请从本机安装入口核对授权", "notRunning": "未检测到运行中的 Docker Engine，请检查本机服务", "notDetected": "未检测到标准 Docker 安装，请在本机安装或检查自定义配置", "timeout": "等待 Docker Engine 超时，请检查本机服务后刷新"}
		d.Status, d.Reason = state, reasons[state]
		if d.Reason == "" {
			d.Status, d.Reason = "unavailable", "无法核实 Docker Engine 状态，请检查本机服务和插件"
		}
		return d
	}
	if probe["linuxAmd64"] != true {
		d.Status, d.Reason = "unsupportedPlatform", "Docker Engine 未确认支持 linux/amd64"
		return d
	}
	d.engine = text(probe, "engineId")
	if d.engine == "" {
		d.Status, d.Reason = "unavailable", "Docker Engine 未返回稳定身份，请重新检测"
		return d
	}
	var mirrors []string
	if decode(probe["registryMirrors"], &mirrors) {
		for _, m := range mirrors {
			u, err := url.Parse(m)
			if err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" && u.User == nil && u.RawQuery == "" && u.Fragment == "" && (u.Path == "" || u.Path == "/") {
				d.Mirrors = append(d.Mirrors, m)
			}
		}
	}
	local, err := wire.Call(ctx, n.ID, instancewire.Docker, "image.list", uuid.NewString(), nil)
	var rows []struct {
		ID   string   `json:"id"`
		Tags []string `json:"tags"`
	}
	if err != nil || !decode(local["images"], &rows) || rows == nil {
		d.Status, d.Reason = "unavailable", "读取 Docker 本地镜像失败，请刷新后重试"
		return d
	}
	// 缺少镜像 ID 或标签列表时，不能将「读不到」当作卸载后「已不存在」。
	for _, r := range rows {
		if !imageDigest.MatchString(r.ID) || r.Tags == nil || slices.Contains(r.Tags, "") {
			d.Status, d.Reason = "unavailable", "Docker 本地镜像清单不完整，请刷新后重试"
			return d
		}
	}
	d.Status = "ready"
	d.UpdateSupported = c.DeclaresDockerUpdate()
	d.RemoveSupported = c.DeclaresDockerRemove()
	d.Images = slices.Clone(images)
	for i := range d.Images {
		image := &d.Images[i]
		for _, r := range rows {
			if !slices.ContainsFunc(r.Tags, func(tag string) bool { return sameDockerTag(tag, image.Reference) }) {
				continue
			}
			image.Status, image.ImageID = "tagPresent", r.ID
			verified, e := s.db.LastEnvironmentImage(ctx, n.Registration, "docker:"+image.ID)
			if e != nil && !errors.Is(e, sql.ErrNoRows) {
				s.logger.Error("读取本地镜像核验记录失败")
			}
			if e == nil {
				op, e := readOperation(verified)
				if e == nil && op.Action != "remove" && op.Engine == d.engine && op.ImageID == r.ID {
					image.Status, image.Digests = "installed", op.Digests
				}
			}
			break
		}
	}
	return d
}

func sameDockerTag(a, b string) bool {
	normalize := func(ref string) string {
		head, rest, qualified := strings.Cut(ref, "/")
		if qualified && (strings.ContainsAny(head, ".:") || head == "localhost") {
			if head != "docker.io" && head != "index.docker.io" {
				return ref
			}
			ref = rest
		}
		if !strings.Contains(ref, "/") {
			ref = "library/" + ref
		}
		return "docker.io/" + ref
	}
	return normalize(a) == normalize(b)
}
