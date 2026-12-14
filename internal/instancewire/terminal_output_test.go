package instancewire

import (
	"context"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type outputStream struct {
	inputAt         time.Time
	lastBeforeInput uint64
	terminalCommandStream
	ctx            context.Context
	closed         bool
	input          chan struct{}
	replayInterval time.Duration
	replaySeq      uint64
	err            error
}

func (s *outputStream) Attach(ctx context.Context, _ ...grpc.CallOption) (pb.TerminalService_AttachClient, error) {
	s.ctx = ctx
	return s, nil
}
func (s *outputStream) Send(req *pb.TerminalRequest) error {
	if req.GetInput() != nil && s.input != nil {
		s.inputAt = time.Now()
		close(s.input)
	}
	return s.terminalCommandStream.Send(req)
}

func (s *outputStream) Recv() (*pb.TerminalEvent, error) {
	if len(s.events) > 0 {
		if s.input != nil && s.events[0].GetAcceptedInputId() != 0 {
			var tick <-chan time.Time
			if s.replayInterval > 0 {
				tick = time.After(s.replayInterval)
			}
			select {
			case <-s.ctx.Done():
				return nil, s.ctx.Err()
			case <-tick:
				s.replaySeq++
				return commandOutput(s.replaySeq), nil
			case <-s.input:
			}
		}
		if s.input != nil && s.events[0].GetOutput() != nil {
			select {
			case <-s.input:
			default:
				s.lastBeforeInput = s.events[0].GetOutput().GetSeq()
			}
		}
		return s.terminalCommandStream.Recv()
	}
	if s.err != nil {
		return nil, s.err
	}
	<-s.ctx.Done()
	return nil, s.ctx.Err()
}
func (s *outputStream) CloseSend() error { s.closed = true; return nil }

func TestReadTerminalOutput(t *testing.T) {
	attached := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Attached{Attached: &pb.RunRef{InstanceId: Docker + ":remote", RunId: "run"}}}
	output := func(seq uint64, size int) *pb.TerminalEvent {
		return &pb.TerminalEvent{Frame: &pb.TerminalEvent_Output{Output: &pb.Output{Seq: seq, Data: make([]byte, size)}}}
	}
	gap := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Gap{Gap: &pb.HistoryGap{FirstAvailableSeq: 10}}}
	code := int32(0)
	exited := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Exited{Exited: &pb.RunExit{ExitCode: &code}}}
	for _, tc := range []struct {
		name          string
		frames        []*pb.TerminalEvent
		next          string
		count         int
		gap, complete bool
	}{
		{"exit", []*pb.TerminalEvent{gap, {Frame: &pb.TerminalEvent_Resized{}}, output(10, 10), output(11, 1), exited}, "11", 2, true, true},
		{"gap", []*pb.TerminalEvent{gap, exited}, "9", 0, true, true},
		{"limit", []*pb.TerminalEvent{output(4, 32768), output(5, 32768), exited}, "5", 2, false, false},
		{"whole chunks", []*pb.TerminalEvent{output(4, 32768), output(5, 1), output(6, 32768)}, "5", 2, false, false},
		{"idle", nil, "3", 0, false, false},
		{"idle after output", []*pb.TerminalEvent{output(4, 1)}, "4", 1, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream := &outputStream{}
			stream.events = append([]*pb.TerminalEvent{attached}, tc.frames...)
			service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
				return run(store.Node{}, &agentclient.Client{Terminal: stream})
			})
			start := time.Now()
			page, err := service.ReadTerminalOutput(t.Context(), "node", Docker, "remote", "run", 3, 0)
			if err != nil || page.NextAfterSequence != tc.next || page.Complete != tc.complete || page.HasMore == tc.complete || page.Gap != tc.gap || page.Chunks == nil || len(page.Chunks) != tc.count || (page.ExitCode != nil) != tc.complete {
				t.Fatalf("page next=%s complete=%t hasMore=%t gap=%t chunks=%d err=%v", page.NextAfterSequence, page.Complete, page.HasMore, page.Gap, len(page.Chunks), err)
			}
			if len(stream.sent) != 1 || stream.sent[0].GetOpen().GetAfterSeq() != 3 || !stream.closed || stream.ctx.Err() == nil || time.Since(start) > 2*time.Second {
				t.Fatal("未按时关闭只读订阅", stream.sent)
			}
		})
	}
}

func TestReadTerminalOutputRejectsCursorBeforeAttach(t *testing.T) {
	stream := &outputStream{err: status.Error(codes.InvalidArgument, "游标超出")}
	service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{}, &agentclient.Client{Terminal: stream})
	})
	_, err := service.ReadTerminalOutput(t.Context(), "node", Docker, "remote", "run", 999, 0)
	if status.Code(err) != codes.InvalidArgument || len(stream.sent) != 1 || !stream.closed {
		t.Fatal(err, stream.sent)
	}
}

func TestTerminalCommandCaptureAfterAck(t *testing.T) {
	attached := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Attached{Attached: &pb.RunRef{InstanceId: Docker + ":remote", RunId: "run"}}}
	ack := &pb.TerminalEvent{Frame: &pb.TerminalEvent_AcceptedInputId{AcceptedInputId: 1}}
	resize := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Resized{}}
	output := func(seq uint64, size int) *pb.TerminalEvent {
		return &pb.TerminalEvent{Frame: &pb.TerminalEvent_Output{Output: &pb.Output{Seq: seq, Data: make([]byte, size)}}}
	}
	gap := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Gap{Gap: &pb.HistoryGap{FirstAvailableSeq: 10}}}
	code := int32(0)
	exit := &pb.TerminalEvent{Frame: &pb.TerminalEvent_Exited{Exited: &pb.RunExit{ExitCode: &code}}}
	for _, tc := range []struct {
		name              string
		frames            []*pb.TerminalEvent
		streamErr         error
		next              string
		chunks            int
		truncated, exited bool
	}{
		{"replay and exit", []*pb.TerminalEvent{resize, output(4, 1), gap, ack, resize, output(9, 1), output(10, 2), gap, exit}, nil, "10", 1, false, true},
		{"gap", []*pb.TerminalEvent{ack, gap, resize}, io.EOF, "9", 0, false, false},
		{"idle", []*pb.TerminalEvent{ack, resize}, nil, "", 0, false, false},
		{"error after output", []*pb.TerminalEvent{ack, output(10, 2)}, status.Error(codes.Unavailable, "offline"), "10", 1, false, false},
		{"history only", []*pb.TerminalEvent{output(8, 1), ack}, io.EOF, "8", 0, false, false},
		{"oversize", []*pb.TerminalEvent{ack, output(10, 32769)}, nil, "0", 0, true, false},
		{"whole chunks", []*pb.TerminalEvent{ack, output(10, 32768), output(11, 1)}, nil, "10", 1, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream := &outputStream{err: tc.streamErr, input: make(chan struct{})}
			stream.events = append([]*pb.TerminalEvent{attached}, tc.frames...)
			service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
				return run(store.Node{}, &agentclient.Client{Terminal: stream})
			})
			got, err := service.SendTerminalCommandWithOutput(t.Context(), "node", Docker, "remote", "run", "say test", 100*time.Millisecond)
			if err != nil || got.AcceptedInputID != 1 || got.NextAfterSequence != tc.next || len(got.Chunks) != tc.chunks || got.OutputTruncated != tc.truncated || got.Exited != tc.exited || (got.ExitCode != nil) != tc.exited || tc.exited && *got.ExitCode != 0 {
				t.Fatalf("ack=%d next=%s chunks=%d truncated=%v exited=%v err=%v", got.AcceptedInputID, got.NextAfterSequence, len(got.Chunks), got.OutputTruncated, got.Exited, err)
			}
			if len(stream.sent) != 2 || stream.sent[0].GetOpen().AfterSeq != nil || stream.sent[1].GetInput().Id != 1 || !stream.closed || stream.ctx.Err() == nil {
				t.Fatal(stream.sent)
			}
		})
	}
}

func commandOutput(seq uint64) *pb.TerminalEvent {
	return &pb.TerminalEvent{Frame: &pb.TerminalEvent_Output{Output: &pb.Output{Seq: seq, Data: []byte{byte(seq)}}}}
}

func TestTerminalCommandHistory(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		wait, interval, elapsed time.Duration
	}{
		{"drained", time.Second, 0, 80 * time.Millisecond},
		{"continuous", time.Second, 40 * time.Millisecond, 500 * time.Millisecond},
		{"no capture", 0, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				stream := &outputStream{input: make(chan struct{}), replayInterval: tc.interval, err: io.EOF}
				stream.events = []*pb.TerminalEvent{{Frame: &pb.TerminalEvent_Attached{Attached: &pb.RunRef{InstanceId: Docker + ":remote", RunId: "run"}}}}
				if tc.interval == 0 {
					for seq := uint64(1); seq <= 100; seq++ {
						stream.events = append(stream.events, commandOutput(seq))
					}
				}
				stream.events = append(stream.events, &pb.TerminalEvent{Frame: &pb.TerminalEvent_AcceptedInputId{AcceptedInputId: 1}})
				if tc.interval > 0 {
					for seq := uint64(13); seq <= 20; seq++ {
						stream.events = append(stream.events, commandOutput(seq))
					}
				} else {
					stream.events = append(stream.events, commandOutput(100), commandOutput(101))
				}
				service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
					return run(store.Node{}, &agentclient.Client{Terminal: stream})
				})
				start := time.Now()
				if tc.wait == 0 {
					id, err := service.SendTerminalCommand(t.Context(), "node", Docker, "remote", "run", "test")
					if err != nil || id != 1 {
						t.Fatal(id, err)
					}
				} else {
					got, err := service.SendTerminalCommandWithOutput(t.Context(), "node", Docker, "remote", "run", "test", tc.wait)
					if err != nil || got.AcceptedInputID != 1 {
						t.Fatal(got, err)
					}
					if tc.interval > 0 {
						if len(got.Chunks) != 0 || got.NextAfterSequence != "" || got.OutputTruncated || got.Exited || got.ExitCode != nil {
							t.Fatalf("历史边界未知却返回回显 %+v", got)
						}
					} else if len(got.Chunks) != 1 || got.Chunks[0].Sequence != "101" || got.NextAfterSequence != "101" {
						t.Fatal(got)
					}
				}
				if tc.interval == 0 && tc.wait > 0 && stream.lastBeforeInput != 100 {
					t.Fatalf("发送前只读到 %d", stream.lastBeforeInput)
				}
				if elapsed := stream.inputAt.Sub(start); elapsed != tc.elapsed {
					t.Fatalf("elapsed %v want %v", elapsed, tc.elapsed)
				}
			})
		})
	}
}

func TestTerminalCommandHistoryInterrupted(t *testing.T) {
	for _, name := range []string{"exit", "EOF", "timeout"} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				stream := &outputStream{}
				stream.events = []*pb.TerminalEvent{{Frame: &pb.TerminalEvent_Attached{Attached: &pb.RunRef{InstanceId: Docker + ":remote", RunId: "run"}}}}
				switch name {
				case "exit":
					stream.events = append(stream.events, &pb.TerminalEvent{Frame: &pb.TerminalEvent_Exited{Exited: &pb.RunExit{}}})
				case "EOF":
					stream.err = io.EOF
				}
				service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
					return run(store.Node{}, &agentclient.Client{Terminal: stream})
				})
				ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
				defer cancel()
				_, err := service.SendTerminalCommandWithOutput(ctx, "node", Docker, "remote", "run", "test", time.Second)
				if !NotDispatched(err) || len(stream.sent) != 1 || !stream.closed || stream.ctx.Err() == nil {
					t.Fatal(stream.sent, err)
				}
			})
		})
	}
}
