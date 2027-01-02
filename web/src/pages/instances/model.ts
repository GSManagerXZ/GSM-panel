/**
 * 实例列表与创建向导的纯逻辑：状态/方式映射、节点与能力可用性、路径建议与目录分页、
 * 创建草稿的校验和 Agent 配置形状转换。不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 * 未识别状态一律原样展示，不把「未知」当成「已停止」。
 */
import type {
  CreateInstancePayload,
  DockerNetworkMode,
  InstanceCapabilities,
  InstanceConfig,
  InstanceDirectoryEntry,
  InstanceFeatures,
  InstanceLimits,
  InstanceList,
  InstanceListNode,
  InstanceListSummary,
  InstanceMode,
  InstanceModeCaps,
  InstanceNodeOptions,
  InstanceOperationView,
  InstanceStatus,
  InstanceStatusFilter,
  InstanceSummary,
  NativeInstanceConfig,
} from '../../api/instances';
import {
  defaultDirectoryView,
  directoryRootOf,
  directoryViewSwitchNotice,
  suggestedFilePathOf,
  switchDirectoryView,
  validateVirtualDirectory,
  type DirectoryViewMode,
} from './directoryModel.ts';
import { ENVIRONMENT_KEEP, withEnvironmentBinding } from './environmentBinding.ts';
import { beijingWallClockToIso, formatChinaTime } from '../../lib/format.ts';
import { parseStorageQuotaMb, storageQuotaModeSupported } from './storageQuota.ts';
import { cpuLimitError, memoryLimitError, taskLimitError } from './limitsModel.ts';

export type Tone = 'green' | 'amber' | 'grey' | 'blue' | 'red';

export interface ToneMeta {
  label: string;
  tone: Tone;
}

export interface InstanceStateMeta extends ToneMeta {
  known: boolean;
  /** 运行中或启动中：列表与详情都据此决定是否显示运行事实 */
  active: boolean;
}

const INSTANCE_STATES: Record<string, Omit<InstanceStateMeta, 'label'>> = {
  running: { tone: 'green', known: true, active: true },
  starting: { tone: 'amber', known: true, active: true },
  stopping: { tone: 'amber', known: true, active: true },
  stopped: { tone: 'grey', known: true, active: false },
  exited: { tone: 'grey', known: true, active: false },
  unknown: { tone: 'grey', known: true, active: false },
  error: { tone: 'red', known: true, active: false },
  failed: { tone: 'red', known: true, active: false },
  expired: { tone: 'amber', known: true, active: false },
};

const STATE_LABELS: Record<string, string> = {
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  stopped: '已停止',
  exited: '已退出',
  unknown: '未知',
  error: '异常',
  failed: '失败',
  expired: '已到期',
};

/** 已知状态给中文名与语义色；其余原样灰色，语义由后端解释 */
export function instanceStateMeta(state: string | undefined): InstanceStateMeta {
  const value = (state ?? '').trim();
  const normalized = value.toLowerCase();
  const meta = INSTANCE_STATES[normalized];
  if (meta !== undefined) {
    return { label: STATE_LABELS[normalized] ?? value, ...meta };
  }
  return {
    label: value === '' ? '未返回状态' : value,
    tone: 'grey',
    known: false,
    active: false,
  };
}

export type InstanceStatusKind = InstanceStatus;

export interface InstanceStatusMeta extends ToneMeta {
  /** 行为分支用的契约状态之一；未识别值按正常处理，但不冒充已知值 */
  kind: InstanceStatusKind;
  known: boolean;
  /** 节点离线：不展示运行状态，也不派发任何实例操作 */
  offline: boolean;
  /** 是否在状态位展示运行状态；离线与创建中没有可核实的运行事实 */
  showState: boolean;
}

const INSTANCE_STATUS_META: Record<InstanceStatus, InstanceStatusMeta> = {
  normal: { label: '正常', tone: 'green', kind: 'normal', known: true, offline: false, showState: true },
  creating: { label: '创建中', tone: 'blue', kind: 'creating', known: true, offline: false, showState: false },
  deleting: { label: '删除中', tone: 'red', kind: 'deleting', known: true, offline: false, showState: true },
  nodeOffline: {
    label: '节点离线',
    tone: 'red',
    kind: 'nodeOffline',
    known: true,
    offline: true,
    showState: false,
  },
  deploying: { label: '部署中', tone: 'blue', kind: 'deploying', known: true, offline: false, showState: true },
  deploymentFailed: {
    label: '部署失败',
    tone: 'red',
    kind: 'deploymentFailed',
    known: true,
    offline: false,
    showState: true,
  },
};

/**
 * 面板维护状态的展示口径：中文值直接来自 `status`，不按 `state` 反推离线。
 * 缺失字段按契约默认的正常处理；未识别字符串原样灰色展示，行为上仍按正常派发。
 */
export function instanceStatusMeta(status: string | undefined): InstanceStatusMeta {
  const value = (status ?? '').trim();
  if (
    value === 'normal' ||
    value === 'creating' ||
    value === 'deleting' ||
    value === 'nodeOffline' ||
    value === 'deploying' ||
    value === 'deploymentFailed'
  ) {
    return { ...INSTANCE_STATUS_META[value] };
  }
  if (value === '') {
    return { ...INSTANCE_STATUS_META.normal };
  }
  return {
    label: value,
    tone: 'grey',
    kind: 'normal',
    known: false,
    offline: false,
    showState: true,
  };
}

/**
 * 实例上的维护状态：新 API 必有 `status`；旧响应缺该字段时只按 `deleting` 回退为删除中，
 * 其余字段（尤其 `state`）不参与推断。离线始终优先，不因删除标记改写。
 */
export function instanceStatusOf(
  instance: { status?: string; deleting?: boolean } | undefined,
): InstanceStatusMeta {
  const status = (instance?.status ?? '').trim();
  if (status === '') {
    return instance?.deleting === true
      ? { ...INSTANCE_STATUS_META.deleting }
      : { ...INSTANCE_STATUS_META.normal };
  }
  return instanceStatusMeta(status);
}

export interface InstanceModeMeta extends ToneMeta {
  known: boolean;
  description: string;
}

const MODE_META: Record<InstanceMode, InstanceModeMeta> = {
  native: {
    label: '普通进程',
    tone: 'blue',
    known: true,
    description: '宿主直接运行程序，无网页终端或命令输入；只提供状态、电源及可用的资源读数。',
  },
  pty: {
    label: '通用控制台（PTY）',
    tone: 'blue',
    known: true,
    description: '宿主运行程序并持有真正的交互终端，适合需要键入、补全或调整窗口的程序。',
  },
  docker: {
    label: 'Docker',
    tone: 'blue',
    known: true,
    description: '以节点本机已有镜像运行；配置端口和数据挂载，终端连接容器主进程。',
  },
};

export function instanceModeMeta(mode: string | undefined): InstanceModeMeta {
  const value = (mode ?? '').trim();
  if (value === 'native' || value === 'pty' || value === 'docker') {
    return MODE_META[value];
  }
  return {
    label: value === '' ? '未返回类型' : value,
    tone: 'grey',
    known: false,
    description: '未识别的实例类型；按后端返回值原样展示。',
  };
}

export function instanceModeLabel(mode: string | undefined): string {
  return instanceModeMeta(mode).label;
}

/** 时间统一按北京时间展示，不随浏览器时区变化 */
export function formatChinaTimestamp(value: string | undefined): string {
  return formatChinaTime(value);
}

function validDate(value: string | Date | undefined): Date | undefined {
  if (value === undefined) {
    return undefined;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export interface ExpiryMeta extends ToneMeta {
  /** 到期时间；不限期或非法时为空 */
  at?: Date;
  /** 到期后自动删除的天数；未启用自动删除时为空 */
  deleteAfterDays?: number;
  autoDelete: boolean;
  expired: boolean;
}

const DEFAULT_DELETE_DAYS = 7;

/** 实例期限与到期后的删除策略；不限期与非法值都不猜成某个时间 */
export function instanceExpiryMeta(
  instance: { expiresAt?: string; autoDelete?: boolean; deleteAfterDays?: number },
  now: Date = new Date(),
): ExpiryMeta {
  const at = validDate(instance.expiresAt);
  const autoDelete = instance.autoDelete === true;
  const days =
    autoDelete && typeof instance.deleteAfterDays === 'number' && instance.deleteAfterDays > 0
      ? instance.deleteAfterDays
      : autoDelete
        ? DEFAULT_DELETE_DAYS
        : undefined;
  if (at === undefined) {
    return {
      label: instance.expiresAt === undefined ? '不限期' : `未识别期限：${instance.expiresAt}`,
      tone: 'grey',
      autoDelete: false,
      expired: false,
    };
  }
  const expired = at.getTime() <= now.getTime();
  return {
    label: formatChinaTimestamp(at.toISOString()),
    tone: expired ? 'amber' : 'grey',
    at,
    autoDelete,
    deleteAfterDays: days,
    expired,
  };
}

export function expiryPolicyText(meta: ExpiryMeta): string {
  if (meta.at === undefined) {
    return '不限期，需手动停机或删除';
  }
  if (meta.expired) {
    return meta.autoDelete && meta.deleteAfterDays !== undefined
      ? `已到期；按策略将在到期后 ${meta.deleteAfterDays} 天彻底删除`
      : '已到期；按策略只停机，需手动删除';
  }
  return meta.autoDelete && meta.deleteAfterDays !== undefined
    ? `到期后 ${meta.deleteAfterDays} 天彻底删除`
    : '到期只停机，需手动删除';
}

export function assignmentText(memberIds: Array<string | number> | undefined): string {
  const count = (memberIds ?? []).filter((value) => String(value).trim() !== '').length;
  return count === 0 ? '仅超级管理' : `已分配给 ${count} 个普通用户`;
}

/** 列表状态说明：未知不是已停止；离线/失联用最后观测时间标识 */
export function instanceStateNote(
  instance: { state?: string; observedAt?: string; expiryPending?: boolean },
): string {
  const meta = instanceStateMeta(instance.state);
  const observed =
    instance.observedAt === undefined ? '' : `最后观测 ${formatChinaTimestamp(instance.observedAt)}`;
  const pending = instance.expiryPending === true ? '已到期，待停机' : '';
  const parts: string[] = [];
  if (!meta.known) {
    parts.push('状态未识别；不能当作已停止');
  } else if (meta.label === '未知') {
    parts.push('状态未知；不能当作已停止');
  }
  if (pending !== '') {
    parts.push(pending);
  }
  if (observed !== '') {
    parts.push(observed);
  }
  return parts.join('。');
}

/**
 * 列表第二行说明：正常沿用运行状态口径；离线、创建中、删除中、部署中改说面板维护状态，
 * 避免把离线读成已停止，也不重复「删除中」标签。
 */
export function instanceStatusNote(
  instance: {
    status?: string;
    deleting?: boolean;
    canResumeDeletion?: boolean;
    state?: string;
    observedAt?: string;
    expiryPending?: boolean;
  },
): string {
  const meta = instanceStatusOf(instance);
  if (!meta.known || meta.kind === 'normal') {
    return instanceStateNote(instance);
  }
  switch (meta.kind) {
    case 'nodeOffline':
      return withNoteTail('节点离线；运行状态暂不可核实，不能派发操作', instance);
    case 'creating':
      return withNoteTail('创建操作进行中；完成后按节点实际状态展示', instance);
    case 'deleting':
      return withNoteTail(
        instance.canResumeDeletion === true
          ? '上次彻底删除已中断，可由超级管理在「更多」菜单选择「继续清理」；原实例定义已删除，不会重做'
          : '删除操作进行中；不以从列表消失判断完成',
        instance,
      );
    case 'deploying':
      return withNoteTail(
        'Steam 部署或维护操作进行中；以原操作终态为准，关闭页面后任务继续运行',
        instance,
      );
    case 'deploymentFailed':
      return withNoteTail(
        '最近一次 Steam 部署失败；按详情里的原操作原因核对后再决定是否重试',
        instance,
      );
    default:
      return instanceStateNote(instance);
  }
}

function withNoteTail(
  head: string,
  instance: { observedAt?: string; expiryPending?: boolean },
): string {
  const parts = [head];
  if (instance.expiryPending === true) {
    parts.push('已到期，待停机');
  }
  if (instance.observedAt !== undefined) {
    parts.push(`最后观测 ${formatChinaTimestamp(instance.observedAt)}`);
  }
  return parts.join('。');
}

export interface NodeChoiceLike {
  id: string;
  name: string;
  status: string;
  lastSeenAt?: string;
  os?: string;
  arch?: string;
}

export interface NodeChoiceMeta extends ToneMeta {
  selectable: boolean;
  reason?: string;
}

/** 节点状态决定能否进入创建向导；维护下线与离线都给出可读原因 */
export function nodeChoiceMeta(node: NodeChoiceLike): NodeChoiceMeta {
  const status = node.status.trim();
  if (status === 'online') {
    return { label: '在线', tone: 'green', selectable: true };
  }
  if (status === 'maintenance') {
    return {
      label: '维护下线',
      tone: 'amber',
      selectable: false,
      reason: '面板对该节点处于维护下线；恢复连接并确认在线后才能创建实例。',
    };
  }
  if (status === 'offline') {
    return {
      label: '离线',
      tone: 'red',
      selectable: false,
      reason: '向导打开时该节点不在线；请先在「节点」恢复连接并确认状态。',
    };
  }
  return {
    label: status === '' ? '未识别状态' : status,
    tone: 'grey',
    selectable: false,
    reason: `节点状态为「${status === '' ? '未返回' : status}」，未确认可创建实例。`,
  };
}

export interface ModeAvailability {
  mode: InstanceMode;
  available: boolean;
  reason?: string;
  caps?: InstanceModeCaps;
}

const MODE_NAMES: Record<InstanceMode, string> = {
  native: '普通进程',
  pty: '通用控制台（PTY）',
  docker: 'Docker',
};

/**
 * 每种方式是否可用：只看节点的能力表 modes 与 byMode 字段。
 * 不按 OS 名称猜；能力表说不能就不显示为可选。
 */
export function modeAvailability(
  options: InstanceNodeOptions | undefined,
  mode: InstanceMode,
): ModeAvailability {
  if (options === undefined) {
    return { mode, available: false, reason: '尚未读取节点能力，请稍后重试。' };
  }
  const modes = Array.isArray(options.modes) ? options.modes : [];
  if (!modes.includes(mode)) {
    const reasons = (options.reasons ?? []).filter((reason) => reason.trim() !== '');
    return {
      mode,
      available: false,
      reason:
        reasons.length > 0
          ? `节点未提供该方式：${reasons.join('；')}`
          : `该节点未提供${MODE_NAMES[mode]}方式。`,
    };
  }
  return { mode, available: true, caps: options.byMode?.[mode] ?? {} };
}

/** 只列出真实可用的方式；卡片按此渲染，不显示不可用的假选项 */
export function availableModes(options: InstanceNodeOptions | undefined): InstanceMode[] {
  return (['native', 'pty', 'docker'] as InstanceMode[]).filter(
    (mode) => modeAvailability(options, mode).available,
  );
}

/** 编辑窗口内可切换的两种原生运行方式；Docker 不参与切换，也不作为可选项出现 */
export const NATIVE_MODES: readonly ['native', 'pty'] = ['native', 'pty'];

export interface ModeChoice extends ModeAvailability {
  label: string;
}

/** 切换选项只按节点真实 modes 判定；能力未读取时两种都不可用并给出原因 */
export function modeSwitchChoices(options: InstanceNodeOptions | undefined): ModeChoice[] {
  return NATIVE_MODES.map((mode) => ({
    ...modeAvailability(options, mode),
    label: MODE_NAMES[mode],
  }));
}

/**
 * 原生运行方式之间的配置转换：只保留目标方式接受的字段。
 * recordLogs 在 wire 上两种方式都支持，按原值保留；切换为 PTY 时去掉限额、
 * CPU 核心、受管 stdin 与 stdin EOF 设置，切回普通进程时去掉终端列行。
 */
export function nativeConfigForMode(
  source: NativeInstanceConfig,
  target: 'native' | 'pty',
): NativeInstanceConfig {
  const next: NativeInstanceConfig = { mode: target, startCommand: source.startCommand };
  if (source.cwd !== undefined) {
    next.cwd = source.cwd;
  }
  if (source.recordLogs !== undefined) {
    next.recordLogs = source.recordLogs;
  }
  if (target === 'pty') {
    if (source.mode === 'pty') {
      if (source.cols !== undefined) {
        next.cols = source.cols;
      }
      if (source.rows !== undefined) {
        next.rows = source.rows;
      }
    }
    return next;
  }
  if (source.mode === 'native') {
    if (source.limits !== undefined) {
      next.limits = source.limits;
    }
    if (source.cpuCores !== undefined) {
      next.cpuCores = source.cpuCores;
    }
    if (source.stopOnStdinEof !== undefined) {
      next.stopOnStdinEof = source.stopOnStdinEof;
    }
    if (source.managedStdin !== undefined) {
      next.managedStdin = source.managedStdin;
    }
  }
  return next;
}

const NO_FEATURES: InstanceFeatures = {
  limits: false,
  udp: false,
  env: false,
  workingDir: false,
  stopInput: false,
  recordLogs: false,
  managedStdin: false,
  cpuCores: false,
  networkMode: false,
};

/**
 * 运行时能力位可能以布尔或模式列表返回（多模式为后续扩展预留）；
 * 只有明确 true 或非空列表才算可用，其余一律视为不支持。
 */
function capabilityOn(value: unknown): boolean {
  if (value === true) {
    return true;
  }
  return Array.isArray(value) && value.length > 0;
}

/** 该方式可用的字段能力；缺省能力按不支持处理，不显示假字段 */
export function featuresForMode(
  options: InstanceNodeOptions | undefined,
  mode: InstanceMode | '',
): InstanceFeatures {
  if (mode === '') {
    return NO_FEATURES;
  }
  const availability = modeAvailability(options, mode);
  const caps = availability.caps;
  if (!availability.available || caps === undefined) {
    return NO_FEATURES;
  }
  const limitsByMode = Array.isArray(options?.limits) && options.limits.includes(mode);
  return {
    limits: caps.limits === true || limitsByMode,
    udp: mode === 'docker' && caps.udp === true,
    env: mode === 'docker' && caps.env === true,
    workingDir: mode === 'docker' && caps.workingDir === true,
    stopInput: (mode === 'pty' && caps.gracefulStop === true) || (mode === 'docker' && caps.stopInput === true),
    recordLogs: mode === 'native',
    // 受管 stdin 只对普通原生进程有意义；节点明确声明能力才算可用
    managedStdin: mode === 'native' && caps.managedStdin === true,
    // CPU 核心绑定按运行时动态能力声明：PTY 不适用，native 与 Docker 各自判断
    cpuCores: (mode === 'native' || mode === 'docker') && capabilityOn(caps.cpuCores),
    networkMode: mode === 'docker' && capabilityOn(caps.networkMode),
  };
}

/** 详情能力表转成编辑表单可用的字段能力；缺省视为不支持 */
export function featuresFromCapabilities(caps?: InstanceCapabilities): InstanceFeatures {
  return {
    limits: caps?.limits === true,
    udp: caps?.ports === true,
    env: caps?.env === true,
    workingDir: caps?.workingDir === true,
    stopInput: caps?.stopInput === true,
    recordLogs: true,
    managedStdin: caps?.managedStdin === true,
    // 详情能力表不带运行时 CPU/网络能力；由编辑弹窗单独读取节点选项补齐
    cpuCores: false,
    networkMode: false,
  };
}

export interface EditFeaturesInput {
  /** 表单当前的目标方式；未识别值按不支持处理 */
  targetMode: string;
  /** 实例已保存的方式 */
  savedMode: string;
  /** 详情里的能力表（后端按已保存方式核实后投影） */
  capabilities?: InstanceCapabilities;
  /** 本次读取到的节点实例选项；未读取或失败时不传 */
  options?: InstanceNodeOptions;
}

/**
 * 编辑弹窗的字段能力：切换方式时只认本次读取到的节点选项；
 * 未切换时沿用详情能力表，运行时动态能力（CPU 核心、Docker 网络）与
 * 同模式普通进程的限额从节点 byMode 补齐。限额以节点按方式的真实声明为准：
 * 本次已读到该方式的 byMode 时，声明 false 就按不支持（权限/能力可变），
 * 只有没读到 byMode 时才用详情能力表兜底。
 */
export function editFieldFeatures(input: EditFeaturesInput): InstanceFeatures {
  const known = (value: string): InstanceMode | '' =>
    value === 'native' || value === 'pty' || value === 'docker' ? value : '';
  const target = known(input.targetMode);
  const saved = known(input.savedMode);
  if (target === '') {
    return NO_FEATURES;
  }
  if ((target === 'native' || target === 'pty') && target !== saved) {
    return featuresForMode(input.options, target);
  }
  if (target === 'docker' && input.options !== undefined) {
    return featuresForMode(input.options, 'docker');
  }
  const mode = saved === '' ? target : saved;
  const byMode = input.options === undefined ? undefined : featuresForMode(input.options, mode);
  const declared = input.options?.byMode?.[mode as InstanceMode] !== undefined;
  const base = featuresFromCapabilities(input.capabilities);
  return {
    ...base,
    limits:
      target === 'native' && declared && byMode !== undefined
        ? byMode.limits === true
        : base.limits,
    cpuCores: byMode?.cpuCores === true,
    networkMode: byMode?.networkMode === true,
  };
}

export function isWindowsOs(os: string | undefined): boolean {
  return /^win/i.test((os ?? '').trim());
}

export function isAbsoluteUnixPath(path: string): boolean {
  return path.startsWith('/') && !path.includes('\0');
}

export function isAbsoluteNodePath(path: string, os?: string): boolean {
  const value = path.trim();
  if (value === '' || value.includes('\0')) {
    return false;
  }
  const windowsStyle = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
  if (isWindowsOs(os)) {
    return windowsStyle;
  }
  if (os === undefined || os.trim() === '') {
    return isAbsoluteUnixPath(value) || windowsStyle;
  }
  return isAbsoluteUnixPath(value);
}

function separatorFor(path: string): string {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/';
}

export function trimTrailingSeparators(path: string): string {
  const value = path.trim();
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) {
    return value;
  }
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed === '' ? value : trimmed;
}

export function joinNodePath(base: string, child: string, os?: string): string {
  const root = trimTrailingSeparators(base);
  const name = child.replace(/^[\\/]+/, '');
  if (root === '') {
    return name;
  }
  if (root === '/') {
    return `/${name}`;
  }
  const separator = os !== undefined && isWindowsOs(os) ? '\\' : separatorFor(root);
  if (root.endsWith('/') || root.endsWith('\\')) {
    return `${root}${name}`;
  }
  return `${root}${separator}${name}`;
}

/** 建议目录：节点起点 + 唯一子目录，不用实例名保证唯一 */
export function suggestInstanceWorkDir(basePath: string, token: string, os?: string): string {
  const base = trimTrailingSeparators(basePath);
  if (base === '') {
    return '';
  }
  const clean = token.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'instance';
  return joinNodePath(base, `instance-${clean}`, os);
}

export function createUniqueToken(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID().replace(/-/g, '').slice(0, 12);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 创建请求编号按 UUID 形状生成；无法读取 crypto 时退回 UUID 形式的随机值 */
export function createRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 宿主目录保存值：保持原值（含尾随空白）时原样提交；已编辑才沿用旧手填 trim。 */
export function submittedHostWorkDir(current: string, original: string): string {
  return current === original ? current : current.trim();
}

export function validateWorkDir(path: string, os?: string): string | undefined {
  const value = path.trim();
  if (value === '') {
    return '请填写实例的工作目录';
  }
  if (!isAbsoluteNodePath(value, os)) {
    return isWindowsOs(os)
      ? '请填写 Windows 绝对路径，例如 C:\\GSM\\instance-a1b2'
      : '请填写绝对路径，例如 /srv/gsm/instance-a1b2';
  }
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) {
    return '不要把文件系统根目录作为实例工作目录';
  }
  return undefined;
}

export function validateBasePath(path: string): string | undefined {
  const value = path.trim();
  if (value === '') {
    return '请填写节点建议目录的起点';
  }
  if (!isAbsoluteNodePath(value)) {
    return '请填写绝对路径，例如 /srv/gsm 或 D:\\GSM';
  }
  return undefined;
}

export interface PathCrumb {
  label: string;
  path: string;
}

/** 由路径文本生成面包屑；后端给了 parentPath 时以它为准 */
export function pathCrumbs(path: string, os?: string): PathCrumb[] {
  const value = path.trim();
  if (value === '') {
    return [];
  }
  const windows = isWindowsOs(os) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  if (windows) {
    const unc = /^\\\\[^\\]+\\[^\\]+/.exec(value);
    if (unc !== null) {
      const root = unc[0];
      const rest = value.slice(root.length).split(/[\\/]+/).filter(Boolean);
      const crumbs: PathCrumb[] = [{ label: root, path: root }];
      let current = root;
      for (const part of rest) {
        current = `${current}\\${part}`;
        crumbs.push({ label: part, path: current });
      }
      return crumbs;
    }
    const drive = /^([A-Za-z]:)[\\/]?/.exec(value);
    if (drive === null) {
      return [{ label: value, path: value }];
    }
    const root = `${drive[1]}\\`;
    const rest = value.slice(drive[0].length).split(/[\\/]+/).filter(Boolean);
    const crumbs: PathCrumb[] = [{ label: root, path: root }];
    let current = root;
    for (const part of rest) {
      current = `${current}${part}`;
      crumbs.push({ label: part, path: current });
      current = `${current}\\`;
    }
    return crumbs;
  }
  const parts = value.split('/').filter(Boolean);
  const crumbs: PathCrumb[] = [{ label: '/', path: '/' }];
  let current = '';
  for (const part of parts) {
    current = `${current}/${part}`;
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

export function childDirectoryPath(current: string, name: string, os?: string): string {
  return joinNodePath(current, name, os);
}

export function parentDirectoryPath(path: string, os?: string): string | undefined {
  const crumbs = pathCrumbs(path, os);
  if (crumbs.length <= 1) {
    return undefined;
  }
  return crumbs[crumbs.length - 2].path;
}

/** 目录预览接口只返回目录；过滤空名称，避免渲染不可用的行 */
export function directoryEntries(entries: InstanceDirectoryEntry[] | undefined): InstanceDirectoryEntry[] {
  return (entries ?? []).filter((entry) => entry.name.trim() !== '' && entry.path.trim() !== '');
}

/**
 * 目录分页只合并同一路径与同一授权代次的续页。
 * 路径或 generation 变化时返回新页，绝不把两段目录拼在一起。
 */
export function mergeDirectoryPage<T extends { path: string; generation?: string; entries: InstanceDirectoryEntry[] }>(
  previous: T | undefined,
  next: T,
  append: boolean,
): T {
  if (!append || previous === undefined) {
    return next;
  }
  const samePath = trimTrailingSeparators(previous.path) === trimTrailingSeparators(next.path);
  const sameGeneration = (previous.generation ?? '') === (next.generation ?? '');
  if (!samePath || !sameGeneration) {
    return next;
  }
  return { ...next, entries: [...previous.entries, ...next.entries] };
}

export interface PortDraft {
  hostIp: string;
  hostPort: string;
  containerPort: string;
  protocol: 'tcp' | 'udp';
  /** 由面板从节点端口池自动分配宿主端口；为 true 时提交不带 hostPort */
  autoHostPort?: boolean;
}

export interface MountDraft {
  source: string;
  useWorkDir?: boolean;
  target: string;
  readOnly: boolean;
}

export interface EnvDraft {
  key: string;
  value: string;
}

export interface ConfigDraft {
  startCommand: string;
  recordLogs: boolean;
  /** 普通原生进程的受管 stdin（定时任务发送命令用）；PTY 与 Docker 不适用 */
  managedStdin: boolean;
  cols: string;
  rows: string;
  image: string;
  ports: PortDraft[];
  mounts: MountDraft[];
  env: EnvDraft[];
  workingDir: string;
  cpuMillicores: string;
  memoryMiB: string;
  taskLimit: string;
  /** 绑定的 CPU 核心序号文本，空格分隔（例如 0 2 4）；保留原文便于连续输入 */
  cpuCores: string;
  /** Docker 网络类型；节点声明该能力时才提交，缺省按 bridge */
  networkMode: DockerNetworkMode;
  /** 运行环境（仅原生/PTY）：空串不指定，'keep' 保持原绑定，其它为节点 JDK UUID */
  environmentId: string;
  stopInput: string;
}

export function emptyConfigDraft(): ConfigDraft {
  return {
    startCommand: '',
    recordLogs: true,
    managedStdin: false,
    cols: '',
    rows: '',
    image: '',
    ports: [],
    mounts: [],
    env: [],
    workingDir: '',
    cpuMillicores: '',
    memoryMiB: '',
    taskLimit: '',
    cpuCores: '',
    networkMode: 'bridge',
    environmentId: '',
    stopInput: '',
  };
}

/** CPU 核心表格与提交共用的解析结果；空文本表示不设置（不是 0 号核） */
export interface CpuCoresParse {
  ok: boolean;
  error?: string;
  /** undefined 表示文本为空、不设置；空数组表示显式解除绑定 */
  cores?: number[];
}

/**
 * 解析空格分隔的 CPU 核心序号：非负整数，去重并按升序归整。
 * 空文本返回 undefined（不设置）；非法项说明是哪一项无法识别。
 */
export function parseCpuCoresText(text: string): CpuCoresParse {
  const value = text.trim();
  if (value === '') {
    return { ok: true };
  }
  const cores: number[] = [];
  for (const token of value.split(/\s+/)) {
    if (!/^\d+$/.test(token)) {
      return {
        ok: false,
        error: `CPU 核心必须是空格分隔的非负整数，例如 0 2 4；「${token}」不是有效序号。`,
      };
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed) || parsed > 65535) {
      return {
        ok: false,
        error: `CPU 核心序号「${token}」超出 0–65535 的范围；请填写节点上真实存在的核心序号。`,
      };
    }
    cores.push(parsed);
  }
  return { ok: true, cores: Array.from(new Set(cores)).sort((left, right) => left - right) };
}

/**
 * 编辑时的核心提交值：清空原有绑定要显式提交空数组，未绑定过的实例则省略该字段。
 * 不把「未设置」和「解除绑定」混成同一个请求。
 */
export function cpuCoresSubmission(original: number[] | undefined, text: string): CpuCoresParse {
  const parsed = parseCpuCoresText(text);
  if (!parsed.ok || parsed.cores !== undefined) {
    return parsed;
  }
  return (original ?? []).length > 0 ? { ok: true, cores: [] } : { ok: true };
}

/** 把核心绑定写进配置：undefined 表示不提交该字段 */
export function withCpuCores<T extends InstanceConfig>(config: T, cores: number[] | undefined): T {
  const next: InstanceConfig = { ...config };
  if (cores === undefined) {
    delete next.cpuCores;
  } else {
    next.cpuCores = cores;
  }
  return next as T;
}

/** 核心绑定的展示文本；未绑定与空数组都写「未绑定」，不填 0 号核 */
export function cpuCoresLabel(cores: number[] | undefined): string {
  const list = (cores ?? []).filter((core) => Number.isInteger(core) && core >= 0);
  return list.length === 0 ? '未绑定' : list.join('、');
}

/** 核心数字数组转回输入框文本 */
export function cpuCoresText(cores: number[] | undefined): string {
  return (cores ?? []).filter((core) => Number.isInteger(core) && core >= 0).join(' ');
}

/** Docker 网络类型的展示口径：缺省等价 bridge，host 说明端口映射不生效 */
export function networkModeLabel(mode: string | undefined): string {
  const value = (mode ?? '').trim();
  if (value === 'host') {
    return 'host（主机网络，端口映射不生效）';
  }
  if (value === 'bridge') {
    return 'bridge（桥接网络）';
  }
  return value === '' ? 'bridge（桥接网络，默认）' : `${value}（未识别的网络类型）`;
}

/**
 * host 主机网络不允许端口映射（面板后端同样拒绝）。
 * 不静默丢弃已有端口：保留端口行，只阻止提交并给出恢复方式。
 */
export const DOCKER_HOST_PORTS_CONFLICT =
  '当前为 host 主机网络，不允许端口映射；请先删除全部端口映射，或把网络类型切回桥接后再保存。';

/** 已有配置的 host + 端口冲突检查；桥接、未设置或非 Docker 通过 */
export function validateDockerNetwork(config: InstanceConfig | undefined): string | undefined {
  if (config === undefined || config.mode !== 'docker') {
    return undefined;
  }
  return config.networkMode === 'host' && (config.ports ?? []).length > 0
    ? DOCKER_HOST_PORTS_CONFLICT
    : undefined;
}

/**
 * 校验核心输入文本；只在 native/docker 且节点声明能力时使用。
 * 节点未声明能力时不渲染也不提交该字段，残留文本不阻塞提交、也不假装生效。
 */
export function validateCpuCoresText(text: string, supported: boolean): string | undefined {
  if (!supported) {
    return undefined;
  }
  const parsed = parseCpuCoresText(text);
  return parsed.ok ? undefined : parsed.error;
}

export function memoryMiBText(bytes: string | undefined): string {
  if (bytes === undefined || bytes.trim() === '') {
    return '';
  }
  try {
    const value = BigInt(bytes.trim());
    if (value <= 0n) {
      return '';
    }
    return (value / (1024n * 1024n)).toString();
  } catch {
    const number = Number(bytes);
    return Number.isFinite(number) && number > 0 ? String(Math.round(number / (1024 * 1024))) : '';
  }
}

/** 草稿 → 共用参数表单的受控值（InstanceConfig） */
export function configValueFromDraft(mode: InstanceMode, config: ConfigDraft): InstanceConfig {
  if (mode === 'docker') {
    const env: Record<string, string> = {};
    for (const item of config.env) {
      const key = item.key.trim();
      if (key !== '') {
        env[key] = item.value;
      }
    }
    return {
      mode: 'docker',
      image: config.image,
      startCommand: config.startCommand,
      ports: config.ports.map((port) => ({
        ...(port.autoHostPort === true
          ? {}
          : { hostPort: Number(port.hostPort) || 0 }),
        containerPort: Number(port.containerPort) || 0,
        ...(port.hostIp.trim() === '' ? {} : { hostIp: port.hostIp.trim() }),
        ...(port.protocol === 'udp' ? { protocol: 'udp' as const } : {}),
        ...(port.autoHostPort === true ? { autoHostPort: true } : {}),
      })),
      mounts: config.mounts.map((mount) => ({
        ...(mount.useWorkDir ? { useWorkDir: true } : { source: mount.source }),
        target: mount.target,
        ...(mount.readOnly ? { readOnly: true } : {}),
      })),
      ...(buildLimits(config) === undefined ? {} : { limits: buildLimits(config) }),
      ...(Object.keys(env).length === 0 ? {} : { env }),
      ...(config.workingDir.trim() === '' ? {} : { workingDir: config.workingDir }),
      // 只在非默认值出现，保持 bridge 等价于省略该字段
      ...(config.networkMode === 'host' ? { networkMode: 'host' as const } : {}),
    };
  }
  return {
    mode: mode === 'pty' ? 'pty' : 'native',
    startCommand: config.startCommand,
    ...(mode === 'native' ? { recordLogs: config.recordLogs } : {}),
    // 受管 stdin 只属于普通原生进程；PTY 与 Docker 的表单值不带该字段
    ...(mode === 'native' && config.managedStdin ? { managedStdin: true } : {}),
    ...(buildLimits(config) === undefined ? {} : { limits: buildLimits(config) }),
    ...(mode === 'pty'
      ? {
          cols: parsePositive(config.cols, 65535),
          rows: parsePositive(config.rows, 65535),
        }
      : {}),
  };
}

/** 共用参数表单的受控值 → 草稿；保留 stopInput 等表单外字段 */
export function configDraftFromValue(
  mode: InstanceMode,
  value: InstanceConfig,
  previous: ConfigDraft,
): ConfigDraft {
  if (mode === 'docker' && value.mode === 'docker') {
    return {
      ...previous,
      image: value.image,
      startCommand: value.startCommand ?? '',
      ports: value.ports.map((port) => ({
        hostIp: port.hostIp ?? '',
        hostPort: port.hostPort === undefined ? '' : String(port.hostPort),
        containerPort: String(port.containerPort),
        protocol: port.protocol === 'udp' ? 'udp' : 'tcp',
        autoHostPort: port.autoHostPort === true,
      })),
      mounts: value.mounts.map((mount) => ({
        source: mount.source ?? '',
        useWorkDir: mount.useWorkDir === true,
        target: mount.target,
        readOnly: mount.readOnly === true,
      })),
      env: Object.entries(value.env ?? {}).map(([key, envValue]) => ({ key, value: envValue })),
      workingDir: value.workingDir ?? '',
      cpuMillicores:
        value.limits?.cpuMillicores === undefined ? '' : String(value.limits.cpuMillicores),
      memoryMiB: memoryMiBText(value.limits?.memoryBytes),
      taskLimit: value.limits?.taskLimit === undefined ? '' : String(value.limits.taskLimit),
      networkMode: value.networkMode === 'host' ? 'host' : 'bridge',
      stopInput: previous.stopInput,
    };
  }
  if (mode !== 'docker' && value.mode !== 'docker') {
    return {
      ...previous,
      startCommand: value.startCommand,
      recordLogs: value.recordLogs !== false,
      managedStdin: mode === 'native' && value.managedStdin === true,
      cols: value.cols === undefined ? previous.cols : String(value.cols),
      rows: value.rows === undefined ? previous.rows : String(value.rows),
      cpuMillicores:
        value.limits?.cpuMillicores === undefined ? '' : String(value.limits.cpuMillicores),
      memoryMiB: memoryMiBText(value.limits?.memoryBytes),
      taskLimit: value.limits?.taskLimit === undefined ? '' : String(value.limits.taskLimit),
      stopInput: previous.stopInput,
    };
  }
  return previous;
}

/** suggested=节点建议目录；preview=目录预览选中；manual=手填（视图由 workDirView 决定） */
export type WorkDirSource = 'suggested' | 'preview' | 'manual';

export interface WizardDraft {
  nodeId: string;
  mode: InstanceMode | '';
  name: string;
  workDir: string;
  workDirSource: WorkDirSource;
  /** file=授权根内文件视图路径；host=节点宿主绝对路径。省略时按历史来源推断 */
  workDirView?: DirectoryViewMode;
  /** 文件视图随请求回送的授权代次 */
  directoryGeneration?: string;
  createDirectory: boolean;
  config: ConfigDraft;
  /** 磁盘配额输入原文（MB）；空串表示不限制，提交时按当前节点/方式资格解析 */
  storageQuotaMb: string;
  /** 可选游戏预设 ID；空串表示通用，仅作为 Panel 元数据提交 */
  gamePresetId: string;
  memberIds: string[];
  expiresAt?: Date;
  autoDelete: boolean;
  deleteAfterDays: string;
}

export function newWizardDraft(): WizardDraft {
  return {
    nodeId: '',
    mode: '',
    name: '',
    workDir: '',
    workDirSource: 'suggested',
    workDirView: 'host',
    createDirectory: false,
    config: emptyConfigDraft(),
    storageQuotaMb: '',
    gamePresetId: '',
    memberIds: [],
    autoDelete: false,
    deleteAfterDays: String(DEFAULT_DELETE_DAYS),
  };
}

/** 草稿的目录视图；旧草稿没有该字段时按来源推断，保证旧测试与旧数据仍按宿主路径解释。 */
export function workDirViewOf(draft: Pick<WizardDraft, 'workDirView' | 'workDirSource'>): DirectoryViewMode {
  // 预览选择天然属于文件视图；切到宿主视图会同时把来源改为手填，不会与这里冲突。
  if (draft.workDirSource === 'preview') {
    return 'file';
  }
  if (draft.workDirView === 'file' || draft.workDirView === 'host') {
    return draft.workDirView;
  }
  return 'host';
}

export interface WorkDirViewSwitch {
  draft: WizardDraft;
  /** 原路径未保留（清空或回退建议）；界面须提示并清除创建勾选 */
  reset: boolean;
  /** 共享提示文案；reset 时必有 */
  notice?: string;
}

/**
 * 切换文件视图与宿主视图。复用 `switchDirectoryView` 的唯一规则：
 * file → host 只在代次与 Options 当前代次一致时确定性转换，否则清空并要求手填；
 * host → file 在根内映射，根外/根路径回退建议路径。
 */
export function draftWithWorkDirView(
  draft: WizardDraft,
  view: DirectoryViewMode,
  options: InstanceNodeOptions | undefined,
): WorkDirViewSwitch {
  const current = workDirViewOf(draft);
  if (view === current) {
    return { draft, reset: false };
  }
  const switched = switchDirectoryView(
    { path: draft.workDir, view: current, generation: draft.directoryGeneration },
    view,
    options,
  );
  const nextDraft: WizardDraft = {
    ...draft,
    workDir: switched.path,
    workDirView: switched.view,
    workDirSource: 'manual',
    directoryGeneration: switched.generation,
    // 旧路径被清空或回退时不能继续带着创建意图；确定性转换时保留用户原勾选。
    createDirectory:
      switched.reset || switched.path === '' ? false : draft.createDirectory,
  };
  return {
    draft: nextDraft,
    reset: switched.reset,
    notice: directoryViewSwitchNotice(switched),
  };
}

/** 用户手填目录：不因后台 Options 刷新而静默改用新代次；切视图或重新选择才确认。 */
export function draftWithManualWorkDirInput(draft: WizardDraft, path: string): WizardDraft {
  const view = workDirViewOf(draft);
  return {
    ...draft,
    workDir: path,
    workDirSource: 'manual',
    workDirView: view,
    directoryGeneration: view === 'file' ? draft.directoryGeneration : undefined,
    createDirectory: draft.workDirSource === 'manual' ? draft.createDirectory : false,
  };
}

/** 当前视图可用的建议目录：file 只读 suggestedFilePath，host 只读 suggestedPath。 */
export function suggestedWorkDirFor(
  view: DirectoryViewMode,
  options: InstanceNodeOptions | undefined,
): string {
  if (view === 'file') {
    return directoryRootOf(options) === undefined ? '' : (suggestedFilePathOf(options) ?? '');
  }
  return options?.suggestedPath ?? '';
}

export type FieldErrors = Record<string, string>;

export interface StepContext {
  options?: InstanceNodeOptions;
  nodeOs?: string;
  now?: Date;
  /** 目标节点声明 Runner 可绑定 JDK；缺省视为不可绑定，不提交新绑定 */
  javaBindable?: boolean;
}

export function hasErrors(errors: FieldErrors): boolean {
  return Object.keys(errors).length > 0;
}

export function validateInstanceName(name: string): string | undefined {
  const value = name.trim();
  if (value === '') {
    return '请填写实例名称';
  }
  if (Array.from(value).length > 64) {
    return '实例名称最多 64 个字符';
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) {
    return '实例名称不能包含控制字符';
  }
  return undefined;
}

export function isIpAddress(value: string): boolean {
  const text = value.trim();
  if (text === '') {
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    return text.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  // IPv6：最多 8 组十六进制，允许一次 :: 压缩
  if (!/^[0-9A-Fa-f:]+$/.test(text) || !text.includes(':')) {
    return false;
  }
  const doubleIndex = text.indexOf('::');
  if (doubleIndex !== -1 && text.indexOf('::', doubleIndex + 1) !== -1) {
    return false;
  }
  const head = doubleIndex === -1 ? text.split(':') : text.slice(0, doubleIndex).split(':').filter(Boolean);
  const tail = doubleIndex === -1 ? [] : text.slice(doubleIndex + 2).split(':').filter(Boolean);
  const groups = [...head, ...tail];
  const embeddedIpv4 = groups.length > 0 && /^\d{1,3}(\.\d{1,3}){3}$/.test(groups[groups.length - 1]);
  const hexGroups = embeddedIpv4 ? groups.slice(0, -1) : groups;
  if (embeddedIpv4 && !isIpAddress(groups[groups.length - 1])) {
    return false;
  }
  if (!hexGroups.every((part) => /^[0-9A-Fa-f]{1,4}$/.test(part))) {
    return false;
  }
  const total = hexGroups.length + (embeddedIpv4 ? 2 : 0);
  return doubleIndex === -1 ? total === 8 : total < 8;
}

function parsePort(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return undefined;
  }
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

function parsePositive(value: string, max?: number): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return undefined;
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  if (max !== undefined && parsed > max) {
    return undefined;
  }
  return parsed;
}

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 单独一行精确的 ^C 表示 Ctrl+C；行内出现的 ^C 不转换 */
export const STOP_INPUT_CTRL_C_LINE = '^C';

/** 单独一行 ^C 对应的控制码（ETX），不补回车 */
const STOP_INPUT_CTRL_C = '\u0003';

/**
 * 停止命令实际发送的文本：单独一行 ^C 只写一个 Ctrl+C 控制码且不补回车，
 * 其余行按终端回车结束。面板后端负责同一份转换，这里按同一规则计算字节上限。
 */
export function stopInputSentText(value: string): string {
  if (value === '') {
    return '';
  }
  const normalized = value.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let sent = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === STOP_INPUT_CTRL_C_LINE) {
      sent += STOP_INPUT_CTRL_C;
      continue;
    }
    sent += line.replace(/\r$/, '');
    if (index < lines.length - 1 || !normalized.endsWith('\n')) {
      sent += '\r';
    }
  }
  return sent;
}

/** 按停机时的回车与控制码转换校验，但保存原文。 */
export function validateStopInput(value: string): string | undefined {
  if (value === '') return undefined;
  if (value.includes('\0')) return '停止命令不能包含空字符。';
  if (utf8Length(value) > 4096 || utf8Length(stopInputSentText(value)) > 4096) {
    return '停止命令原文和发送（单独一行 ^C 转 Ctrl+C 控制码、其余行补回车）后的 UTF-8 内容均不能超过 4096 字节。';
  }
  return undefined;
}

/** 旧 Docker 节点只允许保留原值或清空，不能设置新命令。 */
export function validateEditStopInput(value: string, original: string, supported: boolean): string | undefined {
  if (!supported && value !== '' && value !== original) {
    return '当前节点不支持设置停止命令；请保留原命令、清空，或更新节点插件。';
  }
  return validateStopInput(value);
}

export function editStopInputValue(mode: string, value: string): string | undefined {
  return mode === 'pty' || mode === 'docker' ? value : undefined;
}

/** 创建向导第 4 步：名称与运行参数；不通过时返回字段级错误 */
export function validateConfigDraft(
  mode: InstanceMode | '',
  name: string,
  config: ConfigDraft,
  features: InstanceFeatures,
  workDir: string,
  _nodeOs?: string,
  workDirSource: WorkDirSource = 'manual',
): FieldErrors {
  const errors: FieldErrors = {};
  const nameError = validateInstanceName(name);
  if (nameError !== undefined) {
    errors.name = nameError;
  }
  if (mode === '') {
    errors.mode = '请先选择运行方式';
    return errors;
  }

  if ((mode === 'pty' || mode === 'docker') && features.stopInput) {
    const stopError = validateStopInput(config.stopInput);
    if (stopError !== undefined) errors.stopInput = stopError;
  } else if (mode === 'docker' && config.stopInput !== '') {
    errors.stopInput = '当前节点不支持停止命令；请清空命令或更新节点插件。';
  }

  // CPU 核心绑定按运行时能力开放：PTY 不适用，native 与 Docker 各自核对
  if (mode === 'native' || mode === 'docker') {
    const cpuError = validateCpuCoresText(config.cpuCores, features.cpuCores === true);
    if (cpuError !== undefined) errors.cpuCores = cpuError;
  }

  if (mode === 'docker') {
    const image = config.image.trim();
    if (image === '') {
      errors.image = '请填写节点上已有的镜像';
    } else if (/\s/.test(image) || image.includes('\0')) {
      errors.image = '镜像名不能包含空格或空字符';
    }
    if (config.startCommand.includes('\0')) {
      errors.startCommand = '启动命令不能包含空字符';
    }
    config.ports.forEach((port, index) => {
      if (port.protocol === 'udp' && !features.udp) {
        errors[`ports.${index}.protocol`] = '该节点不支持 UDP 端口映射';
      }
      if (port.autoHostPort !== true && parsePort(port.hostPort) === undefined) {
        errors[`ports.${index}.hostPort`] = '宿主端口必须是 1–65535 的整数';
      }
      if (parsePort(port.containerPort) === undefined) {
        errors[`ports.${index}.containerPort`] = port.autoHostPort === true
          ? '自动分配需要填写容器端口（1–65535），变量编号取自它'
          : '容器端口必须是 1–65535 的整数';
      }
      if (port.hostIp.trim() !== '' && !isIpAddress(port.hostIp)) {
        errors[`ports.${index}.hostIp`] = '主机地址必须是 IP 地址，留空表示不绑定指定地址';
      }
    });
    const seenPorts = new Set<string>();
    config.ports.forEach((port, index) => {
      const auto = port.autoHostPort === true;
      const key = auto
        ? `auto|${port.containerPort.trim()}|${port.protocol}`
        : `${port.hostIp.trim()}|${port.hostPort.trim()}|${port.protocol}`;
      if (seenPorts.has(key)) {
        errors[`ports.${index}.${auto ? 'containerPort' : 'hostPort'}`] = auto
          ? '同一容器端口的同协议映射只能启用一次自动分配；额外映射请手动填写宿主端口'
          : '同一主机地址、端口和协议重复映射';
      }
      seenPorts.add(key);
    });
    config.mounts.forEach((mount, index) => {
      if (!mount.useWorkDir && !isAbsoluteUnixPath(mount.source.trim())) {
        errors[`mounts.${index}.source`] = '挂载来源必须是宿主上的绝对 Unix 路径';
      }
      if (!isAbsoluteUnixPath(mount.target.trim())) {
        errors[`mounts.${index}.target`] = '容器内路径必须是绝对 Unix 路径';
      }
    });
    const normalizedWorkDir = trimTrailingSeparators(workDir);
    if (
      normalizedWorkDir !== '' &&
      !config.mounts.some((mount) => mount.useWorkDir ||
        (workDirSource !== 'preview' && trimTrailingSeparators(mount.source.trim()) === normalizedWorkDir))
    ) {
      errors.mounts = '请把工作目录添加为持久数据挂载，否则数据不会保留在宿主目录';
    }
    const seenTargets = new Set<string>();
    config.mounts.forEach((mount, index) => {
      const target = trimTrailingSeparators(mount.target.trim());
      if (target !== '' && seenTargets.has(target)) {
        errors[`mounts.${index}.target`] = '容器内挂载路径重复';
      }
      seenTargets.add(target);
    });
    if (features.env) {
      const seenEnv = new Set<string>();
      config.env.forEach((env, index) => {
        const key = env.key.trim();
        if (key === '') {
          errors[`env.${index}.key`] = '环境变量名不能为空';
        } else if (key.includes('=') || key.includes('\0')) {
          errors[`env.${index}.key`] = '环境变量名不能包含等号或空字符';
        } else if (seenEnv.has(key)) {
          errors[`env.${index}.key`] = '环境变量名重复';
        }
        seenEnv.add(key);
        if (env.value.includes('\0')) {
          errors[`env.${index}.value`] = '环境变量值不能包含空字符';
        }
      });
    }
    if (features.workingDir && config.workingDir.trim() !== '' && !isAbsoluteUnixPath(config.workingDir.trim())) {
      errors.workingDir = '容器内工作目录必须是绝对 Unix 路径，留空表示保留镜像默认';
    }
    if (features.limits) {
      const limitErrors = validateLimits(config, mode);
      Object.assign(errors, limitErrors);
    }
    // host 不允许端口映射：只阻止提交，端口行原样保留由用户处置
    if (features.networkMode === true && config.networkMode === 'host' && config.ports.length > 0) {
      errors.networkMode = DOCKER_HOST_PORTS_CONFLICT;
    }
    return errors;
  }

  if (config.startCommand.trim() === '') {
    errors.startCommand = '请填写启动命令';
  } else if (config.startCommand.includes('\0')) {
    errors.startCommand = '启动命令不能包含空字符';
  }
  if (mode === 'native' && features.limits) {
    Object.assign(errors, validateLimits(config, mode));
  }
  if (workDir.trim() === '') {
    errors.workDir = '请先在「工作目录」步骤填写目录';
  }
  return errors;
}

export function validateEditConfig(
  config: InstanceConfig,
  name: string,
  features: InstanceFeatures,
  workDir: string,
  workDirSource: WorkDirSource,
): FieldErrors {
  const errors = validateConfigDraft(
    config.mode, name, configDraftFromValue(config.mode, config, emptyConfigDraft()),
    features, workDir, undefined, workDirSource,
  );
  return Object.fromEntries(Object.entries(errors).filter(([key]) =>
    key === 'startCommand' || key === 'mounts' || key.startsWith('mounts.'),
  ));
}

/** 草稿里的 CPU 仍是毫核整数文本；Docker 与原生/PTY 的范围和错误文案由共享规则决定。 */
function validateLimits(config: ConfigDraft, mode: InstanceMode): FieldErrors {
  const errors: FieldErrors = {};
  const cpuError = cpuLimitError(mode, config.cpuMillicores);
  if (cpuError !== undefined) {
    errors.cpuMillicores = cpuError;
  }
  const memoryError = memoryLimitError(mode, config.memoryMiB);
  if (memoryError !== undefined) {
    errors.memoryMiB = memoryError;
  }
  const taskError = taskLimitError(config.taskLimit);
  if (taskError !== undefined) {
    errors.taskLimit = taskError;
  }
  return errors;
}

export function hasResourceLimits(config: ConfigDraft): boolean {
  return (
    config.cpuMillicores.trim() !== '' ||
    config.memoryMiB.trim() !== '' ||
    config.taskLimit.trim() !== ''
  );
}

function buildLimits(config: ConfigDraft): InstanceLimits | undefined {
  const limits: InstanceLimits = {};
  const cpu = parsePositive(config.cpuMillicores);
  const memory = parsePositive(config.memoryMiB, 1_048_576);
  const tasks = parsePositive(config.taskLimit);
  if (cpu !== undefined) {
    limits.cpuMillicores = cpu;
  }
  if (memory !== undefined) {
    // Agent 契约用十进制字节字符串，避免超过 JS 安全整数
    limits.memoryBytes = (BigInt(memory) * 1024n * 1024n).toString();
  }
  if (tasks !== undefined) {
    limits.taskLimit = tasks;
  }
  return Object.keys(limits).length === 0 ? undefined : limits;
}

/**
 * 内存限额按 MiB 回写：已保存的字节数不是整 MiB、而界面显示值没变时保留原始字节，
 * 避免只因为显示取整就把用户保存的限额悄悄改掉。
 */
export function memoryBytesFromMiB(mib: number, saved?: string): string {
  if (saved !== undefined) {
    const bytes = Number(saved);
    if (Number.isFinite(bytes) && Math.round(bytes / (1024 * 1024)) === mib) {
      return saved;
    }
  }
  return (BigInt(Math.trunc(mib)) * 1024n * 1024n).toString();
}

/** 组装 Agent 的配置形状；只提交所选方式与能力允许的字段 */export function buildInstanceConfig(
  mode: InstanceMode,
  config: ConfigDraft,
  features: InstanceFeatures,
  workDir: string,
): InstanceConfig {
  if (mode === 'docker') {
    const env: Record<string, string> = {};
    if (features.env) {
      for (const item of config.env) {
        const key = item.key.trim();
        if (key !== '') {
          env[key] = item.value;
        }
      }
    }
    const limits = features.limits ? buildLimits(config) : undefined;
    const cores = features.cpuCores === true ? parseCpuCoresText(config.cpuCores).cores : undefined;
    return {
      mode: 'docker',
      image: config.image.trim(),
      startCommand: config.startCommand,
      ports: config.ports.map((port) => ({
        ...(port.autoHostPort === true ? {} : { hostPort: Number(port.hostPort.trim()) }),
        containerPort: Number(port.containerPort.trim()),
        ...(port.hostIp.trim() === '' ? {} : { hostIp: port.hostIp.trim() }),
        ...(port.protocol === 'udp' ? { protocol: 'udp' as const } : {}),
        ...(port.autoHostPort === true ? { autoHostPort: true } : {}),
      })),
      mounts: config.mounts.map((mount) => ({
        ...(mount.useWorkDir ? { useWorkDir: true } : { source: mount.source.trim() }),
        target: mount.target.trim(),
        ...(mount.readOnly ? { readOnly: true } : {}),
      })),
      ...(limits === undefined ? {} : { limits }),
      ...(features.env && Object.keys(env).length > 0 ? { env } : {}),
      ...(features.workingDir && config.workingDir.trim() !== ''
        ? { workingDir: config.workingDir.trim() }
        : {}),
      ...(cores === undefined ? {} : { cpuCores: cores }),
      // 节点声明网络类型能力时才提交所选值；未声明的旧节点不提交，避免伪造 host
      ...(features.networkMode === true ? { networkMode: config.networkMode } : {}),
    };
  }

  const limits = mode === 'native' && features.limits ? buildLimits(config) : undefined;
  const cores = mode === 'native' && features.cpuCores === true
    ? parseCpuCoresText(config.cpuCores).cores
    : undefined;
  return {
    mode,
    startCommand: config.startCommand,
    ...(workDir.trim() === '' ? {} : { cwd: workDir.trim() }),
    ...(mode === 'native' ? { recordLogs: config.recordLogs } : {}),
    // 节点声明能力时显式提交 true/false：取消勾选即明确清除；PTY、Docker 与旧节点不出现该字段
    ...(mode === 'native' && features.managedStdin === true
      ? { managedStdin: config.managedStdin === true }
      : {}),
    ...(limits === undefined ? {} : { limits }),
    // PTY 不适用核心绑定；未填写时省略该字段
    ...(cores === undefined ? {} : { cpuCores: cores }),
  };
}

/** 第 1 步：节点已选且能力已读取；第 2 步：方式可用 */
export function validateWizardStep(
  step: number,
  draft: WizardDraft,
  context: StepContext = {},
): FieldErrors {
  const errors: FieldErrors = {};
  if (step === 1) {
    if (draft.nodeId.trim() === '') {
      errors.nodeId = '请选择一个节点';
    } else if (context.options === undefined) {
      errors.nodeId = '节点能力尚未读取成功，请重试后再继续';
    } else if (availableModes(context.options).length === 0) {
      errors.nodeId = '该节点当前没有可用的实例提供方，请换一个节点';
    }
  }
  if (step === 2) {
    if (draft.mode === '') {
      errors.mode = '请选择一种运行方式';
    } else {
      const availability = modeAvailability(context.options, draft.mode);
      if (!availability.available) {
        errors.mode = availability.reason ?? '该运行方式当前不可用';
      }
    }
  }
  if (step === 3) {
    const options = context.options;
    const view = workDirViewOf(draft);
    const root = directoryRootOf(options);
    const nodeOs = context.nodeOs ?? options?.os;
    const linux = /^linux/i.test((nodeOs ?? '').trim());
    if (view === 'file') {
      const generation = (draft.directoryGeneration ?? '').trim();
      const current = (options?.directoryGeneration ?? '').trim();
      if (options !== undefined && options.directoryBinding !== true) {
        errors.workDir = '目录预览依赖的文件绑定能力已不可用，请重新选择或改填已有宿主绝对路径';
      } else if (draft.workDir.trim() === '') {
        errors.workDir = '请选择或填写授权根内的工作目录';
      } else if (root !== undefined) {
        const pathError = validateVirtualDirectory(draft.workDir);
        if (pathError !== undefined) {
          errors.workDir = pathError;
        }
      } else if (linux) {
        // 旧版 Options 不返回根上下文；显式选择的预览代次仍可交给后端核实，不在这里伪造宿主映射。
        if (generation === '') {
          errors.workDir =
            '节点授权根当前不可核实，也没有可用的目录授权代次；请重新读取节点能力，或改用宿主绝对路径（高级）';
        } else {
          const pathError = validateVirtualDirectory(draft.workDir);
          if (pathError !== undefined) {
            errors.workDir = pathError;
          }
        }
      } else {
        // Windows 的文件视图仍是节点绝对路径，保持既有规则
        const pathError = validateWorkDir(draft.workDir, nodeOs);
        if (pathError !== undefined) {
          errors.workDir = pathError;
        }
      }
      if (errors.workDir === undefined) {
        if (generation === '') {
          errors.workDir = '目录视图缺少授权代次，请重新选择目录或重新读取节点能力';
        } else if (current !== '' && generation !== current) {
          errors.workDir = '节点文件授权代次已变化，请重新选择目录，或改用宿主绝对路径（高级）';
        }
      }
    } else {
      const workDirError = validateWorkDir(draft.workDir, nodeOs);
      if (workDirError !== undefined) {
        errors.workDir = workDirError;
      }
      // 建议目录是尚未创建的新目录；节点没有目录绑定能力时后端不会核实它是否存在，不能直接提交。
      if (errors.workDir === undefined && options !== undefined && options.directoryBinding !== true) {
        if (draft.workDirSource === 'suggested') {
          errors.workDir =
            '建议目录尚未创建，且当前节点不能创建目录；请改填节点上已有的宿主绝对路径，或恢复节点目录能力后再继续';
        } else if (draft.createDirectory) {
          errors.workDir =
            '当前节点不能创建目录；请取消勾选「提交时创建该目录」并确认该路径已存在，或恢复节点目录能力后再提交';
        }
      }
    }
  }
  if (step === 4) {
    const features = featuresForMode(context.options, draft.mode);
    Object.assign(
      errors,
      validateConfigDraft(
        draft.mode,
        draft.name,
        draft.config,
        features,
        draft.workDir,
        context.nodeOs,
        workDirViewOf(draft) === 'file' ? 'preview' : 'manual',
      ),
    );
    if (storageQuotaModeSupported(context.options, draft.mode)) {
      const quota = parseStorageQuotaMb(draft.storageQuotaMb);
      if (!quota.ok) {
        errors.storageQuotaMb = quota.error;
      }
    }
  }
  if (step === 5) {
    const now = context.now ?? new Date();
    for (const [index, memberId] of draft.memberIds.entries()) {
      const value = memberId.trim();
      if (value === '') {
        errors[`memberIds.${index}`] = '分配对象不能为空';
      } else if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
        errors[`memberIds.${index}`] = '分配对象必须是有效的用户 ID';
      }
    }
    if (new Set(draft.memberIds.map((id) => id.trim())).size !== draft.memberIds.length) {
      errors.memberIds = '分配对象不能重复';
    }
    if (draft.expiresAt !== undefined) {
      if (Number.isNaN(draft.expiresAt.getTime())) {
        errors.expiresAt = '到期时间无法识别';
      } else if (Date.parse(beijingWallClockToIso(draft.expiresAt)) <= now.getTime()) {
        errors.expiresAt = '到期时间必须晚于当前时间';
      }
    }
    if (draft.autoDelete) {
      if (draft.expiresAt === undefined) {
        errors.autoDelete = '启用自动删除前必须先设置到期时间';
      }
      if (parsePositive(draft.deleteAfterDays) === undefined) {
        errors.deleteAfterDays = '删除延迟必须是大于 0 的整数天';
      }
    }
  }
  return errors;
}

/** 已分配给用户但未设资源限额：只提示一次，不阻止提交 */
export function assignmentWithoutLimits(draft: WizardDraft): boolean {
  if (draft.memberIds.length === 0) {
    return false;
  }
  if (draft.mode === 'pty') {
    return false;
  }
  return !hasResourceLimits(draft.config);
}

export interface BuildPayloadSuccess {
  ok: true;
  payload: CreateInstancePayload;
}

export interface BuildPayloadFailure {
  ok: false;
  errors: FieldErrors;
}

/** 最终提交体；调用方一次生成 requestId，之后重试沿用同一个值 */
export function buildCreatePayload(
  draft: WizardDraft,
  requestId: string,
  context: StepContext = {},
): BuildPayloadSuccess | BuildPayloadFailure {
  const errors: FieldErrors = {};
  for (const step of [1, 2, 3, 4, 5]) {
    Object.assign(errors, validateWizardStep(step, draft, context));
  }
  if (draft.mode === '') {
    errors.mode = '请选择一种运行方式';
  }
  // 选了 JDK 却无法确认可绑定：明确阻止提交，不静默丢掉该选择
  const selectedEnvironment = draft.config.environmentId.trim();
  if (
    draft.mode !== 'docker' &&
    selectedEnvironment !== '' &&
    selectedEnvironment !== ENVIRONMENT_KEEP &&
    context.javaBindable !== true
  ) {
    errors.environmentId =
      '所选 JDK 当前无法确认可绑定（节点离线、Runner 未就绪或环境读取失败）；请重新读取节点环境，或改为「不指定」。';
  }
  if (hasErrors(errors) || draft.mode === '') {
    return { ok: false, errors };
  }
  const features = featuresForMode(context.options, draft.mode);
  const quota = storageQuotaModeSupported(context.options, draft.mode)
    ? parseStorageQuotaMb(draft.storageQuotaMb)
    : null;
  // 运行环境只对原生/PTY 生效：未指定时省略字段，Docker 永不提交该字段
  const config = withEnvironmentBinding(
    buildInstanceConfig(draft.mode, draft.config, features, draft.workDir),
    {
      mode: draft.mode,
      selection: draft.config.environmentId,
      bindable: context.javaBindable === true,
    },
  );
  const expiresAt = draft.expiresAt === undefined ? undefined : beijingWallClockToIso(draft.expiresAt);
  const view = workDirViewOf(draft);
  const generation = (draft.directoryGeneration ?? '').trim();
  // 文件视图按原样提交严格规范的 / 路径与代次；不静默 trim/折叠，宿主视图保持既有 trim。
  const workDir = view === 'file' ? draft.workDir : draft.workDir.trim();
  return {
    ok: true,
    payload: {
      requestId,
      nodeId: draft.nodeId,
      name: draft.name.trim(),
      mode: draft.mode,
      workDir,
      createDirectory: draft.createDirectory,
      ...(view === 'file'
        ? {
            directoryView: 'file' as const,
            ...(generation === '' ? {} : { directoryGeneration: generation }),
          }
        : {}),
      config,
      assignment: {
        // 后端 AssignmentInput 是 []int64；这里只在安全整数校验通过后转数字
        memberIds: draft.memberIds
          .map((id) => Number(id.trim()))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
        // 创建接口的 InitialAssignment 要求四个字段都显式给出
        expiresAt: expiresAt ?? null,
        autoDelete: draft.autoDelete && expiresAt !== undefined,
        deleteAfterDays:
          draft.autoDelete && expiresAt !== undefined
            ? (parsePositive(draft.deleteAfterDays) ?? DEFAULT_DELETE_DAYS)
            : 0,
      },
      ...((draft.mode === 'pty' || draft.mode === 'docker') && features.stopInput && draft.config.stopInput !== ''
        ? { stopInput: draft.config.stopInput }
        : {}),
      // 留空即不限制：创建请求省略该字段；只有当前节点声明该方式可设配额时才提交
      ...(quota !== null && quota.ok && quota.value !== null
        ? { storageQuotaMb: quota.value }
        : {}),
      // 预设只是 Panel 元数据；不进入节点 config，未选择时省略字段
      ...(draft.gamePresetId.trim() === '' ? {} : { gamePresetId: draft.gamePresetId.trim() }),
    },
  };
}

/** 选择/清除游戏预设：不影响运行方式、启动命令或工作目录 */
export function draftWithGamePreset(draft: WizardDraft, gamePresetId: string): WizardDraft {
  return { ...draft, gamePresetId: gamePresetId.trim() };
}

/** 切换运行方式：清掉不适用且容易误提交的值，保留可复用字段 */
export function draftWithMode(draft: WizardDraft, mode: InstanceMode): WizardDraft {
  const switching = mode !== draft.mode;
  // Docker 表单按「核」、原生/PTY 按「毫核」展示；切换单位族时清空 CPU 限额，避免旧数字被当成另一种单位的数值。
  const unitFamilyChanged = (mode === 'docker') !== (draft.mode === 'docker');
  return {
    ...draft,
    mode,
    config: {
      ...draft.config,
      ...(switching ? { stopInput: '' } : {}),
      ...(unitFamilyChanged ? { cpuMillicores: '' } : {}),
      // Docker 不展示也不提交宿主 JDK 绑定，切过去时丢弃该草稿
      ...(mode === 'docker' ? { environmentId: '' } : {}),
    },
  };
}

/** 换节点：清除节点相关选择，保留名称与已填参数；目录起点与代次由新节点重新读取 */
export function draftWithNode(draft: WizardDraft): WizardDraft {
  return {
    ...draft,
    nodeId: '',
    mode: '',
    workDir: '',
    workDirSource: 'suggested',
    workDirView: 'host',
    directoryGeneration: undefined,
    createDirectory: false,
    // 停止命令、核心绑定、网络类型与 JDK 绑定都按节点能力声明，换节点后不带旧节点的值
    config: { ...draft.config, stopInput: '', cpuCores: '', networkMode: 'bridge', environmentId: '' },
  };
}

/**
 * 用当前节点的建议目录刷新草稿。建议路径与 requestId 成对生成，重新读取能力时一起更新；
 * 只处理仍处于「建议目录」的来源，手填（含清空）与预览选择不被覆盖。
 * Linux 授权根可用时建议路径为 / 视图并带当前代次；有能力才默认勾选提交时创建。
 */
export function draftWithDirectoryOptions(draft: WizardDraft, options: InstanceNodeOptions): WizardDraft {
  if (draft.workDirSource !== 'suggested') {
    return draft;
  }
  const root = directoryRootOf(options);
  const view = defaultDirectoryView(options);
  // Linux 可信根下只使用 suggestedFilePath；旧 suggestedPath 是宿主路径，禁止当作 / 建议。
  const suggested = root === undefined ? options.suggestedPath : (suggestedFilePathOf(options) ?? '');
  if (suggested === '') {
    const generation = view === 'file' ? root?.generation : undefined;
    const unchanged =
      draft.workDir === '' &&
      workDirViewOf(draft) === view &&
      draft.directoryGeneration === generation &&
      draft.createDirectory === false;
    return unchanged
      ? draft
      : {
          ...draft,
          workDir: '',
          workDirView: view,
          directoryGeneration: generation,
          createDirectory: false,
        };
  }
  const samePath = draft.workDir === suggested && workDirViewOf(draft) === view;
  return {
    ...draft,
    workDir: suggested,
    workDirSource: 'suggested',
    workDirView: view,
    directoryGeneration: view === 'file' ? root?.generation : undefined,
    createDirectory: options.directoryBinding ? (samePath ? draft.createDirectory : true) : false,
  };
}

export function draftWithSuggestedWorkDir(
  draft: WizardDraft,
  options: InstanceNodeOptions | undefined,
  canCreate: boolean,
): WizardDraft {
  const view = workDirViewOf(draft);
  const suggested = suggestedWorkDirFor(view, options);
  if (suggested === '') {
    return draft;
  }
  const root = directoryRootOf(options);
  return {
    ...draft,
    workDir: suggested,
    workDirSource: 'suggested',
    workDirView: view,
    directoryGeneration: view === 'file' ? root?.generation : undefined,
    createDirectory: canCreate,
  };
}

/** 目录预览选中：按文件视图路径与授权代次提交，不猜宿主路径 */
export function draftWithPreviewWorkDir(
  draft: WizardDraft,
  path: string,
  generation: string,
): WizardDraft {
  return {
    ...draft,
    workDir: path,
    workDirSource: 'preview',
    workDirView: 'file',
    directoryGeneration: generation,
    createDirectory: false,
  };
}

/** 手填目录：视图由调用方显式给出；是否新建由用户显式勾选 */
export function draftWithManualWorkDir(
  draft: WizardDraft,
  path: string,
  createDirectory: boolean,
  view: DirectoryViewMode = 'host',
): WizardDraft {
  return {
    ...draft,
    workDir: path,
    workDirSource: 'manual',
    workDirView: view,
    directoryGeneration: view === 'file' ? draft.directoryGeneration : undefined,
    createDirectory,
  };
}

export interface OperationOutcome {
  kind: 'pending' | 'success' | 'failed' | 'unknown';
  label: string;
  instanceId?: string;
  message?: string;
}

const OPERATION_SUCCESS = new Set(['completed']);
const OPERATION_FAILURE = new Set(['failed']);
const OPERATION_PENDING = new Set(['pending', 'running']);
const OPERATION_REVIEW = new Set(['needsreview', 'needs_review']);

export function operationErrorText(operation: InstanceOperationView): string {
  const message = (operation.message ?? '').trim();
  if (message !== '') {
    return message;
  }
  const failed = (operation.steps ?? [])
    .filter((step) => {
      const status = (step.status ?? '').trim().toLowerCase();
      return OPERATION_FAILURE.has(status) || OPERATION_REVIEW.has(status);
    })
    .map((step) => (step.message ?? '').trim())
    .filter((text) => text !== '');
  return failed.length === 0 ? '操作失败，节点未给出原因' : failed.join('；');
}

export interface OperationStepMeta extends ToneMeta {
  known: boolean;
}

/** 操作步骤状态；leftUnchanged 表示本次有意未改动，不是失败 */
export function operationStepStatusMeta(status: string | undefined): OperationStepMeta {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'pending':
      return { label: '等待', tone: 'grey', known: true };
    case 'running':
      return { label: '执行中', tone: 'blue', known: true };
    case 'completed':
      return { label: '完成', tone: 'green', known: true };
    case 'failed':
      return { label: '失败', tone: 'red', known: true };
    case 'needsreview':
    case 'needs_review':
      return { label: '待核查', tone: 'amber', known: true };
    case 'leftunchanged':
    case 'left_unchanged':
      return { label: '未改动', tone: 'grey', known: true };
    default: {
      const raw = (status ?? '').trim();
      return {
        label: raw === '' ? '未返回状态' : raw,
        tone: 'grey',
        known: false,
      };
    }
  }
}

/**
 * 从操作视图判断真实终态：completed 必须有实例 ID；needsReview 停止自动轮询并保留核查。
 * 只有状态词、没有实例 ID 时不算成功；不猜测哪一边对。
 */
export function operationOutcome(operation: InstanceOperationView): OperationOutcome {
  const status = (operation.status ?? '').trim().toLowerCase();
  const instanceId = (operation.instanceId ?? '').trim();
  if (OPERATION_FAILURE.has(status)) {
    return { kind: 'failed', label: '操作失败', message: operationErrorText(operation) };
  }
  if (OPERATION_REVIEW.has(status)) {
    return {
      kind: 'unknown',
      label: '操作结果待核查',
      message:
        operationErrorText(operation) === '操作失败，节点未给出原因'
          ? '节点未给出可信终态；已停止自动轮询，请按操作编号核对，重放需手动操作。'
          : `${operationErrorText(operation)}；已停止自动轮询，重放需手动操作。`,
    };
  }
  if (OPERATION_SUCCESS.has(status)) {
    return instanceId === ''
      ? {
          kind: 'unknown',
          label: '操作报告完成但未返回实例 ID',
          message: '请在实例列表中核对实际结果；不要按同名认领或重复创建。',
        }
      : { kind: 'success', label: '实例已创建', instanceId };
  }
  if (instanceId !== '') {
    return {
      kind: 'unknown',
      label: '操作状态未完成但已返回实例 ID',
      instanceId,
      message: `操作状态为「${operation.status}」；以实例列表与实例详情为准，仅创建一次。`,
    };
  }
  if (status === '' || OPERATION_PENDING.has(status)) {
    return {
      kind: 'pending',
      label: status === 'running' ? '节点正在执行' : '等待节点执行',
    };
  }
  return {
    kind: 'unknown',
    label: `未识别操作状态：${operation.status}`,
    message: '请按操作编号查询原操作或实例列表核对；不要重复创建。',
  };
}

/** POST 创建本身的结果不明：断网、超时与 5xx 不能当成确定失败后重放 */
export function isUncertainCreateStatus(status: number): boolean {
  return status === 0 || status >= 500;
}

/** 列表里显示实例 ID 的短形式用于窄屏；完整值仍在详情 */
export function shortInstanceId(id: string): string {
  const value = id.trim();
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export function instanceSortKey(instance: InstanceSummary): string {
  return (instance.name || instance.id).toLowerCase();
}

/**
 * 所选实例里节点离线的数量。批量电源不为离线实例派发，也不静默剔除：
 * 调用方据此只对可派发目标提交，并把被排除的数量与原因写在选择条上。
 */
export function offlineSelectedCount(
  instances: Array<{ status?: string; deleting?: boolean }>,
): number {
  return instances.filter((instance) => instanceStatusOf(instance).offline).length;
}

/** 状态筛选项，顺序即下拉展示顺序；值与后端的唯一状态桶一一对应 */
export const INSTANCE_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: InstanceStatusFilter;
  label: string;
}> = [
  { value: 'running', label: '运行中' },
  { value: 'stopped', label: '已停止' },
  { value: 'transitioning', label: '启动中 / 停止中' },
  { value: 'unknown', label: '未知 / 异常' },
  { value: 'creating', label: '创建中' },
  { value: 'deleting', label: '删除中' },
  { value: 'nodeOffline', label: '节点离线' },
  { value: 'deploying', label: '部署中' },
  { value: 'deploymentFailed', label: '部署失败' },
];

export function isInstanceStatusFilter(value: string): value is InstanceStatusFilter {
  return INSTANCE_STATUS_FILTER_OPTIONS.some((option) => option.value === value);
}

/** 筛选值的中文名；未识别的值原样返回，不猜语义 */
export function instanceStatusFilterLabel(value: string): string {
  return INSTANCE_STATUS_FILTER_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

/**
 * 节点筛选下拉的选项：后端给出的可访问节点；已选节点不在其中时（实例已被删除或撤权）
 * 仍保留一项，让用户看得见并能清除，而不是静默换成「全部」。
 */
export function nodeFilterOptions(
  nodes: InstanceListNode[],
  selectedNodeId: string,
): Array<{ value: string; label: string }> {
  const options = nodes.map((node) => ({ value: node.id, label: node.name }));
  const selected = selectedNodeId.trim();
  if (selected !== '' && !options.some((option) => option.value === selected)) {
    options.push({ value: selected, label: `${shortInstanceId(selected)}（当前无可访问实例）` });
  }
  return options;
}

/**
 * 节点筛选是否值得显示：只有一个节点（单节点部署或只有一个节点有实例）时筛选没有意义，
 * 除非已经选了节点（此时必须能看见并清除）。
 */
export function showNodeFilter(nodes: InstanceListNode[], selectedNodeId: string): boolean {
  return nodes.length > 1 || selectedNodeId.trim() !== '';
}

/** 列表是否处在搜索或筛选之中：用于“匹配 N 个”类文案和空结果提示 */
export function isInstanceListFiltered(conditions: {
  query: string;
  status: string;
  nodeId: string;
}): boolean {
  return conditions.query.trim() !== '' || conditions.status !== '' || conditions.nodeId !== '';
}

/** 空结果提示里列出当前生效的条件，让用户知道为什么没有结果 */
export function describeInstanceListConditions(conditions: {
  query: string;
  status: string;
  nodeName: string;
}): string {
  const parts: string[] = [];
  if (conditions.query.trim() !== '') {
    parts.push(`关键词「${conditions.query.trim()}」`);
  }
  if (conditions.status !== '') {
    parts.push(`状态「${instanceStatusFilterLabel(conditions.status)}」`);
  }
  if (conditions.nodeName !== '') {
    parts.push(`节点「${conditions.nodeName}」`);
  }
  return parts.join('、');
}

export interface NormalizedInstancePage {
  instances: InstanceSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  query: string;
  nodes: InstanceListNode[];
  summary: InstanceListSummary;
}

/** 归整后端分页与状态汇总；缺省时仅以实际返回条数兜底，不猜测运行状态 */
export function normalizeInstanceListPage(
  data: Partial<InstanceList> | undefined,
  fallbackPage: number,
  fallbackPageSize: number,
): NormalizedInstancePage {
  const instances = Array.isArray(data?.instances) ? data.instances : [];
  const pageSize =
    typeof data?.pageSize === 'number' && Number.isInteger(data.pageSize) && data.pageSize > 0
      ? data.pageSize
      : Math.max(1, fallbackPageSize);
  const page =
    typeof data?.page === 'number' && Number.isInteger(data.page) && data.page > 0
      ? data.page
      : Math.max(1, fallbackPage);
  const total =
    typeof data?.total === 'number' && Number.isInteger(data.total) && data.total >= 0
      ? data.total
      : instances.length;
  const totalPages =
    typeof data?.totalPages === 'number' && Number.isInteger(data.totalPages) && data.totalPages >= 0
      ? data.totalPages
      : total === 0
        ? 0
        : Math.ceil(total / pageSize);
  const rawSummary = data?.summary;
  const summary: InstanceListSummary =
    rawSummary !== undefined &&
    typeof rawSummary.total === 'number' &&
    typeof rawSummary.running === 'number' &&
    typeof rawSummary.stopped === 'number' &&
    typeof rawSummary.other === 'number'
      ? rawSummary
      : { total, running: 0, stopped: 0, other: total };
  const query = typeof data?.query === 'string' ? data.query.trim() : '';
  // 节点选项缺省或形状不对时不猜：按空处理，筛选下拉随之不显示
  const nodes: InstanceListNode[] = [];
  for (const node of Array.isArray(data?.nodes) ? data.nodes : []) {
    const id = typeof node?.id === 'string' ? node.id.trim() : '';
    if (id === '' || nodes.some((item) => item.id === id)) {
      continue;
    }
    const name = typeof node.name === 'string' ? node.name.trim() : '';
    nodes.push({ id, name: name === '' ? id : name });
  }
  return { instances, page, pageSize, total, totalPages, query, nodes, summary };
}

/** 分页脚注文案：仅根据后端返回的页码、页大小、当前页条数与总数计算区间 */
export function instancePageRangeText(
  page: number,
  pageSize: number,
  count: number,
  total: number,
): string {
  if (total <= 0 || count <= 0) {
    return `共 ${Math.max(0, total)} 项`;
  }
  const start = (Math.max(1, page) - 1) * Math.max(1, pageSize) + 1;
  const end = Math.min(total, start + count - 1);
  return `第 ${start}–${end} 项，共 ${total} 项`;
}

/** 当末页条目被删除导致当前页超出总页数时，计算应回退的有效页码 */
export function resolveOutOfRangePage(
  page: number,
  totalPages: number,
  count: number,
): number | undefined {
  if (page <= 1) {
    return undefined;
  }
  if (totalPages === 0) {
    return 1;
  }
  if (count === 0 && page > totalPages) {
    return totalPages;
  }
  return undefined;
}
