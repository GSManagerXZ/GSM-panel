/**
 * 实例克隆弹窗的纯逻辑：源实例可克隆性判定、默认名称与目标目录建议、
 * 克隆进度的阶段与字节换算、协作取消可用性。
 * 不依赖 React、不发请求，便于用 `node --test` 直接覆盖。
 */

/** 克隆操作各步骤的中文阶段；action 与后端 clone.go 的固定步骤一一对应 */
const CLONE_STEP_LABELS: Readonly<Record<string, string>> = {
  'file.cloneDirectory.export.submit': '源节点打包',
  'file.cloneDirectory.import.submit': '传输、校验并解包',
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

/** 迟到 404 未清成共享记录时弹窗的目标状态：解锁回表单，或保留/改持编号继续查证 */
export interface CloneVerifyMissingOutcome {
  /** 解锁时为 null；继续查证时为保留或改持的编号 */
  requestId: string | null;
  verifyState: 'idle' | 'unverified' | 'missing';
  phase: 'form' | 'unverified';
  /** 展示给用户的中文说明 */
  failure: string;
}

/**
 * 确定未受理（404）却未能清除共享记录时的弹窗状态转换（纯函数）：
 * 条件清除真正成功（或重读发现记录已不存在）才允许解锁回表单重新提交；
 * 记录仍在——同号仍在 submitting（另一标签 POST 在途）或已被其他标签推进——
 * 则本次 404 不是确定结论：重读当前记录，保留现有编号与查证态，绝不误清、
 * 绝不误报「可重提」；记录已被换成新编号时改持新编号继续查证。
 * 发起查询时记录尚在 submitting（snapshotPhase='submitting'）时，即便共享记录
 * 已在查询在途期间被合法清除（持有标签拿到可信受理回执后清号，重读为空），
 * 这次 404 也只是「请求尚未到达服务端」的竞态回执，绝不是确定结论：
 * POST 完全可能在 404 返回之后才被受理——一律保留原编号与查证态，提示按原号
 * 重新查证（重查能拿到可信回执即接管进度；POST 已死则新快照下的 404 才解锁），
 * 绝不误报未受理、绝不允许换号重提造成双克隆。
 * 展示状态与提交前「重读持久化记录」的挡回逻辑严格一致：报可重提的当次重读必为空，
 * 且发起查询时记录不在提交阶段。
 */
export function cloneVerifyMissingOutcome(input: {
  requestId: string;
  /** 条件清除是否真正移除了共享记录 */
  cleared: boolean;
  /** 清除失败（或未尝试）后重读到的当前共享记录 */
  stored: ClonePendingRequest | null;
  /** 发起查询时共享记录的阶段快照；submitting 期间发起的查询，404 绝不是确定结论 */
  snapshotPhase?: ClonePendingPhase;
}): CloneVerifyMissingOutcome {
  const unlock = (prefix: string): CloneVerifyMissingOutcome => ({
    requestId: null,
    verifyState: 'missing',
    phase: 'form',
    failure: `原编号 ${input.requestId} 未受理（查询返回不存在）；${prefix}已解除锁定，可重新提交克隆。`,
  });
  if (input.cleared) {
    return unlock('');
  }
  if (input.snapshotPhase === 'submitting') {
    return {
      requestId: input.requestId,
      verifyState: 'unverified',
      phase: 'unverified',
      failure: `原编号 ${input.requestId} 查询返回不存在，但查询是在提交仍在途时发起的；本次 404 不是确定结论，已保留查证态，请按原编号重新查证，确认未受理前不会生成新编号重提。`,
    };
  }
  if (input.stored === null) {
    return unlock('共享记录已被清除，');
  }
  if (input.stored.requestId !== input.requestId) {
    return {
      requestId: input.stored.requestId,
      verifyState: 'unverified',
      phase: 'unverified',
      failure: `原编号 ${input.requestId} 查询返回不存在，但共享记录已被换成新编号 ${input.stored.requestId}；请改按新编号查证，确认未受理前不会生成新编号重提。`,
    };
  }
  const stage =
    input.stored.phase === 'submitting'
      ? '仍在提交阶段（提交可能尚未到达服务端或另一标签正在提交）'
      : '已被其他标签页推进';
  return {
    requestId: input.stored.requestId,
    verifyState: 'unverified',
    phase: 'unverified',
    failure: `原编号 ${input.requestId} 查询返回不存在，但共享记录${stage}；本次 404 不是确定结论，已保留查证态，请稍后再查，确认未受理前不会生成新编号重提。`,
  };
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
 * 顶层 message 与 steps 按渲染实际读取的字段做最小类型校验：steps 必须是数组
 * 且元素为非空对象，status/action 必须是字符串、message 出现时必须是字符串；
 * 畸形嵌套（如 steps:[null] 或数字消息）一律整单拒绝，绝不带病进入渲染崩溃。
 */
export function isTrustedCloneOperation(
  op: unknown,
  expectedRequestId: string,
  expectedSourceInstanceId: string,
): boolean {
  if (typeof op !== 'object' || op === null) {
    return false;
  }
  const raw = op as {
    id?: unknown;
    action?: unknown;
    instanceId?: unknown;
    status?: unknown;
    message?: unknown;
    steps?: unknown;
  };
  return (
    typeof raw.id === 'string' &&
    raw.id === expectedRequestId &&
    raw.action === 'clone' &&
    raw.instanceId === expectedSourceInstanceId &&
    typeof raw.status === 'string' &&
    CLONE_OPERATION_STATUSES.has(raw.status) &&
    (raw.message === undefined || typeof raw.message === 'string') &&
    validCloneOperationSteps(raw.steps)
  );
}

/** cloneProgressView 会读取 step.status/action/message 并直接 trim：类型不合法的步骤整单拒绝 */
function validCloneOperationSteps(steps: unknown): boolean {
  if (steps === undefined) {
    return true;
  }
  if (!Array.isArray(steps)) {
    return false;
  }
  return steps.every((step) => {
    if (typeof step !== 'object' || step === null) {
      return false;
    }
    const raw = step as { status?: unknown; action?: unknown; message?: unknown };
    return (
      typeof raw.status === 'string' &&
      typeof raw.action === 'string' &&
      (raw.message === undefined || typeof raw.message === 'string')
    );
  });
}

// ---------- 未查证请求编号的持久化保全（B14） ----------

/** 共享记录的提交阶段：submitting = POST 仍在途；verify = POST 已结束但结果未核实 */
export type ClonePendingPhase = 'submitting' | 'verify';

/** 持久化的未查证克隆请求：按当前账号 + 源实例隔离，断线、关窗重开或刷新后仍可按原编号查证 */
export interface ClonePendingRequest {
  requestId: string;
  name: string;
  workDir: string;
  createdAt: string;
  /** 提交阶段；404 清号必须排除 submitting，避免在途 POST 被并发查询的竞态 404 误判未受理 */
  phase: ClonePendingPhase;
  /** 每次阶段推进递增；清除必须与发起查询时读到的快照完全一致 */
  version: number;
  /** 写入 submitting 记录的页面随机 ID（每页加载生成一次）；verify 记录不需要。旧载荷缺省 */
  ownerId?: string;
  /** submitting 记录最近一次心跳续租时间（epoch 毫秒）；仅 submitting 阶段有意义。旧载荷缺省 */
  updatedAt?: number;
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

/** 解析持久化载荷：requestId 必须是非空字符串；残缺或无法解析返回 null，不读写存储。
 * 旧版本载荷没有 phase/version 字段：POST 写入即已结束，按 verify + 版本 1 兜底。 */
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
  const rawRequest = parsed as {
    requestId?: unknown;
    name?: unknown;
    workDir?: unknown;
    createdAt?: unknown;
    phase?: unknown;
    version?: unknown;
    ownerId?: unknown;
    updatedAt?: unknown;
  };
  if (typeof rawRequest.requestId !== 'string' || rawRequest.requestId.trim() === '') {
    return null;
  }
  const request: ClonePendingRequest = {
    requestId: rawRequest.requestId,
    name: typeof rawRequest.name === 'string' ? rawRequest.name : '',
    workDir: typeof rawRequest.workDir === 'string' ? rawRequest.workDir : '',
    createdAt: typeof rawRequest.createdAt === 'string' ? rawRequest.createdAt : '',
    phase: rawRequest.phase === 'submitting' ? 'submitting' : 'verify',
    version:
      typeof rawRequest.version === 'number' &&
      Number.isSafeInteger(rawRequest.version) &&
      rawRequest.version >= 1
        ? rawRequest.version
        : 1,
  };
  // 存活字段只在合法时才写入键：旧版本载荷缺省时不新增键，保持与既有快照比对兼容。
  if (typeof rawRequest.ownerId === 'string' && rawRequest.ownerId.trim() !== '') {
    request.ownerId = rawRequest.ownerId;
  }
  if (
    typeof rawRequest.updatedAt === 'number' &&
    Number.isSafeInteger(rawRequest.updatedAt) &&
    rawRequest.updatedAt > 0
  ) {
    request.updatedAt = rawRequest.updatedAt;
  }
  return request;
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

/** 发起查证或提交时读到的共享记录快照；清除时逐项比对，防止迟到响应按同号误删已推进的记录 */
export type ClonePendingSnapshot = Pick<ClonePendingRequest, 'requestId' | 'phase' | 'version'>;

export function clonePendingSnapshot(request: ClonePendingRequest): ClonePendingSnapshot {
  return { requestId: request.requestId, phase: request.phase, version: request.version };
}

/**
 * 只有拿到明确结论时才调用：查证到可信回执（进入进度或已知终态 completed/failed）、
 * 查证明确 404、或首次 POST 得到明确 4xx 拒绝。5xx / 断线绝不调用，持续锁定不换号。
 * 清除按三层核对，任一层不符都保留记录：
 * ① 存储中的编号仍是本次持有的编号，另一标签页已换新记录时绝不误删；
 * ② 记录不在 submitting 阶段——POST 在途期间发起的查询拿到的 404 可能只是
 *    「请求尚未到达服务端」的竞态，绝不能凭它清号解锁（可信回执与明确 4xx
 *    这类正面结论可经 options 显式放行 submitting）；
 * ③ 提供快照时，记录的阶段与版本必须与发起查询时读到的快照完全一致，
 *    迟到的 404 撞上另一标签页推进过的记录（版本已变）时拒绝清除。
 * 返回是否真正清除。
 */
export function clearClonePendingRequestIfMatches(
  account: string,
  instanceId: string,
  expectedRequestId: string,
  snapshot?: ClonePendingSnapshot,
  options?: { allowSubmitting?: boolean },
): boolean {
  const stored = loadClonePendingRequest(account, instanceId);
  if (stored === null || stored.requestId !== expectedRequestId) {
    return false;
  }
  if (stored.phase === 'submitting' && options?.allowSubmitting !== true) {
    return false;
  }
  if (snapshot !== undefined && (stored.phase !== snapshot.phase || stored.version !== snapshot.version)) {
    return false;
  }
  clonePendingStorage.remove(clonePendingKey(account, instanceId));
  return true;
}

/**
 * 未知结果转查证态时推进共享记录（严格 CAS）：仅当存储记录仍与本请求精确同号、
 * 同为 submitting、同归属（ownerId）且同版本时，才推进为 verify 并递增版本。
 * 记录已不存在（另一标签已按可信 GET 清掉本请求）或已被换成其他编号/更高版本时
 * 一律放弃写回并返回 false——迟到的断线或无效回执绝不是结论，绝不覆盖空记录上的
 * 已清号或任何其他在途请求，绝不让新请求丢号且无法续租。
 * 其他标签页在 submitting 阶段发起的迟到 404 查询版本失配后无法清号，
 * 本机刷新或重开弹窗仍按原编号恢复查证。
 */
export function saveClonePendingRequestVerify(
  account: string,
  instanceId: string,
  request: ClonePendingRequest,
): boolean {
  const key = clonePendingKey(account, instanceId);
  const raw = clonePendingStorage.read(key);
  const current = parseClonePendingPayload(raw);
  if (
    current === null ||
    raw === null ||
    current.requestId !== request.requestId ||
    current.phase !== 'submitting' ||
    current.ownerId !== request.ownerId ||
    current.version !== request.version
  ) {
    return false;
  }
  // verify 记录不再需要存活字段：ownerId/updatedAt 是 submitting 专属的租约信息。
  const advanced: ClonePendingRequest = {
    requestId: current.requestId,
    name: current.name,
    workDir: current.workDir,
    createdAt: current.createdAt,
    phase: 'verify',
    version: current.version + 1,
  };
  return compareAndWriteClonePending(key, raw, JSON.stringify(advanced));
}

// ---------- submitting 在途存活与租约收口（三轮 B2） ----------

/** 在途 POST 的存活心跳间隔：持续为本页拥有的 submitting 记录取续租约 */
export const CLONE_SUBMIT_HEARTBEAT_MS = 5_000;

/** submitting 记录的存活租约：超过该时长仍无心跳即视为原页面已死亡，可被收口推进 */
export const CLONE_SUBMIT_LEASE_MS = 30_000;

/**
 * 每页加载一次的内存随机 ID：标记本页写入的 submitting 记录归属。
 * pagehide 释放与心跳续租都按它精确匹配，绝不碰其他标签页的在途记录。
 */
export function createPageOwnerId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * submitting 记录的存活判定：owner 页面靠心跳刷新 updatedAt 续租，
 * 超过租约仍无心跳即视为原页面已死亡（硬崩溃等无 pagehide 的退出）。
 * 非 submitting 记录没有租约概念；旧载荷缺 updatedAt 或旧版本遗留的
 * submitting 记录按已过期兜底，保证重开后总能被收口推进，绝无永久挡回。
 */
export function cloneSubmittingLeaseAlive(request: ClonePendingRequest, now: number): boolean {
  if (request.phase !== 'submitting') {
    return false;
  }
  const updatedAt = typeof request.updatedAt === 'number' ? request.updatedAt : 0;
  return now - updatedAt < CLONE_SUBMIT_LEASE_MS;
}

/** 轻量 CAS：仅当存储里的原始载荷仍与读取时完全一致才回写；竞态下宁可放弃也不盲目覆盖 */
function compareAndWriteClonePending(key: string, expectedRaw: string, next: string): boolean {
  if (clonePendingStorage.read(key) !== expectedRaw) {
    return false;
  }
  clonePendingStorage.write(key, next);
  return true;
}

/**
 * pagehide（关闭/刷新/跳转）与卸载时的立即释放：仅当记录仍是 submitting 且编号、
 * ownerId 都与本页一致时，CAS 推进为 verify 并递增版本——页面退出后 POST 生死未知，
 * 查证语义正确；其他标签页的在途提交不受本页退出影响。返回推进后的记录，未动则 null。
 * 传入 exact 时（在途生命周期句柄按自身身份释放）：编号与版本还必须与句柄绑定时的
 * 记录完全一致——一个句柄只处置它自己创建的那条 submitting 记录，同键的后续记录
 * （另一请求已换号写入）或已推进过的记录都绝不误动。
 */
export function releaseOwnedCloneSubmitting(
  account: string,
  instanceId: string,
  ownerId: string,
  exact?: { requestId?: string; version?: number },
): ClonePendingRequest | null {
  const key = clonePendingKey(account, instanceId);
  const raw = clonePendingStorage.read(key);
  const current = parseClonePendingPayload(raw);
  if (current === null || raw === null || current.phase !== 'submitting' || current.ownerId !== ownerId) {
    return null;
  }
  if (exact?.requestId !== undefined && current.requestId !== exact.requestId) {
    return null;
  }
  if (exact?.version !== undefined && current.version !== exact.version) {
    return null;
  }
  const advanced: ClonePendingRequest = {
    requestId: current.requestId,
    name: current.name,
    workDir: current.workDir,
    createdAt: current.createdAt,
    phase: 'verify',
    version: current.version + 1,
  };
  if (!compareAndWriteClonePending(key, raw, JSON.stringify(advanced))) {
    return null;
  }
  return advanced;
}

/**
 * 在途 POST 心跳：仅刷新本页拥有的 submitting 记录的 updatedAt（续租），
 * 不改阶段与版本——发起提交的标签页持有的快照仍能精确比对。编号、ownerId、
 * 阶段任一不符即放弃，绝不碰其他标签页推进过的记录。传入 expectedVersion 时
 * （在途生命周期心跳按绑定时的版本续租）：版本失配（记录已被推进或已换新请求）
 * 同样放弃，旧 flight 绝不给同键的新请求续租。
 */
export function touchOwnedCloneSubmitting(
  account: string,
  instanceId: string,
  ownerId: string,
  requestId: string,
  now: number,
  expectedVersion?: number,
): void {
  const key = clonePendingKey(account, instanceId);
  const raw = clonePendingStorage.read(key);
  const current = parseClonePendingPayload(raw);
  if (current === null || raw === null) {
    return;
  }
  if (
    current.phase !== 'submitting' ||
    current.ownerId !== ownerId ||
    current.requestId !== requestId
  ) {
    return;
  }
  if (expectedVersion !== undefined && current.version !== expectedVersion) {
    return;
  }
  compareAndWriteClonePending(key, raw, JSON.stringify({ ...current, updatedAt: now }));
}

/**
 * 收口租约已过期的遗留 submitting 记录（原页面硬崩溃、无 pagehide）：
 * 仅当记录仍是 submitting 且租约已死时，CAS 推进为 verify 并递增版本。
 * 推进后必须按新 verify 快照重新查证——只有新快照下的确定 404 才允许清号解锁。
 * 返回推进后的记录；记录不存在、已是 verify 或租约未过期时返回 null。
 */
export function reclaimExpiredCloneSubmitting(
  account: string,
  instanceId: string,
  now: number,
): ClonePendingRequest | null {
  const key = clonePendingKey(account, instanceId);
  const raw = clonePendingStorage.read(key);
  const current = parseClonePendingPayload(raw);
  if (current === null || raw === null || current.phase !== 'submitting') {
    return null;
  }
  if (cloneSubmittingLeaseAlive(current, now)) {
    return null;
  }
  const advanced: ClonePendingRequest = {
    requestId: current.requestId,
    name: current.name,
    workDir: current.workDir,
    createdAt: current.createdAt,
    phase: 'verify',
    version: current.version + 1,
  };
  if (!compareAndWriteClonePending(key, raw, JSON.stringify(advanced))) {
    return null;
  }
  return advanced;
}

/** 弹窗恢复/提交前重读时的存活结算结果 */
export interface ClonePendingReconcileResult {
  /** 结算后的当前记录；无记录时为 null */
  request: ClonePendingRequest | null;
  /** 本次调用是否把租约已过期的遗留 submitting 记录 CAS 推进成了 verify */
  reclaimedFromSubmitting: boolean;
}

/**
 * 恢复查证态与提交前重读共用的存活结算：submitting 记录租约已过期时
 * CAS 推进为 verify（递增版本）并如实回报；仍存活的在途提交与 verify 记录原样返回。
 * 推进后调用方按新快照重新 GET——只有新 verify 快照的确定 404 才能清号解锁。
 */
export function reconcileClonePendingRequest(
  account: string,
  instanceId: string,
  now: number,
): ClonePendingReconcileResult {
  const current = loadClonePendingRequest(account, instanceId);
  if (current === null || current.phase !== 'submitting') {
    return { request: current, reclaimedFromSubmitting: false };
  }
  if (cloneSubmittingLeaseAlive(current, now)) {
    return { request: current, reclaimedFromSubmitting: false };
  }
  const reclaimed = reclaimExpiredCloneSubmitting(account, instanceId, now);
  if (reclaimed !== null) {
    return { request: reclaimed, reclaimedFromSubmitting: true };
  }
  return { request: loadClonePendingRequest(account, instanceId), reclaimedFromSubmitting: false };
}

// ---------- 四轮收口 B3：模块级在途提交生命周期（弹窗卸载不再推进 verify） ----------

/**
 * 在途生命周期所需的最小页面能力：定时器、pagehide 监听与当前时钟。
 * 由弹窗注入真实 window 实现，单测注入假时钟与假监听器，模型本身不依赖 DOM。
 */
export interface CloneSubmitFlightHost {
  setInterval(handler: () => void, ms: number): number;
  clearInterval(handle: number): void;
  addPagehideListener(listener: () => void): void;
  removePagehideListener(listener: () => void): void;
  now(): number;
}

/** 绑定一个在途提交生命周期所需的最小描述：句柄续租与释放均按它精确匹配 */
export interface CloneSubmitFlightSpec {
  account: string;
  instanceId: string;
  requestId: string;
  /** 发起提交页面的随机归属 ID */
  ownerId: string;
  /** 绑定时共享记录的版本：续租与 pagehide 推进只作用于精确同版本的记录 */
  version: number;
}

/** 单个在途提交生命周期的句柄：begin 返回、end 凭它收口，多个并发 flight 相互独立 */
export interface CloneSubmitFlightHandle extends CloneSubmitFlightSpec {
  /** 唯一实例令牌：区分每一次绑定，旧新句柄（即便同号同归属）也绝不混淆 */
  readonly token: string;
}

/** 一条在途克隆提交生命周期：持有在模块级，弹窗组件卸载（SPA 切页）不影响它 */
interface ActiveCloneSubmitFlight extends CloneSubmitFlightSpec {
  token: string;
  heartbeatHandle: number;
  host: CloneSubmitFlightHost;
}

/** 本页全部活跃的在途提交生命周期：多并发相互独立，各句柄只作用于自身 */
const activeCloneSubmitFlights = new Map<string, ActiveCloneSubmitFlight>();

/** 有在途生命周期期间共享注册一次的 pagehide 监听；活跃集合清空后才注销 */
let cloneSubmitPagehideListener: (() => void) | null = null;
let cloneSubmitPagehideHost: CloneSubmitFlightHost | null = null;

/**
 * 收回单个生命周期：只停自己的心跳并把自己移出活跃集合；只有集合清空时才注销
 * 共享的 pagehide 监听。旧句柄重复收回是空操作，绝不波及同号或异号的其他活跃 flight。
 */
function stopCloneSubmitFlight(token: string): void {
  const flight = activeCloneSubmitFlights.get(token);
  if (flight === undefined) {
    return;
  }
  activeCloneSubmitFlights.delete(token);
  flight.host.clearInterval(flight.heartbeatHandle);
  if (
    activeCloneSubmitFlights.size === 0 &&
    cloneSubmitPagehideListener !== null &&
    cloneSubmitPagehideHost !== null
  ) {
    cloneSubmitPagehideHost.removePagehideListener(cloneSubmitPagehideListener);
    cloneSubmitPagehideListener = null;
    cloneSubmitPagehideHost = null;
  }
}

/**
 * pagehide（关闭/刷新/跳转）：POST 生死未知，遍历本页全部活跃在途生命周期，
 * 把每条仍与句柄身份（编号、归属、版本）精确一致的 submitting 记录推进为 verify
 * 并停掉各自心跳；活跃集合清空后才注销共享监听。这是生命周期在 POST 仍存活时
 * 唯一允许推进共享记录的路径；硬崩溃（无 pagehide）仍由 30s 租约兜底收口。
 */
function releaseCloneSubmitFlightsOnPagehide(): void {
  for (const flight of [...activeCloneSubmitFlights.values()]) {
    releaseOwnedCloneSubmitting(flight.account, flight.instanceId, flight.ownerId, {
      requestId: flight.requestId,
      version: flight.version,
    });
    stopCloneSubmitFlight(flight.token);
  }
}

/**
 * 把在途提交生命周期绑定到模块级（收口 B3）并返回独立句柄：每个 flight 拥有唯一
 * 实例令牌与独立心跳定时器，POST 未结束前按绑定身份（编号、归属、版本）持续心跳
 * 续租，续租与结束推进跟随在途请求本身而非弹窗组件——SPA 切页卸载弹窗仅解绑
 * UI 订阅，绝不推进 verify，也绝不影响同页并发其他 flight 的续租，消除「卸载先
 * 推进 verify → 重开查证凭先到的 GET 404 清号换号 → 原 POST 到达后又被受理」
 * 的双克隆。pagehide 退出仍立即把各活跃句柄名下的 submitting 推进为 verify 并
 * 清理全部定时器；监听只在有活跃请求时注册，集合清空即注销，不泄漏。
 */
export function beginCloneSubmitFlight(
  flight: CloneSubmitFlightSpec,
  host: CloneSubmitFlightHost,
): CloneSubmitFlightHandle {
  // 唯一实例令牌：复用页面归属 ID 的随机生成器（同形状，每次绑定不重复）。
  const token = createPageOwnerId();
  const registered: ActiveCloneSubmitFlight = {
    token,
    account: flight.account,
    instanceId: flight.instanceId,
    requestId: flight.requestId,
    ownerId: flight.ownerId,
    version: flight.version,
    heartbeatHandle: host.setInterval(() => {
      // 只给与本句柄身份（编号、归属、版本）精确一致的 submitting 记录续租：
      // 同页其他并发 flight 的记录或已被推进/换号的记录一律不碰。
      touchOwnedCloneSubmitting(
        registered.account,
        registered.instanceId,
        registered.ownerId,
        registered.requestId,
        host.now(),
        registered.version,
      );
    }, CLONE_SUBMIT_HEARTBEAT_MS),
    host,
  };
  activeCloneSubmitFlights.set(token, registered);
  // 共享 pagehide 监听只在首个活跃生命周期出现时注册，集合清空时统一注销。
  if (cloneSubmitPagehideListener === null) {
    cloneSubmitPagehideListener = releaseCloneSubmitFlightsOnPagehide;
    cloneSubmitPagehideHost = host;
    host.addPagehideListener(cloneSubmitPagehideListener);
  }
  return {
    token,
    account: flight.account,
    instanceId: flight.instanceId,
    requestId: flight.requestId,
    ownerId: flight.ownerId,
    version: flight.version,
  };
}

/**
 * 单个在途提交已确定结束（可信/不可信回执或明确失败）时凭句柄收回该生命周期：
 * 只停该句柄的心跳并把它移出活跃集合，不碰存储——共享记录已由调用方各分支按结论
 * 处置（清除或推进 verify），也绝不影响同号或异号的其他活跃 flight。之后页面退出
 * 不再需要该句柄参与 pagehide 释放；传入 null 或已收回的句柄均为空操作。
 */
export function endCloneSubmitFlight(handle: CloneSubmitFlightHandle | null): void {
  if (handle === null) {
    return;
  }
  stopCloneSubmitFlight(handle.token);
}

/** 本页当前是否存在未收口的在途提交生命周期（单测断言与防御检查用） */
export function hasActiveCloneSubmitFlight(): boolean {
  return activeCloneSubmitFlights.size > 0;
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
 * - 被删载荷仍处于 submitting：清除侧本不该放行提交中的记录，这多半是清除方
 *   在 POST 在途竞态下按迟到 404 误判未受理，本弹窗绝不同步解锁，继续按原编号查证；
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
  if (removed.phase === 'submitting') {
    return null;
  }
  return { requestId: null, verifyState: 'idle', phase: 'form' };
}
