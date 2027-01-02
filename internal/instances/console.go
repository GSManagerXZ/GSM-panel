package instances

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type TerminalOutputPage struct {
	RunID string `json:"runId"`
	Mode  string `json:"mode"`
	instancewire.TerminalOutputPage
}

type terminalReader interface {
	ReadTerminalOutput(context.Context, string, string, string, string, uint64, time.Duration) (instancewire.TerminalOutputPage, error)
}

func (s *Service) GetTerminalOutput(ctx context.Context, a Actor, id, runID, afterSeq string, waitMs int) (TerminalOutputPage, error) {
	var empty TerminalOutputPage
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return empty, err
	}
	if r.Deleting || r.RemoteID == "" {
		return empty, ErrConflict
	}
	if runID != "" && !catalogRemoteID(runID) || runID == "" && afterSeq != "" {
		return empty, catalogInvalid("指定游标时须同时提供有效的运行代次 UUID")
	}
	if waitMs != 0 && (waitMs < 100 || waitMs > 4000) {
		return empty, catalogInvalid("waitMs 须为 100 到 4000 的整数")
	}
	if afterSeq == "" {
		afterSeq = "0"
	}
	after, err := logSequence(afterSeq)
	if err != nil {
		return empty, catalogInvalid("终端游标须为无符号十进制整数字符串")
	}
	call, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	mode := "pty"
	if runID == "" && s.wire != nil {
		snap, err := s.freshInstance(call, r)
		if err != nil {
			return empty, err
		}
		runID = snap.RunID
		mode = snap.Mode
		if snap.RunMode != "" {
			mode = snap.RunMode
		}
	} else if runID == "" {
		mode = r.Mode
	} else if runID == r.RunID && r.RunMode == "native" {
		mode = "native"
	}
	if r.Provider == instancewire.Docker {
		mode = "docker"
	}
	if mode == "native" {
		return empty, catalogInvalid("普通原生进程请使用 getInstanceLogs 读取日志")
	}
	reader, ok := s.wire.(terminalReader)
	if !ok {
		return empty, nodes.ErrOffline
	}
	if runID == "" {
		return empty, fmt.Errorf("%w：实例尚无可读的运行代次", ErrConflict)
	}
	page, err := reader.ReadTerminalOutput(call, r.NodeID, r.Provider, r.RemoteID, runID, after, time.Duration(waitMs)*time.Millisecond)
	if err != nil {
		st := status.Convert(err)
		switch {
		case st.Code() == codes.OutOfRange || strings.Contains(st.Message(), "游标超出") || (st.Code() == codes.InvalidArgument && after > 0 && !strings.Contains(st.Message(), "run is not active")):
			return empty, catalogInvalid("终端游标超出该运行已产生的序号")
		case strings.Contains(st.Message(), "run is not active"), st.Code() == codes.NotFound, st.Code() == codes.FailedPrecondition:
			return empty, fmt.Errorf("%w：当前运行代次终端已关闭或缓冲已释放", ErrConflict)
		}
		return empty, err
	}
	if err := s.checkConsoleBinding(ctx, a, r); err != nil {
		return empty, err
	}
	return TerminalOutputPage{RunID: runID, Mode: mode, TerminalOutputPage: page}, nil
}

func (s *Service) checkConsoleBinding(ctx context.Context, a Actor, r Record) error {
	fresh, err := s.authorized(ctx, a, r.ID, false)
	if err != nil {
		return err
	}
	if fresh.Deleting || fresh.NodeID != r.NodeID || fresh.Provider != r.Provider || fresh.RemoteID != r.RemoteID {
		return ErrConflict
	}
	return nil
}

type ConsoleInput struct {
	Text      string
	RunID     *string
	RequestID *string
}
type ConsoleInputResult struct {
	RunID             string                             `json:"runId"`
	Mode              string                             `json:"mode"`
	RequestID         string                             `json:"requestId"`
	Delivery          string                             `json:"delivery"`
	BytesWritten      int                                `json:"bytesWritten,omitempty"`
	Chunks            []instancewire.TerminalOutputChunk `json:"chunks,omitempty"`
	NextAfterSequence string                             `json:"nextAfterSequence,omitempty"`
	OutputTruncated   bool                               `json:"outputTruncated,omitempty"`
	Exited            bool                               `json:"exited,omitempty"`
	ExitCode          *int32                             `json:"exitCode,omitempty"`
}

type terminalCommandCapturer interface {
	SendTerminalCommandWithOutput(context.Context, string, string, string, string, string, time.Duration) (instancewire.TerminalCommandCapture, error)
}

type terminalSender interface {
	SendTerminalCommand(context.Context, string, string, string, string, string) (uint64, error)
}

func (s *Service) SendConsoleCommand(ctx context.Context, a Actor, id string, in ConsoleInput) (out ConsoleInputResult, err error) {
	r, err := s.authorized(ctx, a, id, false)
	if err != nil {
		return out, err
	}
	if in.RunID != nil && !catalogRemoteID(*in.RunID) || in.RequestID != nil && !catalogRemoteID(*in.RequestID) {
		return out, catalogInvalid("runId 和 requestId 须为有效 UUID")
	}
	out.RequestID = operationID()
	if in.RequestID != nil {
		out.RequestID = *in.RequestID
	}
	out.Delivery = "notDispatched"
	defer func() {
		s.record(ctx, a, "sendInstanceConsoleCommand", "向实例发送控制台命令：「"+r.Name+"」", strings.Join([]string{r.NodeID, id, out.RunID, out.RequestID}, "/"), out.Delivery)
	}()
	size, err := instancewire.TerminalCommandSize(in.Text)
	if err != nil {
		return out, catalogInvalid(err.Error())
	}
	if r.Deleting || r.RemoteID == "" {
		return out, ErrConflict
	}
	if err := s.checkStorageWrite(ctx, r); err != nil {
		return out, err
	}
	node, err := s.db.Node(ctx, r.NodeID)
	if err != nil {
		return out, err
	}
	if node.Maintenance {
		return out, store.ErrNodeMaintenance
	}
	if s.wire == nil {
		return out, nodes.ErrOffline
	}
	call, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	snap, err := s.freshInstance(call, r)
	if err != nil {
		return out, err
	}
	out.RunID, out.Mode = snap.RunID, snap.RunMode
	if snap.State != "running" || snap.RunID == "" || in.RunID != nil && *in.RunID != snap.RunID {
		return out, fmt.Errorf("%w：实例未运行或运行代次已变化", ErrConflict)
	}
	caps, err := s.wire.Capabilities(call, r.NodeID)
	if err != nil {
		return out, err
	}
	mode := caps.ByMode[snap.RunMode]
	if err := s.checkConsoleBinding(call, a, r); err != nil {
		return out, err
	}
	if snap.RunMode == "native" {
		if !mode.ManagedStdin || !mode.SendCommand || !snap.RunManagedStdin {
			return out, fmt.Errorf("%w：普通进程未启用受管标准输入，请开启并重启实例", ErrConflict)
		}
		out.Delivery = s.nativeConsoleDelivery(call, r, out, in.Text)
		size = len(in.Text) + 1
	} else {
		if !mode.SendCommand || !snap.Terminal {
			return out, fmt.Errorf("%w：当前运行不支持终端输入", ErrConflict)
		}
		var capture instancewire.TerminalCommandCapture
		if sender, ok := s.wire.(terminalCommandCapturer); ok {
			capture, err = sender.SendTerminalCommandWithOutput(call, r.NodeID, r.Provider, r.RemoteID, out.RunID, in.Text, 600*time.Millisecond)
		} else if sender, ok := s.wire.(terminalSender); ok {
			capture.AcceptedInputID, err = sender.SendTerminalCommand(call, r.NodeID, r.Provider, r.RemoteID, out.RunID, in.Text)
		} else {
			return out, fmt.Errorf("%w：当前运行不支持终端输入", ErrConflict)
		}
		switch {
		case instancewire.NotDispatched(err):
			out.Delivery = "notDispatched"
		case err != nil || capture.AcceptedInputID != 1:
			out.Delivery = "needsReview"
		default:
			out.Delivery = "accepted"
			check, stop := context.WithTimeout(ctx, 2*time.Second)
			defer stop()
			if s.checkConsoleBinding(check, a, r) != nil {
				break
			}
			out.Chunks, out.NextAfterSequence = capture.Chunks, capture.NextAfterSequence
			out.OutputTruncated, out.Exited, out.ExitCode = capture.OutputTruncated, capture.Exited, capture.ExitCode
		}
	}
	switch out.Delivery {
	case "notDispatched":
		return out, fmt.Errorf("%w：节点未接受控制台输入", ErrConflict)
	case "accepted":
		out.BytesWritten = size
	}
	return out, nil
}

func (s *Service) nativeConsoleDelivery(ctx context.Context, r Record, out ConsoleInputResult, text string) string {
	const action = "instance.sendCommand"
	taskID, err := s.wire.Submit(ctx, r.NodeID, r.Provider, action, out.RequestID, map[string]any{"instanceId": r.RemoteID, "runId": out.RunID, "text": text})
	if instancewire.DefiniteRejection(err) {
		return "notDispatched"
	}
	if err != nil || taskID == "" {
		return "needsReview"
	}
	for {
		task, err := s.wire.Task(ctx, r.NodeID, r.Provider, action, out.RequestID, taskID)
		if err != nil {
			return "needsReview"
		}
		if task.State != "running" {
			switch nativeCommandDelivery(task.Result, r.RemoteID, out.RunID, text) {
			case "written":
				if task.State == "succeeded" {
					return "accepted"
				}
			case "not_written":
				return "notDispatched"
			}
			return "needsReview"
		}
		select {
		case <-ctx.Done():
			return "needsReview"
		case <-time.After(100 * time.Millisecond):
		}
	}
}
