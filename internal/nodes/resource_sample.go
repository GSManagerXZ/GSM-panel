package nodes

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"
	"unicode"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
)

const resourceMaxAge = 12 * time.Second

type resourceCore struct {
	ID           string   `json:"id"`
	UsagePercent *float64 `json:"usagePercent"`
}

type memoryModule struct {
	PartNumber         *string `json:"partNumber"`
	Type               *string `json:"type"`
	CapacityBytes      *string `json:"capacityBytes"`
	SpeedMTs           *int    `json:"speedMTs"`
	ConfiguredSpeedMTs *int    `json:"configuredSpeedMTs"`
}

type resourceSample struct {
	CPU struct {
		Model        *string        `json:"model"`
		UsagePercent *float64       `json:"usagePercent"`
		Cores        []resourceCore `json:"cores"`
	} `json:"cpu"`
	Memory struct {
		TotalBytes     *string        `json:"totalBytes"`
		AvailableBytes *string        `json:"availableBytes"`
		UsedBytes      *string        `json:"usedBytes"`
		Modules        []memoryModule `json:"modules"`
	} `json:"memory"`
	Network struct {
		Receive *string `json:"receiveBytesPerSecond"`
		Send    *string `json:"sendBytesPerSecond"`
	} `json:"network"`
	Disk struct {
		Read  *string `json:"readBytesPerSecond"`
		Write *string `json:"writeBytesPerSecond"`
	} `json:"disk"`
}

type resourceReading struct {
	state            string
	generation       uuid.UUID
	pluginGeneration uint64
	sequence         uint64
	at               time.Time
	sample           *resourceSample
}

func decodeResource(reply *pb.InvokeReply, at time.Time) resourceReading {
	if reply.GetOutput() == nil {
		return resourceReading{state: "failed"}
	}
	data, err := protojson.Marshal(reply.GetOutput())
	var payload struct {
		State      string `json:"state"`
		Generation string `json:"sampleGeneration"`
		Sequence   string `json:"sequence"`
		AgeMs      *int64 `json:"ageMs"`
		resourceSample
		Issues []json.RawMessage `json:"issues"`
	}
	if err != nil || json.Unmarshal(data, &payload) != nil {
		return resourceReading{state: "failed"}
	}
	generation, err := uuid.Parse(payload.Generation)
	sequence, ok := resourceUint(&payload.Sequence)
	if err != nil || generation == uuid.Nil || !ok {
		return resourceReading{state: "failed"}
	}
	r := resourceReading{generation: generation, sequence: sequence, pluginGeneration: reply.GetGeneration()}
	switch {
	case payload.State == "waiting" && sequence == 0 && payload.AgeMs == nil:
		r.state = "waiting"
	case payload.State != "sampled" || sequence == 0 || payload.AgeMs == nil || *payload.AgeMs < 0:
		r.state = "failed"
	case *payload.AgeMs > resourceMaxAge.Milliseconds():
		r.state = "stale"
	default:
		r.sample = &payload.resourceSample
		r.sample.clean()
		r.at = at.Add(-time.Duration(*payload.AgeMs) * time.Millisecond)
		point := r.sample.point(r.at)
		switch {
		case !resourcePointPresent(point) && len(payload.Issues) != 0:
			r.state = "failed"
		case point.CPUUsagePercent == nil || point.MemoryUsagePercent == nil || point.ReceiveBytesPerSecond == nil || point.SendBytesPerSecond == nil || point.ReadBytesPerSecond == nil || point.WriteBytesPerSecond == nil || len(payload.Issues) != 0:
			r.state = "partial"
		default:
			r.state = "available"
		}
	}
	return r
}

func (s *resourceSample) clean() {
	s.CPU.Model = resourceText(s.CPU.Model)
	s.CPU.UsagePercent = resourcePercent(s.CPU.UsagePercent)
	cores := make([]resourceCore, 0, min(len(s.CPU.Cores), 8192))
	seen := make(map[string]bool, cap(cores))
	for _, core := range s.CPU.Cores[:min(len(s.CPU.Cores), 8192)] {
		if resourceText(&core.ID) != nil && !seen[core.ID] {
			seen[core.ID] = true
			core.UsagePercent = resourcePercent(core.UsagePercent)
			cores = append(cores, core)
		}
	}
	s.CPU.Cores = cores
	total, totalOK := resourceUint(s.Memory.TotalBytes)
	available, availableOK := resourceUint(s.Memory.AvailableBytes)
	if !totalOK || !availableOK || total == 0 || total < available {
		s.Memory.TotalBytes, s.Memory.AvailableBytes, s.Memory.UsedBytes = nil, nil, nil
	} else {
		s.Memory.UsedBytes = new(strconv.FormatUint(total-available, 10))
	}
	s.Memory.Modules = s.Memory.Modules[:min(len(s.Memory.Modules), 1024)]
	for i := range s.Memory.Modules {
		m := &s.Memory.Modules[i]
		m.PartNumber, m.Type = resourceText(m.PartNumber), resourceText(m.Type)
		if _, ok := resourceUint(m.CapacityBytes); !ok {
			m.CapacityBytes = nil
		}
		if m.SpeedMTs != nil && *m.SpeedMTs <= 0 {
			m.SpeedMTs = nil
		}
		if m.ConfiguredSpeedMTs != nil && *m.ConfiguredSpeedMTs <= 0 {
			m.ConfiguredSpeedMTs = nil
		}
	}
	// 速率可由多个 u64 计数汇总，Agent 用 u128 序列化，保持字符串不丢精度。
	for _, rate := range []**string{&s.Network.Receive, &s.Network.Send, &s.Disk.Read, &s.Disk.Write} {
		if !resourceDigits(*rate, 39) {
			*rate = nil
		}
	}
}

func resourceText(s *string) *string {
	if s == nil || strings.TrimSpace(*s) == "" || len(*s) > 512 || strings.ContainsFunc(*s, unicode.IsControl) {
		return nil
	}
	return s
}

func resourcePercent(v *float64) *float64 {
	if v != nil && *v >= 0 && *v <= 100 {
		return v
	}
	return nil
}

func resourceDigits(s *string, max int) bool {
	return s != nil && len(*s) > 0 && len(*s) <= max && strings.Trim(*s, "0123456789") == ""
}

func resourceUint(s *string) (uint64, bool) {
	if !resourceDigits(s, 20) {
		return 0, false
	}
	value, err := strconv.ParseUint(*s, 10, 64)
	return value, err == nil
}

func (s *resourceSample) point(at time.Time) store.NodeResourcePoint {
	p := store.NodeResourcePoint{At: at.UTC().Truncate(time.Minute), CPUUsagePercent: s.CPU.UsagePercent,
		ReceiveBytesPerSecond: s.Network.Receive, SendBytesPerSecond: s.Network.Send,
		ReadBytesPerSecond: s.Disk.Read, WriteBytesPerSecond: s.Disk.Write}
	if total, ok := resourceUint(s.Memory.TotalBytes); ok && total > 0 {
		used, _ := resourceUint(s.Memory.UsedBytes)
		p.MemoryUsagePercent = new(float64(used) / float64(total) * 100)
	}
	return p
}

func resourcePointPresent(p store.NodeResourcePoint) bool {
	return p.CPUUsagePercent != nil || p.MemoryUsagePercent != nil || p.ReceiveBytesPerSecond != nil || p.SendBytesPerSecond != nil || p.ReadBytesPerSecond != nil || p.WriteBytesPerSecond != nil
}
