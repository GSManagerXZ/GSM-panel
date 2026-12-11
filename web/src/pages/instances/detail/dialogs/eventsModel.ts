/**
 * 事件管理弹窗的可测纯逻辑：策略默认值、归一化、范围校验、结果/类型文案与变更检测。
 * 与 power.ts 同一口径：不 import 任何模块，`node --test` 直接按 ESM 加载做回归。
 * 类型与 api.ts 保持同一契约；这里用结构化类型避免引入 React 依赖。
 */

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

export const DEFAULT_EVENT_POLICY: InstanceEventPolicy = {
  crashRestart: {
    enabled: false,
    condition: 'on_failure',
    delaySeconds: 3,
    maxRetries: 3,
    stableWindowSeconds: 60,
  },
  autoStart: {
    enabled: false,
    delaySeconds: 0,
  },
};

function safeInt(value: unknown, fallback: number, min: number, max: number): number {
  // 范围外的安全整数（含后端 supported=false 时的 0 值）不算有效策略，退回默认
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function conditionOf(value: unknown): CrashCondition {
  return value === 'always' ? 'always' : 'on_failure';
}

/**
 * 后端 supported=false 时 events 可能是零值（enabled=false、0 秒等）。
 * 只有在加载成功且字段齐备时才按返回值归一化；缺失或非法字段退回默认值，不猜。
 */
export function normalizeEventPolicy(raw?: Partial<InstanceEventPolicy> | null): InstanceEventPolicy {
  if (raw === undefined || raw === null || typeof raw !== 'object') {
    return { crashRestart: { ...DEFAULT_EVENT_POLICY.crashRestart }, autoStart: { ...DEFAULT_EVENT_POLICY.autoStart } };
  }
  const crashRaw = (raw.crashRestart ?? {}) as Partial<CrashRestartPolicy>;
  const autoRaw = (raw.autoStart ?? {}) as Partial<AutoStartPolicy>;
  return {
    crashRestart: {
      enabled: crashRaw.enabled === true,
      condition: conditionOf(crashRaw.condition),
      delaySeconds: safeInt(crashRaw.delaySeconds, DEFAULT_EVENT_POLICY.crashRestart.delaySeconds, 1, 300),
      maxRetries: safeInt(crashRaw.maxRetries, DEFAULT_EVENT_POLICY.crashRestart.maxRetries, 0, 20),
      stableWindowSeconds: safeInt(
        crashRaw.stableWindowSeconds,
        DEFAULT_EVENT_POLICY.crashRestart.stableWindowSeconds,
        10,
        3600,
      ),
    },
    autoStart: {
      enabled: autoRaw.enabled === true,
      delaySeconds: safeInt(autoRaw.delaySeconds, DEFAULT_EVENT_POLICY.autoStart.delaySeconds, 0, 300),
    },
  };
}

/** 提交前的唯一校验入口：逐字段给中文错误；返回 null 表示全部合法 */
export function validateEventPolicy(policy: InstanceEventPolicy): string | null {
  const crash = policy.crashRestart;
  const auto = policy.autoStart;
  const isInt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value);
  if (!isInt(crash.delaySeconds) || crash.delaySeconds < 1 || crash.delaySeconds > 300) {
    return '崩溃重启延迟须为 1–300 秒之间的整数。';
  }
  if (!isInt(crash.maxRetries) || crash.maxRetries < 0 || crash.maxRetries > 20) {
    return '窗口内最大重试次数须为 0–20 之间的整数（0 表示不限）。';
  }
  if (!isInt(crash.stableWindowSeconds) || crash.stableWindowSeconds < 10 || crash.stableWindowSeconds > 3600) {
    return '稳定运行重置窗口须为 10–3600 秒之间的整数。';
  }
  if (crash.condition !== 'on_failure' && crash.condition !== 'always') {
    return '触发标准只能是「标准异常退出」或「除手动停止外的所有自行退出」。';
  }
  if (!isInt(auto.delaySeconds) || auto.delaySeconds < 0 || auto.delaySeconds > 300) {
    return '自启动延迟须为 0–300 秒之间的整数。';
  }
  return null;
}

export interface OutcomeMeta {
  label: string;
  tone: 'green' | 'amber' | 'red' | 'grey';
}

/** 结果文案与色调；未知结果原样展示并按灰色处理，不伪装成已知结论 */
export function eventOutcomeMeta(outcome: string): OutcomeMeta {
  switch (outcome) {
    case 'restarted':
    case 'started':
      return { label: outcome === 'restarted' ? '已重启' : '已启动', tone: 'green' };
    case 'circuit_open':
      return { label: '熔断暂停', tone: 'amber' };
    case 'failed':
      return { label: '失败', tone: 'red' };
    case 'skipped':
      return { label: '已跳过', tone: 'grey' };
    default:
      return { label: outcome, tone: 'grey' };
  }
}

/** 类型文案；未知类型原样展示 */
export function eventKindLabel(kind: string): string {
  switch (kind) {
    case 'crash_restart':
      return '崩溃重启';
    case 'auto_start':
      return '随 Agent 自启动';
    default:
      return kind;
  }
}

/** 逐字段比较策略草稿与初始值，含 resetCircuit；任何一处不同即视为有变更 */
export function hasEventChanges(
  initial: InstanceEventPolicy,
  draft: InstanceEventPolicy,
  resetCircuit: boolean,
): boolean {
  if (resetCircuit) {
    return true;
  }
  return (
    initial.crashRestart.enabled !== draft.crashRestart.enabled ||
    initial.crashRestart.condition !== draft.crashRestart.condition ||
    initial.crashRestart.delaySeconds !== draft.crashRestart.delaySeconds ||
    initial.crashRestart.maxRetries !== draft.crashRestart.maxRetries ||
    initial.crashRestart.stableWindowSeconds !== draft.crashRestart.stableWindowSeconds ||
    initial.autoStart.enabled !== draft.autoStart.enabled ||
    initial.autoStart.delaySeconds !== draft.autoStart.delaySeconds
  );
}
