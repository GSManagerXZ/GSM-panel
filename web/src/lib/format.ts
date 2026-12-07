import { ApiError } from '../api/http';

/** 统一取出可展示的错误原因：优先使用 ApiError 已拼好的「哪一步失败 + 状态 + 后端原因」 */
export function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** 审计与日志统一用 UTC 展示，避免同一台机器换时区后对不上 */
export function formatUtc(value: string | undefined): string {
  if (value === undefined || value.trim() === '') {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return `${date.toISOString().slice(0, 19).replace('T', ' ')}Z`;
}

export function formatBytes(size: number): string {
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

/** 当前 UTC 日期，用于标记日志列表里的「今天」 */
export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * DatePicker 的 onChange 可能给出 Date、字符串或数组。
 * 这里只接受可解析的单个日期，空值表示用户清除了该筛选。
 */
export function dateFromPicker(value: Date | Date[] | string | string[] | undefined): Date | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (first === undefined) {
    return undefined;
  }
  if (first instanceof Date) {
    return Number.isNaN(first.getTime()) ? undefined : first;
  }
  if (typeof first === 'string' && first.trim() !== '') {
    const parsed = new Date(first);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

/** 接口契约要求 RFC 3339，toISOString 输出 UTC 的 RFC 3339 形式 */
export function isoFromDate(date: Date | undefined): string | undefined {
  return date === undefined ? undefined : date.toISOString();
}
