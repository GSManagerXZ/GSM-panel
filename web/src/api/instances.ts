/**
 * 实例列表、创建与目录预览的接口封装。
 * 面板后端保存实例定义、授权与调度；运行事实来自节点。浏览器只提交用户选择，
 * 不自行选择 Agent 动作，也不把受理回执当成创建成功。
 */
import { requestJson, type RequestOptions } from './http';
import { INSTANCES_PATH, instanceListPath, withQuery } from './instanceListPath';
import type { GamePresetSummary } from './gamePresets';

export { INSTANCES_PATH, instanceListPath };

export const INSTANCE_OPERATIONS_PATH = '/api/v1/instance-operations';
/** 克隆协作取消挂在实际业务段下，与 instance-operations 查询路径不同源 */
export const INSTANCE_OPERATIONS_CANCEL_PATH = '/api/v1/instances/operations';
export const INSTANCE_DELETE_BATCH_PREVIEW_PATH = '/api/v1/instances/delete-batch/preview';
export const INSTANCE_DELETE_BATCH_PATH = '/api/v1/instances/delete-batch';
export const DEFAULT_INSTANCE_PAGE_SIZE = 20;
export const INSTANCE_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

/**
 * 列表的状态筛选值；每个实例恰好属于其中一个，与响应 summary 的口径一致：
 * 面板维护状态不是 normal 的按该状态归类（节点离线优先），normal 的再按进程状态归类。
 */
export type InstanceStatusFilter =
  | 'running'
  | 'stopped'
  | 'transitioning'
  | 'unknown'
  | 'creating'
  | 'deleting'
  | 'nodeOffline'
  | 'deploying'
  | 'deploymentFailed';

export interface InstanceListQuery {
  page?: number;
  pageSize?: number;
  query?: string;
  /** 状态筛选；省略或空串不筛选 */
  status?: InstanceStatusFilter | '';
  /** 按稳定节点编号精确筛选，不按名称；省略或空串不筛选 */
  nodeId?: string;
}

/** 筛选下拉用的节点选项：来自调用者可访问的实例，不受本次搜索和筛选影响 */
export interface InstanceListNode {
  id: string;
  name: string;
}

export interface InstanceListSummary {
  total: number;
  running: number;
  stopped: number;
  other: number;
}

/** 面板保存的实例方式；未知值原样展示，不猜语义 */
export type InstanceMode = 'native' | 'pty' | 'docker';

/**
 * 面板维护状态：由节点连接事实与持久创建/删除/部署操作回执投影得出，GET 列表与详情必有。
 * 节点离线优先于创建/删除/部署；`state` 仍是节点进程的运行事实，离线时不改写成已停止。
 * deploying 指 Steam 更新/校验/重装进行中；deploymentFailed 保留最近一次部署失败原因，等待人工处理。
 */
export type InstanceStatus =
  | 'normal'
  | 'creating'
  | 'deleting'
  | 'nodeOffline'
  | 'deploying'
  | 'deploymentFailed';

/** 资源限额按 Agent 的 camelCase 形状提交；内存是十进制字节字符串 */
export interface InstanceLimits {
  cpuMillicores?: number;
  memoryBytes?: string;
  taskLimit?: number;
}

export interface InstancePort {
  /** 手动宿主端口；autoHostPort=true 时省略，由面板按端口池分配 */
  hostPort?: number;
  containerPort: number;
  hostIp?: string;
  protocol?: 'tcp' | 'udp';
  /** 由面板从节点端口池自动分配宿主端口；提交时必须省略 hostPort */
  autoHostPort?: boolean;
}

/** 面板台账里该实例的一个端口归属；变量形如 {gsm_port25565_tcp}（含花括号） */
export interface InstancePortAssignment {
  port: number;
  protocols: string[];
  variables?: string[];
  purpose?: string;
  /** 同一变量编号的 TCP/UDP 没能共用同号端口 */
  split?: boolean;
}

/** 实例连接地址；host 由面板保存的对外显示地址或节点接入地址解析得出 */
export interface InstanceConnection {
  port: number;
  protocols: string[];
  host?: string;
  /** 后端判定应使用浏览器当前访问面板的主机名（节点地址是回环地址） */
  panelHost?: boolean;
  purpose?: string;
  split?: boolean;
}

/** 编辑时显式释放或更换某个已归属端口；不能同时释放和换号 */
export interface PortChange {
  port: number;
  release?: boolean;
  /** 空串表示清空用途；不传表示不修改 */
  purpose?: string;
  /** 换到的新端口，必须仍在节点端口池内 */
  replacementPort?: number;
}

export interface InstanceMount {
  /** 手填宿主绝对路径，或显式引用实例工作目录 */
  source?: string;
  useWorkDir?: boolean;
  /** 容器内的绝对路径 */
  target: string;
  readOnly?: boolean;
}

/** Docker 网络类型；缺省等价 bridge，host 使用宿主网络且不允许端口映射 */
export type DockerNetworkMode = 'bridge' | 'host';

/** process.native 的配置；mode 为 native 或 pty */
export interface NativeInstanceConfig {
  mode: 'native' | 'pty';
  startCommand: string;
  cwd?: string;
  recordLogs?: boolean;
  limits?: InstanceLimits;
  cols?: number;
  rows?: number;
  stopOnStdinEof?: boolean;
  /** 普通进程的受管 stdin（定时任务发送命令用），下次启动生效；旧节点不返回该字段时原样保留 */
  managedStdin?: boolean;
  /**
   * 绑定的宿主机 CPU 核心序号，例如 [0, 2, 4]；仅下次启动生效。
   * 只用于 native（PTY 不适用）；空数组表示解除绑定，省略表示不设置。
   */
  cpuCores?: number[];
  /**
   * 节点已安装 JDK 的 UUID（仅原生与 PTY）：省略时编辑保留原绑定，
   * 显式 null 清除绑定。Docker 配置不接受该字段。
   */
  environmentId?: string | null;
}

/** process.docker 的配置；宿主与容器路径是两套命名空间 */
export interface DockerInstanceConfig {
  mode: 'docker';
  image: string;
  startCommand?: string;
  ports: InstancePort[];
  mounts: InstanceMount[];
  limits?: InstanceLimits;
  env?: Record<string, string>;
  workingDir?: string;
  /** 同原生：绑定的 CPU 核心序号数组；空数组表示解除绑定 */
  cpuCores?: number[];
  /** 网络类型；省略等价 bridge。节点声明 networkMode 能力时才可切换与提交 */
  networkMode?: DockerNetworkMode;
}

export type InstanceConfig = NativeInstanceConfig | DockerInstanceConfig;

/** 该节点实例能力中与界面字段有关的部分；缺省或 false 时不显示对应字段 */
export interface InstanceFeatures {
  limits: boolean;
  udp: boolean;
  env: boolean;
  workingDir: boolean;
  /** PTY 或 Docker 正常停止输入；创建/编辑表单单独处理 */
  stopInput?: boolean;
  /** 普通进程记录日志开关 */
  recordLogs?: boolean;
  /** 普通进程受管 stdin；只有后端明确报出 true 时才显示开关，PTY/Docker 不显示 */
  managedStdin?: boolean;
  /** 该方式是否支持绑定 CPU 核心；运行时动态能力，旧 Runner 可能不声明 */
  cpuCores?: boolean;
  /** Docker 是否支持 networkMode；未声明时只读展示，不提供切换也不提交该字段 */
  networkMode?: boolean;
}

export interface InstanceSummary {
  /** 面板实例 ID；前端只当不透明字符串 */
  id: string;
  nodeId: string;
  nodeName?: string;
  /** 提供方插件 ID，例如 process.native；列表不据此猜能力 */
  provider?: string;
  external?: boolean;
  name: string;
  mode: InstanceMode | string;
  /**
   * 面板维护状态，按契约必有四项之一。读取端仍容忍旧载荷：缺失即按正常，缺 `status`
   * 而 `deleting` 为真时按删除中兼容；不从运行 `state` 推断离线。
   */
  status: InstanceStatus;
  /** 运行事实字符串；未识别值原样展示 */
  state: string;
  runId?: string;
  runMode?: string;
  /** 面板配置版本；编辑时用于并发校验 */
  version?: number;
  revision?: number | string;
  /** 最后观测时间；节点离线或实例失联时用它标识，不把未知当已停止 */
  observedAt?: string;
  expiresAt?: string;
  autoDelete?: boolean;
  deleteAfterDays?: number;
  memberIds?: number[];
  workDir?: string;
  terminal?: boolean;
  resources?: boolean;
  deleting?: boolean;
  /** 按当前已核实 runMode/代次与运行状态；未核实为 false */
  gracefulStop?: boolean;
  forceStop?: boolean;
  /** 已到期但尚未确认停机；列表显示「到期，待停机」 */
  expiryPending?: boolean;
  /** 最近一次实例操作；详情页用于续查原操作 */
  operationId?: string;
  operationStatus?: string;
  /**
   * 仅管理员视图返回：实例删除已中断且面板核实为可续跑的候选。
   * 缺省或 false 不开放继续清理；真实能否续跑仍需删除预览按节点再次核对。
   */
  canResumeDeletion?: boolean;
  /** Panel 元数据里的游戏预设；缺省表示通用（未选择预设） */
  gamePresetId?: string;
  minecraftSaveEdition?: 'java' | 'bedrock';
  /** 当前绑定的备份类型；目录备份只在非 Minecraft 实例出现 */
  backupKind?: 'directories' | 'minecraft';
  /** 当前预设是否声明了配置文件；缺省时兼容旧版「已绑定即有入口」 */
  hasGameConfigFiles?: boolean;
  /** 解绑或更换预设后仍有历史目录备份时保留入口 */
  hasDirectoryBackups?: boolean;
  /** 预设摘要；归档或被删定义的实例仍可能返回，界面不据此猜可编辑性 */
  gamePreset?: GamePresetSummary;
  /**
   * 市场游戏稳定 ID（首期 steam:<清单键>）；只用于展示、标签与外观。
   * 从 Steam 模板派生的存量实例也会继承该展示标识，不能据此判断 Steam 部署绑定或维护资格；
   * 手动创建或旧实例省略，不按名称/路径推断。
   */
  marketGameId?: string;
  /** 市场清单显示名；只用于展示与标签，不参与能力判断 */
  marketGameName?: string;
  /** 市场清单封面图地址；由后端按当前生效清单解析，普通用户与管理员均可见 */
  marketGameImageUrl?: string;
  /** 本次部署绑定的节点 Steam 账号；切换节点当前账号不改写它 */
  steamAccountId?: string;
  /** 实例当前核实的 Steam 分支；仅超级管理可见，缺省表示默认主线（public） */
  steamBranch?: string;
  /**
   * 是否绑定可直接维护的 Steam 部署；仅带市场标识的管理员视图返回。
   * 新后端明确 true/false（模板派生的存量实例为 false）；缺省表示旧后端，按原市场标识兼容。
   * 只控制维护入口与实例绑定说明，不影响市场外观、名称与图标的展示。
   */
  steamMaintenanceAvailable?: boolean;
  /** 最近一次部署/维护失败原因；仅超级管理可读取 */
  deploymentError?: string;
  /** 仅超级管理且实例已绑定时返回；普通用户的读取不携带模板信息 */
  instanceTemplate?: InstanceTemplateBinding;
}

export interface InstanceTemplateBinding {
  id: string;
  nodeId: string;
  name: string;
  version: number;
}

export interface InstanceRun {
  runId: string;
  mode?: InstanceMode | string;
  startedAt?: string;
  cols?: number;
  rows?: number;
}

/**
 * 「模组与插件」按实例游戏预设匹配的加载器，不要求原部署记录。
 * 插件类（前七种）写入 plugins/，模组类（后三种）写入 mods/。
 */
export type MinecraftModCore =
  | 'paper'
  | 'spigot'
  | 'bukkit'
  | 'purpur'
  | 'folia'
  | 'leaves'
  | 'pufferfish'
  | 'fabric'
  | 'forge'
  | 'neoforge';

/** 管理员读取的实例详情；普通用户按后端裁剪 */
export interface InstanceDetail extends InstanceSummary {
  /** 按实例游戏预设匹配的加载器；仅用于显示维护入口，安装资格仍由节点预检核实。 */
  minecraftCore?: MinecraftModCore;
  /**
   * 该实例已登记的真实 Steam AppID（可选）：公开分支查询优先用它，
   * 不依赖当前部署清单里 marketGameId 到 AppID 的映射；旧后端不返回时回退 marketGameId。
   */
  steamAppId?: string;
  version: number;
  workDir: string;
  createDirectory?: boolean;
  config?: InstanceConfig;
  stopInput?: string | null;
  memberIds?: number[];
  run?: InstanceRun;
  terminal?: boolean;
  resources?: boolean;
  capabilities?: InstanceCapabilities;
  /** 已保存的端口归属生成的连接地址；普通用户也能读到，停机或节点离线时仍可能返回 */
  connections?: InstanceConnection[];
  /** 管理员可见的端口归属清单（含变量与用途），用于编辑时保留、释放或换号 */
  portAssignments?: InstancePortAssignment[];
  /**
   * 节点已安装并启用磁盘统计/配额时返回；禁用、未安装或旧节点省略。
   * locked 是后端核实的写入/启动限制，前端不得自行用 usedBytes 与配额比较代替。
   */
  storage?: InstanceStorageState;
}

export type InstanceStorageScanStatus = 'pending' | 'scanning' | 'current' | 'stale' | 'failed';
export type InstanceStorageSyncStatus = 'pending' | 'synced' | 'unavailable';
export type InstanceStorageStopStatus = 'pending' | 'stopping' | 'stopped' | 'failed' | 'unknown';

/** 面板转发的实例磁盘统计与配额状态；usedBytes 缺失表示尚未取得可信样本。 */
export interface InstanceStorageState {
  quotaMb: number | null;
  /** uint64 十进制字符串；未知时省略，不能补 0 */
  usedBytes?: string;
  scanStatus: InstanceStorageScanStatus;
  sampledAt?: string;
  /** 超额或账本暂不可用时由节点/面板置为 true */
  locked: boolean;
  /** 锁定原因，原样展示 */
  reason?: string;
  stopStatus?: InstanceStorageStopStatus;
  stopOperationId?: string;
  /** 后端核实当前是否允许设置配额 */
  canSetQuota: boolean;
  syncStatus: InstanceStorageSyncStatus;
}

/** 详情里的能力表；缺省视为不展示对应管理字段 */
export interface InstanceCapabilities {
  terminal?: boolean;
  resources?: boolean;
  env?: boolean;
  ports?: boolean;
  workingDir?: boolean;
  limits?: boolean;
  stopInput?: boolean;
  /** 普通进程受管 stdin：只在 native 普通进程且后端明确给出时显示开关 */
  managedStdin?: boolean;
}

export interface InstanceList {
  instances: InstanceSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  query?: string;
  status?: InstanceStatusFilter;
  nodeId?: string;
  nodes: InstanceListNode[];
  summary: InstanceListSummary;
}

/** 某方式的字段能力；来自节点的 instancewire.Caps.byMode */
export interface InstanceModeCaps {
  terminal?: boolean;
  resources?: boolean;
  limits?: boolean;
  udp?: boolean;
  env?: boolean;
  workingDir?: boolean;
  gracefulStop?: boolean;
  forceStop?: boolean;
  stopInput?: boolean;
  stopOnStdinEof?: boolean;
  /** 普通进程受管 stdin（native 模式） */
  managedStdin?: boolean;
  /** 该方式是否支持绑定 CPU 核心（native、docker 由运行时按宿主能力声明） */
  cpuCores?: boolean;
  /** Docker 是否支持 networkMode 字段（bridge/host） */
  networkMode?: boolean;
}

/**
 * 节点实例选项：GET 与 PUT 返回同一形状（扁平 instancewire.Caps）。
 * modes 是节点真实支持的方式；不按 OS 名称猜。
 */
export interface InstanceNodeOptions {
  nodeId?: string;
  nodeName?: string;
  /**
   * 旧客户端兼容字段：始终是宿主路径起点。
   * Linux 为已核实的宿主授权根（无法核实时为空串）；Windows 为管理员配置的宿主目录起点。
   */
  basePath: string;
  /**
   * 旧客户端兼容字段：始终是宿主建议目录。
   * Linux 为宿主授权根下的唯一子目录；不能当作 `/` 文件视图建议。
   */
  suggestedPath: string;
  /**
   * Linux 授权根对应的真实宿主路径；仅核实成功时返回。
   * 只用于旧实例路径呈现和高级宿主路径说明，不是访问白名单。
   */
  hostBasePath?: string;
  /**
   * Linux 当前文件授权代次；根内路径输入和目录预览都必须随请求原样提交。
   * 切换节点、换根或撤销授权后不得沿用旧值。
   */
  directoryGeneration?: string;
  /** Linux 文件视图建议目录（`/` + requestId）；核实成功时才返回 */
  suggestedFilePath?: string;
  /** 与本次目录建议绑定；创建请求沿用同一个值 */
  requestId?: string;
  /**
   * 节点文件执行器是否支持目录克隆（file.manager >= 0.2.4 且 cloneVersion >= 1）。
   * 缺省或 false 时克隆入口必须给出升级提示并禁用提交。
   */
  directoryClone?: boolean;
  modes: string[];
  directoryPreview: boolean;
  /** 是否支持创建绑定目录（无法创建时仍可手填已有宿主目录） */
  directoryBinding: boolean;
  limits: string[];
  udp: boolean;
  env: boolean;
  workingDir: boolean;
  gracefulStop: boolean;
  forceStop: boolean;
  stopOnStdinEof: boolean;
  images: string[];
  /** 节点给出的不可用/限制原因，原样展示 */
  reasons: string[];
  /** 节点操作系统，用于路径校验；不用于猜能力 */
  os: string;
  /** 文件视图根；Linux 为 `/`，目录预览从这里开始，不等同于宿主根 */
  fileRoot: string;
  byMode: Partial<Record<InstanceMode, InstanceModeCaps>>;
  /** 节点已安装并启用磁盘统计/配额能力；旧节点缺省视为不支持 */
  storageUsageSupported?: boolean;
  /** 可设置磁盘配额的运行方式；缺省或空表示不开放配额输入 */
  storageQuotaModes?: InstanceMode[];
}

/** 远端目录预览（只读，管理员）；只列目录 */
export interface InstanceDirectoryEntry {
  name: string;
  path: string;
}

export interface InstanceDirectoryPage {
  path: string;
  /** 无父级时为空串 */
  parent?: string;
  entries: InstanceDirectoryEntry[];
  /** 无续页时为空串 */
  nextCursor?: string;
  /** 目录视图的授权代次；选择后随创建请求回送 */
  generation?: string;
}

export interface InstanceAssignment {
  /** users.id，int64；前端按安全整数校验后提交 */
  memberIds: number[];
  /** RFC 3339 UTC；null 表示不限期（创建接口要求显式给出） */
  expiresAt: string | null;
  autoDelete: boolean;
  /** 0 表示未启用自动删除或使用默认 7 天；创建接口要求显式给出 */
  deleteAfterDays: number;
}

/** 创建请求：requestId 由向导一次生成，重试沿用同一个值 */
export interface CreateInstancePayload {
  requestId: string;
  nodeId: string;
  name: string;
  mode: InstanceMode;
  workDir: string;
  createDirectory: boolean;
  /** 目录来自文件视图时显式标注；手填宿主路径时省略 */
  directoryView?: 'file' | 'host';
  /** 预览返回的授权代次；与 file 视图一起提交 */
  directoryGeneration?: string;
  config: InstanceConfig;
  assignment: InstanceAssignment;
  /** PTY 或 Docker 的可选停止命令；原文和转换后的输入均不超过 4096 字节 */
  stopInput?: string;
  /** 可选游戏预设；只是 Panel 元数据，不进入节点 config、不改变运行方式 */
  gamePresetId?: string;
  /** 正整数 MB；留空（不限制）时省略 */
  storageQuotaMb?: number;
}

/** 操作步骤；status 含 pending/running/completed/failed/needsReview/leftUnchanged */
export interface InstanceOperationStep {
  action: string;
  target?: string;
  status: string;
  message?: string;
  requestId?: string;
  taskId?: string;
}

/** 模板维护更新预览在异步操作终态给出的确认结果（只有 update 预览携带）。 */
export interface TemplatePreviewView {
  confirmation: string;
  expiresAt: string;
  templateName: string;
  workDir: string;
  instanceCount?: number;
  removesManagedBackups?: boolean;
}

/**
 * 创建、克隆与其它异步操作的视图。
 * POST 返回 202 受理；只以本视图的终态为准，不把 202 当成功。
 */
export interface InstanceOperationView {
  id: string;
  instanceId?: string;
  /** 模板类操作可信成功后的模板编号；无该编号不显示模板成功 */
  templateId?: string;
  /** 更新模板维护影响预览：仅 completed 的预览操作携带，其余状态不能据此授权覆盖 */
  templatePreview?: TemplatePreviewView;
  action?: string;
  /** pending | running | needsReview | completed | failed */
  status: string;
  message?: string;
  createdAt?: string;
  updatedAt?: string;
  steps?: InstanceOperationStep[];
  /** 仅克隆操作处于可协作取消的目录复制阶段且已取得节点任务编号时为 true */
  canCancel?: boolean;
  /** 克隆操作创建的新面板实例编号；克隆受理即分配，完成前也可用于跳转 */
  clonedInstanceId?: string;
}

/** 浏览器本地等待上限：能力读取与操作查询都可能跨节点 RPC */
export const INSTANCE_READ_TIMEOUT_MS = 30_000;
export const INSTANCE_CREATE_TIMEOUT_MS = 60_000;

export function instancePath(instanceId: string): string {
  return `${INSTANCES_PATH}/${encodeURIComponent(instanceId)}`;
}

export function instanceOperationPath(operationId: string): string {
  return `${INSTANCE_OPERATIONS_PATH}/${encodeURIComponent(operationId)}`;
}

export function instanceOperationCancelPath(operationId: string): string {
  return `${INSTANCE_OPERATIONS_CANCEL_PATH}/${encodeURIComponent(operationId)}/cancel`;
}

export function instanceClonePath(instanceId: string): string {
  return `${instancePath(instanceId)}/clone`;
}

/** 跨节点克隆前的连通性预检：目标节点主动连接源节点的文件传输端点 */
export function instanceCloneConnectivityPath(instanceId: string): string {
  return `${instancePath(instanceId)}/clone/connectivity`;
}

export function instanceDeleteBatchPreviewPath(): string {
  return INSTANCE_DELETE_BATCH_PREVIEW_PATH;
}

export function instanceDeleteBatchPath(requestId: string): string {
  return `${INSTANCE_DELETE_BATCH_PATH}/${encodeURIComponent(requestId)}`;
}

/**
 * 克隆请求：requestId 即原操作编号，同一载荷幂等返回原回执。
 * nodeId、mode、config、assignment、gamePresetId、stopInput 与创建实例同义；
 * 克隆目标必须是目标节点上的全新工作目录（createDirectory 只能省略或 true）。
 * excludeMinecraftSaves 省略即 true；显式 false 才完整复制源目录顶层 .gsm-mc-saves。
 */
export interface CloneInstanceInput {
  requestId: string;
  nodeId: string;
  name: string;
  mode: InstanceMode;
  workDir: string;
  /** 省略或 true：克隆只创建全新目录，不复用已有目录 */
  createDirectory?: true;
  /** 目标目录视角，省略为 host；file 视图必须配对 directoryGeneration */
  directoryView?: 'file' | 'host';
  /** file 视图时必填的授权代次，须与目标节点当前代次一致 */
  directoryGeneration?: string;
  config: InstanceConfig;
  assignment: InstanceAssignment;
  /** 可选游戏预设，仅面板元数据 */
  gamePresetId?: string;
  /** PTY 或 Docker 的可选停止命令，与创建接口同规则 */
  stopInput?: string;
  excludeMinecraftSaves?: boolean;
}

/** 跨节点克隆连通性预检的成功回执；失败由标准面板错误返回 */
export interface CloneConnectivityResult {
  reachable: boolean;
  sourceNodeId: string;
  targetNodeId: string;
}

/** 批量删除单条路径核对：remove=false 表示保留并给出依据 */
export interface DeleteBatchPreviewPath {
  path: string;
  remove: boolean;
  reason?: string;
}

/** 批量删除预览的逐项范围与阻塞原因；blocked=true 时 reason 必有 */
export interface DeleteBatchPreviewItem {
  instanceId: string;
  name: string;
  nodeId: string;
  nodeName: string;
  mode: string;
  state: string;
  /** 删除前是否需要先停止原运行 */
  willStopFirst: boolean;
  /** 本次模式的数据范围说明 */
  dataScope: string;
  paths: DeleteBatchPreviewPath[];
  blocked: boolean;
  reason?: string;
}

/**
 * 批量删除预览：token 仅在 canConfirm=true 时非空；
 * notBefore 是服务端最早确认时刻，前端仍叠加本地 3 秒冷静期。
 */
export interface DeleteBatchPreview {
  token: string;
  thorough: boolean;
  canConfirm: boolean;
  notBefore: string;
  expiresAt: string;
  readyCount: number;
  blockedCount: number;
  items: DeleteBatchPreviewItem[];
}

export interface DeleteBatchPreviewInput {
  /** 面板实例 UUID，1 到 50 个互不重复 */
  instanceIds: string[];
  /** 是否彻底删除；必填，语义与单项删除一致 */
  thorough: boolean;
}

export interface DeleteBatchInput {
  /** 客户端生成的原批次 UUID；同号幂等返回原批次，不重新派发 */
  requestId: string;
  /** 预览签发的短时确认令牌，仅可使用一次 */
  token: string;
}

export interface DeleteBatchItem {
  instanceId: string;
  name: string;
  /** 该实例的标准删除操作编号，可按原编号查询 */
  operationId?: string;
  /** pending | running | completed | failed | needsReview */
  status: string;
  message?: string;
}

export interface DeleteBatchView {
  /** 原批次请求 UUID */
  id: string;
  thorough: boolean;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  items: DeleteBatchItem[];
}

export function instanceOptionsPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/instance-options`;
}

export function instanceDirectoriesPath(nodeId: string): string {
  return `/api/v1/nodes/${encodeURIComponent(nodeId)}/instance-directories`;
}

export const instancesApi = {
  list: (params: InstanceListQuery = {}, options: RequestOptions = {}) =>
    requestJson<InstanceList>(instanceListPath(params), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...options,
    }),

  get: (instanceId: string, options: RequestOptions = {}) =>
    requestJson<InstanceDetail>(instancePath(instanceId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...options,
    }),

  /** 202 只代表操作已受理；必须轮询 instanceOperation 直到可信终态 */
  create: (payload: CreateInstancePayload) =>
    requestJson<InstanceOperationView>(INSTANCES_PATH, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /**
   * 克隆已停止的实例：同源提交，202 只代表受理；
   * 回执不明时按 requestId 原编号查询，绝不重发克隆。
   */
  cloneInstance: (instanceId: string, payload: CloneInstanceInput) =>
    requestJson<InstanceOperationView>(instanceClonePath(instanceId), {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /**
   * 跨节点克隆前的连通性预检：由目标节点主动连接源节点的实际文件传输端点并核对身份。
   * 失败按标准面板错误返回；同节点不调用。
   */
  checkCloneConnectivity: (instanceId: string, nodeId: string) =>
    requestJson<CloneConnectivityResult>(instanceCloneConnectivityPath(instanceId), {
      method: 'POST',
      body: JSON.stringify({ nodeId }),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 协作取消克隆的目录复制；仅 canCancel === true 时可用，受理后仍按原编号查询终态 */
  cancelInstanceOperation: (operationId: string) =>
    requestJson<InstanceOperationView>(instanceOperationCancelPath(operationId), {
      method: 'POST',
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 批量删除预览：token 仅全部就绪时签发；存在阻塞项时 canConfirm=false */
  previewInstanceDeletionBatch: (input: DeleteBatchPreviewInput) =>
    requestJson<DeleteBatchPreview>(instanceDeleteBatchPreviewPath(), {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 批量删除确认：202 只代表受理，按原 requestId 轮询批次回执 */
  deleteInstanceBatch: (input: DeleteBatchInput) =>
    requestJson<DeleteBatchView>(INSTANCE_DELETE_BATCH_PATH, {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: INSTANCE_CREATE_TIMEOUT_MS,
    }),

  /** 按原批次编号只读查询；断线或回执丢失后用它核对，不重发 */
  getInstanceDeleteBatch: (requestId: string) =>
    requestJson<DeleteBatchView>(instanceDeleteBatchPath(requestId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  /** 按原操作编号只读查询；可选 signal 仅作用于本次请求，便于轮询逐次超时或取消。 */
  operation: (operationId: string, options?: { signal?: AbortSignal }) =>
    requestJson<InstanceOperationView>(instanceOperationPath(operationId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }),

  options: (nodeId: string) =>
    requestJson<InstanceNodeOptions>(instanceOptionsPath(nodeId), {
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  saveBasePath: (nodeId: string, basePath: string) =>
    requestJson<InstanceNodeOptions>(instanceOptionsPath(nodeId), {
      method: 'PUT',
      body: JSON.stringify({ basePath }),
      timeoutMs: INSTANCE_READ_TIMEOUT_MS,
    }),

  directories: (nodeId: string, path: string, cursor?: string) =>
    requestJson<InstanceDirectoryPage>(
      withQuery(instanceDirectoriesPath(nodeId), { path, cursor }),
      { timeoutMs: INSTANCE_READ_TIMEOUT_MS },
    ),
};
