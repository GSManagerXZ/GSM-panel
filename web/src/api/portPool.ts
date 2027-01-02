/**
 * 节点端口池、端口台账与实例端口预览的接口封装。
 * 端口池与台账都由面板 SQLite 保存，读取不要求节点在线；写请求带配置版本，
 * 409 表示配置或占用已变化，调用方必须重新读取而不是自动重发。
 */
import { requestJson } from './http';
import { nodePath } from './nodes';
import type {
  InstanceConfig,
  InstancePortAssignment,
  PortChange,
} from './instances';

/** 端口池与台账的读取等待上限；面板本地查询，仍留出数据库繁忙的余量 */
export const PORT_POOL_READ_TIMEOUT_MS = 30_000;
export const PORT_POOL_WRITE_TIMEOUT_MS = 30_000;
export const PORT_PREVIEW_TIMEOUT_MS = 30_000;

/** 界面台账每页 25 条并显式随请求提交；后端未指定页大小时的默认值是 50 */
export const PORT_LEDGER_PAGE_SIZE = 25;

export type PortProtocol = 'tcp' | 'udp';

/** 闭区间，端点 1–65535；同组内按起点排序且不重叠 */
export interface PortRange {
  start: number;
  end: number;
}

/** GET /nodes/{id}/port-pool；version 是保存时的并发校验值 */
export interface NodePortPool {
  version: number;
  tcp: PortRange[];
  udp: PortRange[];
  /** 对外显示地址：只接受主机名或 IP，空串表示未配置 */
  displayHost: string;
}

export interface NodePortPoolInput {
  version: number;
  tcp: PortRange[];
  udp: PortRange[];
  /**
   * 旧字段兼容：旧后端仍接受原字段；Web 已把对外显示地址移到节点接入信息，
   * 保存端口池时省略该字段，避免覆盖节点接入信息中保存的值。
   */
  displayHost?: string;
}

/** 已知状态：available / reserved / assigned / needsReview；未识别值原样展示 */
export const NODE_PORT_STATUSES = ['available', 'reserved', 'assigned', 'needsReview'] as const;

export interface NodePortRow {
  port: number;
  /** 该数字落在哪些协议组的范围内 */
  poolProtocols: string[];
  /** 实际归属的协议集合 */
  protocols: string[];
  status: string;
  instanceId?: string;
  instanceName?: string;
  operationId?: string;
  purpose?: string;
}

export interface NodePortLedger {
  items: NodePortRow[];
  page: number;
  pageSize: number;
  total: number;
}

/** 只读模拟结果：assignments 与实例详情的 portAssignments 同形 */
export interface PortPreviewResult {
  assignments: InstancePortAssignment[];
  warnings: string[];
}

export interface PortPreviewRequest {
  /** 原始（如保存）配置；自动行省略 hostPort */
  config: InstanceConfig;
  /** 编辑已有实例时用于保留其现有归属 */
  instanceId?: string;
  /** 实例配置版本；编辑时与详情一致 */
  version?: number;
  /** 本次编辑显式提交的释放弃用/换号 */
  portChanges?: PortChange[];
}

export function nodePortPoolPath(nodeId: string): string {
  return `${nodePath(nodeId)}/port-pool`;
}

export function nodePortsPath(nodeId: string, page: number, pageSize: number): string {
  const search = new URLSearchParams();
  search.set('page', String(page));
  search.set('pageSize', String(pageSize));
  return `${nodePath(nodeId)}/ports?${search.toString()}`;
}

export function nodePortPreviewPath(nodeId: string): string {
  return `${nodePath(nodeId)}/port-preview`;
}

export const portPoolApi = {
  getPool: (nodeId: string) =>
    requestJson<NodePortPool>(nodePortPoolPath(nodeId), {
      timeoutMs: PORT_POOL_READ_TIMEOUT_MS,
    }),

  /** PUT 返回 200 与规范化后的 Pool；界面保存后仍重新 GET，按后端结果刷新范围与版本 */
  savePool: (nodeId: string, payload: NodePortPoolInput) =>
    requestJson<NodePortPool>(nodePortPoolPath(nodeId), {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: PORT_POOL_WRITE_TIMEOUT_MS,
    }),

  listPorts: (nodeId: string, page: number, pageSize = PORT_LEDGER_PAGE_SIZE) =>
    requestJson<NodePortLedger>(nodePortsPath(nodeId, page, pageSize), {
      timeoutMs: PORT_POOL_READ_TIMEOUT_MS,
    }),

  /** 只读预览：不占用端口、不记审计，也不保证最终号码 */
  preview: (nodeId: string, payload: PortPreviewRequest) =>
    requestJson<PortPreviewResult>(nodePortPreviewPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: PORT_PREVIEW_TIMEOUT_MS,
    }),
};
