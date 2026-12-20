/** 统一取出可展示的错误原因：ApiError 已拼好「哪一步失败 + 状态 + 后端原因」，这里只读 message */
export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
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

/** 面板时间统一按中国标准时间（UTC+8）展示，输入仍为接口返回的 RFC 3339 时刻 */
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

/** 把接口 UTC 时刻转为 DatePicker 使用的 Date：本地字段即北京时间墙上时间，不随浏览器时区变化 */
export function chinaWallClockFromIso(value: string | undefined): Date | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  const wall = new Date(ms + CHINA_STANDARD_OFFSET_MS);
  return new Date(
    wall.getUTCFullYear(),
    wall.getUTCMonth(),
    wall.getUTCDate(),
    wall.getUTCHours(),
    wall.getUTCMinutes(),
    wall.getUTCSeconds(),
    wall.getUTCMilliseconds(),
  );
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

/** 当前北京时间日期，用于标记日志列表里的「今天」 */
export function chinaToday(now: Date = new Date()): string {
  return new Date(now.getTime() + CHINA_STANDARD_OFFSET_MS).toISOString().slice(0, 10);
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
