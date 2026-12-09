import { requestJson } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import { listQuery, type FileEntry, type FileOperation, type Receipt } from './model';

export interface Transfer {
  status: 'ready' | 'running' | 'completed' | 'failed' | 'expired' | 'needsReview';
  bytesTransferred: string;
  totalSize?: string;
  message?: string;
}

export function fileApi(instanceId: string) {
  const base = `${instancePath(instanceId)}/files`;
  return {
    access: () => requestJson<{ available: boolean }>(`${base}/access`, { cache: 'no-store' }),
    list: (path: string, cursor = '', scopeVersion?: string) => requestJson<{ entries: FileEntry[]; nextCursor?: string; scopeVersion: string }>(`${base}${listQuery(path, cursor, scopeVersion)}`, { cache: 'no-store' }),
    text: (path: string, scopeVersion: string) => requestJson<{ text: string; revision: string }>(`${base}/text?${new URLSearchParams({ path, scopeVersion })}`, { cache: 'no-store' }),
    operation: (body: FileOperation) => requestJson<Receipt>(`${base}/operations`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 }),
    operationStatus: (id: string) => requestJson<Receipt>(`${base}/operations/${encodeURIComponent(id)}`),
    transfer: (direction: 'upload' | 'download', path: string, scopeVersion: string) => requestJson<{ id: string; url: string; expiresAt: string }>(`${base}/transfers`, { method: 'POST', body: JSON.stringify({ direction, path, scopeVersion }) }),
    transferStatus: (id: string) => requestJson<Transfer>(`${base}/transfers/${encodeURIComponent(id)}`),
  };
}
