/**
 * 节点级普通用户文件下载限速接口。
 * 契约：GET/PUT /api/v1/nodes/{nodeId}/file-download-settings，字段 userFileDownloadLimitKiBps 为
 * 0..2147483647 的整数，0 表示不限速；只影响该节点，响应解析与校验在
 * pages/nodes/fileDownloadLimitModel.ts 中完成。节点未登记返回 404，读取不访问 Agent。
 */
import { requestJson } from './http';

export function nodeFileDownloadSettingsPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/file-download-settings`;
}

export const nodeFileDownloadSettingsApi = {
  get: (nodeId: string, signal?: AbortSignal) =>
    requestJson<unknown>(nodeFileDownloadSettingsPath(nodeId), {
      cache: 'no-store',
      signal,
    }),

  save: (nodeId: string, userFileDownloadLimitKiBps: number) =>
    requestJson<unknown>(nodeFileDownloadSettingsPath(nodeId), {
      method: 'PUT',
      body: JSON.stringify({ userFileDownloadLimitKiBps }),
    }),
};
