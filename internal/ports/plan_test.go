package ports

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestPoolValidationAndConnectionHost(t *testing.T) {
	ok, err := (Pool{TCP: []Range{{65535, 65535}, {1, 1}}, UDP: []Range{{1, 65535}}, DisplayHost: " [2001:db8::2] "}).Normalize()
	if err != nil || ok.TCP[0].Start != 1 || ok.DisplayHost != "2001:db8::2" || ok.Space()[1] != Both || ok.Space()[65535] != Both || ok.Space()[2] != UDP {
		t.Fatal(ok, err)
	}
	for _, r := range [][]Range{{{0, 1}}, {{1, 65536}}, {{9, 8}}, {{1, 3}, {3, 5}}, {{1, 2}, {1, 2}}} {
		if _, err := (Pool{TCP: r}).Normalize(); !errors.Is(err, ErrInvalid) {
			t.Fatal(r, err)
		}
	}
	for _, h := range []string{"https://games.test", "games.test:25565", "example.com/path", "[::1]:443", "fe80::1%eth0", "a..b", "a_1.test", "-a.test"} {
		if _, err := NormalizeHost(h); !errors.Is(err, ErrInvalid) {
			t.Fatal(h, err)
		}
	}
	for _, row := range []struct {
		configured, endpoint, want string
		fallback                   bool
	}{
		{"games.test", "https://127.3.5.7:443/agent", "games.test", false},
		{"", "http://127.99.1.2:9090", "", true},
		{"", "https://[::1]:443/agent", "", true},
		{"", "https://[2001:db8::1]:12", "2001:db8::1", false},
		{"", "https://remote.test:12/agent", "remote.test", false},
		{"", "https://192.0.2.99:12/agent", "192.0.2.99", false},
	} {
		if got, fallback := ConnectionHost(row.configured, row.endpoint); got != row.want || fallback != row.fallback {
			t.Fatal(row, got, fallback)
		}
	}
}

func TestNativeAllocationStrictAndSpecialized(t *testing.T) {
	p := Pool{TCP: []Range{{10, 11}}, UDP: []Range{{11, 12}}}
	cmd := `"a b" "" '{gsm_port65535}' {gsm_port65535} --t={gsm_port2_tcp} --u={gsm_port2_udp} ${UNCHANGED}`
	plan, err := Build(map[string]any{"mode": "pty", "startCommand": cmd}, p, nil, Saved{}, nil)
	if err != nil || plan.Config["startCommand"] != `"a b" "" '11' 11 --t=10 --u=12 ${UNCHANGED}` || len(plan.Assignments) != 3 || len(plan.Warnings) != 1 || *plan.Saved.Template != cmd || !plan.Assignments[0].Split || plan.Assignments[1].Split || !plan.Assignments[2].Split {
		t.Fatal(plan, err)
	}
	if _, err := Build(map[string]any{"startCommand": "srv {gsm_port1}"}, p, map[int]bool{11: true}, Saved{}, nil); !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "专用") {
		t.Fatal(err)
	}
	for _, bad := range []string{"{gsm_port01}", "{gsm_port0}", "{gsm_port65536}", "{gsm_port1_UDP}", "{gsm_port1", "{gsm_port2_bad}"} {
		if _, err := Build(map[string]any{"startCommand": "srv " + bad}, p, nil, Saved{}, nil); !errors.Is(err, ErrInvalid) {
			t.Fatal(bad, err)
		}
	}
	old := map[string]any{"mode": "native", "program": "srv", "args": []any{"{gsm_port1}", "two words", ""}}
	plain, err := Build(old, p, nil, Saved{}, nil)
	if err != nil || !reflect.DeepEqual(plain.Config, old) || len(plain.Assignments) != 0 {
		t.Fatal(plain, err)
	}
}

func autoRow(n int, proto string) any {
	return map[string]any{"containerPort": n, "protocol": proto, "autoHostPort": true}
}
func manualRow(n, host int, proto string) any {
	return map[string]any{"containerPort": n, "hostPort": host, "protocol": proto}
}

func TestDockerPairUsesContainerPortAndStableReferences(t *testing.T) {
	p := Pool{TCP: []Range{{31, 34}}, UDP: []Range{{31, 34}}}
	cfg := map[string]any{"mode": "docker", "ports": []any{autoRow(25566, "udp"), autoRow(25565, "tcp"), autoRow(25566, "tcp"), autoRow(25565, "udp"), manualRow(25567, 65000, "udp")}, "startCommand": "--listen {gsm_port25565} --query {gsm_port25566_udp}"}
	plan, err := Build(cfg, p, nil, Saved{}, nil)
	if err != nil || len(plan.Assignments) != 2 || len(plan.Warnings) != 0 || plan.Config["startCommand"] != "--listen 31 --query 32" {
		t.Fatal(plan, err)
	}
	for i, n := range []int{32, 31, 32, 31, 65000} {
		m := plan.Config["ports"].([]any)[i].(map[string]any)
		if m["hostPort"] != n || m["autoHostPort"] != nil {
			t.Fatal(m)
		}
	}
	edited := map[string]any{"mode": "docker", "startCommand": "--query {gsm_port25566_udp}"}
	purpose := "查询端口"
	next, err := Build(edited, p, nil, plan.Saved, []Change{{Port: 31, Release: true}, {Port: 32, ReplacementPort: new(34), Purpose: &purpose}})
	if err != nil || len(next.Assignments) != 1 || next.Assignments[0].Port != 34 || next.Assignments[0].Purpose != purpose || next.Config["startCommand"] != "--query 34" {
		t.Fatal(next, err)
	}
	if _, err := Build(edited, p, nil, plan.Saved, []Change{{Port: 32, ReplacementPort: new(0)}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("显式填写零不是省略换号", err)
	}
	if _, err := Build(cfg, p, nil, plan.Saved, []Change{{Port: 31, Release: true}}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	plain, err := Build(map[string]any{"mode": "docker", "ports": []any{manualRow(25567, 65000, "udp"), manualRow(25568, 31, "udp")}}, Pool{TCP: p.TCP}, nil, Saved{}, nil)
	if err != nil || len(plain.Assignments) != 1 || plain.Assignments[0].Port != 31 || !reflect.DeepEqual(plain.Assignments[0].Protocols, []string{"udp"}) {
		t.Fatal(plain, err)
	}
	if _, err := Build(cfg, p, map[int]bool{31: true, 32: true, 33: true, 34: true}, Saved{}, nil); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestDockerSplitOnlyForPairedMappings(t *testing.T) {
	p := Pool{TCP: []Range{{100, 101}}, UDP: []Range{{200, 201}}}
	cfg := map[string]any{"mode": "docker", "ports": []any{autoRow(400, "udp"), autoRow(500, "tcp"), autoRow(400, "tcp"), autoRow(600, "udp")}, "startCommand": "{gsm_port400_tcp} {gsm_port400_udp}"}
	plan, err := Build(cfg, p, nil, Saved{}, nil)
	if err != nil || len(plan.Assignments) != 4 || len(plan.Warnings) != 1 || plan.Config["startCommand"] != "100 200" {
		t.Fatal(plan, err)
	}
	for _, a := range plan.Assignments {
		if a.Split != (a.Port == 100 || a.Port == 200) {
			t.Fatal(a)
		}
	}
	if _, err := Build(cfg, Pool{TCP: p.TCP}, nil, Saved{}, nil); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}
