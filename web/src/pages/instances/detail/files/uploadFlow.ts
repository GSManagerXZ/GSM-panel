/**
 * 批量上传的执行编排：先按父先子建目录并按原号等结果，再逐个文件签票、PUT、按原票核对。
 * 传输细节（签票、PUT、查询）由调用方注入，便于用可控夹具做回归。
 *
 * 不变量：每个文件只签一次票、只发送一次；跳过与排除的条目不签票不发送；
 * 结果不明时只按原票据查询，不重签、不重传；作用域失效或窗口关闭后不再继续。
 * PUT 在途时按原票据采样节点暂存写入进度，PUT 结束后立即合并核对，不重复并发查询。
 */
import { MAX_BATCH_ITEMS, type BatchItem, type BatchReceipt } from './batchModel.ts';
import { chunkEntries, prepareDirectoryItems, transferJobs, type UploadEntry, type UploadResolution } from './uploadModel.ts';
import type { Receipt } from './model.ts';
import {
  assessTicketSample,
  describeItemProgress,
  formatByteQuantity,
  parseByteCount,
  uploadBatchHeadline,
  uploadBatchPhaseMeta,
  uploadBatchProgress,
  uploadBatchProgressText,
  uploadBatchSummary,
  uploadCounts,
  uploadItemMeta,
  uploadStateMeta,
  type UploadBatch,
  type UploadBatchPhase,
  type UploadBatchProgress,
  type UploadItemProgress,
  type UploadItemStage,
  type UploadProgressItem,
  type UploadState,
  type UploadTone,
  type UploadTicketState,
} from './uploadProgress.ts';

export {
  describeItemProgress,
  uploadBatchHeadline,
  uploadBatchPhaseMeta,
  uploadBatchProgress,
  uploadBatchProgressText,
  uploadBatchSummary,
  uploadCounts,
  uploadItemMeta,
  uploadStateMeta,
};
export type {
  UploadBatch,
  UploadBatchPhase,
  UploadBatchProgress,
  UploadItemProgress,
  UploadItemStage,
  UploadProgressItem,
  UploadState,
  UploadTone,
  UploadTicketState,
};

export interface UploadTicket {
  id: string;
  url: string;
  expiresAt: string;
  /** 签票确定的链路；仅用于代理缓冲时的提示 */
  route?: 'proxy' | 'direct';
}

export interface DirectoryPrepareResult {
  /** 本批建目录操作的原编号；结果未返回时用它核对，不虚构续传 */
  id: string;
  /** 按原编号查到的终态回执；null 表示结果未确认 */
  receipt: BatchReceipt | null;
}

export interface UploadTransport {
  /** 工作目录版本未变且窗口仍然打开 */
  active(): boolean;
  /** 提交建目录操作并按原编号查到终态；chunkIndex 为本批目录分块在原分块列表中的索引 */
  prepareDirectories(items: BatchItem[], chunkIndex?: number): Promise<DirectoryPrepareResult>;
  issueTicket(path: string, revision: string | undefined): Promise<UploadTicket>;
  putFile(ticket: UploadTicket, file: File): Promise<void>;
  ticketStatus(id: string): Promise<UploadTicketState>;
}

/** 传输进度跟踪使用的时钟与可见性；测试可注入虚拟时钟 */
export interface TransferClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  isHidden(): boolean;
  /** 返回取消订阅函数 */
  onVisibilityChange(listener: () => void): () => void;
}

function browserClock(): TransferClock {
  return {
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    onVisibilityChange: (listener) => {
      if (typeof document === 'undefined') return () => {};
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
  };
}

export interface UploadRunOptions {
  concurrency?: number;
  /** 终态核对间隔等待；缺省使用 clock 定时器（可被回前台打断） */
  wait?: (ms: number) => Promise<void>;
  /** PUT 结束后的终态核对次数预算（不含在途采样） */
  maxTicketPolls?: number;
  clock?: TransferClock;
  /** PUT 开始后首次在途采样延迟，默认约 500ms */
  firstPollMs?: number;
  /** 在途采样间隔，默认约 1s */
  pollIntervalMs?: number;
  /** 页面隐藏时的在途/终态采样间隔 */
  backgroundPollMs?: number;
  /** PUT 结束后的终态核对间隔 */
  finalIntervalMs?: number;
}

/** 传输步骤失败；rejected 为真表示节点或面板明确拒绝，不是结果不明 */
export class UploadStepError extends Error {
  readonly rejected: boolean;

  constructor(message: string, rejected: boolean) {
    super(message);
    this.name = 'UploadStepError';
    this.rejected = rejected;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : '未知错误';
}

interface PollResult {
  ok: boolean;
  sample?: UploadTicketState;
  error?: unknown;
}

function createSleeper(clock: TransferClock) {
  let wake: (() => void) | null = null;
  return {
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => {
        let settled = false;
        let handle: unknown;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (handle !== undefined) clock.clearTimeout(handle);
          if (wake === finish) wake = null;
          resolve();
        };
        handle = clock.setTimeout(finish, Math.max(0, ms));
        wake = finish;
      });
    },
    interrupt() {
      wake?.();
    },
  };
}

/** 在途采样：PUT 尚未结束时按原票轮询；同一票据单飞，慢查询不叠加，回前台立即核对 */
function startInFlightMonitor(params: {
  ticketId: string;
  transport: UploadTransport;
  clock: TransferClock;
  firstPollMs: number;
  pollIntervalMs: number;
  backgroundPollMs: number;
  onSample: (sample: UploadTicketState) => void;
  onError: (error: unknown) => void;
}) {
  const { ticketId, transport, clock, firstPollMs, pollIntervalMs, backgroundPollMs, onSample, onError } = params;
  let stopped = false;
  let wakeImmediately = false;
  let inFlight: Promise<PollResult> | null = null;
  const sleeper = createSleeper(clock);
  const offVisibility = clock.onVisibilityChange(() => {
    if (!clock.isHidden()) {
      wakeImmediately = true;
      sleeper.interrupt();
    }
  });
  const check = (): Promise<PollResult> => {
    if (inFlight) return inFlight;
    const promise = (async (): Promise<PollResult> => {
      try {
        const sample = await transport.ticketStatus(ticketId);
        if (!stopped) onSample(sample);
        return { ok: true, sample };
      } catch (error) {
        if (!stopped) onError(error);
        return { ok: false, error };
      } finally {
        inFlight = null;
      }
    })();
    inFlight = promise;
    return promise;
  };
  const loop = (async () => {
    let first = true;
    while (!stopped) {
      if (!wakeImmediately) {
        const delay = clock.isHidden() ? backgroundPollMs : first ? firstPollMs : pollIntervalMs;
        first = false;
        await sleeper.sleep(delay);
      }
      wakeImmediately = false;
      if (stopped) break;
      if (!transport.active()) break;
      await check();
    }
  })();
  return {
    stop(): Promise<PollResult> | null {
      stopped = true;
      sleeper.interrupt();
      offVisibility();
      void loop;
      return inFlight;
    },
  };
}

/** 上传开始前的本地批次快照：预检阶段，尚未确定哪些文件会发送 */
export function preflightUploadBatch(id: string, directory: string, entries: UploadEntry[], message = '正在核对同名冲突与可上传内容'): UploadBatch {
  return {
    id,
    directory,
    phase: 'preflight',
    message,
    items: entries.map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      state: 'pending',
      stage: 'pending',
      message: '等待预检',
      replace: false,
    })),
  };
}

/** 已决定上传计划后的本地快照：登记批次或准备目录阶段，文件大小已确定用于分母 */
export function pendingUploadBatch(
  id: string,
  directory: string,
  resolution: UploadResolution,
  phase: 'registering' | 'preparing' = 'registering',
): UploadBatch {
  return {
    id,
    directory,
    phase,
    message: phase === 'registering' ? '正在登记上传批次' : '正在准备上传',
    items: resolution.items.map((item) => {
      const state: UploadState = item.state === 'skip' ? 'skipped' : item.state === 'excluded' ? 'excluded' : 'pending';
      const size = item.entry.kind === 'file' && (item.state === 'keep' || item.state === 'replace') ? String(item.entry.file.size) : undefined;
      const sendable = size !== undefined;
      const stage: UploadItemStage = state === 'skipped' ? 'skipped' : state === 'excluded' ? 'excluded' : 'pending';
      return {
        path: item.entry.path,
        kind: item.entry.kind,
        state,
        stage,
        message: item.reason || (sendable ? '等待发送' : state === 'pending' ? '等待准备目录' : ''),
        replace: item.state === 'replace',
        ...(size !== undefined ? { size } : {}),
      };
    }),
  };
}

/** 预检未取得可信结果：被排除的分支保留原因，其余条目明确标为未执行 */
export function preflightFailureBatch(id: string, directory: string, entries: UploadEntry[], excludedRoots: ReadonlyMap<string, string>): UploadBatch {
  const reasonOf = (path: string): string | undefined => {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const reason = excludedRoots.get(parts.slice(0, i).join('/'));
      if (reason !== undefined) return reason;
    }
    return undefined;
  };
  return {
    id,
    directory,
    phase: 'done',
    ended: 'blocked',
    message: '预检未取得可信结果，未上传任何文件',
    items: entries.map((entry) => {
      const reason = reasonOf(entry.path);
      return {
        path: entry.path,
        kind: entry.kind,
        state: reason === undefined ? 'blocked' : 'excluded',
        stage: reason === undefined ? 'blocked' : 'excluded',
        message: reason ?? '预检未取得可信结果，未签票也未上传',
        replace: false,
      };
    }),
  };
}

/** 冲突决策取消：尚未发送的条目明确标为未执行 */
export function abandonUploadBatch(batch: UploadBatch, message: string): UploadBatch {
  return {
    ...batch,
    phase: 'done',
    ended: 'cancelled',
    message,
    items: batch.items.map((item) => {
      if (item.state === 'completed' || item.state === 'failed' || item.state === 'needsReview' || item.state === 'skipped' || item.state === 'excluded') {
        return item;
      }
      return { ...item, state: 'blocked', stage: 'blocked', message, notSent: true };
    }),
  };
}

/** 作用域换代或停止更新：未发送的标未执行，已签票的保留原票待核查，不回退已收到的字节 */
export function interruptUploadBatch(batch: UploadBatch, message: string): UploadBatch {
  return {
    ...batch,
    phase: 'done',
    ended: 'interrupted',
    message,
    items: batch.items.map((item) => {
      if (item.state === 'completed' || item.state === 'failed' || item.state === 'needsReview' || item.state === 'skipped' || item.state === 'excluded') {
        return item;
      }
      if (item.ticketId) {
        return {
          ...item,
          state: 'needsReview',
          stage: 'needsReview',
          message: `${message}；请按原票据 ${item.ticketId} 核对，重传需手动操作`,
        };
      }
      return { ...item, state: 'blocked', stage: 'blocked', message: `${message}；未签票也未发送`, notSent: true };
    }),
  };
}

function uploadItemSnapshot(item: UploadProgressItem): UploadProgressItem {
  return { ...item };
}

/**
 * 执行一次已决定的批量上传。onChange 在每次状态变化后收到当前批次的快照；
 * 调用方按批次编号保存快照，新批次不会覆盖旧批次的进度。
 */
export async function runUploadBatch(
  id: string,
  directory: string,
  resolution: UploadResolution,
  transport: UploadTransport,
  onChange: (batch: UploadBatch) => void,
  options: UploadRunOptions = {},
): Promise<UploadBatch> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 8));
  const maxTicketPolls = Math.max(1, Math.trunc(options.maxTicketPolls ?? 30));
  const clock = options.clock ?? browserClock();
  const firstPollMs = options.firstPollMs ?? 500;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const backgroundPollMs = options.backgroundPollMs ?? 5000;
  const finalIntervalMs = options.finalIntervalMs ?? 2000;
  const items: UploadProgressItem[] = resolution.items.map((item) => {
    const state: UploadState = item.state === 'skip' ? 'skipped' : item.state === 'excluded' ? 'excluded' : 'pending';
    const size = item.entry.kind === 'file' && (item.state === 'keep' || item.state === 'replace') ? String(item.entry.file.size) : undefined;
    const stage: UploadItemStage = state === 'skipped' ? 'skipped' : state === 'excluded' ? 'excluded' : 'pending';
    return {
      path: item.entry.path,
      kind: item.entry.kind,
      state,
      stage,
      message: item.reason,
      replace: item.state === 'replace',
      ...(size !== undefined ? { size } : {}),
    };
  });
  const batch: UploadBatch = { id, directory, phase: 'preparing', items };
  const snapshot = (): UploadBatch => ({ ...batch, items: items.map(uploadItemSnapshot) });
  const emit = () => onChange(snapshot());
  const indexByPath = new Map(items.map((item, index) => [item.path, index]));
  const terminalStates: ReadonlySet<UploadState> = new Set(['completed', 'failed', 'needsReview']);
  /** 终态锁定：一旦收到可信终态或待核查结论，迟到的运行中采样不得回退状态与字节 */
  const update = (path: string, patch: Partial<UploadProgressItem>) => {
    const index = indexByPath.get(path);
    if (index === undefined) return;
    if (terminalStates.has(items[index].state)) return;
    items[index] = { ...items[index], ...patch };
    emit();
  };
  const itemOf = (path: string): UploadProgressItem => items[indexByPath.get(path) as number];

  // 1. 先建目录：父先子、每批不超过上限，逐批按原号等结果。
  //    某个目录未确认创建后，它在后续块里的后代目录不再提交（不重放），其下文件也不签票。
  const directories = prepareDirectoryItems(resolution).map((item) => item.path);
  const directoryState = new Map<string, UploadState>();
  const unconfirmed = new Map<string, string>();
  const blockerOf = (path: string): { path: string; reason: string } | null => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join('/');
      const reason = unconfirmed.get(ancestor);
      if (reason !== undefined) return { path: ancestor, reason };
    }
    return null;
  };
  const directoryChunks = chunkEntries(directories, MAX_BATCH_ITEMS);
  emit();
  for (let chunkIndex = 0; chunkIndex < directoryChunks.length; chunkIndex += 1) {
    const chunk = directoryChunks[chunkIndex];
    const submit: string[] = [];
    for (const path of chunk) {
      const blocker = blockerOf(path);
      if (blocker) {
        const message = `上级目录「${blocker.path}」未确认创建（${blocker.reason}），未提交此目录`;
        directoryState.set(path, 'blocked');
        unconfirmed.set(path, message);
        update(path, { state: 'blocked', stage: 'blocked', message });
      } else {
        submit.push(path);
      }
    }
    if (submit.length === 0) continue;
    if (!transport.active()) {
      for (const path of submit) {
        const message = '工作目录版本已变化或窗口已关闭，已停止上传';
        directoryState.set(path, 'blocked');
        unconfirmed.set(path, message);
        update(path, { state: 'blocked', stage: 'blocked', message });
      }
      continue;
    }
    let prepared: DirectoryPrepareResult = { id: '', receipt: null };
    let failure = '';
    try {
      prepared = await transport.prepareDirectories(submit.map((path) => ({ path, kind: 'directory' as const })), chunkIndex);
    } catch (error) {
      failure = messageOf(error);
    }
    const operationId = prepared.id;
    const withId = operationId === '' ? '' : `（目录操作号 ${operationId}）`;
    submit.forEach((path, index) => {
      const result = prepared.receipt?.results.find((entry) => entry.index === index);
      let state: UploadState;
      let message: string;
      if (failure !== '') {
        state = 'failed';
        message = `创建目录失败：${failure}`;
      } else if (!result) {
        state = 'needsReview';
        message = `目录结果未返回${withId}，请按原编号核对；未向其下文件发送内容`;
      } else if (result.status === 'completed') {
        state = 'completed';
        message = result.message ?? '';
      } else if (result.status === 'failed') {
        state = 'failed';
        message = `${result.message ?? '目录未创建'}${withId}`;
      } else if (result.status === 'needsReview') {
        state = 'needsReview';
        message = `${result.message ?? '目录结果待核查'}${withId}；请按原编号核对`;
      } else {
        state = 'failed';
        message = `${result.message ?? '节点未创建此目录'}${withId}`;
      }
      directoryState.set(path, state);
      if (state !== 'completed') unconfirmed.set(path, message);
      update(path, { state, stage: state as UploadItemStage, message });
    });
  }

  // 2. 文件签票与发送：上级目录未确认创建的文件不签票。
  batch.phase = 'transferring';
  emit();
  const queue = transferJobs(resolution).filter((job) => {
    const parts = job.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const state = directoryState.get(parts.slice(0, i).join('/'));
      if (state !== undefined && state !== 'completed') {
        update(job.path, { state: 'blocked', stage: 'blocked', message: '上级目录未确认创建，未签票也未发送', notSent: true });
        return false;
      }
    }
    return true;
  });

  const markInactive = (ticket: UploadTicket, path: string) => {
    if (terminalStates.has(itemOf(path).state)) return;
    update(path, {
      state: 'needsReview',
      stage: 'needsReview',
      message: `窗口已关闭或工作目录版本已变化；请按原票据 ${ticket.id} 核对，重传需手动操作`,
    });
  };

  /** 将一次原票据采样合并进条目：终态优先，矛盾只提示不伪造 */
  const applySample = (ticket: UploadTicket, path: string, sample: UploadTicketState, putDone: boolean, sendError: string): boolean => {
    const current = itemOf(path);
    if (terminalStates.has(current.state)) return true;
    const size = parseByteCount(current.size) ?? 0n;
    const assessed = assessTicketSample(sample, size);
    const sendNote = sendError === '' ? '' : `发送未确认（${sendError}）；`;
    const base: Partial<UploadProgressItem> = {
      bytes: assessed.bytes !== null ? assessed.bytes.toString() : current.bytes,
      totalSize: assessed.total !== null ? assessed.total.toString() : current.totalSize,
      issue: assessed.issue ?? undefined,
      putDone,
      attempted: true,
    };
    if (assessed.terminal) {
      if (sample.status === 'completed' && assessed.trustedCompleted) {
        update(path, {
          ...base,
          state: 'completed',
          stage: 'completed',
          message: sendError === '' ? sample.message ?? '' : `发送回执未确认（${sendError}），节点已确认完成`,
        });
        return true;
      }
      if (sample.status === 'completed') {
        update(path, {
          ...base,
          state: 'needsReview',
          stage: 'needsReview',
          message: `节点报告完成，但字节核对不一致（${assessed.issue ?? '无法确认写入量'}）；请按原票据 ${ticket.id} 核对，重传需手动操作`,
        });
        return true;
      }
      update(path, {
        ...base,
        state: 'failed',
        stage: 'failed',
        message:
          sample.message ??
          (sample.status === 'expired'
            ? '票据已过期或已撤销，未确认上传'
            : sendNote === ''
              ? '节点未完成传输'
              : `${sendNote}节点未完成传输`),
      });
      return true;
    }
    const written = assessed.bytes;
    const stage: UploadItemStage = putDone || (written !== null && assessed.size > 0n && written >= assessed.size) ? 'confirming' : 'sending';
    let message: string;
    if (assessed.issue) {
      message = `正在发送文件；${assessed.issue}，请留意节点确认`;
    } else if (sample.status === 'needsReview') {
      // 暂时未能核实不是最终结论：保留原票据继续核对，不固定为终态
      message = `${sample.message ?? '节点暂未核实传输结果'}；将继续按原票据 ${ticket.id} 核对，重传需手动操作`;
    } else if (putDone) {
      message = sendError === '' ? '文件已发送，等待节点确认' : `发送未确认（${sendError}），节点仍在处理原票据`;
    } else if (stage === 'confirming') {
      message = '字节已齐，等待节点确认';
    } else if (current.route === 'proxy' && (written === null || written === 0n)) {
      message = '已交给面板代理，等待节点接收';
    } else if (assessed.zero) {
      message = '零字节文件，正在发送';
    } else {
      message = '正在发送文件，节点暂存写入中';
    }
    update(path, { ...base, state: 'uploading', stage, message });
    return false;
  };

  const uploadOne = async (job: (typeof queue)[number]) => {
    update(job.path, { state: 'uploading', stage: 'issuing', message: job.replace ? '正在申请替换票据' : '正在申请上传票据' });
    let ticket: UploadTicket;
    try {
      ticket = await transport.issueTicket(job.path, job.revision);
    } catch (error) {
      const rejected = error instanceof UploadStepError && error.rejected;
      update(job.path, {
        state: rejected ? 'failed' : 'needsReview',
        stage: rejected ? 'failed' : 'needsReview',
        notSent: true,
        message: rejected
          ? `签票被拒绝：${messageOf(error)}`
          : `签票结果未确认：${messageOf(error)}；没有票据编号，不会发送文件，也重签需手动操作`,
      });
      return;
    }
    if (!ticket || typeof ticket.id !== 'string' || ticket.id === '' || typeof ticket.url !== 'string' || ticket.url === '') {
      update(job.path, { state: 'failed', stage: 'failed', notSent: true, message: '签票未返回票据编号或地址，未发送文件' });
      return;
    }
    update(job.path, { ticketId: ticket.id, ...(ticket.route ? { route: ticket.route } : {}), message: '已签票，正在发送文件' });
    // 签票等待期间作用域可能已失效或窗口已关闭：保留原票号，不发送正文。
    if (!transport.active()) {
      update(job.path, {
        state: 'needsReview',
        stage: 'needsReview',
        notSent: true,
        message: `已签票但未发送：工作目录版本已变化或窗口已关闭；请按原票据 ${ticket.id} 核对，重传需手动操作`,
      });
      return;
    }
    update(job.path, { state: 'uploading', stage: 'sending', message: '正在发送文件，等待节点接收' });

    let sendError = '';
    let putDone = false;
    const putPromise = (async () => {
      try {
        await transport.putFile(ticket, job.file);
      } catch (error) {
        sendError = messageOf(error);
      } finally {
        putDone = true;
      }
    })();
    // 在途采样只读原票据；查询暂时失败不终止 PUT，也不终止后续核对。
    const monitor = startInFlightMonitor({
      ticketId: ticket.id,
      transport,
      clock,
      firstPollMs,
      pollIntervalMs,
      backgroundPollMs,
      onSample: (sample) => {
        if (!transport.active()) return;
        applySample(ticket, job.path, sample, putDone, sendError);
      },
      onError: (error) => {
        if (!transport.active() || terminalStates.has(itemOf(job.path).state)) return;
        const current = itemOf(job.path);
        update(job.path, {
          state: 'uploading',
          stage: current.putDone ? 'confirming' : 'sending',
          message: `状态查询暂时失败（${messageOf(error)}），文件仍在上传，将继续按原票据核对`,
        });
      },
    });
    await putPromise;
    const pending = monitor.stop();
    if (terminalStates.has(itemOf(job.path).state)) return;

    update(job.path, {
      putDone: true,
      attempted: true,
      stage: 'confirming',
      message: sendError === '' ? '文件已发送，等待节点确认' : `发送未确认（${sendError}），正在按原票据核对节点状态`,
    });

    // PUT 结束立刻核对：合并仍在途的那次查询（不并发重复查询），并从这里开始计算终态核对预算。
    // 在途采样次数不计入 maxTicketPolls，长 PUT 不消耗结束后的预算。
    let used = 0;
    let nextPending: Promise<PollResult> | null = pending;
    let lastValid: UploadTicketState | undefined;
    let lastError: unknown;
    let wakeImmediately = false;
    const sleeper = options.wait ? null : createSleeper(clock);
    const offVisibility = options.wait
      ? () => {}
      : clock.onVisibilityChange(() => {
          if (!clock.isHidden()) {
            wakeImmediately = true;
            sleeper?.interrupt();
          }
        });
    try {
      while (used < maxTicketPolls) {
        if (!transport.active()) {
          markInactive(ticket, job.path);
          return;
        }
        let result: PollResult;
        let mergedInFlight = false;
        if (nextPending) {
          result = await nextPending;
          nextPending = null;
          mergedInFlight = true;
        } else {
          try {
            result = { ok: true, sample: await transport.ticketStatus(ticket.id) };
          } catch (error) {
            result = { ok: false, error };
          }
        }
        // 在途采样（即使在 PUT 结束后才返回）不计入结束后的终态核对预算
        if (!mergedInFlight) used += 1;
        if (result.ok && result.sample) {
          lastValid = result.sample;
          lastError = undefined;
          if (applySample(ticket, job.path, result.sample, true, sendError)) return;
        } else {
          lastError = result.error;
          if (terminalStates.has(itemOf(job.path).state)) return;
          update(job.path, {
            state: 'uploading',
            stage: 'confirming',
            message: `按原票据 ${ticket.id} 查询暂时失败（${messageOf(lastError)}），正在重试；重传需手动操作`,
          });
        }
        if (used >= maxTicketPolls) break;
        // 合并到的在途采样是在 PUT 结束前发出的，未终态时不能当作结束后的结论：立刻新查一次
        if (mergedInFlight) continue;
        if (options.wait) {
          await options.wait(finalIntervalMs);
        } else {
          if (!wakeImmediately) {
            const delay = clock.isHidden() ? backgroundPollMs : finalIntervalMs;
            await sleeper!.sleep(delay);
          }
          wakeImmediately = false;
        }
      }
    } finally {
      offVisibility();
    }
    if (terminalStates.has(itemOf(job.path).state)) return;
    if (!transport.active()) {
      markInactive(ticket, job.path);
      return;
    }
    const sendNote = sendError === '' ? '' : `发送未确认（${sendError}）；`;
    if (lastValid) {
      const size = parseByteCount(itemOf(job.path).size) ?? 0n;
      const written = parseByteCount(lastValid.bytesTransferred);
      const writtenText = written === null ? '未知' : formatByteQuantity(written);
      update(job.path, {
        state: 'needsReview',
        stage: 'needsReview',
        message: `${sendNote}节点尚未确认完成（已写入 ${writtenText} / ${formatByteQuantity(size)}${lastValid.message ? `；${lastValid.message}` : ''}）；请按原票据 ${ticket.id} 核对，重传需手动操作`,
      });
    } else {
      update(job.path, {
        state: 'needsReview',
        stage: 'needsReview',
        message: `按原票据 ${ticket.id} 查询失败：${messageOf(lastError)}；重传需手动操作`,
      });
    }
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const job = queue[cursor];
      cursor += 1;
      if (!transport.active()) {
        update(job.path, { state: 'blocked', stage: 'blocked', message: '工作目录版本已变化或窗口已关闭，未签票', notSent: true });
        continue;
      }
      await uploadOne(job);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  batch.phase = 'done';
  emit();
  return snapshot();
}

/** 上传批次登记入参：paths 是实际将签票的文件，目录分块原编号按顺序一一对应 */
export interface UploadBatchCreateRequest {
  requestId: string;
  scopeVersion: string;
  paths: string[];
  directoryRequestIds?: string[];
}

export interface UploadBatchGateway {
  create(request: UploadBatchCreateRequest): Promise<unknown>;
  /** 按批次原编号读回；创建结果不确定时只查原号，不重发创建 */
  read(id: string): Promise<unknown>;
  /** 面板明确拒绝（未受理） */
  isRejected(error: unknown): boolean;
}

export type UploadBatchStatus = Receipt['status'];
export interface UploadBatchReceipt extends Receipt {
  id: string;
  batchClosed: boolean;
}

export type UploadBatchCreateResult =
  | { ok: true; id: string }
  | { ok: false; rejected: boolean; requestId: string; message: string; cause?: unknown };

const UPLOAD_BATCH_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'completed', 'failed', 'needsReview']);

export function parseUploadBatchReceipt(value: unknown, expectedId: string): UploadBatchReceipt | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.id !== expectedId || typeof raw.status !== 'string' || !UPLOAD_BATCH_STATUSES.has(raw.status)) return null;
  if (raw.batchClosed !== undefined && typeof raw.batchClosed !== 'boolean') return null;
  if (raw.message !== undefined && typeof raw.message !== 'string') return null;
  return {
    id: expectedId,
    status: raw.status as UploadBatchStatus,
    batchClosed: raw.batchClosed === true,
    ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
  };
}

/** 只有仍开放登记的批次才允许继续签票：pending/running 且未结束；completed 表示无需再签票 */
export function uploadBatchOpen(receipt: UploadBatchReceipt): boolean {
  return receipt.batchClosed !== true && (receipt.status === 'pending' || receipt.status === 'running');
}

function uploadBatchStatusLabel(status: UploadBatchStatus): string {
  switch (status) {
    case 'pending':
      return '待处理';
    case 'running':
      return '处理中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'needsReview':
      return '待核查';
  }
}

/**
 * 登记一次上传批次并确认仍可签票。创建只 POST 一次；回执缺失、网络中断或状态不符时
 * 只按 requestId GET 读回。未能确认开放可签票时不返回批次号，调用方不得签票或上传。
 */
export async function createUploadBatch(
  gateway: UploadBatchGateway,
  requestId: string,
  scopeVersion: string,
  paths: string[],
  directoryRequestIds: string[] = [],
): Promise<UploadBatchCreateResult> {
  const request: UploadBatchCreateRequest = {
    requestId,
    scopeVersion,
    paths,
    ...(directoryRequestIds.length > 0 ? { directoryRequestIds } : {}),
  };
  let initial: UploadBatchReceipt | null = null;
  try {
    initial = parseUploadBatchReceipt(await gateway.create(request), requestId);
    if (initial) {
      if (uploadBatchOpen(initial)) return { ok: true, id: initial.id };
      const state = initial.batchClosed ? '已结束' : `当前状态为${uploadBatchStatusLabel(initial.status)}`;
      return {
        ok: false,
        rejected: false,
        requestId,
        message: `上传批次 ${requestId} ${state}，不能再添加文件；未签票也未上传。`,
      };
    }
  } catch (error) {
    if (gateway.isRejected(error)) {
      return {
        ok: false,
        rejected: true,
        cause: error,
        requestId,
        message: `上传批次登记被拒绝：${messageOf(error)}；未签票也未上传。`,
      };
    }
  }
  let reread: UploadBatchReceipt | null = null;
  try {
    reread = parseUploadBatchReceipt(await gateway.read(requestId), requestId);
  } catch {
    // 读回失败保持未确认，不继续上传
  }
  if (reread && uploadBatchOpen(reread)) return { ok: true, id: reread.id };
  const state = reread
    ? `读回状态为${uploadBatchStatusLabel(reread.status)}${reread.batchClosed ? '且已结束' : ''}`
    : '未能按原编号读回可信回执';
  return {
    ok: false,
    rejected: false,
    requestId,
    message: `上传批次登记结果未确认（原编号 ${requestId}，${state}）；未签票也未上传，请按原编号核对后再试。`,
  };
}

/** 尚未登记或登记未确认时的本地结果：跳过/排除保留，其余明确标为未执行 */
export function blockedUploadBatch(id: string, directory: string, resolution: UploadResolution, message: string): UploadBatch {
  return {
    id,
    directory,
    phase: 'done',
    ended: 'blocked',
    message,
    items: resolution.items.map((item) => ({
      path: item.entry.path,
      kind: item.entry.kind,
      state: item.state === 'skip' ? 'skipped' : item.state === 'excluded' ? 'excluded' : 'blocked',
      stage: item.state === 'skip' ? 'skipped' : item.state === 'excluded' ? 'excluded' : 'blocked',
      message: item.state === 'skip' || item.state === 'excluded' ? item.reason : message,
      replace: item.state === 'replace',
      ...(item.state !== 'skip' && item.state !== 'excluded' ? { notSent: true } : {}),
    })),
  };
}
