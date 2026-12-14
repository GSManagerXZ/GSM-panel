/**
 * 节点详情「文件传输设置」的纯逻辑。
 * 契约：GET/PUT /api/v1/nodes/{nodeId}/file-transfer-settings，
 * 请求与成功响应均为 { panelProxyEnabled: boolean, panelDownloadLimitKiBps: number }，
 * 两值同一次原子保存；限速是 0..2147483647 的整数 KiB/s，0 表示不限速，关闭代理时保留值但不生效。
 * 默认值由服务端按节点登记地址判定，前端不推断；这里不发起请求，便于直接单测。
 */

export const PANEL_DOWNLOAD_LIMIT_KIBPS_MAX = 2_147_483_647;

export interface FileTransferSettings {
  panelProxyEnabled: boolean;
  panelDownloadLimitKiBps: number;
}

export type FileTransferSettingsParse =
  | { ok: true; value: FileTransferSettings }
  | { ok: false };

/** 接口返回值必须同时包含布尔开关与契约范围内的整数限速；缺失或坏值不能按默认值处理。 */
export function readFileTransferSettings(value: unknown): FileTransferSettingsParse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.panelProxyEnabled !== 'boolean') {
    return { ok: false };
  }
  const raw = record.panelDownloadLimitKiBps;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    return { ok: false };
  }
  if (raw < 0 || raw > PANEL_DOWNLOAD_LIMIT_KIBPS_MAX) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      panelProxyEnabled: record.panelProxyEnabled,
      panelDownloadLimitKiBps: raw,
    },
  };
}

/**
 * 输入校验：只接受整数（或纯数字字符串），不接受小数、负数和空值。
 * 0 是有效值，表示面板代理下载不限速。
 */
export function validatePanelDownloadLimitInput(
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
  if (number < 0 || number > PANEL_DOWNLOAD_LIMIT_KIBPS_MAX) {
    return { ok: false, message: '限速值必须在 0 到 2147483647 KiB/s 之间' };
  }
  return { ok: true, value: number };
}

/** 校验通过后把两个字段组合成一次 PUT 的完整请求体；任一值非法都不生成请求。 */
export function composeFileTransferSettings(
  panelProxyEnabled: boolean,
  panelDownloadLimitKiBps: unknown,
):
  | { ok: true; value: FileTransferSettings }
  | { ok: false; message: string } {
  const validated = validatePanelDownloadLimitInput(panelDownloadLimitKiBps);
  if (!validated.ok) {
    return validated;
  }
  return {
    ok: true,
    value: { panelProxyEnabled, panelDownloadLimitKiBps: validated.value },
  };
}

/** 显示值固定带千分位；0 明确写成不限速。 */
export function formatPanelDownloadLimit(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    return '—';
  }
  if (value === 0) {
    return '不限速';
  }
  return `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} KiB/s`;
}

export function panelDownloadLimitText(value: number): string {
  return value === 0 ? '面板下载不限速' : `面板下载每笔限制为 ${formatPanelDownloadLimit(value)}`;
}

/**
 * 说明本次保存会影响的两条链路：
 * 节点下载限速在代理开启时限制 Agent → 面板，关闭时直接限制 Agent → 用户；
 * 面板下载限速只限制代理下载的面板 → 普通用户一段。管理员始终不限速。
 */
export function fileTransferEffectText(enabled: boolean, limit: number): string {
  const limitText = panelDownloadLimitText(limit);
  if (!enabled) {
    return `节点直连：新签发的普通用户实例文件上传与下载由浏览器直连节点，不占用面板带宽，但客户端必须能访问 Agent 地址。节点下载限速直接作用于节点→用户；${limitText}，关闭代理时保留数值但不参与限速。超级管理下载始终不限速。`;
  }
  return `面板代理：新签发的普通用户实例文件上传与下载由面板转发，占用面板带宽，面板必须能访问节点。节点下载限速作用于节点→面板；${limitText}，只作用于面板→普通用户这一段。超级管理下载始终不限速。`;
}

export interface FileTransferDraft {
  panelProxyEnabled: boolean;
  panelDownloadLimitKiBps: string;
}

export function isFileTransferDirty(saved: FileTransferSettings, draft: FileTransferDraft): boolean {
  if (saved.panelProxyEnabled !== draft.panelProxyEnabled) {
    return true;
  }
  const parsed = validatePanelDownloadLimitInput(draft.panelDownloadLimitKiBps);
  return parsed.ok
    ? parsed.value !== saved.panelDownloadLimitKiBps
    : draft.panelDownloadLimitKiBps.trim() !== String(saved.panelDownloadLimitKiBps);
}

export type FileTransferSaveReconcile =
  | { state: 'confirmed'; value: FileTransferSettings }
  | { state: 'mismatch'; value: FileTransferSettings }
  | { state: 'unavailable' };

/**
 * 保存回执未知时只用读回值核对，绝不据此自动重发 PUT。
 * 读回值缺失或不可解析时保持 unavailable，由页面提示人工核对。
 */
export function reconcileFileTransferSave(
  intended: FileTransferSettings,
  readBack: unknown,
): FileTransferSaveReconcile {
  const parsed = readFileTransferSettings(readBack);
  if (!parsed.ok) {
    return { state: 'unavailable' };
  }
  return parsed.value.panelProxyEnabled === intended.panelProxyEnabled &&
    parsed.value.panelDownloadLimitKiBps === intended.panelDownloadLimitKiBps
    ? { state: 'confirmed', value: parsed.value }
    : { state: 'mismatch', value: parsed.value };
}

/**
 * 判断保存失败是否属于「回执未知」：网络中断/超时与 5xx 不能断言没保存。
 * 4xx 是后端明确拒绝，不读回、不重发，直接展示原因。
 */
export function isUncertainFileTransferSave(error: unknown): boolean {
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
export function shouldApplyNodeFileTransfer(input: {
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
