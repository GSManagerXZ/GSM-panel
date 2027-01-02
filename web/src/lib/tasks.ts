/**
 * 异步任务的展示与通知分类规则：状态词、进度值、任务类型中文名、列表合并及 Notification 通知判定。
 * 只翻译契约里写明的状态；其余原样展示并保持中性色，不猜语义。
 */
import type { SteamProgress } from '../api/gameDeployments';
import type { TaskScope, TaskStatus, TaskSummary } from '../api/tasks';

export type TaskStreamEvent =
  | { type: 'snapshot'; items: TaskSummary[]; nextBefore?: number }
  | { type: 'task'; task: TaskSummary; retainedFromId?: number }
  | { type: 'removed'; taskId: number }
  | { type: 'error'; code: string; message: string };

export const TASKS_STREAM_SUBPROTOCOL = 'gsm-tasks-v1';

/** 任务占用解除后通知当前挂载的领域页面重新读取；只触发读取，不重放任何业务操作 */
export const TASKS_RELEASED_EVENT = 'gsm:tasks-released';

/** 构造同源 WebSocket 地址；HTTP -> ws，HTTPS -> wss，保持同主机与端口 */
export function tasksStreamUrl(scope: TaskScope, pageHref: string): string {
  const url = new URL('/api/v1/tasks/stream', pageHref);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('scope', scope);
  return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTaskSummary(raw: unknown): TaskSummary | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.id !== 'number' ||
    !Number.isSafeInteger(raw.id) ||
    typeof raw.ownerId !== 'number' ||
    typeof raw.type !== 'string' ||
    typeof raw.title !== 'string' ||
    typeof raw.status !== 'string' ||
    typeof raw.progress !== 'number' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    ownerId: raw.ownerId,
    username: typeof raw.username === 'string' ? raw.username : '',
    type: raw.type,
    title: raw.title,
    status: raw.status as TaskStatus,
    progress: raw.progress,
    message: typeof raw.message === 'string' ? raw.message : '',
    error: typeof raw.error === 'string' ? raw.error : '',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : undefined,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : undefined,
    ...(typeof raw.releaseSupported === 'boolean' ? { releaseSupported: raw.releaseSupported } : {}),
    ...(typeof raw.nodeUnresponsive === 'boolean' ? { nodeUnresponsive: raw.nodeUnresponsive } : {}),
  };
}

/** 解析异步任务 WebSocket 服务端帧；非法帧返回 null 不影响连接 */
export function parseTaskStreamEvent(raw: string): TaskStreamEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return null;
  }
  if (parsed.type === 'snapshot') {
    if (!Array.isArray(parsed.items)) {
      return null;
    }
    const items: TaskSummary[] = [];
    for (const entry of parsed.items) {
      const task = readTaskSummary(entry);
      if (task !== null) {
        items.push(task);
      }
    }
    const nextBefore =
      typeof parsed.nextBefore === 'number' && Number.isSafeInteger(parsed.nextBefore)
        ? parsed.nextBefore
        : undefined;
    return { type: 'snapshot', items, nextBefore };
  }
  if (parsed.type === 'task') {
    const task = readTaskSummary(parsed.task);
    if (task === null) {
      return null;
    }
    const retainedFromId = parsed.retainedFromId;
    return typeof retainedFromId === 'number' && Number.isSafeInteger(retainedFromId) && retainedFromId > 0
      ? { type: 'task', task, retainedFromId }
      : { type: 'task', task };
  }
  if (parsed.type === 'removed') {
    const taskId = parsed.taskId;
    return typeof taskId === 'number' && Number.isSafeInteger(taskId) && taskId > 0
      ? { type: 'removed', taskId }
      : null;
  }
  if (parsed.type === 'error') {
    return {
      type: 'error',
      code: typeof parsed.code === 'string' ? parsed.code : '',
      message: typeof parsed.message === 'string' ? parsed.message : '',
    };
  }
  return null;
}

export type TaskTone = 'green' | 'red' | 'grey' | 'blue' | 'amber';

export interface TaskStatusMeta {
  label: string;
  tone: TaskTone;
}

export interface TaskNotificationSpec {
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  duration: number;
}

/**
 * 实例创建、编辑与单台电源操作：实例页已给出操作结果，全局通知不再重复弹出
 * 「已加入」与「已完成」。失败与已中断仍照常提醒。
 */
const QUIET_SUCCESS_TASK_TYPES: ReadonlySet<string> = new Set([
  'instance.create',
  'instance.edit',
  'instance.start',
  'instance.stop',
  'instance.restart',
  'instance.force-stop',
]);

const TASK_TYPE_LABELS: Readonly<Record<string, string>> = {
  'system-upgrade.inspection': '离线包预检',
  'panel-upgrade.apply': '面板升级',
  'node-upgrade.agent': '节点升级',
  'node-plugin.install': '安装插件',
  'node-plugin.upgrade': '更新插件',
  'node-plugin.bundle-upgrade': '文件组件更新',
  'node-plugin.enable': '启用插件',
  'node-plugin.disable': '禁用插件',
  'node-plugin.reload': '重载插件',
  'node-plugin.force-stop': '强停插件',
  'node-plugin.uninstall': '卸载插件',
  'node-plugin.save-config': '插件配置',
  'instance.create': '创建实例',
  'instance.edit': '编辑实例',
  'instance.start': '启动实例',
  'instance.stop': '停止实例',
  'instance.restart': '重启实例',
  'instance.force-stop': '立即终止',
  'instance.start.batch': '批量开启实例',
  'instance.stop.batch': '批量停止实例',
  'instance.restart.batch': '批量重启实例',
  'instance.force-stop.batch': '批量立即终止',
  'instance.delete': '删除实例',
  'instance.delete.batch': '批量删除实例',
  'instance.clone': '克隆实例',
  'instance.expire': '到期停机',
  'instance-file.copy': '复制文件',
  'instance-file.move': '移动文件',
  'instance-file.archive': '压缩文件',
  'instance-file.extract': '解压文件',
  'instance-file.delete': '删除文件或目录',
  'instance-file.upload-directories': '准备上传目录',
  'instance-file.upload': '上传文件',
  'instance-file.upload-batch': '批量上传文件',
  'instance-file.download': '下载文件',
  'environment.java': 'JDK 安装',
  'environment.docker': '项目镜像安装',
  'environment.steamcmd': 'SteamCMD 安装',
  'minecraft.install': 'Minecraft 服务端部署',
  'minecraft.mod.install': 'Minecraft 模组与插件安装',
};

/** 排队中只是等待，不需要注意；已中断没有跑完，用通用「已中断」口径和琥珀色提示 */
export function taskStatusMeta(status: string): TaskStatusMeta {
  switch (status) {
    case 'queued':
      return { label: '排队中', tone: 'grey' };
    case 'running':
      return { label: '运行中', tone: 'blue' };
    case 'succeeded':
      return { label: '已完成', tone: 'green' };
    case 'failed':
      return { label: '失败', tone: 'red' };
    case 'interrupted':
      return { label: '已中断', tone: 'amber' };
    default: {
      const trimmed = status.trim();
      return { label: trimmed === '' ? '未返回' : trimmed, tone: 'grey' };
    }
  }
}

export function isActiveTaskStatus(status: string): boolean {
  return status === 'queued' || status === 'running';
}

export const NODE_UNRESPONSIVE_TEXT = '节点无响应 · 恢复后自动核对原任务';

/**
 * 连接提示只属于仍在途的原任务；终态/待核查残留的旧标记不覆盖最新结果。
 * 只接受后端结构化布尔字段，不按 message/error 文案判断。
 */
export function isTaskNodeUnresponsive(
  task: Pick<TaskSummary, 'status' | 'nodeUnresponsive'>,
): boolean {
  return task.nodeUnresponsive === true && isActiveTaskStatus(task.status);
}

/** 节点无响应时覆盖最后已知百分比，仍用不确定进度条等待恢复。 */
export function taskProgressIndeterminate(
  task: Pick<TaskSummary, 'status' | 'nodeUnresponsive'>,
  percent: number | undefined,
): boolean {
  return isTaskNodeUnresponsive(task) || (percent === undefined && isActiveTaskStatus(task.status));
}

/** 只有明确会话失效停止任务流重连；面板短时读会话失败仍可建立新连接取快照。 */
export function taskStreamErrorStopsReconnect(code: string): boolean {
  return code === 'sessionExpired';
}

function parseUtcRfc3339Nanos(value: string): bigint | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (match === null) {
    return null;
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const millis = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(millis)) {
    return null;
  }
  const check = new Date(millis);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  const fraction = (match[7] ?? '').padEnd(9, '0');
  return BigInt(millis) * 1_000_000n + BigInt(fraction);
}

/**
 * 比较两个后端 UTC RFC3339Nano 时间：按实际纳秒时刻，不按字符串长度或毫秒截断。
 * 同一时刻的不同小数写法（整秒/省略尾零/补零）返回 0；任一值不可解析时返回 null。
 */
export function compareTaskUpdatedAt(left: string, right: string): number | null {
  const leftNanos = parseUtcRfc3339Nanos(left);
  const rightNanos = parseUtcRfc3339Nanos(right);
  if (leftNanos === null || rightNanos === null) {
    return null;
  }
  return leftNanos < rightNanos ? -1 : leftNanos > rightNanos ? 1 : 0;
}

/** 候选记录是否严格旧于已有同号记录；无法比较时保留既有兼容行为，不据此丢弃。 */
export function isTaskUpdatedEarlier(
  candidate: Pick<TaskSummary, 'updatedAt'>,
  existing: Pick<TaskSummary, 'updatedAt'>,
): boolean {
  return compareTaskUpdatedAt(candidate.updatedAt, existing.updatedAt) === -1;
}

/** 仅超级管理、且后端明确声明支持解除占用的业务任务展示入口 */
export function releaseOccupancyAllowed(
  task: Pick<TaskSummary, 'releaseSupported'> | null | undefined,
  isAdmin: boolean,
): boolean {
  return isAdmin && task?.releaseSupported === true;
}

/** 解除占用回执必须属于原任务（编号与类型不变）且有明确状态 */
export function releaseReceiptMatches(
  original: Pick<TaskSummary, 'id' | 'type'>,
  updated: Pick<TaskSummary, 'id' | 'type' | 'status'>,
): boolean {
  return (
    updated.id === original.id &&
    updated.type === original.type &&
    typeof updated.status === 'string' &&
    updated.status.trim() !== ''
  );
}

export type ReleaseFailureKind = 'rejected' | 'uncertain';

/**
 * 解除占用失败的分类：明确 4xx（除超时/限流）是未执行；网络失败、超时、5xx、429
 * 都可能已生效，界面不能据此自动重发，只能刷新任务中心核对。
 */
export function classifyReleaseFailure(status: number): ReleaseFailureKind {
  return Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
    ? 'rejected'
    : 'uncertain';
}

type FormatBytes = (bytes: number) => string;

interface ProgressView {
  percent?: number;
  message: string;
}

const MAX_UINT64 = (1n << 64n) - 1n;

function parseByteCount(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) {
    return undefined;
  }
  const bytes = BigInt(value);
  return bytes <= MAX_UINT64 ? bytes : undefined;
}

function formatByteCount(bytes: bigint, formatBytes: FormatBytes): string {
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? `${bytes} 字节` : formatBytes(Number(bytes));
}

/** 字节已传完也不代表操作成功；进行中按十分之一计算，最高显示 99.9%。 */
function byteProgress(bytes: bigint | undefined, total: bigint | undefined, formatBytes: FormatBytes) {
  if (bytes === undefined || total === undefined || total === 0n || bytes > total) {
    return undefined;
  }
  return {
    percent: Math.min(99.9, Number((bytes * 1000n) / total) / 10),
    sizes: `${formatByteCount(bytes, formatBytes)} / ${formatByteCount(total, formatBytes)}`,
  };
}

/** 部署及维护页使用原操作 API 的结构化字段，不解析说明。 */
export function steamOperationProgressView(progress: SteamProgress | undefined, formatBytes: FormatBytes): ProgressView {
  const phase = typeof progress?.phase === 'string' ? progress.phase.trim() : '';
  const bytes = parseByteCount(progress?.bytes);
  const sample = byteProgress(bytes, parseByteCount(progress?.totalBytes), formatBytes);
  const size = sample?.sizes ?? (bytes !== undefined && progress?.totalBytes === undefined
    ? `已传输 ${formatByteCount(bytes, formatBytes)}` : '');
  return { percent: sample?.percent, message: [phase, size].filter(Boolean).join(' · ') };
}

const STEAM_GAME_TASK_TYPES = new Set(['steam.install', 'steam.update', 'steam.validate', 'steam.reinstall']);
/** 节点环境安装卡由面板把可信字节附在说明里：（已下载 N 字节）或（N/M 字节） */
const ENVIRONMENT_BYTE_MESSAGE = /（(?:已下载 )?(\d{1,20})(?:\/(\d{1,20}))? 字节）/;
const OPERATION_ID_PATTERN = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

/** 没有总量时只显示阶段与已下载字节；有总量才给百分比 */
function environmentTaskProgressView(message: string, formatBytes: FormatBytes): ProgressView {
  const match = ENVIRONMENT_BYTE_MESSAGE.exec(message);
  if (match === null) {
    return { message };
  }
  const bytes = parseByteCount(match[1]);
  if (bytes === undefined) {
    return { message };
  }
  const total = match[2] === undefined ? undefined : parseByteCount(match[2]);
  const sample = byteProgress(bytes, total, formatBytes);
  const prefix = message.slice(0, match.index).trim();
  const operationId = OPERATION_ID_PATTERN.exec(message.slice(match.index + match[0].length));
  const size = sample === undefined ? `已下载 ${formatByteCount(bytes, formatBytes)}` : sample.sizes;
  const tail = operationId === null ? '' : ` 操作编号：${operationId[0]}`;
  return {
    ...(sample === undefined ? {} : { percent: sample.percent }),
    message: `${prefix}（${size}）${tail}`,
  };
}

// 任务列表及实时流没有独立的字节字段；只读面板 mirrorSteam 写入的固定格式，不解析 SteamCMD 输出或任意说明。
const STEAM_BYTE_MESSAGE = /^(正在下载游戏|正在校验游戏文件|正在分配空间|正在准备游戏文件|正在写入游戏文件)（(\d{1,20})\/(\d{1,20}) 字节）( 操作编号：[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

export function taskProgressView(task: TaskSummary, formatBytes: FormatBytes): ProgressView {
  const message = task.message.trim();
  const type = task.type.trim();
  // 节点侧安装任务（JDK、项目镜像、SteamCMD、Minecraft 服务端）把阶段、可信字节和操作编号附在说明里：
  // 没有可信总量就只显示阶段与已下载字节，不给 0% 或估算百分比。
  if (type.startsWith('environment.') || type === 'minecraft.install') {
    return task.status === 'succeeded' ? { percent: 100, message } : environmentTaskProgressView(message, formatBytes);
  }
  if (!type.startsWith('steam.')) {
    const percent = Number.isFinite(task.progress) ? Math.min(100, Math.max(0, Math.round(task.progress))) : 0;
    return { percent, message };
  }
  if (task.status === 'succeeded') {
    return { percent: 100, message };
  }
  if (task.status === 'running' && STEAM_GAME_TASK_TYPES.has(type)) {
    const match = STEAM_BYTE_MESSAGE.exec(message);
    if (match !== null) {
      const [, phase, transferred, totalBytes, operation] = match;
      const sample = byteProgress(parseByteCount(transferred), parseByteCount(totalBytes), formatBytes);
      return sample === undefined
        ? { message: `${phase}${operation}` }
        : { percent: sample.percent, message: `${phase}（${sample.sizes}）${operation}` };
    }
  }
  return { message };
}

/** 条状进度条只承担状态语义；未知状态用中性色，不提前判定成功或失败 */
export function taskProgressStroke(status: string): string {
  switch (status) {
    case 'succeeded':
      return 'var(--semi-color-success)';
    case 'failed':
      return 'var(--semi-color-danger)';
    case 'running':
      return 'var(--semi-color-primary)';
    case 'interrupted':
      return 'var(--semi-color-warning)';
    default:
      return 'var(--semi-color-text-3)';
  }
}

/** 有用户名时带上编号；只有编号时如实显示编号，不猜账号 */
export function taskOwnerLabel(task: TaskSummary): string {
  const username = task.username.trim();
  return username === '' ? `用户 #${task.ownerId}` : `${username}（#${task.ownerId}）`;
}

/**
 * error 字段同时承载失败与中断摘要：失败用「失败原因」，中断用「中断说明」并配警告色，
 * 其余情况按通用错误信息处理。任务卡不替业务回执推断是否仍有待核查风险。
 */
export function taskErrorMeta(status: string): { title: string; warning: boolean } {
  if (status === 'interrupted') {
    return { title: '中断说明', warning: true };
  }
  if (status === 'failed') {
    return { title: '失败原因', warning: false };
  }
  return { title: '错误信息', warning: false };
}

/** 标题是任务的主要标识；后台没给标题时退回编号，避免空行 */
export function taskTitleText(task: TaskSummary): string {
  const title = task.title.trim();
  return title === '' ? `任务 #${task.id}` : title;
}

export function taskTypeText(task: TaskSummary): string {
  const type = task.type.trim();
  return type === '' ? '未返回类型' : type;
}

const STEAM_TASK_TYPE_LABELS: Readonly<Record<string, string>> = {
  'steam.install': 'Steam 首次部署',
  'steam.update': 'Steam 更新',
  'steam.validate': 'Steam 校验完整性',
  'steam.reinstall': 'Steam 重装',
  'steam.auth': 'Steam 账号认证',
  'steam.deleteaccount': 'Steam 删除账号缓存',
  'steam.probe': 'Steam 环境探测',
};

/** 界面可读中文分类；未登记类型原样回落 */
export function taskTypeLabel(type: string): string {
  const trimmed = type.trim();
  if (trimmed === '') {
    return '异步任务';
  }
  if (trimmed.startsWith('steam.')) {
    return STEAM_TASK_TYPE_LABELS[trimmed] ?? 'Steam 游戏部署';
  }
  // 模板任务类型为 instance.template.<小写动作码>：任务中心统一归为「实例模板」类别，具体动作看任务标题，原操作编号见任务消息与失败原因。
  if (trimmed.startsWith('instance.template.')) {
    return '实例模板';
  }
  return TASK_TYPE_LABELS[trimmed] ?? trimmed;
}

/**
 * 节点升级与插件批次的任务卡：等待浏览器把原压缩包直传到节点，或等待原应用任务回执。
 * 这些任务的续传与核对入口在「设置 → 升级/安装插件」页，任务中心只提供导航。
 */
const NODE_UPGRADE_TASK_TYPES: ReadonlySet<string> = new Set([
  'node-upgrade.agent',
  'node-plugin.install',
  'node-plugin.upgrade',
  'node-plugin.bundle-upgrade',
]);

export function isNodeUpgradeTaskType(type: string): boolean {
  return NODE_UPGRADE_TASK_TYPES.has(type.trim());
}

/**
 * 任务详情是否提供「前往升级页续传」：
 * 只对本人创建、仍在排队/运行或已中断的节点任务显示；「全部任务」里其他管理员的卡不诱导续传，
 * 已完成或失败的节点卡也不再提示续传（对应节点工作已结束，其他节点在升级页的在途列表里处理）。
 */
export function canResumeNodeUpgradeTask(task: TaskSummary, username: string): boolean {
  const self = username.trim();
  if (self === '' || task.username.trim() !== self) {
    return false;
  }
  if (!isNodeUpgradeTaskType(task.type)) {
    return false;
  }
  return task.status === 'queued' || task.status === 'running' || task.status === 'interrupted';
}

export function advanceTaskRetention(
  boundaries: Map<number, number>,
  ownerId: number,
  retainedFromId: number | undefined,
): void {
  if (
    Number.isSafeInteger(ownerId) && ownerId > 0 &&
    retainedFromId !== undefined && Number.isSafeInteger(retainedFromId) && retainedFromId > 0
  ) {
    boundaries.set(ownerId, Math.max(boundaries.get(ownerId) ?? 0, retainedFromId));
  }
}

export function isRetainedTask(task: TaskSummary, boundaries: ReadonlyMap<number, number>): boolean {
  const boundary = boundaries.get(task.ownerId);
  return boundary === undefined || task.id >= boundary;
}

export function filterRetainedTasks(
  items: TaskSummary[],
  boundaries: ReadonlyMap<number, number>,
): TaskSummary[] {
  return items.filter((task) => isRetainedTask(task, boundaries));
}

/** 强制取消移除过的任务编号不会再被迟到的 REST 响应、快照或翻页结果加回 */
export function filterRemovedTasks(
  items: TaskSummary[],
  removedIds: ReadonlySet<number>,
): TaskSummary[] {
  if (removedIds.size === 0) {
    return items;
  }
  return items.filter((task) => !removedIds.has(task.id));
}

export type ForceCancelFailureKind = 'rejected' | 'uncertain';

/** 按原编号只读核对的结果：确认已移除、确认仍存在或暂时无法确认 */
export type ForceCancelCheckResult = 'removed' | 'present' | 'unknown';

/** 按原编号只读核对任务：before=id+1&limit=1 只取编号不大于该任务的最新一条 */
export function forceCancelProbeQuery(
  taskId: number,
  scope: TaskScope,
): { scope: TaskScope; before: number; limit: number } | null {
  if (!Number.isSafeInteger(taskId) || taskId <= 0 || taskId >= Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return { scope, before: taskId + 1, limit: 1 };
}

/**
 * 解释按原编号探测的列表结果：
 * 首条同编号表示任务仍存在；首条编号更小或列表为空只说明「已不在任务中心」
 * （可能已被移除，也可能超出保留范围，不代表本次强制取消成功）；
 * 服务端返回更大编号或异常结构时保留未知，不误删。
 */
export function interpretForceCancelProbe(
  taskId: number,
  items: TaskSummary[],
): ForceCancelCheckResult {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) {
    return 'unknown';
  }
  const top = items[0];
  if (top !== undefined && top.id === taskId) {
    return 'present';
  }
  if (top === undefined || top.id < taskId) {
    return 'removed';
  }
  return 'unknown';
}

/**
 * 区分「服务端明确拒绝、任务未移除」与「回执未知、可能已移除」：
 * 400/401/403/422 等 4xx（除 404/408/429）可确定本次未生效；
 * 404（可能已被其他会话移除）、408、429、5xx、超时或网络失败（status=0）都必须先核对结果。
 */
export function classifyForceCancelFailure(status: number): ForceCancelFailureKind {
  return Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    status !== 404 &&
    status !== 408 &&
    status !== 429
    ? 'rejected'
    : 'uncertain';
}

/** 只有明确确认由 Bug 引起、未在提交中且不处于结果待核对时才允许最终提交 */
export function canConfirmForceCancel(options: {
  confirmedBug: boolean;
  submitting: boolean;
  failureKind: ForceCancelFailureKind | null;
}): boolean {
  return options.confirmedBug && !options.submitting && options.failureKind !== 'uncertain';
}

export function retainedTaskDetail(
  id: number | null,
  fallback: TaskSummary | null,
  items: TaskSummary[],
  boundaries: ReadonlyMap<number, number>,
): TaskSummary | null {
  if (id === null) {
    return null;
  }
  const task = items.find((item) => item.id === id) ?? fallback;
  return task !== null && task.id === id && isRetainedTask(task, boundaries) ? task : null;
}

/** 插入或更新单条任务，保持按编号降序且无重复；较旧更新时间的同号迟到结果不覆盖新记录 */
export function upsertTaskList(items: TaskSummary[], incoming: TaskSummary): TaskSummary[] {
  const index = items.findIndex((item) => item.id === incoming.id);
  if (index >= 0) {
    if (isTaskUpdatedEarlier(incoming, items[index])) {
      return items;
    }
    const next = items.slice();
    next[index] = incoming;
    return next;
  }
  const next = [...items, incoming];
  next.sort((a, b) => b.id - a.id);
  return next;
}

/** 将列表请求期间收到的实时更新覆盖到响应上。 */
export function mergeConcurrentTaskUpdates(
  items: TaskSummary[],
  updates: ReadonlyMap<number, TaskSummary>,
): TaskSummary[] {
  let merged = items;
  for (const task of updates.values()) {
    merged = upsertTaskList(merged, task);
  }
  return merged;
}

/** 合并翻页加载的更早任务，保留已有实时更新记录；仅在翻页同号记录更新时间更晚时替换 */
export function mergeTaskPage(existing: TaskSummary[], older: TaskSummary[]): TaskSummary[] {
  if (older.length === 0) {
    return existing;
  }
  const byId = new Map<number, TaskSummary>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of older) {
    const current = byId.get(item.id);
    if (current === undefined || compareTaskUpdatedAt(item.updatedAt, current.updatedAt) === 1) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

/**
 * 快照的成员与顺序以传入条目为准；同号记录若本地已有更新时间更晚的版本则保留本地版本。
 * 不把本地有而快照没有的任务加回，也不因条目较旧而阻塞快照成员或删除生效。
 */
export function mergeSnapshotTasks(
  items: TaskSummary[],
  current: readonly TaskSummary[],
): TaskSummary[] {
  const currentById = new Map(current.map((item) => [item.id, item]));
  return items.map((item) => {
    const existing = currentById.get(item.id);
    return existing !== undefined && isTaskUpdatedEarlier(item, existing) ? existing : item;
  });
}

/**
 * 判定某次任务状态变化是否需要触发全局 Semi Notification：
 * - 新任务入队/运行：触发 info「已加入异步任务」；
 * - 首次到达成功/失败/已中断（或从旧状态迁移至这些状态）：分别触发 success / error / warning；
 * - queued -> running 或仅进度递增不重复弹窗，避免打扰。
 */
export function classifyTaskNotification(
  previousStatus: TaskStatus | undefined,
  task: TaskSummary,
): TaskNotificationSpec | null {
  const title = taskTitleText(task);
  const message = task.message.trim();
  const error = task.error.trim();

  if (
    QUIET_SUCCESS_TASK_TYPES.has(task.type.trim()) &&
    (task.status === 'queued' || task.status === 'running' || task.status === 'succeeded')
  ) {
    return null;
  }

  if (previousStatus === undefined) {
    switch (task.status) {
      case 'queued':
      case 'running':
        return {
          level: 'info',
          title: '已加入异步任务',
          detail: message === '' ? title : `${title} · ${message}`,
          duration: 3.5,
        };
      case 'succeeded':
        return {
          level: 'success',
          title: '异步任务已完成',
          detail: message === '' ? title : `${title} · ${message}`,
          duration: 4,
        };
      case 'failed':
        return {
          level: 'error',
          title: '异步任务失败',
          detail: error === '' ? title : `${title}：${error}`,
          duration: 6,
        };
      case 'interrupted':
        return {
          level: 'warning',
          title: '异步任务已中断',
          detail: error === '' ? title : `${title}：${error}`,
          duration: 6,
        };
      default:
        return null;
    }
  }

  if (previousStatus === task.status) {
    return null;
  }

  switch (task.status) {
    case 'succeeded':
      return {
        level: 'success',
        title: '异步任务已完成',
        detail: message === '' ? title : `${title} · ${message}`,
        duration: 4,
      };
    case 'failed':
      return {
        level: 'error',
        title: '异步任务失败',
        detail: error === '' ? title : `${title}：${error}`,
        duration: 6,
      };
    case 'interrupted':
      return {
        level: 'warning',
        title: '异步任务已中断',
        detail: error === '' ? title : `${title}：${error}`,
        duration: 6,
      };
    default:
      return null;
  }
}
