package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strconv"
	"sync"

	agentv1 "github.com/GSManagerXZ/GSM-panel/internal/agentclient/proto"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func instanceStreamQuery(raw, runID, kind string, cursor *string) (*uint64, error) {
	q, err := url.ParseQuery(raw)
	if err != nil || len(q["runId"]) != 1 || q.Get("runId") != runID || runID == "" || len(runID) > 128 {
		return nil, errors.New("实时流必须指定唯一的当前运行代次，请刷新后重试")
	}
	for key := range q {
		if key != "runId" && (key != "afterSeq" || kind != "terminal") {
			return nil, errors.New("实时流包含不支持的查询参数，请刷新后重试")
		}
	}
	if cursor == nil && len(q["afterSeq"]) == 0 {
		return nil, nil
	}
	if cursor == nil || len(q["afterSeq"]) != 1 || q.Get("afterSeq") != *cursor {
		return nil, errors.New("终端输出游标只能指定一次，请刷新后重试")
	}
	seq, ok := instanceStreamUint64(*cursor)
	if !ok {
		return nil, errors.New("终端输出游标必须是 64 位无符号十进制整数，请刷新后重试")
	}
	return &seq, nil
}

func instanceStreamUint64(text string) (uint64, bool) {
	if len(text) > 20 || text == "" {
		return 0, false
	}
	for _, c := range text {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(text, 10, 64)
	return n, err == nil
}

func instanceTerminalControl(data []byte, previous uint64) (*agentv1.TerminalRequest, uint64, error) {
	// Protobuf JSON 接受数值形式的 uint64；浏览器协议只接受可无损表示的十进制字符串。
	var envelope struct {
		Input, Resize *struct{ ID string }
	}
	if err := json.Unmarshal(data, &envelope); err != nil || (envelope.Input == nil) == (envelope.Resize == nil) {
		return nil, 0, errInstanceSocketFrame
	}
	var idText string
	if envelope.Input != nil {
		idText = envelope.Input.ID
	} else {
		idText = envelope.Resize.ID
	}
	id, ok := instanceStreamUint64(idText)
	if !ok || id <= previous {
		return nil, 0, errInstanceSocketFrame
	}
	frame := new(agentv1.TerminalRequest)
	if err := protojson.Unmarshal(data, frame); err != nil {
		return nil, 0, errInstanceSocketFrame
	}
	switch value := frame.Frame.(type) {
	case *agentv1.TerminalRequest_Input:
		if value.Input.GetId() == id && len(value.Input.GetData()) > 0 && len(value.Input.GetData()) <= 16*1024 {
			return frame, id, nil
		}
	case *agentv1.TerminalRequest_Resize:
		// 尺寸是否合法及实际值由原 PTY 回执确认。
		if value.Resize.GetId() == id {
			return frame, id, nil
		}
	}
	return nil, 0, errInstanceSocketFrame
}

func bridgeInstanceTerminal(ctx context.Context, cancel context.CancelCauseFunc, client agentv1.TerminalServiceClient, target instances.StreamTarget, panelID string, afterSeq *uint64, incoming <-chan []byte, ready func(), write func([]byte) error, check func(context.Context) error, use *instanceTerminalUse, audit func()) error {
	if client == nil {
		return errInstanceStreamReply
	}
	stream, err := client.Attach(ctx)
	if err != nil {
		return err
	}
	run := &agentv1.RunRef{InstanceId: target.Provider + ":" + target.RemoteID, RunId: target.RunID}
	if err := stream.Send(&agentv1.TerminalRequest{Frame: &agentv1.TerminalRequest_Open{Open: &agentv1.Subscription{Run: run, AfterSeq: afterSeq}}}); err != nil {
		return err
	}
	first, err := stream.Recv()
	if err != nil {
		return err
	}
	if !instanceStreamRunMatches(first.GetAttached(), run) {
		return errInstanceStreamReply
	}
	first.GetAttached().InstanceId = panelID
	ready()
	if err := writeInstanceProto(first, write); err != nil {
		return err
	}
	go sendInstanceControls(ctx, cancel, stream.Send, incoming, target.TerminalReadOnly, check, use)
	for {
		event, err := stream.Recv()
		if err != nil {
			return err
		}
		switch v := event.GetFrame().(type) {
		case *agentv1.TerminalEvent_AcceptedInputId:
			if use.ack(v.AcceptedInputId) {
				audit()
			}
		case *agentv1.TerminalEvent_Output, *agentv1.TerminalEvent_Resized, *agentv1.TerminalEvent_Gap, *agentv1.TerminalEvent_Exited:
		default:
			return errInstanceStreamReply
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := writeInstanceProto(event, write); err != nil {
			return err
		}
		if event.GetExited() != nil {
			return nil
		}
	}
}

func sendInstanceControls(ctx context.Context, cancel context.CancelCauseFunc, send func(*agentv1.TerminalRequest) error, incoming <-chan []byte, readOnly bool, check func(context.Context) error, use *instanceTerminalUse) {
	var previous uint64
	for {
		var data []byte
		select {
		case <-ctx.Done():
			return
		case data = <-incoming:
		}
		frame, id, err := instanceTerminalControl(data, previous)
		if err != nil {
			cancel(err)
			return
		}
		previous = id
		if readOnly {
			// 握手时已确认只读的连接，不能随状态变化升级成可写。
			continue
		}
		if err := check(ctx); err != nil {
			if errors.Is(err, instances.ErrTerminalRunReadOnly) {
				// 停机途中已在途的控制不转发；只读侧仍接收原代次的尾部和退出确认。
				continue
			}
			cancel(err)
			return
		}
		if ctx.Err() != nil || frame.GetInput() != nil && !use.dispatch(ctx, id) {
			return
		}
		if err := send(frame); err != nil {
			// gRPC 用 EOF 指示由 Recv 读取真实结束状态。
			if errors.Is(err, io.EOF) || errors.Is(err, context.Canceled) {
				return
			}
			cancel(err)
			return
		}
	}
}

func bridgeInstanceResources(ctx context.Context, client agentv1.ResourceServiceClient, target instances.StreamTarget, panelID string, ready func(), write func([]byte) error) error {
	if client == nil {
		return errInstanceStreamReply
	}
	run := &agentv1.RunRef{InstanceId: target.RemoteID, RunId: target.RunID}
	stream, err := client.Watch(ctx, &agentv1.ResourceWatchRequest{PluginId: target.Provider, Run: run})
	if err != nil {
		return err
	}
	for {
		reading, err := stream.Recv()
		if err != nil {
			return err
		}
		if !instanceStreamRunMatches(reading.GetRun(), run) {
			return errInstanceStreamReply
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		reading.Run.InstanceId = panelID
		ready()
		if err := writeInstanceProto(reading, write); err != nil {
			return err
		}
	}
}

func instanceStreamRunMatches(got, expected *agentv1.RunRef) bool {
	return got != nil && got.InstanceId == expected.InstanceId && got.RunId == expected.RunId
}

func writeInstanceProto(message proto.Message, write func([]byte) error) error {
	b, err := (protojson.MarshalOptions{EmitDefaultValues: true}).Marshal(message)
	if err != nil {
		return errInstanceStreamReply
	}
	return write(b)
}

// 只跟踪首次输入编号；Agent 串行提交控制，真实写入才会返回确认。不保存按键、输出或整帧。
type instanceTerminalUse struct {
	mu               sync.Mutex
	first            uint64
	accepted, closed bool
}

func (u *instanceTerminalUse) dispatch(ctx context.Context, id uint64) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed || ctx.Err() != nil {
		return false
	}
	if u.first == 0 {
		u.first = id
	}
	return true
}

func (u *instanceTerminalUse) ack(id uint64) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed || u.first == 0 || u.first != id || u.accepted {
		return false
	}
	u.accepted = true
	return true
}

func (u *instanceTerminalUse) finish() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		return false
	}
	u.closed = true
	return u.first != 0 && !u.accepted
}
