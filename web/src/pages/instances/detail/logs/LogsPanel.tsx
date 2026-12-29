import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Tag, Tooltip } from '@douyinfe/semi-ui';
import { IconChevronDown, IconCommentStroked, IconCopy, IconRefresh } from '@douyinfe/semi-icons';
import { InlineNotice } from '../../../../components/InlineNotice';
import { ApiError } from '../../../../api/http';
import { copyWithNotice } from '../../../../lib/clipboard';
import { InfoHint } from '../InfoHint';
import { ConsoleSelectionDialog, type ConsoleSelectionSnapshot } from '../ConsoleSelectionDialog';
import {
  appendLogPage,
  createLogBuffer,
  describeLogs,
  logErrorText,
  logText,
  parseLogPage,
  LOG_AUTO_RETRIES,
  LOG_PAGES_PER_TICK,
  LOG_PAGE_BYTES,
  LOG_POLL_MS,
  LOG_RETRY_MS,
  LOG_TAIL_WAIT_TICKS,
  LOG_TEXT_LIMIT,
  LOG_TICK_GAP_MS,
  type LogBuffer,
  type LogState,
} from './model';
import { instanceLogsApi } from './api';
import styles from '../detail.module.css';

export interface LogsPanelProps {
  instanceId: string;
  instanceName: string;
  /** 归属节点：随选区快照交给助手时固定为当前实例所在节点 */
  nodeId: string;
  nodeName?: string;
  /**
   * 已核实的普通进程代次：活动代次（或退出快照里明确为 native 的原代次）必须绑定它，
   * 不允许先按 latest 读；没有核实代次时省略，由首次请求取最新一代。
   */
  runId?: string;
  /** 该代次是否仍在运行（运行中或停止中）；停止后仍读取最后一代，但不再跟随 */
  live: boolean;
  /** 该代次的日志记录已结束时通知一次，让父级刷新状态，不必等 30 秒巡检 */
  onSettled?: () => void;
}

interface Snapshot {
  /** 是否已成功读到过至少一页 */
  ready: boolean;
  runId?: string;
  enabled: boolean;
  complete: boolean;
  hasMore: boolean;
  segments: number;
  lastSequence: string | null;
  gap: boolean;
  unavailable: boolean;
  droppedChunks: string;
  droppedChars: number;
  error: string | null;
  errorStatus?: number;
  text: string;
}

const EMPTY_SNAPSHOT: Snapshot = {
  ready: false,
  enabled: false,
  complete: false,
  hasMore: false,
  segments: 0,
  lastSequence: null,
  gap: false,
  unavailable: false,
  droppedChunks: '0',
  droppedChars: 0,
  error: null,
  text: '',
};

function phaseKeyOf(phase: LogState['phase']): 'attached' | 'connecting' | 'error' | 'idle' {
  if (phase === 'error') {
    return 'error';
  }
  if (phase === 'following') {
    return 'attached';
  }
  return phase === 'loading' ? 'connecting' : 'idle';
}

function overlayTextOf(state: LogState): string | null {
  switch (state.phase) {
    case 'loading':
      return '正在读取进程日志……';
    case 'notRecorded':
      return '这个代次启动时没有开启日志记录。';
    case 'noRun':
      return '还没有普通进程运行代次。';
    case 'empty':
      return '这个代次还没有输出。';
    case 'following':
      return '正在等待进程输出……';
    case 'error':
      return null;
    default:
      return '没有可显示的日志内容。';
  }
}

/**
 * 普通进程的只读日志：实例详情终端区域在活动代次为普通进程时显示这里，替代原「无网页终端」面板。
 * 事实口径：只读、不伪装成可输入 PTY；有已核实代次就绑定它（不先读 latest），之后只按序号向前读；
 * stdout/stderr 按到达顺序合并显示，只当纯文本；401/403/404 立即停读，离开页面则取消在途请求。
 */
export function LogsPanel({ instanceId, instanceName, nodeId, nodeName, runId, live, onSettled }: LogsPanelProps) {
  const bufferRef = useRef<LogBuffer | null>(null);
  if (bufferRef.current === null) {
    bufferRef.current = createLogBuffer();
  }
  /** 已绑定的普通进程代次：有已核实代次时一开始就是它 */
  const runIdRef = useRef<string | undefined>(runId === '' ? undefined : runId);
  /** 已读到的最后序号；null 表示还没读过（首次请求不带 afterSeq） */
  const cursorRef = useRef<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLPreElement>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const followRef = useRef(true);
  const settledRef = useRef(false);
  /** 父级刷新回调只作为事件用，不参与轮询循环的依赖，避免回调换身份就重挂循环 */
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY_SNAPSHOT);
  const [statusNotice, setStatusNotice] = useState('');
  const [follow, setFollow] = useState(true);
  followRef.current = follow;
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  /** 手动重试时递增：重建轮询循环，已绑定代次与游标保留在 ref 里 */
  const [nonce, setNonce] = useState(0);
  /** 日志选区右上方「询问 AI」按钮（相对 .logStage）；只在 <pre> 内的有效选区出现 */
  const [aiTrigger, setAiTrigger] = useState<{
    text: string;
    top: number;
    right: number;
    placement: 'above' | 'below';
  } | null>(null);
  /** 点击「询问 AI」时固定的选区快照；关闭后丢弃，重新选择会生成新快照 */
  const [aiSnapshot, setAiSnapshot] = useState<ConsoleSelectionSnapshot | null>(null);

  /**
   * 读取当前 DOM 选区：必须非空且完全位于日志 <pre> 内；位置取所有行片段的最上边与最右边，
   * 把按钮放在选区右上方。选区滚出日志可视区时返回 null，不悬空显示。
   */
  const readTextSelection = useCallback((): {
    text: string;
    top: number;
    right: number;
    placement: 'above' | 'below';
  } | null => {
    const pre = bodyRef.current;
    const stage = stageRef.current;
    const selection = window.getSelection();
    if (pre === null || stage === null || selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
      return null;
    }
    const range = selection.getRangeAt(0);
    if (!pre.contains(range.commonAncestorContainer)) return null;
    const text = range.toString();
    if (text === '') return null;
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    if (rects.length === 0) return null;
    const preRect = pre.getBoundingClientRect();
    const minTop = Math.min(...rects.map((rect) => rect.top));
    const maxBottom = Math.max(...rects.map((rect) => rect.bottom));
    if (minTop >= preRect.bottom || maxBottom <= preRect.top) return null;
    const stageRect = stage.getBoundingClientRect();
    const top = Math.max(preRect.top, minTop) - stageRect.top;
    const maxRight = Math.max(...rects.map((rect) => rect.right));
    const right = Math.max(4, stageRect.right - Math.min(preRect.right, maxRight) + 2);
    const above = top >= 40;
    return { text, top: above ? top - 6 : Math.max(4, top + 2), right, placement: above ? 'above' : 'below' };
  }, []);

  const syncTextSelection = useCallback(() => {
    setAiTrigger(readTextSelection());
  }, [readTextSelection]);

  /**
   * 清空已显示与可复制的日志，并解除代次绑定：401/403/404 与重新定位时用。
   * 后端为保护未授权用户会把撤权也报成 404，所以 404 同样不能再展示旧内容；
   * 同时重置 settled 标记，让重新定位后的代次还能再通知一次。
   */
  const resetLogs = useCallback(() => {
    bufferRef.current = createLogBuffer();
    runIdRef.current = undefined;
    cursorRef.current = null;
    settledRef.current = false;
    setAiSnapshot(null);
    setAiTrigger(null);
  }, []);

  // 选区变化（拖选、键盘选择、点击别处或日志更新导致选区塌缩）时同步按钮；滚动时重新量位置
  useEffect(() => {
    const onSelectionChange = () => {
      window.requestAnimationFrame(syncTextSelection);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('resize', onSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('resize', onSelectionChange);
    };
  }, [syncTextSelection]);

  // 换实例或换已绑定代次：丢弃旧选区与旧弹窗快照，绝不把上一代日志的选区发出去
  useEffect(() => {
    setAiSnapshot(null);
    setAiTrigger(null);
  }, [instanceId, runId]);

  // 标签页隐藏时停在这里：可见时才发请求，回到可见再继续读
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // 跟随最新输出：只有用户自己滚上去时才停；新增内容自动贴底不打断阅读位置
  useEffect(() => {
    if (!follow) {
      return;
    }
    const node = bodyRef.current;
    if (node !== null) {
      node.scrollTop = node.scrollHeight;
    }
  }, [snapshot.text, follow]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    let timer = 0;
    let pages = 0;
    let retries = 0;
    let idleTicks = 0;
    const controller = new AbortController();
    const buffer = bufferRef.current as LogBuffer;

    function schedule(delay: number) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void tick();
      }, delay);
    }

    /** 停读：不再排下一轮，已在途的请求随卸载/重试取消 */
    function fail(text: string, status: number | undefined) {
      setSnapshot((previous) => ({ ...previous, error: text, errorStatus: status }));
    }

    function settled() {
      if (settledRef.current) {
        return;
      }
      settledRef.current = true;
      onSettledRef.current?.();
    }

    async function tick(): Promise<void> {
      if (cancelled || controller.signal.aborted || document.visibilityState === 'hidden') {
        return;
      }
      let raw: unknown;
      try {
        raw = await instanceLogsApi.page(
          instanceId,
          {
            ...(runIdRef.current === undefined ? {} : { runId: runIdRef.current }),
            ...(cursorRef.current === null ? {} : { afterSeq: cursorRef.current }),
          },
          controller.signal,
        );
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        const status = error instanceof ApiError ? error.status : undefined;
        const reason = error instanceof ApiError ? error.reason : '';
        // 权限已失效：立即停读，清空已显示内容，不再展示已撤权的日志
        if (status === 401 || status === 403) {
          resetLogs();
          setSnapshot({
            ...EMPTY_SNAPSHOT,
            error: logErrorText(status, reason),
            errorStatus: status,
          });
          return;
        }
        // 404 可能是代次不存在，也可能是后端为保护未授权用户返回的撤权结果：同样清空内容，
        // 但保留「重新读取」重新定位最新代次，不自动轮询
        if (status === 404) {
          resetLogs();
          setSnapshot({
            ...EMPTY_SNAPSHOT,
            error: logErrorText(status, reason),
            errorStatus: status,
          });
          return;
        }
        retries += 1;
        const exhausted = retries > LOG_AUTO_RETRIES;
        fail(
          exhausted
            ? `${logErrorText(status, reason)} 已停止自动重试，可点「重新读取」再试。`
            : logErrorText(status, reason),
          status,
        );
        if (!exhausted) {
          timer = window.setTimeout(() => {
            void tick();
          }, LOG_RETRY_MS);
        }
        return;
      }
      if (cancelled || controller.signal.aborted) {
        return;
      }
      retries = 0;
      const page = parseLogPage(raw);
      if (page === null) {
        fail('日志响应不符合接口契约（缺少字段或序号不是十进制字符串）；可点「重新读取」再试。', undefined);
        return;
      }
      // 已绑定的代次必须一直对得上；返回缺 runId 也算不匹配，绝不把两代输出拼在一起
      if (runIdRef.current === undefined) {
        runIdRef.current = page.runId;
      } else if (page.runId !== runIdRef.current) {
        fail(
          page.runId === undefined
            ? '节点没有返回已绑定代次的编号；已停止读取，请刷新实例后重试。'
            : `节点返回的运行代次与已绑定的不一致（${page.runId}）；已停止读取，请刷新实例后重试。`,
          undefined,
        );
        return;
      }
      appendLogPage(buffer, page);
      cursorRef.current = page.nextAfterSequence;
      // gap/unavailable 是这段历史的事实，后续普通增量页不能把它改回 false
      setSnapshot((previous) => ({
        ready: true,
        ...(runIdRef.current === undefined ? {} : { runId: runIdRef.current }),
        enabled: page.enabled,
        complete: page.complete,
        hasMore: page.hasMore,
        segments: buffer.segments.length,
        lastSequence: buffer.lastSequence,
        gap: previous.gap || page.gap,
        unavailable: previous.unavailable || page.unavailable,
        droppedChunks: page.droppedChunks,
        droppedChars: buffer.droppedChars,
        error: null,
        text: logText(buffer),
      }));
      if (!page.enabled || runIdRef.current === undefined || page.unavailable) {
        // 未开启记录、没有代次或节点报告不可读：不再自动轮询，等用户重试或状态变化
        if (page.complete) {
          settled();
        }
        return;
      }
      if (page.hasMore) {
        pages += 1;
        // 历史很长时不要连续打满节点：读满本轮预算后先让出事件循环，并重置计数
        if (pages >= LOG_PAGES_PER_TICK) {
          pages = 0;
          schedule(LOG_TICK_GAP_MS);
        } else {
          schedule(0);
        }
        return;
      }
      pages = 0;
      if (page.complete) {
        // 该代次日志记录已结束：不再空轮询，并让父级立刻刷新一次状态
        settled();
        return;
      }
      if (liveRef.current) {
        idleTicks = 0;
        schedule(LOG_POLL_MS);
        return;
      }
      // 进程已停但节点还没收尾：再等几轮看尾部，超过上限就停在当前内容
      idleTicks += 1;
      if (idleTicks <= LOG_TAIL_WAIT_TICKS) {
        schedule(LOG_POLL_MS);
      }
    }

    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [instanceId, live, visible, nonce, resetLogs]);

  const state = describeLogs({
    ready: snapshot.ready,
    error: snapshot.error,
    ...(snapshot.runId === undefined ? {} : { runId: snapshot.runId }),
    enabled: snapshot.enabled,
    complete: snapshot.complete,
    hasMore: snapshot.hasMore,
    segments: snapshot.segments,
    live,
  });

  const warnings: string[] = [];
  if (snapshot.gap) {
    warnings.push('节点报告历史输出有缺口：缺口前的内容没有补发，也不会伪造。');
  }
  if (snapshot.unavailable) {
    warnings.push('节点报告该代次的部分或全部日志无法读取；已显示的内容仍按原文展示。');
  }
  if (snapshot.droppedChunks !== '0' && snapshot.droppedChunks !== '') {
    warnings.push(`节点已丢弃 ${snapshot.droppedChunks} 个日志块。`);
  }
  if (snapshot.droppedChars > 0) {
    warnings.push(`浏览器只保留最近 ${LOG_TEXT_LIMIT} 字符，更早的内容已省略（节点上仍在）。`);
  }

  const handleScroll = () => {
    const node = bodyRef.current;
    if (node === null) {
      return;
    }
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
    if (nearBottom !== followRef.current) {
      setFollow(nearBottom);
    }
  };

  const scrollToBottom = () => {
    setFollow(true);
    const node = bodyRef.current;
    if (node !== null) {
      node.scrollTop = node.scrollHeight;
    }
  };

  const copyLogs = async () => {
    const buffer = bufferRef.current;
    const text = buffer === null ? '' : logText(buffer);
    if (text === '') {
      setStatusNotice('当前没有可复制的日志内容。');
      return;
    }
    const notice = await copyWithNotice(text, '进程日志', bodyRef.current);
    // 复制期间日志被清空（撤权、代次失效或重新定位）或换了缓冲：不回显旧内容的复制结果
    if (bufferRef.current !== buffer) {
      return;
    }
    setStatusNotice(notice);
  };

  const retry = () => {
    setStatusNotice('');
    if (snapshot.errorStatus === 404) {
      // 代次不存在或已撤权：清空缓冲重新按最新一代定位，由 settle 状态重新通知父级
      resetLogs();
      setSnapshot(EMPTY_SNAPSHOT);
    } else {
      setSnapshot((previous) => ({ ...previous, error: null, errorStatus: undefined }));
    }
    setNonce((value) => value + 1);
  };

  const overlay = snapshot.text === '' ? overlayTextOf(state) : null;
  // 已核实的代次在读第一页之前就显示出来，说明读的是哪一代
  const runIdText = snapshot.runId ?? (runId === '' ? undefined : runId);

  /** 点击浮出的「询问 AI」：固定此刻的选区原文与该日志代次；打开弹窗本身不发请求 */
  const openLogAiSelection = () => {
    if (aiTrigger === null) return;
    const boundRunId = runIdText === undefined || runIdText === '' ? undefined : runIdText;
    setAiSnapshot({
      text: aiTrigger.text,
      source: 'processLog',
      ...(boundRunId === undefined ? {} : { runId: boundRunId }),
    });
  };

  /** 关闭弹窗或重新选择：丢弃已固定的快照，按当前选区重新决定是否显示入口按钮 */
  const closeLogAiSelection = () => {
    setAiSnapshot(null);
    window.requestAnimationFrame(syncTextSelection);
  };

  return (
    <>
    <section className={styles.logView} aria-label="实例进程日志">
      <div className={styles.terminalBar}>
        <span className={styles.terminalPhaseWrap}>
          <span className={styles.terminalDot} data-phase={phaseKeyOf(state.phase)} aria-hidden="true" />
          <span className={styles.terminalPhase} data-phase={phaseKeyOf(state.phase)} aria-live="polite">
            {state.headline}
          </span>
        </span>
        <Tag size="small" type="ghost" color="grey">
          只读
        </Tag>
        {runIdText === undefined ? null : (
          <Tooltip content={`普通进程运行代次 ${runIdText}`} trigger="hover">
            <span className={`${styles.terminalBadge} ${styles.mono}`}>{runIdText.slice(0, 8)}</span>
          </Tooltip>
        )}
        {snapshot.lastSequence === null ? null : (
          <Tooltip content={`最后已读取的日志序号 #${snapshot.lastSequence}`} trigger="hover">
            <span className={`${styles.terminalBadge} ${styles.mono}`}>#{snapshot.lastSequence}</span>
          </Tooltip>
        )}
        <div className={styles.terminalActions}>
          <InfoHint
            inverted
            label="进程日志说明"
            content={
              <div className={styles.infoList}>
                <p>
                  普通进程没有可输入终端：这里只显示节点已记录的 stdout 与 stderr，按到达顺序合并，只当纯文本。
                  HTML 与终端控制序列都不解释，其中不可见的转义字符会被去掉。
                </p>
                <p>
                  每 {LOG_POLL_MS / 1000} 秒按序号读取新块，每次最多 {LOG_PAGE_BYTES / 1024} KiB；标签页隐藏或离开本页即停止读取。
                  浏览器只保留最近 {LOG_TEXT_LIMIT} 字符，更早的内容仍在节点上。
                </p>
                <p>
                  普通进程的正常停止默认向进程发送 Ctrl+C（标准中断通知）；实例显式启用「关闭标准输入即停止」时按 stdin EOF 处理，
                  该开关只在 Windows 生效。「立即终止」是单独的强停。读取日志不记业务操作，也不保存日志正文。
                </p>
              </div>
            }
          />
          <Tooltip content="滚动到底部" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconChevronDown />}
              aria-label="滚动到日志最底部"
              onClick={scrollToBottom}
            />
          </Tooltip>
          <Tooltip content="复制已显示的日志" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconCopy />}
              disabled={snapshot.text === ''}
              aria-label="复制已显示的进程日志"
              onClick={() => void copyLogs()}
            />
          </Tooltip>
          <Tooltip content="重新读取日志" trigger="hover">
            <Button
              theme="borderless"
              size="small"
              icon={<IconRefresh />}
              aria-label="重新读取进程日志"
              onClick={retry}
            />
          </Tooltip>
        </div>
      </div>

      <p className={styles.logNote}>{state.note}</p>

      {snapshot.error === null ? null : (
        <div className={styles.terminalBanner}>
          <InlineNotice type="danger" description={snapshot.error} />
        </div>
      )}
      {warnings.length === 0 ? null : (
        <div className={styles.terminalBanner}>
          <InlineNotice type="warning" description={warnings.join(' ')} />
        </div>
      )}

      <div ref={stageRef} className={styles.logStage}>
        <pre
          ref={bodyRef}
          className={styles.logBody}
          tabIndex={0}
          role="region"
          aria-label={`${instanceName} 的进程日志（只读）`}
          aria-busy={!snapshot.ready && snapshot.error === null}
          onMouseUp={syncTextSelection}
          onKeyUp={syncTextSelection}
          onScroll={() => {
            handleScroll();
            window.requestAnimationFrame(syncTextSelection);
          }}
        >
          {snapshot.text}
        </pre>
        {overlay === null ? null : <p className={styles.terminalOverlay}>{overlay}</p>}
        {aiSnapshot === null && aiTrigger !== null ? (
          <div
            className={styles.aiSelectionAnchor}
            data-placement={aiTrigger.placement}
            style={{ top: aiTrigger.top, right: aiTrigger.right }}
          >
            <Button
              size="small"
              theme="solid"
              type="primary"
              icon={<IconCommentStroked size="small" aria-hidden="true" />}
              onMouseDown={(event) => event.preventDefault()}
              onClick={openLogAiSelection}
            >
              询问 AI
            </Button>
          </div>
        ) : null}
      </div>

      {statusNotice === '' ? null : (
        <p className={styles.terminalStatus} role="status" aria-live="polite">
          {statusNotice}
        </p>
      )}
    </section>
    <ConsoleSelectionDialog
      visible={aiSnapshot !== null}
      snapshot={aiSnapshot}
      instanceId={instanceId}
      instanceName={instanceName}
      nodeId={nodeId}
      nodeName={nodeName}
      onClose={closeLogAiSelection}
      onReselect={closeLogAiSelection}
    />
    </>
  );
}
