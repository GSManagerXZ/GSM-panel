import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Button, Tooltip } from '@douyinfe/semi-ui';
import { InlineNotice } from '../../../../components/InlineNotice';
import {
  IconChevronDown,
  IconCommentStroked,
  IconCopy,
  IconExpand,
  IconRefresh,
  IconShrink,
} from '@douyinfe/semi-icons';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { copyWithNotice } from '../../../../lib/clipboard';
import { InfoHint } from '../InfoHint';
import {
  allowTerminalKey,
  canSendInput,
  clampTerminalSize,
  decodeBase64,
  encodeBase64,
  encodeInputFrame,
  encodeResizeFrame,
  parseTerminalEvent,
  splitInputBytes,
  terminalAttachBlock,
  terminalAttachedMismatch,
  terminalFailureKind,
  terminalGapText,
  terminalOutputVerdict,
  terminalPlaceholder,
  terminalWritable,
  TERMINAL_SUBPROTOCOL,
  terminalSocketUrl,
  type TerminalAttachInput,
  type TerminalEvent,
} from '../streams';
import {
  clampTerminalHeight,
  DEFAULT_TERMINAL_HEIGHT,
  MAX_TERMINAL_HEIGHT,
  MAX_TERMINAL_WIDTH,
  MIN_TERMINAL_HEIGHT,
  MIN_TERMINAL_WIDTH,
  readSavedTerminalHeight,
  readSavedTerminalWidth,
  resolveDraggedTerminalWidth,
  saveTerminalHeight,
  saveTerminalWidth,
} from './terminalSize';
import { loadTerminalModules } from './xterm';
import { ConsoleSelectionDialog, type ConsoleSelectionSnapshot } from '../ConsoleSelectionDialog';
import styles from '../detail.module.css';

const encoder = new TextEncoder();

/**
 * 终端全屏（.terminalFullscreen）的 z-index 是 1050，高于 Semi Modal 默认的 1000：
 * 只在全屏时把选区弹窗的 Semi zIndex 提到终端之上；非全屏沿用默认 1000，不改任何层级。
 */
const FULLSCREEN_SELECTION_MODAL_Z_INDEX = 1100;

type Phase = 'loading' | 'idle' | 'connecting' | 'attached' | 'closed' | 'error' | 'exited';

interface TerminalPanelProps {
  instanceId: string;
  instanceName: string;
  /** 归属节点：随选区快照交给助手时固定为当前实例所在节点 */
  nodeId: string;
  nodeName?: string;
  state: string;
  /** 已核实的运行代次；没有代次时不连接 */
  runId?: string;
  /** 该代次的实际运行方式；未知时不连接，也不按已保存方式猜 */
  runMode?: string;
  capable: boolean;
  /** 磁盘配额锁定：仍可附着读输出，键盘输入与粘贴不发送 */
  storageLocked?: boolean;
  onAccessLost: () => void;
  /** 程序退出后通知页面刷新详情（只通知一次） */
  onExited: () => void;
  /** 节点说原运行或能力已变化：通知页面刷新详情，按核实后的代次回接 */
  onStale?: () => void;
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
  nodeId,
  nodeName,
  state,
  runId,
  runMode,
  capable,
  storageLocked = false,
  onAccessLost,
  onExited,
  onStale,
}: TerminalPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  /** 选区弹窗是否打开：全屏 Esc 捕获监听据此让位给弹窗，先收弹窗而不是退出终端全屏 */
  const aiDialogOpenRef = useRef(false);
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
  // 父级回调只当事件用：换身份不能重挂连接，否则会拆掉正在回放的流
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const onStaleRef = useRef(onStale);
  onStaleRef.current = onStale;

  const [ready, setReady] = useState(false);
  const [measured, setMeasured] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [gap, setGap] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [size, setSize] = useState<AppliedSize | null>(null);
  const [outstanding, setOutstanding] = useState(0);
  const [selection, setSelection] = useState('');
  /** 终端选区上方「询问 AI」按钮的定位（相对 .terminalScreen） */
  const [aiAnchor, setAiAnchor] = useState<{ top: number; right: number; placement: 'above' | 'below' } | null>(null);
  /** 点击「询问 AI」时固定的选区快照；关闭后丢弃，重新选择会生成新快照 */
  const [aiSnapshot, setAiSnapshot] = useState<ConsoleSelectionSnapshot | null>(null);
  aiDialogOpenRef.current = aiSnapshot !== null;
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [statusNotice, setStatusNotice] = useState('');
  const [lastSeqText, setLastSeqText] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState<number>(() => readSavedTerminalHeight());
  const [terminalWidth, setTerminalWidth] = useState<number | null>(() => readSavedTerminalWidth());
  const [resizingAxis, setResizingAxis] = useState<'y' | 'x' | 'xy' | null>(null);
  const dragRef = useRef<{
    axis: 'y' | 'x' | 'xy';
    pointerId: number;
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
    containerWidth: number;
    latestWidth: number | null;
    latestHeight: number;
  } | null>(null);

  // 只读连接不发输入与尺寸；停机态按已核实的代次与实际方式回放节点保留的输出
  const writable = terminalWritable(state, capable);
  const writableRef = useRef(false);
  writableRef.current = writable;
  const storageLockedRef = useRef(false);
  storageLockedRef.current = storageLocked;
  const [accessLost, setAccessLost] = useState(false);
  const attachInput: TerminalAttachInput = {
    ready,
    measured,
    state,
    capable,
    runId,
    runMode,
    exited: exitedRef.current,
    accessLost,
  };
  const attachBlock = terminalAttachBlock(attachInput);
  const attachable = attachBlock === null;
  const attachRef = useRef(false);
  attachRef.current = attachable;

  /** 向当前连接发字节；未附着时只提示，不排队、不重放 */
  const sendBytes = useCallback((bytes: Uint8Array) => {
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN || !attachedRef.current) {
      setStatusNotice('当前终端未附着，这次输入没有发送。请等附着完成或点「接回」。');
      return;
    }
    if (exitedRef.current) {
      setStatusNotice('该代次已退出，终端只读：这次输入没有发送。');
      return;
    }
    if (storageLockedRef.current) {
      setStatusNotice('磁盘使用受限：终端当前只读，这次输入没有发送。可删除文件释放空间，或由管理员调整配额。');
      return;
    }
    if (!writableRef.current) {
      setStatusNotice('该代次已停止或正在停止，终端只读：这次输入没有发送。');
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
        setStatusNotice('输入发送中断，部分内容可能已发送，执行结果未知；请先核对终端，重发需手动操作。');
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

  /**
   * 读取 xterm 自己渲染的选区层，得到选区在终端画面里的像素包围盒：
   * 取所有选区片段的最上边与最右边，把「询问 AI」按钮贴到选区右上方。
   * 选区滚动出可视区（片段为空）时返回 null，不悬空显示按钮。
   */
  const measureAiAnchor = useCallback((): { top: number; right: number; placement: 'above' | 'below' } | null => {
    const host = hostRef.current;
    const screen = screenRef.current;
    if (host === null || screen === null) return null;
    const layer = host.querySelector<HTMLElement>('.xterm-selection');
    if (layer === null) return null;
    const screenRect = screen.getBoundingClientRect();
    let minTop = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    for (const child of Array.from(layer.children)) {
      const rect = child.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      minTop = Math.min(minTop, rect.top);
      maxRight = Math.max(maxRight, rect.right);
    }
    if (!Number.isFinite(minTop) || !Number.isFinite(maxRight)) return null;
    const top = minTop - screenRect.top;
    const right = Math.max(4, screenRect.right - maxRight + 2);
    // 选区在第一行附近时上方放不下按钮，改为贴在选区右上角内侧；其余情况悬在选区上边缘上方
    const above = top >= 40;
    return { top: above ? top - 6 : Math.max(4, top + 2), right, placement: above ? 'above' : 'below' };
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
        // 选区弹窗打开时不拦截 Esc：让 Semi Modal 先关闭弹窗并保持终端全屏；弹窗关闭后 Esc 再退出全屏
        if (aiDialogOpenRef.current) return;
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
          // 选区层在 xterm 下一次渲染时才更新；等一帧再量选区位置
          window.requestAnimationFrame(() => {
            const current = termRef.current?.getSelection() ?? '';
            setSelection(current);
            setAiAnchor(current === '' ? null : measureAiAnchor());
          });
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
  }, [sendBytes, fitAndSend, measureAiAnchor]);

  // 终端滚动或窗口尺寸变化时重新量选区位置；选区滚出可视区则收起按钮
  useEffect(() => {
    if (!ready) return undefined;
    const host = hostRef.current;
    if (host === null) return undefined;
    const viewport = host.querySelector<HTMLElement>('.xterm-viewport');
    const sync = () => {
      const current = termRef.current?.getSelection() ?? '';
      setSelection(current);
      setAiAnchor(current === '' ? null : measureAiAnchor());
    };
    const onScroll = () => {
      window.requestAnimationFrame(sync);
    };
    viewport?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      viewport?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [ready, measureAiAnchor]);

  // 换实例或换运行代次：丢弃旧选区与旧弹窗快照，绝不把上一代的内容发出去
  useEffect(() => {
    setAiSnapshot(null);
    setAiAnchor(null);
    setSelection('');
  }, [instanceId, runId]);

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
    if (!writable && pendingIdsRef.current.size > 0) {
      pendingIdsRef.current.clear();
      setOutstanding(0);
      setStatusNotice('程序已停止，部分输入未收到回执，执行结果未知；重发需手动操作。');
    }
  }, [writable]);

  useEffect(() => {
    const term = termRef.current;
    if (ready && term !== null) {
      term.options.disableStdin = storageLocked;
    }
  }, [ready, storageLocked]);

  // 建立并维持当前代次的连接；依赖里没有状态与能力位，已开的连接不因停止或能力位变化而重开
  useEffect(() => {
    if (runId === undefined || runId === '' || !attachRef.current) {
      return;
    }
    let cancelled = false;
    let socket: WebSocket | null = null;
    let retryTimer = 0;
    let autoRetried = false;
    let staleNotified = false;

    const notifyStale = () => {
      if (staleNotified) {
        return;
      }
      staleNotified = true;
      onStaleRef.current?.();
    };

    const handleEvent = (event: TerminalEvent) => {
      switch (event.kind) {
        case 'attached': {
          const mismatch = terminalAttachedMismatch({ instanceId, runId }, event);
          if (mismatch === 'run') {
            setPhase('error');
            setFailure(`附着到的是${event.runId}，与当前运行代次不一致；已断开，避免把输入发给别的代次。`);
            socket?.close();
            return;
          }
          if (mismatch === 'instance') {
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
          const verdict = terminalOutputVerdict(lastSeqRef.current, event.seq);
          if (verdict === 'invalid') {
            setFailure('节点发来的输出序号不是十进制 uint64，已忽略这一帧。');
            return;
          }
          if (verdict === 'duplicate') {
            return;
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
          if (pendingIdsRef.current.size > 0) setStatusNotice('终端已结束，部分输入未收到回执，执行结果未知；重发需手动操作。');
          pendingIdsRef.current.clear();
          setOutstanding(0);
          setExitCode(event.exitCode ?? null);
          setPhase('exited');
          attachedRef.current = false;
          if (!exitNotifiedRef.current) {
            exitNotifiedRef.current = true;
            onExitedRef.current();
          }
          return;
        }
        case 'error': {
          const kind = terminalFailureKind(event.code);
          if (kind === 'accessLost') {
            setAccessLost(true);
            termRef.current?.reset();
            lastSeqRef.current = null;
            setLastSeqText(null);
            pendingIdsRef.current.clear();
            setOutstanding(0);
            onAccessLostRef.current();
          }
          if (kind === 'stale') {
            notifyStale();
          }
          setPhase('error');
          setFailure(
            `终端连接被拒绝${event.code === '' ? '' : `（${event.code}）`}：${event.message === '' ? '节点未给出原因' : event.message}${
              kind === 'stale' ? '。已请求刷新实例详情，核对代次后可点「接回」。' : ''
            }`,
          );
          return;
        }
        default:
          return;
      }
    };

    const connect = () => {
      if (cancelled || exitedRef.current || accessLost) return;
      if (!attachRef.current) {
        setPhase('idle');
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
        socketRef.current = null;
        attachedRef.current = false;
        sentSizeRef.current = null;
        if (pendingIdsRef.current.size > 0) setStatusNotice('连接已结束，部分输入未收到回执，执行结果未知；重发需手动操作。');
        pendingIdsRef.current.clear();
        setOutstanding(0);
        const kind = terminalFailureKind(event.reason);
        if (kind === 'accessLost') {
          handleEvent({ kind: 'error', code: event.reason, message: '实例访问或会话已失效' });
          return;
        }
        if (kind === 'stale') {
          notifyStale();
          setPhase('error');
          setFailure('终端连接已关闭：原运行或能力已变化（staleRun）。已请求刷新实例详情，核对代次后可点「接回」。');
          return;
        }
        if (exitedRef.current) return;
        // 重连有界：每次连接最多自动重试一次，之后停在「连接已断开」，由用户点「接回」
        if (!autoRetried && !staleNotified && attachRef.current) {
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
      if (pendingIdsRef.current.size > 0) setStatusNotice('连接已结束，部分输入未收到回执，执行结果未知；重发需手动操作。');
      pendingIdsRef.current.clear();
      setOutstanding(0);
      socket?.close();
    };
  }, [ready, measured, runId, instanceId, reconnectNonce, fitAndSend, accessLost]);

  // 没有连接且已核实可附着时才补开一次；已开的连接不因停止或能力位变化而重开
  useEffect(() => {
    if (socketRef.current === null && attachable) {
      setReconnectNonce((value) => value + 1);
    }
  }, [attachable]);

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

  /** 点击浮出的「询问 AI」：把此刻的选区原文与可用原运行代次固定为快照；打开弹窗本身不发请求 */
  const openAiSelection = () => {
    if (selection === '') return;
    setAiSnapshot({
      text: selection,
      source: 'terminal',
      ...(runId === undefined || runId === '' ? {} : { runId }),
    });
  };

  /** 关闭弹窗或重新选择：丢弃已固定的快照，按当前选区重新决定是否显示入口按钮 */
  const closeAiSelection = () => {
    setAiSnapshot(null);
    window.requestAnimationFrame(() => {
      const current = termRef.current?.getSelection() ?? '';
      setSelection(current);
      setAiAnchor(current === '' ? null : measureAiAnchor());
    });
  };

  const measureContainerWidth = () => {
    const parent = panelRef.current?.parentElement;
    if (parent !== null && parent !== undefined && parent.clientWidth > 0) {
      return parent.clientWidth;
    }
    const panelWidth = panelRef.current?.getBoundingClientRect().width ?? 0;
    return panelWidth > 0 ? panelWidth : MAX_TERMINAL_WIDTH;
  };

  const startResizeDrag = (axis: 'y' | 'x' | 'xy') => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (fullscreen || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const containerWidth = measureContainerWidth();
    const currentWidth = panelRef.current?.getBoundingClientRect().width ?? terminalWidth ?? containerWidth;
    dragRef.current = {
      axis,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: Math.round(currentWidth),
      startHeight: terminalHeight,
      containerWidth,
      latestWidth: terminalWidth,
      latestHeight: terminalHeight,
    };
    setResizingAxis(axis);
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    if (drag.axis === 'y' || drag.axis === 'xy') {
      const maxViewport =
        typeof window !== 'undefined' ? Math.max(MIN_TERMINAL_HEIGHT, Math.round(window.innerHeight * 0.85)) : MAX_TERMINAL_HEIGHT;
      const nextHeight = clampTerminalHeight(
        drag.startHeight + (event.clientY - drag.startY),
        Math.min(MAX_TERMINAL_HEIGHT, maxViewport),
      );
      drag.latestHeight = nextHeight;
      setTerminalHeight(nextHeight);
    }
    if (drag.axis === 'x' || drag.axis === 'xy') {
      const nextWidth = resolveDraggedTerminalWidth(
        drag.startWidth + (event.clientX - drag.startX),
        drag.containerWidth,
      );
      drag.latestWidth = nextWidth;
      setTerminalWidth(nextWidth);
    }
  };

  const finishResizeDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setResizingAxis(null);
    if (drag.axis === 'y' || drag.axis === 'xy') {
      const savedHeight = saveTerminalHeight(drag.latestHeight);
      setTerminalHeight(savedHeight);
    }
    if (drag.axis === 'x' || drag.axis === 'xy') {
      const savedWidth = saveTerminalWidth(drag.latestWidth);
      setTerminalWidth(savedWidth);
    }
    window.requestAnimationFrame(() => fitAndSend());
  };

  const handleResizeDoubleClick = (axis: 'y' | 'x' | 'xy') => () => {
    if (fullscreen) {
      return;
    }
    if (axis === 'y' || axis === 'xy') {
      const savedHeight = saveTerminalHeight(DEFAULT_TERMINAL_HEIGHT);
      setTerminalHeight(savedHeight);
    }
    if (axis === 'x' || axis === 'xy') {
      const savedWidth = saveTerminalWidth(null);
      setTerminalWidth(savedWidth);
    }
    window.requestAnimationFrame(() => fitAndSend());
  };

  const handleHeightKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (fullscreen) {
      return;
    }
    let next: number | null = null;
    if (event.key === 'ArrowDown') {
      next = terminalHeight + 24;
    } else if (event.key === 'ArrowUp') {
      next = terminalHeight - 24;
    } else if (event.key === 'Home') {
      next = DEFAULT_TERMINAL_HEIGHT;
    }
    if (next === null) {
      return;
    }
    event.preventDefault();
    const saved = saveTerminalHeight(next);
    setTerminalHeight(saved);
    window.requestAnimationFrame(() => fitAndSend());
  };

  const handleWidthKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (fullscreen) {
      return;
    }
    const containerWidth = measureContainerWidth();
    const currentWidth = panelRef.current?.getBoundingClientRect().width ?? terminalWidth ?? containerWidth;
    let next: number | null | undefined;
    if (event.key === 'ArrowLeft') {
      next = resolveDraggedTerminalWidth(currentWidth - 24, containerWidth);
    } else if (event.key === 'ArrowRight') {
      next = resolveDraggedTerminalWidth(currentWidth + 24, containerWidth);
    } else if (event.key === 'Home') {
      next = null;
    }
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    const saved = saveTerminalWidth(next);
    setTerminalWidth(saved);
    window.requestAnimationFrame(() => fitAndSend());
  };

  const handleCornerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (fullscreen) {
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setTerminalHeight(saveTerminalHeight(DEFAULT_TERMINAL_HEIGHT));
      setTerminalWidth(saveTerminalWidth(null));
      window.requestAnimationFrame(() => fitAndSend());
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      handleHeightKeyDown(event);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      handleWidthKeyDown(event);
    }
  };

  const phaseText = (() => {
    if (failure !== null) {
      return '终端连接失败';
    }
    const readOnly = !writable || storageLocked;
    switch (phase) {
      case 'loading':
        return '正在加载终端组件';
      case 'idle':
        return attachable
          ? storageLocked
            ? '等待只读附着（磁盘使用受限）'
            : readOnly
              ? '等待读取已结束代次的保留输出'
              : '等待附着'
          : '没有可附着的终端';
      case 'connecting':
        return storageLocked
          ? '正在只读附着（磁盘使用受限）'
          : readOnly
            ? '正在读取该代次的保留输出'
            : '正在附着当前运行代次';
      case 'attached':
        return storageLocked
          ? '只读：磁盘使用受限，可查看输出'
          : readOnly
            ? '只读：已附着，正在回放保留输出'
            : '已附着';
      case 'closed':
        return '连接已断开';
      case 'exited':
        return readOnly ? '只读：程序已退出' : '程序已退出';
      case 'error':
        return '连接失败';
    }
  })();

  const overlay = terminalPlaceholder({ ...attachInput, phase, hasOutput: lastSeqText !== null });

  if (accessLost) {
    return <InlineNotice type="warning" description="终端访问已失效，已清除本页输出。请刷新实例详情核对权限。" />;
  }

  return (
    <>
    <section
      ref={panelRef}
      className={fullscreen ? `${styles.terminal} ${styles.terminalFullscreen}` : styles.terminal}
      style={fullscreen || terminalWidth === null ? undefined : { width: `${terminalWidth}px` }}
      aria-label="实例终端"
    >
      <div className={styles.terminalBar}>
        <span className={styles.terminalPhaseWrap}>
          <span className={styles.terminalDot} data-phase={phase} aria-hidden="true" />
          <span className={styles.terminalPhase} data-phase={phase}>
            {phaseText}
          </span>
        </span>
        {runId === undefined || runId === '' ? null : (
          <Tooltip content={`终端运行代次 ${runId}`} trigger="hover">
            <span className={`${styles.terminalBadge} ${styles.mono}`}>{runId.slice(0, 8)}</span>
          </Tooltip>
        )}
        {size === null ? null : (
          <Tooltip content="当前节点回执的终端列×行尺寸" trigger="hover">
            <span className={`${styles.terminalBadge} ${styles.mono}`}>
              {size.cols} × {size.rows}
            </span>
          </Tooltip>
        )}
        {lastSeqText === null ? null : (
          <Tooltip content={`最后输出序号 #${lastSeqText}`} trigger="hover">
            <span className={`${styles.terminalBadge} ${styles.mono}`}>#{lastSeqText}</span>
          </Tooltip>
        )}
        {outstanding === 0 ? null : (
          <span className={styles.terminalFact}>待确认 {outstanding}</span>
        )}
        <div className={styles.terminalActions}>
          <InfoHint
            inverted
            label="终端使用与审计说明"
            content={
              <div className={styles.infoList}>
                <p>运行时键盘输入直接发送到实例：Ctrl+C 发送中断，复制请先拖选再按 Ctrl+Shift+C 或点复制按钮。</p>
                <p>停止或退出后可以只读回放节点保留的该代次输出：不发送输入与尺寸，节点没有保留的部分不会补发。拖动底部、右侧或右下角边缘可自由调整终端高度与宽度（双击恢复默认），自动保存在浏览器中。</p>
                <p>打开终端不创建进程、不补发启动，离开只退订；审计至多记录一次「使用实例终端」，不记录按键或输出。</p>
              </div>
            }
          />
          <Tooltip content="滚动到底部" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconChevronDown />}
              aria-label="回到输出最底部"
              onClick={() => termRef.current?.scrollToBottom()}
            />
          </Tooltip>
          <Tooltip content="复制选中文本" trigger="hover">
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
          <Tooltip content={attachBlock ?? '重新接回终端'} trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconRefresh />}
              aria-label="重新接回终端"
              disabled={!attachable}
              onClick={handleReconnect}
            />
          </Tooltip>
        </div>
      </div>

      {gap === null ? null : (
        <InlineNotice
          type="warning"
          description={terminalGapText(gap)}
          onClose={() => setGap(null)}
        />
      )}
      {failure === null ? null : (
        <InlineNotice
          type="danger"
          description={failure}
          onClose={() => setFailure(null)}
        />
      )}
      {exitCode === null ? null : (
        <InlineNotice
          type="info"
          description={`程序已退出（退出码 ${exitCode}）`}
          onClose={() => setExitCode(null)}
        />
      )}

      <div className={styles.terminalStage}>
        <div
          ref={screenRef}
          className={styles.terminalScreen}
          style={fullscreen ? undefined : { height: `${terminalHeight}px` }}
        >
          <div
            className={styles.terminalHost}
            ref={hostRef}
            role="group"
            aria-label={`${instanceName} 的终端输出`}
          />
          {overlay === null ? null : <p className={styles.terminalOverlay}>{overlay}</p>}
          {aiSnapshot === null && selection !== '' && aiAnchor !== null ? (
            <div
              className={styles.aiSelectionAnchor}
              data-placement={aiAnchor.placement}
              style={{ top: aiAnchor.top, right: aiAnchor.right }}
            >
              <Button
                size="small"
                theme="solid"
                type="primary"
                icon={<IconCommentStroked size="small" aria-hidden="true" />}
                onClick={openAiSelection}
              >
                询问 AI
              </Button>
            </div>
          ) : null}
        </div>

        {fullscreen ? null : (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整终端宽度（双击恢复满宽）"
            aria-valuemin={MIN_TERMINAL_WIDTH}
            aria-valuemax={MAX_TERMINAL_WIDTH}
            aria-valuenow={terminalWidth ?? undefined}
            tabIndex={0}
            title={`拖动调整终端宽度（当前 ${terminalWidth === null ? '自适应满宽' : `${terminalWidth}px`}，双击恢复满宽）`}
            className={
              resizingAxis === 'x' || resizingAxis === 'xy'
                ? `${styles.terminalResizerX} ${styles.terminalResizerXActive}`
                : styles.terminalResizerX
            }
            onPointerDown={startResizeDrag('x')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onDoubleClick={handleResizeDoubleClick('x')}
            onKeyDown={handleWidthKeyDown}
          >
            <span className={styles.terminalResizerGripX} aria-hidden="true" />
          </div>
        )}
      </div>

      {statusNotice === '' ? null : (
        <p className={styles.terminalStatus} role="status" aria-live="polite">
          {statusNotice}
        </p>
      )}

      {fullscreen ? null : (
        <div className={styles.terminalFooterResize}>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖动调整终端高度（双击恢复默认）"
            aria-valuemin={MIN_TERMINAL_HEIGHT}
            aria-valuemax={MAX_TERMINAL_HEIGHT}
            aria-valuenow={terminalHeight}
            tabIndex={0}
            title={`拖动调整终端高度（当前 ${terminalHeight}px，双击恢复默认）`}
            className={
              resizingAxis === 'y' || resizingAxis === 'xy'
                ? `${styles.terminalResizer} ${styles.terminalResizerActive}`
                : styles.terminalResizer
            }
            onPointerDown={startResizeDrag('y')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onDoubleClick={handleResizeDoubleClick('y')}
            onKeyDown={handleHeightKeyDown}
          >
            <span className={styles.terminalResizerGrip} aria-hidden="true" />
            {resizingAxis !== null ? (
              <span className={`${styles.terminalResizerHeight} ${styles.mono}`}>
                {terminalWidth === null ? '满宽' : `${terminalWidth}px`} × {terminalHeight}px
              </span>
            ) : null}
          </div>
          <div
            role="separator"
            aria-label="拖动右下角同时调整终端宽度与高度（双击恢复默认）"
            tabIndex={0}
            title="拖动右下角同时调整宽度与高度（双击恢复默认）"
            className={
              resizingAxis === 'xy'
                ? `${styles.terminalResizerCorner} ${styles.terminalResizerCornerActive}`
                : styles.terminalResizerCorner
            }
            onPointerDown={startResizeDrag('xy')}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onDoubleClick={handleResizeDoubleClick('xy')}
            onKeyDown={handleCornerKeyDown}
          >
            <span className={styles.terminalResizerCornerDot} aria-hidden="true" />
          </div>
        </div>
      )}
    </section>
    <ConsoleSelectionDialog
      visible={aiSnapshot !== null}
      snapshot={aiSnapshot}
      instanceId={instanceId}
      instanceName={instanceName}
      nodeId={nodeId}
      nodeName={nodeName}
      zIndex={fullscreen ? FULLSCREEN_SELECTION_MODAL_Z_INDEX : undefined}
      onSubmitted={() => setFullscreen(false)}
      onClose={closeAiSelection}
      onReselect={closeAiSelection}
    />
    </>
  );
}
