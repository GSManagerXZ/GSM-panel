/**
 * 实例文件批量操作与同名冲突的纯逻辑：请求校验、回执解析、冲突决策、逐项结果、
 * 选择模型、剪贴板与输出命名。不依赖 React 与浏览器接口，可直接做局部回归。
 *
 * 约定与面板后端一致（internal/instances/file_batch.go）：单批最多 64 项、索引从 0 开始、
 * 复制／移动／解压先预检再带决策执行、上传预检只核对冲突而执行只准备目录。
 *
 * 同目录依赖统一写成带 `.ts` 后缀的相对导入，`node --test` 才能直接按 ESM 加载本文件做回归。
 */
import { archiveFormatForName, joinPath, type ArchiveFormat, type FileEntry, type Receipt } from './model.ts';
import type { FileOperation } from './model.ts';

/** 单批条目上限（后端 maxFileBatch） */
export const MAX_BATCH_ITEMS = 64;
/** 冲突与决策上限（后端 maxFileConflicts） */
export const MAX_BATCH_DECISIONS = 128;
/** 仅用于草稿校验的占位编号，不会提交 */
export const DRAFT_REQUEST_ID = '00000000-0000-4000-8000-000000000000';

export type BatchAction = 'copy' | 'move' | 'delete' | 'archive' | 'extract' | 'upload';
export type ConflictAction = 'copy' | 'move' | 'extract';
export type DecisionAction = 'replace' | 'skip';
export type ItemStatus = 'completed' | 'skipped' | 'failed' | 'needsReview';
/** 逐项结果；回执没有给出该项结果时为 unknown，不当作成功也不当作失败 */
export type ItemOutcome = ItemStatus | 'unknown';
export type ItemKind = 'file' | 'directory';

export interface BatchItem {
  path: string;
  target?: string;
  kind?: ItemKind;
  format?: ArchiveFormat;
}
export interface BatchDecision {
  index: number;
  path: string;
  revision: string;
  action: DecisionAction;
}
export interface BatchConflict {
  index: number;
  path: string;
  revision: string;
  canReplace: boolean;
}
export interface BatchItemResult {
  index: number;
  status: ItemStatus;
  message?: string;
}
export interface BatchReceipt {
  id: string;
  status: Receipt['status'];
  message?: string;
  conflicts: BatchConflict[];
  results: BatchItemResult[];
}
export interface BatchRequest {
  requestId: string;
  scopeVersion: string;
  action: BatchAction;
  items: BatchItem[];
  preview?: true;
  decisions?: BatchDecision[];
  /** 同一轮上传批次的原编号；仅执行阶段携带，预检不带 */
  batchId?: string;
}

const RECEIPT_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'completed', 'failed', 'needsReview']);
const ITEM_STATUSES: ReadonlySet<string> = new Set(['completed', 'skipped', 'failed', 'needsReview']);
const CREATE_ARCHIVE_FORMATS: ReadonlySet<string> = new Set(['zip', '7z', 'tar', 'tar.gz']);
const EXTRACT_ONLY_FORMATS: ReadonlySet<string> = new Set(['tar.xz', 'tar.bz2', 'gz', 'rar']);

export function batchActionLabel(action: BatchAction): string {
  switch (action) {
    case 'copy':
      return '复制';
    case 'move':
      return '移动';
    case 'delete':
      return '删除';
    case 'archive':
      return '压缩';
    case 'extract':
      return '解压';
    case 'upload':
      return '上传';
  }
}

/** 列表响应里的批量能力：只有明确的 batchVersion=1 才开放批量与冲突处理 */
export function batchCapable(page: { batchVersion?: unknown }): boolean {
  return page.batchVersion === 1;
}

export function isTerminalStatus(status: Receipt['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'needsReview';
}

export function uuidV4(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/** 实例内相对路径：统一用 /，不接受绝对路径、上级、反斜杠、冒号与控制字符 */
export function relativePath(value: string, allowRoot = false): boolean {
  if (value === '') return allowRoot;
  if (value.length > 4096 || /[\\:\u0000-\u001f\u007f-\u009f]/.test(value)) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function revisionText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function itemIndex(value: unknown, count: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < count;
}

export function archiveFormatAllowed(action: 'archive' | 'extract', format: string): boolean {
  return CREATE_ARCHIVE_FORMATS.has(format) || (action === 'extract' && EXTRACT_ONLY_FORMATS.has(format));
}

/**
 * 提交前校验批量请求，规则与后端一致；返回中文原因或 null。
 * 先在前端拦下必然被拒绝的请求，避免产生没有意义的原操作编号。
 */
export function batchRequestError(request: BatchRequest): string | null {
  if (!uuidV4(request.requestId)) return '操作编号必须是 UUID v4';
  if (request.batchId !== undefined && !uuidV4(request.batchId)) return '批次编号必须是 UUID v4';
  if (request.preview && request.batchId !== undefined) return '预检不能携带批次编号';
  const { action, items } = request;
  const conflictAware = action === 'copy' || action === 'move' || action === 'extract';
  const upload = action === 'upload';
  if (!conflictAware && !upload && action !== 'delete' && action !== 'archive') return '不支持此批量文件操作';
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_ITEMS) {
    return `批量操作须包含 1 至 ${MAX_BATCH_ITEMS} 个条目`;
  }
  const decisions = request.decisions ?? [];
  if (request.preview && !conflictAware && !upload) return '只能预检复制、移动、解压或上传';
  if (decisions.length > 0 && (request.preview || !conflictAware || decisions.length > MAX_BATCH_DECISIONS)) {
    return '替换或跳过决策不能与预检一起提交，且只能用于复制、移动和解压';
  }
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const item of items) {
    if (!relativePath(item.path) || sources.has(item.path)) return '批量条目须使用不重复的实例内相对路径';
    sources.add(item.path);
    if (upload) {
      const filePreview = request.preview === true && item.kind === 'file';
      if (item.target !== undefined || item.format !== undefined || (item.kind !== 'directory' && !filePreview)) {
        return '上传预检须标明文件或目录；准备任务只接受目录';
      }
    } else if (action === 'delete') {
      if ((item.kind !== 'file' && item.kind !== 'directory') || item.target !== undefined || item.format !== undefined) {
        return '批量删除须明确每个条目的类型，且不能指定目标或格式';
      }
    } else {
      const target = item.target ?? '';
      if (
        item.kind !== undefined ||
        (targets.has(target) && action !== 'extract') ||
        !relativePath(target, action === 'extract') ||
        item.path === target ||
        target.startsWith(`${item.path}/`)
      ) {
        return '批量目标须为不重复的实例内相对路径，不能是源或其子路径';
      }
      targets.add(target);
      if (action === 'archive' || action === 'extract') {
        if (!item.format || !archiveFormatAllowed(action, item.format)) return '请选择节点支持的归档格式';
      } else if (item.format !== undefined) {
        return '移动和复制不能指定归档格式';
      }
    }
  }
  const seen = new Set<string>();
  for (const decision of decisions) {
    if (
      !itemIndex(decision.index, items.length) ||
      !relativePath(decision.path) ||
      !revisionText(decision.revision) ||
      (decision.action !== 'skip' && decision.action !== 'replace')
    ) {
      return '冲突决策须包含原条目索引、冲突相对路径、原版本和替换或跳过';
    }
    const key = `${decision.index}\u0000${decision.path}`;
    const target = items[decision.index].target ?? '';
    const belongs = decision.path === target || (action === 'extract' && (target === '' || decision.path.startsWith(`${target}/`)));
    if (seen.has(key) || !belongs) return '冲突决策重复，或不属于该条目的目标';
    seen.add(key);
  }
  return null;
}

/**
 * 解析批量回执：编号必须等于原请求编号，索引在批次范围内，冲突与结果不重复。
 * 不符合约定的回执返回 null，调用方按「结果未知、只查原编号」处理，不据此执行。
 */
export function parseBatchReceipt(value: unknown, expectedId: string, itemCount: number): BatchReceipt | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.id !== expectedId || typeof raw.status !== 'string' || !RECEIPT_STATUSES.has(raw.status)) return null;
  const conflicts: BatchConflict[] = [];
  const results: BatchItemResult[] = [];
  if (raw.conflicts !== undefined) {
    if (!Array.isArray(raw.conflicts) || raw.conflicts.length > MAX_BATCH_DECISIONS) return null;
    const seen = new Set<string>();
    for (const entry of raw.conflicts) {
      if (typeof entry !== 'object' || entry === null) return null;
      const conflict = entry as Record<string, unknown>;
      if (
        !itemIndex(conflict.index, itemCount) ||
        typeof conflict.path !== 'string' ||
        !relativePath(conflict.path) ||
        !revisionText(conflict.revision) ||
        typeof conflict.canReplace !== 'boolean'
      ) {
        return null;
      }
      const key = `${conflict.index}\u0000${conflict.path}`;
      if (seen.has(key)) return null;
      seen.add(key);
      conflicts.push({ index: conflict.index, path: conflict.path, revision: conflict.revision, canReplace: conflict.canReplace });
    }
  }
  if (raw.results !== undefined) {
    if (!Array.isArray(raw.results) || raw.results.length > itemCount) return null;
    const seen = new Set<number>();
    for (const entry of raw.results) {
      if (typeof entry !== 'object' || entry === null) return null;
      const result = entry as Record<string, unknown>;
      if (
        !itemIndex(result.index, itemCount) ||
        seen.has(result.index) ||
        typeof result.status !== 'string' ||
        !ITEM_STATUSES.has(result.status)
      ) {
        return null;
      }
      if (result.message !== undefined && typeof result.message !== 'string') return null;
      seen.add(result.index);
      results.push({
        index: result.index,
        status: result.status as ItemStatus,
        ...(result.message === undefined ? {} : { message: result.message }),
      });
    }
  }
  return {
    id: expectedId,
    status: raw.status as Receipt['status'],
    ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
    conflicts,
    results,
  };
}

export type ConflictChoices = Readonly<Record<string, DecisionAction>>;

export function conflictKey(conflict: Pick<BatchConflict, 'index' | 'path'>): string {
  return `${conflict.index}\u0000${conflict.path}`;
}

/**
 * 记录一次冲突决策。勾选「对本批剩余冲突执行相同操作」时，只填入本批已核实且尚未决定的冲突；
 * 替换只覆盖 canReplace 为真的冲突，不能替换的条目不会被替换。
 */
export function chooseConflict(
  conflicts: BatchConflict[],
  choices: ConflictChoices,
  target: BatchConflict,
  action: DecisionAction,
  applyRest: boolean,
): ConflictChoices {
  if (action === 'replace' && !target.canReplace) return choices;
  const next: Record<string, DecisionAction> = { ...choices, [conflictKey(target)]: action };
  if (applyRest) {
    for (const conflict of conflicts) {
      const key = conflictKey(conflict);
      if (key in next) continue;
      if (action === 'replace' && !conflict.canReplace) continue;
      next[key] = action;
    }
  }
  return next;
}

export function undecidedConflicts(conflicts: BatchConflict[], choices: ConflictChoices): BatchConflict[] {
  return conflicts.filter((conflict) => !(conflictKey(conflict) in choices));
}

/** 收齐决策后生成执行用的决策列表；仍有未决定或不可替换的冲突时返回 null */
export function buildDecisions(conflicts: BatchConflict[], choices: ConflictChoices): BatchDecision[] | null {
  const decisions: BatchDecision[] = [];
  for (const conflict of conflicts) {
    const action = choices[conflictKey(conflict)];
    if (action === undefined) return null;
    if (action === 'replace' && !conflict.canReplace) return null;
    decisions.push({ index: conflict.index, path: conflict.path, revision: conflict.revision, action });
  }
  return decisions;
}

export interface OutcomeRow {
  index: number;
  path: string;
  target: string;
  outcome: ItemOutcome;
  message: string;
}

/**
 * 逐项结果行。只有回执没有给出该项结果时才用 fallback 说明「未返回」；
 * 正常完成或跳过且后端省略说明时留空，不把正常结果写成未返回。
 */
export function outcomeRows(items: BatchItem[], receipt: BatchReceipt | null, fallback = '逐项结果未返回，请按原编号核对'): OutcomeRow[] {
  return items.map((item, index) => {
    const result = receipt?.results.find((entry) => entry.index === index);
    return {
      index,
      path: item.path,
      target: item.target ?? '',
      outcome: result ? result.status : 'unknown',
      message: result ? result.message ?? '' : fallback,
    };
  });
}

export function outcomeCounts(rows: OutcomeRow[]): Record<ItemOutcome, number> {
  const counts: Record<ItemOutcome, number> = { completed: 0, skipped: 0, failed: 0, needsReview: 0, unknown: 0 };
  for (const row of rows) counts[row.outcome] += 1;
  return counts;
}

export function outcomeMeta(outcome: ItemOutcome): { label: string; tone: 'green' | 'grey' | 'red' | 'amber' } {
  switch (outcome) {
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'skipped':
      return { label: '已跳过', tone: 'grey' };
    case 'failed':
      return { label: '未完成', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    case 'unknown':
      return { label: '结果未返回', tone: 'amber' };
  }
}

export function receiptMeta(status: Receipt['status']): { label: string; tone: 'green' | 'grey' | 'red' | 'amber' | 'blue' } {
  switch (status) {
    case 'completed':
      return { label: '已完成', tone: 'green' };
    case 'failed':
      return { label: '未全部完成', tone: 'red' };
    case 'needsReview':
      return { label: '待核查', tone: 'amber' };
    case 'pending':
      return { label: '待执行', tone: 'blue' };
    case 'running':
      return { label: '执行中', tone: 'blue' };
    default:
      return { label: status, tone: 'grey' };
  }
}

/** 执行结束后的摘要；结果未知时如实说明，不宣告完成 */
export function batchSummary(action: BatchAction, id: string, items: BatchItem[], receipt: BatchReceipt | null): string {
  const label = `批量${batchActionLabel(action)}`;
  if (!receipt) return `${label}（${id}）结果未确认；请按原编号核对，不要重复提交。`;
  if (!isTerminalStatus(receipt.status)) return `${label}（${id}）尚未确认完成（${receiptMeta(receipt.status).label}）；请按原编号核对，不要重复提交。`;
  const counts: Record<ItemStatus, number> = { completed: 0, skipped: 0, failed: 0, needsReview: 0 };
  for (const result of receipt.results) counts[result.status] += 1;
  const unknown = items.length - receipt.results.length;
  const parts = [
    `完成 ${counts.completed} 项`,
    `跳过 ${counts.skipped} 项`,
    `未完成 ${counts.failed} 项`,
    `待核查 ${counts.needsReview + Math.max(0, unknown)} 项`,
  ];
  return `${label}（${id}）已结束：${parts.join('，')}。`;
}

/* ---------- 剪贴板 ---------- */

export interface ClipboardItem {
  path: string;
  name: string;
  kind: ItemKind;
}
export interface ClipboardState {
  action: 'copy' | 'move';
  items: ClipboardItem[];
}

/**
 * 粘贴到指定目录的条目与被排除项：目标与源相同（同目录）或目标在源目录内部时不能提交，
 * 在前端直接排除并说明原因，避免整批预检因必然失败的条目被拦下。
 */
export function pastePlan(
  clipboard: ClipboardState,
  directory: string,
): { items: BatchItem[]; excluded: Array<{ path: string; reason: string }> } {
  const items: BatchItem[] = [];
  const excluded: Array<{ path: string; reason: string }> = [];
  const targets = new Set<string>();
  for (const item of clipboard.items) {
    const target = joinPath(directory, item.name);
    if (target === item.path) {
      excluded.push({ path: item.path, reason: '与源同目录，目标与源相同' });
    } else if (target.startsWith(`${item.path}/`)) {
      excluded.push({ path: item.path, reason: '目标位于源目录内部' });
    } else if (targets.has(target)) {
      excluded.push({ path: item.path, reason: '目标重复' });
    } else {
      targets.add(target);
      items.push({ path: item.path, target });
    }
  }
  return { items, excluded };
}

/** 剪切板只清除已确认成功移动的条目；跳过、失败、待核查与结果未返回的条目都保留 */
export function clipboardAfterMove(clipboard: ClipboardState, items: BatchItem[], receipt: BatchReceipt | null): ClipboardState {
  const moved = new Set<string>();
  items.forEach((item, index) => {
    if (receipt?.results.some((result) => result.index === index && result.status === 'completed')) moved.add(item.path);
  });
  if (moved.size === 0) return clipboard;
  const kept = clipboard.items.filter((item) => !moved.has(item.path));
  return kept.length === clipboard.items.length ? clipboard : { ...clipboard, items: kept };
}

/* ---------- 压缩与解压的输出命名 ---------- */

/** 压缩输出沿用单项格式：与原条目同目录的「名称.格式」 */
export function archiveTarget(directory: string, name: string, format: ArchiveFormat): string {
  return joinPath(directory, `${name}.${format}`);
}

/** 去掉一个已识别的压缩后缀，作为解压的默认子目录名 */
export function archiveBaseName(name: string): string {
  const lower = name.toLowerCase();
  for (const suffix of ['tar.bz2', 'tar.gz', 'tar.xz', 'zip', '7z', 'tar', 'gz', 'rar']) {
    if (lower.endsWith(`.${suffix}`)) return name.slice(0, -(suffix.length + 1));
  }
  return lower.endsWith('.tgz') ? name.slice(0, -4) : name;
}

/**
 * 输入留空时的解压目录名（相对当前目录）：每个压缩包各自一个以包名命名的子目录，
 * 本批内重名时顺延为「名称-2」等。当前目录已有同名目录时仍以它为默认目标，
 * 由节点预检核对包内同名条目；用户可在提交前逐项修改。
 */
export function defaultExtractTargets(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const base = archiveBaseName(name) || name;
    let candidate = base;
    for (let n = 2; used.has(candidate); n += 1) candidate = `${base}-${n}`;
    used.add(candidate);
    return candidate;
  });
}

/** 解压输入相对当前目录的路径解析；空白由调用方按压缩包名回退 */
function parseExtractRelative(input: string): { path: string } | { error: string } {
  const text = input.trim();
  if (text.startsWith('/')) return { error: '解压目标须为当前目录下的相对路径，不能以斜杠开头。' };
  if (text.length > 4096 || /[\\:\u0000-\u001f\u007f-\u009f]/.test(text)) {
    return { error: '解压目标不能包含反斜杠、冒号或控制字符。' };
  }
  const parts: string[] = [];
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return { error: '解压目标不能包含上级目录（..）。' };
    parts.push(part);
  }
  return { path: parts.join('/') };
}

/**
 * 把解压输入解析为实例相对目标路径（当前目录就是根时为 ''）：
 * - 只写 './' 或 '.'：解压到当前目录；
 * - 写目录名或相对路径：相对当前目录直接解到该目标，不再自动套一层包名目录；
 * - 空白：按压缩包名（autoName）在当前目录新建目录；
 * 目标只在这里拼接一次，不接受绝对路径、上级目录、反斜杠、冒号或控制字符。
 */
export function resolveExtractTarget(directory: string, input: string, autoName: string): { target: string } | { error: string } {
  const text = input.trim();
  let relative: string;
  if (text === '') {
    const auto = autoName.trim();
    if (auto === '' || auto.startsWith('/') || auto.includes('\\') || !relativePath(auto)) {
      return { error: '压缩包名无法生成合法目录名，请填写相对当前目录的解压目标。' };
    }
    relative = auto;
  } else {
    const parsed = parseExtractRelative(text);
    if ('error' in parsed) return parsed;
    relative = parsed.path;
  }
  const target = relative === '' ? directory : joinPath(directory, relative);
  if (!relativePath(target, true)) return { error: '解压目标超出实例目录或包含不支持的路径。' };
  return { target };
}

export function deleteItems(entries: FileEntry[], directory: string): BatchItem[] {
  return entries
    .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
    .map((entry) => ({ path: joinPath(directory, entry.name), kind: entry.kind as ItemKind }));
}

/**
 * 旧节点（没有 batchVersion）的单项载荷：批量条目逐项退回原单项操作，保持原有不覆盖语义。
 * 界面据此在旧节点上继续走原单项接口，不向旧节点提交 items。
 */
export function legacyOperations(
  action: Exclude<BatchAction, 'upload'>,
  items: BatchItem[],
): Array<Omit<FileOperation, 'requestId' | 'scopeVersion'>> {
  return items.map((item) => {
    if (action === 'delete') return { action, path: item.path, kind: item.kind };
    if (action === 'archive' || action === 'extract') return { action, path: item.path, target: item.target, format: item.format };
    return { action, path: item.path, target: item.target };
  });
}

export function archiveItems(entries: FileEntry[], directory: string, format: ArchiveFormat): BatchItem[] {
  return entries
    .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
    .map((entry) => ({ path: joinPath(directory, entry.name), target: archiveTarget(directory, entry.name, format), format }));
}

/**
 * 解压条目。inputs 是用户按当前目录填写的目标输入，只在这里统一解析并拼接一次：
 * './' 或 '.' 解到当前目录；目录名或相对路径直接解到该目标；只有留空才按包名自动建目录
 * （本批内重名时沿用 defaultExtractTargets 的「名称-2」顺延）。当前目录是实例根时提交 ''。
 */
export function extractItems(archives: FileEntry[], directory: string, targets: string[]): BatchItem[] {
  const autoNames = defaultExtractTargets(archives.map((entry) => entry.name));
  return archives.flatMap((entry, index) => {
    const format = entry.kind === 'file' ? archiveFormatForName(entry.name) : undefined;
    if (!format) return [];
    const resolved = resolveExtractTarget(
      directory,
      targets[index] ?? '',
      autoNames[index] ?? (archiveBaseName(entry.name) || entry.name),
    );
    if ('error' in resolved) throw new Error(resolved.error);
    return [{ path: joinPath(directory, entry.name), target: resolved.target, format }];
  });
}

/* ---------- 选择模型（当前目录内的条目名） ---------- */

export interface SelectionState {
  selected: string[];
  /** 最近一次选择的锚点；Shift 连续选择以它为起点 */
  anchor: string | null;
}
export interface ClickModifiers {
  /** Ctrl（macOS 为 Cmd）：追加或取消 */
  toggle: boolean;
  /** Shift：从锚点起连续选择 */
  range: boolean;
}

export const EMPTY_SELECTION: SelectionState = { selected: [], anchor: null };

/** 多选（两项及以上）时隐藏右侧单文件预览和单项操作按钮；回到一项或清空后恢复 */
export function multiSelectActive(capable: boolean, selectedCount: number): boolean {
  return capable && selectedCount > 1;
}

export function selectableEntry(entry: Pick<FileEntry, 'kind'>): boolean {
  return entry.kind === 'file' || entry.kind === 'directory';
}

export function rangeNames(order: string[], from: string, to: string): string[] {
  const start = order.indexOf(from);
  const end = order.indexOf(to);
  if (start < 0 || end < 0) return [to];
  return order.slice(Math.min(start, end), Math.max(start, end) + 1);
}

/**
 * 点击条目的选择结果（order 为当前排序／筛选后的可见顺序）：
 * - 普通点击：只选当前项并成为新锚点；
 * - Ctrl/Cmd+点击：追加或取消当前项；
 * - Shift+点击：按锚点到当前项的可见顺序连续选中；配合 Ctrl/Cmd 时并入已有选择；
 * - 没有锚点时按当前单项处理。
 */
export function clickSelection(
  state: SelectionState,
  clicked: string,
  modifiers: ClickModifiers,
  order: string[],
): SelectionState {
  if (!order.includes(clicked)) return state;
  if (modifiers.range) {
    const anchor = state.anchor !== null && order.includes(state.anchor) ? state.anchor : null;
    const names = anchor === null ? [clicked] : rangeNames(order, anchor, clicked);
    const selected = modifiers.toggle ? [...new Set([...state.selected, ...names])] : names;
    return { selected, anchor: anchor ?? clicked };
  }
  if (modifiers.toggle) {
    const selected = state.selected.includes(clicked)
      ? state.selected.filter((name) => name !== clicked)
      : [...state.selected, clicked];
    return { selected, anchor: clicked };
  }
  return { selected: [clicked], anchor: clicked };
}

/** 复选框与键盘空格：切换单项并更新锚点 */
export function toggleSelection(state: SelectionState, name: string): SelectionState {
  const selected = state.selected.includes(name)
    ? state.selected.filter((item) => item !== name)
    : [...state.selected, name];
  return { selected, anchor: name };
}

/** 全选或取消「当前显示」的条目；筛选隐藏的已选项保持不变 */
export function setAllVisible(state: SelectionState, order: string[], checked: boolean): SelectionState {
  if (checked) return { selected: [...new Set([...state.selected, ...order])], anchor: state.anchor };
  return { selected: state.selected.filter((name) => !order.includes(name)), anchor: null };
}

/** 目录刷新后剔除已不存在的条目；没有变化时返回原对象 */
export function pruneSelection(state: SelectionState, names: string[]): SelectionState {
  const kept = state.selected.filter((name) => names.includes(name));
  if (kept.length === state.selected.length) return state;
  return { selected: kept, anchor: state.anchor !== null && kept.includes(state.anchor) ? state.anchor : null };
}
