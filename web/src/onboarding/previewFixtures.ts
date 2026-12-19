/**
 * F12 控制台演示场景夹具：
 * 仅在管理员手动调用 `window.gsmOnboarding.preview(scenario)` 时在当前标签页内存中使用，
 * 不向任何后端节点写入数据，也不替代真实接口；退出预览或刷新页面立即恢复真实状态。
 */
import type { NodeEnvironments } from '../api/environments';
import type {
  MinecraftEnvironment,
  SteamDeploymentCatalog,
} from '../api/gameDeployments';
import type { NodePluginInventory, NodeRecord } from '../api/nodes';
import {
  PLUGIN_FILE_MANAGER,
  PLUGIN_JAVA_RUNTIME,
  PLUGIN_MINECRAFT_DEPLOYMENT,
  PLUGIN_NETWORK_EGRESS,
  PLUGIN_NODE_MONITOR,
  PLUGIN_PROCESS_DOCKER,
  PLUGIN_PROCESS_NATIVE,
  PLUGIN_STEAM_DEPLOYMENT,
} from './model.ts';

export type OnboardingPreviewScenario =
  | 'fresh'
  | 'no-deploy-plugin'
  | 'linux-full'
  | 'windows-steam'
  | 'minecraft-only'
  | 'completed';

export interface OnboardingPreviewFixture {
  scenario: OnboardingPreviewScenario;
  label: string;
  description: string;
  nodes: NodeRecord[];
  instancesCount: number;
  pluginsByNodeId: Record<string, NodePluginInventory>;
  environmentsByNodeId: Record<string, NodeEnvironments>;
  steamCatalogByNodeId: Record<string, SteamDeploymentCatalog>;
  minecraftEnvByNodeId: Record<string, MinecraftEnvironment>;
}

const DIGEST_A = 'a'.repeat(64);

function makeInstalled(
  pluginId: string,
  name: string,
  version: string,
  enabled = true,
) {
  return {
    metadata: {
      pluginId,
      name,
      description: '',
      version,
    },
    packageDigest: DIGEST_A,
    enabled,
    generation: '1',
    workerGeneration: enabled ? '1' : '0',
    uninstallPending: false,
    customReload: false,
    hasEditableConfig: pluginId === PLUGIN_STEAM_DEPLOYMENT,
  };
}

function makeCap(pluginId: string, version: string) {
  return {
    pluginId,
    pluginVersion: version,
    generation: '1',
    actions: [],
    streamingMethods: [],
  };
}

const LINUX_NODE: NodeRecord = {
  id: 'preview-linux-node',
  name: '演示节点 · Linux 游戏服',
  endpoint: 'https://192.0.2.10:9443',
  status: 'online',
  os: 'linux',
  arch: 'amd64',
  agentVersion: '0.8.2',
  apiMajor: 1,
  apiMinor: 0,
};

const WINDOWS_NODE: NodeRecord = {
  id: 'preview-windows-node',
  name: '演示节点 · Windows 游戏服',
  endpoint: 'https://192.0.2.20:9443',
  status: 'online',
  os: 'windows',
  arch: 'amd64',
  agentVersion: '0.8.2',
  apiMajor: 1,
  apiMinor: 0,
};

const DEMO_STEAM_GAMES = [
  {
    marketGameId: 'palworld',
    name: '幻兽帕鲁（Palworld）',
    appId: '2394010',
    anonymous: true,
    platforms: ['linux', 'windows'],
    ports: [{ port: 8211, protocol: 'udp' }],
    mode: 'docker',
    hint: '支持匿名下载，开箱即用，推荐新手体验。',
    startCommand: './PalServer.sh -useperfthreads -NoAsyncLoadingThread -UseMultithreadForDS',
    launchWarning: '',
  },
  {
    marketGameId: 'terraria',
    name: '泰拉瑞亚（Terraria）',
    appId: '105600',
    anonymous: true,
    platforms: ['linux', 'windows'],
    ports: [{ port: 7777, protocol: 'tcp' }],
    mode: 'docker',
    hint: '轻量低占用，支持匿名下载。',
    startCommand: './TerrariaServer -config serverconfig.txt',
    launchWarning: '',
  },
  {
    marketGameId: 'valheim',
    name: '英灵神殿（Valheim）',
    appId: '896660',
    anonymous: true,
    platforms: ['linux', 'windows'],
    ports: [
      { port: 2456, protocol: 'udp' },
      { port: 2457, protocol: 'udp' },
    ],
    mode: 'docker',
    hint: '北欧生存联机服，支持匿名下载。',
    startCommand: './start_server.sh',
    launchWarning: '',
  },
  {
    marketGameId: 'cs2',
    name: '反恐精英 2（CS2）',
    appId: '730',
    anonymous: false,
    platforms: ['linux', 'windows'],
    ports: [{ port: 27015, protocol: 'udp' }],
    mode: 'docker',
    hint: '需在游戏部署页绑定拥有该游戏的 Steam 账号。',
    startCommand: './game/bin/linuxsteamrt64/cs2 -dedicated +map de_dust2',
    launchWarning: '',
  },
];

export const PREVIEW_SCENARIOS: Readonly<Record<OnboardingPreviewScenario, OnboardingPreviewFixture>> = {
  fresh: {
    scenario: 'fresh',
    label: '全新部署（无节点）',
    description: '模拟首次安装完面板登录：0 节点、0 实例，展示欢迎页、概览初始配置卡片与无节点引导。',
    nodes: [],
    instancesCount: 0,
    pluginsByNodeId: {},
    environmentsByNodeId: {},
    steamCatalogByNodeId: {},
    minecraftEnvByNodeId: {},
  },
  'no-deploy-plugin': {
    scenario: 'no-deploy-plugin',
    label: '未安装游戏部署插件',
    description: '模拟节点已在线但仅安装了基础运行插件，测试点击「下一步」后停止并指引用户安装插件。',
    nodes: [LINUX_NODE],
    instancesCount: 0,
    pluginsByNodeId: {
      [LINUX_NODE.id]: {
        bootId: 'preview-boot-1',
        supportsReload: true,
        supportsConfigEdit: true,
        installed: [
          makeInstalled(PLUGIN_PROCESS_NATIVE, '原生进程运行', '0.3.12', true),
          makeInstalled(PLUGIN_FILE_MANAGER, '文件管理', '0.2.5', true),
          makeInstalled(PLUGIN_NODE_MONITOR, '节点资源监控', '0.1.3', true),
        ],
        candidates: [
          {
            metadata: {
              pluginId: PLUGIN_STEAM_DEPLOYMENT,
              name: 'Steam 游戏部署',
              description: 'SteamCMD 与容器化游戏部署插件',
              version: '0.4.0',
            },
            archiveSha256: DIGEST_A,
            packageDigest: DIGEST_A,
            selectable: true,
          },
        ],
        catalogProblems: [],
        capabilities: [
          makeCap(PLUGIN_PROCESS_NATIVE, '0.3.12'),
          makeCap(PLUGIN_FILE_MANAGER, '0.2.5'),
          makeCap(PLUGIN_NODE_MONITOR, '0.1.3'),
        ],
      },
    },
    environmentsByNodeId: {},
    steamCatalogByNodeId: {},
    minecraftEnvByNodeId: {},
  },
  'linux-full': {
    scenario: 'linux-full',
    label: 'Linux 全套插件（Steam + Minecraft）',
    description: '模拟 Linux 节点已装全套插件：环境步骤展示 Java JDK 与两个 Docker 项目镜像，游戏步骤展示 Steam 与 Minecraft。',
    nodes: [LINUX_NODE],
    instancesCount: 0,
    pluginsByNodeId: {
      [LINUX_NODE.id]: {
        bootId: 'preview-boot-2',
        supportsReload: true,
        supportsConfigEdit: true,
        installed: [
          makeInstalled(PLUGIN_PROCESS_NATIVE, '原生进程运行', '0.3.12', true),
          makeInstalled(PLUGIN_PROCESS_DOCKER, 'Docker 容器运行', '0.2.19', true),
          makeInstalled(PLUGIN_JAVA_RUNTIME, 'Java 运行环境', '0.2.1', true),
          makeInstalled(PLUGIN_NETWORK_EGRESS, '受管网络出口', '0.1.2', true),
          makeInstalled(PLUGIN_STEAM_DEPLOYMENT, 'Steam 游戏部署', '0.4.0', true),
          makeInstalled(PLUGIN_MINECRAFT_DEPLOYMENT, 'Minecraft Java 部署', '0.2.3', true),
          makeInstalled(PLUGIN_FILE_MANAGER, '文件管理', '0.2.5', true),
          makeInstalled(PLUGIN_NODE_MONITOR, '节点资源监控', '0.1.3', true),
        ],
        candidates: [],
        catalogProblems: [],
        capabilities: [
          makeCap(PLUGIN_PROCESS_NATIVE, '0.3.12'),
          makeCap(PLUGIN_PROCESS_DOCKER, '0.2.19'),
          makeCap(PLUGIN_JAVA_RUNTIME, '0.2.1'),
          makeCap(PLUGIN_STEAM_DEPLOYMENT, '0.4.0'),
          makeCap(PLUGIN_MINECRAFT_DEPLOYMENT, '0.2.3'),
          makeCap(PLUGIN_FILE_MANAGER, '0.2.5'),
          makeCap(PLUGIN_NODE_MONITOR, '0.1.3'),
        ],
      },
    },
    environmentsByNodeId: {
      [LINUX_NODE.id]: {
        nodeId: LINUX_NODE.id,
        nodeName: LINUX_NODE.name,
        os: 'linux',
        arch: 'amd64',
        starKeyConfigured: false,
        java: {
          status: 'ready',
          bindingReady: true,
          presets: [8, 17, 21],
          providers: [
            { id: 'temurin', label: 'Eclipse Temurin', majors: [8, 17, 21], custom: true, channels: ['ga'] },
          ],
          installations: [
            {
              environmentId: '11111111-1111-4111-8111-111111111111',
              state: 'ready',
              major: 21,
              version: '21.0.5+11',
              provider: 'temurin',
              channel: 'ga',
            },
          ],
        },
        docker: {
          status: 'ready',
          registryMirrors: [],
          images: [
            {
              id: 'steam-games',
              name: 'Steam 游戏容器',
              reference: 'docker.io/xiaozhu674/game_container:steam-games-latest',
              status: 'installed',
              imageId: `sha256:${'b'.repeat(64)}`,
            },
            {
              id: 'minecraft-java',
              name: 'Minecraft Java 多 JDK 容器',
              reference: 'docker.io/xiaozhu674/game_container:minecraft-java-latest',
              status: 'missing',
            },
          ],
        },
        operations: [],
      },
    },
    steamCatalogByNodeId: {
      [LINUX_NODE.id]: {
        nodeId: LINUX_NODE.id,
        platform: 'linux',
        architecture: 'amd64',
        basePath: '/srv/gsm',
        ready: true,
        probeRequired: false,
        blockers: [],
        games: DEMO_STEAM_GAMES,
      },
    },
    minecraftEnvByNodeId: {
      [LINUX_NODE.id]: {
        nodeId: LINUX_NODE.id,
        platform: 'linux',
        architecture: 'amd64',
        ready: true,
        blockers: [],
        attribution: '本服务由MSL开服器提供',
        home: 'https://www.mslmc.cn',
        runtimes: [
          {
            kind: 'managedJdk',
            environmentId: '11111111-1111-4111-8111-111111111111',
            version: '21.0.5+11',
            provider: 'temurin',
            javaMajors: [21],
            modes: ['pty'],
          },
        ],
      },
    },
  },
  'windows-steam': {
    scenario: 'windows-steam',
    label: 'Windows 仅装 Steam 部署',
    description: '模拟 Windows 节点只装了 Steam 部署与原生运行插件：环境步骤仅展示 Windows SteamCMD，不展示 Docker 或 Java。',
    nodes: [WINDOWS_NODE],
    instancesCount: 0,
    pluginsByNodeId: {
      [WINDOWS_NODE.id]: {
        bootId: 'preview-boot-3',
        supportsReload: true,
        supportsConfigEdit: true,
        installed: [
          makeInstalled(PLUGIN_PROCESS_NATIVE, '原生进程运行', '0.3.12', true),
          makeInstalled(PLUGIN_STEAM_DEPLOYMENT, 'Steam 游戏部署', '0.4.0', true),
          makeInstalled(PLUGIN_FILE_MANAGER, '文件管理', '0.2.5', true),
        ],
        candidates: [],
        catalogProblems: [],
        capabilities: [
          makeCap(PLUGIN_PROCESS_NATIVE, '0.3.12'),
          makeCap(PLUGIN_STEAM_DEPLOYMENT, '0.4.0'),
          makeCap(PLUGIN_FILE_MANAGER, '0.2.5'),
        ],
      },
    },
    environmentsByNodeId: {
      [WINDOWS_NODE.id]: {
        nodeId: WINDOWS_NODE.id,
        nodeName: WINDOWS_NODE.name,
        os: 'windows',
        arch: 'amd64',
        starKeyConfigured: false,
        java: {
          status: 'notInstalled',
          bindingReady: false,
          presets: [],
          providers: [],
          installations: [],
        },
        operations: [],
      },
    },
    steamCatalogByNodeId: {
      [WINDOWS_NODE.id]: {
        nodeId: WINDOWS_NODE.id,
        platform: 'windows',
        architecture: 'amd64',
        basePath: 'D:\\GSM',
        ready: false,
        probeRequired: true,
        steamcmdDirectory: 'D:\\SteamCMD',
        blockers: [
          {
            code: 'probe_required',
            message: 'Windows 节点上的 SteamCMD 需要完成一次首次初始化探测。',
          },
        ],
        games: DEMO_STEAM_GAMES.map((item) => ({ ...item, mode: 'pty' })),
      },
    },
    minecraftEnvByNodeId: {},
  },
  'minecraft-only': {
    scenario: 'minecraft-only',
    label: '仅装 Minecraft + Java 环境',
    description: '模拟只选装 Minecraft Java 部署与 Java 运行环境插件：环境步骤仅展示受管 JDK，游戏步骤仅展示 Minecraft 核心选择。',
    nodes: [WINDOWS_NODE],
    instancesCount: 0,
    pluginsByNodeId: {
      [WINDOWS_NODE.id]: {
        bootId: 'preview-boot-4',
        supportsReload: true,
        supportsConfigEdit: true,
        installed: [
          makeInstalled(PLUGIN_PROCESS_NATIVE, '原生进程运行', '0.3.12', true),
          makeInstalled(PLUGIN_JAVA_RUNTIME, 'Java 运行环境', '0.2.1', true),
          makeInstalled(PLUGIN_NETWORK_EGRESS, '受管网络出口', '0.1.2', true),
          makeInstalled(PLUGIN_MINECRAFT_DEPLOYMENT, 'Minecraft Java 部署', '0.2.3', true),
        ],
        candidates: [],
        catalogProblems: [],
        capabilities: [
          makeCap(PLUGIN_PROCESS_NATIVE, '0.3.12'),
          makeCap(PLUGIN_JAVA_RUNTIME, '0.2.1'),
          makeCap(PLUGIN_MINECRAFT_DEPLOYMENT, '0.2.3'),
        ],
      },
    },
    environmentsByNodeId: {
      [WINDOWS_NODE.id]: {
        nodeId: WINDOWS_NODE.id,
        nodeName: WINDOWS_NODE.name,
        os: 'windows',
        arch: 'amd64',
        starKeyConfigured: false,
        java: {
          status: 'ready',
          bindingReady: true,
          presets: [8, 17, 21],
          providers: [
            { id: 'temurin', label: 'Eclipse Temurin', majors: [8, 17, 21], custom: true, channels: ['ga'] },
          ],
          installations: [],
        },
        operations: [],
      },
    },
    steamCatalogByNodeId: {},
    minecraftEnvByNodeId: {
      [WINDOWS_NODE.id]: {
        nodeId: WINDOWS_NODE.id,
        platform: 'windows',
        architecture: 'amd64',
        ready: false,
        attribution: '本服务由MSL开服器提供',
        home: 'https://www.mslmc.cn',
        blockers: [
          {
            code: 'no_java_runtime',
            message: '目标节点尚未安装受管 JDK，请先在上一步安装 JDK 21 或 JDK 17。',
          },
        ],
        runtimes: [],
      },
    },
  },
  completed: {
    scenario: 'completed',
    label: '全部配置已完成',
    description: '模拟节点与首个实例均已配置完成，用于验证概览页「初始配置」卡片自动隐藏。',
    nodes: [LINUX_NODE],
    instancesCount: 1,
    pluginsByNodeId: {},
    environmentsByNodeId: {},
    steamCatalogByNodeId: {},
    minecraftEnvByNodeId: {},
  },
};

export function isPreviewScenario(value: unknown): value is OnboardingPreviewScenario {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PREVIEW_SCENARIOS, value);
}
