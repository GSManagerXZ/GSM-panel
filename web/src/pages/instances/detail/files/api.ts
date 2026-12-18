import { requestJson } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import type { BatchRequest } from './batchModel';
import { listQuery, type FileEntry, type FileOperation, type Receipt } from './model';

export interface Transfer {
  status: 'ready' | 'running' | 'completed' | 'failed' | 'expired' | 'needsReview';
  bytesTransferred: string;
  totalSize?: string;
  message?: string;
}

export interface TransferTicket {
  id: string;
  url: string;
  expiresAt: string;
}

export interface FileListResult {
  entries: FileEntry[];
  nextCursor?: string;
  scopeVersion: string;
  /** 为 1 时节点支持批量操作与冲突处理；旧节点不返回 */
  batchVersion?: number;
}

export function fileApi(instanceId: string) {
  const base = `${instancePath(instanceId)}/files`;
  return {
    access: () => requestJson<{ available: boolean }>(`${base}/access`, { cache: 'no-store' }),
    list: (path: string, cursor = '', scopeVersion?: string) => requestJson<FileListResult>(`${base}${listQuery(path, cursor, scopeVersion)}`, { cache: 'no-store' }),
    text: (path: string, scopeVersion: string) => requestJson<{ text: string; revision: string }>(`${base}/text?${new URLSearchParams({ path, scopeVersion })}`, { cache: 'no-store' }),
    operation: (body: FileOperation | BatchRequest) => requestJson<Receipt>(`${base}/operations`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 }),
    operationStatus: (id: string) => requestJson<Receipt>(`${base}/operations/${encodeURIComponent(id)}`),
    // 仅上传替换时带 revision（预检取得的目标版本）；不带则节点按不覆盖处理
    transfer: (direction: 'upload' | 'download', path: string, scopeVersion: string, revision?: string) =>
      requestJson<TransferTicket>(`${base}/transfers`, {
        method: 'POST',
        body: JSON.stringify({ direction, path, scopeVersion, ...(revision ? { revision } : {}) }),
      }),
    transferStatus: (id: string) => requestJson<Transfer>(`${base}/transfers/${encodeURIComponent(id)}`),
  };
}
