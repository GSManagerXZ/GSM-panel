import { useCallback, useEffect, useRef, useState } from 'react';
import { Banner, Button, Tooltip } from '@douyinfe/semi-ui';
import {
  IconChevronDown,
  IconCopy,
  IconExpand,
  IconRefresh,
  IconShrink,
} from '@douyinfe/semi-icons';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { copyWithNotice } from '../../../../lib/clipboard';
import {
  allowTerminalKey,
  canSendInput,
  canOpenTerminal,
  clampTerminalSize,
  compareU64,
  decodeBase64,
  encodeBase64,
  encodeInputFrame,
  encodeResizeFrame,
  parseTerminalEvent,
  splitInputBytes,
  TERMINAL_SUBPROTOCOL,
  terminalSocketUrl,
  type TerminalEvent,
} from '../streams';
import { isRunningState, isStoppingState } from '../model';
import { loadTerminalModules } from './xterm';
import styles from '../detail.module.css';

const encoder = new TextEncoder();

type Phase = 'loading' | 'idle' | 'connecting' | 'attached' | 'closed' | 'error' | 'exited';

interface TerminalPanelProps {
  instanceId: string;
  instanceName: string;
  state: string;
  runId?: string;
  capable: boolean;
  onAccessLost: () => void;
  /** 程序退出后通知页面刷新详情（只通知一次） */
  onExited: () => void;
}

interface AppliedSize {
  cols: number;
  rows: number;
}

/**
 * 网页终端：xterm 负责 ANSI 渲染与键盘采集，Panel 用同源 ws 绑定当前 runId。
 * 事实口径：附着前不发输入；每条输入有递增 id，接收回执不等于程序执行；
 * 尺寸以节点 resized 回执为准；断线只按最后已消费 seq 接回，不重放未确认输入；
 * 支持全屏切换与 Esc 退出全屏，严格禁用 OSC 0/1/2/8/52。
 */
export function TerminalPanel({
  instanceId,
  instanceName,
  state,
  runId,
  capable,
  onAccessLost,
  onExited,
}: TerminalPanelProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const attachedRef = useRef(false);
  const exitedRef = useRef(false);
  const lastSeqRef = useRef<string | null>(null);
  const nextIdRef = useRef(1);
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const sentSizeRef = useRef<(AppliedSize & { id: string }) | null>(null);
  const exitNotifiedRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [measured, setMeasured] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [gap, setGap] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [size, setSize] = useState<AppliedSize | null>(null);
  const [outstanding, setOutstanding] = useState(0);
  const [selection, setSelection] = useState('');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [statusNotice, setStatusNotice] = useState('');
  const [lastSeqText, setLastSeqText] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  // 停止中也保持附着：需要看到关服过程；只有真正没有代次时才不连
  const running = isRunningState(state) || isStoppingState(state);
  const writableRef = useRef(false);
  writableRef.current = isRunningState(state) && capable;
  const runningRef = useRef(running && capable);
  runningRef.current = running && capable;
  const [accessLost, setAccessLost] = useState(false);
  const retainedRunRef = useRef(runId);
  if (runId) retainedRunRef.current = runId;
  const connectionRun = retainedRunRef.current;

  /** 向当前连接发字节；未附着时只提示，不排队、不重放 */
  const sendBytes = useCallback((bytes: Uint8Array) => {
    const socket = socketRef.current;
    if (
      socket === null ||
      socket.readyState !== WebSocket.OPEN ||
      !attachedRef.current ||
      exitedRef.current ||
      !writableRef.current
    ) {
      setStatusNotice('当前终端未附着，这次输入没有发送。请等附着完成或点「接回」。');
      return;
    }
    if (bytes.length === 0) return;
    if (!canSendInput(bytes.length, pendingIdsRef.current.size, socket.bufferedAmount)) {
      setStatusNotice('输入未发送：终端待确认输入过多或本次输入过长，请等待回执后重新输入；没有自动重放。');
      return;
    }
    for (const part of splitInputBytes(bytes)) {
      const id = String(nextIdRef.current);
      nextIdRef.current += 1;
      try {
        socket.send(encodeInputFrame(id, encodeBase64(part)));
      } catch {
        setStatusNotice('输入发送中断，部分内容可能已发送，执行结果未知；请先核对终端，不会自动重发。');
        socket.close();
        break;
      }
      pendingIdsRef.current.add(id);
    }
    setOutstanding(pendingIdsRef.current.size);
  }, []);

  /** 按视口拟合，并把真实列行发给节点；只有附着后才发 resize */
  const fitAndSend = useCallback(() => {
    const fit = fitRef.current;
    const term = termRef.current;
    if (fit === null || term === null) {
      return;
    }
    const host = hostRef.current;
    if (host === null || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    let proposed: ReturnType<FitAddon['proposeDimensions']>;
    try {
      proposed = fit.proposeDimensions();
    } catch {
      return;
    }
    const clamped = proposed === undefined ? null : clampTerminalSize(proposed.cols, proposed.rows);
    if (clamped !== null) {
      term.resize(proposed!.cols, proposed!.rows);
      setMeasured(true);
    }
    if (clamped === null) {
      return;
    }
    const sent = sentSizeRef.current;
    if (sent !== null && sent.cols === clamped.cols && sent.rows === clamped.rows) {
      return;
    }
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN || !attachedRef.current || !writableRef.current) {
      return;
    }
    const id = String(nextIdRef.current);
    nextIdRef.current += 1;
    socket.send(encodeResizeFrame(id, clamped.cols, clamped.rows));
    sentSizeRef.current = { ...clamped, id };
  }, []);

  // 全屏模式：Esc 退出全屏，锁定页面滚动并重新拟合终端尺寸
  useEffect(() => {
    if (!fullscreen) {
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const timer = window.setTimeout(() => fitAndSend(), 60);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown, true);
      window.clearTimeout(timer);
    };
  }, [fullscreen, fitAndSend]);

  useEffect(() => {
    if (fullscreen) {
      return;
    }
    const timer = window.setTimeout(() => fitAndSend(), 60);
    return () => window.clearTimeout(timer);
  }, [fullscreen, fitAndSend]);

  // 挂载终端：曜石深底 #0a0e14，关闭 OSC 0/1/2/8/52，远端输出不能改标题或碰剪贴板
  useEffect(() => {
    let cancelled = false;
    loadTerminalModules()
      .then(({ Terminal, FitAddon }) => {
        if (cancelled || hostRef.current === null || termRef.current !== null) {
          return;
        }
        const term = new Terminal({
          scrollback: 5000,
          cursorBlink: false,
          convertEol: false,
          fontSize: 13,
          lineHeight: 1.25,
          fontFamily:
            "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
          theme: {
            background: '#0a0e14',
            foreground: '#e2e8f0',
            cursor: '#34d399',
            selectionBackground: '#263b52',
            black: '#0a0e14',
            red: '#f87171',
            green: '#34d399',
            yellow: '#fbbf24',
            blue: '#60a5fa',
            magenta: '#c084fc',
            cyan: '#22d3ee',
            white: '#e2e8f0',
            brightBlack: '#64748b',
            brightRed: '#fca5a5',
            brightGreen: '#6ee7b7',
            brightYellow: '#fde68a',
            brightBlue: '#93c5fd',
            brightMagenta: '#d8b4fe',
            brightCyan: '#67e8f9',
            brightWhite: '#f8fafc',
          },
        });
        // 不允许远端终端控制序列触发链接、网页标题或剪贴板动作
        for (const id of [0, 1, 2, 8, 52]) {
          term.parser.registerOscHandler(id, () => true);
        }
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(hostRef.current);
        termRef.current = term;
        fitRef.current = fit;
        term.attachCustomKeyEventHandler((event) => {
          const allowed = allowTerminalKey(event, pendingIdsRef.current.size);
          if (!allowed) {
            event.preventDefault();
            setStatusNotice('长按产生的重复按键未发送：上一输入仍在等待回执。可松开后再次按键。');
          }
          return allowed;
        });
        fitAndSend();
        term.onData((data) => {
          sendBytes(encoder.encode(data));
        });
        term.onBinary((data) => {
          const bytes = new Uint8Array(data.length);
          for (let index = 0; index < data.length; index += 1) {
            bytes[index] = data.charCodeAt(index);
          }
          sendBytes(bytes);
        });
        term.onSelectionChange(() => {
          setSelection(term.getSelection());
        });
        setReady(true);
        setPhase('idle');
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setReady(false);
        setPhase('error');
        setFailure(
          `终端组件加载失败：${error instanceof Error ? error.message : String(error)}。刷新页面重试；这不影响电源与状态。`,
        );
      });
    return () => {
      cancelled = true;
      const term = termRef.current;
      termRef.current = null;
      fitRef.current = null;
      term?.dispose();
    };
  }, [sendBytes, fitAndSend]);

  // 拟合跟随容器尺寸；只在布局稳定后发一次，避免拖动窗口时刷帧
  useEffect(() => {
    if (!ready) {
      return;
    }
    const host = hostRef.current;
    if (host === null) return;
    let timer = 0;
    const scheduleFit = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(fitAndSend, 160);
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleFit) : null;
    observer?.observe(host);
    window.addEventListener('resize', scheduleFit);
    scheduleFit();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', scheduleFit);
      window.clearTimeout(timer);
    };
  }, [ready, fitAndSend]);

  useEffect(() => {
    if (!running && pendingIdsRef.current.size > 0) {
      pendingIdsRef.current.clear();
      setOutstanding(0);
      setStatusNotice('程序已停止，部分输入未收到回执，执行结果未知；不会自动重发。');
    }
  }, [running]);

  // 能力稍后到达时才补开连接；已有连接不因能力位变化而销毁。
  useEffect(() => {
    if (capable && running && runId && socketRef.current === null && !exitedRef.current && !accessLost) {
      setReconnectNonce((value) => value + 1);
    }
  }, [capable, running, runId, accessLost]);

  // 建立并维持当前代次的连接
  useEffect(() => {
    const runId = connectionRun;
    if (!canOpenTerminal(ready, measured, runningRef.current, runId, exitedRef.current, accessLost) || !runId) {
      return;
    }
    let cancelled = false;
    let socket: WebSocket | null = null;
    let retryTimer = 0;
    let autoRetried = false;

    const handleEvent = (event: TerminalEvent) => {
      switch (event.kind) {
        case 'attached': {
          if (event.runId !== runId) {
            setPhase('error');
            setFailure(`附着到的是${event.runId}，与当前运行代次不一致；已断开，避免把输入发给别的代次。`);
            socket?.close();
            return;
          }
          if (event.instanceId !== '' && event.instanceId !== instanceId) {
            setPhase('error');
            setFailure('附着到的实例与当前页面不一致；已断开。');
            socket?.close();
            return;
          }
          attachedRef.current = true;
          setPhase('attached');
          setFailure(null);
          fitAndSend();
          return;
        }
        case 'output': {
          if (!attachedRef.current) {
            return;
          }
          // 接回时服务端可能从 afterSeq 起回放：按 seq 去重，避免重复写屏
          const last = lastSeqRef.current;
          if (last !== null) {
            const order = compareU64(event.seq, last);
            if (order === null) {
              setFailure('节点发来的输出序号不是十进制 uint64，已忽略这一帧。');
              return;
            }
            if (order <= 0) {
              return;
            }
          }
          const bytes = decodeBase64(event.data);
          if (bytes === null) {
            setFailure('节点发来的终端输出不是合法 Base64；已停止显示这一帧。');
            return;
          }
          termRef.current?.write(bytes);
          lastSeqRef.current = event.seq;
          setLastSeqText(event.seq);
          return;
        }
        case 'gap': {
          setGap(event.firstAvailableSeq);
          return;
        }
        case 'acceptedInputId': {
          pendingIdsRef.current.delete(event.id);
          setOutstanding(pendingIdsRef.current.size);
          return;
        }
        case 'resized': {
          if (event.applied && event.cols !== undefined && event.rows !== undefined) {
            setSize({ cols: event.cols, rows: event.rows });
          } else if (!event.applied) {
            if (sentSizeRef.current?.id === event.id) sentSizeRef.current = null;
            setStatusNotice(
              `节点没有应用这次尺寸调整${event.error === undefined || event.error === '' ? '' : `：${event.error}`}；界面保留上一次实际尺寸。`,
            );
          }
          return;
        }
        case 'exited': {
          exitedRef.current = true;
          if (pendingIdsRef.current.size > 0) setStatusNotice('终端已结束，部分输入未收到回执，执行结果未知；不会自动重发。');
          pendingIdsRef.current.clear();
          setOutstanding(0);
          setExitCode(event.exitCode ?? null);
          setPhase('exited');
          attachedRef.current = false;
          if (!exitNotifiedRef.current) {
            exitNotifiedRef.current = true;
            onExited();
          }
          return;
        }
        case 'error': {
          if (event.code === 'accessDenied' || event.code === 'sessionExpired') {
            setAccessLost(true);
            termRef.current?.reset();
            lastSeqRef.current = null;
            setLastSeqText(null);
            pendingIdsRef.current.clear();
            setOutstanding(0);
            onAccessLost();
          }
          setPhase('error');
          setFailure(
            `终端连接被拒绝${event.code === '' ? '' : `（${event.code}）`}：${event.message === '' ? '节点未给出原因' : event.message}`,
          );
          return;
        }
        default:
          return;
      }
    };

    const connect = () => {
      if (cancelled || exitedRef.current || accessLost) return;
      if (!runningRef.current) {
        setPhase('closed');
        return;
      }
      let url = '';
      try {
        url = terminalSocketUrl(instanceId, runId, lastSeqRef.current, window.location.href);
      } catch (error: unknown) {
        setPhase('error');
        setFailure(`无法构造终端连接地址：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      setPhase('connecting');
      try {
        socket = new WebSocket(url, TERMINAL_SUBPROTOCOL);
      } catch (error: unknown) {
        setPhase('error');
        setFailure(`浏览器拒绝建立终端连接：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      socketRef.current = socket;
      const currentSocket = socket;
      currentSocket.onopen = () => {
        if (cancelled || socketRef.current !== currentSocket) return;
        if (currentSocket.protocol !== '' && currentSocket.protocol !== TERMINAL_SUBPROTOCOL) {
          setPhase('error');
          setFailure(`服务端协商的终端子协议是「${currentSocket.protocol}」，与本页不兼容；未发送任何输入。`);
          currentSocket.close();
        }
      };
      currentSocket.onmessage = (message: MessageEvent) => {
        if (cancelled || socketRef.current !== currentSocket) return;
        if (typeof message.data !== 'string') {
          setFailure('终端连接收到非文本帧，已忽略。');
          return;
        }
        const event = parseTerminalEvent(message.data);
        if (event === null) {
          setFailure('终端连接收到无法解析的帧，已忽略；输出可能不完整。');
          return;
        }
        handleEvent(event);
      };
      currentSocket.onclose = (event) => {
        if (cancelled || socketRef.current !== currentSocket) return;
        if (event.reason === 'accessDenied' || event.reason === 'sessionExpired') {
          handleEvent({ kind: 'error', code: event.reason, message: '实例访问或会话已失效' });
          socketRef.current = null;
          attachedRef.current = false;
          return;
        }
        socketRef.current = null;
        attachedRef.current = false;
        sentSizeRef.current = null;
        if (pendingIdsRef.current.size > 0) setStatusNotice('连接已结束，部分输入未收到回执，执行结果未知；不会自动重发。');
        pendingIdsRef.current.clear();
        setOutstanding(0);
        if (exitedRef.current) return;
        if (!autoRetried && runningRef.current) {
          autoRetried = true;
          setPhase('connecting');
          retryTimer = window.setTimeout(connect, 700);
          return;
        }
        setPhase('closed');
      };
      currentSocket.onerror = () => {
        // 具体原因由 onclose/error 帧给出；这里不谎报成功或失败
      };
    };

    connect();
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      attachedRef.current = false;
      if (socketRef.current === socket) socketRef.current = null;
      sentSizeRef.current = null;
      if (pendingIdsRef.current.size > 0) setStatusNotice('连接已结束，部分输入未收到回执，执行结果未知；不会自动重发。');
      pendingIdsRef.current.clear();
      setOutstanding(0);
      socket?.close();
    };
  }, [ready, measured, connectionRun, instanceId, reconnectNonce, fitAndSend, onExited, onAccessLost, accessLost]);

  const handleReconnect = () => {
    setFailure(null);
    setGap(null);
    setReconnectNonce((value) => value + 1);
  };

  const handleCopySelection = async () => {
    const text = termRef.current?.getSelection() ?? '';
    if (text === '') {
      setStatusNotice('没有选中文本：先在终端里拖选，再复制。');
      return;
    }
    setStatusNotice(await copyWithNotice(text, '终端选中内容', hostRef.current));
  };

  const phaseText = (() => {
    if (failure !== null) {
      return '终端连接失败';
    }
    if (!isRunningState(state) && phase !== 'loading' && phase !== 'error') {
      return '只读：保留本页已收到的输出';
    }
    switch (phase) {
      case 'loading':
        return '正在加载终端组件';
      case 'idle':
        return running ? '等待附着' : '程序未运行';
      case 'connecting':
        return '正在附着当前运行代次';
      case 'attached':
        return '已附着';
      case 'closed':
        return '连接已断开';
      case 'exited':
        return '程序已退出';
      case 'error':
        return '连接失败';
    }
  })();

  const overlay =
    !running && !exitedRef.current && lastSeqRef.current === null
      ? '程序未运行，没有可附着的终端。启动后这里会显示实时输出。'
      : null;

  if (accessLost) {
    return <Banner type="warning" fullMode={false} bordered description="终端访问已失效，已清除本页输出。请刷新实例详情核对权限。" />;
  }

  return (
    <section
      className={fullscreen ? `${styles.terminal} ${styles.terminalFullscreen}` : styles.terminal}
      aria-label="实例终端"
    >
      <div className={styles.terminalBar}>
        <span className={styles.terminalPhaseWrap}>
          <span className={styles.terminalDot} data-phase={phase} aria-hidden="true" />
          <span className={styles.terminalPhase} data-phase={phase}>
            {phaseText}
          </span>
        </span>
        <span className={styles.terminalFact}>
          尺寸{' '}
          <span className={styles.mono}>{size === null ? (running && capable ? '等待节点回执' : '节点未返回') : `${size.cols} × ${size.rows}`}</span>
        </span>
        <span className={styles.terminalFact}>
          最后序号 <span className={styles.mono}>{lastSeqText ?? '—'}</span>
        </span>
        {outstanding === 0 ? null : (
          <span className={styles.terminalFact}>待确认输入 {outstanding}</span>
        )}
        <div className={styles.terminalActions}>
          <Tooltip content="回到输出最底部" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconChevronDown />}
              aria-label="回到输出最底部"
              onClick={() => termRef.current?.scrollToBottom()}
            />
          </Tooltip>
          <Tooltip content="复制终端中选中的文本" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconCopy />}
              disabled={selection === ''}
              aria-label="复制终端中选中的文本"
              onClick={() => void handleCopySelection()}
            />
          </Tooltip>
          <Tooltip content={fullscreen ? '退出全屏（Esc）' : '全屏终端'} trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={fullscreen ? <IconShrink /> : <IconExpand />}
              aria-label={fullscreen ? '退出终端全屏' : '全屏显示终端'}
              onClick={() => setFullscreen((previous) => !previous)}
            />
          </Tooltip>
          <Button
            theme="borderless"
            size="small"
            icon={<IconRefresh />}
            disabled={!running || !capable || !runId || exitedRef.current || accessLost}
            onClick={handleReconnect}
          >
            接回
          </Button>
        </div>
      </div>

      {gap === null ? null : (
        <Banner
          type="warning"
          fullMode={false}
          bordered
          icon={null}
          className={styles.terminalBanner}
          description={`历史输出有缺口：节点只保留从 #${gap} 起的输出。缺口前的内容没有补发，也不会伪造。`}
          onClose={() => setGap(null)}
        />
      )}
      {failure === null ? null : (
        <Banner
          type="danger"
          fullMode={false}
          bordered
          icon={null}
          className={styles.terminalBanner}
          description={failure}
          onClose={() => setFailure(null)}
        />
      )}
      {exitCode === null ? null : (
        <Banner
          type="info"
          fullMode={false}
          bordered
          icon={null}
          className={styles.terminalBanner}
          description={`程序已退出（退出码 ${exitCode}）；不会自动重连，也不会把关闭终端当成实例已停止。`}
          onClose={() => setExitCode(null)}
        />
      )}

      <div className={styles.terminalScreen}>
        <div
          className={styles.terminalHost}
          ref={hostRef}
          role="group"
          aria-label={`${instanceName} 的终端输出`}
        />
        {overlay === null ? null : <p className={styles.terminalOverlay}>{overlay}</p>}
      </div>

      <p className={styles.terminalHint}>
        运行时键盘输入直接发送到实例：Ctrl+C 会作为中断发送，复制请先拖选再按 Ctrl+Shift+C 或用工具栏按钮。
        {fullscreen ? '按 Esc 或点击右上角按钮退出全屏。' : '停止后只保留本页已收到的输出，刷新页面无法恢复；尺寸以节点回执为准。'}
      </p>
      <p className={styles.terminalStatus} role="status" aria-live="polite">
        {statusNotice}
      </p>
    </section>
  );
}
