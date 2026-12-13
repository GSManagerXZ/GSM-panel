package instancewire

import (
	"context"
	"fmt"
	"math"
	"slices"

	"github.com/google/uuid"
)

type Snapshot struct {
	ID, Name, State, RunID, RunMode, Mode string
	Revision                              int64
	Config                                map[string]any
	Terminal, RunManagedStdin             bool
}

func wireString(data map[string]any, field string) string {
	value, _ := data[field].(string)
	return value
}

func validID(s string) bool {
	id, err := uuid.Parse(s)
	return err == nil && id != uuid.Nil && id.String() == s
}

func providerMode(provider, mode string) bool {
	return provider == Native && (mode == "native" || mode == "pty") || provider == Docker && mode == "docker"
}

var states = []string{"stopped", "starting", "running", "stopping", "exited", "unknown"}

// DecodeSnapshot 解析 instance.get/save 的直出对象，以及 instance.list 中的每一项。
func DecodeSnapshot(provider string, out map[string]any) (Snapshot, error) {
	s := Snapshot{ID: wireString(out, "instanceId"), Name: wireString(out, "name"), State: wireString(out, "state")}
	s.Config, _ = out["config"].(map[string]any)
	s.Mode = wireString(s.Config, "mode")
	rev, ok := out["revision"].(float64)
	// Protobuf Struct 仅传 double；拒绝在传输中可能已经被舍入的版本。
	if !validID(s.ID) || s.Name == "" || !slices.Contains(states, s.State) || !providerMode(provider, s.Mode) ||
		!ok || math.Trunc(rev) != rev || rev < 1 || rev >= 1<<53 {
		return Snapshot{}, fmt.Errorf("%s 实例回执的身份、模式、状态或配置版本无效", provider)
	}
	s.Revision = int64(rev)
	if env, present := s.Config["environmentId"]; present && (provider != Native || env != nil && !validID(wireString(s.Config, "environmentId"))) {
		return Snapshot{}, fmt.Errorf("%s 实例回执的运行环境引用无效", provider)
	}
	if raw := out["run"]; raw != nil {
		run, ok := raw.(map[string]any)
		s.RunID, s.RunMode = wireString(run, "runId"), wireString(run, "mode")
		runState := wireString(run, "state")
		if !ok || !validID(s.RunID) || !providerMode(provider, s.RunMode) || !slices.Contains(states, runState) {
			return Snapshot{}, fmt.Errorf("%s 实例回执的运行代次无效", provider)
		}
		if (s.State == "stopped" || s.State == "exited") && runState != "stopped" && runState != "exited" {
			return Snapshot{}, fmt.Errorf("%s 实例状态与原运行代次的退出状态不符", provider)
		}
		terminal, _ := run["terminalCapable"].(bool)
		s.RunManagedStdin, _ = run["managedStdin"].(bool)
		s.Terminal = s.State == "running" && runState == "running" && (s.RunMode == "docker" || s.RunMode == "pty" && terminal)
	}
	if (s.State == "running" || s.State == "stopping") && s.RunID == "" {
		return Snapshot{}, fmt.Errorf("%s 实例的运行状态缺少代次编号", provider)
	}
	return s, nil
}

func (s *Service) List(ctx context.Context, node, provider string) ([]Snapshot, error) {
	out, err := s.Call(ctx, node, provider, "instance.list", newRequestID(), nil)
	if err != nil {
		return nil, err
	}
	return decodeList(provider, out)
}

func decodeList(provider string, out map[string]any) ([]Snapshot, error) {
	items, ok := out["instances"].([]any)
	if !ok {
		return nil, fmt.Errorf("%s 返回的实例列表格式无效", provider)
	}
	result := make([]Snapshot, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		raw, _ := item.(map[string]any)
		entry, err := DecodeSnapshot(provider, raw)
		if err != nil {
			return nil, err
		}
		if seen[entry.ID] {
			return nil, fmt.Errorf("%s 返回了重复的实例编号", provider)
		}
		seen[entry.ID] = true
		result = append(result, entry)
	}
	return result, nil
}

func (s *Service) Get(ctx context.Context, node, provider, id string) (Snapshot, error) {
	out, err := s.Call(ctx, node, provider, "instance.get", newRequestID(), map[string]any{"instanceId": id})
	if err != nil {
		return Snapshot{}, err
	}
	result, err := DecodeSnapshot(provider, out)
	if err == nil && result.ID != id {
		return Snapshot{}, fmt.Errorf("%s 实例回执的编号与请求不符", provider)
	}
	return result, err
}
