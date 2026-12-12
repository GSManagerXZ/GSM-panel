package instances

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const instanceLogPageBytes = 64 << 10

var ErrLogsUnavailable = errors.New("当前节点插件或原生 Runner 无法读取普通进程日志；请核对节点和插件状态后重试")

type InstanceLogPage struct {
	RunID             string             `json:"runId,omitempty"`
	Enabled           bool               `json:"enabled"`
	Complete          bool               `json:"complete"`
	NextAfterSequence string             `json:"nextAfterSequence"`
	Gap               bool               `json:"gap"`
	HasMore           bool               `json:"hasMore"`
	Unavailable       bool               `json:"unavailable"`
	DroppedChunks     string             `json:"droppedChunks"`
	Chunks            []InstanceLogChunk `json:"chunks"`
}

type InstanceLogChunk struct {
	Sequence string `json:"sequence"`
	Stream   string `json:"stream"`
	Data     []byte `json:"dataBase64"`
}

func (s *Service) GetLogs(ctx context.Context, actor Actor, id, runID, afterSeq string) (InstanceLogPage, error) {
	r, err := s.authorized(ctx, actor, id, false)
	if err != nil {
		return InstanceLogPage{}, err
	}
	if r.Deleting || r.RemoteID == "" {
		return InstanceLogPage{}, ErrConflict
	}
	if r.Provider != instancewire.Native {
		return InstanceLogPage{}, catalogInvalid("日志分页只适用于普通原生进程")
	}
	if runID != "" && !catalogRemoteID(runID) || runID == "" && afterSeq != "" {
		return InstanceLogPage{}, catalogInvalid("读取指定游标时必须提供有效的普通进程运行代次 UUID")
	}
	if afterSeq == "" {
		afterSeq = "0"
	}
	after, err := logSequence(afterSeq)
	if err != nil {
		return InstanceLogPage{}, catalogInvalid("日志游标须为无符号十进制整数字符串")
	}
	if s.wire == nil {
		return InstanceLogPage{}, ErrLogsUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	page := InstanceLogPage{Complete: true, NextAfterSequence: "0", DroppedChunks: "0", Chunks: []InstanceLogChunk{}}
	input := map[string]any{"instanceId": r.RemoteID}
	if runID == "" {
		out, err := s.wire.Call(ctx, r.NodeID, r.Provider, "instance.logs", operationID(), input)
		if err != nil {
			return InstanceLogPage{}, logReadError(err)
		}
		runs, ok := out["runs"].([]any)
		if !ok {
			return InstanceLogPage{}, ErrLogsUnavailable
		}
		if len(runs) > 0 {
			run, _ := runs[0].(map[string]any)
			runID = catalogString(run, "runId")
			if !catalogRemoteID(runID) || catalogString(run, "mode") != "native" {
				return InstanceLogPage{}, ErrLogsUnavailable
			}
		}
	}
	if runID != "" {
		input["runId"], input["afterSeq"], input["limit"] = runID, strconv.FormatUint(after, 10), instanceLogPageBytes
		out, err := s.wire.Call(ctx, r.NodeID, r.Provider, "instance.logs", operationID(), input)
		if err != nil {
			return InstanceLogPage{}, logReadError(err)
		}
		page, err = decodeInstanceLogPage(runID, after, out)
		if err != nil {
			return InstanceLogPage{}, err
		}
	}
	// 节点读盘期间可能发生撤权或变更实例绑定；返回日志前重新核对。
	fresh, err := s.authorized(ctx, actor, id, false)
	if err != nil {
		return InstanceLogPage{}, err
	}
	if fresh.Deleting || fresh.NodeID != r.NodeID || fresh.Provider != r.Provider || fresh.RemoteID != r.RemoteID {
		return InstanceLogPage{}, ErrConflict
	}
	return page, nil
}

func logReadError(err error) error {
	if nodeUnavailable(err) {
		return err
	}
	if st := status.Convert(err); st.Code() == codes.NotFound && (st.Message() == "没有该普通进程的日志运行代次" || st.Message() == "实例不存在") {
		return ErrNotFound
	}
	return ErrLogsUnavailable
}

func logSequence(value string) (uint64, error) {
	if len(value) == 0 || len(value) > 20 || value[0] == '+' {
		return 0, ErrInvalid
	}
	return strconv.ParseUint(value, 10, 64)
}

func decodeInstanceLogPage(runID string, after uint64, out map[string]any) (InstanceLogPage, error) {
	for _, key := range []string{"enabled", "complete", "gap", "hasMore", "unavailable"} {
		if _, ok := out[key].(bool); !ok {
			return InstanceLogPage{}, ErrLogsUnavailable
		}
	}
	raw, err := json.Marshal(out)
	if err != nil {
		return InstanceLogPage{}, ErrLogsUnavailable
	}
	var page InstanceLogPage
	if err := json.Unmarshal(raw, &page); err != nil || page.Chunks == nil {
		return InstanceLogPage{}, ErrLogsUnavailable
	}
	next, err := logSequence(page.NextAfterSequence)
	if err != nil || next < after || page.HasMore && next == after {
		return InstanceLogPage{}, ErrLogsUnavailable
	}
	if _, err := logSequence(page.DroppedChunks); err != nil {
		return InstanceLogPage{}, ErrLogsUnavailable
	}
	previous, total := after, 0
	for _, chunk := range page.Chunks {
		seq, err := logSequence(chunk.Sequence)
		total += len(chunk.Data)
		if err != nil || seq <= previous || seq > next || (chunk.Stream != "stdout" && chunk.Stream != "stderr") || len(chunk.Data) == 0 || total > instanceLogPageBytes || !page.Enabled {
			return InstanceLogPage{}, ErrLogsUnavailable
		}
		previous = seq
	}
	page.RunID = runID
	return page, nil
}
