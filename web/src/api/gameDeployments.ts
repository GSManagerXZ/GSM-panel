/**
 * 游戏部署（Steam、Minecraft Java 与 Minecraft Bedrock）接口封装。
 * 契约以 `api/openapi.json` 为准：浏览器只提交用户选择，
 * 不直连节点、不持有节点令牌，也不把 202 受理当成安装完成。
 */
import { requestJson } from './http';
import { instancePath } from './instances';
import {
  GAME_DEPLOYMENTS_BASE,
  MINECRAFT_BEDROCK_DEPLOYMENT_PATH,
  MINECRAFT_BEDROCK_TYPE_ID,
  MINECRAFT_DEPLOYMENT_PATH,
  minecraftBedrockCatalogPath,
  minecraftBedrockEnvironmentPath,
  minecraftCatalogPath,
  minecraftEnvironmentPath,
  minecraftOperationPath,
} from './minecraftPaths';

export const GAME_DEPLOYMENTS_PATH = GAME_DEPLOYMENTS_BASE;
export const GAME_DEPLOYMENT_OPERATIONS_PATH = '/api/v1/game-deployment-operations';
export const DEPLOYMENT_READ_TIMEOUT_MS = 30_000;
export const DEPLOYMENT_SUBMIT_TIMEOUT_MS = 60_000;
/** 公开分支查询可能需拉起 SteamCMD 容器，与后端 90 秒任务预算对齐 */
export const BRANCH_LOOKUP_TIMEOUT_MS = 95_000;
/** 面板级清单状态：纯面板数据，不经过节点 */
export const CATALOG_STATUS_TIMEOUT_MS = 30_000;
/**
 * 面板级清单更新：后端从固定官方地址限时限量下载并校验后替换。
 * 本地等待放宽到三分钟；超时按「结果不确定」处理，只回读状态，重发需手动操作。
 */
export const CATALOG_UPDATE_TIMEOUT_MS = 180_000;

export {
  MINECRAFT_BEDROCK_DEPLOYMENT_PATH,
  MINECRAFT_BEDROCK_TYPE_ID,
  MINECRAFT_DEPLOYMENT_PATH,
  minecraftBedrockCatalogPath,
  minecraftBedrockEnvironmentPath,
  minecraftCatalogPath,
  minecraftEnvironmentPath,
  minecraftOperationPath,
};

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
   * 该游戏在当前节点可用的默认启动命令，部署弹窗的编辑框以它为初始值。
   * 新后端始终返回非空值：真实游戏预设，或缺少预设时生成的命令行回退。
   * 兼容旧后端时可能为空：空值表示没有可用默认命令，必须由用户填写，不能假定后端会自动补齐。
   */
  startCommand: string;
  /**
   * 仅当 startCommand 是后端生成的命令行回退时为 true，不是游戏启动预设。
   * 缺省或 false 表示正常预设，或旧后端未提供该标记；不据此推断后端支持省略命令。
   */
  usesCommandLineFallback?: boolean;
  /**
   * 默认启动命令的来源、运行约束和未实测说明（例如缺少预设时只进入命令行）。
   * 可空字符串；页面原样展示，不据此声称已验证。
   */
  launchWarning: string;
}

export interface SteamBranchItem {
  name: string;
  buildId: string;
  description: string;
  timeUpdated?: number;
  licenseRequired: boolean;
}

export interface SteamBranchesResponse {
  nodeId: string;
  appId: string;
  supported: boolean;
  available: boolean;
  /** 降级手填时为 manual */
  fallback?: string;
  /** 如 unsupportedNode / unsupportedDockerHelper / anonymousAppInfoDenied */
  reason?: string;
  publicBuildId?: string;
  branches: SteamBranchItem[];
  cached: boolean;
}

export interface SteamBranchesQuery {
  marketGameId?: string;
  appId?: string;
  refresh?: boolean;
  /** 仅 Linux 原生模式显式传递；Docker、Windows 与旧调用省略 */
  runtime?: 'native';
}

export interface SteamDeploymentCatalog {
  nodeId: string;
  platform: string;
  architecture: string;
  /** 与实例创建共用的宿主目录起点：Linux 为授权根宿主路径，Windows 为管理员配置的宿主路径 */
  basePath: string;
  ready: boolean;
  probeRequired: boolean;
  /** 该环境已选定的运行方式；等待确认原生回落时省略 */
  runtime?: 'docker' | 'native' | string;
  /** Linux 缺少 Docker 游戏环境，确认自行补齐运行库后可传 runtime=native 复查 */
  nativeConfirmationRequired?: boolean;
  /** 不阻挡下一步的环境提醒，未识别代码与原因原样展示 */
  warnings?: SteamCatalogBlocker[];
  /**
   * 本次读取所依据的面板级清单摘要（ready=true 时返回）。
   * 部署草稿按打开时读到的摘要随请求回送，清单变化后由后端以 409 拒绝旧草稿。
   * 旧后端不返回时前端不提交该字段，由后端按当前清单处理。
   */
  catalogSha256?: string;
  /**
   * Windows 当前有效目录。缺省表示旧插件未提供或未核实；空串表示预检明确报告未配置。
   * 不读取节点名册的旧字段来补值。
   */
  steamcmdDirectory?: string;
  /**
   * 当前节点自更新策略。缺省是旧插件未知，不能当作关闭；false 是明确保留的值。
   * Linux 不支持时可能同时带 steamcmdSelfUpdateUnsupported 阻塞项。
   */
  disableSteamcmdSelfUpdate?: boolean;
  /** 目标节点插件及运行环境是否支持指定 Steam 分支部署与维护 */
  supportsBetaBranch?: boolean;
  branchUnavailableReason?: string;
  /** 目标节点插件及运行环境是否支持自动查询游戏公开分支列表 */
  supportsBranchLookup?: boolean;
  /**
   * 目标节点插件是否支持在 Steam 更新/校验前移出当前游戏旧清单。
   * 旧节点可能缺省或返回非布尔值；仅严格 true 才允许勾选并提交。
   */
  supportsDeleteAppManifest?: boolean;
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
  /** 仅 Linux 显式原生部署传递；省略沿用既有方式 */
  runtime?: 'native';
  requestId: string;
  nodeId: string;
  marketGameId: string;
  name: string;
  /**
   * 目录：文件视图下为 `/` 开头的授权根内路径，宿主视图下为节点宿主绝对路径。
   * 省略 directoryView 时仍按宿主路径解释，兼容旧调用。
   */
  directory?: string;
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
   * 部署完成后实例的启动命令。省略、空串或纯空白时由后端使用目标节点的默认命令
   * （真实游戏预设或命令行回退）；非空值作为用户改写后的命令提交。
   * 面板按空白和单双引号拆分程序与参数，不隐式经过 Shell；只影响最终实例，
   * SteamCMD 下载参数不受它影响。
   */
  startCommand?: string;
  /** 可选 Steam 公开分支名称；省略使用默认分支并兼容旧节点 */
  branch?: string;
  /**
   * 草稿所依据的面板级清单摘要；正常 UI 随请求原样回送。
   * 后端发现当前清单已变化时返回 409，页面须重新读取清单并重新选择。
   */
  catalogSha256?: string;
  /** 部署前显式二选一；省略为创建实例，template 只返回模板结果 */
  destination?: 'instance' | 'template';
}

export type DeploySteamGameInput = SteamDeploymentInput;

export interface SteamProbeInput {
  /** 仅 Linux 显式原生探测传递；Windows 与 Docker 省略 */
  runtime?: 'native';
  requestId: string;
  nodeId: string;
}

export type SteamMaintenanceAction = 'update' | 'validate' | 'reinstall';

export interface SteamMaintenanceInput {
  requestId: string;
  action: SteamMaintenanceAction;
  confirmReinstall?: boolean;
  steamAccountId?: string;
  /** 可选目标 Steam 分支；省略保持当前分支，显式 public 可切回默认分支 */
  branch?: string;
  /**
   * 仅 update / validate 且用户本次明确勾选、当前实例绑定节点严格支持时发送 true；
   * 默认省略，不向重装等其它动作发送。
   */
  deleteAppManifest?: boolean;
}

export type MaintainSteamGameInput = SteamMaintenanceInput;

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
  templateId?: string;
  destination?: 'instance' | 'template';
  accountId?: string;
  challenge?: SteamChallenge;
  error?: string;
  progress?: SteamProgress;
  /**
   * 原操作仍在途、节点传输实测无响应时为 true；终态或待核查时省略。
   * 不能据此改变业务阶段或推断操作失败。
   */
  nodeUnresponsive?: boolean;
}

/**
 * 部署操作公共回执：Steam 与 Minecraft 共用同一组字段。
 * 页面按它展示阶段、任务号、可信字节进度与成功后的实例；
 * `serverPropertiesPreserved` 只在节点复用目录里已有的 server.properties 时出现。
 */
export interface DeployOperationView {
  operationId: string;
  nodeId: string;
  phase: string;
  action?: string;
  taskId?: string;
  instanceId?: string;
  templateId?: string;
  destination?: 'instance' | 'template';
  error?: string;
  progress?: SteamProgress;
  serverPropertiesPreserved?: true;
  /**
   * 共享 Minecraft/Bedrock 部署回执沿用同一连接提示：仅在途且节点无响应时为 true，
   * 终态或待核查时省略；不改变 phase 或原操作编号。
   */
  nodeUnresponsive?: boolean;
}

export type MinecraftCore = 'vanilla' | 'paper' | 'fabric' | 'forge';

/** 实例运行方式：原生、原生 PTY、Docker；Minecraft 新部署固定受管 JDK 为 pty、项目镜像为 docker */
export type MinecraftInstanceMode = 'native' | 'pty' | 'docker';

/** 节点阻塞项：code 是后端稳定码，message 是后端给出的原因；都原样展示 */
export interface MinecraftBlocker {
  code: string;
  message: string;
}

/**
 * 已装运行环境：受管 JDK（节点环境管理的 UUID）或官方 Java 多 JDK 镜像。
 * 只有后端核实过的条目才会返回；javaMajors 是该项可直接运行的 Java 主版本。
 * 前端只按当前版本所需 javaMajor 精确筛选，不猜别的主版本能否运行。
 */
export interface MinecraftManagedJdkRuntime {
  kind: 'managedJdk';
  environmentId: string;
  /** 完整版本；节点未返回时省略 */
  version?: string;
  /** 发行方标识；节点未返回时省略 */
  provider?: string;
  javaMajors: number[];
  /** 该 JDK 可用于 Minecraft 新部署的实例方式；新服务端只报 pty，未声明 pty 时不可部署 */
  modes: MinecraftInstanceMode[];
}

export interface MinecraftImageRuntime {
  kind: 'image';
  /** 项目镜像目录 ID，例如 minecraft-java */
  engineId: string;
  /** 已核验的完整镜像 ID，提交时原样回送以便绑定同一构建 */
  expectedImageId: string;
  /** 完整镜像引用，例如 docker.io/xiaozhu674/game_container:minecraft-java-latest */
  reference: string;
  javaMajors: number[];
  modes: MinecraftInstanceMode[];
}

export type MinecraftRuntime = MinecraftManagedJdkRuntime | MinecraftImageRuntime;

/**
 * Minecraft 部署环境：平台、阻塞项、已装运行环境与 MSL 署名都由目标节点经面板返回。
 * ready 表示节点前置满足且至少有一个已装可用环境；blockers 可能同时说明另一分支不可用。
 */
export interface MinecraftEnvironment {
  nodeId: string;
  /** 'linux' | 'windows'；未返回时为空串 */
  platform: string;
  architecture: string;
  ready: boolean;
  blockers: MinecraftBlocker[];
  attribution: string;
  home: string;
  /** 节点已装、可用的运行环境；为空表示没有可提交的环境 */
  runtimes: MinecraftRuntime[];
}

/**
 * 版本清单：不带 minecraftVersion 时只给 versions；
 * 带 minecraftVersion 时给出解析后的版本、构建与所需 Java 主版本（可能不提供）。
 */
export interface MinecraftCatalog {
  nodeId: string;
  core: string;
  source: 'msl' | 'mojang' | 'papermc' | 'forge' | string;
  versions: string[];
  minecraftVersion?: string;
  resolvedBuild?: string;
  javaMajor?: number;
  attribution: string;
  home: string;
}

/** 服务端选项：提交时五个字段必须齐全，空目录首次启动按它写 server.properties */
export interface MinecraftServerOptions {
  port: number;
  onlineMode: boolean;
  maxPlayers: number;
  motd: string;
  levelName: string;
}

/** 提交时显式绑定的运行环境：受管 JDK UUID 或已核验的官方 Java 多 JDK 镜像 */
export type MinecraftRuntimeSelection =
  | { kind: 'managedJdk'; environmentId: string }
  | { kind: 'image'; engineId: string; expectedImageId: string };

/**
 * 实例运行参数：面板决定程序、参数、镜像与主数据挂载，这里只装用户可选的运行参数。
 * startCommand 省略表示由部署结果生成推荐命令；正常停止命令不进入请求，由后端固定为
 * Minecraft stop 并回车（受管 JDK 为 pty，项目镜像为 docker）。
 * config 只含 recordLogs/managedStdin/limits/cpuCores（原生、PTY）或
 * ports/mounts/env/limits/cpuCores/networkMode（Docker）等可选字段。
 */
export interface MinecraftInstanceInput {
  mode: MinecraftInstanceMode;
  startCommand?: string;
  config?: Record<string, unknown>;
}

export interface MinecraftDeploymentInput {
  requestId: string;
  nodeId: string;
  instanceName: string;
  core: MinecraftCore;
  minecraftVersion: string;
  /** 可选覆盖；原版不传，Paper 最多 9 位数字，Fabric/Forge 最多 32 个版本字符 */
  build?: string;
  directory?: string;
  /** Linux 授权根内路径显式提交 file 与代次；高级宿主绝对路径省略两个字段 */
  directoryView?: 'file';
  directoryGeneration?: string;
  /** 用户显式同意 Minecraft EULA 后才会提交 */
  acceptEula: true;
  /** MiB 整数，128..262144，minMb <= maxMb */
  memory: { minMb: number; maxMb: number };
  server: MinecraftServerOptions;
  /** 本次部署显式绑定的运行环境；不再接受任意 Java 可执行文件路径 */
  runtime: MinecraftRuntimeSelection;
  instance: MinecraftInstanceInput;
  destination?: 'instance' | 'template';
}

export type MinecraftOperation = DeployOperationView;

/** Bedrock 节点阻塞项：code 为稳定码，message 为后端给出的原因，均原样展示 */
export type MinecraftBedrockBlocker = MinecraftBlocker;

export type MinecraftBedrockMode = 'pty' | 'docker';
export type MinecraftBedrockImageCatalogId = 'minecraft-bedrock' | 'steam-games';

/** 当前节点已核验的基岩版兼容镜像；imageId 是完整镜像 ID（SHA-256），不是目录项 ID */
export interface MinecraftBedrockDockerImage {
  id: MinecraftBedrockImageCatalogId;
  name: string;
  reference: string;
  imageId: string;
}

export interface MinecraftBedrockEnvironment {
  nodeId: string;
  /** 实际操作系统；未能核实时为空串 */
  platform: string;
  architecture: string;
  /** 共用部署前置满足且至少一种 runner 可选时为 true */
  ready: boolean;
  blockers: MinecraftBedrockBlocker[];
  /** 节点已核实的运行方式；旧面板省略该字段，不得据此声称支持 PTY */
  modes?: MinecraftBedrockMode[];
  /** 当前节点已核实的可用镜像；旧面板省略该字段 */
  dockerImages?: MinecraftBedrockDockerImage[];
  /** 无可用 Docker 方式或镜像时节点给出的处理建议 */
  dockerReason?: string;
}

/** 官方当前稳定版；platform 带 `-x86_64`，与环境接口的 platform 不同 */
export interface MinecraftBedrockCatalog {
  nodeId: string;
  edition: 'bedrock';
  serverVersion: string;
  channel: 'stable';
  platform: 'windows-x86_64' | 'linux-x86_64' | string;
  source: 'mojang';
  eulaUrl: string;
  note: string;
}

export type MinecraftBedrockGamemode = 'survival' | 'creative' | 'adventure';
export type MinecraftBedrockDifficulty = 'peaceful' | 'easy' | 'normal' | 'hard';
export type MinecraftBedrockTransport = 'nethernet' | 'raknet';

export interface MinecraftBedrockSettings {
  serverName: string;
  levelName: string;
  gamemode: MinecraftBedrockGamemode;
  difficulty: MinecraftBedrockDifficulty;
  maxPlayers: number;
  serverPort: number;
  serverPortV6: number;
  transport: MinecraftBedrockTransport;
  onlineMode: boolean;
  allowCheats: boolean;
  allowList: boolean;
  enableLanVisibility: boolean;
}

/** Bedrock 首次部署：同 Java 一样返回 MinecraftOperation，断线后按原编号只读查询 */
export interface MinecraftBedrockDeploymentInput {
  requestId: string;
  nodeId: string;
  instanceName: string;
  /** 节点上新建或为空的独立目录；宿主绝对路径，或授权根内路径 */
  directory?: string;
  /** 仅授权根内路径携带 file 与当前授权代次；宿主路径省略两项 */
  directoryView?: 'file';
  directoryGeneration?: string;
  /** 同一节点最近读取的官方当前稳定版 */
  serverVersion: string;
  /** UI 只在用户明确勾选 EULA 后提交 true */
  acceptEula: true;
  settings: MinecraftBedrockSettings;
  /** 实例类型；新前端始终显式提交，Docker 还需同时绑定目录项 ID 与完整镜像 ID */
  mode?: MinecraftBedrockMode;
  /** 仅 Docker：环境检查返回的镜像目录 ID（不是镜像 SHA） */
  imageId?: MinecraftBedrockImageCatalogId;
  /** 仅 Docker：环境检查返回的完整镜像 ID，提交时原样回送以便绑定同一构建 */
  expectedImageId?: string;
  destination?: 'instance' | 'template';
}

export function steamCatalogPath(nodeId: string, options: { runtime?: 'native' } = {}): string {
  const query = `nodeId=${encodeURIComponent(nodeId)}`;
  return options.runtime === 'native'
    ? `${GAME_DEPLOYMENTS_PATH}/steam/catalog?${query}&runtime=native`
    : `${GAME_DEPLOYMENTS_PATH}/steam/catalog?${query}`;
}

/**
 * 面板级 Steam 部署清单状态：所有节点共用同一份，不选节点、不等待 Agent。
 * `source` 为 builtin（面板内置离线清单）或 local（本地已更新清单）；
 * `onlineAllowed=false` 时按 onlineBlockedReason 说明原因，页面不得提交更新。
 */
export interface SteamCatalogStatus {
  sha256: string;
  gameCount: number;
  source: 'builtin' | 'local' | string;
  onlineAllowed: boolean;
  onlineBlockedReason?: string;
  warning?: string;
}

/** 手动更新请求：携带页面读到的当前摘要，旧摘要不能覆盖新清单 */
export interface SteamCatalogUpdateInput {
  expectedSha256: string;
}

export function steamCatalogStatusPath(): string {
  return `${GAME_DEPLOYMENTS_PATH}/steam/catalog/status`;
}

export function steamCatalogUpdatePath(): string {
  return `${GAME_DEPLOYMENTS_PATH}/steam/catalog/update`;
}

export function steamBranchesPath(nodeId: string, params: SteamBranchesQuery = {}): string {
  const query = new URLSearchParams();
  query.set('nodeId', nodeId);
  if ((params.marketGameId ?? '').trim() !== '') {
    query.set('marketGameId', params.marketGameId!.trim());
  }
  if ((params.appId ?? '').trim() !== '') {
    query.set('appId', params.appId!.trim());
  }
  if (params.refresh === true) {
    query.set('refresh', 'true');
  }
  if (params.runtime === 'native') {
    query.set('runtime', 'native');
  }
  return `${GAME_DEPLOYMENTS_PATH}/steam/branches?${query.toString()}`;
}

export function getSteamBranches(
  nodeId: string,
  params: SteamBranchesQuery = {},
  signal?: AbortSignal,
): Promise<SteamBranchesResponse> {
  return requestJson<SteamBranchesResponse>(steamBranchesPath(nodeId, params), {
    timeoutMs: BRANCH_LOOKUP_TIMEOUT_MS,
    signal,
  });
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
  catalog: (nodeId: string, options: { runtime?: 'native' } = {}) =>
    requestJson<SteamDeploymentCatalog>(steamCatalogPath(nodeId, options), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** 面板级清单状态：不需要节点；页面只在打开与手动刷新时读取，不轮询 */
  catalogStatus: (signal?: AbortSignal) =>
    requestJson<SteamCatalogStatus>(steamCatalogStatusPath(), {
      timeoutMs: CATALOG_STATUS_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /**
   * 手动更新面板级清单：200 返回更新后的状态（摘要未变表示已是最新）；
   * 409 表示清单已变化或有并发更新，须重新读取状态；失败时后端保留原清单。
   * 结果不确定时页面只回读状态，重发需手动操作。
   */
  updateCatalog: (input: SteamCatalogUpdateInput) =>
    requestJson<SteamCatalogStatus>(steamCatalogUpdatePath(), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: CATALOG_UPDATE_TIMEOUT_MS,
    }),

  /** 查询节点上指定游戏的 Steam 公开分支；不支持时后端返回 200 降级视图 */
  branches: (nodeId: string, params: SteamBranchesQuery = {}, signal?: AbortSignal) =>
    getSteamBranches(nodeId, params, signal),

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

  /** 选定节点后读取 Minecraft 部署环境；ready=false 时按 blockers 说明原因，不猜本机状态 */
  minecraftEnvironment: (nodeId: string) =>
    requestJson<MinecraftEnvironment>(minecraftEnvironmentPath(nodeId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** 版本/构建清单；signal 用于在换节点、换核心或换版本时丢弃迟到查询 */
  minecraftCatalog: (query: {
    nodeId: string;
    core?: string;
    minecraftVersion?: string;
    build?: string;
  }, signal?: AbortSignal) =>
    requestJson<MinecraftCatalog>(minecraftCatalogPath(query), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /** Minecraft 首次部署：202 只代表受理；requestId 幂等，重试必须沿用同一输入 */
  createMinecraft: (input: MinecraftDeploymentInput) =>
    requestJson<MinecraftOperation>(MINECRAFT_DEPLOYMENT_PATH, {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),

  /** 原操作查询：不重发任务，不把读取失败当成操作失败 */
  minecraftOperation: (operationId: string) =>
    requestJson<MinecraftOperation>(minecraftOperationPath(operationId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    }),

  /** Bedrock 目标节点环境：仅选该类型且选定节点时读取 */
  minecraftBedrockEnvironment: (nodeId: string, signal?: AbortSignal) =>
    requestJson<MinecraftBedrockEnvironment>(minecraftBedrockEnvironmentPath(nodeId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /** Bedrock 官方当前稳定版；换节点或重检环境时丢弃迟到响应 */
  minecraftBedrockCatalog: (nodeId: string, signal?: AbortSignal) =>
    requestJson<MinecraftBedrockCatalog>(minecraftBedrockCatalogPath(nodeId), {
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }),

  /** Bedrock 首次部署：202 只代表受理；断线按原操作编号复用 minecraftOperation 查询 */
  createMinecraftBedrock: (input: MinecraftBedrockDeploymentInput) =>
    requestJson<MinecraftOperation>(MINECRAFT_BEDROCK_DEPLOYMENT_PATH, {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: DEPLOYMENT_SUBMIT_TIMEOUT_MS,
    }),
};
