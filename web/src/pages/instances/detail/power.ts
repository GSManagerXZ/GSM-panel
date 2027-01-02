/**
 * 实例详情页的可测纯逻辑：状态判定、电源换形、操作阶段、删除确认闸门、
 * 资源换算、图表路径与 int64 请求转换。
 *
 * 这个文件**故意不 import 任何模块**（包括同目录文件），这样 `node --test`
 * 能直接按 ESM 加载它做回归；依赖格式化或共享文案的部分留在 model.ts。
 */

export function isRunningState(state: string | undefined): boolean {
  return (state ?? '').trim().toLowerCase() === 'running';
}

export function isStoppingState(state: string | undefined): boolean {
  return (state ?? '').trim().toLowerCase() === 'stopping';
}

export function isStartingState(state: string | undefined): boolean {
  return (state ?? '').trim().toLowerCase() === 'starting';
}

export function isStoppedState(state: string | undefined): boolean {
  const raw = (state ?? '').trim().toLowerCase();
  return raw === 'stopped' || raw === 'exited';
}

/**
 * 终端与资源只认服务器核实的布尔位 === true：
 * 后端只在「有运行代次、状态 running/stopping、runMode 对应」时才置 true，
 * 位缺失或 false 时前端不按已保存配置猜支持（旧 Runner、离线、PTY 无资源都落在这里）。
 */
export function terminalCapable(input: { terminal?: boolean }): boolean {
  return input.terminal === true;
}

export function resourceCapable(input: { resources?: boolean }): boolean {
  return input.resources === true;
}

/**
 * 活动代次 = 有代次编号且状态为运行中/停止中。
 * Agent 已退出的快照仍可能带原 runId/runMode，不能据此说「当前运行代次」。
 */
export function activeRunGeneration(state: string | undefined, runId: string | undefined): boolean {
  return (runId ?? '') !== '' && (isRunningState(state) || isStoppingState(state));
}

/**
 * 运行视图（终端、资源、停机方式提示）只认当前代次的实际方式；
 * 没有活动代次或节点未返回 runMode 时才退回已保存方式，避免保存新方式后把原代次说错。
 */
export function activeRunMode(runMode: string | undefined, savedMode: string, activeRun: boolean): string {
  const observed = (runMode ?? '').trim();
  return activeRun && observed !== '' ? observed : savedMode;
}

/** 已保存方式与当前运行代次不同：保存只改下次启动，界面据此提示生效时机 */
export function modeChangedSinceRun(runMode: string | undefined, savedMode: string, activeRun: boolean): boolean {
  const observed = (runMode ?? '').trim();
  return activeRun && observed !== '' && observed !== savedMode;
}

export type PowerAction = 'start' | 'stop' | 'restart' | 'forceStop';

export function powerActionLabel(action: PowerAction): string {
  switch (action) {
    case 'start':
      return '开启';
    case 'stop':
      return '停止';
    case 'restart':
      return '重启';
    case 'forceStop':
      return '立即终止';
  }
}

export type OperationPhase = 'pending' | 'completed' | 'failed' | 'needsReview' | 'unknown';

export interface OperationStep {
  action?: string;
  target?: string;
  /** 含特殊的 'leftUnchanged'：该步保持原状，不是布尔字段 */
  status?: string;
  message?: string;
  /** 原请求编号；用于按原记录核对，不重放 */
  requestId?: string;
  /** 原任务编号；没有下层任务时为空 */
  taskId?: string;
}

export interface OperationView {
  id: string;
  instanceId?: string;
  action?: string;
  /** 后端固定枚举：pending / running / needsReview / completed / failed */
  status: string;
  message?: string;
  createdAt?: string;
  updatedAt?: string;
  steps?: OperationStep[];
  /**
   * 是否提供「核对原保存」：后端按原单类型、实例方式与账号角色核实后才给 true。
   * 只有原生普通进程的待核查编辑单、且调用者是超级管理时才会是 true；
   * 前端不另算一遍权限（REST 与界面共用同一判定）。
   */
  canReconcileEdit?: boolean;
  /**
   * 核对结论的唯一明确标记：后端只在节点确实确认「原保存未应用并封存原请求」时给
   * 'notApplied'。其他 failed 不能推断成未应用，只能按原回执说明。
   */
  editReconcileResult?: string;
}

/** 电源动作完成后的口径：只有终态可信时才说「已停止/已启动」 */
/** 单条成功提示：启动成功 / 停止成功，每次操作只给这一条 */
export function powerSuccessText(action: PowerAction, instanceName: string): string {
  const done = {
    start: '启动成功',
    stop: '停止成功',
    restart: '重启成功',
    forceStop: '已立即终止',
  } as const;
  return `「${instanceName}」${done[action]}`;
}

export function powerResultText(action: PowerAction, phase: OperationPhase): string {
  const done = {
    start: '已启动新的运行代次',
    stop: '已停止，节点确认原代次退出',
    restart: '已重启：新代次按已保存配置启动',
    forceStop: '已按立即终止处理',
  } as const;
  const failed = {
    start: '启动失败',
    stop: '停止失败',
    restart: '重启失败',
    forceStop: '终止失败',
  } as const;
  if (phase === 'completed') {
    return done[action];
  }
  if (phase === 'failed') {
    return failed[action];
  }
  if (phase === 'needsReview') {
    return `${powerActionLabel(action)}的结果待核查`;
  }
  return `${powerActionLabel(action)}已受理，但尚未拿到终态`;
}

export interface PowerButton {
  action: PowerAction;
  label: string;
  tone: 'primary' | 'danger' | 'default';
  disabled: boolean;
  hint: string;
}

/**
 * 电源组按状态换形，位置不变：
 * 已停 → 开启；运行中 → 重启、停止；停止中 → 立即终止占「停止」的位置；
 * 启动中与状态未知不派发动作，先说明原因。
 * gracefulStop / forceStop 由后端按实际运行代次核实：旧 Runner 或离线时为 false，
 * 此时不把旧的强制停止冒充成正常停止。
 */
export function powerButtons(input: {
  state: string | undefined;
  hasRun: boolean;
  busy: boolean;
  gracefulStop: boolean;
  forceStop: boolean;
}): PowerButton[] {
  const { state, hasRun, busy, gracefulStop, forceStop } = input;
  const missingRun = '缺少当前运行代次，节点无法核对目标，不派发操作。';
  const noGraceful =
    '节点没有确认这个代次支持正常停止（旧 Runner 或离线），不能用强制停止冒充正常停止。';

  if (isRunningState(state)) {
    return [
      {
        action: 'restart',
        label: powerActionLabel('restart'),
        tone: 'default',
        disabled: busy || !hasRun || !gracefulStop,
        hint: !hasRun ? missingRun : !gracefulStop ? noGraceful : '正常停止原运行，确认退出后按已保存配置启动新代次。',
      },
      {
        action: 'stop',
        label: powerActionLabel('stop'),
        tone: 'danger',
        disabled: busy || !hasRun || !gracefulStop,
        hint: !hasRun ? missingRun : !gracefulStop ? noGraceful : '向当前代次发送正常停止；确认退出前不算停止完成。',
      },
    ];
  }

  if (isStoppingState(state)) {
    return [
      {
        action: 'forceStop',
        label: powerActionLabel('forceStop'),
        tone: 'danger',
        disabled: busy || !hasRun || !forceStop,
        hint: !hasRun
          ? missingRun
          : !forceStop
            ? '节点没有确认这个代次支持立即终止（旧 Runner 或离线），不派发强停。'
            : '仅对仍在等待的原停止任务生效：可能丢失未保存进度，不等待旧停止任务排完。',
      },
      {
        action: 'restart',
        label: powerActionLabel('restart'),
        tone: 'default',
        disabled: true,
        hint: '原代次仍在停止中，不能重启。',
      },
    ];
  }

  if (isStartingState(state)) {
    return [
      {
        action: 'stop',
        label: powerActionLabel('stop'),
        tone: 'danger',
        disabled: true,
        hint: '正在启动，还没有可核对的运行代次；等节点返回结果后再操作。',
      },
    ];
  }

  if (isStoppedState(state)) {
    return [
      {
        action: 'start',
        label: powerActionLabel('start'),
        tone: 'primary',
        disabled: busy,
        hint: '按已保存配置启动；成功后是新的运行代次。',
      },
    ];
  }

  return [
    {
      action: 'start',
      label: powerActionLabel('start'),
      tone: 'primary',
      disabled: true,
      hint: '当前状态未确认，不派发电源操作。请刷新或核对节点状态。',
    },
  ];
}

/**
 * 叠加上「已有在办操作」的阻塞：只阻塞同名动作（以及 start），
 * 不把停止中的「立即终止」一起锁死——强停是另一个独立操作，
 * 是否可用由状态与 forceStop 能力决定。
 */
export function applyPowerBlocks(buttons: PowerButton[], blocked: PowerAction[]): PowerButton[] {
  return buttons.map((button) =>
    blocked.includes(button.action)
      ? {
          ...button,
          disabled: true,
          hint: `${powerActionLabel(button.action)}已有在办操作；等结果返回或核对原操作后再试，不要重复提交。`,
        }
      : button,
  );
}

export function storagePowerBlockHint(reason?: string): string {
  const detail = (reason ?? '').trim();
  return detail === ''
    ? '磁盘使用受限，当前不能启动或重启；请删除文件释放空间，或由管理员调整配额。'
    : `${detail} 当前不能启动或重启；请删除文件或调整配额后重试。`;
}

/**
 * 磁盘锁定只抑制启动与重启：停止、立即终止保持原判断，
 * 不把“不能起新代次”误做成“不能停掉当前实例”。
 */
export function applyStoragePowerBlock(
  buttons: PowerButton[],
  storage: { locked: boolean; reason?: string },
): PowerButton[] {
  if (!storage.locked) {
    return buttons;
  }
  return buttons.map((button) =>
    button.action === 'start' || button.action === 'restart'
      ? {
          ...button,
          disabled: true,
          hint: storagePowerBlockHint(storage.reason),
        }
      : button,
  );
}

/**
 * 节点离线：电源组保留原位但全部不可派发，原因统一写成节点连接事实，
 * 不借用「缺少运行代次」「旧 Runner」等能力位说法——离线时后端本就不提供控制能力。
 */
export function blockPowerForOffline(buttons: PowerButton[]): PowerButton[] {
  return buttons.map((button) => ({
    ...button,
    disabled: true,
    hint: '节点离线，不能派发电源操作；请先联系管理员核实节点连接。',
  }));
}

/** 运行时长：只有拿到启动时间才给；不足一分钟也如实显示 */
export function formatUptime(startedAt: string | undefined, now: number): string {
  if (startedAt === undefined || startedAt.trim() === '') {
    return '';
  }
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started) || !Number.isFinite(now) || now < started) {
    return '';
  }
  const totalSeconds = Math.floor((now - started) / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) {
    return `${days} 天 ${String(hours).padStart(2, '0')} 小时`;
  }
  if (hours > 0) {
    return `${hours} 小时 ${String(minutes).padStart(2, '0')} 分`;
  }
  if (minutes > 0) {
    return `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`;
  }
  return `${seconds} 秒`;
}

/**
 * needsReview 不是失败也不是完成：停止自动轮询，让用户按原操作编号核查。
 * 未识别的状态按 unknown 处理（继续等到超时，由调用方改口径）。
 */
export function operationPhase(status: string | undefined): OperationPhase {
  const raw = (status ?? '').trim();
  if (raw === 'completed') {
    return 'completed';
  }
  if (raw === 'failed') {
    return 'failed';
  }
  if (raw === 'needsReview') {
    return 'needsReview';
  }
  if (raw === 'pending' || raw === 'running') {
    return 'pending';
  }
  return 'unknown';
}

export function isTerminalPhase(phase: OperationPhase): boolean {
  return phase === 'completed' || phase === 'failed' || phase === 'needsReview';
}

/** 失败/待核查时给出可读原因：优先操作 message，再找第一个失败步骤 */
export function operationDetailText(operation: OperationView | undefined): string {
  if (operation === undefined) {
    return '';
  }
  if (operation.message !== undefined && operation.message.trim() !== '') {
    return operation.message.trim();
  }
  const step = (operation.steps ?? []).find((item) => {
    const status = (item.status ?? '').toLowerCase();
    return status === 'failed' || status === 'needsreview' || status === 'needs_review';
  });
  if (step === undefined) {
    return '';
  }
  const head = [step.action, step.target].filter((part) => part !== undefined && part !== '').join(' ');
  return `${head === '' ? '执行步骤' : head}：${step.message ?? '节点未给出原因'}`;
}

/**
 * 「核对原保存」入口只看后端旗标 === true：缺失、false 或非布尔值一律不显示，不另算权限。
 */
export function reconcileEditAvailable(operation: OperationView | undefined): boolean {
  return operation?.canReconcileEdit === true;
}

export type ReconcileReceipt = { kind: 'operation'; operation: OperationView } | { kind: 'malformed' };

/** 核对回执必须仍是同一个原操作编号：空 id、缺 status、换了操作都不当结论。 */
export function readReconcileReceipt(value: unknown, operationId: string): ReconcileReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'malformed' };
  }
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const status = typeof record.status === 'string' ? record.status.trim() : '';
  const expected = operationId.trim();
  if (id === '' || status === '' || (expected !== '' && id !== expected)) {
    return { kind: 'malformed' };
  }
  return { kind: 'operation', operation: value as unknown as OperationView };
}

export type ReconcileOutcomeKind = 'applied' | 'notApplied' | 'failedOther' | 'undetermined';

export interface ReconcileOutcome {
  kind: ReconcileOutcomeKind;
  tone: 'success' | 'warning' | 'info';
  title: string;
  text: string;
}

/**
 * 按原单现状给出核对结论，不替节点推断：
 * completed＝原保存已应用；failed 且有 editReconcileResult='notApplied'＝核实未应用并已结束原单；
 * 其他 failed 只说「原单以失败结束」；其余状态＝仍未确定，原单保留。
 * 只给结论一句话，原因与步骤复用原回执的展示，不在这里重复，也不提重试。
 */
export function describeReconcileOutcome(operation: OperationView): ReconcileOutcome {
  const phase = operationPhase(operation.status);
  if (phase === 'completed') {
    return {
      kind: 'applied',
      tone: 'success',
      title: '已确认原保存生效',
      text: '节点核实这次编辑已经写入，原单标记为已完成。',
    };
  }
  if (phase === 'failed' && operation.editReconcileResult === 'notApplied') {
    return {
      kind: 'notApplied',
      tone: 'warning',
      title: '核实未应用，原单已结束',
      text: '节点确认这次编辑没有写入并封存了原请求，旧单已按原因结束。',
    };
  }
  if (phase === 'failed') {
    return {
      kind: 'failedOther',
      tone: 'warning',
      title: '原单以失败结束',
      text: '原单现在是失败，但没有核实为「未应用」，不能据此认定配置已经保存或没有保存；请按原回执与步骤核对。',
    };
  }
  return {
    kind: 'undetermined',
    tone: 'warning',
    title: '仍未确定，原单保留',
    text: '节点没有给出确定结论，原单继续待核查；界面不会重发保存或开服。',
  };
}

/**
 * 没有可信回执（断连、错误、畸形响应）：只说明已按原编号重读，由人再决定是否手动核对，
 * 不断言原单没变，也不自动再次提交。
 */
export function reconcileUnconfirmedText(input: {
  operationId: string;
  reason: string;
  /** 重读到的原单状态中文标签；读到了才有 */
  rereadLabel?: string;
  /** 重读也失败时的原因；没有读到才有 */
  rereadError?: string;
}): string {
  const reason = input.reason.trim() === '' ? '没有返回原因' : input.reason.trim();
  const head = `核对请求没有拿到可信回执：${reason}。`;
  if (input.rereadLabel !== undefined && input.rereadLabel.trim() !== '') {
    return `${head}已按原操作 #${input.operationId} 重新读取（当前状态：${input.rereadLabel.trim()}），请先核对原单再决定是否手动核对；再次提交需手动操作。`;
  }
  const readError = (input.rereadError ?? '').trim();
  return `${head}按原操作 #${input.operationId} 重新读取也没有成功${readError === '' ? '' : `：${readError}`}，原单需要人工核对后才能继续；本窗口再次提交需手动操作。`;
}

export interface CountdownState {
  ready: boolean;
  remainingMs: number;
}

/** 预览请求的期望值：序号用于丢弃乱序响应，实例与模式用于核对「这份清单属于当前选择」 */
export interface PreviewExpectation {
  seq: number;
  instanceId: string;
  thorough: boolean;
  /** 是否续跑原删除；省略时不核对续跑编号（兼容既有调用） */
  resume?: boolean;
}

/**
 * 只接受与当前请求一致的预览回执：序号必须完全一致，
 * 后端回显的实例与模式若存在则必须匹配；不一致一律丢弃，不落到确认按钮上。
 */
export function previewMatches(
  expected: PreviewExpectation,
  candidate: { seq?: number; instanceId?: string; thorough?: boolean; resumeOperationId?: unknown },
): boolean {
  if (candidate.seq !== undefined && candidate.seq !== expected.seq) {
    return false;
  }
  if (candidate.instanceId !== undefined && candidate.instanceId !== expected.instanceId) {
    return false;
  }
  if (candidate.thorough !== undefined && candidate.thorough !== expected.thorough) {
    return false;
  }
  if (expected.resume !== undefined) {
    if (candidate.resumeOperationId !== undefined && typeof candidate.resumeOperationId !== 'string') {
      return false;
    }
    const resumeId = typeof candidate.resumeOperationId === 'string' ? candidate.resumeOperationId.trim() : '';
    // 续跑预览必须带原操作编号；普通删除预览不得夹带续跑编号
    if (expected.resume && resumeId === '') {
      return false;
    }
    if (!expected.resume && resumeId !== '') {
      return false;
    }
  }
  return true;
}

export type DeletePollTarget =
  | { kind: 'ok'; id: string }
  | { kind: 'mismatch'; originalId: string; acceptedId: string }
  | { kind: 'missing' };

/**
 * 删除提交后轮询哪个操作编号：续跑一律按预览返回的原编号查询；
 * 回执若另带编号且与原编号不同，停止轮询交给人工核对；普通删除沿用回执编号。
 */
export function deleteOperationPollId(input: {
  resumeOperationId?: string;
  acceptedId?: string;
}): DeletePollTarget {
  const original = (input.resumeOperationId ?? '').trim();
  const accepted = (input.acceptedId ?? '').trim();
  if (original !== '' && accepted !== '' && original !== accepted) {
    return { kind: 'mismatch', originalId: original, acceptedId: accepted };
  }
  const id = original !== '' ? original : accepted;
  return id === '' ? { kind: 'missing' } : { kind: 'ok', id };
}

export interface ConfirmGateInput {
  previewToken: string | null;
  previewSeq: number | null;
  /** 当前最新请求序号；换模式或重开都会递增，旧回执立即失效 */
  currentSeq: number;
  countdownReady: boolean;
  expired: boolean;
  busy: boolean;
  submitted: boolean;
}

/** 删除确认的唯一入口：预览属于当前请求、计时已满、未过期、未提交过 */
export function canConfirmDelete(input: ConfirmGateInput): boolean {
  if (input.busy || input.submitted) {
    return false;
  }
  if (input.previewToken === null || input.previewSeq === null) {
    return false;
  }
  if (input.previewSeq !== input.currentSeq) {
    return false;
  }
  return input.countdownReady && !input.expired;
}

/**
 * 删除确认的最早时刻：服务端 notBefore 与本地 3 秒两者取晚。
 * 不自动提交；换模式、换目标或重开都重新计时。
 */
export function deleteCountdown(input: {
  notBefore: string | undefined;
  armedAt: number;
  now: number;
  minMs?: number;
}): CountdownState {
  const minMs = input.minMs ?? 3_000;
  const localEarliest = input.armedAt + minMs;
  let serverEarliest = 0;
  if (input.notBefore !== undefined && input.notBefore.trim() !== '') {
    const parsed = new Date(input.notBefore).getTime();
    if (!Number.isNaN(parsed)) {
      serverEarliest = parsed;
    }
  }
  const earliest = Math.max(localEarliest, serverEarliest);
  const remainingMs = Math.max(0, earliest - input.now);
  return { ready: remainingMs === 0, remainingMs };
}

/** int64 字段转安全整数：字符串形式的十进制也接受，超出安全范围一律拒绝 */
export function toSafeInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^-?\d{1,19}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** 编辑与分配都要带版本；读不到合法版本时拒绝提交，不猜一个值 */
export function requireInstanceVersion(version: unknown): number {
  const parsed = toSafeInteger(version);
  if (parsed === null) {
    throw new Error('实例版本不是安全整数，无法提交修改；请刷新实例后重试');
  }
  return parsed;
}

/** 成员的 int64 转换：任何一个不合法就整体拒绝，避免静默丢掉受配用户 */
export function memberIdsAsNumbers(ids: Array<string | number> | undefined): number[] {
  const result: number[] = [];
  for (const id of ids ?? []) {
    const parsed = toSafeInteger(id);
    if (parsed === null) {
      throw new Error(`受配用户 ID「${String(id)}」不是安全整数，无法提交分配`);
    }
    result.push(parsed);
  }
  return result;
}

/** 删除预览的 paths 拆成「将删除 / 将保留」；缺失清单不补造 */
export function previewLists(preview: {
  paths?: Array<{ path: string; remove: boolean; reason?: string }>;
}): { remove: string[]; keep: Array<{ path: string; reason: string }> } {
  const remove: string[] = [];
  const keep: Array<{ path: string; reason: string }> = [];
  for (const item of preview.paths ?? []) {
    if (typeof item.path !== 'string') {
      continue;
    }
    if (item.remove === true) {
      remove.push(item.path);
    } else {
      keep.push({ path: item.path, reason: typeof item.reason === 'string' ? item.reason : '' });
    }
  }
  return { remove, keep };
}

export function countText(value: number | null): string {
  return value === null ? '不可用' : String(value);
}

export function percentText(value: number | null): string {
  return value === null ? '不可用' : `${value.toFixed(1)}%`;
}

/** 资源样本里取一条序列；缺失值不进序列，避免把 null 画成 0 */
export function seriesOf<T>(samples: T[], pick: (sample: T) => number | null): number[] {
  const values: number[] = [];
  for (const sample of samples) {
    const value = pick(sample);
    if (value !== null) {
      values.push(value);
    }
  }
  return values;
}

/** 相邻两个有效样本求差；计数器回退或时间倒流时返回 null（不显示 0 或负值） */
export function rateOf<T extends { sampledAtUnixMs: number | null }>(
  previous: T,
  current: T,
  pick: (sample: T) => number | null,
): number | null {
  if (previous.sampledAtUnixMs === null || current.sampledAtUnixMs === null) {
    return null;
  }
  const elapsedMs = current.sampledAtUnixMs - previous.sampledAtUnixMs;
  if (elapsedMs <= 0) {
    return null;
  }
  const before = pick(previous);
  const after = pick(current);
  if (before === null || after === null || after < before) {
    return null;
  }
  return ((after - before) * 1000) / elapsedMs;
}

export interface ChartBounds {
  max: number;
  mid: number;
  min: number;
}

export function chartBounds(values: number[]): ChartBounds {
  if (values.length === 0) {
    return { max: 0, mid: 0, min: 0 };
  }
  const max = Math.max(...values);
  const min = Math.min(...values);
  const floor = min === max ? max : min;
  return { max, mid: (max + floor) / 2, min: floor };
}

/**
 * 折线路径：宽度按视口等比拉伸（viewBox 100×32）。
 * 少于两个点返回空串，由组件改画单点或等待提示。
 */
export function chartPath(values: number[], width = 100, height = 32): string {
  if (values.length < 2) {
    return '';
  }
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  const step = width / (values.length - 1);
  const points = values.map((value, index) => {
    const ratio = span === 0 ? 0.5 : (value - min) / span;
    const x = index * step;
    const y = height - 2 - ratio * (height - 4);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  return `M${points.join(' L')}`;
}

export function chartAreaPath(values: number[], width = 100, height = 32): string {
  const line = chartPath(values, width, height);
  if (line === '') {
    return '';
  }
  return `${line} L${width},${height} L0,${height} Z`;
}

/** 仍在正常推进、会自行变成终态的操作（普通暂断时后端也会保持在途） */
export function operationActive(status: string | undefined): boolean {
  const raw = (status ?? '').trim().toLowerCase();
  return raw === 'pending' || raw === 'running';
}

/**
 * 后端把 needsReview 也算「操作仍在办」（opLive），因此它同样阻塞 start/stop/restart；
 * completed/failed 才是历史结果。强停不在阻塞集合里，停止中仍可独立派发。
 */
export function operationInFlight(status: string | undefined): boolean {
  return operationActive(status) || (status ?? '').trim().toLowerCase() === 'needsreview';
}

function hasCompletedSaveStep(steps: OperationStep[] | undefined): boolean {
  return (steps ?? []).some(
    (step) =>
      step.status === 'completed' && /save|保存/i.test(step.action ?? ''),
  );
}

export type SaveReceipt = { kind: 'operation'; operation: OperationView } | { kind: 'malformed' };

/**
 * 保存回执只认一种可信形状：带非空 id、非空 status、且 action 为 edit 或 restart 的操作。
 * 后端 PUT /instances/{id} 只回 OperationView，没有「直接返回实例」的旧接口；
 * id 为空、缺 action、action 不是 edit/restart、status 为空都视为畸形，不能当保存成功。
 */
export function readSaveReceipt(value: unknown): SaveReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'malformed' };
  }
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const status = typeof record.status === 'string' ? record.status.trim() : '';
  const action = typeof record.action === 'string' ? record.action.trim().toLowerCase() : '';
  if (id === '' || status === '' || (action !== 'edit' && action !== 'restart')) {
    return { kind: 'malformed' };
  }
  return { kind: 'operation', operation: value as unknown as OperationView };
}

export type EditOutcomeKind =
  | 'saved'
  | 'saved-restarting'
  | 'saved-restart-unconfirmed'
  | 'saved-restart-failed'
  | 'saved-step-failed'
  | 'save-failed'
  | 'save-needs-review'
  | 'save-unconfirmed';

export interface EditOutcome {
  kind: EditOutcomeKind;
  /** true 表示配置已经保存（可关闭弹窗）；false 表示保存未确认，保留输入 */
  saved: boolean;
  tone: 'success' | 'warning' | 'danger';
  /** 直接展示给用户的结论；节点初始 message 原样保留在括号里 */
  text: string;
}

/**
 * 保存并重启的两个阶段以 operation.action 区分：
 * - action='edit'：只覆盖保存；即使 completed 也不代表重启成功。
 * - action='restart'：保存已完成之后的新操作；它的 failed 只说明重启失败，
 *   不能反过来报「保存失败」。
 * needsReview/超时不宣告成功；畸形回执由 readSaveReceipt 在调用侧拦住。
 */
export function describeEditOperation(input: {
  action?: string;
  status: string;
  restartRequested: boolean;
  message?: string;
  steps?: OperationStep[];
  readError?: string;
}): EditOutcome {
  const action = (input.action ?? '').trim().toLowerCase();
  const restartOperation = action === 'restart';
  const phase = operationPhase(input.status);
  const initial = (input.message ?? '').trim();
  const note = initial === '' ? '' : `节点说明：${initial}。`;
  const reason = operationDetailText({
    id: 'op',
    status: input.status,
    message: input.message,
    steps: input.steps,
  });
  const failureText = reason === '' ? '节点未给出原因' : reason;
  const savedStep = hasCompletedSaveStep(input.steps);

  if (phase === 'completed') {
    if (!input.restartRequested) {
      return {
        kind: 'saved',
        saved: true,
        tone: 'success',
        text: `配置已保存。${note}`,
      };
    }
    if (restartOperation) {
      return {
        kind: 'saved-restarting',
        saved: true,
        tone: 'success',
        text: `配置已保存，并完成重启（新代次按新配置启动）。${note}`,
      };
    }
    // action=edit 的 completed 只证明保存成功；重启是否派发要看回执里的 action 或说明
    return {
      kind: 'saved-restart-unconfirmed',
      saved: true,
      tone: 'warning',
      text: `配置已保存；但没有拿到重启操作。${note}请刷新核对运行代次，必要时手动重启。`,
    };
  }

  if (phase === 'failed') {
    if (restartOperation) {
      return {
        kind: 'saved-restart-failed',
        saved: true,
        tone: 'warning',
        text: `配置已保存，但重启失败：${failureText}。${note}`,
      };
    }
    if (savedStep) {
      return {
        kind: 'saved-step-failed',
        saved: true,
        tone: 'warning',
        text: `配置已保存，但后续步骤失败：${failureText}。${note}`,
      };
    }
    return {
      kind: 'save-failed',
      saved: false,
      tone: 'danger',
      text: `保存失败：${failureText}。${note}`,
    };
  }

  if (phase === 'needsReview') {
    if (restartOperation || savedStep) {
      return {
        kind: 'saved-step-failed',
        saved: true,
        tone: 'warning',
        text: `配置已保存；后续结果待核查：${failureText}。${note}`,
      };
    }
    return {
      kind: 'save-needs-review',
      saved: false,
      tone: 'warning',
      text: `保存结果待核查：${failureText}。${note}请按操作编号核对实例定义后再决定是否重试。`,
    };
  }

  return {
    kind: 'save-unconfirmed',
    saved: false,
    tone: 'warning',
    text: `保存已受理，但未拿到终态${input.readError === undefined ? '' : `（${input.readError}）`}。${note}请刷新核对，不要重复提交。`,
  };
}
