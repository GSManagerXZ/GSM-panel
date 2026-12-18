/**
 * 实例文件批量操作的状态与流程：选择、剪贴板、压缩／解压／删除提示、同名冲突决策、
 * 预检 → 决策 → 执行、逐项结果与按原编号核对。
 *
 * 业务判断都在 batchModel / batchFlow 里；这里只把请求接到面板接口并维护界面状态。
 * 作用域换代、窗口关闭后不再提交旧决策，也不继续查询。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ApiError } from '../../../../api/http';
import type { fileApi } from './api';
import {
  BatchNotSubmittedError,
  executionRequest,
  previewOutcome,
  readBatch,
  submitBatch,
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
  legacyOperations,
  pastePlan,
  pruneSelection,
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
  /** 节点返回 batchVersion=1 */
  capable: boolean;
  directory: string;
  entries: FileEntry[];
  /** 当前排序与筛选后的可见条目 */
  visible: FileEntry[];
  scope: RefObject<string | undefined>;
  live: RefObject<boolean>;
  /** 作用域换代、窗口关闭时递增 */
  generation: RefObject<number>;
  /** 作用域换代的界面计数，用于清空旧决策 */
  epoch: number;
  busyRef: RefObject<boolean>;
  loadingRef: RefObject<boolean>;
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

export function useFileBatches(host: FileBatchHost) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const [selection, setSelection] = useState<SelectionState>(EMPTY_SELECTION);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [prompt, setPrompt] = useState<BatchPrompt | null>(null);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);
  const [result, setResult] = useState<BatchResultState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const locked = useRef(false);
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;
  const resultRef = useRef(result);
  resultRef.current = result;
  const clipboardRef = useRef(clipboard);
  clipboardRef.current = clipboard;

  const names = useMemo(() => host.entries.map((entry) => entry.name), [host.entries]);
  const selectedEntries = useMemo(
    () => host.entries.filter((entry) => selection.selected.includes(entry.name) && selectableEntry(entry)),
    [host.entries, selection.selected],
  );
  const hiddenSelected =
    selection.selected.length - host.visible.filter((entry) => selection.selected.includes(entry.name)).length;

  useEffect(() => {
    setSelection(EMPTY_SELECTION);
  }, [host.directory]);
  useEffect(() => {
    setSelection((current) => pruneSelection(current, names));
  }, [names]);
  useEffect(() => {
    // 作用域换代：旧选择、剪贴板与冲突决策一律作废
    setSelection(EMPTY_SELECTION);
    setClipboard(null);
    setPrompt(null);
    setConflict(null);
    setResult(null);
  }, [host.epoch]);

  const transportFor = (generation: number): BatchTransport => {
    const h = hostRef.current;
    return {
      active: () => h.live.current && h.generation.current === generation && h.scope.current !== undefined,
      submit: (request: BatchRequest) => h.api.operation(request),
      status: (id: string) => h.api.operationStatus(id),
    };
  };

  const withLock = useCallback(async (task: () => Promise<void>) => {
    const h = hostRef.current;
    if (locked.current || h.busyRef.current || h.loadingRef.current) return;
    locked.current = true;
    h.busyRef.current = true;
    h.setBusy(true);
    try {
      await task();
    } finally {
      locked.current = false;
      h.busyRef.current = false;
      if (h.live.current) h.setBusy(false);
    }
  }, []);

  /** 用新编号提交执行（不带预检），只查原执行号；结果逐项展示 */
  const submitAndShow = useCallback(
    async (
      action: BatchAction,
      items: BatchItem[],
      scopeVersion: string,
      generation: number,
      decisions: BatchDecision[],
      label: string,
    ): Promise<BatchReceipt | null> => {
      const h = hostRef.current;
      let id: string;
      try {
        id = requestId();
      } catch {
        h.setError('无法生成安全操作编号，操作未提交。');
        return null;
      }
      h.setError('');
      h.setNotice(`正在提交${label}…`);
      let receipt: BatchReceipt | null = null;
      try {
        receipt = await submitBatch(executionRequest(action, scopeVersion, items, id, decisions), transportFor(generation), {
          isRejected: definiteRejection,
        });
      } catch (reason) {
        if (reason instanceof BatchNotSubmittedError && reason.cause === undefined) h.setError(reason.message);
        else h.onFailure(reason instanceof BatchNotSubmittedError ? reason.cause : reason, `提交${label}失败`);
        return null;
      }
      if (!h.live.current || h.generation.current !== generation) return receipt;
      if (action === 'move') {
        setClipboard((current) => (current ? clipboardAfterMove(current, items, receipt) : current));
      }
      setResult({ id, action, items, receipt, preview: false });
      h.setNotice(batchSummary(action, id, items, receipt));
      h.onChanged();
      return receipt;
    },
    [],
  );

  /** 删除与压缩没有同名冲突预检，直接提交并按原编号查询 */
  const runDirect = useCallback(
    async (action: 'delete' | 'archive', items: BatchItem[], label: string) => {
      await withLock(async () => {
        const h = hostRef.current;
        const scopeVersion = h.scope.current;
        if (!scopeVersion) {
          h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
          return;
        }
        await submitAndShow(action, items, scopeVersion, h.generation.current, [], label);
      });
    },
    [submitAndShow, withLock],
  );

  /** 复制、移动、解压：先预检，按原预检号查到完成，再决定；未放行不执行 */
  const runConflictAware = useCallback(
    async (action: ConflictAction, items: BatchItem[], label: string) => {
      await withLock(async () => {
        const h = hostRef.current;
        const scopeVersion = h.scope.current;
        if (!scopeVersion) {
          h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
          return;
        }
        const generation = h.generation.current;
        let previewId: string;
        try {
          previewId = requestId();
        } catch {
          h.setError('无法生成安全操作编号，操作未提交。');
          return;
        }
        h.setError('');
        h.setNotice(`正在核对${label}的同名冲突…`);
        let preview: BatchReceipt | null = null;
        try {
          preview = await submitBatch(
            { requestId: previewId, scopeVersion, action, items, preview: true },
            transportFor(generation),
            { isRejected: definiteRejection },
          );
        } catch (reason) {
          if (reason instanceof BatchNotSubmittedError && reason.cause === undefined) h.setError(reason.message);
          else h.onFailure(reason instanceof BatchNotSubmittedError ? reason.cause : reason, `提交${label}预检失败`);
          return;
        }
        if (!h.live.current || h.generation.current !== generation) return;
        const outcome = previewOutcome(preview);
        if (!outcome.proceed) {
          h.setNotice(`${outcome.reason}（预检编号 ${previewId}）。`);
          setResult({ id: previewId, action, items, receipt: preview, preview: true });
          return;
        }
        if (outcome.conflicts.length === 0) {
          await submitAndShow(action, items, scopeVersion, generation, [], label);
          return;
        }
        setConflict({
          action,
          label,
          items,
          conflicts: outcome.conflicts,
          choices: {},
          applyRest: false,
          scopeVersion,
          generation,
          requestId: previewId,
        });
        h.setNotice(`预检完成：发现 ${outcome.conflicts.length} 项同名冲突，请逐项决定（预检编号 ${previewId}）。`);
      });
    },
    [submitAndShow, withLock],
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
    hostRef.current.setNotice('已取消冲突决策，未提交任何文件操作。');
  }, []);

  const confirmConflict = useCallback(async () => {
    const state = conflictRef.current;
    if (!state) return;
    const h = hostRef.current;
    if (!h.live.current || h.generation.current !== state.generation || h.scope.current !== state.scopeVersion) {
      setConflict(null);
      h.setError('工作目录版本已变化或窗口已关闭，原冲突决策已作废；未提交任何操作，请重新读取后重试。');
      return;
    }
    const decisions = buildDecisions(state.conflicts, state.choices);
    if (!decisions) {
      h.setError('仍有未决定的冲突，或选择了不能替换的条目；未提交任何操作。');
      return;
    }
    setConflict(null);
    await withLock(async () => {
      await submitAndShow(state.action, state.items, state.scopeVersion, state.generation, decisions, state.label);
    });
  }, [submitAndShow, withLock]);

  const recheck = useCallback(async () => {
    const state = resultRef.current;
    if (!state || locked.current) return;
    const h = hostRef.current;
    locked.current = true;
    setSubmitting(true);
    try {
      const receipt = await readBatch(state.id, state.items.length, transportFor(h.generation.current));
      if (!h.live.current) return;
      if (!receipt) {
        h.setError(`操作 ${state.id} 的回执与原编号不符，请按原编号核对。`);
        return;
      }
      setResult({ ...state, receipt });
      h.setNotice(batchSummary(state.action, state.id, state.items, receipt));
      if (state.action === 'move' && !state.preview) {
        setClipboard((current) => (current ? clipboardAfterMove(current, state.items, receipt) : current));
      }
      h.onChanged();
    } catch (reason) {
      h.onFailure(reason, `按原编号 ${state.id} 核对失败`);
    } finally {
      locked.current = false;
      if (h.live.current) setSubmitting(false);
    }
  }, []);

  /* ---------- 剪贴板 ---------- */

  const putClipboard = useCallback((action: 'copy' | 'move', entries: FileEntry[]) => {
    const h = hostRef.current;
    if (h.busyRef.current || h.loadingRef.current) return;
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
    recheck,
    submitting,
    runDirect,
    runConflictAware,
  };
}
