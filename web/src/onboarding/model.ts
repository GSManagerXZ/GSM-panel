/**
 * 首次部署初始向导与概览「初始配置」卡片纯逻辑：
 * - 基于真实节点名册、节点插件清单（installed / candidates / capabilities）、
 *   节点环境快照（Java JDK / Linux Docker 镜像）与 Steam 部署预检，推导节点能力、
 *   后续引导是否可继续推进、应引导安装的运行环境以及初始配置整体完成度；
 * - 零 React / DOM 依赖，便于使用 `node --test` 直接做全分支回归验证。
 */
import type {
  NodeEnvironments,
  ProjectDockerImage,
} from '../api/environments';
import type {
  SteamDeploymentCatalog,
} from '../api/gameDeployments';
import type {
  InstalledPlugin,
  NodePluginInventory,
  NodeRecord,
  PluginCandidate,
} from '../api/nodes';

export const PLUGIN_STEAM_DEPLOYMENT = 'steam.deployment';
export const PLUGIN_MINECRAFT_DEPLOYMENT = 'minecraft.deployment';
export const PLUGIN_JAVA_RUNTIME = 'java.runtime';
export const PLUGIN_PROCESS_DOCKER = 'process.docker';
export const PLUGIN_PROCESS_NATIVE = 'process.native';
export const PLUGIN_NETWORK_EGRESS = 'network.egress';
export const PLUGIN_FILE_MANAGER = 'file.manager';
export const PLUGIN_NODE_MONITOR = 'node.monitor';

export const ONBOARDING_PROMPTED_STORAGE_KEY = 'gsm:onboarding-auto-prompted:v1';

export type WizardStepId = 'welcome' | 'node' | 'environment' | 'deploy' | 'done';

export const WIZARD_STEPS: readonly {
  id: WizardStepId;
  index: number;
  title: string;
  shortTitle: string;
  description: string;
}[] = [
  {
    id: 'welcome',
    index: 0,
    title: '欢迎使用',
    shortTitle: '欢迎',
    description: '了解 GSManager 4.0 与开服流程',
  },
  {
    id: 'node',
    index: 1,
    title: '接入节点与插件检测',
    shortTitle: '节点与插件',
    description: '添加节点并识别已安装插件能力',
  },
  {
    id: 'environment',
    index: 2,
    title: '安装运行环境',
    shortTitle: '运行环境',
    description: '按选装插件准备 JDK、镜像或 SteamCMD',
  },
  {
    id: 'deploy',
    index: 3,
    title: '选择部署的游戏',
    shortTitle: '部署游戏',
    description: '挑选游戏并创建你的首个实例',
  },
  {
    id: 'done',
    index: 4,
    title: '完成配置',
    shortTitle: '完成',
    description: '开始管理游戏服务器',
  },
] as const;

export function wizardStepIndex(step: WizardStepId): number {
  const found = WIZARD_STEPS.find((item) => item.id === step);
  return found === undefined ? 0 : found.index;
}

/**
 * 解析控制台或外部传入的步骤参数：
 * 支持步骤名称（'welcome' | 'node' | 'environment' | 'deploy' | 'done'）
 * 以及 1~5（面向人类阅读的 1 基序号，也兼容 0 回落到 welcome）。
 */
export function parseWizardStep(input: WizardStepId | number | undefined): WizardStepId {
  if (input === undefined) {
    return 'welcome';
  }
  if (typeof input === 'string') {
    const normalized = input.trim().toLowerCase();
    const matched = WIZARD_STEPS.find((item) => item.id === normalized);
    return matched === undefined ? 'welcome' : matched.id;
  }
  if (!Number.isFinite(input)) {
    return 'welcome';
  }
  const rounded = Math.floor(input);
  if (rounded <= 1) {
    return 'welcome';
  }
  if (rounded === 2) {
    return 'node';
  }
  if (rounded === 3) {
    return 'environment';
  }
  if (rounded === 4) {
    return 'deploy';
  }
  return 'done';
}

/* ------------------------------ 本地存储标记 ------------------------------ */

export interface OnboardingStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function hasAutoPrompted(storage: OnboardingStorageLike | null): boolean {
  if (storage === null) {
    return false;
  }
  try {
    return storage.getItem(ONBOARDING_PROMPTED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markAutoPrompted(storage: OnboardingStorageLike | null): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(ONBOARDING_PROMPTED_STORAGE_KEY, '1');
  } catch {
    // 隐私模式或存储受限时忽略写入失败
  }
}

export function clearAutoPrompted(storage: OnboardingStorageLike | null): void {
  if (storage === null) {
    return;
  }
  try {
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(ONBOARDING_PROMPTED_STORAGE_KEY);
    } else {
      storage.setItem(ONBOARDING_PROMPTED_STORAGE_KEY, '0');
    }
  } catch {
    // 忽略受限存储异常
  }
}

/**
 * 是否在登录后自动弹出初始向导：
 * - 仅超级管理；
 * - 必须已成功读到节点与实例初始快照（接口报错或加载中绝不误弹）；
 * - 当前尚未完成初始配置（例如首次部署后 0 节点或尚未部署首个实例）；
 * - 当前浏览器尚未自动弹出过（关闭后不再每次刷新反复打扰，但概览页「初始配置」卡片持续保留）。
 */
export function shouldAutoOpenOnboarding(input: {
  isAdmin: boolean;
  dataReady: boolean;
  setupComplete: boolean;
  storage: OnboardingStorageLike | null;
}): boolean {
  if (!input.isAdmin || !input.dataReady || input.setupComplete) {
    return false;
  }
  return !hasAutoPrompted(input.storage);
}

/* ------------------------------ 插件能力识别 ------------------------------ */

export type PluginCategory = 'deployment' | 'environment' | 'runtime';

export interface KnownPluginMeta {
  pluginId: string;
  label: string;
  category: PluginCategory;
  summary: string;
  /** 是否仅适用于 Linux 平台 */
  linuxOnly?: boolean;
}

export const KNOWN_PLUGINS: readonly KnownPluginMeta[] = [
  {
    pluginId: PLUGIN_STEAM_DEPLOYMENT,
    label: 'Steam 游戏部署',
    category: 'deployment',
    summary: '一键部署幻兽帕鲁、CS2、泰拉瑞亚等 Steam 服务端',
  },
  {
    pluginId: PLUGIN_MINECRAFT_DEPLOYMENT,
    label: 'Minecraft Java 部署',
    category: 'deployment',
    summary: '自动下载原版、Paper、Fabric、Forge 服务端并创建实例',
  },
  {
    pluginId: PLUGIN_JAVA_RUNTIME,
    label: 'Java 运行环境',
    category: 'environment',
    summary: '在面板中直接安装、切换与管理节点受管 JDK',
  },
  {
    pluginId: PLUGIN_PROCESS_DOCKER,
    label: 'Docker 容器运行',
    category: 'environment',
    summary: '管理 Linux Docker 项目镜像并以容器方式运行游戏',
    linuxOnly: true,
  },
  {
    pluginId: PLUGIN_NETWORK_EGRESS,
    label: '受管网络出口',
    category: 'environment',
    summary: '为 Java 下载与 Minecraft 核心拉取提供受管联网能力',
  },
  {
    pluginId: PLUGIN_PROCESS_NATIVE,
    label: '原生 / PTY 运行',
    category: 'runtime',
    summary: '直接运行本地进程与交互式伪终端游戏服务端',
  },
  {
    pluginId: PLUGIN_FILE_MANAGER,
    label: '文件管理',
    category: 'runtime',
    summary: '在线浏览、编辑游戏配置与上传下载文件',
  },
  {
    pluginId: PLUGIN_NODE_MONITOR,
    label: '节点资源监控',
    category: 'runtime',
    summary: '实时采集节点 CPU、内存、网络与磁盘 I/O',
  },
] as const;

export type PluginStatusKind =
  | 'ready'
  | 'disabled'
  | 'problem'
  | 'notReady'
  | 'candidate'
  | 'missing';

export interface PluginInspection {
  pluginId: string;
  label: string;
  category: PluginCategory;
  summary: string;
  status: PluginStatusKind;
  version?: string;
  detail: string;
  linuxOnly: boolean;
}

export function isLinuxPlatform(os: string | undefined): boolean {
  return /^linux/i.test((os ?? '').trim());
}

export function isWindowsPlatform(os: string | undefined): boolean {
  return /^win/i.test((os ?? '').trim());
}

function findInstalled(
  inventory: NodePluginInventory,
  pluginId: string,
): InstalledPlugin | undefined {
  return inventory.installed.find((item) => item.metadata.pluginId === pluginId);
}

function findCandidate(
  inventory: NodePluginInventory,
  pluginId: string,
): PluginCandidate | undefined {
  return inventory.candidates.find((item) => item.metadata.pluginId === pluginId);
}

function isPluginCapabilityReady(
  inventory: NodePluginInventory,
  installed: InstalledPlugin,
): boolean {
  const pluginId = installed.metadata.pluginId;
  if (inventory.capabilities.some((cap) => cap.pluginId === pluginId)) {
    return true;
  }
  // network.egress 是桥接插件，不一定向节点发布外部动作，按 workerGeneration 判定就绪
  if (pluginId === PLUGIN_NETWORK_EGRESS) {
    const gen = (installed.workerGeneration ?? '').trim();
    return gen !== '' && gen !== '0';
  }
  return false;
}

export function inspectSinglePlugin(
  inventory: NodePluginInventory,
  meta: KnownPluginMeta,
): PluginInspection {
  const installed = findInstalled(inventory, meta.pluginId);
  if (installed !== undefined) {
    const version = (installed.metadata.version ?? '').trim() || undefined;
    if (installed.uninstallPending) {
      return {
        ...meta,
        linuxOnly: meta.linuxOnly === true,
        status: 'problem',
        version,
        detail: '正处于待卸载挂起状态，请前往节点插件区核实。',
      };
    }
    if (installed.problem !== undefined) {
      return {
        ...meta,
        linuxOnly: meta.linuxOnly === true,
        status: 'problem',
        version,
        detail:
          installed.problem.message.trim() ||
          installed.problem.code ||
          '插件报告运行异常，请在节点管理中排查。',
      };
    }
    if (!installed.enabled) {
      return {
        ...meta,
        linuxOnly: meta.linuxOnly === true,
        status: 'disabled',
        version,
        detail: '已安装但未启用，可前往节点管理一键启用。',
      };
    }
    if (isPluginCapabilityReady(inventory, installed)) {
      return {
        ...meta,
        linuxOnly: meta.linuxOnly === true,
        status: 'ready',
        version,
        detail: '已安装并就绪。',
      };
    }
    return {
      ...meta,
      linuxOnly: meta.linuxOnly === true,
      status: 'notReady',
      version,
      detail: '已启用但尚未进入就绪能力表，可能正在启动或存在依赖未就绪。',
    };
  }

  const candidate = findCandidate(inventory, meta.pluginId);
  if (candidate !== undefined) {
    const version = (candidate.metadata.version ?? '').trim() || undefined;
    if (candidate.selectable && candidate.problem === undefined) {
      return {
        ...meta,
        linuxOnly: meta.linuxOnly === true,
        status: 'candidate',
        version,
        detail: '节点离线目录已有该插件包，可前往节点管理直接安装并启用。',
      };
    }
    return {
      ...meta,
      linuxOnly: meta.linuxOnly === true,
      status: 'problem',
      version,
      detail:
        candidate.problem?.message.trim() ||
        candidate.problem?.code ||
        '本地候选包暂不可安装，请检查目标平台与版本兼容性。',
    };
  }

  return {
    ...meta,
    linuxOnly: meta.linuxOnly === true,
    status: 'missing',
    detail: '尚未安装，可在「升级/安装插件」中安装对应插件包。',
  };
}

export interface DeploymentCapabilityReport {
  id: 'steam' | 'minecraft';
  label: string;
  pluginId: string;
  /** 所需主插件与配套依赖是否全部就绪 */
  ready: boolean;
  /** 主部署插件本身是否已安装（含禁用或异常，用于给出更精准指引） */
  installed: boolean;
  /** 无法启用该部署方式的具体原因 */
  blockers: string[];
  /** Minecraft 可用的运行路径 */
  paths?: {
    ptyJava: boolean;
    dockerJava: boolean;
  };
}

export interface MissingPluginActionItem {
  pluginId: string;
  label: string;
  status: PluginStatusKind;
  reason: string;
  /** 推荐操作：去节点管理启用/安装离线候选包，或去升级/安装插件下载安装 */
  recommendedRoute: 'nodes' | 'upgrade';
  recommendedActionLabel: string;
}

export interface NodePluginCapabilityReport {
  os: string;
  isLinux: boolean;
  isWindows: boolean;
  plugins: PluginInspection[];
  byId: Readonly<Record<string, PluginInspection>>;
  steam: DeploymentCapabilityReport;
  minecraft: DeploymentCapabilityReport;
  /** 是否至少有一种游戏部署能力完整就绪，可以继续进入「安装环境 → 选择游戏」 */
  canProceedToEnvironment: boolean;
  /** 无法继续时的主阻断摘要 */
  stopHeadline?: string;
  /** 无法继续时的分条说明 */
  stopReasons: string[];
  /** 需要用户安装、启用或修复的关键插件清单 */
  actionItems: MissingPluginActionItem[];
  /** 节点是否至少具备手动创建普通实例的基础能力（即使未装游戏部署插件） */
  hasBasicRunner: boolean;
}

function describePluginGap(inspection: PluginInspection): string {
  switch (inspection.status) {
    case 'disabled':
      return `${inspection.label}（${inspection.pluginId}）已安装但未启用`;
    case 'candidate':
      return `${inspection.label}（${inspection.pluginId}）尚未安装（节点离线目录已有候选包）`;
    case 'problem':
      return `${inspection.label}（${inspection.pluginId}）存在异常：${inspection.detail}`;
    case 'notReady':
      return `${inspection.label}（${inspection.pluginId}）已启用但尚未就绪`;
    default:
      return `未安装 ${inspection.label}（${inspection.pluginId}）`;
  }
}

function toActionItem(
  inspection: PluginInspection,
  reason?: string,
): MissingPluginActionItem {
  const useNodes =
    inspection.status === 'disabled' ||
    inspection.status === 'candidate' ||
    inspection.status === 'problem' ||
    inspection.status === 'notReady';
  return {
    pluginId: inspection.pluginId,
    label: inspection.label,
    status: inspection.status,
    reason: reason ?? describePluginGap(inspection),
    recommendedRoute: useNodes ? 'nodes' : 'upgrade',
    recommendedActionLabel:
      inspection.status === 'disabled'
        ? '前往节点管理启用'
        : inspection.status === 'candidate'
          ? '前往节点管理安装'
          : inspection.status === 'problem' || inspection.status === 'notReady'
            ? '前往节点管理排查'
            : '前往升级/安装插件',
  };
}

/**
 * 结合节点 OS 与真实插件清单，识别该节点的游戏部署与运行环境插件能力，
 * 并决定向导能否从第 2 步继续推进到第 3 步（安装环境）和第 4 步（选择游戏）。
 */
export function inspectNodePlugins(
  node: Pick<NodeRecord, 'os' | 'arch'>,
  inventory: NodePluginInventory,
): NodePluginCapabilityReport {
  const os = (node.os ?? '').trim();
  const isLinux = isLinuxPlatform(os);
  const isWindows = isWindowsPlatform(os);

  const visibleMetas = KNOWN_PLUGINS.filter((item) => !(item.linuxOnly && isWindows));
  const plugins = visibleMetas.map((meta) => inspectSinglePlugin(inventory, meta));
  const byId: Record<string, PluginInspection> = {};
  for (const meta of KNOWN_PLUGINS) {
    byId[meta.pluginId] = inspectSinglePlugin(inventory, meta);
  }

  const steamPlugin = byId[PLUGIN_STEAM_DEPLOYMENT];
  const mcPlugin = byId[PLUGIN_MINECRAFT_DEPLOYMENT];
  const javaPlugin = byId[PLUGIN_JAVA_RUNTIME];
  const dockerPlugin = byId[PLUGIN_PROCESS_DOCKER];
  const nativePlugin = byId[PLUGIN_PROCESS_NATIVE];
  const egressPlugin = byId[PLUGIN_NETWORK_EGRESS];

  // 1. Steam 游戏部署能力评估
  const steamBlockers: string[] = [];
  if (steamPlugin.status !== 'ready') {
    steamBlockers.push(describePluginGap(steamPlugin));
  }
  if (isLinux) {
    if (dockerPlugin.status !== 'ready') {
      steamBlockers.push(`Linux 节点部署 Steam 游戏需要 ${describePluginGap(dockerPlugin)}`);
    }
  } else if (isWindows) {
    if (nativePlugin.status !== 'ready') {
      steamBlockers.push(`Windows 节点部署 Steam 游戏需要 ${describePluginGap(nativePlugin)}`);
    }
  } else if (dockerPlugin.status !== 'ready' && nativePlugin.status !== 'ready') {
    steamBlockers.push('缺少进程运行插件（process.native 或 process.docker）');
  }
  const steam: DeploymentCapabilityReport = {
    id: 'steam',
    label: 'Steam 游戏部署',
    pluginId: PLUGIN_STEAM_DEPLOYMENT,
    ready: steamBlockers.length === 0,
    installed:
      steamPlugin.status === 'ready' ||
      steamPlugin.status === 'disabled' ||
      steamPlugin.status === 'problem' ||
      steamPlugin.status === 'notReady',
    blockers: steamBlockers,
  };

  // 2. Minecraft Java 部署能力评估
  const mcBlockers: string[] = [];
  if (mcPlugin.status !== 'ready') {
    mcBlockers.push(describePluginGap(mcPlugin));
  }
  if (egressPlugin.status !== 'ready') {
    mcBlockers.push(`Minecraft 核心与版本下载依赖 ${describePluginGap(egressPlugin)}`);
  }
  const ptyJavaPath = nativePlugin.status === 'ready' && javaPlugin.status === 'ready';
  const dockerJavaPath = isLinux && dockerPlugin.status === 'ready';
  if (!ptyJavaPath && !dockerJavaPath) {
    if (isLinux) {
      mcBlockers.push(
        '至少需要一组可用运行环境插件：「原生运行（process.native）+ Java 运行环境（java.runtime）」或「Docker 容器运行（process.docker）」',
      );
    } else {
      if (nativePlugin.status !== 'ready') {
        mcBlockers.push(`需要 ${describePluginGap(nativePlugin)}`);
      }
      if (javaPlugin.status !== 'ready') {
        mcBlockers.push(`需要 ${describePluginGap(javaPlugin)}`);
      }
    }
  }
  const minecraft: DeploymentCapabilityReport = {
    id: 'minecraft',
    label: 'Minecraft Java 部署',
    pluginId: PLUGIN_MINECRAFT_DEPLOYMENT,
    ready: mcBlockers.length === 0,
    installed:
      mcPlugin.status === 'ready' ||
      mcPlugin.status === 'disabled' ||
      mcPlugin.status === 'problem' ||
      mcPlugin.status === 'notReady',
    blockers: mcBlockers,
    paths: {
      ptyJava: ptyJavaPath,
      dockerJava: dockerJavaPath,
    },
  };

  const canProceedToEnvironment = steam.ready || minecraft.ready;
  const hasBasicRunner = nativePlugin.status === 'ready' || (isLinux && dockerPlugin.status === 'ready');

  const stopReasons: string[] = [];
  const actionItems: MissingPluginActionItem[] = [];
  const pushAction = (inspection: PluginInspection, reason?: string) => {
    if (actionItems.some((item) => item.pluginId === inspection.pluginId)) {
      return;
    }
    actionItems.push(toActionItem(inspection, reason));
  };

  let stopHeadline: string | undefined;
  if (!canProceedToEnvironment) {
    if (!steam.installed && !minecraft.installed) {
      stopHeadline = '当前节点未安装游戏部署插件，后续引导暂无法继续';
      stopReasons.push(
        '初始向导的「安装对应运行环境」和「选择部署游戏」需要至少安装一个游戏部署插件（Steam 游戏部署或 Minecraft Java 部署）。',
      );
      stopReasons.push(
        '请按您计划开服的游戏类型安装对应插件与配套依赖，完成后回到本步点击「重新检测插件能力」即可继续。',
      );
      pushAction(steamPlugin);
      pushAction(mcPlugin);
      if (javaPlugin.status !== 'ready') {
        pushAction(javaPlugin, '若计划部署 Minecraft Java（原生 PTY），还需安装并启用 Java 运行环境插件');
      }
      if (egressPlugin.status !== 'ready') {
        pushAction(egressPlugin, '在线下载 JDK 或 Minecraft 服务端需要启用受管网络出口插件');
      }
      if (isLinux && dockerPlugin.status !== 'ready') {
        pushAction(dockerPlugin, 'Linux 节点部署 Steam 游戏或 Docker 版 Minecraft 需要启用 Docker 容器运行插件');
      }
    } else {
      stopHeadline = '已检测到游戏部署插件，但插件未就绪或缺少配套依赖，暂无法继续';
      if (steam.installed && !steam.ready) {
        stopReasons.push(...steam.blockers.map((item) => `Steam 部署：${item}`));
        if (steamPlugin.status !== 'ready') {
          pushAction(steamPlugin);
        }
        if (isLinux && dockerPlugin.status !== 'ready') {
          pushAction(dockerPlugin);
        }
        if (isWindows && nativePlugin.status !== 'ready') {
          pushAction(nativePlugin);
        }
      }
      if (minecraft.installed && !minecraft.ready) {
        stopReasons.push(...minecraft.blockers.map((item) => `Minecraft 部署：${item}`));
        if (mcPlugin.status !== 'ready') {
          pushAction(mcPlugin);
        }
        if (egressPlugin.status !== 'ready') {
          pushAction(egressPlugin);
        }
        if (!ptyJavaPath && !dockerJavaPath) {
          if (javaPlugin.status !== 'ready') {
            pushAction(javaPlugin);
          }
          if (nativePlugin.status !== 'ready') {
            pushAction(nativePlugin);
          }
          if (isLinux && dockerPlugin.status !== 'ready') {
            pushAction(dockerPlugin);
          }
        }
      }
    }
  }

  return {
    os,
    isLinux,
    isWindows,
    plugins,
    byId,
    steam,
    minecraft,
    canProceedToEnvironment,
    ...(stopHeadline === undefined ? {} : { stopHeadline }),
    stopReasons,
    actionItems,
    hasBasicRunner,
  };
}

/* ------------------------------ 按插件推导可安装环境 ------------------------------ */

export type InstallableEnvironmentId =
  | 'java-jdk'
  | 'docker-steam-image'
  | 'docker-minecraft-image'
  | 'windows-steamcmd';

export type EnvironmentReadyState = 'ready' | 'needsInstall' | 'blocked' | 'loading';

export interface InstallableEnvironmentItem {
  id: InstallableEnvironmentId;
  title: string;
  sourcePluginId: string;
  sourcePluginLabel: string;
  /** 面向新人的用途说明 */
  purpose: string;
  /** 针对当前已装游戏部署插件的推荐度 */
  recommendedFor: string[];
  state: EnvironmentReadyState;
  statusLabel: string;
  statusDetail: string;
  /** Docker 镜像条目关联的目录 ID */
  dockerImageId?: 'steam-games' | 'minecraft-java';
  /** 是否需要在本机执行安装脚本而非网页直接安装（如 Docker Engine 未安装/无权限） */
  requiresHostSetup?: boolean;
}

export interface NodeEnvironmentPlan {
  items: InstallableEnvironmentItem[];
  readyCount: number;
  totalCount: number;
  hasAnyReady: boolean;
  allReady: boolean;
}

function findDockerImage(
  images: readonly ProjectDockerImage[] | undefined,
  imageId: string,
): ProjectDockerImage | undefined {
  return (images ?? []).find((item) => item.id === imageId);
}

function dockerEngineBlockedText(status: string | undefined, reason: string | undefined): string {
  const detail = (reason ?? '').trim();
  switch ((status ?? '').trim()) {
    case 'notDetected':
      return '当前 Linux 节点未检测到 Docker Engine，请在宿主机运行统一安装脚本（gsm-setup.sh）选择「更新运行环境 → Docker 运行环境」安装后再刷新。';
    case 'notRunning':
      return 'Docker 服务当前未运行，请先在宿主机启动 Docker 服务后刷新。';
    case 'permissionDenied':
      return 'Agent 当前无权访问 Docker，请在宿主机运行统一安装脚本授权 Docker 附加组后刷新。';
    case 'timeout':
      return 'Docker Engine 探测超时，请稍后刷新重试。';
    case 'unsupportedPlatform':
      return '当前节点平台不支持官方 Docker 项目镜像（仅支持 linux/amd64）。';
    default:
      return detail !== '' ? detail : 'Docker 环境暂未就绪，请检查节点配置后刷新。';
  }
}

/**
 * 第 3 步核心逻辑：完全根据用户在目标节点上选装的插件（及 OS）给出可安装 / 需准备的运行环境清单。
 * 不展示节点未选装插件对应的无关环境，也不猜测未探测的宿主状态。
 */
export function deriveInstallableEnvironments(input: {
  pluginReport: NodePluginCapabilityReport;
  nodeEnv?: NodeEnvironments;
  nodeEnvLoading?: boolean;
  steamCatalog?: SteamDeploymentCatalog;
  steamCatalogLoading?: boolean;
}): NodeEnvironmentPlan {
  const { pluginReport, nodeEnv, nodeEnvLoading, steamCatalog, steamCatalogLoading } = input;
  const items: InstallableEnvironmentItem[] = [];

  const javaPluginReady = pluginReport.byId[PLUGIN_JAVA_RUNTIME]?.status === 'ready';
  const dockerPluginReady =
    pluginReport.isLinux && pluginReport.byId[PLUGIN_PROCESS_DOCKER]?.status === 'ready';
  const steamReady = pluginReport.steam.ready;
  const mcReady = pluginReport.minecraft.ready;
  const egressReady = pluginReport.byId[PLUGIN_NETWORK_EGRESS]?.status === 'ready';

  // 1. Java 运行环境：用户安装了 java.runtime 插件时展示；镜像内置 JDK 只提示绑定，不提示在线安装
  if (javaPluginReady) {
    const recommendedFor: string[] = [];
    if (mcReady) {
      recommendedFor.push('Minecraft Java（原生 PTY 模式）');
    }
    if (recommendedFor.length === 0) {
      recommendedFor.push('Java 类游戏服务端');
    }
    const imageManaged = nodeEnv?.java.imageManaged === true;

    if (nodeEnv === undefined && nodeEnvLoading) {
      items.push({
        id: 'java-jdk',
        title: 'Java 运行环境（受管 JDK）',
        sourcePluginId: PLUGIN_JAVA_RUNTIME,
        sourcePluginLabel: 'java.runtime',
        purpose: '读取节点可用的 JDK；系统 Java 保持不变。',
        recommendedFor,
        state: 'loading',
        statusLabel: '正在读取',
        statusDetail: '正在查询节点可用的 JDK 清单…',
      });
    } else if (nodeEnv !== undefined) {
      const readyJdks = nodeEnv.java.installations.filter((item) => item.state === 'ready');
      const javaReady = nodeEnv.java.status.trim() === 'ready';
      const versions = readyJdks
        .map((item) => (item.major !== undefined ? `JDK ${item.major}` : item.version ?? 'JDK'))
        .slice(0, 3)
        .join('、');
      if (imageManaged) {
        const purpose = '使用镜像内置 JDK，可在实例的「运行环境」中按主版本绑定；无需在线下载。';
        if (readyJdks.length > 0 && javaReady) {
          items.push({
            id: 'java-jdk',
            title: 'Java 运行环境（镜像内置 JDK）',
            sourcePluginId: PLUGIN_JAVA_RUNTIME,
            sourcePluginLabel: 'java.runtime',
            purpose,
            recommendedFor,
            state: 'ready',
            statusLabel: `镜像内置 ${readyJdks.length} 套`,
            statusDetail: `当前可用：${versions}；可在实例的「运行环境」中按主版本绑定。`,
          });
        } else if (!javaReady) {
          items.push({
            id: 'java-jdk',
            title: 'Java 运行环境（镜像内置 JDK）',
            sourcePluginId: PLUGIN_JAVA_RUNTIME,
            sourcePluginLabel: 'java.runtime',
            purpose,
            recommendedFor,
            state: 'blocked',
            statusLabel: '暂不可用',
            statusDetail:
              (nodeEnv.java.reason ?? '').trim() || '镜像内置 JDK 当前不可用，请检查节点状态后刷新。',
          });
        } else {
          items.push({
            id: 'java-jdk',
            title: 'Java 运行环境（镜像内置 JDK）',
            sourcePluginId: PLUGIN_JAVA_RUNTIME,
            sourcePluginLabel: 'java.runtime',
            purpose,
            recommendedFor,
            state: 'blocked',
            statusLabel: '镜像未提供可用 JDK',
            statusDetail: '当前镜像没有可绑定的内置 JDK；需要时请更换提供内置 JDK 的镜像后重新检测。',
          });
        }
      } else if (readyJdks.length > 0 && javaReady) {
        items.push({
          id: 'java-jdk',
          title: 'Java 运行环境（受管 JDK）',
          sourcePluginId: PLUGIN_JAVA_RUNTIME,
          sourcePluginLabel: 'java.runtime',
          purpose: '在线安装节点受管 JDK（推荐 21 或 17）；系统 Java 保持不变。',
          recommendedFor,
          state: 'ready',
          statusLabel: `已安装 ${readyJdks.length} 套`,
          statusDetail: `当前已就绪：${versions}；仍可按需补充安装其他主版本。`,
        });
      } else if (!javaReady) {
        items.push({
          id: 'java-jdk',
          title: 'Java 运行环境（受管 JDK）',
          sourcePluginId: PLUGIN_JAVA_RUNTIME,
          sourcePluginLabel: 'java.runtime',
          purpose: '在线安装节点受管 JDK（推荐 21 或 17）；系统 Java 保持不变。',
          recommendedFor,
          state: 'blocked',
          statusLabel: '暂不可安装',
          statusDetail:
            (nodeEnv.java.reason ?? '').trim() ||
            (!egressReady
              ? '缺少受管网络出口插件（network.egress），请先在节点管理中启用后刷新。'
              : 'Java 运行环境插件暂未就绪，请检查节点插件状态。'),
        });
      } else {
        items.push({
          id: 'java-jdk',
          title: 'Java 运行环境（受管 JDK）',
          sourcePluginId: PLUGIN_JAVA_RUNTIME,
          sourcePluginLabel: 'java.runtime',
          purpose: '在线安装节点受管 JDK（推荐 21 或 17）；系统 Java 保持不变。',
          recommendedFor,
          state: 'needsInstall',
          statusLabel: '待安装',
          statusDetail:
            '尚未安装受管 JDK；推荐 JDK 21（适配 Minecraft 1.20.5+）。',
        });
      }
    } else {
      items.push({
        id: 'java-jdk',
        title: 'Java 运行环境（受管 JDK）',
        sourcePluginId: PLUGIN_JAVA_RUNTIME,
        sourcePluginLabel: 'java.runtime',
        purpose: '读取节点可用的 JDK；可在实例中按主版本绑定，系统 Java 保持不变。',
        recommendedFor,
        state: 'needsInstall',
        statusLabel: '待检测',
        statusDetail: '点击刷新读取节点可用的 JDK 清单。',
      });
    }
  }

  // 2. Linux Docker 项目镜像：用户安装了 process.docker，按其选装的部署插件给出对应可安装镜像
  if (dockerPluginReady) {
    const showSteamImage = steamReady || !mcReady;
    const showMcImage = mcReady;

    const pushDockerImageItem = (
      id: 'docker-steam-image' | 'docker-minecraft-image',
      dockerImageId: 'steam-games' | 'minecraft-java',
      title: string,
      purpose: string,
      recommendedFor: string[],
    ) => {
      if (nodeEnv === undefined && nodeEnvLoading) {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'loading',
          statusLabel: '正在探测',
          statusDetail: '正在检测节点 Docker Engine 与本地项目镜像状态…',
        });
        return;
      }
      const docker = nodeEnv?.docker;
      if (docker === undefined) {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'blocked',
          statusLabel: '未返回 Docker 信息',
          statusDetail: '节点环境快照未返回 Docker 信息，请点击刷新重试。',
        });
        return;
      }
      if (docker.status.trim() !== 'ready') {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'blocked',
          statusLabel: 'Docker 未就绪',
          statusDetail: dockerEngineBlockedText(docker.status, docker.reason),
          requiresHostSetup:
            docker.status === 'notDetected' ||
            docker.status === 'notRunning' ||
            docker.status === 'permissionDenied',
        });
        return;
      }
      const image = findDockerImage(docker.images, dockerImageId);
      if (image?.status === 'installed') {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'ready',
          statusLabel: '已安装',
          statusDetail: `项目镜像 ${image.reference} 已完成平台与身份核验，可直接用于部署。`,
        });
      } else if (image?.status === 'tagPresent') {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'needsInstall',
          statusLabel: '待核验',
          statusDetail: '本机已存在同名镜像标签，点击下方核验后即可用于部署。',
        });
      } else {
        items.push({
          id,
          dockerImageId,
          title,
          sourcePluginId: PLUGIN_PROCESS_DOCKER,
          sourcePluginLabel: 'process.docker',
          purpose,
          recommendedFor,
          state: 'needsInstall',
          statusLabel: '未安装',
          statusDetail: 'Docker Engine 已就绪，可在下方直接拉取并核验该官方项目镜像。',
        });
      }
    };

    if (showSteamImage) {
      pushDockerImageItem(
        'docker-steam-image',
        'steam-games',
        'Steam 游戏容器镜像（Linux Docker）',
        '包含 SteamCMD 与常见运行库，用于 Linux 节点以容器运行 Steam 游戏。',
        steamReady ? ['Steam 游戏部署'] : ['Linux Steam 游戏容器'],
      );
    }

    if (showMcImage) {
      pushDockerImageItem(
        'docker-minecraft-image',
        'minecraft-java',
        'Minecraft Java 多 JDK 容器镜像（Linux Docker）',
        '内置多版本 Java，用于以 Docker 容器运行 Minecraft 服务端。',
        ['Minecraft Java（Docker 模式）'],
      );
    }
  }

  // 3. Windows SteamCMD：Windows 节点且选装了 steam.deployment 时展示
  if (pluginReport.isWindows && steamReady) {
    if (steamCatalog === undefined && steamCatalogLoading) {
      items.push({
        id: 'windows-steamcmd',
        title: 'Windows SteamCMD 运行环境',
        sourcePluginId: PLUGIN_STEAM_DEPLOYMENT,
        sourcePluginLabel: 'steam.deployment',
        purpose: 'Windows 节点使用 SteamCMD 与原生 PTY 运行 Steam 游戏，无需 Docker。',
        recommendedFor: ['Steam 游戏部署'],
        state: 'loading',
        statusLabel: '正在预检',
        statusDetail: '正在检查 Windows 节点的 SteamCMD 目录与首次探测状态…',
      });
    } else if (steamCatalog?.ready === true) {
      items.push({
        id: 'windows-steamcmd',
        title: 'Windows SteamCMD 运行环境',
        sourcePluginId: PLUGIN_STEAM_DEPLOYMENT,
        sourcePluginLabel: 'steam.deployment',
        purpose: 'Windows 节点使用 SteamCMD 与原生 PTY 运行 Steam 游戏，无需 Docker。',
        recommendedFor: ['Steam 游戏部署'],
        state: 'ready',
        statusLabel: '已就绪',
        statusDetail:
          (steamCatalog.steamcmdDirectory ?? '').trim() !== ''
            ? `SteamCMD 已就绪（目录：${steamCatalog.steamcmdDirectory}），可直接进入下一步选择 Steam 游戏。`
            : 'SteamCMD 预检已通过，可直接进入下一步选择 Steam 游戏。',
      });
    } else if (steamCatalog?.probeRequired === true) {
      items.push({
        id: 'windows-steamcmd',
        title: 'Windows SteamCMD 运行环境',
        sourcePluginId: PLUGIN_STEAM_DEPLOYMENT,
        sourcePluginLabel: 'steam.deployment',
        purpose: 'Windows 节点使用 SteamCMD 与原生 PTY 运行 Steam 游戏，无需 Docker。',
        recommendedFor: ['Steam 游戏部署'],
        state: 'needsInstall',
        statusLabel: '待首次探测',
        statusDetail: 'SteamCMD 首次运行需要执行一次持久初始化探测，点击下方按钮即可开始。',
      });
    } else {
      const firstBlocker = steamCatalog?.blockers?.[0]?.message?.trim();
      items.push({
        id: 'windows-steamcmd',
        title: 'Windows SteamCMD 运行环境',
        sourcePluginId: PLUGIN_STEAM_DEPLOYMENT,
        sourcePluginLabel: 'steam.deployment',
        purpose: 'Windows 节点使用 SteamCMD 与原生 PTY 运行 Steam 游戏，无需 Docker。',
        recommendedFor: ['Steam 游戏部署'],
        state: 'blocked',
        statusLabel: '待配置',
        statusDetail:
          firstBlocker !== undefined && firstBlocker !== ''
            ? firstBlocker
            : '请先在环境管理安装受管 SteamCMD，或按节点预检提示补齐 steam.deployment 配置后再重新检测。',
      });
    }
  }

  const readyCount = items.filter((item) => item.state === 'ready').length;
  const totalCount = items.length;
  return {
    items,
    readyCount,
    totalCount,
    hasAnyReady: readyCount > 0,
    allReady: totalCount > 0 && readyCount === totalCount,
  };
}

/* ------------------------------ 概览「初始配置」卡片进度评估 ------------------------------ */

export type ChecklistStepStatus = 'done' | 'current' | 'blocked' | 'pending';

export interface OnboardingChecklistItem {
  id: 'node' | 'plugins' | 'environment' | 'deploy';
  stepId: WizardStepId;
  title: string;
  status: ChecklistStepStatus;
  detail: string;
}

export interface OnboardingOverviewStatus {
  /** 全部配置是否已经完成；为 true 时概览「初始配置」卡片不再显示 */
  isComplete: boolean;
  completedCount: number;
  totalCount: number;
  progressPercent: number;
  /** 点击卡片主按钮时推荐直接打开的步骤 */
  recommendedStep: WizardStepId;
  headline: string;
  summary: string;
  items: OnboardingChecklistItem[];
}

export function evaluateOnboardingOverview(input: {
  nodes: readonly NodeRecord[];
  instancesCount: number;
  pluginReport?: NodePluginCapabilityReport;
  environmentPlan?: NodeEnvironmentPlan;
  pluginsChecked?: boolean;
}): OnboardingOverviewStatus {
  const { nodes, instancesCount, pluginReport, environmentPlan, pluginsChecked } = input;
  const hasNodes = nodes.length > 0;
  const onlineNodes = nodes.filter((item) => item.status === 'online');
  const hasOnlineNode = onlineNodes.length > 0;
  const hasInstances = instancesCount > 0;

  // 1. 节点接入
  const nodeItem: OnboardingChecklistItem = !hasNodes
    ? {
        id: 'node',
        stepId: 'node',
        title: '1. 添加并连接节点',
        status: 'current',
        detail: '尚未登记节点，点击开始添加第一台 Agent 节点',
      }
    : hasOnlineNode
      ? {
          id: 'node',
          stepId: 'node',
          title: '1. 添加并连接节点',
          status: 'done',
          detail: `已登记 ${nodes.length} 台节点，其中 ${onlineNodes.length} 台在线`,
        }
      : {
          id: 'node',
          stepId: 'node',
          title: '1. 添加并连接节点',
          status: 'blocked',
          detail: `已登记 ${nodes.length} 台节点，但当前均离线或维护中`,
        };

  // 2. 插件能力识别
  let pluginItem: OnboardingChecklistItem;
  if (!hasOnlineNode) {
    pluginItem = {
      id: 'plugins',
      stepId: 'node',
      title: '2. 检测游戏部署插件',
      status: 'pending',
      detail: '连接在线节点后自动识别已安装的游戏部署能力',
    };
  } else if (pluginReport !== undefined) {
    if (pluginReport.canProceedToEnvironment) {
      const enabledNames: string[] = [];
      if (pluginReport.steam.ready) {
        enabledNames.push('Steam');
      }
      if (pluginReport.minecraft.ready) {
        enabledNames.push('Minecraft');
      }
      pluginItem = {
        id: 'plugins',
        stepId: 'node',
        title: '2. 检测游戏部署插件',
        status: 'done',
        detail: `已识别可用部署插件：${enabledNames.join('、')}`,
      };
    } else if (hasInstances) {
      pluginItem = {
        id: 'plugins',
        stepId: 'node',
        title: '2. 检测游戏部署插件',
        status: 'done',
        detail: '当前使用手动实例模式运行',
      };
    } else {
      pluginItem = {
        id: 'plugins',
        stepId: 'node',
        title: '2. 检测游戏部署插件',
        status: 'blocked',
        detail: '未检测到就绪的游戏部署插件，点击查看安装指引',
      };
    }
  } else {
    pluginItem = {
      id: 'plugins',
      stepId: 'node',
      title: '2. 检测游戏部署插件',
      status: pluginsChecked ? 'blocked' : 'current',
      detail: pluginsChecked ? '插件清单暂未读取成功，点击打开向导复检' : '正在检测在线节点插件能力…',
    };
  }

  // 3. 运行环境安装
  let envItem: OnboardingChecklistItem;
  if (hasInstances) {
    envItem = {
      id: 'environment',
      stepId: 'environment',
      title: '3. 安装对应运行环境',
      status: 'done',
      detail: '已具备可运行实例环境',
    };
  } else if (!hasOnlineNode || pluginReport === undefined || !pluginReport.canProceedToEnvironment) {
    envItem = {
      id: 'environment',
      stepId: 'environment',
      title: '3. 安装对应运行环境',
      status: 'pending',
      detail: '确认插件能力后按需准备 JDK、Docker 镜像或 SteamCMD',
    };
  } else if (environmentPlan !== undefined && environmentPlan.hasAnyReady) {
    envItem = {
      id: 'environment',
      stepId: 'environment',
      title: '3. 安装对应运行环境',
      status: 'done',
      detail: `已就绪 ${environmentPlan.readyCount} / ${environmentPlan.totalCount} 项推荐环境`,
    };
  } else {
    const names = (environmentPlan?.items ?? []).map((item) => item.title).slice(0, 2);
    envItem = {
      id: 'environment',
      stepId: 'environment',
      title: '3. 安装对应运行环境',
      status: 'current',
      detail:
        names.length > 0
          ? `可安装：${names.join('、')}`
          : '打开向导检测并安装对应运行环境',
    };
  }

  // 4. 选择并部署首个游戏
  const deployItem: OnboardingChecklistItem = hasInstances
    ? {
        id: 'deploy',
        stepId: 'deploy',
        title: '4. 选择部署首个游戏',
        status: 'done',
        detail: `已创建 ${instancesCount} 个游戏实例`,
      }
    : {
        id: 'deploy',
        stepId: 'deploy',
        title: '4. 选择部署首个游戏',
        status: envItem.status === 'done' ? 'current' : 'pending',
        detail: '尚未部署游戏实例，选好游戏即可一键创建',
      };

  const items: OnboardingChecklistItem[] = [nodeItem, pluginItem, envItem, deployItem];
  // 全部配置完成口径：已接入节点且至少已创建 1 个游戏实例
  const isComplete = hasNodes && hasInstances;
  const completedCount = isComplete
    ? items.length
    : items.filter((item) => item.status === 'done').length;
  const progressPercent = Math.round((completedCount / items.length) * 100);

  let recommendedStep: WizardStepId = 'welcome';
  if (!hasNodes) {
    recommendedStep = 'welcome';
  } else if (!hasOnlineNode || pluginItem.status !== 'done') {
    recommendedStep = 'node';
  } else if (envItem.status !== 'done') {
    recommendedStep = 'environment';
  } else if (!hasInstances) {
    recommendedStep = 'deploy';
  } else {
    recommendedStep = 'done';
  }

  const headline = !hasNodes
    ? '欢迎使用 GSManager 4.0，从接入首个节点开始'
    : pluginItem.status === 'blocked'
      ? '节点已接入，但缺少游戏部署插件'
      : envItem.status !== 'done'
        ? '插件能力已识别，下一步准备运行环境'
        : !hasInstances
          ? '运行环境已就绪，现在可以部署你的第一个游戏'
          : '初始配置已全部完成';

  const summary = !hasNodes
    ? '完成「添加节点 → 检测插件 → 安装环境 → 部署游戏」四步即可开服；配置完成后本卡片自动隐藏。'
    : pluginItem.status === 'blocked'
      ? '节点在线；尚未启用 Steam 或 Minecraft 部署插件。打开向导查看缺失项。'
      : envItem.status !== 'done'
        ? '向导已按你安装的插件整理好对应的运行环境，点击继续即可按步骤安装。'
        : !hasInstances
          ? '一切准备就绪！打开向导挑选心仪的游戏，快速创建第一个服务器实例。'
          : '你的节点、环境与游戏实例均已配置完毕。';

  return {
    isComplete,
    completedCount,
    totalCount: items.length,
    progressPercent,
    recommendedStep,
    headline,
    summary,
    items,
  };
}
