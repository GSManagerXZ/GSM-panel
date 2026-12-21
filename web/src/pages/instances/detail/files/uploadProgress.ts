/**
 * 上传进度的纯逻辑：核对节点原票据的 bytesTransferred / totalSize 与本地 File.size，
 * 计算单文件、整批按字节加权的进度和阶段文案。不依赖 React 与浏览器接口，便于可控时钟回归。
 *
 * 约定：进度只表示节点暂存写入量，不是浏览器发包量；只有节点可信 completed 且字节核对一致才算完成。
 */
import { formatFileSize } from './model.ts';

export type UploadState =
  | 'pending'
  | 'uploading'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'needsReview'
  | 'blocked'
  | 'excluded';

export type UploadItemStage =
  | 'pending'
  | 'issuing'
  | 'sending'
  | 'confirming'
  | 'completed'
  | 'failed'
  | 'needsReview'
  | 'skipped'
  | 'excluded'
  | 'blocked';

export type UploadBatchPhase = 'preflight' | 'deciding' | 'registering' | 'preparing' | 'transferring' | 'done';

export type UploadTone = 'green' | 'grey' | 'red' | 'amber' | 'blue';

export interface UploadProgressItem {
  path: string;
  kind: 'file' | 'directory';
  state: UploadState;
  message: string;
  /** 用户选择替换同名文件（签票时携带预检版本） */
  replace: boolean;
  ticketId?: string;
  /** 节点原票据最近一次可信的 bytesTransferred（十进制字符串） */
  bytes?: string;
  /** 细粒度阶段；缺省时按 state 展示 */
  stage?: UploadItemStage;
  /** 计划发送的本地文件字节数（十进制字符串）；目录、跳过、排除、明确未发送项不设置 */
  size?: string;
  /** 节点原票据返回的 totalSize（十进制字符串） */
  totalSize?: string;
  /** PUT 已结束（无论成功或失败）；结束后进入原票据终态核对 */
  putDone?: boolean;
  /** 已发起过正文发送 */
  attempted?: boolean;
  /** 明确未发送（未签票、签票被拒或作用域失效未发送），不计入批级分母 */
  notSent?: boolean;
  /** 字节计数或总量核对异常说明 */
  issue?: string;
  /** 签票确定的链路：代理缓冲时可提示等待节点接收 */
  route?: 'proxy' | 'direct';
}

export interface UploadBatch {
  id: string;
  directory: string;
  phase: UploadBatchPhase;
  items: UploadProgressItem[];
  /** 批次级阶段说明 */
  message?: string;
  ended?: 'finished' | 'cancelled' | 'interrupted' | 'blocked';
}

export interface UploadTicketState {
  status: 'ready' | 'running' | 'completed' | 'failed' | 'expired' | 'needsReview';
  bytesTransferred: string;
  totalSize?: string;
  message?: string;
}

/** 解析非负十进制字节数；无法确认时返回 null，不把坏值当 0 */
export function parseByteCount(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string' || !/^\d{1,40}$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function formatByteQuantity(value: bigint): string {
  return formatFileSize(value.toString());
}

export interface TicketAssessment {
  status: UploadTicketState['status'];
  terminal: boolean;
  bytes: bigint | null;
  total: bigint | null;
  size: bigint;
  zero: boolean;
  /** 计数矛盾或坏值说明；正常为 null */
  issue: string | null;
  /** 节点 completed 且字节与本地文件大小核对一致 */
  trustedCompleted: boolean;
}

/**
 * 核对一次原票据回执：分子取 bytesTransferred，分母取本地 File.size，有 totalSize 时交叉核对。
 * 任何矛盾都只说明问题，不伪造百分比，也不把 completed 直接当成功。
 */
export function assessTicketSample(
  sample: Pick<UploadTicketState, 'status' | 'bytesTransferred' | 'totalSize'>,
  expectedSize: bigint | string | number,
): TicketAssessment {
  const parsedSize = typeof expectedSize === 'bigint' ? expectedSize : parseByteCount(expectedSize);
  const size = parsedSize !== null && parsedSize >= 0n ? parsedSize : 0n;
  const bytes = parseByteCount(sample.bytesTransferred);
  const totalRaw = sample.totalSize;
  const total = totalRaw === undefined ? null : parseByteCount(totalRaw);
  let issue: string | null = null;
  if (bytes === null) {
    issue = `节点返回的已写入字节数无法识别（${String(sample.bytesTransferred)}）`;
  } else if (totalRaw !== undefined && total === null) {
    issue = `节点返回的总大小无法识别（${String(totalRaw)}）`;
  } else if (total !== null && total !== size) {
    issue = `节点报告的总大小 ${formatByteQuantity(total)} 与本地文件大小 ${formatByteQuantity(size)} 不一致`;
  } else if (bytes > size) {
    issue = `节点报告的已写入量 ${formatByteQuantity(bytes)} 超过本地文件大小 ${formatByteQuantity(size)}`;
  } else if (total !== null && bytes > total) {
    issue = '节点报告的已写入量超过节点报告的总大小';
  }
  // 面板 TransferStatus 在节点暂时无法核实时也会返回 needsReview，后续仍可能出现 completed；
  // 因此只有节点明确完成、失败或过期的回执才是终态，needsReview 继续按原票核对到预算结束。
  const terminal = sample.status === 'completed' || sample.status === 'failed' || sample.status === 'expired';
  let trustedCompleted = false;
  if (sample.status === 'completed') {
    if (issue === null && bytes !== null && bytes === size) {
      trustedCompleted = true;
    } else if (issue === null) {
      const written = bytes === null ? '未知' : formatByteQuantity(bytes);
      issue = `节点报告已完成，但已写入量 ${written} 与本地文件大小 ${formatByteQuantity(size)} 不一致`;
    }
  }
  return { status: sample.status, terminal, bytes, total, size, zero: size === 0n, issue, trustedCompleted };
}

export type ProgressMode = 'none' | 'pending' | 'determinate' | 'indeterminate' | 'issue' | 'complete' | 'failed';

export interface UploadItemProgress {
  mode: ProgressMode;
  percent: number | null;
  written: bigint;
  total: bigint | null;
  showBar: boolean;
  text: string;
}

function percentOf(written: bigint, total: bigint): number {
  if (total <= 0n) return 0;
  const capped = written > total ? total : written < 0n ? 0n : written;
  return Number((capped * 100n) / total);
}

/** 单个文件的节点暂存写入进度；零字节、坏值与计数矛盾都不计算百分比 */
export function describeItemProgress(item: UploadProgressItem): UploadItemProgress {
  if (item.kind !== 'file' || item.size === undefined) {
    return { mode: 'none', percent: null, written: 0n, total: null, showBar: false, text: '' };
  }
  const total = parseByteCount(item.size);
  if (total === null) {
    return { mode: 'issue', percent: null, written: 0n, total: null, showBar: false, text: '本地文件大小无法识别，不能计算进度' };
  }
  const written = item.bytes === undefined ? 0n : parseByteCount(item.bytes);
  if (written === null) {
    return { mode: 'issue', percent: null, written: 0n, total, showBar: true, text: '节点返回的已写入字节数无法识别，待核查' };
  }
  const stage = item.stage ?? item.state;
  const writtenText = `${formatByteQuantity(written)} / ${formatByteQuantity(total)}`;
  if (item.issue) {
    return { mode: 'issue', percent: null, written, total, showBar: true, text: `${item.issue}；已收到 ${writtenText}` };
  }
  if (item.state === 'skipped' || item.state === 'excluded' || item.state === 'blocked' || stage === 'blocked') {
    return { mode: 'none', percent: null, written, total, showBar: false, text: '' };
  }
  if (item.state === 'completed') {
    if (written === total) {
      return { mode: 'complete', percent: 100, written, total, showBar: true, text: `节点已确认完成：${writtenText}` };
    }
    return { mode: 'issue', percent: null, written, total, showBar: true, text: `节点报告完成，但已写入 ${writtenText} 与本地大小不一致，待核查` };
  }
  if (item.state === 'failed') {
    return { mode: 'failed', percent: percentOf(written, total), written, total, showBar: true, text: `未完成，节点已写入 ${writtenText}` };
  }
  if (item.state === 'needsReview') {
    return { mode: 'issue', percent: null, written, total, showBar: true, text: `待核查，节点已写入 ${writtenText}` };
  }
  if (stage === 'pending' || stage === 'issuing') {
    return {
      mode: 'pending',
      percent: null,
      written,
      total,
      showBar: false,
      text: stage === 'issuing' ? '正在申请上传票据' : total === 0n ? '零字节文件，等待发送' : '等待发送',
    };
  }
  if (total === 0n) {
    return {
      mode: 'indeterminate',
      percent: null,
      written,
      total,
      showBar: true,
      text: item.putDone || stage === 'confirming' ? '零字节文件，等待节点确认' : '零字节文件，正在发送',
    };
  }
  const percent = percentOf(written, total);
  if (written >= total) {
    return { mode: 'determinate', percent: 100, written, total, showBar: true, text: `字节已齐（${writtenText}），等待节点确认` };
  }
  if (stage === 'confirming') {
    return { mode: 'determinate', percent, written, total, showBar: true, text: `已发送（${writtenText}），等待节点确认` };
  }
  if (item.route === 'proxy' && written === 0n) {
    return { mode: 'determinate', percent: 0, written, total, showBar: true, text: `已交给面板代理，等待节点接收（${writtenText}）` };
  }
  return { mode: 'determinate', percent, written, total, showBar: true, text: `节点暂存已写入 ${writtenText}` };
}

export interface UploadBatchProgress {
  mode: 'none' | 'determinate' | 'indeterminate' | 'issue';
  percent: number | null;
  written: bigint;
  total: bigint;
  /** 计入字节分母的文件数：计划发送或已尝试发送；不含目录、跳过、排除、明确未发送 */
  totalFiles: number;
  /** 节点可信 completed 且核对一致的文件数 */
  confirmedFiles: number;
  pendingFiles: number;
  failedFiles: number;
  reviewFiles: number;
  zeroByteFiles: number;
  skipped: number;
  excluded: number;
  blocked: number;
  directories: number;
  issue: boolean;
}

/**
 * 整批进度按实际字节加权求和，不平均各项百分比：
 * 分母只含计划/已尝试发送的文件 File.size，分子只含节点原票据报告的 bytesTransferred。
 */
export function uploadBatchProgress(items: UploadProgressItem[]): UploadBatchProgress {
  let written = 0n;
  let total = 0n;
  let totalFiles = 0;
  let confirmedFiles = 0;
  let pendingFiles = 0;
  let failedFiles = 0;
  let reviewFiles = 0;
  let zeroByteFiles = 0;
  let skipped = 0;
  let excluded = 0;
  let blocked = 0;
  let directories = 0;
  let issue = false;
  for (const item of items) {
    if (item.kind === 'directory') {
      directories += 1;
      if (item.state === 'blocked') blocked += 1;
      continue;
    }
    if (item.state === 'skipped') {
      skipped += 1;
      continue;
    }
    if (item.state === 'excluded') {
      excluded += 1;
      continue;
    }
    const included = item.size !== undefined && item.notSent !== true && item.state !== 'blocked';
    if (!included) {
      if (item.state === 'blocked') blocked += 1;
      continue;
    }
    totalFiles += 1;
    const size = parseByteCount(item.size);
    if (size === null) {
      issue = true;
    } else {
      total += size;
      if (size === 0n) zeroByteFiles += 1;
    }
    if (item.issue) issue = true;
    if (item.bytes !== undefined) {
      const bytes = parseByteCount(item.bytes);
      if (bytes === null) {
        issue = true;
      } else {
        written += bytes;
        if (size !== null && bytes > size) issue = true;
      }
    }
    if (item.state === 'completed') confirmedFiles += 1;
    else if (item.state === 'failed') failedFiles += 1;
    else if (item.state === 'needsReview') reviewFiles += 1;
    else pendingFiles += 1;
  }
  if (totalFiles === 0) {
    return { mode: 'none', percent: null, written, total, totalFiles, confirmedFiles, pendingFiles, failedFiles, reviewFiles, zeroByteFiles, skipped, excluded, blocked, directories, issue };
  }
  if (issue) {
    return { mode: 'issue', percent: null, written, total, totalFiles, confirmedFiles, pendingFiles, failedFiles, reviewFiles, zeroByteFiles, skipped, excluded, blocked, directories, issue };
  }
  if (total === 0n) {
    return { mode: 'indeterminate', percent: null, written, total, totalFiles, confirmedFiles, pendingFiles, failedFiles, reviewFiles, zeroByteFiles, skipped, excluded, blocked, directories, issue };
  }
  return { mode: 'determinate', percent: percentOf(written, total), written, total, totalFiles, confirmedFiles, pendingFiles, failedFiles, reviewFiles, zeroByteFiles, skipped, excluded, blocked, directories, issue };
}

export function uploadStateMeta(state: UploadState): { label: string; tone: UploadTone } {
  switch (state) {
    case 'pending':
      return { label: '等待中', tone: 'grey' };
    case 'uploading':
      return { label: '上传中', tone: 'blue' };
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'skipped':
      return { label: '已跳过', tone: 'grey' };
    case 'failed':
      return { label: '未完成', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    case 'blocked':
      return { label: '未执行', tone: 'amber' };
    case 'excluded':
      return { label: '未上传', tone: 'grey' };
  }
}

/** 条目展示用的细粒度标签：区分申请票据、发送中、等待节点确认等阶段 */
export function uploadItemMeta(item: Pick<UploadProgressItem, 'state' | 'stage'>): { label: string; tone: UploadTone } {
  const stage = item.stage ?? item.state;
  switch (stage) {
    case 'pending':
      return { label: '等待中', tone: 'grey' };
    case 'issuing':
      return { label: '申请票据', tone: 'blue' };
    case 'sending':
      return { label: '发送中', tone: 'blue' };
    case 'confirming':
      return { label: '等待节点确认', tone: 'blue' };
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'failed':
      return { label: '未完成', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    case 'skipped':
      return { label: '已跳过', tone: 'grey' };
    case 'excluded':
      return { label: '未上传', tone: 'grey' };
    case 'blocked':
      return { label: '未执行', tone: 'amber' };
    default:
      return uploadStateMeta(item.state);
  }
}

export function uploadCounts(items: UploadProgressItem[]): Record<UploadState, number> {
  const counts: Record<UploadState, number> = {
    pending: 0,
    uploading: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    needsReview: 0,
    blocked: 0,
    excluded: 0,
  };
  for (const item of items) counts[item.state] += 1;
  return counts;
}

export function uploadBatchPhaseMeta(batch: UploadBatch): { label: string; tone: UploadTone; active: boolean; detail: string } {
  const progress = uploadBatchProgress(batch.items);
  switch (batch.phase) {
    case 'preflight':
      return { label: '预检中', tone: 'blue', active: true, detail: batch.message ?? '正在核对同名冲突与可上传内容' };
    case 'deciding':
      return { label: '等待冲突决定', tone: 'amber', active: true, detail: batch.message ?? '请逐项决定同名冲突；未发送任何文件' };
    case 'registering':
      return { label: '登记上传批次', tone: 'blue', active: true, detail: batch.message ?? '正在向面板登记本批上传' };
    case 'preparing':
      return { label: '准备目录', tone: 'blue', active: true, detail: batch.message ?? '正在按原层级创建目录并核对结果' };
    case 'transferring': {
      const activeFiles = batch.items.filter((item) => item.kind === 'file' && item.state === 'uploading');
      const sending = activeFiles.some((item) => (item.stage ?? 'sending') === 'sending');
      const allConfirmed = progress.totalFiles > 0 && progress.confirmedFiles === progress.totalFiles;
      const detail =
        progress.mode === 'issue'
          ? '节点字节计数待核查'
          : allConfirmed
            ? '文件已确认，正在收尾批次'
            : activeFiles.length > 0 && !sending
              ? '等待节点确认'
              : progress.totalFiles === 0
                ? '没有需要发送的文件'
                : '节点暂存写入中';
      return { label: '传输中', tone: progress.mode === 'issue' ? 'amber' : 'blue', active: true, detail };
    }
    case 'done': {
      const tone: UploadTone =
        batch.ended === 'cancelled' || batch.ended === 'interrupted' || batch.ended === 'blocked'
          ? 'amber'
          : progress.failedFiles > 0
            ? 'red'
            : progress.reviewFiles > 0 || progress.blocked > 0 || progress.issue
              ? 'amber'
              : 'green';
      return { label: '已结束', tone, active: false, detail: batch.message ?? '' };
    }
  }
}

function countsText(progress: UploadBatchProgress): string {
  const parts = [`已确认 ${progress.confirmedFiles} / ${progress.totalFiles} 个文件`];
  if (progress.failedFiles > 0) parts.push(`未完成 ${progress.failedFiles} 个文件`);
  if (progress.reviewFiles > 0) parts.push(`待核查 ${progress.reviewFiles} 个文件`);
  if (progress.skipped > 0) parts.push(`跳过 ${progress.skipped} 项`);
  if (progress.excluded > 0) parts.push(`未上传 ${progress.excluded} 项`);
  if (progress.blocked > 0) parts.push(`未执行 ${progress.blocked} 项`);
  return parts.join('，');
}

/** 进度条与摘要共用的可访问说明文本 */
export function uploadBatchProgressText(batch: UploadBatch): string {
  const progress = uploadBatchProgress(batch.items);
  const phase = uploadBatchPhaseMeta(batch);
  if (batch.phase !== 'transferring' && batch.phase !== 'done') {
    return `${phase.label}：${phase.detail}`;
  }
  if (progress.totalFiles === 0) {
    return `${phase.label}：${phase.detail}；${countsText(progress)}`;
  }
  if (progress.mode === 'issue') {
    return `节点暂存字节计数待核查：已收到 ${formatByteQuantity(progress.written)}，计划发送 ${formatByteQuantity(progress.total)}；${countsText(progress)}`;
  }
  if (progress.mode === 'indeterminate') {
    return `节点暂存写入：零字节文件或暂无可计算字节，共 ${progress.totalFiles} 个文件；${countsText(progress)}`;
  }
  return `节点暂存已写入 ${formatByteQuantity(progress.written)} / ${formatByteQuantity(progress.total)}（${progress.percent}%）；${countsText(progress)}`;
}

export function uploadBatchSummary(batch: UploadBatch): string {
  const counts = uploadCounts(batch.items);
  const progress = uploadBatchProgress(batch.items);
  if (batch.phase !== 'done') {
    const phase = uploadBatchPhaseMeta(batch);
    const done = counts.completed + counts.failed + counts.needsReview + counts.skipped + counts.blocked + counts.excluded;
    if (batch.phase === 'transferring') {
      return `上传进行中（${phase.detail}）：${uploadBatchProgressText(batch)}；已处理 ${done} / ${batch.items.length} 项`;
    }
    return `上传进行中（${phase.label}）：${phase.detail}；已处理 ${done} / ${batch.items.length} 项`;
  }
  const ended = batch.message ? `（${batch.message}）` : '';
  const bytes = progress.totalFiles > 0 && progress.mode === 'determinate'
    ? `；节点确认写入 ${formatByteQuantity(progress.written)} / ${formatByteQuantity(progress.total)}`
    : progress.mode === 'issue'
      ? '；字节计数待核查'
      : '';
  return `上传结束${ended}：完成 ${counts.completed} 项，跳过 ${counts.skipped} 项，未完成 ${counts.failed} 项，待核查 ${counts.needsReview} 项，未执行 ${counts.blocked + counts.excluded} 项${bytes}`;
}

/** 状态条按钮的短标题：阶段 + 关键进度，便于收起后恢复查看 */
export function uploadBatchHeadline(batch: UploadBatch): string {
  const phase = uploadBatchPhaseMeta(batch);
  const progress = uploadBatchProgress(batch.items);
  if (batch.phase === 'transferring') {
    if (progress.mode === 'determinate') {
      return `上传中 ${progress.percent}% · 节点暂存写入 ${formatByteQuantity(progress.written)} / ${formatByteQuantity(progress.total)}`;
    }
    if (progress.mode === 'issue') return `上传中 · 字节计数待核查（${phase.detail}）`;
    return `上传中 · ${phase.detail}`;
  }
  if (batch.phase === 'done') {
    const counts = uploadCounts(batch.items);
    if (batch.ended === 'cancelled') return '上传已取消：未发送文件';
    if (batch.ended === 'interrupted') return '上传已停止更新：请按原票据核对';
    return `上传结束：完成 ${counts.completed} 项，未完成 ${counts.failed} 项，待核查 ${counts.needsReview} 项`;
  }
  return `上传中 · ${phase.label}`;
}
