/** 统一取出可展示的错误原因：ApiError 已拼好「哪一步失败 + 状态 + 后端原因」，这里只读 message */
export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** 日志、节点观测等仍按 UTC 展示的字段保持 UTC，避免同一台机器换时区后对不上 */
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

const CHINA_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const CHINA_STANDARD_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 异步任务与操作审计统一按中国标准时间（UTC+8）展示，输入仍为接口返回的 RFC 3339 时刻 */
export function formatChinaTime(value: string | undefined): string {
  if (value === undefined || value.trim() === '') {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const parts: Record<string, string> = {};
  for (const part of CHINA_TIME_FORMATTER.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** 把 DatePicker 以浏览器本地字段承载的北京时间墙上时刻换算为接口使用的 UTC 时刻 */
export function beijingWallClockToIso(date: Date): string {
  return new Date(
    Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds(),
    ) - CHINA_STANDARD_OFFSET_MS,
  ).toISOString();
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
