package instancewire

import (
	"context"
	"errors"
	"strconv"
	"time"

	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
)

type TerminalOutputChunk struct {
	Sequence string `json:"sequence"`
	Data     []byte `json:"dataBase64"`
}

type TerminalOutputPage struct {
	Complete          bool                  `json:"complete"`
	Gap               bool                  `json:"gap"`
	HasMore           bool                  `json:"hasMore"`
	NextAfterSequence string                `json:"nextAfterSequence"`
	ExitCode          *int32                `json:"exitCode,omitempty"`
	Chunks            []TerminalOutputChunk `json:"chunks"`
}

// ReadTerminalOutput 只订阅本页，不发送输入或窗口大小。只有退出帧能确认读完。
func (s *Service) ReadTerminalOutput(ctx context.Context, node, provider, remoteID, runID string, after uint64, initialWait time.Duration) (TerminalOutputPage, error) {
	const limit = 64 << 10
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	stream, err := s.attachTerminal(ctx, node, provider, remoteID, runID, &after)
	if err != nil {
		return TerminalOutputPage{}, err
	}
	defer stream.CloseSend()
	page := TerminalOutputPage{HasMore: true, Chunks: []TerminalOutputChunk{}, NextAfterSequence: strconv.FormatUint(after, 10)}
	next, total := after, 0
	if initialWait <= 0 {
		initialWait = 500 * time.Millisecond
	}
	idle := time.AfterFunc(initialWait, cancel)
	defer idle.Stop()
	for {
		event, err := stream.Recv()
		if err != nil {
			if ctx.Err() != nil {
				return page, nil
			}
			return TerminalOutputPage{}, err
		}
		switch f := event.GetFrame().(type) {
		case *pb.TerminalEvent_Output:
			seq, data := f.Output.GetSeq(), f.Output.GetData()
			if seq <= next || len(data) > limit {
				return TerminalOutputPage{}, errors.New("节点终端输出序号或块大小无效")
			}
			// 游标只能定位到完整块，下一块超限时留给下页。
			if total+len(data) > limit {
				return page, nil
			}
			next = seq
			total += len(data)
			page.Chunks = append(page.Chunks, TerminalOutputChunk{Sequence: strconv.FormatUint(seq, 10), Data: data})
		case *pb.TerminalEvent_Gap:
			page.Gap = true
			if first := f.Gap.GetFirstAvailableSeq(); first > 0 && first-1 > next {
				next = first - 1
			}
			page.NextAfterSequence = strconv.FormatUint(next, 10)
			continue
		case *pb.TerminalEvent_Resized:
			continue
		case *pb.TerminalEvent_Exited:
			page.Complete, page.HasMore, page.ExitCode = true, false, f.Exited.ExitCode
			return page, nil
		default:
			return TerminalOutputPage{}, errors.New("节点终端返回意外帧")
		}
		page.NextAfterSequence = strconv.FormatUint(next, 10)
		if total >= limit || !idle.Reset(300*time.Millisecond) {
			return page, nil
		}
	}
}
