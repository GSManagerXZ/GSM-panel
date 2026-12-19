/**
 * 批量上传的纯逻辑：暂存条目与路径安全、父先子排序与分批、预检结果合并成计划、
 * 同名冲突按路径去重与跳过继承、决策解析成「保留／替换／跳过／排除」。
 *
 * 约定：path 是合入当前实例目录的目标相对路径；目录项也在预检里（按选中目录的真实层级），
 * 已有同名目录正常合并；跳过某个路径即跳过它和它的全部后代。
 */
import { MAX_BATCH_ITEMS, relativePath, type BatchItem, type BatchReceipt, type DecisionAction } from './batchModel.ts';
import { joinPath } from './model.ts';

export interface UploadFileEntry {
  kind: 'file';
  path: string;
  file: File;
}
export interface UploadDirectoryEntry {
  kind: 'directory';
  path: string;
}
export type UploadEntry = UploadFileEntry | UploadDirectoryEntry;
export interface RejectedUpload {
  name: string;
  reason: string;
}

/** 单次上传暂存的条目上限：超过后只提示，不再加入清单 */
export const MAX_STAGED_UPLOADS = 2000;
/** 一次上传合计的实际文件上限；目录项不计，超额时整批不收下，先压缩再上传 */
export const MAX_UPLOAD_FILES = 100;

export function uploadFileCount(entries: ReadonlyArray<Pick<UploadEntry, 'kind'>>): number {
  let count = 0;
  for (const entry of entries) if (entry.kind === 'file') count += 1;
  return count;
}

/** 超出实际文件上限时的提示：说明已选、本次与合计数量，并给出先压缩再上传的处理方式 */
export function uploadLimitMessage(current: number, incoming: number): string {
  const prefix =
    current > 0
      ? `一次上传合计最多 ${MAX_UPLOAD_FILES} 个实际文件：已选 ${current} 个，本次新增 ${incoming} 个（合计 ${current + incoming} 个）`
      : `一次上传合计最多 ${MAX_UPLOAD_FILES} 个实际文件：本次选择了 ${incoming} 个`;
  return `${prefix}。请先压缩再上传（可分成多个压缩包），或分成多次、每次不超过 ${MAX_UPLOAD_FILES} 个文件；本次选择未加入清单，未签票也未上传。`;
}

/** 入口读取到第 101 个实际文件即停止时的提示：不再继续计数，避免夸大成精确数量 */
export function uploadLimitExceededMessage(): string {
  return `一次上传合计最多 ${MAX_UPLOAD_FILES} 个实际文件：本次选择超过 ${MAX_UPLOAD_FILES} 个，已停止继续读取。请先压缩再上传（可分成多个压缩包），或分成多次、每次不超过 ${MAX_UPLOAD_FILES} 个文件；本次选择未加入清单，未签票也未上传。`;
}

/** 按路径段比较：祖先一定排在后代之前 */
export function compareUploadPaths(a: string, b: string): number {
  const left = a.split('/');
  const right = b.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return left.length - right.length;
}

export function orderUploadEntries(entries: UploadEntry[]): UploadEntry[] {
  return [...entries].sort((a, b) => compareUploadPaths(a.path, b.path));
}

export function chunkEntries<T>(items: T[], size = MAX_BATCH_ITEMS): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

export function isUnder(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

/**
 * 暂存或旧节点多文件序列所依据的上下文：实例、目录、世代、作用域与目录切换计数。
 * 任何一项变化都算上下文变化，在途的拖放读取与未发送的剩余文件随之作废。
 */
export interface UploadContext {
  instanceId: string;
  directory: string;
  generation: number;
  scope: string | undefined;
  navigation: number;
}

export function sameUploadContext(a: UploadContext, b: UploadContext): boolean {
  return (
    a.instanceId === b.instanceId &&
    a.directory === b.directory &&
    a.generation === b.generation &&
    a.scope === b.scope &&
    a.navigation === b.navigation
  );
}

function firstAncestorOrSelf(path: string, roots: ReadonlyMap<string, string>): { path: string; reason: string } | null {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const candidate = parts.slice(0, i).join('/');
    const reason = roots.get(candidate);
    if (reason !== undefined) return { path: candidate, reason };
  }
  return null;
}

/** 文件选择器或拖放得到的文件：保留 webkitRelativePath 提供的相对目录层级 */
export function entriesFromFiles(files: ArrayLike<File>, directory: string): { entries: UploadEntry[]; rejected: RejectedUpload[] } {
  const entries: UploadEntry[] = [];
  const rejected: RejectedUpload[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i] as (File & { webkitRelativePath?: string }) | undefined;
    if (!file) continue;
    const relative = file.webkitRelativePath ? file.webkitRelativePath : file.name;
    const path = joinPath(directory, relative);
    if (!relativePath(path)) {
      rejected.push({ name: relative, reason: '路径包含不支持的字符或上级目录' });
      continue;
    }
    entries.push({ kind: 'file', path, file });
  }
  return { entries, rejected };
}

/**
 * 合并到暂存区：路径不安全、上级路径已选为文件、与已选条目同名的条目不加入并说明原因；
 * 自动补齐文件的上级目录项（预检与建目录都需要它们）。先加入的条目优先。
 * 上限按「条目 + 需要补齐的上级目录」合计判断：放不下就整条不加入，不部分纳入当前分支。
 */
export interface StageUploadResult {
  entries: UploadEntry[];
  rejected: RejectedUpload[];
  duplicates: string[];
  /** 本次选择会使合计实际文件超过上限：整次选择不加入，entries 保持原样 */
  overLimit?: { current: number; incoming: number; limit: number };
}

export function stageUpload(
  current: UploadEntry[],
  incoming: UploadEntry[],
): StageUploadResult {
  const base = orderUploadEntries(current);
  const currentFiles = uploadFileCount(current);
  const rawIncomingFiles = uploadFileCount(incoming);
  // 入口原始选择本身超过上限：直接整批拒绝
  if (rawIncomingFiles > MAX_UPLOAD_FILES) {
    return {
      entries: base,
      rejected: [],
      duplicates: [],
      overLimit: { current: currentFiles, incoming: rawIncomingFiles, limit: MAX_UPLOAD_FILES },
    };
  }
  const byPath = new Map<string, UploadEntry>();
  const rejected: RejectedUpload[] = [];
  const duplicates: string[] = [];
  const add = (entry: UploadEntry) => {
    if (!relativePath(entry.path)) {
      rejected.push({ name: entry.path, reason: '路径包含不支持的字符或上级目录' });
      return;
    }
    const existing = byPath.get(entry.path);
    if (existing) {
      if (existing.kind !== entry.kind) {
        rejected.push({ name: entry.path, reason: `与已选的${existing.kind === 'directory' ? '目录' : '文件'}同名` });
      } else {
        duplicates.push(entry.path);
      }
      return;
    }
    const parts = entry.path.split('/');
    const missing: string[] = [];
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      const ancestor = byPath.get(parent);
      if (ancestor && ancestor.kind !== 'directory') {
        rejected.push({ name: entry.path, reason: `上级路径「${ancestor.path}」已选为文件` });
        return;
      }
      if (!ancestor) missing.push(parent);
    }
    if (byPath.size + 1 + missing.length > MAX_STAGED_UPLOADS) {
      rejected.push({ name: entry.path, reason: `单次最多暂存 ${MAX_STAGED_UPLOADS} 项（含上级目录），未加入` });
      return;
    }
    byPath.set(entry.path, entry);
    for (const parent of missing) byPath.set(parent, { kind: 'directory', path: parent });
  };
  for (const entry of orderUploadEntries(current)) add(entry);
  for (const entry of orderUploadEntries(incoming)) add(entry);
  const entries = orderUploadEntries([...byPath.values()]);
  const finalFiles = uploadFileCount(entries);
  // 追加批次按合并后的唯一有效实际文件数判断；超限时本次选择整体不加入，保留原清单
  if (finalFiles > MAX_UPLOAD_FILES) {
    return {
      entries: base,
      rejected: [],
      duplicates: [],
      overLimit: { current: currentFiles, incoming: finalFiles - currentFiles, limit: MAX_UPLOAD_FILES },
    };
  }
  return { entries, rejected, duplicates };
}

export function uploadPreviewItems(entries: UploadEntry[]): BatchItem[] {
  return entries.map((entry) => ({ path: entry.path, kind: entry.kind }));
}

export interface UploadPreviewChunk {
  items: BatchItem[];
  /** 按原编号查到的终态回执；null 表示该批预检未确认 */
  receipt: BatchReceipt | null;
  /** 该批预检的原操作编号；未生成编号时省略 */
  requestId?: string;
  error?: string;
}

export interface UploadConflictGroup {
  /** 节点核实的冲突相对路径（同名目标或挡住后代的祖先） */
  path: string;
  revision: string;
  /** 同组版本一致且全部允许替换时才可替换；否则只能跳过 */
  canReplace: boolean;
  /** 节点在冲突里报告的条目路径 */
  reported: string[];
}

export interface UploadPlan {
  entries: UploadEntry[];
  /** 被排除的路径 → 原因；其全部后代一并排除 */
  excludedRoots: Map<string, string>;
  groups: UploadConflictGroup[];
  /** 至少有一批预检完成并给出可信清单 */
  trusted: boolean;
}

/**
 * 合并各批预检：
 * - 整批未到 completed：该批条目全部排除（目录的后代即使落在后续批也全局排除），绝不提交；
 * - 逐项 failed/needsReview（如无法核对的链接或重解析点）：排除该条目及后代；
 * - 冲突按路径去重成组，祖先在前；已被排除分支覆盖的冲突不再需要决定。
 */
export function buildUploadPlan(entries: UploadEntry[], chunks: UploadPreviewChunk[]): UploadPlan {
  const excludedRoots = new Map<string, string>();
  const raw: Array<{ path: string; revision: string; canReplace: boolean; itemPath: string }> = [];
  let trusted = false;
  for (const chunk of chunks) {
    const receipt = chunk.receipt;
    if (!receipt || receipt.status !== 'completed') {
      const id = chunk.requestId === undefined ? '' : `，预检编号 ${chunk.requestId}`;
      const reason = chunk.error !== undefined ? `${chunk.error}${id}` : `${receipt ? `预检未完成（${receipt.status}）` : '预检结果未确认'}${id}`;
      for (const item of chunk.items) excludedRoots.set(item.path, reason);
      continue;
    }
    trusted = true;
    for (const result of receipt.results) {
      if (result.status !== 'failed' && result.status !== 'needsReview') continue;
      const item = chunk.items[result.index];
      if (item) excludedRoots.set(item.path, result.message ?? '节点无法核对此条目');
    }
    for (const conflict of receipt.conflicts) {
      const item = chunk.items[conflict.index];
      if (item) raw.push({ path: conflict.path, revision: conflict.revision, canReplace: conflict.canReplace, itemPath: item.path });
    }
  }
  const merged = new Map<string, { revisions: Set<string>; canReplace: boolean; reported: Set<string> }>();
  for (const conflict of raw) {
    const group = merged.get(conflict.path) ?? { revisions: new Set<string>(), canReplace: true, reported: new Set<string>() };
    group.revisions.add(conflict.revision);
    group.canReplace = group.canReplace && conflict.canReplace;
    group.reported.add(conflict.itemPath);
    merged.set(conflict.path, group);
  }
  const groups: UploadConflictGroup[] = [];
  for (const [path, group] of merged) {
    if (firstAncestorOrSelf(path, excludedRoots) !== null) continue;
    const revision = group.revisions.values().next().value ?? '';
    groups.push({
      path,
      revision,
      canReplace: group.canReplace && group.revisions.size === 1,
      reported: [...group.reported],
    });
  }
  groups.sort((a, b) => compareUploadPaths(a.path, b.path));
  return { entries, excludedRoots, groups, trusted };
}

/**
 * 冲突组路径 → 决策。用 Map 而不是普通对象：路径是用户提供的文件名，
 * `constructor`、`__proto__` 等合法名称不能被 Object.prototype 冒充为已决定。
 */
export type UploadChoice = ReadonlyMap<string, DecisionAction>;
export type UploadGroupStatus = 'undecided' | DecisionAction | 'inherited';

/** 冲突组的状态；被已跳过的祖先挡住的组为 inherited，不再逐个询问 */
export function uploadGroupStatus(plan: UploadPlan, choices: UploadChoice, group: UploadConflictGroup): UploadGroupStatus {
  const own = choices.get(group.path);
  if (own !== undefined) return own;
  const blocked = plan.groups.some((other) => other.path !== group.path && choices.get(other.path) === 'skip' && isUnder(group.path, other.path));
  return blocked ? 'inherited' : 'undecided';
}

export function undecidedUploadGroups(plan: UploadPlan, choices: UploadChoice): UploadConflictGroup[] {
  return plan.groups.filter((group) => uploadGroupStatus(plan, choices, group) === 'undecided');
}

/** 记录一次冲突组决策；勾选「对本批剩余冲突执行相同操作」时填入其余未决定且适用的组 */
export function chooseUploadGroup(
  plan: UploadPlan,
  choices: UploadChoice,
  group: UploadConflictGroup,
  action: DecisionAction,
  applyRest: boolean,
): UploadChoice {
  if (action === 'replace' && !group.canReplace) return choices;
  const next = new Map(choices);
  next.set(group.path, action);
  if (applyRest) {
    for (const other of plan.groups) {
      if (next.has(other.path)) continue;
      if (uploadGroupStatus(plan, next, other) !== 'undecided') continue;
      if (action === 'replace' && !other.canReplace) continue;
      next.set(other.path, action);
    }
  }
  return next;
}

export type UploadItemState = 'keep' | 'replace' | 'skip' | 'excluded';
export interface ResolvedUploadItem {
  entry: UploadEntry;
  state: UploadItemState;
  reason: string;
  /** 仅替换：预检取得的目标版本，签票时原样回送 */
  revision?: string;
}
export interface UploadResolution {
  items: ResolvedUploadItem[];
  skippedRoots: string[];
}

/**
 * 把决策解析到每个条目：
 * - 位于被排除分支：excluded；
 * - 位于被跳过分支（含自身）：skip；
 * - 自身路径的冲突组选了替换且可替换：replace（携带预检版本）；
 * - 其余：keep（签票不带版本，不覆盖）。
 * 仍有未决定的冲突组时返回 null。
 */
export function resolveUpload(plan: UploadPlan, choices: UploadChoice): UploadResolution | null {
  if (undecidedUploadGroups(plan, choices).length > 0) return null;
  const skipped = new Map<string, string>();
  const replace = new Map<string, string>();
  for (const group of plan.groups) {
    const action = choices.get(group.path);
    if (action === 'skip') skipped.set(group.path, `「${group.path}」已选择跳过`);
    if (action === 'replace' && group.canReplace) replace.set(group.path, group.revision);
  }
  const items: ResolvedUploadItem[] = plan.entries.map((entry) => {
    const excluded = firstAncestorOrSelf(entry.path, plan.excludedRoots);
    if (excluded) return { entry, state: 'excluded', reason: excluded.reason };
    const skip = firstAncestorOrSelf(entry.path, skipped);
    if (skip) return { entry, state: 'skip', reason: skip.reason };
    const revision = entry.kind === 'file' ? replace.get(entry.path) : undefined;
    if (revision !== undefined) return { entry, state: 'replace', reason: '替换同名文件', revision };
    return { entry, state: 'keep', reason: '' };
  });
  return { items, skippedRoots: [...skipped.keys()] };
}

/** 需要保留的目录（父先子），用于上传执行阶段先建目录 */
export function prepareDirectoryItems(resolution: UploadResolution): BatchItem[] {
  return resolution.items
    .filter((item) => item.entry.kind === 'directory' && (item.state === 'keep' || item.state === 'replace'))
    .map((item) => ({ path: item.entry.path, kind: 'directory' as const }));
}

export interface UploadFileJob {
  path: string;
  file: File;
  replace: boolean;
  revision?: string;
}

/** 需要签票传输的文件：保留与替换；跳过与排除的条目不签票、不发送 */
export function transferJobs(resolution: UploadResolution): UploadFileJob[] {
  return resolution.items.flatMap((item) => {
    if (item.entry.kind !== 'file' || (item.state !== 'keep' && item.state !== 'replace')) return [];
    return [
      {
        path: item.entry.path,
        file: item.entry.file,
        replace: item.state === 'replace',
        ...(item.revision === undefined ? {} : { revision: item.revision }),
      },
    ];
  });
}
