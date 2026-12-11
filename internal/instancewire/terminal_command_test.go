package instancewire

import (
	"context"
	"errors"
	"io"
	"reflect"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
)

type terminalCommandStream struct {
	events []*pb.TerminalEvent
	sent   []*pb.TerminalRequest
}

func (s *terminalCommandStream) Send(req *pb.TerminalRequest) error {
	s.sent = append(s.sent, req)
	return nil
}
func (s *terminalCommandStream) Recv() (*pb.TerminalEvent, error) {
	if len(s.events) == 0 {
		return nil, io.EOF
	}
	event := s.events[0]
	s.events = s.events[1:]
	return event, nil
}
func (*terminalCommandStream) Header() (metadata.MD, error) { return nil, nil }
func (*terminalCommandStream) Trailer() metadata.MD         { return nil }
func (*terminalCommandStream) CloseSend() error             { return nil }
func (*terminalCommandStream) Context() context.Context     { return context.Background() }
func (*terminalCommandStream) SendMsg(any) error            { return nil }
func (*terminalCommandStream) RecvMsg(any) error            { return nil }

type terminalCommandClient struct {
	stream   *terminalCommandStream
	released *bool
	calls    int
}

func (c *terminalCommandClient) Attach(context.Context, ...grpc.CallOption) (grpc.BidiStreamingClient[pb.TerminalRequest, pb.TerminalEvent], error) {
	c.calls++
	if c.released != nil && !*c.released {
		return nil, errors.New("节点锁尚未释放")
	}
	return c.stream, nil
}

func TestSendTerminalCommandVerifiesRunAndWaitsForAckOutsideNodeLock(t *testing.T) {
	wantRun := &pb.RunRef{InstanceId: "process.native:remote", RunId: "run-a"}
	stream := &terminalCommandStream{events: []*pb.TerminalEvent{
		{Frame: &pb.TerminalEvent_Attached{Attached: wantRun}},
		{Frame: &pb.TerminalEvent_AcceptedInputId{AcceptedInputId: 1}},
	}}
	released := false
	terminal := &terminalCommandClient{stream: stream, released: &released}
	service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		err := run(store.Node{ID: "node"}, &agentclient.Client{Terminal: terminal})
		released = true
		return err
	})
	got, err := service.SendTerminalCommand(t.Context(), "node", Native, "remote", "run-a", "say hello")
	if err != nil || got != 1 {
		t.Fatalf("ACK result = %d, %v", got, err)
	}
	if terminal.calls != 1 || len(stream.sent) != 2 {
		t.Fatalf("unexpected stream calls: Attach=%d sends=%d", terminal.calls, len(stream.sent))
	}
	if open := stream.sent[0].GetOpen(); open == nil || !sameTerminalRun(open.GetRun(), wantRun) {
		t.Fatalf("open target = %+v", stream.sent[0].GetOpen())
	}
	input := stream.sent[1].GetInput()
	if input == nil || input.GetId() != 1 || string(input.GetData()) != "say hello\r" {
		t.Fatalf("input = %+v", input)
	}
}

func TestSendTerminalCommandDoesNotWriteToDifferentRun(t *testing.T) {
	stream := &terminalCommandStream{events: []*pb.TerminalEvent{{Frame: &pb.TerminalEvent_Attached{Attached: &pb.RunRef{InstanceId: "process.native:other", RunId: "run-a"}}}}}
	terminal := &terminalCommandClient{stream: stream}
	service := New(func(_ context.Context, _ string, run func(store.Node, *agentclient.Client) error) error {
		return run(store.Node{ID: "node"}, &agentclient.Client{Terminal: terminal})
	})
	if _, err := service.SendTerminalCommand(t.Context(), "node", Native, "remote", "run-a", "say hello"); err == nil {
		t.Fatal("应拒绝连接到另一实例的运行代次")
	}
	if len(stream.sent) != 1 || stream.sent[0].GetInput() != nil {
		t.Fatalf("错代次仍发送了输入：%+v", stream.sent)
	}
}

func TestTerminalCommandDataIsBoundedSingleLineUTF8(t *testing.T) {
	valid, err := terminalCommandData("你好")
	if err != nil || string(valid) != "你好\r" {
		t.Fatalf("valid text = %q, %v", valid, err)
	}
	for _, text := range []string{"", "x\nquit", "x\rquit", "x\x00y", string([]byte{0xff}), string(make([]byte, 4096))} {
		if _, err := terminalCommandData(text); err == nil {
			t.Errorf("应拒绝 %q", text)
		}
	}
	interrupt, err := terminalCommandData("^c")
	if err != nil || !reflect.DeepEqual(interrupt, []byte{3}) {
		t.Fatalf("终端 Ctrl+C 应仅发送 ETX：%v %v", interrupt, err)
	}
}
