/**
 * 首次部署初始向导与概览「初始配置」卡片纯逻辑测试：
 * node --test tests/onboarding.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ONBOARDING_PROMPTED_STORAGE_KEY,
  PLUGIN_FILE_MANAGER,
  PLUGIN_JAVA_RUNTIME,
  PLUGIN_MINECRAFT_DEPLOYMENT,
  PLUGIN_NETWORK_EGRESS,
  PLUGIN_NODE_MONITOR,
  PLUGIN_PROCESS_DOCKER,
  PLUGIN_PROCESS_NATIVE,
  PLUGIN_STEAM_DEPLOYMENT,
  clearAutoPrompted,
  deriveInstallableEnvironments,
  evaluateOnboardingOverview,
  hasAutoPrompted,
  inspectNodePlugins,
  markAutoPrompted,
  parseWizardStep,
  shouldAutoOpenOnboarding,
} from '../src/onboarding/model.ts';
import { PREVIEW_SCENARIOS } from '../src/onboarding/previewFixtures.ts';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

const makeInstalled = (pluginId, name, enabled = true, extra = {}) => ({
  metadata: { pluginId, name, description: '', version: '1.0.0' },
  packageDigest: 'a'.repeat(64),
  enabled,
  generation: '1',
  workerGeneration: enabled ? '1' : '0',
  uninstallPending: false,
  customReload: false,
  hasEditableConfig: false,
  ...extra,
});

const makeCap = (pluginId) => ({
  pluginId,
  pluginVersion: '1.0.0',
  generation: '1',
  actions: [],
  streamingMethods: [],
});

const linuxNode = {
  id: 'node-linux',
  name: 'Linux 主节点',
  endpoint: 'https://192.0.2.10:9443',
  status: 'online',
  os: 'linux',
  arch: 'amd64',
};

const windowsNode = {
  id: 'node-win',
  name: 'Windows 节点',
  endpoint: 'https://192.0.2.20:9443',
  status: 'online',
  os: 'windows',
  arch: 'amd64',
};

/* ------------------------------ 自动弹出与步骤解析 ------------------------------ */

test('首次登录自动弹出判断：仅超级管理在数据就绪、未完成且未弹过时弹出', () => {
  const storage = createMemoryStorage();
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: true, dataReady: true, setupComplete: false, storage }),
    true,
  );
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: false, dataReady: true, setupComplete: false, storage }),
    false,
  );
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: true, dataReady: false, setupComplete: false, storage }),
    false,
  );
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: true, dataReady: true, setupComplete: true, storage }),
    false,
  );

  markAutoPrompted(storage);
  assert.equal(hasAutoPrompted(storage), true);
  assert.equal(storage.getItem(ONBOARDING_PROMPTED_STORAGE_KEY), '1');
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: true, dataReady: true, setupComplete: false, storage }),
    false,
  );

  clearAutoPrompted(storage);
  assert.equal(hasAutoPrompted(storage), false);
  assert.equal(
    shouldAutoOpenOnboarding({ isAdmin: true, dataReady: true, setupComplete: false, storage }),
    true,
  );
});

test('控制台步骤参数解析支持步骤名与 1 基序号', () => {
  assert.equal(parseWizardStep(undefined), 'welcome');
  assert.equal(parseWizardStep(1), 'welcome');
  assert.equal(parseWizardStep(2), 'node');
  assert.equal(parseWizardStep(3), 'environment');
  assert.equal(parseWizardStep(4), 'deploy');
  assert.equal(parseWizardStep(5), 'done');
  assert.equal(parseWizardStep('environment'), 'environment');
  assert.equal(parseWizardStep('DEPLOY'), 'deploy');
});

/* ------------------------------ 插件能力识别与阻断 ------------------------------ */

test('未安装任何游戏部署插件时停止后续引导，并区分本地离线候选包与缺失插件', () => {
  const inv = {
    bootId: 'boot-1',
    supportsReload: true,
    supportsConfigEdit: true,
    installed: [
      makeInstalled(PLUGIN_PROCESS_NATIVE, '原生运行', true),
      makeInstalled(PLUGIN_FILE_MANAGER, '文件管理', true),
      makeInstalled(PLUGIN_NODE_MONITOR, '节点监控', true),
    ],
    candidates: [
      {
        metadata: { pluginId: PLUGIN_STEAM_DEPLOYMENT, name: 'Steam 部署', description: '', version: '0.4.0' },
        archiveSha256: 'b'.repeat(64),
        packageDigest: 'b'.repeat(64),
        selectable: true,
      },
    ],
    catalogProblems: [],
    capabilities: [
      makeCap(PLUGIN_PROCESS_NATIVE),
      makeCap(PLUGIN_FILE_MANAGER),
      makeCap(PLUGIN_NODE_MONITOR),
    ],
  };

  const report = inspectNodePlugins(linuxNode, inv);
  assert.equal(report.canProceedToEnvironment, false);
  assert.equal(report.steam.ready, false);
  assert.equal(report.minecraft.ready, false);
  assert.equal(report.hasBasicRunner, true);
  assert.ok(report.stopHeadline?.includes('未安装游戏部署插件'));
  assert.ok(report.stopReasons.length >= 2);

  const steamAction = report.actionItems.find((item) => item.pluginId === PLUGIN_STEAM_DEPLOYMENT);
  const mcAction = report.actionItems.find((item) => item.pluginId === PLUGIN_MINECRAFT_DEPLOYMENT);
  assert.equal(steamAction?.status, 'candidate');
  assert.equal(steamAction?.recommendedRoute, 'nodes');
  assert.equal(mcAction?.status, 'missing');
  assert.equal(mcAction?.recommendedRoute, 'upgrade');
});

test('已装 Minecraft 插件但缺少 network.egress 依赖时应停止推进并指出依赖缺失', () => {
  const inv = {
    bootId: 'boot-2',
    supportsReload: true,
    supportsConfigEdit: true,
    installed: [
      makeInstalled(PLUGIN_PROCESS_NATIVE, '原生运行', true),
      makeInstalled(PLUGIN_JAVA_RUNTIME, 'Java 环境', true),
      makeInstalled(PLUGIN_MINECRAFT_DEPLOYMENT, 'Minecraft 部署', true),
      makeInstalled(PLUGIN_NETWORK_EGRESS, '网络出口', false),
    ],
    candidates: [],
    catalogProblems: [],
    capabilities: [
      makeCap(PLUGIN_PROCESS_NATIVE),
      makeCap(PLUGIN_JAVA_RUNTIME),
      makeCap(PLUGIN_MINECRAFT_DEPLOYMENT),
    ],
  };

  const report = inspectNodePlugins(windowsNode, inv);
  assert.equal(report.canProceedToEnvironment, false);
  assert.equal(report.minecraft.installed, true);
  assert.equal(report.minecraft.ready, false);
  const egressAction = report.actionItems.find((item) => item.pluginId === PLUGIN_NETWORK_EGRESS);
  assert.equal(egressAction?.status, 'disabled');
  assert.equal(egressAction?.recommendedRoute, 'nodes');
  // Windows 节点展示清单中不应出现 Linux 专属的 process.docker
  assert.equal(report.plugins.some((item) => item.pluginId === PLUGIN_PROCESS_DOCKER), false);
});

/* ------------------------------ 按选装插件动态生成可安装环境 ------------------------------ */

test('Linux 仅装 Steam + Docker 时，环境步骤仅给出 Steam 容器镜像，不混入 Java 或 MC 镜像', () => {
  const inv = {
    bootId: 'boot-3',
    supportsReload: true,
    supportsConfigEdit: true,
    installed: [
      makeInstalled(PLUGIN_PROCESS_DOCKER, 'Docker 运行', true),
      makeInstalled(PLUGIN_STEAM_DEPLOYMENT, 'Steam 部署', true),
    ],
    candidates: [],
    catalogProblems: [],
    capabilities: [makeCap(PLUGIN_PROCESS_DOCKER), makeCap(PLUGIN_STEAM_DEPLOYMENT)],
  };

  const report = inspectNodePlugins(linuxNode, inv);
  assert.equal(report.canProceedToEnvironment, true);
  assert.equal(report.steam.ready, true);
  assert.equal(report.minecraft.ready, false);

  const plan = deriveInstallableEnvironments({
    pluginReport: report,
    nodeEnv: {
      nodeId: linuxNode.id,
      nodeName: linuxNode.name,
      os: 'linux',
      arch: 'amd64',
      java: { status: 'notInstalled', bindingReady: false, presets: [], providers: [], installations: [] },
      docker: {
        status: 'ready',
        registryMirrors: [],
        images: [
          { id: 'steam-games', name: 'Steam 游戏容器', reference: 'docker.io/xiaozhu674/game_container:steam-games-latest', status: 'missing' },
          { id: 'minecraft-java', name: 'Minecraft Java 容器', reference: 'docker.io/xiaozhu674/game_container:minecraft-java-latest', status: 'missing' },
        ],
      },
      operations: [],
    },
  });

  assert.deepEqual(
    plan.items.map((item) => item.id),
    ['docker-steam-image'],
  );
  assert.equal(plan.items[0].state, 'needsInstall');
  assert.equal(plan.hasAnyReady, false);
});

test('Windows 仅装 Steam 部署时，环境步骤仅给出 Windows SteamCMD 且准确识别待探测与就绪态', () => {
  const inv = {
    bootId: 'boot-4',
    supportsReload: true,
    supportsConfigEdit: true,
    installed: [
      makeInstalled(PLUGIN_PROCESS_NATIVE, '原生运行', true),
      makeInstalled(PLUGIN_STEAM_DEPLOYMENT, 'Steam 部署', true),
    ],
    candidates: [],
    catalogProblems: [],
    capabilities: [makeCap(PLUGIN_PROCESS_NATIVE), makeCap(PLUGIN_STEAM_DEPLOYMENT)],
  };

  const report = inspectNodePlugins(windowsNode, inv);
  assert.equal(report.canProceedToEnvironment, true);

  const probePlan = deriveInstallableEnvironments({
    pluginReport: report,
    steamCatalog: {
      nodeId: windowsNode.id,
      platform: 'windows',
      architecture: 'amd64',
      basePath: 'D:\\GSM',
      ready: false,
      probeRequired: true,
      blockers: [],
      games: [],
    },
  });
  assert.deepEqual(probePlan.items.map((item) => item.id), ['windows-steamcmd']);
  assert.equal(probePlan.items[0].state, 'needsInstall');

  const readyPlan = deriveInstallableEnvironments({
    pluginReport: report,
    steamCatalog: {
      nodeId: windowsNode.id,
      platform: 'windows',
      architecture: 'amd64',
      basePath: 'D:\\GSM',
      ready: true,
      probeRequired: false,
      steamcmdDirectory: 'D:\\SteamCMD',
      blockers: [],
      games: [],
    },
  });
  assert.equal(readyPlan.items[0].state, 'ready');
  assert.equal(readyPlan.allReady, true);
});

test('Linux 全套插件正确识别 Java JDK + Steam 镜像 + Minecraft 镜像三项环境', () => {
  const fixture = PREVIEW_SCENARIOS['linux-full'];
  const node = fixture.nodes[0];
  const report = inspectNodePlugins(node, fixture.pluginsByNodeId[node.id]);
  assert.equal(report.canProceedToEnvironment, true);
  assert.equal(report.steam.ready, true);
  assert.equal(report.minecraft.ready, true);

  const plan = deriveInstallableEnvironments({
    pluginReport: report,
    nodeEnv: fixture.environmentsByNodeId[node.id],
  });
  assert.deepEqual(
    plan.items.map((item) => item.id),
    ['java-jdk', 'docker-steam-image', 'docker-minecraft-image'],
  );
  assert.equal(plan.readyCount, 2);
  assert.equal(plan.totalCount, 3);
  assert.equal(plan.hasAnyReady, true);
  assert.equal(plan.allReady, false);
});

test('镜像内置 JDK：引导计划只说明内置清单与绑定，不提示在线安装或待安装', () => {
  const fixture = PREVIEW_SCENARIOS['linux-full'];
  const node = fixture.nodes[0];
  const report = inspectNodePlugins(node, fixture.pluginsByNodeId[node.id]);
  const baseEnv = fixture.environmentsByNodeId[node.id];
  const hosted = {
    ...baseEnv,
    java: {
      ...baseEnv.java,
      imageManaged: true,
      status: 'ready',
      bindingReady: true,
      providers: [],
      presets: [],
      reason: '此节点的 JDK 由镜像提供。可绑定列表中已就绪的 JDK；需要其他版本时请更换镜像。',
      installations: [
        { environmentId: 'jdk-21', state: 'ready', major: 21, version: '21.0.2' },
      ],
    },
  };
  const plan = deriveInstallableEnvironments({ pluginReport: report, nodeEnv: hosted });
  const java = plan.items.find((item) => item.id === 'java-jdk');
  assert.ok(java);
  assert.equal(java.state, 'ready');
  assert.match(java.title, /镜像内置 JDK/);
  assert.match(java.statusLabel, /镜像内置 1 套/);
  assert.match(java.statusDetail, /当前可用：JDK 21/);
  assert.match(java.statusDetail, /按主版本绑定/);
  const hostedCopy = `${java.title} ${java.purpose} ${java.statusLabel} ${java.statusDetail}`;
  assert.doesNotMatch(hostedCopy, /在线安装|待安装|可安装/);

  // 镜像未提供可用 JDK 时是阻塞说明，不能退回「待安装」
  const empty = deriveInstallableEnvironments({
    pluginReport: report,
    nodeEnv: { ...hosted, java: { ...hosted.java, installations: [] } },
  });
  const emptyJava = empty.items.find((item) => item.id === 'java-jdk');
  assert.ok(emptyJava);
  assert.equal(emptyJava.state, 'blocked');
  assert.match(emptyJava.statusLabel, /未提供可用 JDK/);
  assert.doesNotMatch(`${emptyJava.statusLabel} ${emptyJava.statusDetail}`, /待安装|在线安装|推荐 JDK/);
  assert.match(emptyJava.statusDetail, /更换提供内置 JDK 的镜像/);

  // 不可读时保留节点给出的原因，不提示去下载
  const unavailable = deriveInstallableEnvironments({
    pluginReport: report,
    nodeEnv: {
      ...hosted,
      java: { ...hosted.java, status: 'offline', reason: '节点当前离线或维护下线；恢复连接后重新读取。' },
    },
  });
  const unavailableJava = unavailable.items.find((item) => item.id === 'java-jdk');
  assert.equal(unavailableJava.state, 'blocked');
  assert.equal(unavailableJava.statusDetail, '节点当前离线或维护下线；恢复连接后重新读取。');
});

/* ------------------------------ 概览「初始配置」卡片完成判定 ------------------------------ */

test('概览初始配置状态：无节点显示未完成，全部配置完毕后 isComplete 为 true', () => {
  const emptyStatus = evaluateOnboardingOverview({
    nodes: [],
    instancesCount: 0,
  });
  assert.equal(emptyStatus.isComplete, false);
  assert.equal(emptyStatus.completedCount, 0);
  assert.equal(emptyStatus.recommendedStep, 'welcome');
  assert.equal(emptyStatus.items[0].status, 'current');

  const noPluginFixture = PREVIEW_SCENARIOS['no-deploy-plugin'];
  const noPluginNode = noPluginFixture.nodes[0];
  const noPluginReport = inspectNodePlugins(noPluginNode, noPluginFixture.pluginsByNodeId[noPluginNode.id]);
  const blockedStatus = evaluateOnboardingOverview({
    nodes: noPluginFixture.nodes,
    instancesCount: 0,
    pluginReport: noPluginReport,
    pluginsChecked: true,
  });
  assert.equal(blockedStatus.isComplete, false);
  assert.equal(blockedStatus.items[0].status, 'done');
  assert.equal(blockedStatus.items[1].status, 'blocked');
  assert.equal(blockedStatus.recommendedStep, 'node');

  const fullFixture = PREVIEW_SCENARIOS['linux-full'];
  const fullNode = fullFixture.nodes[0];
  const fullReport = inspectNodePlugins(fullNode, fullFixture.pluginsByNodeId[fullNode.id]);
  const fullPlan = deriveInstallableEnvironments({
    pluginReport: fullReport,
    nodeEnv: fullFixture.environmentsByNodeId[fullNode.id],
  });
  const readyForDeploy = evaluateOnboardingOverview({
    nodes: fullFixture.nodes,
    instancesCount: 0,
    pluginReport: fullReport,
    environmentPlan: fullPlan,
    pluginsChecked: true,
  });
  assert.equal(readyForDeploy.isComplete, false);
  assert.equal(readyForDeploy.completedCount, 3);
  assert.equal(readyForDeploy.progressPercent, 75);
  assert.equal(readyForDeploy.recommendedStep, 'deploy');

  const completed = evaluateOnboardingOverview({
    nodes: fullFixture.nodes,
    instancesCount: 1,
    pluginReport: fullReport,
    environmentPlan: fullPlan,
    pluginsChecked: true,
  });
  assert.equal(completed.isComplete, true);
  assert.equal(completed.completedCount, 4);
  assert.equal(completed.progressPercent, 100);
});
