import type { InstanceNodeOptions } from '../../api/instances';

/** 磁盘配额的单位与上限；1 MB = 1,000,000 B，与节点和实例接口保持一致。 */
export const STORAGE_QUOTA_MAX_MB = 9_223_372_036_854;
export const STORAGE_MB_IN_BYTES = 1_000_000n;
export const STORAGE_QUOTA_ERROR = '磁盘配额必须是 1–9223372036854 之间的整数 MB；留空表示不限制。';

const MAX_U64 = (1n << 64n) - 1n;
const STORAGE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'] as const;

export type StorageQuotaParse =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

/** 解析表单里的 MB 文本；空白表示不限制，其他输入必须是上限内的正整数。 */
export function parseStorageQuotaMb(input: string): StorageQuotaParse {
  const text = input.trim();
  if (text === '') {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(text)) {
    return { ok: false, error: STORAGE_QUOTA_ERROR };
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > STORAGE_QUOTA_MAX_MB) {
    return { ok: false, error: STORAGE_QUOTA_ERROR };
  }
  return { ok: true, value: parsed };
}

export type StorageQuotaEdit =
  | { ok: true; value: number | null; changed: boolean }
  | { ok: false; error: string };

/** 编辑表单：区分未改动、显式清空（null）和设置正整数，供请求只提交实际变化。 */
export function storageQuotaEditValue(
  savedMb: number | null,
  input: string,
): StorageQuotaEdit {
  const parsed = parseStorageQuotaMb(input);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, value: parsed.value, changed: parsed.value !== savedMb };
}

/** 已保存的配额回填到输入框；null/缺省都显示为空。 */
export function storageQuotaInputValue(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * 当前节点与运行方式是否开放磁盘配额输入。
 * 两项均为新增可选能力；旧节点缺任一项都视为不可设置，不能从其他能力猜。
 */
export function storageQuotaModeSupported(
  options: InstanceNodeOptions | undefined,
  mode: string | undefined,
): boolean {
  if (options?.storageUsageSupported !== true || mode === undefined || mode === '') {
    return false;
  }
  return (
    Array.isArray(options.storageQuotaModes) &&
    (options.storageQuotaModes as readonly string[]).includes(mode)
  );
}

/** 节点返回的已用字节是 uint64 十进制字符串；非法或缺失返回 null，不能当 0。 */
export function storageUsedBytes(value: string | undefined): bigint | null {
  if (value === undefined || !/^\d+$/.test(value)) {
    return null;
  }
  const bytes = BigInt(value);
  return bytes <= MAX_U64 ? bytes : null;
}

/** 配额 MB 转为十进制字节数；不限额或非法值返回 null。 */
export function storageQuotaBytes(quotaMb: number | null | undefined): bigint | null {
  if (
    quotaMb === null ||
    quotaMb === undefined ||
    !Number.isSafeInteger(quotaMb) ||
    quotaMb < 1 ||
    quotaMb > STORAGE_QUOTA_MAX_MB
  ) {
    return null;
  }
  return BigInt(quotaMb) * STORAGE_MB_IN_BYTES;
}

/** 仅用于进度条展示：正常比例封顶 100%，不参与是否锁定的判断。 */
export function storageUsagePercent(
  usedBytes: string | undefined,
  quotaMb: number | null | undefined,
): number | null {
  const used = storageUsedBytes(usedBytes);
  const quota = storageQuotaBytes(quotaMb);
  if (used === null || quota === null) {
    return null;
  }
  const percent = (used * 100n) / quota;
  return Number(percent > 100n ? 100n : percent);
}

/** 按十进制单位格式化已用/配额字节；大整数不走 Number，避免精度丢失。 */
export function formatStorageBytes(value: string | bigint | null | undefined): string {
  let bytes: bigint | null;
  if (typeof value === 'string') {
    bytes = storageUsedBytes(value);
  } else if (typeof value === 'bigint') {
    bytes = value >= 0n ? value : null;
  } else {
    bytes = null;
  }
  if (bytes === null) {
    return '—';
  }
  if (bytes < 1000n) {
    return `${bytes} B`;
  }
  let unit = 0;
  let divisor = 1n;
  while (unit < STORAGE_UNITS.length - 1 && bytes / divisor >= 1000n) {
    unit += 1;
    divisor *= 1000n;
  }
  const whole = bytes / divisor;
  const tenth = ((bytes % divisor) * 10n) / divisor;
  return tenth === 0n
    ? `${whole} ${STORAGE_UNITS[unit]}`
    : `${whole}.${tenth} ${STORAGE_UNITS[unit]}`;
}

/** 配额标签：null 明确表示不限额，有限配额显示换算后的十进制单位。 */
export function formatStorageQuotaMb(quotaMb: number | null | undefined): string {
  if (quotaMb === null) {
    return '不限制';
  }
  const bytes = storageQuotaBytes(quotaMb);
  return bytes === null ? '—' : formatStorageBytes(bytes);
}

/** 文件窗口/文件动作的统一限制说明：保留读取与删除，停用所有发布类写入。 */
export function storageWriteBlockedMessage(reason?: string): string {
  const detail = (reason ?? '').trim();
  const prefix =
    detail === ''
      ? '磁盘使用受限。'
      : `${detail}${/[。！？.!?]$/.test(detail) ? '' : '。'}`;
  return `${prefix}当前仅可查看、下载和删除文件；上传、编辑和其他写入已停用。`;
}
