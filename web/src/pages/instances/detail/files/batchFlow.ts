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
export async function submitBatch(request: BatchRequest, transport: BatchTransport, options: BatchFlowOptions = {}): Promise<BatchReceipt | null> {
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
  if (!transport.active()) return receipt;
  return followBatch(request.requestId, request.items.length, transport, options, receipt);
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
