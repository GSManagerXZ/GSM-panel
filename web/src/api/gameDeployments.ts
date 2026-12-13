/**
 * 游戏部署（Steam）接口封装。
 * 契约以 `api/openapi.json` 的 Steam* schema 为准：浏览器只提交用户选择，
 * 不直连节点、不持有节点令牌，也不把 202 受理当成安装完成。
 */
import { requestJson } from './http';
import { instancePath } from './instances';

export const GAME_DEPLOYMENTS_PATH = '/api/v1/game-deployments';
export const GAME_DEPLOYMENT_OPERATIONS_PATH = '/api/v1/game-deployment-operations';
export const DEPLOYMENT_READ_TIMEOUT_MS = 30_000;
export const DEPLOYMENT_SUBMIT_TIMEOUT_MS = 60_000;

/** 请求体上限与规则由后端校验；前端只按 schema 形状提交 */
export interface GameDeploymentType {
  id: string;
  label: string;
}

export interface GameDeploymentTypeList {
  types: GameDeploymentType[];
}

/** 预检阻塞项：code 是后端稳定码，未识别时原样展示 */
export interface SteamCatalogBlocker {
  code: string;
  message: string;
}

export interface SteamGamePort {
  port: number;
  protocol: 'tcp' | 'udp' | string;
}

/** 市场清单条目；mode 是服务端按当前平台解析后的运行方式 */
export interface SteamMarketGame {
  marketGameId: string;
  name: string;
  appId: string;
  storeAppId?: string;
  anonymous: boolean;
  platforms: string[];
  ports: SteamGamePort[];
  mode: 'pty' | 'docker' | string;
  imageUrl?: string;
  storeUrl?: string;
  docsUrl?: string;
  hint?: string;
  /**
   * Docker 实例可选的网络类型；仅 Docker 条目返回。
   * 旧节点插件未声明 Host 时缺省，Web 按可桥接处理并在确认窗说明。
   */
  networkModes?: ('bridge' | 'host')[];
  /**
   * 正式模式下确认窗的默认网络类型；由 Panel 按正式模式推导，可能因没有可用桥接而空。
   * 预览与单节点偏好由 Web 按本轮规则处理，不覆盖服务端给出的可用集合。
   */
  defaultNetworkMode?: 'bridge' | 'host';
  /**
   * 该游戏在当前平台的内置启动预设，部署弹窗的编辑框以它为初始值。
   * 可空字符串：空值表示清单没有可信命令，必须由用户填写后才能部署；
   * 不从 AppID、镜像或其它游戏推断。
   */
  startCommand: string;
  /**
   * 启动预设的运行约束提示（例如命令来自 3.0 清单、尚未在本节点实测）。
   * 可空字符串；页面原样展示，不据此声称已验证。
   */
  launchWarning: string;
}

export interface SteamDeploymentCatalog {
  nodeId: string;
  platform: string;
  architecture: string;
  /** 与实例创建共用的宿主目录起点：Linux 为授权根宿主路径，Windows 为管理员配置的宿主路径 */
  basePath: string;
  ready: boolean;
  probeRequired: boolean;
  pullCommand?: string;
  blockers: SteamCatalogBlocker[];
  games: SteamMarketGame[];
}

export type SteamLoginMode = 'anonymous' | 'account';

export interface SteamDeploymentLogin {
  mode: SteamLoginMode;
  /** mode=account 时必填 */
  accountId?: string;
}

export interface SteamDeploymentInput {
  requestId: string;
  nodeId: string;
  marketGameId: string;
  name: string;
  /**
   * 目录：文件视图下为 `/` 开头的授权根内路径，宿主视图下为节点宿主绝对路径。
   * 省略 directoryView 时仍按宿主路径解释，兼容旧调用。
   */
  directory: string;
  /**
   * 授权根内手填或目录选择时显式提交 `file`；高级宿主路径省略。
   * 后端按授权代次把文件视图路径解析为真实宿主目录，前端不自行转换。
   */
  directoryView?: 'file';
  /** 文件视图授权代次；与 directoryView=file 成对提交，宿主路径不携带 */
  directoryGeneration?: string;
  login?: SteamDeploymentLogin;
  /**
   * Docker 首次部署的网络类型，Web 按确认窗的实际选择显式提交。
   * 省略字段的旧客户端仍按正式模式求默认；旧节点提交 bridge 由后端转换为隐式桥接。
   * 仅 Docker 接受；Windows 原生运行不显示也不提交该字段。
   */
  networkMode?: 'bridge' | 'host';
  /**
   * 部署完成后实例的启动命令，页面必须提交用户确认后的非空值。
   * 面板按空白和单双引号拆分程序与参数，不隐式经过 Shell；只影响最终实例，
   * SteamCMD 下载参数不受它影响。
   */
  startCommand?: string;
}

export interface SteamProbeInput {
  requestId: string;
  nodeId: string;
}

export type SteamMaintenanceAction = 'update' | 'validate' | 'reinstall';

export interface SteamMaintenanceInput {
  requestId: string;
  action: SteamMaintenanceAction;
  confirmReinstall?: boolean;
  steamAccountId?: string;
}

/** 操作动作与 SteamOperation.action 一致；auth/deleteAccount 走节点账号接口 */
export type SteamOperationAction =
  | 'probe'
  | 'auth'
  | 'deleteAccount'
  | 'install'
  | 'update'
  | 'validate'
  | 'reinstall';

/**
 * 阶段由后端持久保存：pending/running/savingInstance 仍在进行，
 * needsReview 必须人工核查，succeeded/failed/cancelled 才是终态。
 */
export type SteamOperationPhase =
  | 'pending'
  | 'running'
  | 'savingInstance'
  | 'needsReview'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | string;

export interface SteamProgress {
  phase?: string;
  /** 十进制字节字符串；不使用 Number 累计以免丢精度 */
  bytes?: string;
  totalBytes?: string;
}

export interface SteamChallenge {
  id: string;
  kind: 'password' | 'emailCode' | 'guardCode' | 'deviceApproval' | 'unknown' | string;
  /** 挑战短时有效期的相对毫秒数；只在收到时刻视为有效起点 */
  expiresInMs: number;
}

export interface SteamOperation {
  operationId: string;
  nodeId: string;
  phase: SteamOperationPhase;
  action: SteamOperationAction | string;
  taskId?: string;
  instanceId?: string;
  accountId?: string;
  challenge?: SteamChallenge;
  error?: string;
  progress?: SteamProgress;
}

export function steamCatalogPath(nodeId: string): string {
  return `${GAME_DEPLOYMENTS_PATH}/steam/catalog?nodeId=${encodeURIComponent(nodeId)}`;
}

export function steamProbePath(): string {
  return `${GAME_DEPLOYMENTS_PATH}/steam/probe`;
}

export function gameDeploymentOperationPath(operationId: string): string {
  return `${GAME_DEPLOYMENT_OPERATIONS_PATH}/${encodeURIComponent(operationId)}`;
}

/** 实例更新/校验/重装入口；只对带市场游戏 ID 的实例有意义 */
export function instanceGameDeploymentPath(instanceId: string): string {
  return `${instancePath(instanceId)}/game-deployment`;
}

export const gameDeploymentsApi = {
  /** 仅返回已实现的类型；首期只有 steam */
  types: () => requestJson<GameDeploymentTypeList>(`${GAME_DEPLOYMENTS_PATH}/types`),

  /** 选定节点后调用；env 未就绪时 games 为空，不能按 OS 名称自行猜测 */
  catalog: (nodeId: string) =>
    requestJson<SteamDeploymentCatalog>(steamCatalogPath(nodeId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** Windows 持久探测：返回原操作，205/202 都只代表已受理 */
  probeSteam: (input: SteamProbeInput) =>
    requestJson<SteamOperation>(steamProbePath(), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 首次部署：requestId 幂等，重试必须沿用同一输入 */
  create: (input: SteamDeploymentInput) =>
    requestJson<SteamOperation>(GAME_DEPLOYMENTS_PATH, {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 原操作查询：不重发任务，不把读取失败当成操作失败 */
  operation: (operationId: string) =>
    requestJson<SteamOperation>(gameDeploymentOperationPath(operationId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** 实例更新、校验或重装；同一 requestId 换动作会被后端拒绝 */
  instanceAction: (instanceId: string, input: SteamMaintenanceInput) =>
    requestJson<SteamOperation>(instanceGameDeploymentPath(instanceId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),
};
