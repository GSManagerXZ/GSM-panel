/**
 * 实例列表重构后的展示纯逻辑：
 * - 实例平台图标判定（Steam 部署独有 marketGameId 标识；我的世界依据游戏预设；其余归通用）
 * - 状态列纯符号判定（默认只显示电源状态，实例维护状态不正常时切换异常符号并给出悬停原因）
 * - 到期时间展示（有到期时间显示北京时间，无则显示横杠 —）
 * - 运行中实例一次性资源快照准入条件与 CPU / 内存等摘要格式化
 *
 * 不依赖 React 与浏览器 API，便于直接用 `node --test` 覆盖。
 */
import type { InstanceSummary } from '../../api/instances.ts';
import { formatBytes, formatChinaTime } from '../../lib/format.ts';
import {
  assignmentText,
  expiryPolicyText,
  instanceExpiryMeta,
  instanceStateMeta,
  instanceStateNote,
  instanceStatusNote,
  instanceStatusOf,
  type Tone,
} from './model.ts';
import { countText, isRunningState, percentText } from './detail/power.ts';
import { RESOURCE_KIND_LABELS, type ResourceSample } from './detail/streams.ts';

export type ListStatusSymbol =
  | 'running'
  | 'transitioning'
  | 'stopped'
  | 'unknown'
  | 'anomaly-error'
  | 'anomaly-warning'
  | 'anomaly-working';

export interface InstanceListStatusView {
  /** power = 正常实例的电源状态；anomaly = 实例维护状态异常或进程故障 */
  category: 'power' | 'anomaly';
  symbol: ListStatusSymbol;
  tone: Tone;
  spin?: boolean;
  /** Tooltip 首行简短状态标题 */
  title: string;
  /** Tooltip 详细说明或异常原因；无附加说明时为空串 */
  detail: string;
  /** 屏幕阅读器与键盘聚焦使用的完整中文可访问名称 */
  ariaLabel: string;
}

function combineDetail(parts: Array<string | undefined>): string {
  return parts
    .map((part) => (part ?? '').trim())
    .filter((part) => part !== '')
    .join(' · ');
}

/**
 * 实例列表「状态」列的纯符号口径：
 * 1. 实例维护状态不是 normal（节点离线、部署失败、创建中、删除中、部署中、未识别维护状态），
 *    或存在到期待停机 / 待核查操作时，统一切换为异常符号，悬停展示具体原因；
 * 2. 实例状态正常时，只展示电源运行状态符号（运行中、过渡中、已停止、未知或进程异常）。
 */
export function instanceListStatusView(
  instance: Pick<
    InstanceSummary,
    | 'status'
    | 'deleting'
    | 'canResumeDeletion'
    | 'state'
    | 'observedAt'
    | 'expiryPending'
    | 'operationStatus'
    | 'deploymentError'
  >,
): InstanceListStatusView {
  const statusMeta = instanceStatusOf(instance);
  const stateMeta = instanceStateMeta(instance.state);
  const opReview = (instance.operationStatus ?? '').trim().toLowerCase() === 'needsreview';
  const expiryPending = instance.expiryPending === true;

  // 实例维护状态非正常：优先显示异常符号，悬停写明具体原因
  if (!statusMeta.known || statusMeta.kind !== 'normal') {
    const deploymentError = (instance.deploymentError ?? '').trim();
    const statusNote = instanceStatusNote(instance);
    const processTail = statusMeta.showState ? `当前进程：${stateMeta.label}` : '';
    const detail =
      statusMeta.kind === 'deploymentFailed' && deploymentError !== ''
        ? combineDetail([deploymentError, processTail])
        : combineDetail([statusNote, processTail]);

    let symbol: ListStatusSymbol = 'anomaly-warning';
    let tone: Tone = 'amber';
    if (
      statusMeta.kind === 'nodeOffline' ||
      statusMeta.kind === 'deploymentFailed' ||
      statusMeta.kind === 'deleting'
    ) {
      symbol = 'anomaly-error';
      tone = 'red';
    } else if (statusMeta.kind === 'creating' || statusMeta.kind === 'deploying') {
      symbol = 'anomaly-working';
      tone = 'blue';
    }

    const title = statusMeta.known ? statusMeta.label : `状态异常（${statusMeta.label}）`;
    return {
      category: 'anomaly',
      symbol,
      tone,
      title,
      detail,
      ariaLabel: detail === '' ? `实例异常：${title}` : `实例异常：${title}，${detail}`,
    };
  }

  // 实例状态为 normal，但存在到期待停机或操作待核查：以异常警告符号提示原因
  if (expiryPending) {
    const observed =
      instance.observedAt === undefined ? '' : `最后观测 ${formatChinaTime(instance.observedAt)}`;
    const detail = combineDetail([
      `实例已到期，等待节点确认停机（当前进程：${stateMeta.label}）`,
      observed,
    ]);
    return {
      category: 'anomaly',
      symbol: 'anomaly-warning',
      tone: 'amber',
      title: '已到期，待停机',
      detail,
      ariaLabel: `实例异常：已到期，待停机，${detail}`,
    };
  }

  if (opReview) {
    const observed =
      instance.observedAt === undefined ? '' : `最后观测 ${formatChinaTime(instance.observedAt)}`;
    const detail = combineDetail([
      `最近一次操作结果未确认，请进入详情核对原操作（当前进程：${stateMeta.label}）`,
      observed,
    ]);
    return {
      category: 'anomaly',
      symbol: 'anomaly-warning',
      tone: 'amber',
      title: '操作待核查',
      detail,
      ariaLabel: `实例异常：操作待核查，${detail}`,
    };
  }

  // 实例状态正常：仅呈现电源运行状态符号
  const normalized = (instance.state ?? '').trim().toLowerCase();
  const stateNote = instanceStateNote(instance);

  if (normalized === 'running') {
    return {
      category: 'power',
      symbol: 'running',
      tone: 'green',
      title: stateMeta.label,
      detail: stateNote,
      ariaLabel: stateNote === '' ? '电源状态：运行中' : `电源状态：运行中，${stateNote}`,
    };
  }

  if (normalized === 'starting' || normalized === 'stopping') {
    return {
      category: 'power',
      symbol: 'transitioning',
      tone: 'amber',
      spin: true,
      title: stateMeta.label,
      detail: stateNote,
      ariaLabel: stateNote === '' ? `电源状态：${stateMeta.label}` : `电源状态：${stateMeta.label}，${stateNote}`,
    };
  }

  if (normalized === 'stopped' || normalized === 'exited') {
    return {
      category: 'power',
      symbol: 'stopped',
      tone: 'grey',
      title: stateMeta.label,
      detail: stateNote,
      ariaLabel: stateNote === '' ? `电源状态：${stateMeta.label}` : `电源状态：${stateMeta.label}，${stateNote}`,
    };
  }

  if (normalized === 'error' || normalized === 'failed') {
    const detail = stateNote === '' ? '节点报告该实例运行异常，请进入详情核对。' : stateNote;
    return {
      category: 'anomaly',
      symbol: 'anomaly-error',
      tone: 'red',
      title: stateMeta.label,
      detail,
      ariaLabel: `运行异常：${stateMeta.label}，${detail}`,
    };
  }

  if (normalized === 'expired') {
    const detail = stateNote === '' ? '实例已到期。' : stateNote;
    return {
      category: 'anomaly',
      symbol: 'anomaly-warning',
      tone: 'amber',
      title: stateMeta.label,
      detail,
      ariaLabel: `实例异常：${stateMeta.label}，${detail}`,
    };
  }

  return {
    category: 'power',
    symbol: 'unknown',
    tone: 'grey',
    title: stateMeta.label,
    detail: stateNote === '' ? '运行状态未知；不能当作已停止。' : stateNote,
    ariaLabel: `电源状态：${stateMeta.label}，${stateNote === '' ? '不能当作已停止' : stateNote}`,
  };
}

export interface InstanceListExpiryView {
  /** 单元格显示文本：有到期时间显示北京时间，没有则显示 — */
  text: string;
  empty: boolean;
  expired: boolean;
  /** 悬停查看的完整到期策略与归属说明 */
  tooltip: string;
  ariaLabel: string;
}

/**
 * 实例列表「到期时间」列展示口径：
 * 未设置到期时间一律显示横杠 `—`；已设置时直接显示北京时间，策略与归属收进悬停提示。
 */
export function instanceListExpiryView(
  instance: Pick<InstanceSummary, 'expiresAt' | 'autoDelete' | 'deleteAfterDays' | 'memberIds'>,
  isAdmin: boolean,
  now: Date = new Date(),
): InstanceListExpiryView {
  const raw = (instance.expiresAt ?? '').trim();
  if (raw === '') {
    const tooltip = isAdmin ? `不限期 · ${assignmentText(instance.memberIds)}` : '不限期';
    return {
      text: '—',
      empty: true,
      expired: false,
      tooltip,
      ariaLabel: '无到期时间（不限期）',
    };
  }

  const expiry = instanceExpiryMeta(instance, now);
  if (expiry.at === undefined) {
    const tooltip = isAdmin ? `${expiry.label} · ${assignmentText(instance.memberIds)}` : expiry.label;
    return {
      text: expiry.label,
      empty: false,
      expired: false,
      tooltip,
      ariaLabel: expiry.label,
    };
  }

  const policy = isAdmin
    ? `${assignmentText(instance.memberIds)} · ${expiryPolicyText(expiry)}`
    : expiry.expired
      ? '已到期，不能继续访问'
      : '到期后不能继续访问';
  return {
    text: expiry.label,
    empty: false,
    expired: expiry.expired,
    tooltip: `${expiry.label}（北京时间）· ${policy}`,
    ariaLabel: expiry.expired ? `已到期：${expiry.label}` : `到期时间：${expiry.label}`,
  };
}

/**
 * 运行中实例是否符合一次性资源快照拉取条件；符合则返回稳定代次键 `${id}:${runId}`。
 * 离线、非运行中、未声明 resources=true（如 PTY）或缺少 runId 时返回 null，不发起任何连接。
 */
export function instanceResourceKey(
  instance: Pick<InstanceSummary, 'id' | 'status' | 'deleting' | 'state' | 'resources' | 'runId'>,
): string | null {
  const statusMeta = instanceStatusOf(instance);
  if (statusMeta.offline || statusMeta.kind === 'deleting' || statusMeta.kind === 'creating') {
    return null;
  }
  if (!isRunningState(instance.state) || instance.resources !== true) {
    return null;
  }
  const runId = (instance.runId ?? '').trim();
  if (runId === '') {
    return null;
  }
  return `${instance.id}:${runId}`;
}

export interface InstanceListResourceSummary {
  cpu: string | null;
  memory: string | null;
  tasks: string | null;
  /** 悬停查看的完整最新快照明细行 */
  tooltipLines: string[];
  ariaLabel: string;
}

/**
 * 把一次采集到的 ResourceSample 格式化为列表行内的紧凑摘要。
 * 缺失字段严格保持 null，绝不补 0；样本里全部指标缺失时返回 null，不渲染空白条。
 */
export function formatInstanceResourceSummary(
  sample: ResourceSample | undefined,
  mode?: string,
): InstanceListResourceSummary | null {
  if (sample === undefined) {
    return null;
  }

  const cpu = sample.cpuPercent === null ? null : percentText(sample.cpuPercent);
  const memory =
    sample.memoryBytes === null
      ? null
      : sample.limits.memoryBytes === null
        ? formatBytes(sample.memoryBytes)
        : `${formatBytes(sample.memoryBytes)} / ${formatBytes(sample.limits.memoryBytes)}`;
  const tasks =
    sample.taskCount === null
      ? null
      : sample.limits.taskLimit === null
        ? countText(sample.taskCount)
        : `${countText(sample.taskCount)} / ${sample.limits.taskLimit}`;

  const docker = (mode ?? '').trim().toLowerCase() === 'docker';
  const hasNetwork = docker && (sample.rxBytes !== null || sample.txBytes !== null);
  const hasBlockIo = docker && (sample.readBytes !== null || sample.writeBytes !== null);

  if (cpu === null && memory === null && tasks === null && !hasNetwork && !hasBlockIo) {
    return null;
  }

  const tooltipLines: string[] = [];
  if (cpu !== null) {
    tooltipLines.push(`CPU：${cpu}（100% = 1 个逻辑核）`);
  }
  if (memory !== null) {
    const kind = RESOURCE_KIND_LABELS[sample.memoryKind] ?? sample.memoryKind;
    tooltipLines.push(kind === '' ? `内存：${memory}` : `内存：${memory}（${kind}）`);
  }
  if (tasks !== null) {
    const kind = RESOURCE_KIND_LABELS[sample.taskKind] ?? sample.taskKind;
    tooltipLines.push(kind === '' ? `任务数：${tasks}` : `任务数：${tasks}（${kind}）`);
  }
  if (hasNetwork) {
    const parts: string[] = [];
    if (sample.rxBytes !== null) {
      parts.push(`接收 ${formatBytes(sample.rxBytes)}`);
    }
    if (sample.txBytes !== null) {
      parts.push(`发送 ${formatBytes(sample.txBytes)}`);
    }
    tooltipLines.push(`网络累计：${parts.join(' / ')}`);
  }
  if (hasBlockIo) {
    const parts: string[] = [];
    if (sample.readBytes !== null) {
      parts.push(`读取 ${formatBytes(sample.readBytes)}`);
    }
    if (sample.writeBytes !== null) {
      parts.push(`写入 ${formatBytes(sample.writeBytes)}`);
    }
    tooltipLines.push(`块 I/O：${parts.join(' / ')}`);
  }
  if (sample.sampledAtUnixMs !== null) {
    tooltipLines.push(
      `采集时间：${formatChinaTime(new Date(sample.sampledAtUnixMs).toISOString())}（北京时间）`,
    );
  }
  tooltipLines.push('仅展示最新一次快照，不自动刷新；点击右上角「刷新」可更新');

  const spokenParts: string[] = [];
  if (cpu !== null) {
    spokenParts.push(`CPU ${cpu}`);
  }
  if (memory !== null) {
    spokenParts.push(`内存 ${memory}`);
  }
  if (tasks !== null) {
    spokenParts.push(`任务数 ${tasks}`);
  }

  return {
    cpu,
    memory,
    tasks,
    tooltipLines,
    ariaLabel: spokenParts.length === 0 ? '最新资源快照' : `最新资源快照：${spokenParts.join('，')}`,
  };
}

export type InstancePlatformKind = 'minecraft' | 'steam' | 'generic';

export interface InstancePlatformView {
  platform: InstancePlatformKind;
  /** 简短中文平台或预设标签 */
  label: string;
  /** 图标悬停 / 聚焦提示文案 */
  tooltip: string;
  /** 屏幕阅读器使用的完整中文可访问名称 */
  ariaLabel: string;
}

/**
 * 与后端 internal/gamepresets/catalog.go 内置预设目录对齐的我的世界相关预设 ID：
 * 覆盖 Java 原版、插件端、模组端、混合端、代理端（BungeeCord/Velocity/Geyser）、MCDR 与基岩版（Bedrock/BDS）。
 */
const MINECRAFT_BUILTIN_PRESET_IDS = new Set([
  'builtin:minecraft-java',
  'builtin:bukkit',
  'builtin:spigot',
  'builtin:paper',
  'builtin:folia',
  'builtin:leaves',
  'builtin:pufferfish',
  'builtin:purpur',
  'builtin:forge',
  'builtin:neoforge',
  'builtin:fabric',
  'builtin:sponge',
  'builtin:mohist',
  'builtin:bungeecord',
  'builtin:velocity',
  'builtin:geyser',
  'builtin:mcdr',
  'builtin:minecraft-bedrock',
  'builtin:bds',
]);

function isSteamMarketGameId(marketGameId: string | undefined): boolean {
  return /^steam:.+/i.test((marketGameId ?? '').trim());
}

function isMinecraftPresetText(text: string): boolean {
  return text !== '' && (/\bminecraft\b/i.test(text) || text.includes('我的世界'));
}

/**
 * 实例列表名称前的平台图标判定：
 * 1. Steam 部署实例具有后端持久化的独有标识 `marketGameId`（格式 `steam:<key>`，管理员与普通用户均可见）；
 * 2. 我的世界实例依据游戏预设判定（后端核实的 `minecraftSaveEdition`、内置我的世界预设 ID，或本地预设元数据中的类型/名称）；
 * 3. 其他或未绑定预设的实例归为通用，绝不按实例名称、工作目录或启动命令猜测游戏平台。
 */
export function instanceListPlatformView(
  instance: Pick<
    InstanceSummary,
    'gamePresetId' | 'gamePreset' | 'minecraftSaveEdition' | 'marketGameId' | 'marketGameName'
  >,
): InstancePlatformView {
  if (isSteamMarketGameId(instance.marketGameId)) {
    const gameName = (instance.marketGameName ?? '').trim();
    return {
      platform: 'steam',
      label: 'Steam',
      tooltip: gameName === '' ? 'Steam 部署实例' : `Steam · ${gameName}`,
      ariaLabel: gameName === '' ? 'Steam 平台实例' : `Steam 平台：${gameName}`,
    };
  }

  const presetId = (instance.gamePresetId ?? instance.gamePreset?.id ?? '').trim().toLowerCase();
  const presetDisplayName = (instance.gamePreset?.displayName ?? '').trim();
  const presetTypeName = (instance.gamePreset?.typeName ?? '').trim();
  const presetName = presetDisplayName !== '' ? presetDisplayName : presetTypeName;

  const isMinecraft =
    instance.minecraftSaveEdition === 'java' ||
    instance.minecraftSaveEdition === 'bedrock' ||
    MINECRAFT_BUILTIN_PRESET_IDS.has(presetId) ||
    isMinecraftPresetText(presetTypeName) ||
    isMinecraftPresetText(presetDisplayName);

  if (isMinecraft) {
    const detail =
      presetName !== ''
        ? presetName
        : instance.minecraftSaveEdition === 'bedrock'
          ? 'Bedrock'
          : instance.minecraftSaveEdition === 'java'
            ? 'Java'
            : '';
    return {
      platform: 'minecraft',
      label: '我的世界',
      tooltip: detail === '' ? '我的世界' : `我的世界 · ${detail}`,
      ariaLabel: detail === '' ? '我的世界平台实例' : `我的世界平台：${detail}`,
    };
  }

  return {
    platform: 'generic',
    label: presetName === '' ? '通用实例' : presetName,
    tooltip: presetName === '' ? '通用实例' : `游戏预设：${presetName}`,
    ariaLabel: presetName === '' ? '通用实例' : `游戏预设：${presetName}`,
  };
}
