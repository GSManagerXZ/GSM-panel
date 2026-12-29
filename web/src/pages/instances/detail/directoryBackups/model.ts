/**
 * 通用目录备份的纯逻辑：入口判定、方式过滤、额度、提交与回执归并。
 * 不依赖 React 或请求层，便于用 Node 直接覆盖；不把 Minecraft 的热备方式带到通用目录备份。
 */
import type {
  DirectoryBackupCreateInput,
  DirectoryBackupEntry,
  DirectoryBackupOperation,
  DirectoryBackupOptions,
} from '../../../../api/instanceBackups';
import { backupOptions, type BackupMode } from '../saves/model.ts';

export type DirectoryBackupMode = 'stopped' | 'stopAndResume';
export type BackupTagTone = 'blue' | 'green' | 'red' | 'grey' | 'amber' | 'cyan';

export interface DirectoryBackupCreateGate {
  mode: string;
  loading: boolean;
  active: boolean;
  pending: boolean;
}

const OPERATION_STATUS: Record<string, { label: string; tone: BackupTagTone }> = {
  queued: { label: '排队中', tone: 'blue' },
  running: { label: '进行中', tone: 'blue' },
  succeeded: { label: '已完成', tone: 'green' },
  failed: { label: '失败', tone: 'red' },
  canceled: { label: '已取消', tone: 'grey' },
  needsReview: { label: '待核查', tone: 'amber' },
};

const BACKUP_STATE: Record<string, { label: string; tone: BackupTagTone }> = {
  ready: { label: '可用', tone: 'green' },
  retiring: { label: '待回收', tone: 'amber' },
  missing: { label: '缺失', tone: 'red' },
  corrupt: { label: '异常', tone: 'red' },
  unavailable: { label: '不可用', tone: 'grey' },
};

const BACKUP_SOURCE: Record<string, { label: string; tone: BackupTagTone }> = {
  manual: { label: '手动备份', tone: 'blue' },
  scheduled: { label: '定时备份', tone: 'cyan' },
};

/**
 * 只有实际绑定目录备份定义，或解绑后仍有历史目录备份时，才在实例详情显示通用入口。
 * 改绑 Minecraft 后若仍有历史目录备份，通用入口继续保留以便查看目录历史；MC 仍用原「存档管理」，
 * 通用窗口的列表只展示 edition=directories，避免重复展示 MC 备份库。
 */
export function directoryBackupEntryVisible(
  instance:
    | {
        minecraftSaveEdition?: string;
        backupKind?: string;
        hasDirectoryBackups?: boolean;
      }
    | undefined,
): boolean {
  if (instance === undefined) {
    return false;
  }
  return instance.backupKind === 'directories' || instance.hasDirectoryBackups === true;
}

/** 只暴露两个不含热备的目录备份方式；allowedModes 未返回时不自行推断可用。 */
export function directoryBackupModes(
  options: DirectoryBackupOptions | undefined,
): Array<{ value: DirectoryBackupMode; label: string }> {
  if (!options || !Array.isArray(options.allowedModes)) {
    return [];
  }
  return backupOptions(undefined, options.allowedModes)
    .filter((item) => item.value === 'stopped' || item.value === 'stopAndResume')
    .map((item) => ({ value: item.value as DirectoryBackupMode, label: item.label }));
}

export function directoryBackupQuotaFull(options: DirectoryBackupOptions | undefined): boolean {
  const used = options?.used;
  const limit = options?.limit;
  return (
    typeof used === 'number' &&
    Number.isSafeInteger(used) &&
    used >= 0 &&
    typeof limit === 'number' &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    used >= limit
  );
}

export function directoryBackupQuotaPercent(options: DirectoryBackupOptions | undefined): number | undefined {
  const used = options?.used;
  const limit = options?.limit;
  if (
    typeof used !== 'number' ||
    !Number.isSafeInteger(used) ||
    used < 0 ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  ) {
    return undefined;
  }
  return Math.min(100, Math.round((used / limit) * 100));
}

export function directoryBackupQuotaText(options: DirectoryBackupOptions | undefined): string {
  const used = options?.used;
  const limit = options?.limit;
  const hasUsed = typeof used === 'number' && Number.isSafeInteger(used) && used >= 0;
  const hasLimit = typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0;
  if (hasUsed && hasLimit) {
    return `${used} / ${limit}`;
  }
  return hasUsed ? `已用 ${used}` : '未返回';
}

/** 返回创建按钮的阻断原因；undefined 才允许提交。 */
export function directoryBackupCreateBlocker(
  options: DirectoryBackupOptions | undefined,
  gate: DirectoryBackupCreateGate,
): string | undefined {
  if (gate.loading) {
    return '正在读取最新备份选项，请稍候。';
  }
  if (!options) {
    return '未读取到备份选项，请刷新后重试。';
  }
  if (options.kind !== 'directories') {
    return options.reason?.trim() || '当前实例未提供目录备份定义，不能在此创建备份。';
  }
  if (options.supported !== true) {
    return options.reason?.trim() || '当前节点暂不支持目录备份，或预设未声明可备份目录。';
  }
  const modes = directoryBackupModes(options);
  if (modes.length === 0) {
    return '后端没有返回可用的备份方式，请刷新后重试。';
  }
  if (!modes.some((item) => item.value === gate.mode)) {
    return '请选择当前允许的备份方式。';
  }
  const directories = Array.isArray(options.backupDirectories)
    ? options.backupDirectories.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  if (directories.length === 0) {
    return '当前预设没有可备份的目录，请检查预设定义或实例绑定。';
  }
  if (
    typeof options.presetId !== 'string' ||
    options.presetId.trim() === '' ||
    typeof options.presetRevision !== 'number' ||
    !Number.isSafeInteger(options.presetRevision) ||
    options.presetRevision < 1 ||
    typeof options.scopeVersion !== 'string' ||
    options.scopeVersion.trim() === ''
  ) {
    return '未取得预设修订或授权代次，请刷新后重试。';
  }
  if (gate.pending) {
    return '有提交结果尚未确认的原请求，请先按原请求号查询或重试原请求。';
  }
  if (gate.active) {
    return '有备份操作正在进行，请等待完成或先取消原操作。';
  }
  if (directoryBackupQuotaFull(options)) {
    return '手动备份已达当前上限，请先删除旧备份后再试。';
  }
  return undefined;
}

export function buildDirectoryBackupCreateInput(
  options: DirectoryBackupOptions | undefined,
  mode: string,
  requestId: string,
  name: string,
  note: string,
): DirectoryBackupCreateInput | undefined {
  if (
    !options ||
    options.kind !== 'directories' ||
    options.supported !== true ||
    typeof options.presetId !== 'string' ||
    options.presetId.trim() === '' ||
    typeof options.presetRevision !== 'number' ||
    !Number.isSafeInteger(options.presetRevision) ||
    options.presetRevision < 1 ||
    typeof options.scopeVersion !== 'string' ||
    options.scopeVersion.trim() === '' ||
    requestId.trim() === '' ||
    (mode !== 'stopped' && mode !== 'stopAndResume') ||
    !directoryBackupModes(options).some((item) => item.value === mode)
  ) {
    return undefined;
  }
  const trimmedName = name.trim();
  const trimmedNote = note.trim();
  return {
    requestId,
    presetId: options.presetId.trim(),
    presetRevision: options.presetRevision,
    scopeVersion: options.scopeVersion.trim(),
    mode,
    ...(trimmedName === '' ? {} : { name: trimmedName }),
    ...(trimmedNote === '' ? {} : { note: trimmedNote }),
  };
}

export function isBackupOperationActive(status: string): boolean {
  return status === 'queued' || status === 'running';
}

export function readBackupOperation(value: unknown): DirectoryBackupOperation | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.trim() === '') {
    return undefined;
  }
  if (typeof record.status !== 'string' || record.status.trim() === '') {
    return undefined;
  }
  return record as unknown as DirectoryBackupOperation;
}

/** 去重合并：新条目放前面，已在列表中的编号原位更新，避免轮询把顺序打乱。 */
export function mergeBackupOperations(
  current: readonly DirectoryBackupOperation[],
  incoming: readonly DirectoryBackupOperation[],
): DirectoryBackupOperation[] {
  const uniqueIncoming: DirectoryBackupOperation[] = [];
  const seenIncoming = new Set<string>();
  for (const item of incoming) {
    const op = readBackupOperation(item);
    if (!op || seenIncoming.has(op.id!)) {
      continue;
    }
    seenIncoming.add(op.id!);
    uniqueIncoming.push(op);
  }
  if (uniqueIncoming.length === 0) {
    return [...current];
  }
  const byId = new Map(uniqueIncoming.map((item) => [item.id!, item]));
  const retainedIds = new Set<string>();
  const next = current.map((item) => {
    const replacement = byId.get(item.id ?? '');
    if (!replacement) {
      return item;
    }
    retainedIds.add(item.id ?? '');
    return replacement;
  });
  const added = uniqueIncoming.filter((item) => !retainedIds.has(item.id!));
  return [...added, ...next];
}

export function operationStatusMeta(status: string): { label: string; tone: BackupTagTone } {
  return OPERATION_STATUS[status] ?? { label: status.trim() === '' ? '状态未返回' : status, tone: 'grey' };
}

export function backupStateMeta(state: string): { label: string; tone: BackupTagTone } {
  return BACKUP_STATE[state] ?? { label: state.trim() === '' ? '状态未返回' : state, tone: 'grey' };
}

export function backupSourceMeta(source: string): { label: string; tone: BackupTagTone } {
  return BACKUP_SOURCE[source] ?? { label: source.trim() === '' ? '来源未返回' : source, tone: 'grey' };
}

export function backupModeLabel(mode: BackupMode | string): string {
  if (mode === 'stopped') return '仅在已停服时备份';
  if (mode === 'stopAndResume') return '正常停服后备份并自动恢复运行';
  if (mode === 'javaBestEffort') return '运行中热备（可能不一致）';
  return mode;
}

export function formatBackupSize(bytes: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '大小未返回';
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(2)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatBackupTime(value: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    return '时间未返回';
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return value;
  }
  return new Date(parsed).toLocaleString();
}

export function readableBackupEntries(list: readonly DirectoryBackupEntry[] | undefined): DirectoryBackupEntry[] {
  return (list ?? []).filter(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof item.id === 'string' &&
      item.id.trim() !== '' &&
      item.edition === 'directories',
  );
}
