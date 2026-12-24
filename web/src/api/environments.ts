/**
 * 节点环境管理接口封装（Java JDK 安装/卸载、Linux Docker 项目镜像安装/更新/卸载、
 * Windows 与 Linux 受管 SteamCMD 安装、面板级星辰加速 Key）。
 * 契约以 `api/openapi.json` 的 NodeEnvironments* 为准：浏览器只提交用户选择，
 * 不直连节点、不持有节点令牌，也不把 202 受理当成安装完成。
 */
import { requestJson } from './http';
import { nodePath } from './nodes';

export const STAR_DOWNLOAD_KEY_PATH = '/api/v1/settings/star-download-key';

/** 环境读取与安装都可能跨节点 RPC；只放宽浏览器本地等待 */
export const ENVIRONMENT_READ_TIMEOUT_MS = 30_000;
export const ENVIRONMENT_SUBMIT_TIMEOUT_MS = 60_000;

/** 发行方：星辰全球下载源、Eclipse Temurin、Azul Zulu */
export interface JavaProvider {
  id: string;
  label: string;
  /** 维护的主版本；缺省表示只支持自定义主版本 */
  majors?: number[];
  /** 是否支持自定义主版本 */
  custom?: boolean;
  /** 已声明的发布通道，例如 ga、ea */
  channels: string[];
}

/**
 * 节点已安装的 JDK。就绪项含版本、发行方与通道；
 * 损坏项可能只有 UUID、状态及原因，界面不得据此猜版本。
 */
export interface JavaInstallation {
  environmentId: string;
  state: string;
  version?: string;
  major?: number;
  provider?: string;
  channel?: string;
  reason?: string;
}

export interface JavaEnvironment {
  status: string;
  reason?: string;
  /** Runner 是否支持把实例绑定到已安装 JDK；false 时不得保存新绑定 */
  bindingReady: boolean;
  /**
   * JDK 由目标节点的当前镜像提供：保留安装清单与实例按主版本绑定，
   * 不提供在线下载、发行源/星辰 Key 入口与卸载。旧节点可能省略该字段。
   */
  imageManaged?: boolean;
  presets: number[];
  providers: JavaProvider[];
  installations: JavaInstallation[];
  /**
   * 节点能力能否卸载这里受管的 JDK（不改系统 Java）。历史旧节点可能省略；
   * 只有明确为 true 才对已就绪条目显示卸载入口。
   */
  uninstallSupported?: boolean;
  /** 不可卸载时节点给出的固定、脱敏原因；缺省时由页面给出核对指引 */
  uninstallReason?: string;
}

export type ProjectDockerImageId = 'steam-games' | 'minecraft-java' | 'minecraft-bedrock';

/**
 * 项目镜像状态：missing 未安装；tagPresent 已有同名标签但平台/身份未核验；
 * installed 已核验平台与身份。只有 installed 视为已安装。
 */
export type ProjectDockerImageStatus = 'missing' | 'tagPresent' | 'installed' | string;

export interface ProjectDockerImage {
  id: ProjectDockerImageId | string;
  name: string;
  reference: string;
  status: ProjectDockerImageStatus;
  imageId?: string;
  digests?: string[];
}

export interface DockerEnvironment {
  status: string;
  reason?: string;
  registryMirrors: string[];
  images: ProjectDockerImage[];
  /**
   * 节点现有能力能否对已找到的标签做显式更新（重新拉取同标签并核验）。
   * 只有能力可更新且 Engine 就绪时为 true；省略或 false 时按旧节点处理，不提供更新入口。
   */
  updateSupported?: boolean;
  /**
   * 节点能力能否移除项目镜像的当前标签。历史旧节点可能省略；
   * 只有明确为 true 且取得完整镜像 ID 时才显示卸载入口。
   */
  removeSupported?: boolean;
}

export interface SteamcmdInstallAction {
  enabled: boolean;
  /** 后端给出的固定原因；enabled 为 false 时界面原样展示，不按文本猜测权限 */
  reason?: string;
}

/**
 * Windows 与 Linux x86_64 节点返回的受管 SteamCMD 状态。
 * installed 包含安装已存在但还需在部署时执行探测的情况；unavailable 表示无法确认或操作受限，
 * 都不能按 missing 处理。目录与原因只展示节点回报的值。
 */
export interface SteamcmdEnvironment {
  state: 'missing' | 'installed' | 'unavailable' | string;
  directory?: string;
  reason?: string;
  actions: {
    install: SteamcmdInstallAction;
  };
}

export type EnvironmentOperationKind = 'java' | 'docker' | 'steamcmd';

export type EnvironmentOperationPhase =
  | 'pending'
  | 'running'
  | 'needsReview'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | string;

export type EnvironmentDownloadChannel = 'public' | 'accelerated' | 'existing' | string;

/** 原安装操作摘要；受理不等同成功，终态以本结构为准 */
export interface EnvironmentOperation {
  operationId: string;
  nodeId: string;
  kind: EnvironmentOperationKind | string;
  /**
   * 同一 kind 下的显式意图：docker 的 update/remove 表示重新拉取或移除当前标签，
   * java 的 remove 表示卸载受管 JDK。旧后端与普通安装/核验省略该字段。
   */
  action?: string;
  /** Java 为 sponsor:21:ga 形式，Docker 为项目镜像目录 ID */
  target: string;
  /**
   * 节点给出的脱敏对象名称；目前 Java 卸载可选返回，用于在操作记录里显示更易读的 JDK。
   * 不含路径或凭据。
   */
  targetLabel?: string;
  phase: EnvironmentOperationPhase;
  message?: string;
  error?: string;
  /** 十进制字节字符串；不使用 Number 累计以免丢精度 */
  bytes?: string;
  totalBytes?: string;
  downloadChannel?: EnvironmentDownloadChannel;
  fallbackReason?: string;
  taskId?: string;
}

/** 仍在节点上进行的阶段：只有这些需要页面继续按原编号查询 */
export const ACTIVE_ENVIRONMENT_PHASES: readonly string[] = ['pending', 'running'];

export function isActiveEnvironmentPhase(phase: string | undefined): boolean {
  return ACTIVE_ENVIRONMENT_PHASES.includes((phase ?? '').trim());
}

export interface NodeEnvironments {
  nodeId: string;
  nodeName: string;
  os?: string;
  arch?: string;
  java: JavaEnvironment;
  /** Windows 节点不返回该字段；不据此声称节点没有 Docker 能力 */
  docker?: DockerEnvironment;
  /** 仅 Windows x86_64 的新节点返回；旧节点、旧插件或连接不可用时省略，不据此判定未安装 */
  steamcmd?: SteamcmdEnvironment;
  starKeyConfigured: boolean;
  /**
   * 凭据文件不可访问或读取异常时的固定说明；出现时「是否配置」是未知而不是未配置，
   * 不影响 Java/Docker 页面和公开通道安装。
   */
  starKeyError?: string;
  /** 近期操作：含进行中与最近终态，供页面重开后找回原任务 */
  operations: EnvironmentOperation[];
}

export interface JavaCatalogMatch {
  available: boolean;
  /** 资产文件名，不含下载地址 */
  archive?: string;
}

export interface JavaInstallTarget {
  provider: string;
  major: number;
  channel: string;
}

export interface JavaInstallInput {
  requestId: string;
  target: JavaInstallTarget;
}

export interface DockerImageInstallInput {
  requestId: string;
  imageId: string;
  /**
   * 显式更新：经 Engine 已配置源重新拉取同一标签并核验。
   * 普通安装与本地核验省略该字段；同一镜像目录 ID 的安装与更新互斥。
   */
  update?: boolean;
}

/** 只卸载节点受管的指定 JDK；不卸载系统 Java，也不改实例绑定 */
export interface JavaUninstallInput {
  requestId: string;
  environmentId: string;
}

/**
 * 只移除项目镜像的当前标签。expectedImageId 是确认弹窗打开时核实的完整镜像 ID；
 * 节点发现与本地当前标签不一致时拒绝，不用迟到的快照替换确认目标。
 */
export interface DockerImageRemoveInput {
  requestId: string;
  imageId: string;
  expectedImageId: string;
}

export interface SteamcmdInstallInput {
  requestId: string;
}

export interface StarDownloadKeyStatus {
  configured: boolean;
}

export function nodeEnvironmentsPath(nodeId: string): string {
  return `${nodePath(nodeId)}/environments`;
}

/** 单项可用性查询；预设不是可用性承诺，必须逐项查询后再安装 */
export function nodeJavaCatalogPath(nodeId: string, target: JavaInstallTarget): string {
  const query = new URLSearchParams({
    provider: target.provider,
    major: String(target.major),
    channel: target.channel,
  });
  return `${nodeEnvironmentsPath(nodeId)}/java/catalog?${query.toString()}`;
}

export function nodeJavaInstallPath(nodeId: string): string {
  return `${nodeEnvironmentsPath(nodeId)}/java/install`;
}

export function nodeJavaUninstallPath(nodeId: string): string {
  return `${nodeEnvironmentsPath(nodeId)}/java/uninstall`;
}

export function nodeDockerInstallPath(nodeId: string): string {
  return `${nodeEnvironmentsPath(nodeId)}/docker/install`;
}

export function nodeDockerRemovePath(nodeId: string): string {
  return `${nodeEnvironmentsPath(nodeId)}/docker/remove`;
}

export function nodeSteamcmdInstallPath(nodeId: string): string {
  return `${nodeEnvironmentsPath(nodeId)}/steamcmd/install`;
}

export const environmentsApi = {
  /** 只读快照：不含凭据；未就绪时给出分项状态与原因。signal 用于离开/换节点时取消本次读取 */
  get: (nodeId: string, signal?: AbortSignal) =>
    requestJson<NodeEnvironments>(nodeEnvironmentsPath(nodeId), {
      timeoutMs: ENVIRONMENT_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /** 查询所选发行项在当前节点是否真的有匹配资产 */
  javaCatalog: (nodeId: string, target: JavaInstallTarget, signal?: AbortSignal) =>
    requestJson<JavaCatalogMatch>(nodeJavaCatalogPath(nodeId, target), {
      timeoutMs: ENVIRONMENT_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /** 202 只代表已受理；按原操作编号或环境页 operations 对账 */
  installJava: (nodeId: string, input: JavaInstallInput) =>
    requestJson<EnvironmentOperation>(nodeJavaInstallPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 卸载节点受管的指定 JDK；不卸载系统 Java，也不改实例配置 */
  uninstallJava: (nodeId: string, input: JavaUninstallInput) =>
    requestJson<EnvironmentOperation>(nodeJavaUninstallPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),

  /**
   * 安装、核验或显式更新项目镜像（update: true 时重新拉取同标签）。
   * 不安装 Docker Engine、不停止/启动/重建容器、不清理旧镜像。
   */
  installDockerImage: (nodeId: string, input: DockerImageInstallInput) =>
    requestJson<EnvironmentOperation>(nodeDockerInstallPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 只移除项目镜像的当前标签；不删其他标签、容器、卷或游戏数据 */
  removeDockerImage: (nodeId: string, input: DockerImageRemoveInput) =>
    requestJson<EnvironmentOperation>(nodeDockerRemovePath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),

  /**
   * 由目标节点下载、校验并发布受管 SteamCMD。只提交幂等请求号，
   * 不接收目录或下载地址；202 只代表受理，结果按原操作编号从环境快照核对。
   */
  installSteamcmd: (nodeId: string, input: SteamcmdInstallInput) =>
    requestJson<EnvironmentOperation>(nodeSteamcmdInstallPath(nodeId), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),
};

export const starDownloadKeyApi = {
  /** 只返回是否配置；从不回读 Key 本身 */
  status: () =>
    requestJson<StarDownloadKeyStatus>(STAR_DOWNLOAD_KEY_PATH, {
      timeoutMs: ENVIRONMENT_READ_TIMEOUT_MS,
    }),

  /** 保存或替换：不在线校验，也不把「已配置」当成专用通道已验证 */
  save: (key: string) =>
    requestJson<StarDownloadKeyStatus>(STAR_DOWNLOAD_KEY_PATH, {
      method: 'PUT',
      body: JSON.stringify({ key }),
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 清除后只影响尚未取得凭据的新下载 */
  clear: () =>
    requestJson<void>(STAR_DOWNLOAD_KEY_PATH, {
      method: 'DELETE',
      timeoutMs: ENVIRONMENT_SUBMIT_TIMEOUT_MS,
    }),
};
