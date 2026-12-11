package ports

import (
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

var variableName = regexp.MustCompile(`^\{gsm_port([1-9][0-9]{0,4})(?:_(tcp|udp))?\}$`)

func parseVariable(raw string) (int, Mask, bool) {
	parts := variableName.FindStringSubmatch(raw)
	if parts == nil {
		return 0, 0, false
	}
	n, _ := strconv.Atoi(parts[1])
	if n > MaxPort {
		return 0, 0, false
	}
	m := Both
	switch parts[2] {
	case "tcp":
		m = TCP
	case "udp":
		m = UDP
	}
	return n, m, true
}

// 只识别保留前缀，不解释其他花括号、转义、环境变量或 Shell。
func walkVariables(command string, replace func(string, int, Mask) (string, error)) (string, error) {
	var result strings.Builder
	for {
		i := strings.Index(command, "{gsm_port")
		if i < 0 {
			result.WriteString(command)
			return result.String(), nil
		}
		result.WriteString(command[:i])
		command = command[i:]
		end := strings.IndexByte(command, '}')
		if end < 0 || end > len("{gsm_port65535_tcp}")-1 {
			return "", invalid("启动命令的端口变量未闭合或格式无效；请使用 {gsm_portN}、{gsm_portN_tcp} 或 {gsm_portN_udp}，N 为 1–65535 且无前导零")
		}
		raw := command[:end+1]
		n, m, ok := parseVariable(raw)
		if !ok {
			return "", invalid("启动命令的端口变量格式无效；编号须为 1–65535 且无前导零")
		}
		value, err := replace(raw, n, m)
		if err != nil {
			return "", err
		}
		result.WriteString(value)
		command = command[end+1:]
	}
}

func variable(n int, m Mask) string {
	suffix := ""
	if m == TCP {
		suffix = "_tcp"
	}
	if m == UDP {
		suffix = "_udp"
	}
	return "{gsm_port" + strconv.Itoa(n) + suffix + "}"
}

type Mapping struct {
	Container int
	Host      int
	Protocol  Mask
}

type Saved struct {
	Assignments []Assignment `json:",omitempty"`
	Auto        []Mapping    `json:",omitempty"`
	Template    *string      `json:",omitempty"`
	Digest      string       `json:",omitempty"`
}

type Plan struct {
	Preview
	Config map[string]any
	Saved  Saved
}

type request struct {
	mask   Mask
	strict bool
}

type row struct {
	cfg  map[string]any
	m    Mapping
	auto bool
}

func portNumber(raw any) int {
	var n int
	switch v := raw.(type) {
	case int:
		n = v
	case float64:
		if v < 1 || v > MaxPort || math.Trunc(v) != v {
			return 0
		}
		n = int(v)
	default:
		return 0
	}
	if n < 1 || n > MaxPort {
		return 0
	}
	return n
}

func dockerRows(config map[string]any) ([]row, error) {
	if config["mode"] != "docker" {
		return nil, nil
	}
	raw, present := config["ports"]
	if !present {
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, invalid("Docker 端口映射须为列表")
	}
	rows := make([]row, 0, len(items))
	for i, v := range items {
		m, ok := v.(map[string]any)
		if !ok {
			return nil, invalid("第 %d 条 Docker 端口映射不是对象", i+1)
		}
		protocol := TCP
		if p, ok := m["protocol"]; ok {
			switch p {
			case "tcp":
			case "udp":
				protocol = UDP
			default:
				return nil, invalid("第 %d 条 Docker 映射的协议须为 TCP 或 UDP", i+1)
			}
		}
		auto, valid := m["autoHostPort"].(bool)
		if _, present := m["autoHostPort"]; present && !valid {
			return nil, invalid("第 %d 条 Docker 映射的自动分配开关须为布尔值", i+1)
		}
		host, container := portNumber(m["hostPort"]), portNumber(m["containerPort"])
		if container == 0 || !auto && host == 0 {
			return nil, invalid("第 %d 条 Docker 映射的手动宿主端口和容器端口须为 1–65535", i+1)
		}
		if _, present := m["hostPort"]; auto && present {
			return nil, invalid("第 %d 条 Docker 映射已启用自动分配，请不要同时提交手动宿主端口", i+1)
		}
		rows = append(rows, row{maps.Clone(m), Mapping{container, host, protocol}, auto})
	}
	return rows, nil
}

func IsMapping(row map[string]any, m Mapping) bool {
	protocol := TCP
	if row["protocol"] == "udp" {
		protocol = UDP
	}
	return portNumber(row["containerPort"]) == m.Container && portNumber(row["hostPort"]) == m.Host && protocol == m.Protocol
}

// DockerBindings 记录已知 Docker 配置占用；节点并不报告未纳管进程的绑定情况。
func DockerBindings(config map[string]any) map[int]Mask {
	out := map[int]Mask{}
	rows, err := dockerRows(config)
	if err != nil {
		return out
	}
	for _, r := range rows {
		if r.m.Host != 0 {
			out[r.m.Host] |= r.m.Protocol
		}
	}
	return out
}

// Build 在一个一致的池快照上规划；blocked 只包含不能由此实例使用的数字。
func Build(config map[string]any, pool Pool, blocked map[int]bool, old Saved, changes []Change) (Plan, error) {
	var out Plan
	out.Config = maps.Clone(config)
	out.Warnings = []string{}
	space := pool.Space()
	groups := map[int]request{}
	command, hasCommand := config["startCommand"].(string)
	if _, present := config["startCommand"]; present && !hasCommand {
		return out, invalid("启动命令必须是文本")
	}
	_, err := walkVariables(command, func(raw string, n int, m Mask) (string, error) {
		g := groups[n]
		g.mask |= m
		g.strict = g.strict || m == Both
		groups[n] = g
		return raw, nil
	})
	if err != nil {
		return out, err
	}
	rows, err := dockerRows(config)
	if err != nil {
		return out, err
	}
	auto := map[int]Mask{}
	for _, r := range rows {
		if !r.auto {
			continue
		}
		n, m := r.m.Container, r.m.Protocol
		if auto[n]&m != 0 {
			return out, invalid("同一容器端口 %d 的同协议映射只能启用一次自动分配；额外映射请手动填写宿主端口", n)
		}
		auto[n] |= m
		g := groups[n]
		g.mask |= m
		groups[n] = g
	}
	oldByPort := map[int]Assignment{}
	for _, a := range old.Assignments {
		a.Variables = slices.Clone(a.Variables)
		oldByPort[a.Port] = a
	}
	byPort := maps.Clone(oldByPort)
	used := map[int]bool{}
	touched := map[int]bool{}
	remove, replacements := map[int]bool{}, map[int]int{}
	for _, c := range changes {
		a, exists := oldByPort[c.Port]
		if !exists || touched[c.Port] {
			return out, invalid("端口 %d 未分配给此实例，或在同一次请求中重复修改", c.Port)
		}
		touched[c.Port] = true
		if c.Release && c.ReplacementPort != nil {
			return out, invalid("不能同时释放和替换端口 %d", c.Port)
		}
		if c.Purpose != nil {
			text := strings.TrimSpace(*c.Purpose)
			if len([]rune(text)) > 120 || strings.IndexFunc(text, unicode.IsControl) >= 0 {
				return out, invalid("端口用途不能超过 120 个字符或包含控制字符")
			}
			a.Purpose = text
		}
		if c.ReplacementPort != nil {
			n := *c.ReplacementPort
			if n < 1 || n > MaxPort || space[n] == 0 {
				return out, invalid("替换端口 %d 不在节点端口池内", n)
			}
			if blocked[n] || byPort[n].Port != 0 {
				return out, Conflict("替换端口 %d 已占用或待核查，请换一个端口", n)
			}
			if len(a.Variables) != 0 && space[n]&ProtocolMask(a.Protocols) != ProtocolMask(a.Protocols) {
				return out, invalid("替换端口 %d 不属于原变量需要的协议组", n)
			}
			replacements[c.Port], remove[c.Port] = n, true
			a.Port = n
			byPort[n] = a
		} else {
			byPort[c.Port] = a
			if c.Release {
				remove[c.Port] = true
			}
		}
	}
	for i := range rows {
		r := &rows[i]
		if r.auto {
			continue
		}
		n := r.m.Host
		if next := replacements[n]; next != 0 {
			n = next
			r.m.Host = next
		}
		used[n] = true // 池外的手动数字也不能被本请求的其它映射再次自动选中。
		if space[n] == 0 && oldByPort[n].Port == 0 {
			continue
		}
		if blocked[n] {
			return out, Conflict("宿主端口 %d 已被其他实例占用或待核查，请修改后重试", n)
		}
		a := byPort[n]
		a.Port = n
		a.Protocols = (ProtocolMask(a.Protocols) | r.m.Protocol).Names()
		byPort[n] = a
	}
	pinned := map[int]map[Mask]int{}
	for n, a := range byPort {
		if replacements[n] != 0 {
			continue
		}
		for _, raw := range a.Variables {
			id, m, ok := parseVariable(raw)
			if !ok || m == Both {
				continue
			}
			if pinned[id] == nil {
				pinned[id] = map[Mask]int{}
			}
			pinned[id][m] = n
		}
	}
	keys := slices.Sorted(maps.Keys(groups))
	slices.SortStableFunc(keys, func(a, b int) int {
		priority := func(n int) int {
			if groups[n].strict {
				return 0
			}
			if groups[n].mask == Both {
				return 1
			}
			return 2
		}
		return priority(a) - priority(b)
	})
	cursor := [4][2]int{}
	pick := func(mask Mask, exclusive bool) int {
		i := 0
		if exclusive {
			i = 1
		}
		for n := cursor[mask][i] + 1; n <= MaxPort; n++ {
			cursor[mask][i] = n
			if (space[n]&mask == mask && (!exclusive || space[n] == mask)) && !used[n] && !blocked[n] && byPort[n].Port == 0 {
				return n
			}
		}
		return 0
	}
	values := map[string]int{}
	bind := func(id int, m Mask, port int, split bool) {
		used[port] = true
		a := byPort[port]
		a.Port = port
		a.Protocols = (ProtocolMask(a.Protocols) | m).Names()
		a.Split = split
		for _, mask := range []Mask{TCP, UDP, Both} {
			if m&mask == mask {
				name := variable(id, mask)
				values[name] = port
				if !slices.Contains(a.Variables, name) {
					a.Variables = append(a.Variables, name)
				}
			}
		}
		byPort[port] = a
	}
	for _, id := range keys {
		g := groups[id]
		t, u := pinned[id][TCP], pinned[id][UDP]
		for _, item := range []struct {
			p int
			m Mask
		}{{t, TCP}, {u, UDP}} {
			if g.mask&item.m != 0 && item.p != 0 && blocked[item.p] {
				return out, Conflict("端口 %d 的原分配有冲突或待核查，不能继续保存", item.p)
			}
		}
		if g.mask == Both {
			shared := 0
			switch {
			case t != 0 && t == u:
				shared = t
			case t == 0 && u == 0:
				shared = pick(Both, false)
			case t == 0 && space[u]&Both == Both:
				shared = u
			case u == 0 && space[t]&Both == Both:
				shared = t
			}
			if shared != 0 {
				bind(id, Both, shared, false)
				continue
			}
			if g.strict {
				return out, Conflict("变量 %s 要求 TCP 与 UDP 使用同一空闲端口；请调整池、显式更换原分配，或改用各协议专用变量", variable(id, Both))
			}
		}
		for _, m := range []Mask{TCP, UDP} {
			if g.mask&m == 0 {
				continue
			}
			n := pinned[id][m]
			if n == 0 {
				n = pick(m, true)
			}
			if n == 0 {
				n = pick(m, false)
			}
			if n == 0 {
				return out, Conflict("节点的 %s 端口池未配置或没有空闲端口；编号 %d 未分配，请核对池和占用后重试", strings.ToUpper(m.Names()[0]), id)
			}
			bind(id, m, n, g.mask == Both)
		}
		if g.mask == Both {
			out.Warnings = append(out.Warnings, fmt.Sprintf("编号 %d 的协议端口已拆分，请使用 TCP/UDP 各自的连接地址和专用变量", id))
		}
	}
	for n := range remove {
		if used[n] {
			return out, invalid("端口 %d 仍被启动变量或 Docker 映射使用；请先移除引用，或明确更换端口", n)
		}
		delete(byPort, n)
	}
	if hasCommand && len(values) != 0 && strings.Contains(command, "{gsm_port") {
		value, err := walkVariables(command, func(raw string, _ int, _ Mask) (string, error) { return strconv.Itoa(values[raw]), nil })
		if err != nil {
			return out, err
		}
		out.Config["startCommand"] = value
		out.Saved.Template = &command
	}
	if len(rows) != 0 {
		updated := make([]any, 0, len(rows))
		for _, r := range rows {
			delete(r.cfg, "autoHostPort")
			if r.auto {
				r.m.Host = values[variable(r.m.Container, r.m.Protocol)]
				out.Saved.Auto = append(out.Saved.Auto, r.m)
			}
			r.cfg["hostPort"] = r.m.Host
			updated = append(updated, r.cfg)
		}
		out.Config["ports"] = updated
	}
	out.Assignments = []Assignment{}
	for _, n := range slices.Sorted(maps.Keys(byPort)) {
		a := byPort[n]
		slices.Sort(a.Variables)
		out.Assignments = append(out.Assignments, a)
	}
	out.Saved.Assignments = out.Assignments
	return out, nil
}
