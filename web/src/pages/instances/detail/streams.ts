/**
 * 终端与资源两条 WebSocket 的浏览器端协议。
 *
 * 帧与 Agent 的 Protobuf JSON 原形一致，没有 type/event 包装；Panel 在握手前
 * 用 Cookie 与会话核对实例归属，并在 query 里绑定 runId（终端另有 afterSeq）。
 * 浏览器不发 Open，也不发 Watch：连接建立即代表订阅，收到 attached / 首个样本
 * 才说明上游已就绪。所有 uint64 一律用十进制字符串，不转 number（避免精度丢失）。
 *
 * 这里只放纯函数，便于 node --test 直接跑；DOM 与 WebSocket 生命周期在组件里。
 */

export const TERMINAL_SUBPROTOCOL = 'gsm-terminal-v1';
export const RESOURCES_SUBPROTOCOL = 'gsm-resources-v1';

/** 与 Agent 已验证的 UI 上限一致：单条输入 16 KiB，resize 1–500 列 / 1–300 行 */
export const MAX_INPUT_BYTES = 16 * 1024;
export const MAX_PENDING_INPUT_FRAMES = 16;

/** 一次输入必须整体容纳，避免准入时只发送粘贴的前缀。 */
export function canSendInput(byteLength: number, pending: number, bufferedAmount: number): boolean {
  return byteLength > 0 && Math.ceil(byteLength / MAX_INPUT_BYTES) + pending <= MAX_PENDING_INPUT_FRAMES && bufferedAmount <= MAX_INPUT_BYTES * 2;
}

/** 只过滤操作系统自动重复，单击、组合输入和粘贴不走全局禁键。 */
export function allowTerminalKey(event: { type: string; repeat: boolean; isComposing: boolean }, pending: number): boolean {
  return event.type !== 'keydown' || !event.repeat || event.isComposing || pending === 0;
}

/** 只有运行中且节点确认终端能力时才可写；停止中、已停止、已退出或能力位缺失一律只读，不发输入与尺寸 */
export function terminalWritable(state: string | undefined, capable: boolean): boolean {
  return (state ?? '').trim().toLowerCase() === 'running' && capable;
}

export interface TerminalAttachInput {
  /** xterm 已加载完成 */
  ready: boolean;
  /** 已量到可显示的画布尺寸 */
  measured: boolean;
  state: string;
  /** 节点核实的活跃终端位；运行中仍只认它 */
  capable: boolean;
  /** 已核实的运行代次；没有代次就不连，不做无代次查询 */
  runId?: string;
  /** 该代次的实际运行方式；未知不猜 */
  runMode?: string;
  /** 本页已读到该代次的退出帧：同代次不再重开 */
  exited: boolean;
  accessLost: boolean;
}

/**
 * 不能附着的理由；null 表示可以附着。
 * 停机态（stopped / exited / stopping）按已核实的代次与实际方式放行只读回放，
 * 不因终态 terminal=false 拒绝；运行中仍只认节点核实的终端位，未知方式与无代次一律不连。
 */
export function terminalAttachBlock(input: TerminalAttachInput): string | null {
  if (input.accessLost) return '终端访问已失效。';
  if (input.exited) return '该代次已退出并已读完，不再重连。';
  if (!input.ready) return '终端组件尚未就绪。';
  if (!input.measured) return '终端画布尚未量到尺寸。';
  if ((input.runId ?? '') === '') return '没有可核实的运行代次，不能连接。';
  // 只认该代次实际运行方式恰为 PTY / Docker；未知方式与普通进程都不猜
  const runMode = (input.runMode ?? '').trim().toLowerCase();
  if (runMode !== 'pty' && runMode !== 'docker') return '没有核实到该代次的运行方式（PTY / Docker），不能连接。';
  const state = (input.state ?? '').trim().toLowerCase();
  if (state === 'running') return input.capable ? null : '节点没有确认当前代次提供网页终端，不能连接。';
  if (state === 'stopping' || state === 'stopped' || state === 'exited') return null;
  return '当前运行状态未确认，不能连接。';
}

export interface TerminalIdentity {
  instanceId: string;
  runId: string;
  runMode: string;
}

/**
 * 终端代次身份：换实例或换代次时整体替换；同一代次内后续缺失的字段沿用已核实值，
 * 这样同代次 running→exited 不会换 key 拆流，快照暂时没有代次时也不会退回无代次。
 */
export function nextTerminalIdentity(
  previous: TerminalIdentity,
  instanceId: string,
  runId?: string,
  runMode?: string,
): TerminalIdentity {
  const nextRun = (runId ?? '').trim();
  const nextMode = (runMode ?? '').trim();
  if (previous.instanceId !== instanceId) {
    return { instanceId, runId: nextRun, runMode: nextRun === '' ? '' : nextMode };
  }
  if (nextRun === '') return previous;
  if (nextRun !== previous.runId) return { instanceId, runId: nextRun, runMode: nextMode };
  return nextMode === '' || nextMode === previous.runMode ? previous : { instanceId, runId: nextRun, runMode: nextMode };
}

export type TerminalFailureKind = 'accessLost' | 'stale' | 'other';

/** 撤权仍拒绝；staleRun 说明原运行或能力已变化，刷新详情后按核实代次回接 */
export function terminalFailureKind(code: string | undefined): TerminalFailureKind {
  const raw = (code ?? '').trim();
  if (raw === 'accessDenied' || raw === 'sessionExpired') return 'accessLost';
  if (raw === 'staleRun') return 'stale';
  return 'other';
}

export type TerminalAttachedMismatch = 'none' | 'run' | 'instance';

/** 附着到的代次或实例与本页不一致即断开，绝不把两代输出拼在一起 */
export function terminalAttachedMismatch(
  expected: { instanceId: string; runId: string },
  event: { instanceId: string; runId: string },
): TerminalAttachedMismatch {
  if (event.runId !== expected.runId) return 'run';
  if (event.instanceId !== '' && event.instanceId !== expected.instanceId) return 'instance';
  return 'none';
}

export type TerminalOutputVerdict = 'write' | 'duplicate' | 'invalid';

/** 接回时服务端可能从 afterSeq 起回放：序号不大于已消费序号的一律丢弃 */
export function terminalOutputVerdict(lastSeq: string | null, seq: string): TerminalOutputVerdict {
  if (!isU64(seq)) return 'invalid';
  if (lastSeq === null) return 'write';
  const order = compareU64(seq, lastSeq);
  if (order === null) return 'invalid';
  return order > 0 ? 'write' : 'duplicate';
}

/** 缺口既可能是节点丢弃了更早的缓冲，也可能从未采集；不把两者都说成缓冲滚动 */
export function terminalGapText(firstAvailableSeq: string): string {
  return `历史输出有缺口：节点只保留从 #${firstAvailableSeq} 起的输出。缺口之前的内容可能已被节点丢弃，也可能从未采集；没有补发，也不会伪造。`;
}

export interface TerminalPlaceholderInput extends TerminalAttachInput {
  phase: string;
  hasOutput: boolean;
}

/**
 * 画布中央的说明：没有可显示的输出时如实说明，不留空白；有输出、连接中或失败时由状态行与提示负责。
 * 退出但没有数据既可能是进程本身没有输出，也可能是节点没有保留；缺口由上面的缺口提示单独说明，这里不断言原因。
 */
export function terminalPlaceholder(input: TerminalPlaceholderInput): string | null {
  if (input.hasOutput) return null;
  if (input.phase === 'loading' || input.phase === 'connecting' || input.phase === 'attached' || input.phase === 'error') {
    return null;
  }
  if (input.exited) return '该代次没有可显示的输出：进程本身可能没有产生输出，节点也可能没有保留这部分内容；不会补发，也不会伪造。';
  if (!input.ready || !input.measured) return null;
  const blocked = terminalAttachBlock(input);
  if (blocked === null) return null;
  if ((input.runId ?? '') === '') return '程序未运行，没有可附着的终端。启动后这里会显示实时输出。';
  return `${blocked}请刷新实例后重试。`;
}

export function showTerminal(available: boolean, state: string, mode: string, runMode: string | undefined, retained: boolean): boolean {
  if (available) return true;
  if (state !== 'stopped' && state !== 'exited' && state !== 'stopping') return false;
  return retained || mode === 'pty' || mode === 'docker' || runMode === 'pty' || runMode === 'docker';
}

export interface ConsoleViewInput {
  /** 后端核实的活跃终端位（活动 PTY/Docker 为 true） */
  terminalAvailable: boolean;
  /** showTerminal 的结果：停止后保留只读终端 */
  terminalView: boolean;
  /** 详情返回的当前代次实际运行方式；未返回时为空 */
  runMode?: string;
  /** 已保存的运行方式 */
  savedMode: string;
  /** 已核实或本页保留的代次编号 */
  runId?: string;
}

export interface ConsoleDecision {
  view: 'terminal' | 'logs' | 'status';
  /** 日志面板要绑定的已核实普通进程代次；undefined 表示还没有核实代次，首次取最新一代 */
  logRunId?: string;
}

/**
 * 控制台主区挂哪个视图。已核实的普通进程代次优先于 terminalView：
 * showTerminal 只看状态与方式字符串，state=stopping（或退出快照）且已保存 PTY、
 * 实际跑的是普通进程时会误判成终端；退出快照里 runMode=native 的原代次也要能读它的尾部日志。
 * 活跃 PTY/Docker 的核实终端仍然优先，不会因为已保存方式被日志视图抢走。
 */
export function consoleViewOf(input: ConsoleViewInput): ConsoleDecision {
  if (input.terminalAvailable) {
    return { view: 'terminal' };
  }
  const runId = (input.runId ?? '').trim();
  const logs: ConsoleDecision = runId === '' ? { view: 'logs' } : { view: 'logs', logRunId: runId };
  const observed = (input.runMode ?? '').trim().toLowerCase();
  const saved = (input.savedMode ?? '').trim().toLowerCase();
  // 已核实为普通进程的代次（含退出快照里的原代次）：读它的日志，而不是按已保存方式猜终端
  if (observed === 'native') {
    return logs;
  }
  // 旧 Runner 不返回 runMode：已保存方式为普通进程时同样给只读日志
  if (observed === '' && saved === 'native') {
    return logs;
  }
  return input.terminalView ? { view: 'terminal' } : { view: 'status' };
}

export const MIN_COLS = 1;
export const MAX_COLS = 500;
export const MIN_ROWS = 1;
export const MAX_ROWS = 300;

const U64_PATTERN = /^\d{1,20}$/;
const U64_MAX = 18446744073709551615n;

export type TerminalEvent =
  | { kind: 'attached'; instanceId: string; runId: string }
  | { kind: 'output'; seq: string; data: string }
  | { kind: 'gap'; firstAvailableSeq: string }
  | { kind: 'acceptedInputId'; id: string }
  | { kind: 'resized'; id: string; applied: boolean; cols?: number; rows?: number; error?: string }
  | { kind: 'exited'; exitCode?: number }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'unknown'; keys: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function singleKey(object: Record<string, unknown>): string | null {
  const keys = Object.keys(object);
  return keys.length === 1 ? (keys[0] as string) : null;
}

/** 十进制 uint64 字符串；0 合法（接回游标接受 0），负数/小数/超界一律拒绝 */
export function isU64(value: unknown): value is string {
  if (typeof value !== 'string' || !U64_PATTERN.test(value)) {
    return false;
  }
  return BigInt(value) <= U64_MAX;
}

/** 比较两个十进制 uint64 字符串；非法值返回 null */
export function compareU64(left: string, right: string): number | null {
  if (!isU64(left) || !isU64(right)) {
    return null;
  }
  const a = BigInt(left);
  const b = BigInt(right);
  return a === b ? 0 : a > b ? 1 : -1;
}

function readInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) {
    return value;
  }
  return undefined;
}

/** 解析一条终端下行帧；返回 null 表示不是合法 JSON 对象 */
export function parseTerminalEvent(raw: string): TerminalEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isObject(parsed)) {
    return null;
  }
  const key = singleKey(parsed);
  if (key === null) {
    return { kind: 'unknown', keys: Object.keys(parsed) };
  }
  const payload = parsed[key];
  switch (key) {
    case 'attached': {
      if (!isObject(payload) || typeof payload.runId !== 'string' || payload.runId === '') {
        return null;
      }
      return {
        kind: 'attached',
        instanceId: typeof payload.instanceId === 'string' ? payload.instanceId : '',
        runId: payload.runId,
      };
    }
    case 'output': {
      if (!isObject(payload) || !isU64(payload.seq) || typeof payload.data !== 'string') {
        return null;
      }
      return { kind: 'output', seq: payload.seq, data: payload.data };
    }
    case 'gap': {
      if (!isObject(payload) || !isU64(payload.firstAvailableSeq)) {
        return null;
      }
      return { kind: 'gap', firstAvailableSeq: payload.firstAvailableSeq };
    }
    case 'acceptedInputId': {
      if (!isU64(payload)) {
        return null;
      }
      return { kind: 'acceptedInputId', id: payload };
    }
    case 'resized': {
      if (!isObject(payload) || !isU64(payload.id) || typeof payload.applied !== 'boolean') {
        return null;
      }
      return {
        kind: 'resized',
        id: payload.id,
        applied: payload.applied,
        cols: readInteger(payload.cols),
        rows: readInteger(payload.rows),
        error: typeof payload.error === 'string' && payload.error !== '' ? payload.error : undefined,
      };
    }
    case 'exited': {
      if (payload !== undefined && payload !== null && !isObject(payload)) {
        return null;
      }
      const exitCode = isObject(payload) ? readInteger(payload.exitCode) : undefined;
      return { kind: 'exited', exitCode };
    }
    case 'error': {
      if (!isObject(payload)) {
        return null;
      }
      const message = typeof payload.message === 'string' ? payload.message : '';
      const code = typeof payload.code === 'string' ? payload.code : '';
      if (message === '' && code === '') {
        return null;
      }
      return { kind: 'error', code, message };
    }
    default:
      return { kind: 'unknown', keys: [key] };
  }
}

/** 输入帧：data 为原始字节的 Base64，id 是本连接内递增的正整数 */
export function encodeInputFrame(id: string, data: string): string {
  return JSON.stringify({ input: { id, data } });
}

export function encodeResizeFrame(id: string, cols: number, rows: number): string {
  return JSON.stringify({ resize: { id, cols, rows } });
}

/** 客户端把列行限制在协议与 Agent 允许的范围内；不合法返回 null，不发帧 */
export function clampTerminalSize(cols: number, rows: number): { cols: number; rows: number } | null {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) {
    return null;
  }
  if (cols < MIN_COLS || rows < MIN_ROWS) {
    return null;
  }
  return {
    cols: Math.min(MAX_COLS, cols),
    rows: Math.min(MAX_ROWS, rows),
  };
}

export function terminalSocketUrl(
  instanceId: string,
  runId: string,
  afterSeq: string | null,
  base: string,
): string {
  const url = new URL(`/api/v1/instances/${encodeURIComponent(instanceId)}/terminal`, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('runId', runId);
  if (afterSeq !== null) {
    url.searchParams.set('afterSeq', afterSeq);
  }
  return url.toString();
}

export function resourceSocketUrl(instanceId: string, runId: string, base: string): string {
  const url = new URL(`/api/v1/instances/${encodeURIComponent(instanceId)}/resources`, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('runId', runId);
  return url.toString();
}

/** Base64 → 原始字节；非法输入返回 null，由调用方按协议错误处理 */
export function decodeBase64(data: string): Uint8Array | null {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const text = atob(normalized);
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) {
      bytes[index] = text.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/** 原始字节 → Base64；分块避免大输入触发参数长度上限 */
export function encodeBase64(bytes: Uint8Array): string {
  let text = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    text += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(text);
}

/** 按 16 KiB 切分键盘输入；空输入返回空数组 */
export function splitInputBytes(bytes: Uint8Array): Uint8Array[] {
  if (bytes.length === 0) {
    return [];
  }
  const parts: Uint8Array[] = [];
  for (let index = 0; index < bytes.length; index += MAX_INPUT_BYTES) {
    parts.push(bytes.subarray(index, index + MAX_INPUT_BYTES));
  }
  return parts;
}

export interface ResourceSample {
  /** 采样时间（毫秒）；字段非法时为 null，图表按顺序仍然可用，但不参与速率计算 */
  sampledAtUnixMs: number | null;
  /** CPU 百分比；100% = 1 个逻辑核。缺失为 null，绝不填 0 */
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryKind: string;
  taskCount: number | null;
  taskKind: string;
  rxBytes: number | null;
  txBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
  limits: { cpuMillicores: number | null; memoryBytes: number | null; taskLimit: number | null };
}

export const RESOURCE_KIND_LABELS: Record<string, string> = {
  linux_cgroup_v2_memory_current: 'Linux cgroup v2 当前内存',
  linux_cgroup_v2_tasks: 'Linux cgroup v2 任务（含线程）',
  windows_job_member_private_commit: 'Windows Job 成员私有提交内存',
  windows_job_active_processes: 'Windows Job 活动进程',
  cgroup_usage: 'Docker Engine 报告的 cgroup 内存用量',
  cgroup_tasks: 'Docker Engine 报告的 cgroup 任务（含线程）',
};

export type ResourceEvent =
  | { kind: 'sample'; sample: ResourceSample; runId?: string }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'unknown' };

/** 十进制字符串或整数 → 安全整数；超出 Number 安全范围时返回 null，不近似 */
function readU64Number(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !isU64(value)) {
    return null;
  }
  const big = BigInt(value);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(big);
}

function readPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function readKind(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readLimits(value: unknown): ResourceSample['limits'] {
  const empty = { cpuMillicores: null, memoryBytes: null, taskLimit: null };
  if (!isObject(value)) {
    return empty;
  }
  return {
    cpuMillicores: readU64Number(value.cpuMillicores),
    memoryBytes: readU64Number(value.memoryBytes),
    taskLimit: readU64Number(value.taskLimit),
  };
}

/** 从资源帧里取出样本；字段缺失或非法一律保留 null，不补 0 */
export function readResourceSample(value: unknown): ResourceSample | null {
  if (!isObject(value)) {
    return null;
  }
  const sampledAt = readU64Number(value.sampledAtUnixMs);
  const hasAny = [
    'sampledAtUnixMs',
    'cpuPercent',
    'memoryBytes',
    'taskCount',
    'rxBytes',
    'txBytes',
    'readBytes',
    'writeBytes',
  ].some((key) => value[key] !== undefined);
  if (!hasAny) {
    return null;
  }
  return {
    sampledAtUnixMs: sampledAt,
    cpuPercent: readPercent(value.cpuPercent),
    memoryBytes: readU64Number(value.memoryBytes),
    memoryKind: readKind(value.memoryKind),
    taskCount: readU64Number(value.taskCount),
    taskKind: readKind(value.taskKind),
    rxBytes: readU64Number(value.rxBytes),
    txBytes: readU64Number(value.txBytes),
    readBytes: readU64Number(value.readBytes),
    writeBytes: readU64Number(value.writeBytes),
    limits: readLimits(value.limits),
  };
}

/**
 * 解析一条资源下行帧。资源帧没有包装：样本本身是顶层对象；
 * `error` 是业务/协议失败帧，收到后连接会被关闭。
 */
export function parseResourceEvent(raw: string): ResourceEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isObject(parsed)) {
    return null;
  }
  if (isObject(parsed.error)) {
    const message = typeof parsed.error.message === 'string' ? parsed.error.message : '';
    const code = typeof parsed.error.code === 'string' ? parsed.error.code : '';
    return message === '' && code === '' ? { kind: 'unknown' } : { kind: 'error', code, message };
  }
  const sample = readResourceSample(parsed);
  if (sample === null) {
    return { kind: 'unknown' };
  }
  const run = parsed.run;
  const runId =
    isObject(run) && typeof run.runId === 'string' && run.runId !== '' ? run.runId : undefined;
  return { kind: 'sample', sample, runId };
}
