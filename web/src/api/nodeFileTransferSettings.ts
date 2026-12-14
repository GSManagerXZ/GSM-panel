/**
 * 节点级实例文件传输设置接口。
 * 契约：GET/PUT /api/v1/nodes/{nodeId}/file-transfer-settings，
 * 请求与成功响应均为 { panelProxyEnabled: boolean, panelDownloadLimitKiBps: number }；
 * 两值同一次原子保存，限速为 0..2147483647 的整数 KiB/s（0 不限速）。
 * 默认值由服务端按节点登记地址判定；解析与校验在 pages/nodes/fileTransferProxyModel.ts 完成。
 * 节点未登记返回 404，读取不访问 Agent。
 */
import { requestJson } from './http';

export interface NodeFileTransferSettings {
  panelProxyEnabled: boolean;
  panelDownloadLimitKiBps: number;
}

export function nodeFileTransferSettingsPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/file-transfer-settings`;
}

export const nodeFileTransferSettingsApi = {
  get: (nodeId: string, signal?: AbortSignal) =>
    requestJson<unknown>(nodeFileTransferSettingsPath(nodeId), {
      cache: 'no-store',
      signal,
    }),

  save: (nodeId: string, settings: NodeFileTransferSettings) =>
    requestJson<unknown>(nodeFileTransferSettingsPath(nodeId), {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
};
