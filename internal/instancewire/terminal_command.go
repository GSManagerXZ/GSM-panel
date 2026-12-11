package instancewire

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/GSManagerXZ/GSM-panel/internal/agentclient"
	pb "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

var errTerminalCommandReceipt = errors.New("终端命令未取得原代次的输入接受回执")

// SendTerminalCommand 仅向已经核实的原生 PTY 或 Docker 主终端写入一行并等待同编号 ACK。
// 节点锁只用于取得已核验客户端；流和 ACK 等待均在锁外执行。
func (s *Service) SendTerminalCommand(ctx context.Context, node, provider, instanceID, runID, text string) (uint64, error) {
	if provider != Native && provider != Docker || instanceID == "" || runID == "" {
		return 0, undispatched{fmt.Errorf("%w：终端目标或运行代次无效", errTerminalCommandReceipt)}
	}
	data, err := terminalCommandData(text)
	if err != nil {
		return 0, undispatched{err}
	}
	var client *agentclient.Client
	if err := s.access(ctx, node, func(_ store.Node, verified *agentclient.Client) error {
		client = verified
		return nil
	}); err != nil {
		return 0, undispatched{err}
	}
	if client == nil || client.Terminal == nil {
		return 0, undispatched{fmt.Errorf("%w：节点未提供终端流", errTerminalCommandReceipt)}
	}
	stream, err := client.Terminal.Attach(ctx)
	if err != nil {
		return 0, undispatched{err}
	}
	defer stream.CloseSend()
	want := &pb.RunRef{InstanceId: provider + ":" + instanceID, RunId: runID}
	if err := stream.Send(&pb.TerminalRequest{Frame: &pb.TerminalRequest_Open{Open: &pb.Subscription{Run: want}}}); err != nil {
		return 0, undispatched{err}
	}
	attached, err := stream.Recv()
	if err != nil {
		return 0, undispatched{err}
	}
	if !sameTerminalRun(attached.GetAttached(), want) {
		return 0, undispatched{fmt.Errorf("%w：节点连接的实例或运行代次不符", errTerminalCommandReceipt)}
	}
	const inputID = uint64(1)
	if err := stream.Send(&pb.TerminalRequest{Frame: &pb.TerminalRequest_Input{Input: &pb.Input{Id: inputID, Data: data}}}); err != nil {
		return 0, err
	}
	for {
		event, err := stream.Recv()
		if err != nil {
			return 0, err
		}
		switch value := event.GetFrame().(type) {
		case *pb.TerminalEvent_AcceptedInputId:
			if value.AcceptedInputId != inputID {
				return 0, fmt.Errorf("%w：节点接受编号与本次输入不符", errTerminalCommandReceipt)
			}
			return value.AcceptedInputId, nil
		case *pb.TerminalEvent_Output, *pb.TerminalEvent_Gap, *pb.TerminalEvent_Resized:
			continue
		case *pb.TerminalEvent_Exited:
			return 0, fmt.Errorf("%w：原运行已退出且未确认输入", errTerminalCommandReceipt)
		default:
			return 0, errTerminalCommandReceipt
		}
	}
}

func terminalCommandData(text string) ([]byte, error) {
	if !utf8.ValidString(text) || len(text) == 0 || len(text) > 4095 || strings.ContainsAny(text, "\x00\r\n") {
		return nil, fmt.Errorf("终端命令须为 1 到 4095 字节的单行 UTF-8 文本，不得包含 NUL 或换行")
	}
	if text == "^c" {
		return []byte{3}, nil
	}
	return append([]byte(text), '\r'), nil
}

func sameTerminalRun(a, b *pb.RunRef) bool {
	return a != nil && b != nil && a.InstanceId == b.InstanceId && a.RunId == b.RunId
}
