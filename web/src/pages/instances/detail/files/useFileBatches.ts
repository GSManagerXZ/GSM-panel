/**
 * 实例文件批量操作的状态与流程：选择、剪贴板、压缩／解压／删除提示、同名冲突决策、
 * 预检 → 决策 → 执行、逐项结果与按原编号核对。
 *
 * 业务判断都在 batchModel / batchFlow 里；这里只把请求接到面板接口并维护界面状态。
 * 预检与执行各自只提交一次；受理后立刻释放浏览锁，只在后台按原编号跟踪，
 * 同一实例的写入链（上传或批量写入）仍互斥。作用域换代、窗口关闭后不再提交旧决策，
 * 也不继续跟踪或接收迟到更新；已受理的节点任务不会被取消或重放。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ApiError } from '../../../../api/http';
import type { fileApi } from './api';
import {
  BatchNotSubmittedError,
  acceptBatch,
  createDirectoryRefreshGate,
  executionRequest,
  holdWriteLockAfterBudget,
  legacyReceiptForDisplay,
  previewFollowup,
  previewOutcome,
  readBatch,
  trackBatch,
  type BatchCheckResult,
  type BatchTrackerHandle,
  type BatchTransport,
} from './batchFlow';
import {
  EMPTY_SELECTION,
  MAX_BATCH_ITEMS,
  archiveItems,
  batchSummary,
  buildDecisions,
  chooseConflict,
  clipboardAfterMove,
  deleteItems,
  extractItems,
  isTerminalStatus,
  legacyOperations,
  parseBatchReceipt,
  pastePlan,
  pruneSelection,
  receiptMeta,
  selectableEntry,
  type BatchAction,
  type BatchConflict,
  type BatchDecision,
  type BatchItem,
  type BatchReceipt,
  type BatchRequest,
  type ClipboardState,
  type ConflictAction,
  type DecisionAction,
  type SelectionState,
} from './batchModel';
import type { BatchPrompt, BatchPromptValues, BatchResultState, ConflictDialogState } from './batchDialogs';
import { archiveFormatForName, joinPath, requestId, type FileEntry, type FileOperation } from './model';

export interface FileBatchHost {
  api: ReturnType<typeof fileApi>;
  instanceId: string;
  /** 当前作用域的票据校验绑定；实例与模板各用精确路径，不能互换。 */
  transferBinding: (transferId: string) => import('./model').TransferTicketBinding;
  /** 节点返回 batchVersion=1 */
  capable: boolean;
  directory: string;
  entries: FileEntry[];
  /** 当前排序与筛选后的可见条目 */
  visible: FileEntry[];
  scope: RefObject<string | undefined>;
  live: RefObject<boolean>;
  /** 磁盘配额/账本锁定：发布类写入不再提交，读取与删除继续可用 */
  storageLocked: boolean;
  /** 给用户看的锁定原因与允许范围 */
  storageBlockMessage: string;
  /** 作用域换代、窗口关闭时递增 */
  generation: RefObject<number>;
  /** 作用域换代的界面计数，用于清空旧决策 */
  epoch: number;
  busyRef: RefObject<boolean>;
  loadingRef: RefObject<boolean>;
  /** 同一实例内的写入互斥：上传与批量写入共享一个所有者，不阻止浏览、筛选与刷新 */
  writeLock: RefObject<{ owner: string | null }>;
  setBusy: (value: boolean) => void;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
  onChanged: () => void;
  onFailure: (reason: unknown, prefix: string) => void;
  /** 旧节点的单项执行，保持原有不覆盖行为 */
  runLegacy: (body: Omit<FileOperation, 'requestId' | 'scopeVersion'>) => Promise<boolean>;
}

/** 面板或节点明确拒绝（未受理）：不继续按原编号查询 */
export function definiteRejection(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error && reason.message !== '' ? reason.message : '未知错误';
}

interface ExecutionMeta {
  action: BatchAction;
  items: BatchItem[];
  scopeVersion: string;
  generation: number;
  directory: string;
  label: string;
}

export function useFileBatches(host: FileBatchHost) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const [selection, setSelection] = useState<SelectionState>(EMPTY_SELECTION);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [prompt, setPrompt] = useState<BatchPrompt | null>(null);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);
  const [result, setResult] = useState<BatchResultState | null>(null);
  const [resultOpen, setResultOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [writing, setWriting] = useState(false);
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;
  const resultRef = useRef(result);
  resultRef.current = result;
  const clipboardRef = useRef(clipboard);
  clipboardRef.current = clipboard;
  const chainRef = useRef<string | null>(null);
  const trackerRef = useRef<BatchTrackerHandle | null>(null);
  const refreshGateRef = useRef(createDirectoryRefreshGate());
  const recheckingRef = useRef(false);
  const lockSeqRef = useRef(0);

  const names = useMemo(() => host.entries.map((entry) => entry.name), [host.entries]);
  const selectedEntries = useMemo(
    () => host.entries.filter((entry) => selection.selected.includes(entry.name) && selectableEntry(entry)),
    [host.entries, selection.selected],
  );
  const hiddenSelected =
    selection.selected.length - host.visible.filter((entry) => selection.selected.includes(entry.name)).length;

  const releaseChain = (h: FileBatchHost, token: string) => {
    if (chainRef.current !== token) return;
    chainRef.current = null;
    if (h.writeLock.current.owner === token) h.writeLock.current.owner = null;
    if (h.live.current) setWriting(false);
  };

  const acquireChain = (h: FileBatchHost): string | null => {
    if (h.busyRef.current || h.loadingRef.current) return null;
    if (h.writeLock.current.owner !== null) {
      h.setNotice('正在处理其他文件写入操作，本次未提交；请等当前写入结束后重试。浏览、筛选和刷新不受影响。');
      return null;
    }
    lockSeqRef.current += 1;
    const token = `batch-${lockSeqRef.current}`;
    h.writeLock.current.owner = token;
    chainRef.current = token;
    setWriting(true);
    return token;
  };

  const transportFor = (generation: number): BatchTransport => {
    const h = hostRef.current;
    return {
      active: () => h.live.current && h.generation.current === generation && h.scope.current !== undefined,
      submit: (request: BatchRequest) => h.api.operation(request),
      status: (id: string) => h.api.operationStatus(id),
    };
  };

  const applyTerminal = (state: BatchResultState, receipt: BatchReceipt, token: string) => {
    const h = hostRef.current;
    if (!h.live.current || h.generation.current !== state.generation || h.scope.current !== state.scopeVersion) {
      releaseChain(h, token);
      return;
    }
    setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt } : previous));
    h.setNotice(batchSummary(state.action, state.id, state.items, receipt));
    if (state.action === 'move' && !state.preview) {
      setClipboard((current) => (current ? clipboardAfterMove(current, state.items, receipt) : current));
    }
    if (
      refreshGateRef.current.allow({
        id: state.id,
        preview: state.preview,
        directory: state.directory,
        currentDirectory: h.directory,
        live: h.live.current,
        receipt,
      })
    ) {
      h.onChanged();
    }
    releaseChain(h, token);
  };

  const startTracker = (state: BatchResultState, token: string, opts: { preview: boolean; label: string }) => {
    trackerRef.current?.stop();
    trackerRef.current = null;
    const transport = transportFor(state.generation);
    const tracker = trackBatch(state.id, state.items.length, transport, {
      onReceipt: (rawReceipt) => {
        const receipt = state.legacy ? legacyReceiptForDisplay(rawReceipt, state.items.length) : rawReceipt;
        const now = hostRef.current;
        if (!now.live.current || now.generation.current !== state.generation || now.scope.current !== state.scopeVersion) return;
        if (chainRef.current !== token) return;
        if (isTerminalStatus(receipt.status)) {
          trackerRef.current = null;
          const terminal = { ...state, receipt };
          if (state.preview) void handlePreviewTerminal(terminal, receipt, token, opts.label);
          else applyTerminal(terminal, receipt, token);
          return;
        }
        setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt } : previous));
        now.setNotice(
          `${opts.label}${state.preview ? '预检' : ''}（原编号 ${state.id}）${receiptMeta(receipt.status).label}；可收起后继续浏览，仅提交一次。`,
        );
      },
    });
    trackerRef.current = tracker;
    void tracker.promise.then((outcome) => {
      if (chainRef.current !== token) return;
      if (outcome.reason === 'terminal') return;
      const now = hostRef.current;
      trackerRef.current = null;
      if (outcome.reason === 'inactive') {
        releaseChain(now, token);
        return;
      }
      if (!now.live.current || now.generation.current !== state.generation || now.scope.current !== state.scopeVersion) {
        releaseChain(now, token);
        return;
      }
      const last = outcome.receipt;
      const acceptedRunning = holdWriteLockAfterBudget({ preview: state.preview, receipt: last });
      setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt: last ?? previous.receipt } : previous));
      if (acceptedRunning) {
        // 软查证预算用完，但节点任务可能仍在执行：保留写互斥，只能按原号核对到终态后释放；不阻止浏览、筛选与刷新
        now.setNotice(
          `${opts.label}（原编号 ${state.id}）超过自动核对时长，节点任务可能仍在执行；写入互斥保持，请按原编号核对到终态，浏览、筛选和刷新不受影响。`,
        );
        return;
      }
      now.setNotice(
        state.preview
          ? `${opts.label}预检（原编号 ${state.id}）尚未确认完成，未自动进入执行；请按原编号核对。`
          : `${opts.label}（原编号 ${state.id}）提交回执未确认；请按原编号核对，重放需手动操作。`,
      );
      releaseChain(now, token);
    });
  };

  const startExecution = async (meta: ExecutionMeta, decisions: BatchDecision[], token: string) => {
    const h = hostRef.current;
    if (!h.live.current || h.generation.current !== meta.generation || h.scope.current !== meta.scopeVersion) {
      releaseChain(h, token);
      return;
    }
    let id: string;
    try {
      id = requestId();
    } catch {
      releaseChain(h, token);
      h.setError('无法生成安全操作编号，操作未提交。');
      return;
    }
    h.setError('');
    h.setNotice(`正在提交${meta.label}（原编号 ${id}）…`);
    h.busyRef.current = true;
    h.setBusy(true);
    let receipt: BatchReceipt | null = null;
    try {
      receipt = await acceptBatch(executionRequest(meta.action, meta.scopeVersion, meta.items, id, decisions), transportFor(meta.generation), {
        isRejected: definiteRejection,
      });
    } catch (reason) {
      h.busyRef.current = false;
      if (h.live.current) h.setBusy(false);
      if (reason instanceof BatchNotSubmittedError && reason.cause === undefined) h.setError(reason.message);
      else h.onFailure(reason instanceof BatchNotSubmittedError ? reason.cause : reason, `提交${meta.label}失败`);
      releaseChain(h, token);
      return;
    }
    h.busyRef.current = false;
    if (h.live.current) h.setBusy(false);
    if (!h.live.current || h.generation.current !== meta.generation || h.scope.current !== meta.scopeVersion) {
      releaseChain(h, token);
      return;
    }
    const state: BatchResultState = {
      id,
      action: meta.action,
      items: meta.items,
      receipt,
      preview: false,
      directory: meta.directory,
      scopeVersion: meta.scopeVersion,
      generation: meta.generation,
    };
    if (meta.action === 'move' && receipt) {
      setClipboard((current) => (current ? clipboardAfterMove(current, meta.items, receipt) : current));
    }
    setResult(state);
    setResultOpen(true);
    if (receipt && isTerminalStatus(receipt.status)) {
      applyTerminal(state, receipt, token);
      return;
    }
    h.setNotice(
      receipt
        ? `${meta.label}已受理（原编号 ${id}，${receiptMeta(receipt.status).label}）；可收起后继续浏览、筛选或刷新，节点会继续处理。`
        : `${meta.label}已提交（原编号 ${id}），提交回执未确认，正在按原编号核对；仅提交一次。`,
    );
    startTracker(state, token, { preview: false, label: meta.label });
  };

  const handlePreviewTerminal = async (state: BatchResultState, receipt: BatchReceipt, token: string, label: string) => {
    const h = hostRef.current;
    const active = h.live.current && h.generation.current === state.generation && h.scope.current === state.scopeVersion;
    const followup = previewFollowup(receipt, active);
    if (!active) {
      releaseChain(h, token);
      return;
    }
    setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt } : { ...state, receipt }));
    if (followup === 'execute') {
      // 使用发起时捕获的动作、条目、作用域、代次与原目录；当前导航不改变任务目标
      await startExecution(
        {
          action: state.action,
          items: state.items,
          scopeVersion: state.scopeVersion,
          generation: state.generation,
          directory: state.directory,
          label,
        },
        [],
        token,
      );
      return;
    }
    if (followup === 'conflicts') {
      const outcome = previewOutcome(receipt);
      setResultOpen(false);
      setConflict({
        action: state.action as ConflictAction,
        label,
        items: state.items,
        conflicts: outcome.conflicts,
        choices: {},
        applyRest: false,
        scopeVersion: state.scopeVersion,
        generation: state.generation,
        requestId: state.id,
        directory: state.directory,
      });
      h.setNotice(`预检完成：发现 ${outcome.conflicts.length} 项同名冲突，请逐项决定（预检编号 ${state.id}）。`);
      return;
    }
    const outcome = previewOutcome(receipt);
    setResultOpen(true);
    h.setNotice(`${outcome.reason}（预检编号 ${state.id}）。`);
    releaseChain(h, token);
  };

  useEffect(() => {
    setSelection(EMPTY_SELECTION);
  }, [host.directory]);
  useEffect(() => {
    setSelection((current) => pruneSelection(current, names));
  }, [names]);
  useEffect(() => {
    // 作用域换代：旧选择、剪贴板与冲突决策一律作废；停止跟踪但不取消节点任务
    trackerRef.current?.stop();
    trackerRef.current = null;
    const token = chainRef.current;
    if (token) {
      chainRef.current = null;
      const h = hostRef.current;
      if (h.writeLock.current.owner === token) h.writeLock.current.owner = null;
      setWriting(false);
    }
    setSelection(EMPTY_SELECTION);
    setClipboard(null);
    setPrompt(null);
    setConflict(null);
    setResult(null);
    setResultOpen(false);
  }, [host.epoch]);

  /** 用新编号提交执行（不带预检），只查原执行号；结果逐项展示 */
  const submitAndShow = useCallback(
    async (
      action: BatchAction,
      items: BatchItem[],
      scopeVersion: string,
      generation: number,
      decisions: BatchDecision[],
      label: string,
      directory: string,
      token: string,
    ): Promise<BatchReceipt | null> => {
      await startExecution({ action, items, scopeVersion, generation, directory, label }, decisions, token);
      return resultRef.current?.receipt ?? null;
    },
    [],
  );

  /** 删除与压缩没有同名冲突预检，直接提交一次并立即进入按原号跟踪 */
  const runDirect = useCallback(
    async (action: 'delete' | 'archive', items: BatchItem[], label: string) => {
      const h = hostRef.current;
      if (action !== 'delete' && h.storageLocked) {
        h.setError(h.storageBlockMessage);
        return;
      }
      const scopeVersion = h.scope.current;
      if (!scopeVersion) {
        h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
        return;
      }
      const token = acquireChain(h);
      if (!token) return;
      const generation = h.generation.current;
      const directory = h.directory;
      h.setError('');
      await startExecution({ action, items, scopeVersion, generation, directory, label }, [], token);
    },
    [],
  );

  /** 复制、移动、解压：先预检一次；受理后按原预检号跟踪，确认后决定是否进入执行 */
  const runConflictAware = useCallback(
    async (action: ConflictAction, items: BatchItem[], label: string) => {
      const h = hostRef.current;
      if (h.storageLocked) {
        h.setError(h.storageBlockMessage);
        return;
      }
      const scopeVersion = h.scope.current;
      if (!scopeVersion) {
        h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
        return;
      }
      const token = acquireChain(h);
      if (!token) return;
      const generation = h.generation.current;
      const directory = h.directory;
      let previewId: string;
      try {
        previewId = requestId();
      } catch {
        releaseChain(h, token);
        h.setError('无法生成安全操作编号，操作未提交。');
        return;
      }
      h.setError('');
      h.setNotice(`正在提交${label}预检（原编号 ${previewId}）…`);
      h.busyRef.current = true;
      h.setBusy(true);
      let preview: BatchReceipt | null = null;
      try {
        preview = await acceptBatch({ requestId: previewId, scopeVersion, action, items, preview: true }, transportFor(generation), {
          isRejected: definiteRejection,
        });
      } catch (reason) {
        h.busyRef.current = false;
        if (h.live.current) h.setBusy(false);
        if (reason instanceof BatchNotSubmittedError && reason.cause === undefined) h.setError(reason.message);
        else h.onFailure(reason instanceof BatchNotSubmittedError ? reason.cause : reason, `提交${label}预检失败`);
        releaseChain(h, token);
        return;
      }
      h.busyRef.current = false;
      if (h.live.current) h.setBusy(false);
      if (!h.live.current || h.generation.current !== generation || h.scope.current !== scopeVersion) {
        releaseChain(h, token);
        return;
      }
      const state: BatchResultState = {
        id: previewId,
        action,
        items,
        receipt: preview,
        preview: true,
        directory,
        scopeVersion,
        generation,
      };
      if (preview && isTerminalStatus(preview.status)) {
        await handlePreviewTerminal(state, preview, token, label);
        return;
      }
      setResult(state);
      setResultOpen(false);
      h.setNotice(
        preview
          ? `${label}预检已受理（原编号 ${previewId}，${receiptMeta(preview.status).label}）；可继续浏览，预检完成前不会执行任何文件操作。`
          : `${label}预检已提交（原编号 ${previewId}），回执未确认，正在按原编号核对；仅提交一次。`,
      );
      startTracker(state, token, { preview: true, label });
    },
    [],
  );

  const choose = useCallback((target: BatchConflict, action: DecisionAction) => {
    setConflict((current) =>
      current ? { ...current, choices: chooseConflict(current.conflicts, current.choices, target, action, current.applyRest) } : current,
    );
  }, []);

  const setApplyRest = useCallback((checked: boolean) => {
    setConflict((current) => (current ? { ...current, applyRest: checked } : current));
  }, []);

  const cancelConflict = useCallback(() => {
    setConflict(null);
    const h = hostRef.current;
    const token = chainRef.current;
    if (token) releaseChain(h, token);
    h.setNotice('已取消冲突决策，未提交任何文件操作。');
  }, []);

  const confirmConflict = useCallback(async () => {
    const state = conflictRef.current;
    if (!state) return;
    const h = hostRef.current;
    if (h.storageLocked) {
      setConflict(null);
      const token = chainRef.current;
      if (token) releaseChain(h, token);
      h.setError(h.storageBlockMessage);
      return;
    }
    if (!h.live.current || h.generation.current !== state.generation || h.scope.current !== state.scopeVersion) {
      setConflict(null);
      const token = chainRef.current;
      if (token) releaseChain(h, token);
      h.setError('工作目录版本已变化或窗口已关闭，原冲突决策已作废；未提交任何操作，请重新读取后重试。');
      return;
    }
    const decisions = buildDecisions(state.conflicts, state.choices);
    if (!decisions) {
      h.setError('仍有未决定的冲突，或选择了不能替换的条目；未提交任何操作。');
      return;
    }
    const token = chainRef.current;
    if (!token) {
      setConflict(null);
      h.setError('原写入操作已结束或失效；未提交任何操作，请重新发起。');
      return;
    }
    setConflict(null);
    await submitAndShow(state.action, state.items, state.scopeVersion, state.generation, decisions, state.label, state.directory, token);
  }, [submitAndShow]);

  const recheck = useCallback(async () => {
    const state = resultRef.current;
    if (!state || recheckingRef.current) return;
    const h = hostRef.current;
    recheckingRef.current = true;
    setSubmitting(true);
    try {
      const tracker = trackerRef.current;
      const trackerActive = Boolean(tracker && tracker.id === state.id);
      let outcome: BatchCheckResult;
      if (tracker && trackerActive) {
        outcome = await tracker.checkNow();
      } else {
        try {
          const receipt = await readBatch(state.id, state.items.length, transportFor(state.generation));
          outcome = receipt ? { receipt } : { receipt: null, mismatch: true };
        } catch (error) {
          outcome = { receipt: null, error };
        }
      }
      if (!h.live.current || h.generation.current !== state.generation || h.scope.current !== state.scopeVersion) return;
      if (!outcome.receipt) {
        h.setError(
          `按原编号 ${state.id} 核对失败：${outcome.error ? messageOf(outcome.error) : '回执与原编号不符或无法解析'}；仅提交一次，请稍后重试。`,
        );
        return;
      }
      const receipt = outcome.receipt;
      const shown = state.legacy ? legacyReceiptForDisplay(receipt, state.items.length) : receipt;
      if (isTerminalStatus(shown.status)) {
        if (trackerActive && chainRef.current) {
          // 跟踪器仍在运行：终态由 onReceipt 统一处理，避免重复刷新或释放
          setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt: shown } : previous));
          return;
        }
        const token = chainRef.current;
        if (token) {
          // 自动核对预算已用完但写链仍持有：手动核对到终态后统一更新、刷新一次并释放写锁
          applyTerminal({ ...state, receipt: shown }, shown, token);
        } else {
          setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt: shown } : previous));
          h.setNotice(batchSummary(state.action, state.id, state.items, shown));
          if (state.action === 'move' && !state.preview) {
            setClipboard((current) => (current ? clipboardAfterMove(current, state.items, shown) : current));
          }
          if (
            refreshGateRef.current.allow({
              id: state.id,
              preview: state.preview,
              directory: state.directory,
              currentDirectory: h.directory,
              live: h.live.current,
              receipt: shown,
            })
          ) {
            h.onChanged();
          }
        }
        return;
      }
      setResult((previous) => (previous && previous.id === state.id ? { ...previous, receipt: shown } : previous));
      h.setNotice(`${state.preview ? '预检' : '操作'}（原编号 ${state.id}）仍在处理中（${receiptMeta(shown.status).label}）；可收起后继续浏览，仅提交一次。`);
    } finally {
      recheckingRef.current = false;
      if (h.live.current) setSubmitting(false);
    }
  }, []);

  /* ---------- 剪贴板 ---------- */

  const putClipboard = useCallback((action: 'copy' | 'move', entries: FileEntry[]) => {
    const h = hostRef.current;
    if (h.busyRef.current || h.loadingRef.current) return;
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return;
    }
    const items = entries
      .filter(selectableEntry)
      .map((entry) => ({ path: joinPath(h.directory, entry.name), name: entry.name, kind: entry.kind as 'file' | 'directory' }));
    if (items.length === 0) return;
    setClipboard({ action, items });
    h.setError('');
    h.setNotice(`已${action === 'copy' ? '复制' : '剪切'} ${items.length} 项；进入目标目录后点击「粘贴到此处」。`);
  }, []);

  const copyEntries = useCallback((entries: FileEntry[]) => putClipboard('copy', entries), [putClipboard]);
  const cutEntries = useCallback((entries: FileEntry[]) => putClipboard('move', entries), [putClipboard]);

  const paste = useCallback(async () => {
    const h = hostRef.current;
    const current = clipboardRef.current;
    if (!current || h.busyRef.current || h.loadingRef.current) return;
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return;
    }
    if (h.writeLock.current.owner !== null) {
      h.setNotice('正在处理其他文件写入操作，本次未粘贴；请等当前写入结束后重试。');
      return;
    }
    const plan = pastePlan(current, h.directory);
    const excluded = plan.excluded.map((item) => `${item.path}（${item.reason}）`).join('；');
    if (plan.items.length === 0) {
      h.setError(`没有可粘贴的条目：${excluded}。`);
      return;
    }
    if (plan.excluded.length > 0) h.setNotice(`已排除 ${plan.excluded.length} 项：${excluded}。`);
    const label = current.action === 'move' ? '批量移动' : '批量复制';
    if (h.capable) {
      await runConflictAware(current.action, plan.items, label);
      return;
    }
    // 旧节点：逐项走原单项操作，保持不覆盖
    const operations = legacyOperations(current.action, plan.items);
    const context = { instanceId: h.instanceId, generation: h.generation.current, scope: h.scope.current };
    for (let i = 0; i < operations.length; i += 1) {
      const operation = operations[i];
      const now = hostRef.current;
      // 作用域换代、实例切换或窗口关闭后不再继续提交剩余条目（不按新作用域重发）
      if (!now.live.current || now.instanceId !== context.instanceId || now.generation.current !== context.generation || now.scope.current !== context.scope) {
        if (now.live.current) {
          now.setNotice(`工作目录版本已变化，已停止后续条目的粘贴（剩余 ${operations.length - i} 项未提交）；已提交的操作请按原编号核对。`);
        }
        return;
      }
      const ok = await now.runLegacy(operation);
      if (ok && current.action === 'move') {
        setClipboard((latest) =>
          latest ? { ...latest, items: latest.items.filter((item) => item.path !== operation.path) } : latest,
        );
      }
    }
  }, [runConflictAware]);

  /* ---------- 压缩 / 解压 / 删除 ---------- */

  const openPrompt = useCallback(
    (action: BatchPrompt['action']) => {
      const h = hostRef.current;
      if (h.busyRef.current || h.loadingRef.current) return;
      if (action !== 'delete' && h.storageLocked) {
        h.setError(h.storageBlockMessage);
        return;
      }
      if (h.writeLock.current.owner !== null) {
        h.setNotice('正在处理其他文件写入操作，请等当前写入结束后再发起；浏览、筛选和刷新不受影响。');
        return;
      }
      if (!h.capable) {
        h.setError('当前节点不支持批量文件操作；请升级节点文件管理组件后使用。');
        return;
      }
      let entries = selectedEntries;
      if (action === 'extract') {
        entries = entries.filter((entry) => entry.kind === 'file' && archiveFormatForName(entry.name));
        if (entries.length === 0) {
          h.setError('所选条目中没有可解压的压缩文件。');
          return;
        }
      }
      if (entries.length === 0) return;
      if (entries.length > MAX_BATCH_ITEMS) {
        h.setError(`单批最多 ${MAX_BATCH_ITEMS} 项，当前已选 ${entries.length} 项；请减少选择后分批操作。`);
        return;
      }
      h.setError('');
      setPrompt({ action, entries, hidden: hiddenSelected });
    },
    [hiddenSelected, selectedEntries],
  );

  const submitPrompt = useCallback(
    (action: BatchPrompt['action'], values: BatchPromptValues) => {
      const h = hostRef.current;
      const current = prompt;
      if (!current || h.busyRef.current || h.loadingRef.current) return;
      if (action !== 'delete' && h.storageLocked) {
        setPrompt(null);
        h.setError(h.storageBlockMessage);
        return;
      }
      let items: BatchItem[];
      let label: string;
      if (action === 'archive') {
        items = archiveItems(current.entries, h.directory, values.format ?? 'zip');
        label = '批量压缩';
      } else if (action === 'extract') {
        items = extractItems(current.entries, h.directory, values.targets ?? []);
        label = '批量解压';
      } else {
        items = deleteItems(current.entries, h.directory);
        label = '批量删除';
      }
      setPrompt(null);
      if (action === 'extract') void runConflictAware('extract', items, label);
      else void runDirect(action, items, label);
    },
    [prompt, runConflictAware, runDirect],
  );

  /**
   * 旧节点单项压缩／解压／删除：仍只提交一次原单项操作，但不再占住文件窗口等待；
   * 受理后按原操作号后台跟踪、保持同一实例写互斥，并在原目录仍可见时刷新一次。
   */
  const runLegacyTracked = useCallback(
    async (
      body: Omit<FileOperation, 'requestId' | 'scopeVersion'>,
      meta: { action: 'archive' | 'extract' | 'delete'; label: string; items: BatchItem[] },
    ) => {
      const h = hostRef.current;
      if (meta.action !== 'delete' && h.storageLocked) {
        h.setError(h.storageBlockMessage);
        return;
      }
      const scopeVersion = h.scope.current;
      if (!scopeVersion) {
        h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
        return;
      }
      const token = acquireChain(h);
      if (!token) return;
      const generation = h.generation.current;
      const directory = h.directory;
      let id: string;
      try {
        id = requestId();
      } catch {
        releaseChain(h, token);
        h.setError('无法生成安全操作编号，操作未提交。');
        return;
      }
      h.setError('');
      h.setNotice(`正在提交${meta.label}（原编号 ${id}）…`);
      h.busyRef.current = true;
      h.setBusy(true);
      let receipt: BatchReceipt | null = null;
      try {
        const raw = await h.api.operation({ ...body, requestId: id, scopeVersion });
        const parsed = parseBatchReceipt(raw, id, meta.items.length);
        receipt = parsed ? legacyReceiptForDisplay(parsed, meta.items.length) : null;
      } catch (reason) {
        if (definiteRejection(reason)) {
          h.busyRef.current = false;
          if (h.live.current) h.setBusy(false);
          h.onFailure(reason, `提交${meta.label}失败`);
          releaseChain(h, token);
          return;
        }
        // 提交回执不明：只按原编号读回一次，不重复提交
        try {
          const parsed = parseBatchReceipt(await h.api.operationStatus(id), id, meta.items.length);
          receipt = parsed ? legacyReceiptForDisplay(parsed, meta.items.length) : null;
        } catch {
          receipt = null;
        }
      }
      h.busyRef.current = false;
      if (h.live.current) h.setBusy(false);
      if (!h.live.current || h.generation.current !== generation || h.scope.current !== scopeVersion) {
        releaseChain(h, token);
        return;
      }
      const state: BatchResultState = {
        id,
        action: meta.action,
        items: meta.items,
        receipt,
        preview: false,
        directory,
        scopeVersion,
        generation,
        legacy: true,
      };
      setResult(state);
      setResultOpen(true);
      if (receipt && isTerminalStatus(receipt.status)) {
        applyTerminal(state, receipt, token);
        return;
      }
      h.setNotice(
        receipt
          ? `${meta.label}已受理（原编号 ${id}，${receiptMeta(receipt.status).label}）；可收起后继续浏览、筛选或刷新，节点会继续处理。`
          : `${meta.label}已提交（原编号 ${id}），提交回执未确认，正在按原编号核对；仅提交一次。`,
      );
      startTracker(state, token, { preview: false, label: meta.label });
    },
    [],
  );

  return {
    selection,
    setSelection,
    selectedEntries,
    hiddenSelected,
    clipboard,
    setClipboard,
    copyEntries,
    cutEntries,
    paste,
    prompt,
    setPrompt,
    openPrompt,
    submitPrompt,
    conflict,
    choose,
    setApplyRest,
    cancelConflict,
    confirmConflict,
    result,
    setResult,
    resultOpen,
    setResultOpen,
    recheck,
    submitting,
    writing,
    runDirect,
    runConflictAware,
    runLegacyTracked,
  };
}
