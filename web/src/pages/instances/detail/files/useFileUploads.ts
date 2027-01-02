/**
 * 批量上传的状态与流程：暂存清单 → 分批预检 → 冲突决策 → 登记上传批次 → 先建目录、再逐个文件签票传输 → 收尾。
 *
 * 预检与决策合并在 uploadModel，执行编排在 uploadFlow；这里只接面板接口并维护界面状态。
 * 作用域换代或窗口关闭后不再签新票、不再继续旧决策；已签票的文件只按原票据核对。
 * 上传与批量写入共享同一实例写锁；开始后立即显示阶段与进度，收起进度窗口不停止上传。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../../../api/http';
import { trackRequestProgress } from '../../../../lib/requestProgress';
import { BatchNotSubmittedError, submitBatch, type BatchTransport } from './batchFlow';
import { MAX_BATCH_ITEMS, relativePath, type BatchRequest } from './batchModel';
import type { UploadDialogState, UploadStageState } from './batchDialogs';
import { readDroppedEntries } from './dropEntries';
import { joinPath, requestId, resolveTransferUrl, transferUploadInit } from './model';
import { definiteRejection, type FileBatchHost } from './useFileBatches';
import {
  UploadStepError,
  abandonUploadBatch,
  blockedUploadBatch,
  createUploadBatch,
  interruptUploadBatch,
  pendingUploadBatch,
  preflightFailureBatch,
  preflightUploadBatch,
  runUploadBatch,
  uploadBatchSummary,
  type UploadBatch,
  type UploadBatchGateway,
  type UploadTransport,
} from './uploadFlow';
import {
  MAX_UPLOAD_FILES,
  buildUploadPlan,
  chooseUploadGroup,
  chunkEntries,
  entriesFromFiles,
  isUnder,
  orderUploadEntries,
  prepareDirectoryItems,
  resolveUpload,
  sameUploadContext,
  stageUpload,
  transferJobs,
  uploadFileCount,
  uploadLimitMessage,
  uploadPreviewItems,
  type UploadChoice,
  type UploadContext,
  type UploadEntry,
  type UploadPreviewChunk,
  type UploadResolution,
} from './uploadModel';

export type UploadHost = FileBatchHost;

function messageOf(reason: unknown): string {
  return reason instanceof Error && reason.message !== '' ? reason.message : '未知错误';
}

const STALE_NOTE = '内容读取完成时目录、实例或工作目录版本已变化，未加入上传清单；请重新选择或拖入。';
const BUSY_NOTE = '上传正在进行或正在核对冲突，新内容未加入清单；请等本次上传结束后重新选择或拖入。';
const WRITE_BUSY_NOTE = '正在处理其他文件写入操作，本次上传未开始；请等当前写入结束后重试。浏览、筛选和刷新不受影响。';

export function useFileUploads(host: UploadHost) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const [stage, setStage] = useState<UploadStageState | null>(null);
  const [dialog, setDialog] = useState<UploadDialogState | null>(null);
  const [batches, setBatches] = useState<UploadBatch[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [running, setRunning] = useState(false);
  const [holding, setHolding] = useState(false);
  const submittingRef = useRef(false);
  const runningRef = useRef(false);
  const lockTokenRef = useRef<string | null>(null);
  const lockSeqRef = useRef(0);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  // 目录或实例每切换一次就加一：A → B → A 也算上下文变化，在途的拖放读取与旧节点序列随之作废
  const navigationRef = useRef({ instanceId: host.instanceId, directory: host.directory, count: 0 });
  if (navigationRef.current.instanceId !== host.instanceId || navigationRef.current.directory !== host.directory) {
    navigationRef.current = { instanceId: host.instanceId, directory: host.directory, count: navigationRef.current.count + 1 };
  }
  const contextOf = (h: UploadHost): UploadContext => ({
    instanceId: h.instanceId,
    directory: h.directory,
    generation: h.generation.current,
    scope: h.scope.current,
    navigation: navigationRef.current.count,
  });
  const sameContext = (h: UploadHost, context: UploadContext): boolean => h.live.current && sameUploadContext(contextOf(h), context);
  /** 暂存只接收与当前上下文一致、且不在上传或批量写入进行中的内容；返回拒绝原因或 null */
  const stagingRefusal = (h: UploadHost): string | null => {
    if (!h.live.current) return null;
    if (h.storageLocked) return h.storageBlockMessage;
    if (h.scope.current === undefined) return '尚未取得工作目录版本，请刷新根目录后重试；内容未加入上传清单。';
    if (runningRef.current || submittingRef.current || dialogRef.current !== null || h.busyRef.current || h.loadingRef.current) {
      return BUSY_NOTE;
    }
    if (h.writeLock.current.owner !== null) return WRITE_BUSY_NOTE;
    return null;
  };

  const upsertBatch = (snapshot: UploadBatch) => {
    setBatches((current) => {
      const index = current.findIndex((batch) => batch.id === snapshot.id);
      if (index < 0) return [...current, snapshot];
      const next = [...current];
      next[index] = snapshot;
      return next;
    });
  };

  const releaseLock = useCallback((h: UploadHost, token: string) => {
    if (lockTokenRef.current !== token) return;
    lockTokenRef.current = null;
    if (h.writeLock.current.owner === token) h.writeLock.current.owner = null;
    if (h.live.current) setHolding(false);
  }, []);

  const acquireLock = (h: UploadHost): string | null => {
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return null;
    }
    if (h.writeLock.current.owner !== null) {
      h.setNotice(WRITE_BUSY_NOTE);
      return null;
    }
    lockSeqRef.current += 1;
    const token = `upload-${lockSeqRef.current}`;
    h.writeLock.current.owner = token;
    lockTokenRef.current = token;
    setHolding(true);
    return token;
  };

  useEffect(() => {
    // 作用域换代：暂存清单与冲突决策作废；已结束或进行中的批次记录保留供核对
    setStage(null);
    setDialog(null);
    setBatches((current) =>
      current.map((batch) =>
        batch.phase === 'done' ? batch : interruptUploadBatch(batch, '工作目录版本已变化，已停止上传更新；已签票的文件请按原票据核对'),
      ),
    );
    const token = lockTokenRef.current;
    if (token) releaseLock(hostRef.current, token);
  }, [host.epoch, releaseLock]);

  const transportFor = (generation: number): BatchTransport => {
    const h = hostRef.current;
    return {
      active: () => h.live.current && h.generation.current === generation && h.scope.current !== undefined,
      submit: (request: BatchRequest) => h.api.operation(request),
      status: (id: string) => h.api.operationStatus(id),
    };
  };

  const batchGatewayFor = (h: UploadHost): UploadBatchGateway => ({
    create: (body) => h.api.uploadBatch(body),
    read: (id) => h.api.operationStatus(id),
    isRejected: definiteRejection,
  });

  const showBlockedBatch = (id: string, directory: string, resolution: UploadResolution, message: string) => {
    upsertBatch(blockedUploadBatch(id, directory, resolution, message));
    setOpenId(id);
  };

  /** 上传传输适配：目录分块用预生成的原编号，批次内的领票与建目录请求都携带 batchId */
  const uploadTransportFor = (params: {
    instanceId: string;
    scopeVersion: string;
    generation: number;
    directoryRequestIds: string[];
    batchId?: string;
    active: () => boolean;
  }): UploadTransport => {
    const h = hostRef.current;
    return {
      active: params.active,
      prepareDirectories: async (items, chunkIndex = 0) => {
        const id = params.directoryRequestIds[chunkIndex];
        if (!id) throw new Error('缺少该目录分块的原操作编号，未提交建目录');
        try {
          const receipt = await submitBatch(
            {
              requestId: id,
              scopeVersion: params.scopeVersion,
              action: 'upload',
              items,
              ...(params.batchId ? { batchId: params.batchId } : {}),
            },
            transportFor(params.generation),
            { isRejected: definiteRejection },
          );
          return { id, receipt };
        } catch (reason) {
          // 401／403／404／作用域变化由对话框统一处理（可能撤回访问或重置作用域）
          if (reason instanceof BatchNotSubmittedError && reason.cause !== undefined) {
            h.onFailure(reason.cause, '提交建目录操作失败');
          }
          throw reason;
        }
      },
      issueTicket: async (path, revision) => {
        let ticket: Awaited<ReturnType<typeof h.api.transfer>>;
        try {
          ticket = await h.api.transfer('upload', path, params.scopeVersion, revision, params.batchId);
        } catch (reason) {
          if (definiteRejection(reason)) {
            h.onFailure(reason, `申请「${path}」的上传票据失败`);
            throw new UploadStepError(messageOf(reason), true);
          }
          throw reason;
        }
        if (!ticket?.id || !Number.isFinite(Date.parse(ticket.expiresAt)) || Date.parse(ticket.expiresAt) <= Date.now()) {
          throw new UploadStepError('节点票据缺少编号或已过期，请重新发起上传。', true);
        }
        try {
          const target = resolveTransferUrl(ticket.url, { instanceId: params.instanceId, transferId: ticket.id });
          return { id: ticket.id, url: target.url, expiresAt: ticket.expiresAt, route: target.mode };
        } catch (reason) {
          throw new UploadStepError(messageOf(reason), true);
        }
      },
      putFile: async (ticket, file) => {
        const target = resolveTransferUrl(ticket.url, { instanceId: params.instanceId, transferId: ticket.id });
        // 保留原始 fetch、一次 PUT 与既有凭据/重定向约束；窗口关闭不中止已开始的发送
        const response = await trackRequestProgress(() => fetch(ticket.url, { ...transferUploadInit(target), body: file }));
        if (!response.ok) {
          throw new Error(`${target.mode === 'proxy' ? '面板代理' : '节点'}返回 HTTP ${response.status}`);
        }
      },
      ticketStatus: async (id) => {
        try {
          return await h.api.transferStatus(id);
        } catch (reason) {
          if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
            h.onFailure(reason, `读取传输 ${id} 状态失败`);
          }
          throw reason;
        }
      },
    };
  };

  const mergeStage = useCallback((incoming: UploadEntry[], notes: string[]) => {
    setStage((current) => {
      const merged = stageUpload(current?.entries ?? [], incoming);
      if (merged.overLimit) {
        const note = uploadLimitMessage(merged.overLimit.current, merged.overLimit.incoming);
        return { entries: merged.entries, notes: [...(current?.notes ?? []), ...notes, note].slice(-50) };
      }
      const all = [
        ...(current?.notes ?? []),
        ...notes,
        ...merged.rejected.map((item) => `「${item.name}」${item.reason}，未加入清单`),
        ...(merged.duplicates.length > 0 ? [`已跳过 ${merged.duplicates.length} 项重复选择`] : []),
      ];
      return { entries: merged.entries, notes: all.slice(-50) };
    });
  }, []);

  const stageFiles = useCallback(
    (files: ArrayLike<File>) => {
      const h = hostRef.current;
      if (!h.live.current) return;
      const refusal = stagingRefusal(h);
      if (refusal !== null) {
        h.setNotice(refusal);
        return;
      }
      const { entries, rejected } = entriesFromFiles(files, h.directory);
      const trial = stageUpload(stageRef.current?.entries ?? [], entries);
      if (trial.overLimit) {
        h.setError(uploadLimitMessage(trial.overLimit.current, trial.overLimit.incoming));
        return;
      }
      h.setError('');
      mergeStage(entries, rejected.map((item) => `「${item.name}」${item.reason}，未加入清单`));
    },
    [mergeStage],
  );

  const stageDrop = useCallback(
    async (transfer: DataTransfer) => {
      const h = hostRef.current;
      const context = contextOf(h);
      const { entries, notes, overLimit } = await readDroppedEntries(transfer, context.directory);
      const now = hostRef.current;
      if (!now.live.current) return;
      // 迟到的结果：实例、目录、世代或作用域已变化
      if (!sameContext(now, context)) {
        now.setNotice(STALE_NOTE);
        return;
      }
      // 上传或批量写入进行中、正在核对冲突：不混入当前批次
      const refusal = stagingRefusal(now);
      if (refusal !== null) {
        now.setNotice(refusal);
        return;
      }
      if (overLimit !== undefined) {
        now.setError(overLimit);
        return;
      }
      const trial = stageUpload(stageRef.current?.entries ?? [], entries);
      if (trial.overLimit) {
        now.setError(uploadLimitMessage(trial.overLimit.current, trial.overLimit.incoming));
        return;
      }
      now.setError('');
      mergeStage(entries, notes);
    },
    [mergeStage],
  );

  const removeStaged = useCallback((path: string) => {
    setStage((current) => (current ? { ...current, entries: current.entries.filter((entry) => !isUnder(entry.path, path)) } : current));
  }, []);

  const clearStage = useCallback(() => setStage(null), []);

  /**
   * 统一执行入口（新节点与旧节点多文件共用）：登记批次（需要时）→ 先目录后文件传输 → finish 收尾。
   * 作用域、实例、目录、世代或目录切换计数任一变化都会停止继续签票/发送。
   */
  const runUploadResolution = async (params: {
    resolution: UploadResolution;
    instanceId: string;
    directory: string;
    scopeVersion: string;
    generation: number;
    navigation: number;
    batchId?: string;
    token?: string;
  }) => {
    const h = hostRef.current;
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return;
    }
    const { resolution, instanceId, directory, scopeVersion, generation, navigation, token } = params;
    let batchId: string;
    let directoryRequestIds: string[];
    try {
      batchId = params.batchId ?? requestId();
      directoryRequestIds = chunkEntries(prepareDirectoryItems(resolution), MAX_BATCH_ITEMS).map(() => requestId());
    } catch {
      h.setError('无法生成安全操作编号，未发送任何文件。');
      if (token) releaseLock(h, token);
      return;
    }
    setDialog(null);
    setStage(null);
    setOpenId(batchId);
    runningRef.current = true;
    setRunning(true);
    h.busyRef.current = true;
    h.setBusy(true);
    h.setError('');
    const paths = transferJobs(resolution).map((job) => job.path);
    // 单文件且没有目录准备分块时沿用原单文件领票；两者皆空只在本地展示逐项结果
    const needsBatch = paths.length > 1 || directoryRequestIds.length > 0;
    const expectedContext: UploadContext = { instanceId, directory, generation, scope: scopeVersion, navigation };
    let backendBatchId: string | undefined;
    let runFailed = false;
    let runError: unknown;
    let finishFailed = false;
    let finishError: unknown;
    try {
      try {
        upsertBatch(pendingUploadBatch(batchId, directory, resolution, needsBatch ? 'registering' : 'preparing'));
        if (needsBatch) {
          const created = await createUploadBatch(batchGatewayFor(h), batchId, scopeVersion, paths, directoryRequestIds);
          if (!created.ok) {
            if (created.rejected && created.cause !== undefined) h.onFailure(created.cause, '登记上传批次失败');
            else h.setError(created.message);
            if (h.live.current) showBlockedBatch(batchId, directory, resolution, created.message);
            return;
          }
          backendBatchId = created.id;
        }
        const transport = uploadTransportFor({
          instanceId,
          scopeVersion,
          generation,
          directoryRequestIds,
          batchId: backendBatchId,
          active: () => hostRef.current.live.current && sameUploadContext(contextOf(hostRef.current), expectedContext),
        });
        const final = await runUploadBatch(
          batchId,
          directory,
          resolution,
          transport,
          (snapshot) => {
            // 换代、关闭、撤权或导航变化后隔离迟到快照，不覆盖已中断的记录
            const now = hostRef.current;
            if (!now.live.current || !sameUploadContext(contextOf(now), expectedContext)) return;
            upsertBatch(snapshot);
          },
          { concurrency: 3 },
        );
        if (hostRef.current.live.current && sameUploadContext(contextOf(hostRef.current), expectedContext)) {
          h.setNotice(uploadBatchSummary(final));
          h.onChanged();
        }
      } catch (reason) {
        runFailed = true;
        runError = reason;
      }
    } finally {
      if (backendBatchId !== undefined) {
        try {
          await h.api.finishUploadBatch(backendBatchId);
        } catch (reason) {
          finishFailed = true;
          finishError = reason;
        }
      }
      runningRef.current = false;
      h.busyRef.current = false;
      if (token) releaseLock(h, token);
      if (h.live.current) {
        setRunning(false);
        h.setBusy(false);
        const problems: string[] = [];
        if (runFailed) {
          problems.push(`上传流程未完成：${messageOf(runError)}；已签票的文件请按原票据核对，重发需手动操作`);
        }
        if (finishFailed) {
          problems.push(`上传批次收尾未确认（批次 ${backendBatchId}）：${messageOf(finishError)}；已发送文件请按原票据核对，重发需手动操作`);
        }
        if (problems.length > 0) h.setError(`${problems.join('；')}。`);
      }
    }
  };

  /** 按已决定的计划执行：先登记批次，再目录后文件；每个文件只签一次票、只发送一次 */
  const execute = useCallback(async (state: Omit<UploadDialogState, 'applyRest'>) => {
    const h = hostRef.current;
    const resolution = resolveUpload(state.plan, state.choices);
    if (!resolution) {
      h.setError('仍有未决定的上传冲突；未发送任何文件。');
      releaseLock(h, state.token);
      return;
    }
    await runUploadResolution({
      resolution,
      instanceId: h.instanceId,
      directory: state.directory,
      scopeVersion: state.scopeVersion,
      generation: state.generation,
      navigation: navigationRef.current.count,
      batchId: state.batchId,
      token: state.token,
    });
  }, [releaseLock]);

  /** 分批预检并合并成计划；没有任何可信预检时不上传 */
  const start = useCallback(async () => {
    const h = hostRef.current;
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return;
    }
    const staged = stageRef.current;
    if (!staged || staged.entries.length === 0 || submittingRef.current || runningRef.current) return;
    if (h.busyRef.current || h.loadingRef.current) return;
    const stagedFiles = uploadFileCount(staged.entries);
    if (stagedFiles > MAX_UPLOAD_FILES) {
      h.setError(uploadLimitMessage(0, stagedFiles));
      return;
    }
    const scopeVersion = h.scope.current;
    if (!scopeVersion) {
      h.setError('尚未取得工作目录版本，请刷新根目录后重试。');
      return;
    }
    const token = acquireLock(h);
    if (!token) return;
    const generation = h.generation.current;
    const directory = h.directory;
    const entries = orderUploadEntries(staged.entries);
    let batchId: string;
    try {
      batchId = requestId();
    } catch {
      releaseLock(h, token);
      h.setError('无法生成安全操作编号，未发送任何文件。');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    h.busyRef.current = true;
    h.setBusy(true);
    h.setError('');
    upsertBatch(preflightUploadBatch(batchId, directory, entries));
    setOpenId(batchId);
    const previews: UploadPreviewChunk[] = [];
    const requestIds: string[] = [];
    try {
      const chunks = chunkEntries(uploadPreviewItems(entries));
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const items = chunks[chunkIndex];
        if (!h.live.current || h.generation.current !== generation) break;
        if (chunks.length > 1) {
          upsertBatch(preflightUploadBatch(batchId, directory, entries, `正在核对同名冲突（第 ${chunkIndex + 1} / ${chunks.length} 批）`));
        }
        let id: string;
        try {
          id = requestId();
        } catch {
          previews.push({ items, receipt: null, error: '无法生成安全操作编号' });
          continue;
        }
        requestIds.push(id);
        let receipt: UploadPreviewChunk['receipt'] = null;
        let error: string | undefined;
        try {
          receipt = await submitBatch(
            { requestId: id, scopeVersion, action: 'upload', items, preview: true },
            transportFor(generation),
            { isRejected: definiteRejection },
          );
        } catch (reason) {
          if (reason instanceof BatchNotSubmittedError && reason.cause === undefined) {
            error = reason.message;
          } else {
            h.onFailure(reason instanceof BatchNotSubmittedError ? reason.cause : reason, '提交上传预检失败');
            error = '预检被拒绝';
          }
        }
        previews.push({ items, receipt, requestId: id, ...(error === undefined ? {} : { error }) });
      }
    } finally {
      submittingRef.current = false;
      h.busyRef.current = false;
      if (h.live.current) {
        setSubmitting(false);
        h.setBusy(false);
      }
    }
    if (!h.live.current || h.generation.current !== generation || h.scope.current !== scopeVersion) {
      releaseLock(h, token);
      return;
    }
    const plan = buildUploadPlan(entries, previews);
    if (!plan.trusted) {
      upsertBatch(preflightFailureBatch(batchId, directory, entries, plan.excludedRoots));
      setOpenId(batchId);
      const reasons = [...plan.excludedRoots.entries()].slice(0, 20).map(([path, reason]) => `「${path}」${reason}`);
      setStage({ entries, notes: [...staged.notes, '预检未取得可信结果，未上传任何文件。', ...reasons] });
      h.setError('上传预检未取得可信结果，未上传任何文件；请查看清单中的原因后重试。');
      releaseLock(h, token);
      return;
    }
    const state = { plan, choices: new Map() as UploadChoice, scopeVersion, generation, directory, requestIds, batchId, token };
    if (plan.groups.length === 0) {
      await execute(state);
      return;
    }
    upsertBatch({ ...preflightUploadBatch(batchId, directory, entries, `等待确认 ${plan.groups.length} 处同名冲突`), phase: 'deciding' });
    setOpenId(null);
    setDialog({ ...state, applyRest: false });
    h.setNotice(`上传预检完成：发现 ${plan.groups.length} 处同名冲突，请逐项决定。`);
  }, [execute, releaseLock]);

  const choose = useCallback((path: string, action: 'replace' | 'skip') => {
    setDialog((current) => {
      if (!current) return current;
      const group = current.plan.groups.find((item) => item.path === path);
      if (!group) return current;
      return { ...current, choices: chooseUploadGroup(current.plan, current.choices, group, action, current.applyRest) };
    });
  }, []);

  const setApplyRest = useCallback((checked: boolean) => {
    setDialog((current) => (current ? { ...current, applyRest: checked } : current));
  }, []);

  const cancelDialog = useCallback(() => {
    const h = hostRef.current;
    const staged = stageRef.current;
    const state = dialogRef.current;
    setDialog(null);
    if (state) {
      setBatches((current) =>
        current.map((batch) => (batch.id === state.batchId ? abandonUploadBatch(batch, '已取消冲突决策，未发送任何文件') : batch)),
      );
      releaseLock(h, state.token);
    }
    setStage(staged ? { entries: staged.entries, notes: [...staged.notes, '已取消冲突决策，未发送任何文件；可调整清单后重新开始。'] } : null);
    h.setNotice('已取消上传冲突决策，未发送任何文件。');
  }, [releaseLock]);

  const confirmDialog = useCallback(async () => {
    const state = dialogRef.current;
    if (!state || runningRef.current) return;
    const h = hostRef.current;
    if (h.storageLocked) {
      setDialog(null);
      releaseLock(h, state.token);
      h.setError(h.storageBlockMessage);
      return;
    }
    if (!h.live.current || h.generation.current !== state.generation || h.scope.current !== state.scopeVersion) {
      setDialog(null);
      setBatches((current) =>
        current.map((batch) =>
          batch.id === state.batchId ? abandonUploadBatch(batch, '工作目录版本已变化，原上传决策已作废，未发送任何文件') : batch,
        ),
      );
      releaseLock(h, state.token);
      h.setError('工作目录版本已变化或窗口已关闭，原上传决策已作废；未发送任何文件，请重新读取后重试。');
      return;
    }
    await execute(state);
  }, [execute, releaseLock]);

  /**
   * 旧节点：不建目录。单文件与 2 至 100 个文件共用同一套逐文件签票、PUT、在途进度与按原票核对；
   * 单文件不登记上传批次，多文件先登记一批，只显示一份进度和一个任务卡。
   */
  const startLegacy = useCallback(async (files: ArrayLike<File>) => {
    const h = hostRef.current;
    if (h.storageLocked) {
      h.setError(h.storageBlockMessage);
      return;
    }
    const picked: File[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (file) picked.push(file);
    }
    if (picked.length === 0) return;
    if (picked.length > MAX_UPLOAD_FILES) {
      h.setError(uploadLimitMessage(0, picked.length));
      return;
    }
    const context = contextOf(h);
    const unique = new Map<string, File>();
    for (const file of picked) {
      const target = joinPath(context.directory, file.name);
      if (!relativePath(target)) {
        h.setError(`「${file.name}」的路径包含不支持的字符，未上传任何文件。`);
        return;
      }
      if (!unique.has(target)) unique.set(target, file);
    }
    if (!context.scope) {
      h.setError('尚未取得工作目录版本，请刷新根目录后重试；未上传任何文件。');
      return;
    }
    if (runningRef.current || submittingRef.current || h.busyRef.current || h.loadingRef.current) {
      h.setNotice('正在处理其他文件操作，本次未上传；请稍后重试。');
      return;
    }
    if (!sameContext(h, context)) {
      if (h.live.current) {
        h.setNotice(`目录或工作目录版本已变化，已停止后续文件的上传（剩余 ${unique.size} 个未发送）；已提交的文件请按原票据核对。`);
      }
      return;
    }
    const token = acquireLock(h);
    if (!token) return;
    let batchId: string;
    try {
      batchId = requestId();
    } catch {
      releaseLock(h, token);
      h.setError('无法生成安全操作编号，未发送任何文件。');
      return;
    }
    const entries: UploadEntry[] = [...unique.entries()].map(([path, file]) => ({ kind: 'file' as const, path, file }));
    const resolution: UploadResolution = {
      items: entries.map((entry) => ({ entry, state: 'keep' as const, reason: '' })),
      skippedRoots: [],
    };
    await runUploadResolution({
      resolution,
      instanceId: context.instanceId,
      directory: context.directory,
      scopeVersion: context.scope,
      generation: context.generation,
      navigation: context.navigation,
      batchId,
      token,
    });
  }, [releaseLock]);

  const activeBatch = useMemo(() => batches.find((batch) => batch.id === openId) ?? null, [batches, openId]);

  return {
    stage,
    setStage,
    stageFiles,
    stageDrop,
    removeStaged,
    clearStage,
    start,
    startLegacy,
    dialog,
    choose,
    setApplyRest,
    cancelDialog,
    confirmDialog,
    batches,
    openId,
    setOpenId,
    activeBatch,
    submitting,
    running,
    holding,
  };
}
