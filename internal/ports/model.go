// Package ports 实现面板端口池与配置解析，不依赖数据库或节点。
package ports

import (
	"cmp"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"
)

const MaxPort = 65535

const (
	Available   = "available"
	Reserved    = "reserved"
	Assigned    = "assigned"
	NeedsReview = "needsReview"
)

var (
	ErrInvalid  = errors.New("端口配置无效")
	ErrConflict = errors.New("端口配置或占用已变化")
)

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w：%s", ErrInvalid, fmt.Sprintf(format, args...))
}

func Conflict(format string, args ...any) error {
	return fmt.Errorf("%w：%s", ErrConflict, fmt.Sprintf(format, args...))
}

type Mask uint8

const (
	TCP Mask = 1 << iota
	UDP
	Both = TCP | UDP
)

func (m Mask) Names() []string {
	out := []string{}
	if m&TCP != 0 {
		out = append(out, "tcp")
	}
	if m&UDP != 0 {
		out = append(out, "udp")
	}
	return out
}

func ProtocolMask(names []string) Mask {
	var m Mask
	for _, name := range names {
		switch name {
		case "tcp":
			m |= TCP
		case "udp":
			m |= UDP
		}
	}
	return m
}

type Range struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type Pool struct {
	Version     int64   `json:"version"`
	TCP         []Range `json:"tcp"`
	UDP         []Range `json:"udp"`
	DisplayHost string  `json:"displayHost"`
}

func (p Pool) Normalize() (Pool, error) {
	for _, group := range []struct {
		name   string
		ranges *[]Range
	}{{"TCP", &p.TCP}, {"UDP", &p.UDP}} {
		r := append([]Range{}, (*group.ranges)...)
		if len(r) > MaxPort {
			return p, invalid("%s 范围段过多，请合并相邻范围", group.name)
		}
		slices.SortFunc(r, func(a, b Range) int { return cmp.Compare(a.Start, b.Start) })
		for i, span := range r {
			if span.Start < 1 || span.End > MaxPort || span.Start > span.End {
				return p, invalid("%s 范围 %d–%d 无效；起止须为 1–65535 且起点不晚于终点", group.name, span.Start, span.End)
			}
			if i != 0 && span.Start <= r[i-1].End {
				return p, invalid("%s 范围有重叠，请修改后保存", group.name)
			}
		}
		*group.ranges = r
	}
	var err error
	p.DisplayHost, err = NormalizeHost(p.DisplayHost)
	return p, err
}

func (p Pool) Space() *[MaxPort + 1]Mask {
	out := new([MaxPort + 1]Mask)
	for _, group := range []struct {
		mask   Mask
		ranges []Range
	}{{TCP, p.TCP}, {UDP, p.UDP}} {
		for _, r := range group.ranges {
			for n := r.Start; n <= r.End; n++ {
				out[n] |= group.mask
			}
		}
	}
	return out
}

func NormalizeHost(raw string) (string, error) {
	host := strings.TrimSpace(raw)
	if host == "" {
		return "", nil
	}
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		addr, err := netip.ParseAddr(host[1 : len(host)-1])
		if err == nil && addr.Is6() && addr.Zone() == "" {
			return addr.String(), nil
		}
		return "", invalid("方括号内必须是未带作用域或端口的 IPv6 地址")
	}
	if addr, err := netip.ParseAddr(host); err == nil && addr.Zone() == "" {
		return addr.String(), nil
	}
	labels := strings.Split(strings.TrimSuffix(host, "."), ".")
	if len(host) <= 253 {
		valid := true
		for _, label := range labels {
			if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' || strings.IndexFunc(label, func(r rune) bool {
				return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-')
			}) >= 0 {
				valid = false
				break
			}
		}
		if valid {
			return strings.ToLower(host), nil
		}
	}
	return "", invalid("对外显示地址只接受主机名或 IP，不含协议、路径和管理端口；国际化域名请填写 ASCII 形式")
}

// ConnectionHost 只提取显示用途的主机，不修改节点接入配置。
func ConnectionHost(display, endpoint string) (string, bool) {
	if display != "" {
		return display, false
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", false
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil && ip.Unmap().IsLoopback() {
		return "", true
	}
	return host, false
}

type Assignment struct {
	Port      int      `json:"port"`
	Protocols []string `json:"protocols"`
	Variables []string `json:"variables,omitempty"`
	Purpose   string   `json:"purpose,omitempty"`
	Split     bool     `json:"split,omitempty"`
}

type Connection struct {
	Port      int      `json:"port"`
	Protocols []string `json:"protocols"`
	Purpose   string   `json:"purpose,omitempty"`
	Split     bool     `json:"split,omitempty"`
	Host      string   `json:"host,omitempty"`
	PanelHost bool     `json:"panelHost,omitempty"`
}

type Change struct {
	Port            int     `json:"port"`
	Release         bool    `json:"release,omitempty"`
	Purpose         *string `json:"purpose,omitempty"`
	ReplacementPort *int    `json:"replacementPort,omitempty"`
}

type Preview struct {
	Assignments []Assignment `json:"assignments"`
	Warnings    []string     `json:"warnings"`
}

type Row struct {
	Port          int      `json:"port"`
	PoolProtocols []string `json:"poolProtocols"`
	Protocols     []string `json:"protocols"`
	Status        string   `json:"status"`
	InstanceID    string   `json:"instanceId,omitempty"`
	InstanceName  string   `json:"instanceName,omitempty"`
	OperationID   string   `json:"operationId,omitempty"`
	Purpose       string   `json:"purpose,omitempty"`
}

type Page struct {
	Items    []Row `json:"items"`
	Page     int   `json:"page"`
	PageSize int   `json:"pageSize"`
	Total    int   `json:"total"`
}
