/**
 * 实例克隆弹窗的纯逻辑：源实例可克隆性判定、默认名称与目标目录建议、
 * 克隆进度的阶段与字节换算、协作取消可用性。
 * 不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 */

/** 克隆操作各步骤的中文阶段；action 与后端 clone.go 的固定步骤一一对应 */
const CLONE_STEP_LABELS: Readonly<Record<string, string>> = {
  'file.cloneDirectory.submit': '复制目录',
  'instance.save': '保存实例定义',
  'instance.events.save': '同步事件策略',
};

/** 后端固定枚举以外的状态一律按未完成展示，不猜结论 */
export type ClonePhase =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'needsReview'
  | 'unknown';

export function cloneOperationPhase(status: string | undefined): ClonePhase {
  const raw = (status ?? '').trim().toLowerCase();
  if (raw === 'completed') {
    return 'completed';
  }
  if (raw === 'failed') {
    return 'failed';
  }
  if (raw === 'needsreview') {
    return 'needsReview';
  }
  if (raw === 'pending' || raw === 'running') {
    return raw;
  }
  return 'unknown';
}

export interface CloneSourceGates {
  /** 节点与实例状态都允许打开克隆表单 */
  ok: boolean;
  /** 节点离线、删除中等面板维护状态导致不能克隆；给出可读原因 */
  blockedReason?: string;
  /** 源实例未停稳（非 stopped/exited）；给出「先停止」提示 */
  stopReason?: string;
}

/**
 * 源实例的克隆前置判定：
 * - 节点离线、创建中、删除中、部署失败等维护状态一律先给原因；
 * - 运行事实只有 stopped / exited 视为已停服，其余（运行、启动、停止中、未知）都要求先停。
 */
export function cloneSourceGates(instance: {
  status?: string;
  deleting?: boolean;
  state?: string;
}): CloneSourceGates {
  const status = (instance.status ?? '').trim().toLowerCase();
  const deleting = status === 'deleting' || instance.deleting === true;
  if (deleting) {
    return {
      ok: false,
      stopReason: stopRequirementOf(instance.state),
      blockedReason: '实例正在删除流程中，不能克隆。',
    };
  }
  if (status === 'nodeoffline') {
    return {
      ok: false,
      stopReason: stopRequirementOf(instance.state),
      blockedReason: '节点离线，不能读取目录能力或派发克隆；请先恢复节点连接。',
    };
  }
  if (status === 'creating') {
    return {
      ok: false,
      stopReason: stopRequirementOf(instance.state),
      blockedReason: '实例创建操作进行中，请等待完成后克隆。',
    };
  }
  const stopReason = stopRequirementOf(instance.state);
  return { ok: stopReason === undefined, stopReason };
}

/** 非 stopped/exited 一律要求先停服；未知状态不能当作已停止 */
export function stopRequirementOf(state: string | undefined): string | undefined {
  const raw = (state ?? '').trim().toLowerCase();
  if (raw === 'stopped' || raw === 'exited') {
    return undefined;
  }
  if (raw === '') {
    return '克隆前请先停止原实例；节点未返回运行状态，不能确认已停服。';
  }
  return `克隆前请先停止原实例；当前运行状态为「${raw}」。`;
}

/** 节点能力未就绪或未声明 directoryClone 时的升级提示 */
export function cloneCapabilityReason(
  phase: 'idle' | 'loading' | 'ready' | 'error',
  error: string | undefined,
  directoryClone: boolean | undefined,
): string | undefined {
  if (phase === 'error') {
    return `读取节点实例能力失败：${error ?? '原因未返回'}。请重试后再克隆。`;
  }
  if (phase !== 'ready') {
    return undefined;
  }
  if (directoryClone !== true) {
    return '该节点的文件执行器未确认支持目录克隆；需要 file.manager >= 0.2.4 及配套 Linux 文件执行器，请在节点上升级后再试。';
  }
  return undefined;
}

/** 新实例默认名：原实例名 + 「 - 副本」；原名空白时不给默认值 */
export function defaultCloneName(sourceName: string): string {
  const value = sourceName.trim();
  return value === '' ? '' : `${value} - 副本`;
}

/** 末尾分隔符剔除：保留根目录形状（/ 与 C:\ 原样返回） */
function stripTrailingSeparators(path: string): string {
  if (path === '/' || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path;
  }
  const stripped = path.replace(/[\\/]+$/, '');
  return stripped;
}

/**
 * 克隆目标目录建议：源目录的兄弟目录，后缀 `-copy`。
 * Linux 授权根视角 `/mc-1` → `/mc-1-copy`；宿主 `/srv/mc-1` → `/srv/mc-1-copy`；
 * Windows `D:\servers\mc-1` → `D:\servers\mc-1-copy`；末尾分隔符先剔除避免拼错。
 * 授权根本身或盘符根不能给出建议（返回空串），它们本就不能作为实例目录。
 */
export function suggestedCloneDirectory(sourceWorkDir: string): string {
  const value = sourceWorkDir.trim();
  if (value === '') {
    return '';
  }
  const stripped = stripTrailingSeparators(value);
  if (stripped === '' || stripped === '/' || /^[A-Za-z]:[\\/]$/.test(stripped)) {
    return '';
  }
  return `${stripped}-copy`;
}

export interface CloneProgressView {
  phase: ClonePhase;
  /** 当前阶段中文文案；运行中附带已传输字节 */
  text: string;
  /** 0–100 的可信进度；无字节总量或非运行态时不给百分比 */
  percent?: number;
  /** 「X / Y」格式的人类可读字节；只在有总量时返回 */
  sizes?: string;
  /** 仅 canCancel === true 且操作仍在进行时为 true */
  canCancel: boolean;
}

const CLONE_BYTES_PATTERN = /已传输 (\d{1,20}) \/ (\d{1,20}) 字节/;

function formatBytesShort(total: number): string {
  if (!Number.isFinite(total) || total < 0) {
    return '—';
  }
  if (total < 1024) {
    return `${total} B`;
  }
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = total / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** 从步骤消息解析可信字节；无总量不给百分比，也不提前判成功 */
function cloneBytesOf(
  message: string | undefined,
): { transferred: number; total: number } | undefined {
  const match = CLONE_BYTES_PATTERN.exec((message ?? '').trim());
  if (match === null) {
    return undefined;
  }
  const transferred = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(transferred) || !Number.isSafeInteger(total) || total <= 0) {
    return undefined;
  }
  return { transferred: Math.min(transferred, total), total };
}

/**
 * 克隆操作的展示换形：阶段取第一个未完成步骤，字节与百分比只来自面板写入的可信消息。
 * 终态口径：completed 才是成功；failed / needsReview 原样给出原因，绝不自动重试。
 */
export function cloneProgressView(operation: {
  status?: string;
  message?: string;
  canCancel?: boolean;
  steps?: Array<{ action?: string; status?: string; message?: string }>;
}): CloneProgressView {
  const phase = cloneOperationPhase(operation.status);
  const canCancel = operation.canCancel === true && (phase === 'pending' || phase === 'running');
  const message = (operation.message ?? '').trim();
  if (phase === 'completed') {
    return { phase, text: message === '' ? '克隆完成；新实例保持停止。' : message, percent: 100, canCancel };
  }
  if (phase === 'failed') {
    return { phase, text: message === '' ? '克隆失败。' : message, canCancel };
  }
  if (phase === 'needsReview') {
    return {
      phase,
      text: message === '' ? '克隆结果待核查；请按操作编号核对，不要重发克隆。' : message,
      canCancel,
    };
  }

  const activeIndex = (operation.steps ?? []).findIndex((step) => {
    const status = (step.status ?? '').trim().toLowerCase();
    return status === 'pending' || status === 'running';
  });
  if (activeIndex === -1) {
    return {
      phase,
      text: message === '' ? '克隆进行中…' : message,
      canCancel,
    };
  }
  const step = operation.steps?.[activeIndex];
  const action = (step?.action ?? '').trim();
  const label = CLONE_STEP_LABELS[action] ?? (action === '' ? '克隆' : action);
  const waiting = (step?.status ?? '').trim().toLowerCase() === 'pending';
  const bytes = cloneBytesOf(step?.message);
  const head = waiting ? `等待${label}` : `正在${label}`;
  if (bytes === undefined) {
    return { phase, text: waiting ? head : `${head}…`, canCancel };
  }
  const sizes = `${formatBytesShort(bytes.transferred)} / ${formatBytesShort(bytes.total)}`;
  return {
    phase,
    text: `${head}（${sizes}）`,
    // 复制进行中的百分比封顶 99.9%：字节传完也不代表操作成功
    percent: waiting ? undefined : Math.min(99.9, Math.round((bytes.transferred / bytes.total) * 1000) / 10),
    sizes,
    canCancel,
  };
}

// ---------- 提交断线的原编号保全 ----------

/** 接口错误的最小形状；只读 status / retryable，不依赖具体实现 */
interface CloneSubmitErrorShape {
  status?: number;
  retryable?: boolean;
}

function errorStatus(error: unknown): CloneSubmitErrorShape {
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
 * 提交失败后的处置：断线、超时或 5xx 属于「回执未核实」——原编号可能已被受理，
 * 只能按原编号查证（'verify'）；4xx 是后端明确拒绝，未受理，可换新号重提（'reset'）。
 */
export function cloneSubmitFailureAction(error: unknown): 'verify' | 'reset' {
  const { status, retryable } = errorStatus(error);
  if (status === undefined || status === 0 || status >= 500 || retryable === true) {
    return 'verify';
  }
  return 'reset';
}

/**
 * 未核实的提交在查证完成前必须锁定：禁止生成新编号重提，避免同一目录被克隆两次。
 * 待查编号已持久化，关窗重开或刷新后仍保持锁定；只有核查明确确认未受理（missing）、
 * 查证到可信回执或后端明确 4xx 拒绝（failed 语义由调用方决定清空）后，才允许生成新编号。
 */
export function cloneResubmitLocked(input: {
  pendingRequestId: string | null;
  verifyState: 'idle' | 'unverified' | 'missing';
}): boolean {
  if (input.pendingRequestId === null || input.pendingRequestId === '') {
    return false;
  }
  return input.verifyState === 'unverified';
}

/** 按原编号查证的结果处置：404 确认未受理可换号；其余失败继续持原编号再查 */
export function cloneVerifyAction(error: unknown): 'reset' | 'keep' {
  const { status } = errorStatus(error);
  return status === 404 ? 'reset' : 'keep';
}

/** 后端 InstanceOperation.status 的精确枚举；与 internal/instances/operation.go 的常量一一对应 */
const CLONE_OPERATION_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'completed',
  'failed',
  'needsReview',
]);

/**
 * 克隆回执的可信校验：POST 的 202 受理回执与 GET 查证回执共用同一标准。
 * 编号、克隆动作、源实例与状态全部与后端契约（action='clone'，状态为
 * pending/running/completed/failed/needsReview）精确一致才算可信；
 * 空 202、undefined、错号、错源、错动作或未知状态一律拒绝，
 * 由调用方保留原编号锁定在查证态，绝不误解锁进入进度。
 */
export function isTrustedCloneOperation(
  op: unknown,
  expectedRequestId: string,
  expectedSourceInstanceId: string,
): boolean {
  if (typeof op !== 'object' || op === null) {
    return false;
  }
  const raw = op as { id?: unknown; action?: unknown; instanceId?: unknown; status?: unknown };
  return (
    typeof raw.id === 'string' &&
    raw.id === expectedRequestId &&
    raw.action === 'clone' &&
    raw.instanceId === expectedSourceInstanceId &&
    typeof raw.status === 'string' &&
    CLONE_OPERATION_STATUSES.has(raw.status)
  );
}

// ---------- 未查证请求编号的持久化保全（B14） ----------

/** 持久化的未查证克隆请求：按当前账号 + 源实例隔离，断线、关窗重开或刷新后仍可按原编号查证 */
export interface ClonePendingRequest {
  requestId: string;
  name: string;
  workDir: string;
  createdAt: string;
}

/**
 * localStorage 安全读写封装：无 DOM 的单测环境或存储被禁用时静默降级。
 * 存储不可用只损失断线恢复能力，绝不阻塞提交或查证本身。
 */
export const clonePendingStorage = {
  read(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // 同上：不影响主流程
    }
  },
  remove(key: string): void {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // 同上：不影响主流程
    }
  },
};

/** 未查证请求的持久化键：账号与源实例双双隔离，换账号或换源实例互不可见 */
export function clonePendingKey(account: string, instanceId: string): string {
  return `gsm.clone.pending:${account.trim()}:${instanceId.trim()}`;
}

/** 提交前固定并持久化未查证请求编号；写入失败不阻塞提交 */
export function saveClonePendingRequest(
  account: string,
  instanceId: string,
  request: ClonePendingRequest,
): void {
  clonePendingStorage.write(clonePendingKey(account, instanceId), JSON.stringify(request));
}

/** 解析持久化载荷：requestId 必须是非空字符串；残缺或无法解析返回 null，不读写存储 */
export function parseClonePendingPayload(raw: string | null): ClonePendingRequest | null {
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const rawRequest = parsed as { requestId?: unknown; name?: unknown; workDir?: unknown; createdAt?: unknown };
  if (typeof rawRequest.requestId !== 'string' || rawRequest.requestId.trim() === '') {
    return null;
  }
  return {
    requestId: rawRequest.requestId,
    name: typeof rawRequest.name === 'string' ? rawRequest.name : '',
    workDir: typeof rawRequest.workDir === 'string' ? rawRequest.workDir : '',
    createdAt: typeof rawRequest.createdAt === 'string' ? rawRequest.createdAt : '',
  };
}

/**
 * 读取持久化的未查证请求。载荷残缺（无有效 requestId）或无法解析时
 * 视为无并顺手清除坏数据；不在这里判断业务上是否该解锁。
 */
export function loadClonePendingRequest(account: string, instanceId: string): ClonePendingRequest | null {
  const key = clonePendingKey(account, instanceId);
  const raw = clonePendingStorage.read(key);
  const parsed = parseClonePendingPayload(raw);
  if (parsed === null && raw !== null) {
    clonePendingStorage.remove(key);
  }
  return parsed;
}

/**
 * 只有拿到明确结论时才调用：查证到可信回执（进入进度或已知终态 completed/failed）、
 * 查证明确 404、或首次 POST 得到明确 4xx 拒绝。5xx / 断线绝不调用，持续锁定不换号。
 * 清除按 expectedRequestId 匹配：先重读当前存储值，仅当存储中的编号仍是本次会话
 * 持有的编号时才删除；另一标签页已写入新待查证编号（或记录已不存在）时绝不误删。
 */
export function clearClonePendingRequestIfMatches(
  account: string,
  instanceId: string,
  expectedRequestId: string,
): void {
  const stored = loadClonePendingRequest(account, instanceId);
  if (stored === null || stored.requestId !== expectedRequestId) {
    return;
  }
  clonePendingStorage.remove(clonePendingKey(account, instanceId));
}

// ---------- 跨标签实时同步（B14b）：storage 事件的最小处置 ----------

/** storage 事件里与本弹窗相关的字段；载荷为原始字符串，解析交给本模型 */
export interface CloneStorageSyncEvent {
  /** 弹窗当前阶段；只有表单与查证态会因另一标签的变化而调整 */
  phase: string;
  /** 本弹窗当前持有的待查证编号；无则 null */
  pendingRequestId: string | null;
  /** storage 事件的 key（null 视为无关事件） */
  eventKey: string | null;
  /** 本弹窗关心的持久化键（clonePendingKey(account, source.id)） */
  storageKey: string;
  /** 事件新值；null 表示该键被另一标签清空 */
  newValue: string | null;
  /** 事件旧值；清空事件里是被删前的原始载荷 */
  oldValue: string | null;
}

/** 同步动作：仅调整待查证编号、查证状态与弹窗阶段；phase 原样透传调用方的阶段枚举 */
export interface CloneStorageSyncAction {
  requestId: string | null;
  verifyState: 'idle' | 'unverified';
  phase: string;
}

/**
 * 另一标签页改动同一持久化键时的最小同步：
 * - 写入/更新：采纳载荷里的编号并进入查证态锁定，本窗口绝不生成新编号重提；
 * - 清空且被删编号正是本弹窗持有的待查证号：同步解除锁定回到表单；
 * - 其余事件（无关键、无关阶段、载荷残缺、删除的是别的编号）一律不动本弹窗状态。
 * 返回 null 表示本次事件与本弹窗无关。
 */
export function cloneStorageSyncAction(event: CloneStorageSyncEvent): CloneStorageSyncAction | null {
  if (event.eventKey === null || event.eventKey !== event.storageKey) {
    return null;
  }
  if (event.phase !== 'form' && event.phase !== 'unverified') {
    return null;
  }
  if (event.newValue !== null) {
    const written = parseClonePendingPayload(event.newValue);
    if (written === null) {
      return null;
    }
    return { requestId: written.requestId, verifyState: 'unverified', phase: 'unverified' };
  }
  const removed = parseClonePendingPayload(event.oldValue);
  if (removed === null || event.pendingRequestId === null || removed.requestId !== event.pendingRequestId) {
    return null;
  }
  return { requestId: null, verifyState: 'idle', phase: 'form' };
}
