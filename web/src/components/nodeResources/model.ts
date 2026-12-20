/**
 * 节点资源监控的纯逻辑：响应校验、指标换算、旧样本/状态文案、24 小时缺口断线绘图。
 * 不依赖 React/DOM；浏览器只消费 Panel REST，不在这里访问 Agent。
 */
import type {
  NodeResourceCore,
  NodeResourceHistory,
  NodeResourceHistoryPoint,
  NodeResourceMemory,
  NodeResourceMemoryModule,
  NodeResourceSample,
  NodeResourceState,
  NodeResourceView,
} from '../../api/nodeResources';

export const NODE_RESOURCE_STATES: readonly NodeResourceState[] = [
  'waiting',
  'available',
  'partial',
  'maintenance',
  'offline',
  'unsupported',
  'notReady',
  'failed',
  'stale',
];

export const LIVE_REFRESH_MS = 5_000;
export const HISTORY_REFRESH_MS = 60_000;
export const MAX_HISTORY_POINTS = 1_440;

/** 与 lib/format 保持一致；本模块保持零运行时依赖，便于 node --test 直接加载。 */
function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) {
    return '—';
  }
  if (size < 1024) {
    return `${size} B`;
  }
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;

function formatChinaText(value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return value;
  }
  return new Date(ms + CHINA_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function timestampOrNull(value: unknown): string | null {
  const text = stringOrNull(value);
  return text !== null && Number.isFinite(Date.parse(text)) ? text : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function percentOrNull(value: unknown): number | null {
  const number = numberOrNull(value);
  return number !== null && number >= 0 && number <= 100 ? number : null;
}

function byteStringOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) ? value : null;
}

function readCore(value: unknown): NodeResourceCore | null {
  const record = recordOf(value);
  if (record === null) {
    return null;
  }
  const id = stringOrNull(record.id);
  if (id === null) {
    return null;
  }
  return { id, usagePercent: percentOrNull(record.usagePercent) };
}

function readCores(value: unknown): NodeResourceCore[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const cores: NodeResourceCore[] = [];
  for (const item of value) {
    const core = readCore(item);
    if (core !== null) {
      cores.push(core);
    }
  }
  return cores;
}

function readModule(value: unknown): NodeResourceMemoryModule | null {
  const record = recordOf(value);
  if (record === null) {
    return null;
  }
  return {
    partNumber: stringOrNull(record.partNumber),
    type: stringOrNull(record.type),
    capacityBytes: byteStringOrNull(record.capacityBytes),
    speedMTs: numberOrNull(record.speedMTs),
    configuredSpeedMTs: numberOrNull(record.configuredSpeedMTs),
  };
}

function readModules(value: unknown): NodeResourceMemoryModule[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const modules: NodeResourceMemoryModule[] = [];
  for (const item of value) {
    const module = readModule(item);
    if (module !== null) {
      modules.push(module);
    }
  }
  return modules;
}

function readSample(value: unknown): NodeResourceSample | null {
  const record = recordOf(value);
  if (record === null) {
    return null;
  }
  const cpu = recordOf(record.cpu);
  const memory = recordOf(record.memory);
  const network = recordOf(record.network);
  const disk = recordOf(record.disk);
  return {
    cpu: {
      model: stringOrNull(cpu?.model),
      usagePercent: percentOrNull(cpu?.usagePercent),
      cores: readCores(cpu?.cores),
    },
    memory: {
      totalBytes: byteStringOrNull(memory?.totalBytes),
      availableBytes: byteStringOrNull(memory?.availableBytes),
      usedBytes: byteStringOrNull(memory?.usedBytes),
      modules: readModules(memory?.modules),
    },
    network: {
      receiveBytesPerSecond: byteStringOrNull(network?.receiveBytesPerSecond),
      sendBytesPerSecond: byteStringOrNull(network?.sendBytesPerSecond),
    },
    disk: {
      readBytesPerSecond: byteStringOrNull(disk?.readBytesPerSecond),
      writeBytesPerSecond: byteStringOrNull(disk?.writeBytesPerSecond),
    },
  };
}

/** 实时快照解析；state 不在固定枚举或 sample 形状不可识别时返回 null，不猜状态。 */
export function readNodeResourceView(value: unknown): NodeResourceView | null {
  const record = recordOf(value);
  if (record === null || typeof record.state !== 'string') {
    return null;
  }
  if (!(NODE_RESOURCE_STATES as readonly string[]).includes(record.state)) {
    return null;
  }
  const sample =
    record.sample === null || record.sample === undefined ? null : readSample(record.sample);
  if (record.sample !== null && record.sample !== undefined && sample === null) {
    return null;
  }
  return {
    state: record.state as NodeResourceState,
    sampledAt: timestampOrNull(record.sampledAt),
    sample,
  };
}

function readHistoryPoint(value: unknown): NodeResourceHistoryPoint | null {
  const record = recordOf(value);
  if (record === null) {
    return null;
  }
  const at = timestampOrNull(record.at);
  if (at === null) {
    return null;
  }
  return {
    at,
    cpuUsagePercent: percentOrNull(record.cpuUsagePercent),
    memoryUsagePercent: percentOrNull(record.memoryUsagePercent),
    receiveBytesPerSecond: byteStringOrNull(record.receiveBytesPerSecond),
    sendBytesPerSecond: byteStringOrNull(record.sendBytesPerSecond),
    readBytesPerSecond: byteStringOrNull(record.readBytesPerSecond),
    writeBytesPerSecond: byteStringOrNull(record.writeBytesPerSecond),
  };
}

/**
 * 历史解析：最多保留 1440 个升序点；from 包含、to 排他；坏点跳过而不是补 0。
 * 同一分钟重复时后到的点覆盖前一个，保持前端绘图不重复。
 */
export function readNodeResourceHistory(value: unknown): NodeResourceHistory | null {
  const record = recordOf(value);
  if (record === null) {
    return null;
  }
  const from = timestampOrNull(record.from);
  const to = timestampOrNull(record.to);
  const stepSeconds = numberOrNull(record.stepSeconds);
  if (
    from === null ||
    to === null ||
    stepSeconds === null ||
    !Number.isSafeInteger(stepSeconds) ||
    stepSeconds <= 0 ||
    Date.parse(to) <= Date.parse(from) ||
    !Array.isArray(record.points)
  ) {
    return null;
  }
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const byMinute = new Map<number, NodeResourceHistoryPoint>();
  for (const item of record.points) {
    const point = readHistoryPoint(item);
    if (point === null) {
      continue;
    }
    const at = Date.parse(point.at);
    if (at < fromMs || at >= toMs) {
      continue;
    }
    byMinute.set(at, point);
  }
  const points = [...byMinute.values()]
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(-MAX_HISTORY_POINTS);
  return { from, to, stepSeconds, points };
}

export function parseByteString(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function formatByteValue(value: string | null): string {
  const parsed = parseByteString(value);
  return parsed === null ? '—' : formatBytes(parsed);
}

export function formatPercent(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(1)}%`;
}

export function formatRate(value: number | null): string {
  return value === null ? '—' : `${formatBytes(Math.round(value))}/s`;
}

export function formatRateString(value: string | null): string {
  return formatRate(parseByteString(value));
}

export function memoryUsedPercent(memory: NodeResourceMemory): number | null {
  const total = parseByteString(memory.totalBytes);
  const used = parseByteString(memory.usedBytes);
  if (total === null || used === null || total <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (used / total) * 100));
}

export function cpuModelText(sample: NodeResourceSample): string {
  const model = sample.cpu.model?.trim();
  return model === undefined || model === '' ? '节点未提供 CPU 型号' : model;
}

export function coreCountText(cores: NodeResourceCore[]): string {
  if (cores.length === 0) {
    return '节点未提供逐核心占用';
  }
  const missing = cores.filter((core) => core.usagePercent === null).length;
  const base = `共 ${cores.length} 个逻辑核心`;
  return missing === 0 ? base : `${base}，其中 ${missing} 个未报告`;
}

export function coreAriaLabel(core: NodeResourceCore): string {
  return core.usagePercent === null
    ? `逻辑核心 ${core.id}：节点未报告占用`
    : `逻辑核心 ${core.id}：${formatPercent(core.usagePercent)}`;
}

export function memoryModuleTitle(module: NodeResourceMemoryModule): string {
  const partNumber = module.partNumber?.trim();
  return partNumber === undefined || partNumber === '' ? '未提供料号' : partNumber;
}

export function memoryModuleSpec(module: NodeResourceMemoryModule): string {
  const parts: string[] = [];
  if (module.type !== null && module.type.trim() !== '') {
    parts.push(module.type.trim());
  }
  if (module.capacityBytes !== null) {
    const capacity = parseByteString(module.capacityBytes);
    if (capacity !== null) {
      parts.push(formatBytes(capacity));
    }
  }
  if (module.speedMTs !== null) {
    parts.push(`${module.speedMTs} MT/s`);
  }
  if (
    module.configuredSpeedMTs !== null &&
    module.configuredSpeedMTs !== module.speedMTs
  ) {
    parts.push(`配置 ${module.configuredSpeedMTs} MT/s`);
  }
  return parts.length === 0 ? '未提供规格' : parts.join(' · ');
}

export interface ResourceStateMeta {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'grey' | 'blue';
  realtime: boolean;
}

const STATE_META: Record<NodeResourceState, ResourceStateMeta> = {
  waiting: { label: '等待样本', tone: 'grey', realtime: false },
  available: { label: '实时', tone: 'green', realtime: true },
  partial: { label: '部分可用', tone: 'amber', realtime: true },
  maintenance: { label: '维护下线', tone: 'amber', realtime: false },
  offline: { label: '离线', tone: 'red', realtime: false },
  unsupported: { label: '不支持', tone: 'grey', realtime: false },
  notReady: { label: '未就绪', tone: 'amber', realtime: false },
  failed: { label: '采集失败', tone: 'red', realtime: false },
  stale: { label: '旧样本', tone: 'amber', realtime: false },
};

export function resourceStateMeta(state: NodeResourceState): ResourceStateMeta {
  return STATE_META[state];
}

export function isRealtimeState(state: NodeResourceState): boolean {
  return STATE_META[state].realtime;
}

/**
 * 实时刷新失败但保留上一份样本时，展示状态必须降级为 stale，
 * 不能继续把上一份 available/partial 标成实时。
 */
export function resourceDisplayState(
  state: NodeResourceState,
  refreshFailed: boolean,
): NodeResourceState {
  return refreshFailed ? 'stale' : state;
}

export function sampleTimeText(state: NodeResourceState, sampledAt: string | null): string {
  if (sampledAt === null) {
    return '未返回采样时间';
  }
  const time = formatChinaText(sampledAt);
  return isRealtimeState(state)
    ? `采样于（北京时间）${time}`
    : `旧样本采样于（北京时间）${time}`;
}

export interface ResourceNotice {
  type: 'info' | 'warning' | 'danger';
  title: string;
  description: string;
}

/** 非实时状态必须有明确说明；available 不额外占一条常驻提示。 */
export function resourceStateNotice(
  state: NodeResourceState,
  sampledAt: string | null,
  hasSample: boolean,
): ResourceNotice | null {
  const oldTime = sampledAt === null ? '未返回采样时间' : formatChinaText(sampledAt);
  switch (state) {
    case 'available':
      return null;
    case 'partial':
      return {
        type: 'warning',
        title: '部分指标缺失',
        description:
          '节点已返回样本，但部分字段为空；缺失项显示 —，历史曲线按实际分钟断开，不按 0 补点。',
      };
    case 'waiting':
      return {
        type: 'info',
        title: '等待节点首个样本',
        description: '节点资源监控正在预热；收到首个样本前不会显示 0 或估算值。',
      };
    case 'maintenance':
      return {
        type: 'warning',
        title: '节点维护下线',
        description: hasSample
          ? `本面板已将该节点维护下线，当前展示旧样本（北京时间 ${oldTime}）；恢复连接后自动刷新。`
          : '本面板已将该节点维护下线，且没有可展示的旧样本；恢复连接后自动刷新。',
      };
    case 'offline':
      return {
        type: 'danger',
        title: '节点离线',
        description: hasSample
          ? `当前展示最后可用样本（北京时间 ${oldTime}）；节点恢复连接后自动刷新。`
          : '节点离线，没有可展示的旧样本；恢复连接后自动刷新。',
      };
    case 'unsupported':
      return {
        type: 'warning',
        title: '节点未提供资源监控',
        description:
          '当前节点缺少 node.monitor 能力或版本不兼容。不会用实例合计或面板宿主资源代替。',
      };
    case 'notReady':
      return {
        type: 'warning',
        title: '资源监控尚未就绪',
        description: '节点端采样尚未就绪；请稍后刷新，或核对节点插件安装与启用状态。',
      };
    case 'failed':
      return {
        type: 'danger',
        title: '资源采集失败',
        description: '节点没有返回可用的采集结果；不会把失败读成 0。可稍后刷新重试。',
      };
    case 'stale':
      return {
        type: 'warning',
        title: '当前展示旧样本',
        description: hasSample
          ? `样本采样于（北京时间）${oldTime}，不是实时读数；正在按节流间隔重试。`
          : '节点返回旧状态但没有可展示的样本；正在按节流间隔重试。',
      };
  }
}

export function historyDomain(from: string, to: string): ChartDomain | null {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return null;
  }
  return { fromMs, toMs };
}

export function historyRangeText(history: NodeResourceHistory): string {
  return `历史区间（北京时间）${formatChinaText(history.from)} 至 ${formatChinaText(history.to)} 前（不含）；步长 ${history.stepSeconds} 秒，缺失分钟断线。`;
}

export interface ChartDomain {
  fromMs: number;
  toMs: number;
}

export interface TimedValue {
  t: number;
  value: number | null;
}

export interface ChartSegment {
  line: string;
  area: string;
}

export function historyValueSeries(
  points: NodeResourceHistoryPoint[],
  pick: (point: NodeResourceHistoryPoint) => number | null,
): TimedValue[] {
  const values: TimedValue[] = [];
  for (const point of points) {
    const t = Date.parse(point.at);
    if (Number.isFinite(t)) {
      values.push({ t, value: pick(point) });
    }
  }
  values.sort((left, right) => left.t - right.t);
  return values;
}

export function chartMaxValue(series: TimedValue[][], fixedMax?: number): number {
  if (fixedMax !== undefined) {
    return fixedMax > 0 ? fixedMax : 1;
  }
  let max = 0;
  for (const values of series) {
    for (const item of values) {
      if (item.value !== null && Number.isFinite(item.value)) {
        max = Math.max(max, item.value);
      }
    }
  }
  return max > 0 ? Math.ceil(max * 1.1) : 1;
}

/**
 * 生成绘图段：值缺失、越界或相邻点间隔超过 1.5 个步长就断开，
 * 不把缺失分钟连成斜线，也不补 0。少于两个点的段不画线。
 */
export function buildChartSegments(
  values: TimedValue[],
  domain: ChartDomain,
  stepSeconds: number,
  width: number,
  height: number,
  maxValue: number,
): ChartSegment[] {
  if (width <= 0 || height <= 0 || domain.toMs <= domain.fromMs) {
    return [];
  }
  const max = maxValue > 0 ? maxValue : 1;
  const stepMs = Math.max(1_000, stepSeconds * 1_000);
  const segments: ChartSegment[] = [];
  let current: Array<{ x: number; y: number }> = [];
  let lastT: number | null = null;

  const flush = () => {
    if (current.length >= 2) {
      const line = `M${current.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' L')}`;
      const first = current[0];
      const last = current[current.length - 1];
      const area = `${line} L${last.x.toFixed(2)},${height} L${first.x.toFixed(2)},${height} Z`;
      segments.push({ line, area });
    }
    current = [];
    lastT = null;
  };

  for (const item of values) {
    if (!Number.isFinite(item.t) || item.t < domain.fromMs || item.t >= domain.toMs) {
      continue;
    }
    if (item.value === null || !Number.isFinite(item.value)) {
      flush();
      continue;
    }
    if (lastT !== null && item.t - lastT > stepMs * 1.5) {
      flush();
    }
    if (lastT !== null && item.t <= lastT) {
      continue;
    }
    const x = ((item.t - domain.fromMs) / (domain.toMs - domain.fromMs)) * width;
    const ratio = Math.min(1, Math.max(0, item.value / max));
    const y = height - 1 - ratio * (height - 2);
    current.push({ x, y });
    lastT = item.t;
  }
  flush();
  return segments;
}

export function formatChinaClock(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) {
    return '—';
  }
  return new Date(time + CHINA_OFFSET_MS).toISOString().slice(11, 16);
}

export function formatChinaClockFromMs(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms + CHINA_OFFSET_MS).toISOString().slice(11, 16) : '—';
}

/**
 * 实时轮询间隔：可用/部分/等待/旧样本保持约 5 秒；离线、维护、未就绪、失败降到 30 秒；
 * 不支持能力时停止自动实时轮询，只能手动刷新。
 */
export function livePollDelay(state: NodeResourceState): number | null {
  switch (state) {
    case 'available':
    case 'partial':
    case 'waiting':
    case 'stale':
      return LIVE_REFRESH_MS;
    case 'maintenance':
    case 'offline':
    case 'notReady':
    case 'failed':
      return 30_000;
    case 'unsupported':
      return null;
  }
}

export function liveRetryDelay(failures: number): number {
  const exponent = Math.min(Math.max(failures, 0), 3);
  return Math.min(30_000, LIVE_REFRESH_MS * 2 ** exponent);
}

export function historyRefreshDelay(failures: number): number {
  const exponent = Math.min(Math.max(failures, 0), 3);
  return Math.min(300_000, HISTORY_REFRESH_MS * 2 ** exponent);
}

/**
 * 迟到/越权响应闸门：代次、节点和可见性任一不符都不写回当前视图。
 * 纯函数便于回归“切目标/隐藏后旧请求不得覆盖新视图”。
 */
export function shouldApplyResourceResponse(input: {
  requestGeneration: number;
  currentGeneration: number;
  requestNodeId: string;
  currentNodeId: string;
  visible: boolean;
}): boolean {
  return (
    input.visible &&
    input.requestGeneration === input.currentGeneration &&
    input.requestNodeId === input.currentNodeId
  );
}

export type ResourceVisualTone = 'primary' | 'info' | 'success' | 'warning';

const BASE_STROKE_TOKENS: Record<ResourceVisualTone, string> = {
  primary: 'var(--semi-color-primary)',
  info: 'var(--semi-color-info)',
  success: 'var(--semi-color-success)',
  warning: 'var(--semi-color-warning)',
};

/**
 * 负载环形/条形仪表语义色：严格引用 Semi 语义变量；缺失值灰轨，高负载升级琥珀/红。
 */
export function usageStrokeColor(
  percent: number | null,
  baseTone: ResourceVisualTone = 'primary',
): string {
  if (percent === null || !Number.isFinite(percent)) {
    return 'var(--semi-color-fill-2)';
  }
  if (percent >= 90) {
    return 'var(--semi-color-danger)';
  }
  if (percent >= 75) {
    return 'var(--semi-color-warning)';
  }
  return BASE_STROKE_TOKENS[baseTone];
}

/**
 * 紧凑趋势图时间窗口：若近 windowMinutes 内至少有两个有效点则聚焦近期起伏，
 * 否则回退完整 24 小时区间，不丢弃早些时候保留的历史点。
 */
export function recentHistoryDomain(
  history: NodeResourceHistory,
  windowMinutes = 120,
): ChartDomain | null {
  const full = historyDomain(history.from, history.to);
  if (full === null) {
    return null;
  }
  const windowMs = Math.max(5, windowMinutes) * 60_000;
  if (full.toMs - full.fromMs <= windowMs) {
    return full;
  }
  const recentFrom = full.toMs - windowMs;
  let recentCount = 0;
  for (const point of history.points) {
    const t = Date.parse(point.at);
    if (Number.isFinite(t) && t >= recentFrom && t < full.toMs) {
      recentCount += 1;
      if (recentCount >= 2) {
        return { fromMs: recentFrom, toMs: full.toMs };
      }
    }
  }
  return full;
}

/** 在严格步长容差内查找最接近 targetMs 的采样点；缺失分钟返回 null，绝不跨缺口插值。 */
export function nearestTimedValue(
  values: TimedValue[],
  targetMs: number,
  toleranceMs: number,
): TimedValue | null {
  if (!Number.isFinite(targetMs) || toleranceMs <= 0 || values.length === 0) {
    return null;
  }
  let best: TimedValue | null = null;
  let bestDelta = Infinity;
  for (const item of values) {
    const delta = Math.abs(item.t - targetMs);
    if (delta <= toleranceMs && delta < bestDelta) {
      best = item;
      bestDelta = delta;
    }
  }
  return best;
}

/** 卡片底部用的紧凑采样时钟（北京时间 HH:mm:ss），不完整时间戳回退 — */
export function formatCompactSampleClock(sampledAt: string | null): string {
  if (sampledAt === null) {
    return '—';
  }
  const ms = Date.parse(sampledAt);
  if (!Number.isFinite(ms)) {
    return '—';
  }
  return new Date(ms + CHINA_OFFSET_MS).toISOString().slice(11, 19);
}
