/**
 * 批量请求的提交与按原编号查证：每个批次只 POST 一次；结果不明时只 GET 原编号，不重发。
 * 不依赖 React 与浏览器接口，传输由调用方注入，便于用可控夹具回归。
 */
import {
  batchRequestError,
  isTerminalStatus,
  parseBatchReceipt,
  type BatchAction,
  type BatchConflict,
  type BatchDecision,
  type BatchItem,
  type BatchReceipt,
  type BatchRequest,
} from './batchModel.ts';

export interface BatchTransport {
  /** 工作目录版本未变且窗口仍然打开 */
  active(): boolean;
  submit(request: BatchRequest): Promise<unknown>;
  status(id: string): Promise<unknown>;
}

export interface BatchFlowOptions {
  /** 面板或节点明确拒绝（未受理），不继续查询 */
  isRejected?(error: unknown): boolean;
  wait?(ms: number): Promise<void>;
  maxPolls?: number;
  intervalMs?: number;
  onReceipt?(receipt: BatchReceipt): void;
}

export interface BatchCheckResult {
  receipt: BatchReceipt | null;
  error?: unknown;
  mismatch?: boolean;
}

/** 请求没有被受理：校验不通过、作用域已失效，或面板／节点明确拒绝 */
export class BatchNotSubmittedError extends Error {
  /** 明确拒绝时保留原错误，供调用方按 401／403／404／作用域变化分别处理 */
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'BatchNotSubmittedError';
    this.cause = cause;
  }
}

const defaultWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 按原编号查询一次；回执编号不符返回 null（结果未知），查询失败抛出原错误 */
export async function readBatch(id: string, itemCount: number, transport: BatchTransport): Promise<BatchReceipt | null> {
  return parseBatchReceipt(await transport.status(id), id, itemCount);
}

/**
 * 按原编号查到终态。作用域失效或窗口关闭后停止查询并返回已取得的回执；
 * 始终没有可信回执时返回 null，调用方按「结果未知」展示，不当作失败。
 */
export async function followBatch(
  id: string,
  itemCount: number,
  transport: BatchTransport,
  options: BatchFlowOptions = {},
  initial: BatchReceipt | null = null,
): Promise<BatchReceipt | null> {
  const wait = options.wait ?? defaultWait;
  const maxPolls = options.maxPolls ?? 30;
  const intervalMs = options.intervalMs ?? 1500;
  let result = initial;
  for (let poll = 0; poll < maxPolls; poll += 1) {
    if (result && isTerminalStatus(result.status)) return result;
    if (poll > 0) await wait(intervalMs);
    if (!transport.active()) return result;
    let raw: unknown;
    try {
      raw = await transport.status(id);
    } catch {
      // 查询失败不是失败结论：保留原编号交给用户核对
      return result;
    }
    result = parseBatchReceipt(raw, id, itemCount);
    if (!result) return null;
    options.onReceipt?.(result);
  }
  return result;
}

/**
 * 提交一个批次并按原编号查证。校验不通过、作用域已失效或明确被拒时抛 BatchNotSubmittedError；
 * 回执丢失、网络中断或编号不符时只查询原编号，绝不重复 POST。
 */
export async function acceptBatch(
  request: BatchRequest,
  transport: BatchTransport,
  options: Pick<BatchFlowOptions, 'isRejected' | 'onReceipt'> = {},
): Promise<BatchReceipt | null> {
  const invalid = batchRequestError(request);
  if (invalid !== null) throw new BatchNotSubmittedError(`${invalid}；未提交任何操作`);
  if (!transport.active()) throw new BatchNotSubmittedError('工作目录版本已变化或窗口已关闭；未提交任何操作');
  let receipt: BatchReceipt | null = null;
  try {
    receipt = parseBatchReceipt(await transport.submit(request), request.requestId, request.items.length);
  } catch (error) {
    if (options.isRejected?.(error)) {
      throw new BatchNotSubmittedError(error instanceof Error ? error.message : '请求被拒绝；未提交任何操作', error);
    }
    // 原请求可能已受理：继续按原编号查询
  }
  if (receipt) options.onReceipt?.(receipt);
  if (receipt) return receipt;
  // 提交回执缺失或编号不符：立即按原编号核对一次，不重复 POST；仍未确认时交给后续跟踪
  if (!transport.active()) return null;
  try {
    receipt = parseBatchReceipt(await transport.status(request.requestId), request.requestId, request.items.length);
  } catch {
    return null;
  }
  if (receipt) options.onReceipt?.(receipt);
  return receipt;
}

export async function submitBatch(request: BatchRequest, transport: BatchTransport, options: BatchFlowOptions = {}): Promise<BatchReceipt | null> {
  const receipt = await acceptBatch(request, transport, options);
  if (!transport.active()) return receipt;
  if (receipt && isTerminalStatus(receipt.status)) return receipt;
  return followBatch(request.requestId, request.items.length, transport, options, receipt);
}

export type PreviewFollowup = 'wait' | 'execute' | 'conflicts' | 'stop';

/**
 * 预检结束后的下一步：未确认时继续等待、不执行；授权/作用域失效或窗口关闭时停止；
 * 有冲突必须等待本人决定；只有可信完成且无冲突、仍有效时才自动进入执行。
 */
export function previewFollowup(receipt: BatchReceipt | null, active: boolean): PreviewFollowup {
  if (!active) return 'stop';
  if (!receipt || !isTerminalStatus(receipt.status)) return 'wait';
  const outcome = previewOutcome(receipt);
  if (!outcome.proceed) return 'stop';
  return outcome.conflicts.length > 0 ? 'conflicts' : 'execute';
}

/**
 * 旧节点单项操作的回执只有整体状态：为展示补齐第 0 项的终态结果，
 * 不改变原编号、状态与说明，也不据此执行或重放。
 */
export function legacyReceiptForDisplay(receipt: BatchReceipt, itemCount: number): BatchReceipt {
  if (receipt.results.length > 0 || !isTerminalStatus(receipt.status)) return receipt;
  const status = receipt.status === 'completed' ? 'completed' : receipt.status === 'failed' ? 'failed' : 'needsReview';
  return {
    ...receipt,
    results: Array.from({ length: itemCount }, (_, index) => ({
      index,
      status,
      ...(status !== 'completed' && receipt.message ? { message: receipt.message } : {}),
    })),
  };
}

/**
 * 自动核对预算用完时是否继续持有同一实例写互斥：
 * 只有已确认受理且仍在节点执行的写操作（非预检）保留写锁，等待用户按原号核对到终态；
 * 预检不自动执行、真正未知（从未取得可信回执）沿用原恢复策略释放界面写锁。
 */
export function holdWriteLockAfterBudget(params: { preview: boolean; receipt: BatchReceipt | null }): boolean {
  return !params.preview && params.receipt !== null && !isTerminalStatus(params.receipt.status);
}

/** 终态回执是否可能已改变目录内容：全部失败或仅有待核查项时不刷新 */
export function directoryMayHaveChanged(receipt: BatchReceipt | null): boolean {
  if (!receipt || !isTerminalStatus(receipt.status)) return false;
  return receipt.status === 'completed' || receipt.results.some((result) => result.status === 'completed');
}

export interface DirectoryRefreshInput {
  id: string;
  preview: boolean;
  /** 发起操作时捕获的原目录 */
  directory: string;
  /** 当前仍显示的目录 */
  currentDirectory: string;
  live: boolean;
  receipt: BatchReceipt | null;
  alreadyRefreshed?: ReadonlySet<string>;
}

/** 只在原目录仍可见、操作非预检、回执终态且可能改动内容时刷新，同一原号只刷新一次 */
export function shouldRefreshAfterReceipt(input: DirectoryRefreshInput): boolean {
  if (input.preview || !input.live) return false;
  if (input.directory !== input.currentDirectory) return false;
  if (input.alreadyRefreshed?.has(input.id)) return false;
  return directoryMayHaveChanged(input.receipt);
}

export function createDirectoryRefreshGate() {
  const refreshed = new Set<string>();
  return {
    allow(input: Omit<DirectoryRefreshInput, 'alreadyRefreshed'>): boolean {
      if (!shouldRefreshAfterReceipt({ ...input, alreadyRefreshed: refreshed })) return false;
      refreshed.add(input.id);
      return true;
    },
  };
}

/** 批量操作按原编号查证使用的时钟；测试可注入虚拟时钟 */
export interface BatchClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultBatchClock: BatchClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 受理后按总时长控制的查证预算 */
export const BATCH_TRACK_BUDGET_MS = 120_000;
/** 首查立即，随后 200、500、1000ms，再每 2s 一次 */
export const BATCH_TRACK_DELAYS_MS: readonly number[] = [0, 200, 500, 1000, 2000];

export interface BatchTrackOptions {
  budgetMs?: number;
  clock?: BatchClock;
  /** 每次拿到可信回执时回调（包括终态） */
  onReceipt?(receipt: BatchReceipt): void;
}

export interface BatchTrackResult {
  receipt: BatchReceipt | null;
  reason: 'terminal' | 'budget' | 'inactive';
}

export interface BatchTrackerHandle {
  id: string;
  promise: Promise<BatchTrackResult>;
  /** 停止调度与后续回调；不取消节点任务，不重放提交 */
  stop(): void;
  /** 手动核对：与在途查询合并为同一请求 */
  checkNow(): Promise<BatchCheckResult>;
}

/**
 * 按原编号后台跟踪一个已受理的批量操作：只 GET 原编号，不 POST、不取消。
 * 同一跟踪器同一时刻只有一个查询在途；预算按总时长计算，终态或失效后停止调度。
 */
export function trackBatch(
  id: string,
  itemCount: number,
  transport: BatchTransport,
  options: BatchTrackOptions = {},
): BatchTrackerHandle {
  const clock = options.clock ?? defaultBatchClock;
  const budgetMs = Math.max(0, options.budgetMs ?? BATCH_TRACK_BUDGET_MS);
  const delays = BATCH_TRACK_DELAYS_MS;
  let stopped = false;
  let wake: (() => void) | null = null;
  let current: Promise<BatchCheckResult> | null = null;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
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

  const readOnce = (): Promise<BatchCheckResult> => {
    if (current) return current;
    const promise = (async (): Promise<BatchCheckResult> => {
      try {
        const receipt = await readBatch(id, itemCount, transport);
        return receipt ? { receipt } : { receipt: null, mismatch: true };
      } catch (error) {
        return { receipt: null, error };
      } finally {
        current = null;
      }
    })();
    current = promise;
    return promise;
  };

  const run = async (): Promise<BatchTrackResult> => {
    const started = clock.now();
    let last: BatchReceipt | null = null;
    let step = 0;
    while (true) {
      if (stopped) return { receipt: last, reason: 'inactive' };
      const delay = delays[Math.min(step, delays.length - 1)];
      if (delay > 0) {
        const remaining = budgetMs - (clock.now() - started);
        if (remaining <= 0) return { receipt: last, reason: transport.active() ? 'budget' : 'inactive' };
        await sleep(Math.min(delay, remaining));
        if (stopped) return { receipt: last, reason: 'inactive' };
      }
      if (step > 0 && clock.now() - started >= budgetMs) {
        return { receipt: last, reason: transport.active() ? 'budget' : 'inactive' };
      }
      if (!transport.active()) return { receipt: last, reason: 'inactive' };
      const result = await readOnce();
      step += 1;
      if (stopped) return { receipt: last, reason: 'inactive' };
      if (result.receipt) {
        last = result.receipt;
        options.onReceipt?.(result.receipt);
        if (isTerminalStatus(result.receipt.status)) return { receipt: result.receipt, reason: 'terminal' };
      }
      if (clock.now() - started >= budgetMs) {
        return { receipt: last, reason: transport.active() ? 'budget' : 'inactive' };
      }
    }
  };

  const promise = run();
  return {
    id,
    promise,
    stop() {
      stopped = true;
      wake?.();
    },
    checkNow: () => readOnce(),
  };
}

export interface PreviewOutcome {
  /** 预检完成且没有失败或待核查条目 */
  proceed: boolean;
  reason: string;
  conflicts: BatchConflict[];
  /** 预检回执；null 表示预检结果未确认 */
  receipt: BatchReceipt | null;
}

/** 预检的放行判断：未完成、失败、待核查或有无法核对的条目都不进入执行 */
export function previewOutcome(receipt: BatchReceipt | null): PreviewOutcome {
  if (!receipt) return { proceed: false, reason: '预检结果未确认，未执行任何文件操作', conflicts: [], receipt };
  if (receipt.status !== 'completed') {
    const reason =
      receipt.status === 'failed'
        ? '预检未通过，节点未执行任何文件操作'
        : receipt.status === 'needsReview'
          ? '预检结果待核查，未执行任何文件操作'
          : '预检尚未完成，未执行任何文件操作';
    return { proceed: false, reason, conflicts: receipt.conflicts, receipt };
  }
  const bad = receipt.results.filter((result) => result.status === 'failed' || result.status === 'needsReview');
  if (bad.length > 0) {
    return { proceed: false, reason: `预检有 ${bad.length} 项无法核对，未执行任何文件操作`, conflicts: receipt.conflicts, receipt };
  }
  return { proceed: true, reason: '', conflicts: receipt.conflicts, receipt };
}

/** 执行请求：换新编号、同一动作与条目、不带 preview；收齐的决策原样回送 */
export function executionRequest(
  action: BatchAction,
  scopeVersion: string,
  items: BatchItem[],
  requestId: string,
  decisions: BatchDecision[],
): BatchRequest {
  return {
    requestId,
    scopeVersion,
    action,
    items,
    ...(decisions.length > 0 ? { decisions } : {}),
  };
}

/** 执行时节点新报告的同名冲突：未覆盖，界面据此提示核查而不是重新提交 */
export function lateConflicts(receipt: BatchReceipt | null): BatchConflict[] {
  return receipt?.conflicts ?? [];
}
