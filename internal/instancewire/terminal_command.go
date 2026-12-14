package instancewire

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

var errTerminalCommandReceipt = errors.New("终端命令未取得原代次的输入接受回执")

// SendTerminalCommand 仅向已经核实的原生 PTY 或 Docker 主终端写入一行并等待同编号 ACK。
// 节点锁只用于取得已核验客户端；流和 ACK 等待均在锁外执行。
func (s *Service) SendTerminalCommand(ctx context.Context, node, provider, instanceID, runID, text string) (uint64, error) {
	capture, err := s.SendTerminalCommandWithOutput(ctx, node, provider, instanceID, runID, text, 0)
	return capture.AcceptedInputID, err
}

type TerminalCommandCapture struct {
	AcceptedInputID   uint64
	Chunks            []TerminalOutputChunk
	NextAfterSequence string
	OutputTruncated   bool
	Exited            bool
	ExitCode          *int32
}

func (s *Service) SendTerminalCommandWithOutput(ctx context.Context, node, provider, instanceID, runID, text string, waitOutput time.Duration) (TerminalCommandCapture, error) {
	var capture TerminalCommandCapture
	if provider != Native && provider != Docker || instanceID == "" || runID == "" {
		return capture, undispatched{fmt.Errorf("%w：终端目标或运行代次无效", errTerminalCommandReceipt)}
	}
	data, err := terminalCommandData(text)
	if err != nil {
		return capture, undispatched{err}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := s.attachTerminal(ctx, node, provider, instanceID, runID, nil)
	if err != nil {
		return capture, undispatched{err}
	}
	defer stream.CloseSend()
	recv := stream.Recv
	var next uint64
	var events <-chan commandEvent
	if waitOutput > 0 {
		results := make(chan commandEvent)
		stop, readerDone := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(readerDone)
			for {
				event, err := stream.Recv()
				select {
				case results <- commandEvent{event, err}:
				case <-stop:
					return
				}
				if err != nil {
					return
				}
			}
		}()
		defer func() {
			cancel()
			close(stop)
			<-readerDone
		}()

		// Agent 可在历史回放中插入 ACK。只有发送前观察到空闲才采集回显。
		var baselineKnown bool
		next, baselineKnown, err = drainCommandHistory(ctx, results)
		if err != nil {
			return capture, undispatched{err}
		}
		if err := ctx.Err(); err != nil {
			return capture, undispatched{err}
		}
		if baselineKnown {
			events = results
		}
		recv = func() (*pb.TerminalEvent, error) {
			select {
			case result := <-results:
				return result.event, result.err
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	}
	const inputID = uint64(1)
	if err := stream.Send(&pb.TerminalRequest{Frame: &pb.TerminalRequest_Input{Input: &pb.Input{Id: inputID, Data: data}}}); err != nil {
		return capture, err
	}
	for {
		event, err := recv()
		if err != nil {
			return capture, err
		}
		switch value := event.GetFrame().(type) {
		case *pb.TerminalEvent_AcceptedInputId:
			if value.AcceptedInputId != inputID {
				return capture, fmt.Errorf("%w：节点接受编号与本次输入不符", errTerminalCommandReceipt)
			}
			capture.AcceptedInputID = inputID
			if events != nil {
				capture.readOutput(ctx, events, next, waitOutput)
			}
			return capture, nil
		default:
			if err := advanceCommandHistory(event, &next); err != nil {
				return capture, err
			}
		}
	}
}

type commandEvent struct {
	event *pb.TerminalEvent
	err   error
}

func advanceCommandHistory(event *pb.TerminalEvent, next *uint64) error {
	switch value := event.GetFrame().(type) {
	case *pb.TerminalEvent_Output:
		*next = max(*next, value.Output.GetSeq())
	case *pb.TerminalEvent_Gap:
		if first := value.Gap.GetFirstAvailableSeq(); first > 0 {
			*next = max(*next, first-1)
		}
	case *pb.TerminalEvent_Resized:
	case *pb.TerminalEvent_Exited:
		return fmt.Errorf("%w：原运行已退出且未确认输入", errTerminalCommandReceipt)
	default:
		return errTerminalCommandReceipt
	}
	return nil
}

func drainCommandHistory(ctx context.Context, events <-chan commandEvent) (uint64, bool, error) {
	const historyIdle = 80 * time.Millisecond
	idle := time.NewTimer(historyIdle)
	defer idle.Stop()
	deadline := time.NewTimer(500 * time.Millisecond)
	defer deadline.Stop()
	var next uint64
	for {
		select {
		case <-ctx.Done():
			return next, false, ctx.Err()
		case <-deadline.C:
			return next, false, nil
		case <-idle.C:
			return next, true, nil
		case result := <-events:
			if result.err != nil {
				return next, false, result.err
			}
			if err := advanceCommandHistory(result.event, &next); err != nil {
				return next, false, err
			}
			if _, resized := result.event.GetFrame().(*pb.TerminalEvent_Resized); !resized {
				idle.Reset(historyIdle)
			}
		}
	}
}

// ACK 已确认后，继续订阅同一条流以保持 Docker 输出采集。后续读取失败不改变投递结果。
func (c *TerminalCommandCapture) readOutput(ctx context.Context, events <-chan commandEvent, next uint64, wait time.Duration) {
	const limit = 32 << 10
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	idle := time.NewTimer(wait)
	defer idle.Stop()
	defer func() {
		if next > 0 || c.OutputTruncated {
			c.NextAfterSequence = strconv.FormatUint(next, 10)
		}
	}()
	total := 0
	for ctx.Err() == nil {
		var result commandEvent
		select {
		case <-ctx.Done():
			return
		case <-deadline.C:
			return
		case <-idle.C:
			return
		case result = <-events:
			if result.err != nil {
				return
			}
		}
		switch f := result.event.GetFrame().(type) {
		case *pb.TerminalEvent_Output:
			seq, data := f.Output.GetSeq(), f.Output.GetData()
			if seq <= next {
				continue
			}
			if len(data) > limit-total {
				c.OutputTruncated = true
				return
			}
			total += len(data)
			next = seq
			c.Chunks = append(c.Chunks, TerminalOutputChunk{Sequence: strconv.FormatUint(seq, 10), Data: data})
			if !idle.Reset(250 * time.Millisecond) {
				return
			}
		case *pb.TerminalEvent_Gap:
			if first := f.Gap.GetFirstAvailableSeq(); first > 0 {
				next = max(next, first-1)
			}
		case *pb.TerminalEvent_Resized:
			continue
		case *pb.TerminalEvent_Exited:
			c.Exited, c.ExitCode = true, f.Exited.ExitCode
			return
		default:
			return
		}
	}
}

func TerminalCommandSize(text string) (int, error) {
	if !utf8.ValidString(text) || len(text) == 0 || len(text) > 4095 || strings.ContainsAny(text, "\x00\r\n") {
		return 0, fmt.Errorf("终端命令须为 1 到 4095 字节的单行 UTF-8 文本，不得包含 NUL 或换行")
	}
	if text == "^c" {
		return 1, nil
	}
	return len(text) + 1, nil
}

func terminalCommandData(text string) ([]byte, error) {
	size, err := TerminalCommandSize(text)
	if err != nil {
		return nil, err
	}
	if size == 1 {
		return []byte{3}, nil
	}
	return append([]byte(text), '\r'), nil
}

func sameTerminalRun(a, b *pb.RunRef) bool {
	return a != nil && b != nil && a.InstanceId == b.InstanceId && a.RunId == b.RunId
}

func (s *Service) attachTerminal(ctx context.Context, node, provider, instanceID, runID string, after *uint64) (pb.TerminalService_AttachClient, error) {
	var client *agentclient.Client
	if err := s.access(ctx, node, func(_ store.Node, verified *agentclient.Client) error {
		client = verified
		return nil
	}); err != nil {
		return nil, err
	}
	if client == nil || client.Terminal == nil {
		return nil, fmt.Errorf("%w：节点未提供终端流", errTerminalCommandReceipt)
	}
	stream, err := client.Terminal.Attach(ctx)
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			stream.CloseSend()
		}
	}()
	want := &pb.RunRef{InstanceId: provider + ":" + instanceID, RunId: runID}
	if err := stream.Send(&pb.TerminalRequest{Frame: &pb.TerminalRequest_Open{Open: &pb.Subscription{Run: want, AfterSeq: after}}}); err != nil {
		return nil, err
	}
	attached, err := stream.Recv()
	if err != nil {
		return nil, err
	}
	if !sameTerminalRun(attached.GetAttached(), want) {
		return nil, fmt.Errorf("%w：节点连接的实例或运行代次不符", errTerminalCommandReceipt)
	}
	ok = true
	return stream, nil
}
