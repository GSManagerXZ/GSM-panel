/**
 * 节点详情中「节点下载限速」的纯逻辑。
 * 契约固定为按节点保存的 0..2147483647 整数 KiB/s，0 表示不限速；这里不发起请求，便于直接单测。
 * 设置只影响该节点普通用户新签发的实例文件下载（浏览器与 MCP 共用签票），按每笔计算；
 * 面板代理开启时限制节点→面板，关闭时直接限制节点→用户。
 */

export const USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX = 2_147_483_647;

export interface FileDownloadLimitSettings {
  userFileDownloadLimitKiBps: number;
}

export type FileDownloadLimitParse =
  | { ok: true; value: number; settings: FileDownloadLimitSettings }
  | { ok: false };

/** 接口返回值只接受契约范围内的整数；空、字符串、越界都不能当成 0 或默认值。 */
export function readFileDownloadLimitSettings(value: unknown): FileDownloadLimitParse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  const raw = (value as Record<string, unknown>).userFileDownloadLimitKiBps;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    return { ok: false };
  }
  if (raw < 0 || raw > USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX) {
    return { ok: false };
  }
  return { ok: true, value: raw, settings: { userFileDownloadLimitKiBps: raw } };
}

/**
 * 输入校验：只接受整数（或纯数字字符串），不接受小数、负数和空值。
 * 0 是有效值，表示不限速。
 */
export function validateFileDownloadLimitInput(
  value: unknown,
): { ok: true; value: number } | { ok: false; message: string } {
  let number: number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) {
      return { ok: false, message: '请填写 0 到 2147483647 的整数' };
    }
    number = Number(text);
  } else {
    return { ok: false, message: '请填写 0 到 2147483647 的整数' };
  }
  if (!Number.isSafeInteger(number)) {
    return { ok: false, message: '请填写 0 到 2147483647 的整数' };
  }
  if (number < 0 || number > USER_FILE_DOWNLOAD_LIMIT_KIBPS_MAX) {
    return { ok: false, message: '限速值必须在 0 到 2147483647 KiB/s 之间' };
  }
  return { ok: true, value: number };
}

/** 显示值固定带千分位，避免大整数在窄屏难读；0 明确写成不限速。 */
export function formatFileDownloadLimit(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    return '—';
  }
  if (value === 0) {
    return '不限速';
  }
  return `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} KiB/s`;
}

/** 说明本次设置实际影响什么：只限本节点新签发的普通用户下载；面板代理决定限制的是哪一段链路。 */
export function fileDownloadLimitEffectText(value: number): string {
  const scope =
    '面板代理开启时，本上限作用于节点→面板的普通用户下载；关闭时代理不参与，直接作用于节点→用户。';
  if (value === 0) {
    return `本节点新签发的普通用户实例文件下载不限速（含 MCP）；${scope}已签发下载、超级管理下载、上传与 Steam 下载不受影响。`;
  }
  return `本节点新签发的普通用户实例文件下载（含 MCP）每笔限制为 ${formatFileDownloadLimit(value)}；${scope}已签发下载、超级管理下载、上传与 Steam 下载不受影响。`;
}

export function isFileDownloadLimitDirty(
  saved: number,
  draft: number | string | undefined,
): boolean {
  if (draft === undefined) {
    return false;
  }
  const parsed = validateFileDownloadLimitInput(draft);
  return parsed.ok
    ? parsed.value !== saved
    : String(draft).trim() !== String(saved);
}

export type FileDownloadSaveReconcile =
  | { state: 'confirmed'; value: number }
  | { state: 'mismatch'; value: number }
  | { state: 'unavailable' };

/**
 * 保存回执未知时只用读回值核对，绝不据此自动重发 PUT。
 * 读回值缺失或不可解析时保持 unavailable，由页面提示人工核对。
 */
export function reconcileFileDownloadSave(
  intended: number,
  readBack: unknown,
): FileDownloadSaveReconcile {
  const parsed = readFileDownloadLimitSettings(readBack);
  if (!parsed.ok) {
    return { state: 'unavailable' };
  }
  return parsed.value === intended
    ? { state: 'confirmed', value: parsed.value }
    : { state: 'mismatch', value: parsed.value };
}

/**
 * 判断保存失败是否属于「回执未知」：网络中断/超时与 5xx 不能断言没保存。
 * 4xx 是后端明确拒绝，不读回、不重发，直接展示原因。
 */
export function isUncertainFileDownloadSave(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 0 || (typeof status === 'number' && status >= 500);
}

/**
 * 迟到或换节点后的读取/保存回执闸门：请求发出时的节点必须仍是当前节点，
 * 且组件仍在挂载状态，才允许写入草稿、已保存值或保存结果。
 */
export function shouldApplyNodeFileDownload(input: {
  requestNodeId: string;
  currentNodeId: string;
  mounted: boolean;
}): boolean {
  return (
    input.mounted &&
    input.requestNodeId !== '' &&
    input.requestNodeId === input.currentNodeId
  );
}
