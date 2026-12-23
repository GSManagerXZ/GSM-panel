package instances

import (
	"context"
	"fmt"
	"net/netip"
	"slices"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/ports"
)

type TunnelPort struct {
	Protocol  string `json:"protocol"`
	LocalPort int    `json:"localPort"`
	Purpose   string `json:"purpose,omitempty"`
	Verified  bool   `json:"verified"`
	Address   string `json:"-"`
}

func (s *Service) TunnelInstance(ctx context.Context, a Actor, id string) (Record, error) {
	return s.authorized(ctx, a, id, false)
}

// WithTunnelInstance 与实例配置/删除共用原锁；只有发布/重新开启要求当前定义空闲。
func (s *Service) WithTunnelInstance(ctx context.Context, a Actor, id string, publish bool, run func(Record) error) error {
	defer s.lock(id)()
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return err
	}
	if r.Deleting || r.RemoteID == "" {
		return ErrConflict
	}
	if publish {
		if expiredAt(r, s.now()) {
			return fmt.Errorf("%w：实例已到期，不能发布穿透", ErrConflict)
		}
		if err := s.ensureInstanceIdle(ctx, id); err != nil {
			return err
		}
	}
	return run(r)
}

func (s *Service) TunnelPorts(ctx context.Context, r Record) ([]TunnelPort, bool, error) {
	p, err := s.freshInstance(ctx, r)
	if err != nil {
		return nil, false, err
	}
	return tunnelPorts(r, p)
}

func tunnelPorts(r Record, p instancewire.Snapshot) (out []TunnelPort, custom bool, err error) {
	out = []TunnelPort{}
	if p.Config == nil || catalogProvider(p.Mode) == "" || r.Provider != "" && catalogProvider(p.Mode) != r.Provider {
		return out, false, fmt.Errorf("%w：节点尚未确认实例网络与运行配置", ErrConflict)
	}
	add := func(port int, protocol, address, purpose string, verified bool) {
		if port < 1 || port > ports.MaxPort || slices.ContainsFunc(out, func(v TunnelPort) bool { return v.LocalPort == port && v.Protocol == protocol && v.Address == address }) {
			return
		}
		out = append(out, TunnelPort{LocalPort: port, Protocol: protocol, Address: address, Purpose: purpose, Verified: verified})
	}
	if p.Mode == "docker" && p.Config["networkMode"] != "host" {
		if p.State == "unknown" || p.State == "starting" || p.State == "stopping" {
			return out, false, fmt.Errorf("%w：未核实 Docker 桥接发布配置，请等节点完成对账", ErrConflict)
		}
		rows, _ := p.Config["ports"].([]any)
		for _, raw := range rows {
			row, _ := raw.(map[string]any)
			port, _ := row["hostPort"].(float64)
			if port < 1 || port > ports.MaxPort || port != float64(int(port)) {
				continue
			}
			address, _ := row["hostIp"].(string)
			switch address {
			case "", "0.0.0.0":
				address = "127.0.0.1"
			case "::":
				address = "::1"
			default:
				if ip, e := netip.ParseAddr(address); e != nil || ip.Zone() != "" {
					continue
				}
			}
			protocol, _ := row["protocol"].(string)
			if protocol == "" {
				protocol = "tcp"
			}
			if protocol == "tcp" || protocol == "udp" {
				add(int(port), protocol, address, "Docker 宿主端口", true)
			}
		}
		return out, false, nil
	}
	if r.Ports != nil && r.Ports.Digest != "" {
		if digest, e := catalogConfigDigest(r.Mode, p.Config); e == nil && digest == r.Ports.Digest {
			for _, a := range r.Ports.Assignments {
				for _, protocol := range a.Protocols {
					add(a.Port, protocol, "127.0.0.1", a.Purpose, true)
				}
			}
		}
	}
	if len(out) == 0 {
		if edition, _, ok := minecraftSavePreset(r.GamePresetID); ok {
			port, protocol := 25565, "tcp"
			if edition == "bedrock" {
				port, protocol = 19132, "udp"
			}
			add(port, protocol, "127.0.0.1", "Minecraft 预设端口（未核实）", false)
		}
	}
	return out, true, nil
}

func (s *Service) checkTunnelsRevoked(ctx context.Context, id string) error {
	active, err := s.db.HasGuardedTunnels(ctx, id)
	if err != nil {
		return err
	}
	if active {
		return tunnelRevocationNeeded()
	}
	return nil
}

func tunnelRevocationNeeded() error {
	return fmt.Errorf("%w：实例还有已开启或结果待核对的穿透；请先关闭并确认撤销", ErrConflict)
}

func tunnelDestinationChanged(old, next map[string]any) bool {
	projection := func(fields map[string]any) (string, error) {
		out := map[string]any{}
		for _, key := range []string{"mode", "networkMode", "ports", "startCommand", "program", "args", "workingDir", "image", "env", "mounts"} {
			if value := fields[key]; value != nil {
				out[key] = value
			}
		}
		return catalogConfigDigest(catalogString(fields, "mode"), out)
	}
	a, e := projection(old)
	b, f := projection(next)
	return e != nil || f != nil || a != b
}
