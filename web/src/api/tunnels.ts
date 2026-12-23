/**
 * 内网穿透接口封装：面板 REST，基地址 /api/v1。
 * 除保存服务端配置返回保存结果外，所有写操作返回 202 Operation，只表示受理；
 * 页面必须按返回的操作编号查询终态并刷新权威列表，不把受理当完成。
 */
import { requestJson } from './http';

export const TUNNELS_PATH = '/api/v1/tunnels';
export const TUNNEL_OPERATIONS_PATH = '/api/v1/tunnel-operations';

/** 写操作本地等待上限：后端要在返回 202 前完成一次节点短调用与意图登记 */
export const TUNNEL_MUTATION_TIMEOUT_MS = 55_000;

function segment(value: string): string {
  return encodeURIComponent(value);
}

export function tunnelsPath(): string {
  return TUNNELS_PATH;
}

export function instanceTunnelsPath(instanceId: string): string {
  return `/api/v1/instances/${segment(instanceId)}/tunnels`;
}

export function nodeTunnelOptionsPath(nodeId: string): string {
  return `/api/v1/nodes/${segment(nodeId)}/tunnels/options`;
}

export function nodeTunnelClientPath(nodeId: string): string {
  return `/api/v1/nodes/${segment(nodeId)}/tunnels/client`;
}

export function nodeTunnelTargetsPath(nodeId: string): string {
  return `/api/v1/nodes/${segment(nodeId)}/tunnels/targets`;
}

export function nodeTunnelTargetVerifyPath(nodeId: string, targetId: string): string {
  return `${nodeTunnelTargetsPath(nodeId)}/${segment(targetId)}/verify`;
}

export function instanceTunnelOptionsPath(instanceId: string): string {
  return `${instanceTunnelsPath(instanceId)}/options`;
}

export function tunnelActionPath(tunnelId: string): string {
  return `${TUNNELS_PATH}/${segment(tunnelId)}`;
}

export function tunnelOperationPath(operationId: string): string {
  return `${TUNNEL_OPERATIONS_PATH}/${segment(operationId)}`;
}

/** 一条映射的期望开关、实际状态与公网端点；只有 state=online 且后端返回 endpoint 才可展示公网地址 */
export interface TunnelItem {
  id: string;
  instanceId: string;
  instanceName: string;
  nodeId: string;
  providerId: string;
  targetId: string;
  targetName: string;
  protocol: string;
  localAddress: string;
  localPort: number;
  publicPort: number;
  publicHost?: string;
  endpoint?: string;
  enabled: boolean;
  state: string;
  reason?: string;
  revision?: string;
  observedAt?: string;
}

export interface TunnelList {
  tunnels: TunnelItem[];
}

/** 节点上该驱动的客户端配置（来自 network.tunnel 的 client.get） */
export interface TunnelRelease {
  tag: string;
  version: string;
  releaseId: string;
  assetId: string;
  asset: string;
  archiveSha256: string;
  size: number;
}

export interface TunnelClientCandidate {
  release: TunnelRelease;
  candidateId: string;
  checkedAt: string;
  currentVersion: string;
  updateAvailable: boolean;
}

export interface TunnelClient {
  providerId: string;
  installed: boolean;
  available: boolean;
  version: string;
  sha256: string;
  cleanupPending: boolean;
  release?: TunnelRelease | null;
  lastCheck?: TunnelClientCandidate | null;
}

/** 节点上已保存的 Frps 连接配置；地址由后端脱敏返回，凭据不回读 */
export interface TunnelTarget {
  providerId: string;
  targetId: string;
  name: string;
  serverAddress: string;
  serverPort: number;
  tlsMode: string;
  revision: string;
  state: string;
  reason?: string;
  warning?: string;
  observedAt?: string;
  /** 仅浏览器超级管理在面板确知同修订公开主机时返回；缺省时编辑表单留空，脱敏地址不能作为输入 */
  verifiedServerAddress?: string;
}

export interface TunnelProvider {
  providerId: string;
  protocols: string[];
  requiresClient: boolean;
  requiresTarget: boolean;
  platforms: string[];
}

export interface TunnelNodeOptions {
  nodeId: string;
  providers: TunnelProvider[];
  client?: TunnelClient;
  targets: TunnelTarget[];
  /** 后端给出的可读问题说明；有值时界面保留提示并允许重试 */
  issue?: string;
}

export interface TunnelPortHint {
  protocol: string;
  localPort: number;
  purpose?: string;
  verified: boolean;
}

export interface TunnelInstanceOptions extends Omit<TunnelNodeOptions, 'nodeId'> {
  nodeId?: string;
  nodeAddress?: string;
  localAddress?: string;
  ports: TunnelPortHint[];
  /** 只有后端明确返回 true 才允许提交非建议/非核实的本机端口 */
  canUseCustomPort?: boolean;
}

export type TunnelClientAction = 'install' | 'checkUpdate' | 'update' | 'uninstall';
export type TunnelTlsMode = 'system' | 'customCa' | 'encryptionOnly';

export interface TunnelClientActionPayload {
  requestId: string;
  providerId: string;
  action: TunnelClientAction;
  expectedVersion?: string;
  candidateId?: string;
}

export interface TunnelTargetSavePayload {
  requestId: string;
  providerId: string;
  targetId?: string;
  expectedRevision?: string;
  name: string;
  serverAddress: string;
  serverPort: number;
  tlsMode: TunnelTlsMode;
  serverName?: string;
  caPem?: string;
  token?: string;
}

export interface TunnelVerifyPayload {
  requestId: string;
  providerId: string;
  targetRevision: string;
}

export interface TunnelCreateRow {
  protocol: string;
  localPort: number;
  publicPort: number;
}

export interface TunnelCreatePayload {
  requestId: string;
  providerId: string;
  targetId: string;
  targetRevision: string;
  rows: TunnelCreateRow[];
}

export type TunnelControlAction = 'enable' | 'disable' | 'delete';

export interface TunnelControlPayload {
  requestId: string;
  action: TunnelControlAction;
  expectedRevision: string;
}

export type TunnelOperationPhase =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'partial'
  | 'needsReview'
  | 'cancelled'
  | (string & {});

/** Agent 框架回传的实际进度样本；字节数为十进制字符串，未知总量时没有 totalBytes */
export interface TunnelOperationProgress {
  phase: string;
  bytesTransferred: string;
  totalBytes?: string;
  bytesPerSecond?: string;
}

export interface TunnelOperationItem {
  tunnelId?: string;
  taskId?: string;
  phase: string;
  error?: string;
  /** 可选 JSON 对象回执（OpenAPI 为 object）；界面不把它当字符串渲染 */
  output?: Record<string, unknown>;
  progress?: TunnelOperationProgress;
}

export interface TunnelOperation {
  id: string;
  phase: TunnelOperationPhase;
  items: TunnelOperationItem[];
  error?: string;
}

export const tunnelsApi = {
  list: () => requestJson<TunnelList>(tunnelsPath()),

  listForInstance: (instanceId: string) =>
    requestJson<TunnelList>(instanceTunnelsPath(instanceId)),

  nodeOptions: (nodeId: string) =>
    requestJson<TunnelNodeOptions>(nodeTunnelOptionsPath(nodeId)),

  instanceOptions: (instanceId: string) =>
    requestJson<TunnelInstanceOptions>(instanceTunnelOptionsPath(instanceId)),

  clientAction: (nodeId: string, payload: TunnelClientActionPayload) =>
    requestJson<TunnelOperation>(nodeTunnelClientPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TUNNEL_MUTATION_TIMEOUT_MS,
    }),

  /** 保存是 200 返回保存后的 Target（含新 revision），不在此调用里等待验证 */
  saveTarget: (nodeId: string, payload: TunnelTargetSavePayload) =>
    requestJson<TunnelTarget>(nodeTunnelTargetsPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TUNNEL_MUTATION_TIMEOUT_MS,
    }),

  verifyTarget: (nodeId: string, targetId: string, payload: TunnelVerifyPayload) =>
    requestJson<TunnelOperation>(nodeTunnelTargetVerifyPath(nodeId, targetId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TUNNEL_MUTATION_TIMEOUT_MS,
    }),

  createForInstance: (instanceId: string, payload: TunnelCreatePayload) =>
    requestJson<TunnelOperation>(instanceTunnelsPath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TUNNEL_MUTATION_TIMEOUT_MS,
    }),

  control: (tunnelId: string, payload: TunnelControlPayload) =>
    requestJson<TunnelOperation>(tunnelActionPath(tunnelId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: TUNNEL_MUTATION_TIMEOUT_MS,
    }),

  /** 轮询与恢复核对：不展示全站加载条，失败由调用方保留原编号并提示重试 */
  getOperation: (operationId: string) =>
    requestJson<TunnelOperation>(tunnelOperationPath(operationId), { silent: true }),
};
