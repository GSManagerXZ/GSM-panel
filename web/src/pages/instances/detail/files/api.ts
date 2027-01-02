import { requestJson } from '../../../../api/http';
import { instancePath } from '../../../../api/instances';
import { templateFilesPath } from '../../../../api/instanceTemplates';
import type { BatchRequest } from './batchModel';
import { listQuery, type FileEntry, type FileOperation, type Receipt } from './model';
import type { UploadBatchCreateRequest } from './uploadFlow';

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
  /** 为 1 时节点支持 Linux 九项权限编辑；旧节点与 Windows 不返回 */
  permissionsVersion?: number;
}

export interface FileAccessResult {
  available: boolean;
  /** 节点/面板转发的当前存储写锁；旧后端缺省时回退详情里的 storage */
  storageLocked?: boolean;
  storageReason?: string;
}

/** 同一文件窗口服务两种受管目录；URL 由稳定编号生成，票据仍分别签发。 */
export type FileScope =
  | { kind: 'instance'; id: string }
  | { kind: 'template'; nodeId: string; id: string };

export function fileScopeKey(scope: FileScope): string {
  return scope.kind === 'template' ? `template:${scope.nodeId}:${scope.id}` : `instance:${scope.id}`;
}

export function fileApi(scope: FileScope | string) {
  const base =
    typeof scope === 'string'
      ? `${instancePath(scope)}/files`
      : scope.kind === 'template'
        ? templateFilesPath(scope.nodeId, scope.id)
        : `${instancePath(scope.id)}/files`;
  return {
    access: () => requestJson<FileAccessResult>(`${base}/access`, { cache: 'no-store' }),
    list: (path: string, cursor = '', scopeVersion?: string) => requestJson<FileListResult>(`${base}${listQuery(path, cursor, scopeVersion)}`, { cache: 'no-store' }),
    text: (path: string, scopeVersion: string) => requestJson<{ text: string; revision: string }>(`${base}/text?${new URLSearchParams({ path, scopeVersion })}`, { cache: 'no-store' }),
    operation: (body: FileOperation | BatchRequest) => requestJson<Receipt>(`${base}/operations`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 }),
    // 后台按原编号核对属于状态采样，不反复触发全站加载提示
    operationStatus: (id: string) => requestJson<Receipt>(`${base}/operations/${encodeURIComponent(id)}`, { silent: true }),
    /** 登记一次上传批次；返回按批次原编号可读回的回执 */
    uploadBatch: (body: UploadBatchCreateRequest) =>
      requestJson<Receipt>(`${base}/upload-batches`, { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 }),
    /** 停止接收新子项（无正文）；已签票文件仍由服务端按原票据核对 */
    finishUploadBatch: (id: string) =>
      requestJson<Receipt>(`${base}/upload-batches/${encodeURIComponent(id)}/finish`, { method: 'POST' }),
    // 仅上传替换时带 revision（预检取得的目标版本）；不带则节点按不覆盖处理
    // 上传批次内的领票带 batchId；下载和未登记批次的单文件上传不带
    transfer: (direction: 'upload' | 'download', path: string, scopeVersion: string, revision?: string, batchId?: string) =>
      requestJson<TransferTicket>(`${base}/transfers`, {
        method: 'POST',
        body: JSON.stringify({
          direction,
          path,
          scopeVersion,
          ...(revision ? { revision } : {}),
          ...(direction === 'upload' && batchId ? { batchId } : {}),
        }),
      }),
    transferStatus: (id: string) => requestJson<Transfer>(`${base}/transfers/${encodeURIComponent(id)}`, { silent: true }),
  };
}
