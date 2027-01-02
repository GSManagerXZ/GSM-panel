/**
 * 节点名册与节点内插件管理的接口封装。
 * 契约按本轮开发文档 §1/§3 约定的 REST 形状编写；这里只做薄封装，
 * 不做权限判断，也不在浏览器保存接入令牌——令牌只在录入/更换时提交一次。
 */
import { requestJson } from './http';

export const NODES_PATH = '/api/v1/nodes';

/**
 * 插件变更与配置保存的浏览器等待上限：后端逐段 RPC 与 30 秒变更事务合计约 48 秒，
 * 这里留出余量。只放宽本地等待，不改变请求内容，也不代表后端会重发。
 */
export const NODE_MUTATION_TIMEOUT_MS = 55_000;

/** 节点状态是后端给出的字符串；未识别的值原样展示，不猜测语义 */
export interface NodeRecord {
  id: string;
  name: string;
  endpoint: string;
  /** 对外显示地址：只接受主机名或 IP；空串或省略表示使用接入地址的主机 */
  displayHost?: string;
  /** 证书指纹；缺省表示校验系统信任 */
  fingerprint?: string;
  status: string;
  lastSeenAt?: string;
  reason?: string;
  bootId?: string;
  agentVersion?: string;
  apiMajor?: number;
  apiMinor?: number;
  os?: string;
  arch?: string;
  /**
   * 旧版 Windows 节点的 SteamCMD 安装目录，仅保留给接口兼容与明确的插件配置导入。
   * 不再作为节点表单、名册或详情入口，也不自动写入 steam.deployment 插件配置。
   */
  steamcmdDirectory?: string;
}

export interface NodeList {
  nodes: NodeRecord[];
}

export interface NodeCreatePayload {
  name: string;
  endpoint: string;
  token: string;
  fingerprint?: string;
  /** 对外显示地址（可选）：只填主机名或 IP */
  displayHost?: string;
}

/**
 * 编辑时 token 缺省保留、fingerprint 缺省保留，空串表示删除指纹；
 * displayHost 省略表示保留，空串表示清除，非空表示设置新的对外显示地址。
 */
export interface NodeUpdatePayload {
  name: string;
  endpoint: string;
  token?: string;
  fingerprint?: string;
  displayHost?: string;
}

export interface NodeConnectionPayload {
  maintenance: boolean;
}

export interface PluginProblem {
  code: string;
  message: string;
  relatedPluginIds?: string[];
}

export interface PluginTarget {
  os?: string;
  arch?: string;
}

export interface PluginDependency {
  pluginId?: string;
  versionRequirement?: string;
}

/** metadata 的固定字段加上节点可能给出的目标平台与依赖；缺省就不展示 */
export interface PluginMetadata {
  pluginId: string;
  name: string;
  description: string;
  version: string;
  packageTarget?: PluginTarget;
  supportedTargets?: PluginTarget[];
  dependencies?: PluginDependency[];
  agentVersionRequirement?: string;
}

export interface InstalledPlugin {
  metadata: PluginMetadata;
  packageDigest: string;
  enabled: boolean;
  /** 十进制 string，保留 uint64，禁止转成 Number */
  generation?: string;
  workerGeneration?: string;
  stoppingGenerations?: string[];
  uninstallPending: boolean;
  customReload: boolean;
  hasEditableConfig: boolean;
  problem?: PluginProblem;
}

export interface PluginCandidate {
  metadata: PluginMetadata;
  archiveSha256: string;
  packageDigest: string;
  selectable: boolean;
  problem?: PluginProblem;
}

export interface PluginCapabilityAction {
  name: string;
  asynchronous: boolean;
  cooperativeCancel: boolean;
}

/** 只读能力表：动作名与流名来自节点，不在本页调用插件业务动作 */
export interface PluginCapability {
  pluginId: string;
  pluginVersion: string;
  generation: string;
  actions: PluginCapabilityAction[];
  streamingMethods: string[];
}

export interface NodePluginInventory {
  offlineOnly?: boolean;
  bootId: string;
  supportsReload: boolean;
  supportsConfigEdit: boolean;
  installed: InstalledPlugin[];
  candidates: PluginCandidate[];
  catalogProblems: PluginProblem[];
  capabilities: PluginCapability[];
}

export type NodePluginAction =
  | 'install'
  | 'enable'
  | 'disable'
  | 'reload'
  | 'forceStop'
  | 'uninstall';

/** 安装绑定归档与组件双摘要；强停绑定 bootId + Worker 代次；其余只带 action */
export interface NodePluginActionRequest {
  action: NodePluginAction;
  archiveSha256?: string;
  packageDigest?: string;
  bootId?: string;
  generation?: string;
}

export interface NodePluginActionResult {
  applied: boolean;
  problem?: PluginProblem;
}

export interface PluginConfigField {
  key: string;
  jsonValue: string;
}

export interface NodePluginConfig {
  /** 不可解读的版本标记，保存时原样回传 */
  revision: string;
  jsonText: string;
  mode: string;
  formAvailable: boolean;
  fields?: PluginConfigField[];
}

export interface SaveNodePluginConfigPayload {
  expectedRevision: string;
  jsonText: string;
}

export interface SaveNodePluginConfigResult {
  outcome: string;
  revision?: string;
  message?: string;
}

export function nodePath(nodeId: string): string {
  return `${NODES_PATH}/${encodeURIComponent(nodeId)}`;
}

export function nodeConnectionPath(nodeId: string): string {
  return `${nodePath(nodeId)}/connection`;
}

export function nodePluginsPath(nodeId: string): string {
  return `${nodePath(nodeId)}/plugins`;
}

export function nodePluginPath(nodeId: string, pluginId: string): string {
  return `${nodePluginsPath(nodeId)}/${encodeURIComponent(pluginId)}`;
}

export function nodePluginActionPath(nodeId: string, pluginId: string): string {
  return `${nodePluginPath(nodeId, pluginId)}/actions`;
}

export function nodePluginConfigPath(nodeId: string, pluginId: string): string {
  return `${nodePluginPath(nodeId, pluginId)}/config`;
}

export const nodesApi = {
  list: () => requestJson<NodeList>(NODES_PATH),

  create: (payload: NodeCreatePayload) =>
    requestJson<NodeRecord>(NODES_PATH, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  get: (nodeId: string) => requestJson<NodeRecord>(nodePath(nodeId)),

  update: (nodeId: string, payload: NodeUpdatePayload) =>
    requestJson<NodeRecord>(nodePath(nodeId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  /** 只解除面板登记并清理凭据；远端节点不被操作 */
  remove: (nodeId: string) => requestJson<void>(nodePath(nodeId), { method: 'DELETE' }),

  /** 维护意图由后端持久保存；下线不停止 Agent、插件或游戏 */
  setConnection: (nodeId: string, maintenance: boolean) =>
    requestJson<NodeRecord>(nodeConnectionPath(nodeId), {
      method: 'PUT',
      body: JSON.stringify({ maintenance }),
    }),

  listPlugins: (nodeId: string) =>
    requestJson<NodePluginInventory>(nodePluginsPath(nodeId)),

  pluginAction: (nodeId: string, pluginId: string, payload: NodePluginActionRequest) =>
    requestJson<NodePluginActionResult>(nodePluginActionPath(nodeId, pluginId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: NODE_MUTATION_TIMEOUT_MS,
    }),

  getPluginConfig: (nodeId: string, pluginId: string) =>
    requestJson<NodePluginConfig>(nodePluginConfigPath(nodeId, pluginId)),

  savePluginConfig: (
    nodeId: string,
    pluginId: string,
    payload: SaveNodePluginConfigPayload,
  ) =>
    requestJson<SaveNodePluginConfigResult>(nodePluginConfigPath(nodeId, pluginId), {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: NODE_MUTATION_TIMEOUT_MS,
    }),
};
