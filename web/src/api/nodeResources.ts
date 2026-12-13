/**
 * 节点资源监控接口。
 * 浏览器只访问 Panel REST，不直连 Agent；一次实时快照和一段 60 秒步长的近 24 小时历史分开读取。
 * 响应中的字段按契约保留 null：缺失项不是 0，旧样本由 state 与 sampledAt 区分。
 */
import { requestJson } from './http';

export type NodeResourceState =
  | 'waiting'
  | 'available'
  | 'partial'
  | 'maintenance'
  | 'offline'
  | 'unsupported'
  | 'notReady'
  | 'failed'
  | 'stale';

export interface NodeResourceCore {
  id: string;
  usagePercent: number | null;
}

export interface NodeResourceMemoryModule {
  partNumber: string | null;
  type: string | null;
  capacityBytes: string | null;
  speedMTs: number | null;
  configuredSpeedMTs: number | null;
}

export interface NodeResourceCpu {
  model: string | null;
  usagePercent: number | null;
  cores: NodeResourceCore[];
}

export interface NodeResourceMemory {
  totalBytes: string | null;
  availableBytes: string | null;
  usedBytes: string | null;
  modules: NodeResourceMemoryModule[] | null;
}

export interface NodeResourceNetwork {
  receiveBytesPerSecond: string | null;
  sendBytesPerSecond: string | null;
}

export interface NodeResourceDisk {
  readBytesPerSecond: string | null;
  writeBytesPerSecond: string | null;
}

export interface NodeResourceSample {
  cpu: NodeResourceCpu;
  memory: NodeResourceMemory;
  network: NodeResourceNetwork;
  disk: NodeResourceDisk;
}

export interface NodeResourceView {
  state: NodeResourceState;
  /** RFC3339；旧样本也保留原采样时间 */
  sampledAt: string | null;
  sample: NodeResourceSample | null;
}

export interface NodeResourceHistoryPoint {
  /** UTC 分钟起点，RFC3339 */
  at: string;
  cpuUsagePercent: number | null;
  memoryUsagePercent: number | null;
  receiveBytesPerSecond: string | null;
  sendBytesPerSecond: string | null;
  readBytesPerSecond: string | null;
  writeBytesPerSecond: string | null;
}

export interface NodeResourceHistory {
  /** 包含的第一个分钟 */
  from: string;
  /** 排他的下分钟 */
  to: string;
  stepSeconds: number;
  points: NodeResourceHistoryPoint[];
}

export function nodeResourcePath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/resources`;
}

export function nodeResourceHistoryPath(nodeId: string): string {
  return `${nodeResourcePath(nodeId)}/history`;
}

export const nodeResourcesApi = {
  get: (nodeId: string, signal?: AbortSignal) =>
    requestJson<unknown>(nodeResourcePath(nodeId), {
      cache: 'no-store',
      signal,
    }),

  history: (nodeId: string, signal?: AbortSignal) =>
    requestJson<unknown>(nodeResourceHistoryPath(nodeId), {
      cache: 'no-store',
      signal,
    }),
};
