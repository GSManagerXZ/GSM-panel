/**
 * 通用目录备份接口封装。
 *
 * 目录备份只保存相对预设工作目录的 ZIP，下载后由用户手动安装；不提供通用原位恢复。
 * 所有路径都挂在实例下，由面板核对实例归属和权限；这里只声明请求形状与路径。
 */
import { requestJson, type RequestOptions } from './http';
import { INSTANCE_READ_TIMEOUT_MS, instancePath } from './instances';

export type DirectoryBackupAllowedMode = 'stopped' | 'stopAndResume' | 'javaBestEffort';

export interface DirectoryBackupOptions {
  kind: 'directories' | 'minecraft' | string;
  presetId?: string;
  presetRevision?: number;
  scopeVersion?: string;
  backupDirectories?: string[];
  allowedModes?: DirectoryBackupAllowedMode[] | string[];
  supported?: boolean;
  reason?: string;
  used?: number;
  limit?: number;
}

export interface DirectoryBackupEntry {
  id: string;
  version: number;
  /** 备份库类型；通用列表可能同时返回 Minecraft 条目，网页只展示 directories */
  edition?: string;
  name: string;
  note?: string;
  createdAt: string;
  sizeBytes: number;
  sha256?: string;
  source: string;
  state: string;
}

export interface DirectoryBackupOperation {
  /** 提交结果未知时后端可能不回编号，调用方须保留原请求号继续核对 */
  id?: string;
  status: string;
  message?: string;
  backupId?: string;
  backupResult?: string;
  resume?: string;
}

export interface DirectoryBackupCreateInput {
  requestId: string;
  presetId: string;
  presetRevision: number;
  scopeVersion: string;
  mode: 'stopped' | 'stopAndResume';
  name?: string;
  note?: string;
}

export interface DirectoryBackupDeleteInput {
  requestId: string;
  version: number;
}

export interface DirectoryBackupList {
  backups?: DirectoryBackupEntry[];
}

export interface DirectoryBackupOperations {
  operations?: DirectoryBackupOperation[];
}

export interface DirectoryBackupTicket {
  id: string;
  url: string;
}

export function directoryBackupsPath(instanceId: string): string {
  return `${instancePath(instanceId)}/backups`;
}

export function directoryBackupsApi(instanceId: string) {
  const base = directoryBackupsPath(instanceId);
  return {
    options: (options: RequestOptions = {}) =>
      requestJson<DirectoryBackupOptions>(`${base}/options`, {
        timeoutMs: INSTANCE_READ_TIMEOUT_MS,
        ...options,
      }),

    list: (options: RequestOptions = {}) =>
      requestJson<DirectoryBackupList>(base, {
        timeoutMs: INSTANCE_READ_TIMEOUT_MS,
        ...options,
      }),

    create: (input: DirectoryBackupCreateInput) =>
      requestJson<DirectoryBackupOperation>(base, {
        method: 'POST',
        body: JSON.stringify(input),
        timeoutMs: 60_000,
      }),

    operationsByRequest: (requestId: string, options: RequestOptions = {}) =>
      requestJson<DirectoryBackupOperations>(
        `${base}/operations?${new URLSearchParams({ requestId }).toString()}`,
        { timeoutMs: INSTANCE_READ_TIMEOUT_MS, ...options },
      ),

    operation: (operationId: string, options: RequestOptions = {}) =>
      requestJson<DirectoryBackupOperation>(`${base}/operations/${encodeURIComponent(operationId)}`, {
        timeoutMs: INSTANCE_READ_TIMEOUT_MS,
        ...options,
      }),

    cancel: (operationId: string, options: RequestOptions = {}) =>
      requestJson<DirectoryBackupOperation>(
        `${base}/operations/${encodeURIComponent(operationId)}/cancel`,
        { method: 'POST', timeoutMs: 60_000, ...options },
      ),

    recheck: (operationId: string, options: RequestOptions = {}) =>
      requestJson<DirectoryBackupOperation>(
        `${base}/operations/${encodeURIComponent(operationId)}/recheck`,
        { method: 'POST', timeoutMs: 60_000, ...options },
      ),

    download: (backupId: string) =>
      requestJson<DirectoryBackupTicket>(`${base}/${encodeURIComponent(backupId)}/download`, {
        method: 'POST',
        timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      }),

    remove: (backupId: string, input: DirectoryBackupDeleteInput) =>
      requestJson<DirectoryBackupOperation>(`${base}/${encodeURIComponent(backupId)}`, {
        method: 'DELETE',
        body: JSON.stringify(input),
        timeoutMs: 60_000,
      }),
  };
}
