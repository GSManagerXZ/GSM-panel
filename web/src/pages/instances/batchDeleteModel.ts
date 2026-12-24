/**
 * 实例批量删除的纯逻辑：预览回执形状核对、冷静期倒计时、阻塞项拆分与
 * 批次回执的逐项状态汇总。不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 * 所有类型与 api/instances.ts 中 2A 的 OpenAPI 契约一一对应。
 */
import type {
  DeleteBatchPreview,
  DeleteBatchPreviewItem,
  DeleteBatchView,
} from '../../api/instances';

/** 预览回执的最小形状核对：畸形回执不上确认按钮，也不当可信令牌使用 */
export function validBatchDeletePreview(value: unknown): value is DeleteBatchPreview {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const preview = value as Partial<DeleteBatchPreview>;
  return (
    typeof preview.token === 'string' &&
    typeof preview.thorough === 'boolean' &&
    typeof preview.canConfirm === 'boolean' &&
    typeof preview.notBefore === 'string' &&
    typeof preview.expiresAt === 'string' &&
    typeof preview.readyCount === 'number' &&
    Number.isSafeInteger(preview.readyCount) &&
    typeof preview.blockedCount === 'number' &&
    Number.isSafeInteger(preview.blockedCount) &&
    Array.isArray(preview.items)
  );
}

export interface BatchDeleteCountdown {
  /** 冷静期结束：本地 3 秒与服务端 notBefore 两者取晚 */
  ready: boolean;
  remainingMs: number;
  remainingSeconds: number;
}

/**
 * 批量删除确认的冷静期：服务端 notBefore 与本地 3 秒取晚；
 * 切换彻底删除会重新预览并重新计时（armedAt 由调用方重置）。
 */
export function batchDeleteCountdown(input: {
  notBefore: string | undefined;
  armedAt: number;
  now: number;
  minMs?: number;
}): BatchDeleteCountdown {
  const minMs = input.minMs ?? 3_000;
  const localEarliest = input.armedAt + minMs;
  let serverEarliest = 0;
  const notBefore = (input.notBefore ?? '').trim();
  if (notBefore !== '') {
    const parsed = new Date(notBefore).getTime();
    if (!Number.isNaN(parsed)) {
      serverEarliest = parsed;
    }
  }
  const remainingMs = Math.max(0, Math.max(localEarliest, serverEarliest) - input.now);
  return {
    ready: remainingMs === 0,
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1000),
  };
}

/** 批次与逐项共用的状态枚举；后端精确值，needsReview 保持驼峰原样 */
export type BatchDeleteStatus = 'pending' | 'running' | 'completed' | 'failed' | 'needsReview';

const BATCH_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'completed',
  'failed',
  'needsReview',
]);

export function isBatchDeleteStatus(status: string | undefined): status is BatchDeleteStatus {
  // 不转小写：needsReview 是后端精确枚举，转小写后必查无此值。
  // 非字符串（畸形回执的数字状态等）直接不可信，绝不让 .trim() 在校验阶段抛错。
  return typeof status === 'string' && BATCH_STATUSES.has(status.trim());
}

/** 批次仍在推进：pending/running 继续轮询；needsReview 停止轮询等人工核查 */
export function batchDeleteInFlight(status: string | undefined): boolean {
  const raw = (status ?? '').trim();
  return raw === 'pending' || raw === 'running';
}

/** 批次回执形状核对：逐项必须覆盖本批全部目标且没有重复。
 * 状态与消息/文本字段按渲染实际读取的口径做最小类型校验：数字 item.status
 * 这类畸形嵌套会让 batchDeleteSummary 的 .trim() 抛错，必须整单拒绝、
 * 留在「读取批次失败」提示里继续手动查证，绝不带病进入渲染。 */
export function validBatchDeleteView(value: unknown, requestId: string, instanceIds: string[]): value is DeleteBatchView {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const batch = value as Partial<DeleteBatchView>;
  if (batch.id !== requestId || !isBatchDeleteStatus(batch.status) || !Array.isArray(batch.items)) {
    return false;
  }
  const ids = batch.items.map((item) => item?.instanceId);
  return (
    ids.length === instanceIds.length &&
    new Set(ids).size === ids.length &&
    instanceIds.every((id) => ids.includes(id)) &&
    batch.items.every((item) => {
      const message = item?.message;
      return (
        typeof item?.name === 'string' &&
        typeof item?.status === 'string' &&
        (message === undefined || typeof message === 'string')
      );
    })
  );
}

export interface BatchDeleteItemMeta {
  label: string;
  tone: 'grey' | 'blue' | 'green' | 'red' | 'amber';
}

/** 逐项状态 → 中文标签与语义色；未知值原样展示为灰色 */
export function batchDeleteItemStatusMeta(status: string | undefined): BatchDeleteItemMeta {
  switch ((status ?? '').trim()) {
    case 'pending':
      return { label: '等待', tone: 'grey' };
    case 'running':
      return { label: '进行中', tone: 'blue' };
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'failed':
      return { label: '失败', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    default: {
      const raw = (status ?? '').trim();
      return { label: raw === '' ? '未返回状态' : raw, tone: 'grey' };
    }
  }
}

export interface BatchDeleteSummary {
  status: BatchDeleteItemMeta;
  total: number;
  completed: number;
  failed: number;
  needsReview: number;
  /** 全部到达终态（完成/失败/待核查）：停止轮询 */
  settled: boolean;
}

/** 批次回执汇总：一次统计给出进度条与「部分失败」口径 */
export function batchDeleteSummary(batch: {
  status?: string;
  items: Array<{ status?: string }>;
}): BatchDeleteSummary {
  let completed = 0;
  let failed = 0;
  let needsReview = 0;
  for (const item of batch.items ?? []) {
    switch ((item.status ?? '').trim()) {
      case 'completed':
        completed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'needsReview':
        needsReview += 1;
        break;
      default:
        break;
    }
  }
  const total = (batch.items ?? []).length;
  const settled = completed + failed + needsReview >= total && total > 0;
  return {
    status: batchDeleteItemStatusMeta(batch.status),
    total,
    completed,
    failed,
    needsReview,
    settled,
  };
}

export interface BatchDeletePreviewSplit {
  ready: DeleteBatchPreviewItem[];
  blocked: DeleteBatchPreviewItem[];
}

/** 预览拆成可删与阻塞两组；阻塞项的 reason 必有，缺失时给通用口径 */
export function splitBatchDeletePreview(
  preview: Pick<DeleteBatchPreview, 'items'>,
): BatchDeletePreviewSplit {
  const ready: DeleteBatchPreviewItem[] = [];
  const blocked: DeleteBatchPreviewItem[] = [];
  for (const item of preview.items ?? []) {
    if (item.blocked === true) {
      blocked.push(item);
    } else {
      ready.push(item);
    }
  }
  return { ready, blocked };
}

/** 单条路径摘要：计划清理的列在「将删除」，保留的列在「将保留」并附原因 */
export function previewItemPathSummary(item: {
  paths?: Array<{ path: string; remove: boolean; reason?: string }>;
}): { remove: string[]; keep: Array<{ path: string; reason: string }> } {
  const remove: string[] = [];
  const keep: Array<{ path: string; reason: string }> = [];
  for (const path of item.paths ?? []) {
    if (typeof path?.path !== 'string' || path.path.trim() === '') {
      continue;
    }
    if (path.remove === true) {
      remove.push(path.path);
    } else {
      keep.push({ path: path.path, reason: typeof path.reason === 'string' ? path.reason : '' });
    }
  }
  return { remove, keep };
}

// ---------- 提交回执未知与明确拒绝的处置 ----------

/** 接口错误的最小形状；只读 status / retryable，不依赖具体实现 */
interface BatchDeleteErrorShape {
  status?: number;
  retryable?: boolean;
}

function errorStatusOf(error: unknown): BatchDeleteErrorShape {
  if (typeof error === 'object' && error !== null) {
    const raw = error as { status?: unknown; retryable?: unknown };
    return {
      status: typeof raw.status === 'number' ? raw.status : undefined,
      retryable: typeof raw.retryable === 'boolean' ? raw.retryable : undefined,
    };
  }
  return {};
}

/**
 * 批删提交失败后的处置：断线、超时或 5xx 属于「回执未知」——批次可能已受理，
 * 保留原编号进入可手动查证状态（'verify'）；4xx 是后端明确拒绝（确认无效、
 * 冷静期、实例漂移等都在落库前发生），确认未受理，清号并强制重预览（'reset'）。
 */
export function batchDeleteSubmitFailureAction(error: unknown): 'verify' | 'reset' {
  const { status, retryable } = errorStatusOf(error);
  if (status === undefined || status === 0 || status >= 500 || retryable === true) {
    return 'verify';
  }
  return 'reset';
}
