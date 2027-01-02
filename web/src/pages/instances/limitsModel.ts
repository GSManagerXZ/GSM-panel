/**
 * 资源限额的展示单位、往返换算与校验规则，不依赖 React、不发请求。
 *
 * 草稿、提交体与节点 wire 始终使用毫核整数与内存字节字符串；Docker 表单按「核」展示，
 * 1 核 = 1000 毫核，最低 0.01 核（10 毫核），最多 3 位小数（即毫核精度）。
 * 原生 / PTY 表单继续按毫核展示。已有合法毫核值（如 125 → 0.125 核）原样往返。
 */
import type { InstanceLimits, InstanceMode } from '../../api/instances';

export const MILLICORES_PER_CORE = 1000;
export const DOCKER_CPU_MIN_MILLICORES = 10;
export const DOCKER_CPU_MAX_MILLICORES = 92_233_720;
export const NATIVE_CPU_MIN_MILLICORES = 1;
export const NATIVE_CPU_MAX_MILLICORES = 4_294_967_295;
export const DOCKER_MEMORY_MIN_MIB = 6;
export const NATIVE_MEMORY_MIN_MIB = 1;
export const MEMORY_MAX_MIB = 1_048_576;
export const TASK_LIMIT_MAX = 4_294_967_295;
export const DOCKER_MEMORY_MIN_BYTES = 6n * 1024n * 1024n;
export const DOCKER_MEMORY_MAX_BYTES = 9_223_372_036_854_775_807n;

export interface CpuLimitFieldConfig {
  label: string;
  suffix: string;
  min: number;
  max: number;
  precision: number;
  step: number;
  placeholder: string;
  help: string;
}

/** CPU 限额输入框的标签、单位与范围；Docker 用核，其余用毫核。 */
export function cpuLimitFieldConfig(mode: InstanceMode): CpuLimitFieldConfig {
  if (mode === 'docker') {
    return {
      label: 'CPU（核）',
      suffix: '核',
      min: DOCKER_CPU_MIN_MILLICORES / MILLICORES_PER_CORE,
      max: DOCKER_CPU_MAX_MILLICORES / MILLICORES_PER_CORE,
      precision: 3,
      step: 0.1,
      placeholder: '例如 2 核（最低 0.01 核）',
      help: '1 核 = 1000 毫核；Docker 最低 0.01 核，最多 3 位小数；提交时换算为毫核。',
    };
  }
  return {
    label: 'CPU（毫核）',
    suffix: '毫核',
    min: NATIVE_CPU_MIN_MILLICORES,
    max: NATIVE_CPU_MAX_MILLICORES,
    precision: 0,
    step: 1,
    placeholder: '1000 = 1 核',
    help: '按整数毫核填写，1000 毫核 = 1 核；清空表示不设置。',
  };
}

export function memoryMinMiB(mode: InstanceMode): number {
  return mode === 'docker' ? DOCKER_MEMORY_MIN_MIB : NATIVE_MEMORY_MIN_MIB;
}

/** 草稿/配置里的毫核整数 → 输入框展示值（Docker 为核）。 */
export function cpuMillicoresForDisplay(
  mode: InstanceMode,
  millicores: number | undefined,
): number | undefined {
  if (millicores === undefined || !Number.isFinite(millicores)) {
    return undefined;
  }
  return mode === 'docker' ? millicores / MILLICORES_PER_CORE : millicores;
}

/** 输入框（Docker 为核）→ 草稿/提交体的毫核整数；只接受有限数字。 */
export function cpuMillicoresFromInput(
  mode: InstanceMode,
  input: number | undefined,
): number | undefined {
  if (input === undefined || !Number.isFinite(input)) {
    return undefined;
  }
  return mode === 'docker' ? Math.round(input * MILLICORES_PER_CORE) : Math.round(input);
}

function cpuRange(mode: InstanceMode): { min: number; max: number } {
  return mode === 'docker'
    ? { min: DOCKER_CPU_MIN_MILLICORES, max: DOCKER_CPU_MAX_MILLICORES }
    : { min: NATIVE_CPU_MIN_MILLICORES, max: NATIVE_CPU_MAX_MILLICORES };
}

function cpuErrorText(mode: InstanceMode): string {
  if (mode === 'docker') {
    return 'Docker 的 CPU 限额必须是 0.01–92233.72 核（10–92233720 毫核，最多 3 位小数）；1 核 = 1000 毫核';
  }
  return 'CPU 限额必须是 1–4294967295 之间的整数毫核（1000 毫核 = 1 核）';
}

function memoryErrorText(mode: InstanceMode): string {
  return mode === 'docker'
    ? 'Docker 的内存限额必须是 6–1048576 之间的整数 MiB（最低 6 MiB，上限 1 TiB）'
    : '内存限额必须是 1–1048576 之间的整数 MiB（上限 1 TiB）';
}

function parsePositiveInteger(text: string, max: number): number | undefined {
  const value = text.trim();
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : undefined;
}

/** 校验草稿中的 CPU 限额文本（毫核整数，空串表示不设置）。 */
export function cpuLimitError(mode: InstanceMode, text: string): string | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  const range = cpuRange(mode);
  const parsed = parsePositiveInteger(text, range.max);
  if (parsed === undefined || parsed < range.min) {
    return cpuErrorText(mode);
  }
  return undefined;
}

/** 校验草稿中的内存限额文本（整数 MiB，空串表示不设置）。 */
export function memoryLimitError(mode: InstanceMode, text: string): string | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  const parsed = parsePositiveInteger(text, MEMORY_MAX_MIB);
  if (parsed === undefined || parsed < memoryMinMiB(mode)) {
    return memoryErrorText(mode);
  }
  return undefined;
}

/** 校验任务数限额文本。 */
export function taskLimitError(text: string): string | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  if (parsePositiveInteger(text, TASK_LIMIT_MAX) === undefined) {
    return '任务数限额必须是 1–4294967295 之间的整数';
  }
  return undefined;
}

function memoryBytesError(mode: InstanceMode, raw: unknown): string | undefined {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') {
    return undefined;
  }
  let bytes: bigint;
  try {
    if (!/^\d+$/.test(text)) {
      throw new Error('不是非负整数字节数');
    }
    bytes = BigInt(text);
  } catch {
    return memoryErrorText(mode);
  }
  if (mode === 'docker') {
    if (bytes < DOCKER_MEMORY_MIN_BYTES || bytes > DOCKER_MEMORY_MAX_BYTES) {
      return 'Docker 的内存限额最低 6 MiB（6291456 字节）且不能超出可接受范围，请填写不少于 6 的整数 MiB';
    }
    return undefined;
  }
  return bytes > 0n ? undefined : memoryErrorText(mode);
}

export interface LimitFieldErrors {
  cpuMillicores?: string;
  memoryMiB?: string;
  taskLimit?: string;
}

/** 校验完整提交体（实例编辑）里的 limits；字段键与共用表单的错误键一致。 */
export function validateInstanceLimits(
  mode: InstanceMode,
  limits: InstanceLimits | undefined,
): LimitFieldErrors {
  const errors: LimitFieldErrors = {};
  if (limits === undefined) {
    return errors;
  }
  if (limits.cpuMillicores !== undefined) {
    const range = cpuRange(mode);
    const value = limits.cpuMillicores;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < range.min ||
      value > range.max
    ) {
      errors.cpuMillicores = cpuErrorText(mode);
    }
  }
  if (limits.memoryBytes !== undefined) {
    const error = memoryBytesError(mode, limits.memoryBytes);
    if (error !== undefined) {
      errors.memoryMiB = error;
    }
  }
  if (limits.taskLimit !== undefined) {
    const value = limits.taskLimit;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > TASK_LIMIT_MAX
    ) {
      errors.taskLimit = '任务数限额必须是 1–4294967295 之间的整数';
    }
  }
  return errors;
}
