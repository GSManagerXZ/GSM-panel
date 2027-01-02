/**
 * 详情页的写操作：编辑保存、分配、电源、删除预览/确认与操作轮询。
 * 读详情与操作查询的路径常量沿用共享的 api/instances；这里只补详情页专用的调用，
 * 不复制权限判断，也不把 202 受理当动作完成。
 */
import { requestJson } from '../../../api/http';
import { instanceOperationPath, instancePath, INSTANCE_READ_TIMEOUT_MS, type InstanceConfig, type InstanceDetail, type PortChange } from '../../../api/instances';
import { isTerminalPhase, operationPhase, type OperationPhase, type OperationView } from './power';
import type {
  CreateSchedulePayload,
  Schedule,
  ScheduleList,
  ScheduleRuns,
  UpdateSchedulePayload,
} from './schedules/model';
import { buildDeleteSchedulePayload } from './schedules/model';

/** 事件管理（崩溃重启 / 随 Agent 自启动）契约；字段与后端 InstanceEventsView 严格对齐 */
export type CrashCondition = 'on_failure' | 'always';

export interface CrashRestartPolicy {
  enabled: boolean;
  condition: CrashCondition;
  /** 1..=300，默认 3 */
  delaySeconds: number;
  /** 0..=20，默认 3（0 表示不限） */
  maxRetries: number;
  /** 10..=3600，默认 60 */
  stableWindowSeconds: number;
}

export interface AutoStartPolicy {
  enabled: boolean;
  /** 0..=300，默认 0 */
  delaySeconds: number;
}

export interface InstanceEventPolicy {
  crashRestart: CrashRestartPolicy;
  autoStart: AutoStartPolicy;
}

export interface InstanceEventRecord {
  kind: 'crash_restart' | 'auto_start' | string;
  atMs: number;
  outcome: 'restarted' | 'started' | 'circuit_open' | 'failed' | 'skipped' | string;
  attempt: number | null;
  exitCode: number | null;
  signal: string | null;
  message: string;
}

export interface InstanceEventRuntimeState {
  crashRetries: number;
  circuitOpen: boolean;
  circuitReason: string | null;
  pendingRestartAtMs: number | null;
  lastEvent: InstanceEventRecord | null;
}

export interface InstanceEventsView {
  instanceId: string;
  version: number;
  supported: boolean;
  unsupportedReason?: string;
  events: InstanceEventPolicy;
  eventState: InstanceEventRuntimeState;
}

/** PUT 请求体只允许这 3 个顶层字段（后端 bindJSON 严格校验未知字段） */
export interface InstanceEventsInput {
  version: number;
  events: InstanceEventPolicy;
  resetCircuit: boolean;
}

export type { OperationView, OperationPhase };
export { memberIdsAsNumbers, previewLists, requireInstanceVersion, toSafeInteger } from './power';
export type { CreateSchedulePayload, Schedule, ScheduleList, ScheduleRuns, UpdateSchedulePayload };

/** 定时任务路径：都挂在实例下，权限由后端按实例归属与账号状态判定 */
export function instanceSchedulesPath(instanceId: string): string {
  return `${instancePath(instanceId)}/schedules`;
}

export function instanceSchedulePath(instanceId: string, scheduleId: string): string {
  return `${instanceSchedulesPath(instanceId)}/${encodeURIComponent(scheduleId)}`;
}

export function instanceScheduleRunsPath(instanceId: string, scheduleId: string): string {
  return `${instanceSchedulePath(instanceId, scheduleId)}/runs`;
}

/**
 * 详情里后端可选返回的调度字段。它们不参与实例定义，但决定界面能不能派发新动作：
 * deleting 表示已在删除流程里；expiryPending 表示到期但还没停机成功；
 * operationId/operationStatus 是当前在办的操作，存在时不再叠发新操作。
 */
export interface InstanceViewExtras {
  provider?: string;
  expiryPending?: boolean;
  deleting?: boolean;
  operationId?: string;
  operationStatus?: string;
  /** 后端只对已知的删除中断候选给 true；界面只在为 true 时开放继续清理 */
  canResumeDeletion?: boolean;
  /** 节点是否真的支持正常停止；旧 Runner 或离线时为 false，界面据此禁用停止/重启 */
  gracefulStop?: boolean;
  /** 节点是否支持对仍在停止中的代次立即强停 */
  forceStop?: boolean;
}

export function instanceExtras(instance: InstanceDetail): InstanceViewExtras {
  const record = instance as unknown as Record<string, unknown>;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  return {
    provider: text(record.provider),
    expiryPending: record.expiryPending === true,
    deleting: record.deleting === true,
    operationId: text(record.operationId),
    operationStatus: text(record.operationStatus),
    canResumeDeletion: record.canResumeDeletion === true,
    gracefulStop: record.gracefulStop === true,
    forceStop: record.forceStop === true,
  };
}

/** 删除预览：notBefore 是服务端给出的最早确认时刻，paths 是逐项清理清单 */
export interface DeletePreview {
  token: string;
  instanceId?: string;
  name?: string;
  nodeId?: string;
  nodeName?: string;
  thorough?: boolean;
  /** RFC 3339（UTC）；缺失时前端仍按本地 3 秒等待 */
  notBefore?: string;
  expiresAt?: string;
  memberIds?: number[];
  paths?: Array<{ path: string; remove: boolean; reason?: string }>;
  /** 续跑时返回原操作编号；普通删除预览不返回，续跑预览必须返回 */
  resumeOperationId?: string;
}

export interface UpdateInstancePayload {
  /** 后端是 int64；按契约用安全整数，不传字符串 */
  version: number;
  name: string;
  workDir: string;
  createDirectory: boolean;
  config: InstanceConfig;
  restart: boolean;
  /** PTY 或 Docker 停止命令；空串表示清空 */
  stopInput?: string;
  /** 使用远端目录预览时随提交的视图与授权代次（编辑页暂不使用，保留透传） */
  directoryView?: 'file' | 'host';
  directoryGeneration?: string;
  /** 显式释放、换号与用途修改；只有管理员编辑会带 */
  portChanges?: PortChange[];
  /** 游戏预设：未变化时省略；空串表示清除绑定（只改 Panel 元数据，不写节点配置） */
  gamePresetId?: string;
  /** 磁盘配额 MB：未变化时省略，显式 null 表示清空为不限制 */
  storageQuotaMb?: number | null;
}

export interface StorageQuotaPayload {
  version: number;
  storageQuotaMb: number | null;
}

export interface AssignmentPayload {
  /** 后端是 int64 */
  version: number;
  /** 后端是 []int64；元素为安全整数 */
  memberIds: number[];
  /** null 表示明确改为不限期 */
  expiresAt: string | null;
  autoDelete: boolean;
  deleteAfterDays?: number;
}

/** int64 字段与删除清单的纯函数在 power.ts；这里只保留请求与轮询 */

export interface AssignmentMember {
  id: number;
  username: string;
  role?: string;
}

/** 保存回执的形状判定在 power.ts（readSaveReceipt），这里只做请求与轮询 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface OperationWaitResult {
  phase: OperationPhase;
  operation?: OperationView;
  /** 轮询期间读不到操作时的最后一次错误；不代表操作失败 */
  readError?: string;
  timedOut: boolean;
}

export interface WaitOperationOptions {
  /** 页面卸载或换实例时取消；取消后不再继续请求 */
  isCancelled: () => boolean;
  intervalMs?: number;
  timeoutMs?: number;
}

/**
 * 按原操作编号查询到终态。只读查询，失败重试有限次；超时不宣告失败或完成。
 * needsReview 立即停止轮询：结果要人去核查，不是自动结论。
 */
export async function waitOperation(
  operationId: string,
  options: WaitOperationOptions,
): Promise<OperationWaitResult> {
  const interval = options.intervalMs ?? 800;
  const timeout = options.timeoutMs ?? 20_000;
  const startedAt = Date.now();
  let readError: string | undefined;
  let lastOperation: OperationView | undefined;
  let consecutiveErrors = 0;

  for (;;) {
    if (options.isCancelled()) {
      return { phase: 'pending', operation: lastOperation, timedOut: true, readError };
    }
    try {
      lastOperation = await requestJson<OperationView>(instanceOperationPath(operationId), {
        timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      });
      consecutiveErrors = 0;
      readError = undefined;
      const phase = operationPhase(lastOperation.status);
      if (isTerminalPhase(phase) || (phase === 'unknown' && Date.now() - startedAt >= timeout)) {
        return { phase, operation: lastOperation, timedOut: false, readError };
      }
    } catch (error: unknown) {
      consecutiveErrors += 1;
      readError = error instanceof Error ? error.message : String(error);
      if (consecutiveErrors >= 3) {
        return {
          phase: 'pending',
          operation: lastOperation,
          timedOut: true,
          readError,
        };
      }
    }
    if (Date.now() - startedAt >= timeout) {
      return { phase: 'pending', operation: lastOperation, timedOut: true, readError };
    }
    await sleep(interval);
  }
}

/** 删除预览的清单拆分在 power.ts（previewLists），这里只做请求与轮询 */

export const instanceDetailApi = {
  update: (instanceId: string, payload: UpdateInstancePayload) =>
    requestJson<InstanceDetail | OperationView>(instancePath(instanceId), {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  assignment: (instanceId: string, payload: AssignmentPayload) =>
    requestJson<InstanceDetail>(`${instancePath(instanceId)}/assignment`, {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  /**
   * 只改游戏预设：更新面板元数据并直接返回实例详情。
   * 不经过节点 instance.save、不改节点 revision、不重启，也不走操作轮询。
   */
  setGamePreset: (instanceId: string, payload: { version: number; gamePresetId: string }) =>
    requestJson<InstanceDetail>(`${instancePath(instanceId)}/game-preset`, {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  /**
   * 仅更新磁盘配额：不携带运行配置或重启意图。
   * 返回实例视图；syncStatus 区分已同步与待同步，解除锁定仍以最新 storage.locked 为准。
   */
  setStorageQuota: (instanceId: string, payload: StorageQuotaPayload) =>
    requestJson<InstanceDetail>(`${instancePath(instanceId)}/storage-quota`, {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  power: (instanceId: string, action: string) =>
    requestJson<OperationView>(`${instancePath(instanceId)}/power`, {
      method: 'POST',
      body: JSON.stringify({ action }),
      timeoutMs: 60_000,
    }),

  /** 只读查询当前/历史操作：目标、原因与原编号都在 steps 里 */
  operation: (operationId: string) =>
    requestJson<OperationView>(instanceOperationPath(operationId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  /**
   * 核对原保存：沿用原操作编号提交空 body（不发新目标、不重发保存、不启动实例），
   * 响应仍是同一 InstanceOperation；完成口径看状态与 editReconcileResult。
   * signal 只用于页面切走时丢弃旧回包，不改变服务端已发生的结果。
   */
  reconcileEdit: (operationId: string, signal?: AbortSignal) =>
    requestJson<OperationView>(`${instanceOperationPath(operationId)}/reconcile-edit`, {
      method: 'POST',
      signal,
      timeoutMs: 60_000,
    }),

  deletePreview: (instanceId: string, thorough: boolean) =>
    requestJson<DeletePreview>(`${instancePath(instanceId)}/delete-preview`, {
      method: 'POST',
      body: JSON.stringify({ thorough }),
      timeoutMs: 60_000,
    }),

  remove: (instanceId: string, token: string) =>
    requestJson<OperationView>(`${instancePath(instanceId)}/delete`, {
      method: 'POST',
      body: JSON.stringify({ token }),
      timeoutMs: 60_000,
    }),

  /** 读取事件策略与运行状态；supported=false 时 events 是零值，调用方不得当有效策略渲染 */
  getEvents: (instanceId: string) =>
    requestJson<InstanceEventsView>(`${instancePath(instanceId)}/events`, {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  /** 保存事件策略；返回递增版本后的最新视图，调用方据此更新表单版本并刷新详情 */
  saveEvents: (instanceId: string, input: InstanceEventsInput) =>
    requestJson<InstanceEventsView>(`${instancePath(instanceId)}/events`, {
      method: 'PUT',
      body: JSON.stringify(input),
      timeoutMs: 60_000,
    }),

  /** 定时任务列表：一次拿到配额、动作能力与任务；能力缺失时调用方不得冒充可执行 */
  listSchedules: (instanceId: string) =>
    requestJson<ScheduleList>(instanceSchedulesPath(instanceId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  /** 新建沿用同一个 requestId 幂等；返回带版本的完整任务 */
  createSchedule: (instanceId: string, payload: CreateSchedulePayload) =>
    requestJson<Schedule>(instanceSchedulesPath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  /** 编辑提交完整规则与读到的版本；409 表示任务已被改过，调用方保留输入并提示刷新 */
  updateSchedule: (instanceId: string, scheduleId: string, payload: UpdateSchedulePayload) =>
    requestJson<Schedule>(instanceSchedulePath(instanceId, scheduleId), {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  /** 删除带版本校验，成功后返回 204（无正文） */
  removeSchedule: (instanceId: string, scheduleId: string, version: number) =>
    requestJson<void>(instanceSchedulePath(instanceId, scheduleId), {
      method: 'DELETE',
      body: JSON.stringify(buildDeleteSchedulePayload(version)),
      timeoutMs: 60_000,
    }),

  scheduleRuns: (instanceId: string, scheduleId: string) =>
    requestJson<ScheduleRuns>(instanceScheduleRunsPath(instanceId, scheduleId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),
};
