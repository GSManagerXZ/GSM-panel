/**
 * Minecraft Bedrock 部署定向测试：node --test tests/bedrock-deployments.test.mjs。
 * 覆盖 REST 契约、环境/稳定版可信判断、迟到响应隔离、完整 settings 校验与载荷、
 * 原操作编号复用/换号、5xx 不确定处理、回执身份核对，以及页面接线约定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MINECRAFT_BEDROCK_DEPLOYMENT_PATH,
  MINECRAFT_BEDROCK_TYPE_ID,
  minecraftBedrockCatalogPath,
  minecraftBedrockEnvironmentPath,
  minecraftOperationPath,
} from '../src/api/minecraftPaths.ts';
import {
  BEDROCK_DIFFICULTIES,
  BEDROCK_GAMEMODES,
  BEDROCK_SETTINGS_NOTICE,
  BEDROCK_TRANSPORTS,
  MINECRAFT_BEDROCK_DEFAULT_NAME,
  MINECRAFT_BEDROCK_DEFAULT_SETTINGS,
  MINECRAFT_BEDROCK_EULA_URL,
  bedrockAcceptedSucceeded,
  bedrockCatalogTrusted,
  bedrockDirectorySuggestion,
  bedrockDockerImageSignature,
  bedrockDockerImages,
  bedrockEnvironmentRunnable,
  bedrockEnvironmentErrorState,
  bedrockEnvironmentLoadingState,
  bedrockEnvironmentTrusted,
  bedrockEnvironmentView,
  bedrockEnvironmentVisibleState,
  bedrockEulaUrl,
  bedrockFingerprint,
  bedrockModeLabel,
  bedrockPlatformText,
  bedrockReceiptMatches,
  bedrockRunModes,
  bedrockRunModesDeclared,
  bedrockRunnerModesText,
  bedrockSettingErrors,
  bedrockSourceText,
  bedrockSubmitFailureUncertain,
  bedrockSubmitNotice,
  buildBedrockInput,
  buildBedrockSubmission,
  defaultBedrockDraft,
  isBedrockTypeSupported,
  resolveBedrockDockerImage,
  resolveBedrockRunner,
  validateBedrockDirectory,
  validateBedrockName,
  validateBedrockSettings,
  validateBedrockVersion,
} from '../src/pages/deployments/bedrockModel.ts';
import { minecraftWizardSteps, visibleStepIndex } from '../src/state/nodeMode/model.ts';
import { docsGuideArticle, docsGuideUrl } from '../src/lib/docsGuide.ts';
import { ROUTE_HASH, resolveLocation } from '../src/routes.ts';

const NODE_ID = 'node-bedrock-1';
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const STABLE_VERSION = '1.21.90.3';
const BEDROCK_IMAGE_SHA = `sha256:${'a'.repeat(64)}`;
const OTHER_IMAGE_SHA = `sha256:${'b'.repeat(64)}`;
const BEDROCK_IMAGE = {
  id: 'minecraft-bedrock',
  name: 'Ubuntu 22.04 LTS',
  reference: 'docker.io/library/ubuntu:22.04',
  imageId: BEDROCK_IMAGE_SHA,
};
const STEAM_IMAGE = {
  id: 'steam-games',
  name: 'Steam Games',
  reference: 'docker.io/xiaozhu674/game_container:steam-games-latest',
  imageId: OTHER_IMAGE_SHA,
};

const VALID_ENV = {
  nodeId: NODE_ID,
  platform: 'linux',
  architecture: 'x86_64',
  ready: true,
  blockers: [],
  modes: ['pty', 'docker'],
  dockerImages: [BEDROCK_IMAGE, STEAM_IMAGE],
};

const VALID_CATALOG = {
  nodeId: NODE_ID,
  edition: 'bedrock',
  serverVersion: STABLE_VERSION,
  channel: 'stable',
  platform: 'linux-x86_64',
  source: 'mojang',
  eulaUrl: MINECRAFT_BEDROCK_EULA_URL,
  note: '官方发布 API 只提供当前稳定版；不提供 Preview 或历史版本。',
};

function draft(overrides = {}) {
  return {
    ...defaultBedrockDraft(NODE_ID),
    instanceName: 'Bedrock 生存服',
    directory: '/srv/gsm/bedrock',
    acceptEula: true,
    settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS },
    ...overrides,
  };
}

function submission(overrides = {}) {
  return {
    ...draft(overrides),
    serverVersion: STABLE_VERSION,
    platform: 'linux',
  };
}

function buildInput(overrides = {}) {
  const { requestId, ...rest } = overrides;
  return buildBedrockInput({
    ...submission(),
    requestId: requestId ?? REQUEST_ID,
    ...rest,
  });
}

function idGenerator() {
  let count = 0;
  const createId = () => {
    count += 1;
    return `00000000-0000-4000-8000-${String(count).padStart(12, '0')}`;
  };
  return { createId, count: () => count };
}

test('契约路径：环境、稳定版与提交地址正确，原操作复用 Java 查询路径', () => {
  assert.equal(MINECRAFT_BEDROCK_TYPE_ID, 'minecraft-bedrock');
  assert.equal(MINECRAFT_BEDROCK_DEPLOYMENT_PATH, '/api/v1/game-deployments/minecraft/bedrock');
  assert.equal(
    minecraftBedrockEnvironmentPath('node 1'),
    '/api/v1/game-deployments/minecraft/bedrock/environment?nodeId=node%201',
  );
  assert.equal(
    minecraftBedrockCatalogPath('n1'),
    '/api/v1/game-deployments/minecraft/bedrock/catalog?nodeId=n1',
  );
  assert.equal(
    minecraftOperationPath('req-1'),
    '/api/v1/game-deployments/minecraft/operations/req-1',
  );

  const api = readFileSync(
    new URL('../src/api/gameDeployments.ts', import.meta.url),
    'utf8',
  );
  assert.match(api, /minecraftBedrockEnvironment:\s*\(nodeId: string, signal\?: AbortSignal\)/);
  assert.match(api, /minecraftBedrockCatalog:\s*\(nodeId: string, signal\?: AbortSignal\)/);
  assert.match(api, /createMinecraftBedrock:\s*\(input: MinecraftBedrockDeploymentInput\)/);
  assert.match(api, /createMinecraftBedrock:[\s\S]*?MINECRAFT_BEDROCK_DEPLOYMENT_PATH/);
  // Bedrock 不新增原操作查询端点，只复用 Java 的 minecraftOperation
  assert.doesNotMatch(api, /minecraftBedrockOperation/);
});

test('真实 OpenAPI 契约：Bedrock 路径、输入与完整 settings 字段一致', () => {
  const openapi = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const paths = {
    environment: openapi.paths['/api/v1/game-deployments/minecraft/bedrock/environment']?.get,
    catalog: openapi.paths['/api/v1/game-deployments/minecraft/bedrock/catalog']?.get,
    deploy: openapi.paths['/api/v1/game-deployments/minecraft/bedrock']?.post,
    operation: openapi.paths['/api/v1/game-deployments/minecraft/operations/{operationId}']?.get,
  };
  assert.equal(paths.environment?.operationId, 'getMinecraftBedrockEnvironment');
  assert.equal(paths.catalog?.operationId, 'getMinecraftBedrockCatalog');
  assert.equal(paths.deploy?.operationId, 'deployMinecraftBedrockServer');
  assert.equal(paths.operation?.operationId, 'getMinecraftOperation');
  for (const operation of Object.values(paths)) {
    assert.ok(operation !== undefined, '缺少 Bedrock 或原操作接口');
  }
  assert.equal(
    paths.deploy.responses['202'].content['application/json'].schema.$ref,
    '#/components/schemas/MinecraftOperation',
  );

  const input = openapi.components.schemas.MinecraftBedrockDeploymentInput;
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(input.required, [
    'requestId',
    'nodeId',
    'instanceName',
    'serverVersion',
    'acceptEula',
    'settings',
  ]);
  assert.deepEqual(input.properties.destination.enum, ['instance', 'template']);
  const settings = openapi.components.schemas.MinecraftBedrockSettings;
  assert.equal(settings.additionalProperties, false);
  const settingKeys = [
    'serverName',
    'levelName',
    'gamemode',
    'difficulty',
    'maxPlayers',
    'serverPort',
    'serverPortV6',
    'transport',
    'onlineMode',
    'allowCheats',
    'allowList',
    'enableLanVisibility',
  ];
  assert.deepEqual([...settings.required].sort(), [...settingKeys].sort());
  assert.deepEqual(Object.keys(MINECRAFT_BEDROCK_DEFAULT_SETTINGS).sort(), [...settingKeys].sort());
  assert.equal(Object.keys(MINECRAFT_BEDROCK_DEFAULT_SETTINGS).length, 12);
  assert.deepEqual(settings.properties.gamemode.enum, ['survival', 'creative', 'adventure']);
  assert.deepEqual(settings.properties.difficulty.enum, ['peaceful', 'easy', 'normal', 'hard']);
  assert.deepEqual(settings.properties.transport.enum, ['nethernet', 'raknet']);
  assert.equal(openapi.components.schemas.MinecraftBedrockCatalog.properties.platform.enum[1], 'linux-x86_64');

  // 本轮运行方式与镜像契约：mode 始终由新前端显式提交；仅 Docker 携带 imageId 与完整 expectedImageId
  const environment = openapi.components.schemas.MinecraftBedrockEnvironment;
  assert.deepEqual(environment.properties.modes.items.enum, ['pty', 'docker']);
  assert.deepEqual(environment.properties.dockerImages.items.properties.id.enum, [
    'minecraft-bedrock',
    'steam-games',
  ]);
  assert.equal(environment.properties.dockerImages.items.properties.imageId.pattern, '^sha256:[a-f0-9]{64}$');
  assert.deepEqual(input.properties.mode.enum, ['pty', 'docker']);
  assert.deepEqual(input.properties.imageId.enum, ['minecraft-bedrock', 'steam-games']);
  assert.equal(input.properties.expectedImageId.pattern, '^sha256:[a-f0-9]{64}$');
});

test('部署类型：只有后端返回 minecraft-bedrock 才显示，加载中不放行', () => {
  assert.equal(isBedrockTypeSupported([{ id: 'steam', label: 'Steam' }], false), false);
  assert.equal(
    isBedrockTypeSupported(
      [
        { id: 'steam', label: 'Steam' },
        { id: 'minecraft', label: 'Minecraft Java' },
        { id: 'minecraft-bedrock', label: 'Minecraft Bedrock' },
      ],
      false,
    ),
    true,
  );
  assert.equal(
    isBedrockTypeSupported([{ id: 'minecraft-bedrock', label: 'Minecraft Bedrock' }], true),
    false,
  );
  assert.equal(isBedrockTypeSupported([{ id: 'minecraft', label: 'Minecraft Java' }], false), false);
});

test('单/多节点步骤：Bedrock 复用无 Steam 账户的三步骨架，路由仍只对超级管理开放', () => {
  assert.deepEqual(minecraftWizardSteps(false), [0, 1, 3]);
  assert.deepEqual(minecraftWizardSteps(true), [0, 3]);
  assert.equal(visibleStepIndex(minecraftWizardSteps(false), 3), 2);
  assert.equal(ROUTE_HASH.deployments, '#/deployments');
  assert.equal(resolveLocation('#/deployments', 'admin').route, 'deployments');
  assert.equal(resolveLocation('#/deployments', 'user').route, 'dashboard');

  const page = readFileSync(
    new URL('../src/pages/deployments/GameDeployPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /const isNonSteam = isMinecraft \|\| isBedrock;/);
  assert.match(page, /const stepNumbers = isNonSteam \? minecraftWizardSteps\(boundTarget\)/);
  assert.match(page, /const steamEnabled = !isMinecraft && !isBedrock;/);
  assert.match(page, /useNodeDeployData\(activeNodeId, catalogSignal, steamEnabled, contextKey\)/);
  assert.match(page, /useMinecraftEnvironment\(isMinecraft \? activeNodeId : ''\)/);
  assert.match(page, /useBedrockEnvironment\(isBedrock \? activeNodeId : ''\)/);
  assert.match(page, /key=\{`bedrock:\$\{selectedNode\.id\}`\}/);
});

test('默认草稿：与后端默认值一致，EULA 默认未勾选', () => {
  const base = defaultBedrockDraft(NODE_ID);
  assert.equal(base.nodeId, NODE_ID);
  assert.equal(base.instanceName, MINECRAFT_BEDROCK_DEFAULT_NAME);
  assert.equal(base.acceptEula, false);
  assert.equal(base.mode, 'pty');
  assert.equal(base.dockerImageKey, '');
  assert.deepEqual(base.settings, {
    serverName: 'Dedicated Server',
    levelName: 'Bedrock level',
    gamemode: 'survival',
    difficulty: 'easy',
    maxPlayers: 10,
    serverPort: 19132,
    serverPortV6: 19133,
    transport: 'nethernet',
    onlineMode: true,
    allowCheats: false,
    allowList: false,
    enableLanVisibility: false,
  });
  assert.notEqual(base.settings, MINECRAFT_BEDROCK_DEFAULT_SETTINGS);
  assert.equal(BEDROCK_GAMEMODES.length, 3);
  assert.equal(BEDROCK_DIFFICULTIES.length, 4);
  assert.equal(BEDROCK_TRANSPORTS.length, 2);
  assert.match(BEDROCK_SETTINGS_NOTICE, /12 项/);
});

test('环境状态回归：首次失败与错节点也绑定当前 key，换节点不显示旧结果', () => {
  let state = { phase: 'idle' };
  state = bedrockEnvironmentLoadingState(state, 'node-a');
  assert.equal(state.dataKey, 'node-a');
  assert.equal(state.data, undefined);

  // 第一次请求就失败：此前 dataKey 为空，也必须能在 node-a 下显示错误而非永远 loading
  state = bedrockEnvironmentErrorState(state, 'node-a', '目标节点离线');
  assert.equal(state.dataKey, 'node-a');
  assert.equal(state.phase, 'error');
  const visibleError = bedrockEnvironmentVisibleState(state, 'node-a');
  assert.equal(visibleError.phase, 'error');
  assert.equal(visibleError.error, '目标节点离线');
  assert.equal(visibleError.environment, undefined);

  // 回执编号不符走同一错误状态，也保留当前请求 key
  let mismatch = bedrockEnvironmentLoadingState({ phase: 'idle' }, 'node-a');
  mismatch = bedrockEnvironmentErrorState(mismatch, 'node-a', '节点返回的环境编号与目标节点不一致');
  assert.equal(bedrockEnvironmentVisibleState(mismatch, 'node-a').phase, 'error');
  assert.match(bedrockEnvironmentVisibleState(mismatch, 'node-a').error, /不一致/);

  // 切到 node-b 后，旧节点的错误/数据都不可见，当帧进入 loading
  const visibleOther = bedrockEnvironmentVisibleState(state, 'node-b');
  assert.equal(visibleOther.phase, 'loading');
  assert.equal(visibleOther.environment, undefined);
  assert.equal(visibleOther.error, undefined);
  assert.deepEqual(bedrockEnvironmentVisibleState(state, ''), {
    environment: undefined,
    phase: 'idle',
    error: undefined,
  });

  // 同一节点刷新：旧数据可标记为过期展示，但错误阶段不可用于可信判断
  let refresh = bedrockEnvironmentLoadingState(
    { phase: 'ready', data: VALID_ENV, dataKey: 'node-a' },
    'node-a',
  );
  assert.equal(refresh.dataKey, 'node-a');
  assert.equal(refresh.data, VALID_ENV);
  refresh = bedrockEnvironmentErrorState(refresh, 'node-a', '刷新失败');
  const stale = bedrockEnvironmentVisibleState(refresh, 'node-a');
  assert.equal(stale.phase, 'error');
  assert.equal(stale.environment, VALID_ENV);
  assert.equal(bedrockEnvironmentTrusted(stale.environment, stale.phase, 'node-a'), false);

  // 另一节点的旧成功数据绝不能变成当前节点的 loading 数据
  const foreign = bedrockEnvironmentLoadingState(
    { phase: 'ready', data: VALID_ENV, dataKey: 'node-a' },
    'node-b',
  );
  assert.equal(foreign.dataKey, 'node-b');
  assert.equal(foreign.data, undefined);
});

test('环境投影：等待/检测中/未就绪/失败/就绪与来源节点可信判断', () => {
  assert.equal(bedrockEnvironmentView(undefined, 'idle').status, 'idle');
  assert.equal(bedrockEnvironmentView(undefined, 'loading').status, 'loading');
  assert.equal(bedrockEnvironmentView(undefined, 'error', '读取失败').status, 'error');
  assert.equal(
    bedrockEnvironmentView({ ...VALID_ENV, ready: false, blockers: [{ code: 'nodeOffline', message: '节点离线' }] }, 'ready').status,
    'notReady',
  );
  assert.equal(bedrockEnvironmentView(VALID_ENV, 'ready').status, 'ready');
  assert.match(bedrockEnvironmentView(VALID_ENV, 'ready').description, /通用控制台（PTY）/);
  assert.match(bedrockEnvironmentView(VALID_ENV, 'ready').description, /Docker 容器/);
  assert.equal(bedrockEnvironmentView(VALID_ENV, 'loading').status, 'loading');
  assert.match(bedrockPlatformText(VALID_ENV), /linux\/x86_64/);

  // 旧面板省略 modes：读取成功也不当作 PTY 可用，直接提示更新面板
  const legacy = { ...VALID_ENV, modes: undefined, dockerImages: undefined };
  const legacyView = bedrockEnvironmentView(legacy, 'ready');
  assert.equal(legacyView.status, 'notReady');
  assert.match(legacyView.headline, /版本过旧|面板/);
  assert.match(legacyView.description, /更新面板/);
  assert.match(legacyView.description, /不会按旧方式提交/);
  assert.equal(bedrockRunModesDeclared(legacy), false);
  assert.equal(bedrockEnvironmentRunnable(legacy), false);
  assert.equal(bedrockEnvironmentTrusted(legacy, 'ready', NODE_ID), true);
  assert.equal(bedrockEnvironmentView({ ...VALID_ENV, modes: [] }, 'ready').status, 'notReady');
  assert.equal(bedrockEnvironmentRunnable({ ...VALID_ENV, modes: [] }), false);
  assert.equal(bedrockEnvironmentRunnable(VALID_ENV), true);

  assert.equal(bedrockEnvironmentTrusted(VALID_ENV, 'ready', NODE_ID), true);
  assert.equal(bedrockEnvironmentTrusted(VALID_ENV, 'loading', NODE_ID), false);
  assert.equal(bedrockEnvironmentTrusted(VALID_ENV, 'error', NODE_ID), false);
  assert.equal(bedrockEnvironmentTrusted(VALID_ENV, 'ready', 'node-other'), false);
  assert.equal(bedrockEnvironmentTrusted({ ...VALID_ENV, ready: false }, 'ready', NODE_ID), false);
  assert.equal(bedrockEnvironmentTrusted({ ...VALID_ENV, nodeId: '' }, 'ready', NODE_ID), false);
});

test('运行方式解析：默认 PTY，缺 PTY 不自动切换，旧面板不声称支持', () => {
  assert.deepEqual(bedrockRunModes(VALID_ENV), ['pty', 'docker']);
  assert.deepEqual(bedrockRunModes({ ...VALID_ENV, modes: ['docker', 'unknown', 'docker', 'pty'] }), [
    'pty',
    'docker',
  ]);
  assert.deepEqual(bedrockRunModes({ ...VALID_ENV, modes: undefined }), []);
  assert.equal(bedrockModeLabel('pty'), '通用控制台（PTY）');
  assert.equal(bedrockModeLabel('docker'), 'Docker 容器');
  assert.match(bedrockRunnerModesText({ ...VALID_ENV, modes: undefined }), /旧版面板/);
  assert.equal(bedrockRunnerModesText({ ...VALID_ENV, modes: ['pty'] }), '通用控制台（PTY）');
  assert.equal(bedrockRunnerModesText({ ...VALID_ENV, modes: ['docker'] }), 'Docker 容器');

  // Windows/Linux 只要节点声明 PTY，就以 PTY 为默认可提交方式
  const windows = resolveBedrockRunner({
    environment: { ...VALID_ENV, platform: 'windows', modes: ['pty'], dockerImages: [] },
  });
  assert.equal(windows.mode, 'pty');
  assert.equal(windows.modeAvailable, true);
  assert.equal(windows.ready, true);
  assert.equal(windows.docker, undefined);
  assert.equal(windows.requirement, undefined);

  // 只有 Docker 时默认仍是 PTY：不自动切换，提示用户手动选并确认镜像
  const dockerOnlyEnv = {
    ...VALID_ENV,
    modes: ['docker'],
    dockerImages: [BEDROCK_IMAGE],
  };
  const dockerOnlyDefault = resolveBedrockRunner({ environment: dockerOnlyEnv });
  assert.equal(dockerOnlyDefault.mode, 'pty');
  assert.equal(dockerOnlyDefault.modeAvailable, false);
  assert.equal(dockerOnlyDefault.ready, false);
  assert.match(dockerOnlyDefault.requirement ?? '', /请手动选择运行方式/);

  const manualDocker = resolveBedrockRunner({ environment: dockerOnlyEnv, mode: 'docker' });
  assert.equal(manualDocker.mode, 'docker');
  assert.equal(manualDocker.modeAvailable, true);
  assert.equal(manualDocker.ready, true);
  assert.equal(manualDocker.docker?.image?.id, 'minecraft-bedrock');
  assert.equal(manualDocker.docker?.explicit, false);

  // Linux 节点有 Docker 方式但没有可用镜像：Docker 可选但必须阻止提交并引导环境管理
  const dockerNoImage = resolveBedrockRunner({
    environment: {
      ...VALID_ENV,
      dockerImages: [],
      dockerReason: '未核实可用的基岩版 Docker 镜像，请在此节点的环境管理安装或核验镜像后重新检测',
    },
    mode: 'docker',
  });
  assert.equal(dockerNoImage.modeAvailable, true);
  assert.equal(dockerNoImage.ready, false);
  assert.match(dockerNoImage.requirement ?? '', /未核实可用/);
  assert.match(dockerNoImage.requirement ?? '', /环境管理/);
  assert.match(dockerNoImage.requirement ?? '', /重新检测/);
  // 同一节点 PTY 仍可用时，默认 PTY 不受 Docker 镜像缺失影响
  assert.equal(
    resolveBedrockRunner({
      environment: { ...VALID_ENV, dockerImages: [], dockerReason: '未安装镜像' },
    }).ready,
    true,
  );

  // 未声明 Docker 的节点（例如 Windows）不能提交 Docker
  const noDockerMode = resolveBedrockRunner({
    environment: { ...VALID_ENV, platform: 'windows', modes: ['pty'], dockerImages: [BEDROCK_IMAGE] },
    mode: 'docker',
  });
  assert.equal(noDockerMode.ready, false);
  assert.equal(noDockerMode.modeAvailable, false);
  assert.match(noDockerMode.requirement ?? '', /未声明支持 Docker/);

  // Linux 容器节点仅声明 PTY、没有 Docker 方式与镜像：保持 PTY 可用，不按 OS 推断 Docker
  const linuxPtyOnly = resolveBedrockRunner({
    environment: {
      ...VALID_ENV,
      platform: 'linux',
      modes: ['pty'],
      dockerImages: [],
      dockerReason: '容器内不提供 Docker',
    },
  });
  assert.equal(linuxPtyOnly.mode, 'pty');
  assert.equal(linuxPtyOnly.modeAvailable, true);
  assert.equal(linuxPtyOnly.ready, true);
  assert.equal(linuxPtyOnly.docker, undefined);

  // 旧面板没有 modes：不声称 PTY，给出更新提示；modes 为空同样不放行
  const legacy = resolveBedrockRunner({
    environment: { ...VALID_ENV, modes: undefined, dockerImages: undefined },
  });
  assert.equal(legacy.modesDeclared, false);
  assert.equal(legacy.ready, false);
  assert.match(legacy.requirement ?? '', /旧版接口/);
  assert.match(legacy.requirement ?? '', /不会把旧环境当作支持 PTY/);
  const empty = resolveBedrockRunner({ environment: { ...VALID_ENV, modes: [] } });
  assert.equal(empty.ready, false);
  assert.match(empty.requirement ?? '', /没有声明可用的运行方式/);
});

test('Docker 镜像选择：无镜像引导、单镜像自动采用、双镜像显式选择、旧确认失效', () => {
  const none = resolveBedrockDockerImage({
    images: [],
    dockerReason: '未核实可用的基岩版 Docker 镜像，请在此节点的环境管理安装或核验镜像后重新检测',
  });
  assert.equal(none.candidates.length, 0);
  assert.equal(none.image, undefined);
  assert.equal(none.key, '');
  assert.match(none.requirement ?? '', /未核实可用/);
  assert.match(none.requirement ?? '', /环境管理/);
  assert.match(none.requirement ?? '', /重新检测/);
  assert.match(resolveBedrockDockerImage({}).requirement ?? '', /没有已核验可用/);

  const single = resolveBedrockDockerImage({ images: [BEDROCK_IMAGE] });
  assert.equal(single.image?.id, 'minecraft-bedrock');
  assert.equal(single.image?.imageId, BEDROCK_IMAGE_SHA);
  assert.equal(single.key, `minecraft-bedrock|${BEDROCK_IMAGE_SHA}`);
  assert.equal(single.explicit, false);
  assert.equal(single.invalidated, false);
  assert.equal(single.requirement, undefined);

  const dual = [BEDROCK_IMAGE, STEAM_IMAGE];
  const unpicked = resolveBedrockDockerImage({ images: dual });
  assert.equal(unpicked.image, undefined);
  assert.equal(unpicked.key, '');
  assert.equal(unpicked.candidates.length, 2);
  assert.match(unpicked.requirement ?? '', /2 个可用镜像/);
  assert.match(unpicked.requirement ?? '', /明确选择/);
  const pickedSteam = resolveBedrockDockerImage({
    images: dual,
    choiceKey: `steam-games|${OTHER_IMAGE_SHA}`,
  });
  assert.equal(pickedSteam.image?.id, 'steam-games');
  assert.equal(pickedSteam.explicit, true);
  assert.equal(pickedSteam.requirement, undefined);

  // 同标签指向新构建：即使用户曾确认过，也必须重新确认；唯一候选也不能静默沿用
  const oldKey = `minecraft-bedrock|${BEDROCK_IMAGE_SHA}`;
  const rebuilt = { ...BEDROCK_IMAGE, imageId: OTHER_IMAGE_SHA };
  const stale = resolveBedrockDockerImage({ images: [rebuilt], choiceKey: oldKey });
  assert.equal(stale.image, undefined);
  assert.equal(stale.key, '');
  assert.equal(stale.invalidated, true);
  assert.match(stale.requirement ?? '', /重新确认/);
  assert.match(stale.requirement ?? '', /需重新确认并生成新的操作编号/);
  const refreshed = resolveBedrockDockerImage({ images: [rebuilt], needsConfirm: true });
  assert.equal(refreshed.image, undefined);
  assert.equal(refreshed.invalidated, true);
  assert.match(refreshed.requirement ?? '', /重新确认/);
  const removed = resolveBedrockDockerImage({ images: [STEAM_IMAGE], choiceKey: oldKey });
  assert.equal(removed.image, undefined);
  assert.equal(removed.invalidated, true);

  // 选择失效后再次明确点击新镜像可以恢复
  const reconfirmed = resolveBedrockDockerImage({
    images: [rebuilt],
    choiceKey: `minecraft-bedrock|${OTHER_IMAGE_SHA}`,
  });
  assert.equal(reconfirmed.image?.imageId, OTHER_IMAGE_SHA);
  assert.equal(reconfirmed.explicit, true);
  assert.equal(reconfirmed.requirement, undefined);
});

test('Docker 镜像规范化：过滤未知目录项、短 ID 与重复项；签名不受顺序影响', () => {
  const uppercaseSha = `sha256:${'A'.repeat(64)}`;
  const messy = [
    null,
    { ...BEDROCK_IMAGE, id: 'minecraft-java' },
    { ...BEDROCK_IMAGE, imageId: 'sha256:abc' },
    { ...BEDROCK_IMAGE, imageId: 'a'.repeat(64) },
    { ...BEDROCK_IMAGE, imageId: uppercaseSha },
    { ...STEAM_IMAGE, name: '', reference: '' },
    { ...STEAM_IMAGE, imageId: BEDROCK_IMAGE_SHA },
  ];
  const normalized = bedrockDockerImages(messy);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].id, 'minecraft-bedrock');
  assert.equal(normalized[0].imageId, uppercaseSha);
  assert.equal(normalized[0].key, `minecraft-bedrock|${BEDROCK_IMAGE_SHA}`);
  assert.equal(normalized[1].id, 'steam-games');
  assert.equal(normalized[1].imageId, OTHER_IMAGE_SHA);
  assert.equal(normalized[1].name, 'steam-games');
  assert.equal(normalized[1].reference, '');

  assert.equal(
    bedrockDockerImageSignature(messy),
    bedrockDockerImageSignature([normalized[1], normalized[0]]),
  );
  assert.notEqual(
    bedrockDockerImageSignature([BEDROCK_IMAGE, STEAM_IMAGE]),
    bedrockDockerImageSignature([{ ...BEDROCK_IMAGE, imageId: OTHER_IMAGE_SHA }, STEAM_IMAGE]),
  );
  assert.equal(bedrockDockerImageSignature([]), '');
});

test('稳定版可信：节点、渠道、来源、版本格式与带架构平台必须同时匹配', () => {
  assert.equal(bedrockCatalogTrusted(VALID_CATALOG, 'ready', NODE_ID, 'linux'), true);
  assert.equal(bedrockPlatformText(VALID_ENV), 'linux/x86_64');
  assert.equal(bedrockCatalogTrusted(VALID_CATALOG, 'loading', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted(VALID_CATALOG, 'error', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, nodeId: 'other' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted(VALID_CATALOG, 'ready', 'other', 'linux'), false);
  assert.equal(bedrockCatalogTrusted(VALID_CATALOG, 'ready', NODE_ID, 'windows'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, platform: 'linux' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, platform: 'linux-x86_64' }, 'ready', NODE_ID, 'arm64'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, edition: 'java' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, channel: 'preview' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, source: 'thirdparty' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, serverVersion: '' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted({ ...VALID_CATALOG, serverVersion: 'v1.21' }, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockCatalogTrusted(undefined, 'ready', NODE_ID, 'linux'), false);
  assert.equal(bedrockSourceText('mojang'), 'Mojang 官方');
  assert.equal(bedrockSourceText('unknown-source'), 'unknown-source');
});

test('EULA 链接固定为后端核实的官方地址，不采用目录返回的任意域名', () => {
  assert.equal(MINECRAFT_BEDROCK_EULA_URL, 'https://www.minecraft.net/eula');
  assert.equal(bedrockEulaUrl(), 'https://www.minecraft.net/eula');
  const component = readFileSync(
    new URL('../src/pages/deployments/BedrockServerStep.tsx', import.meta.url),
    'utf8',
  );
  assert.match(component, /const eulaUrl = bedrockEulaUrl\(\);/);
  assert.doesNotMatch(component, /bedrockEulaUrl\(trustedCatalog\)/);
  assert.doesNotMatch(component, /trustedCatalog\.eulaUrl/);
});

test('设置校验：覆盖 12 项中的所有约束及枚举', () => {
  const base = { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS };
  assert.deepEqual(bedrockSettingErrors(base), {});
  assert.equal(validateBedrockSettings(base), undefined);
  assert.equal(bedrockSettingErrors({ ...base, serverName: '名称;注入' }).serverName !== undefined, true);
  assert.equal(bedrockSettingErrors({ ...base, serverName: 'a\nb' }).serverName !== undefined, true);
  assert.equal(bedrockSettingErrors({ ...base, serverName: '服'.repeat(22) }).serverName !== undefined, true);
  assert.equal(bedrockSettingErrors({ ...base, serverName: 'x'.repeat(64) }).serverName, undefined);
  for (const bad of ['', '.', '..', 'a/b', 'a;b', '世界', 'x'.repeat(65)]) {
    assert.ok(bedrockSettingErrors({ ...base, levelName: bad }).levelName !== undefined, `应拒绝世界名 ${bad}`);
  }
  assert.equal(bedrockSettingErrors({ ...base, levelName: 'My World_1-test' }).levelName, undefined);
  assert.ok(bedrockSettingErrors({ ...base, gamemode: 'hardcore' }).gamemode !== undefined);
  assert.ok(bedrockSettingErrors({ ...base, difficulty: 'unknown' }).difficulty !== undefined);
  assert.ok(bedrockSettingErrors({ ...base, transport: 'tcp' }).transport !== undefined);
  for (const bad of [0, 1001, 1.5, Number.NaN]) {
    assert.ok(bedrockSettingErrors({ ...base, maxPlayers: bad }).maxPlayers !== undefined);
  }
  for (const key of ['serverPort', 'serverPortV6']) {
    for (const bad of [0, 65536, 15.5, Number.NaN]) {
      assert.ok(bedrockSettingErrors({ ...base, [key]: bad })[key] !== undefined);
    }
    assert.equal(bedrockSettingErrors({ ...base, [key]: 1 })[key], undefined);
    assert.equal(bedrockSettingErrors({ ...base, [key]: 65535 })[key], undefined);
  }
  assert.equal(bedrockSettingErrors({ ...base, maxPlayers: 1 }).maxPlayers, undefined);
  assert.equal(bedrockSettingErrors({ ...base, maxPlayers: 1000 }).maxPlayers, undefined);
});

test('实例名、目录与版本校验：与 Java 共用路径规则，版本只接受稳定号格式', () => {
  assert.equal(validateBedrockName('Bedrock 生存服'), undefined);
  assert.ok(validateBedrockName('   ') !== undefined);
  assert.ok(validateBedrockName('服'.repeat(22)) !== undefined);
  assert.ok(validateBedrockName('a\u0000b') !== undefined);

  assert.equal(validateBedrockDirectory('/srv/gsm/bedrock', 'host', 'linux'), undefined);
  assert.ok(validateBedrockDirectory('/', 'host', 'linux') !== undefined);
  assert.ok(validateBedrockDirectory('/srv/../other', 'host', 'linux') !== undefined);
  assert.equal(validateBedrockDirectory('C:\\GSM\\bedrock', 'host', 'windows'), undefined);
  assert.ok(validateBedrockDirectory('relative/path', 'host', 'linux') !== undefined);
  assert.equal(validateBedrockDirectory('/bedrock', 'file', 'linux'), undefined);
  assert.ok(validateBedrockDirectory('/a/../b', 'file', 'linux') !== undefined);

  assert.equal(validateBedrockVersion(STABLE_VERSION), undefined);
  assert.ok(validateBedrockVersion('') !== undefined);
  assert.ok(validateBedrockVersion('v1.21.90') !== undefined);
  assert.ok(validateBedrockVersion('1.21 preview') !== undefined);
});

test('默认目录沿用节点选项：Linux 授权根用 / 路径与代次，Windows 用宿主建议', () => {
  const linux = bedrockDirectorySuggestion({
    nodeId: NODE_ID,
    basePath: '/srv/gsm-root',
    hostBasePath: '/srv/gsm-root',
    directoryGeneration: 'gen-root-1',
    suggestedPath: '/srv/gsm-root/req-host',
    suggestedFilePath: '/req-virtual',
    requestId: 'req-virtual',
    directoryPreview: true,
    directoryBinding: true,
    os: 'linux',
    fileRoot: '/',
    modes: ['native'],
    limits: [],
    udp: false,
    env: false,
    workingDir: false,
    gracefulStop: true,
    forceStop: true,
    stopOnStdinEof: false,
    images: [],
    reasons: [],
  });
  assert.deepEqual(linux, { directory: '/req-virtual', view: 'file', generation: 'gen-root-1' });
  const windows = bedrockDirectorySuggestion({
    nodeId: NODE_ID,
    basePath: 'D:\\GSM',
    suggestedPath: 'D:\\GSM\\req',
    os: 'windows',
    modes: ['native'],
    limits: [],
    udp: false,
    env: false,
    workingDir: false,
    gracefulStop: true,
    forceStop: true,
    stopOnStdinEof: false,
    images: [],
    reasons: [],
  });
  assert.deepEqual(windows, { directory: 'D:\\GSM\\req', view: 'host' });
});

test('请求载荷：settings 十二项齐全，宿主/文件视图按契约互斥', () => {
  const host = buildInput();
  assert.equal(host.error, undefined);
  assert.equal(host.input.requestId, REQUEST_ID);
  assert.equal(host.input.nodeId, NODE_ID);
  assert.equal(host.input.instanceName, 'Bedrock 生存服');
  assert.equal(host.input.directory, '/srv/gsm/bedrock');
  assert.equal(host.input.serverVersion, STABLE_VERSION);
  assert.equal(host.input.acceptEula, true);
  assert.equal(host.input.mode, 'pty');
  assert.equal('imageId' in host.input, false);
  assert.equal('expectedImageId' in host.input, false);
  assert.equal('directoryView' in host.input, false);
  assert.equal('directoryGeneration' in host.input, false);
  assert.equal(Object.keys(host.input.settings).length, 12);
  assert.deepEqual(host.input.settings, MINECRAFT_BEDROCK_DEFAULT_SETTINGS);
  assert.equal('javaPath' in host.input, false);
  assert.equal('runtime' in host.input, false);
  assert.equal('memory' in host.input, false);
  assert.equal('image' in host.input, false);

  const file = buildInput({
    directory: '/bedrock-data',
    directoryView: 'file',
    directoryGeneration: 'gen-2',
  });
  assert.equal(file.error, undefined);
  assert.equal(file.input.directory, '/bedrock-data');
  assert.equal(file.input.directoryView, 'file');
  assert.equal(file.input.directoryGeneration, 'gen-2');

  const trimmedHost = buildInput({ directory: '  /srv/gsm/bedrock  ', instanceName: '  Bedrock 生存服  ' });
  assert.equal(trimmedHost.input.directory, '/srv/gsm/bedrock');
  assert.equal(trimmedHost.input.instanceName, 'Bedrock 生存服');
});

test('运行方式载荷：PTY 只发 mode，Docker 始终发送目录项 ID 与完整镜像 ID', () => {
  // 即使草稿里留有镜像解析结果，PTY 也只提交 mode，不带 Docker 专属字段
  const pty = buildInput({ mode: 'pty', dockerImage: BEDROCK_IMAGE });
  assert.equal(pty.error, undefined);
  assert.equal(pty.input.mode, 'pty');
  assert.equal('imageId' in pty.input, false);
  assert.equal('expectedImageId' in pty.input, false);

  const docker = buildInput({ mode: 'docker', dockerImage: BEDROCK_IMAGE });
  assert.equal(docker.error, undefined);
  assert.equal(docker.input.mode, 'docker');
  // imageId 是镜像目录项 ID，expectedImageId 是完整 SHA-256，两者不能互换
  assert.equal(docker.input.imageId, 'minecraft-bedrock');
  assert.equal(docker.input.expectedImageId, BEDROCK_IMAGE_SHA);
  assert.notEqual(docker.input.imageId, docker.input.expectedImageId);
  assert.equal(docker.input.settings.serverPort, MINECRAFT_BEDROCK_DEFAULT_SETTINGS.serverPort);

  const steamDocker = buildInput({ mode: 'docker', dockerImage: STEAM_IMAGE });
  assert.equal(steamDocker.error, undefined);
  assert.equal(steamDocker.input.imageId, 'steam-games');
  assert.equal(steamDocker.input.expectedImageId, OTHER_IMAGE_SHA);

  const invalidCases = [
    [{ mode: 'docker' }, /已核验可用的镜像/],
    [{ mode: 'docker', dockerImage: { ...BEDROCK_IMAGE, imageId: 'sha256:abc' } }, /已核验可用的镜像/],
    [{ mode: 'docker', dockerImage: { ...BEDROCK_IMAGE, imageId: '' } }, /已核验可用的镜像/],
    [{ mode: 'docker', dockerImage: { ...BEDROCK_IMAGE, id: 'minecraft-java' } }, /已核验可用的镜像/],
    [{ mode: 'native' }, /运行方式/],
    [{ mode: undefined }, /运行方式/],
  ];
  for (const [overrides, pattern] of invalidCases) {
    const built = buildInput(overrides);
    assert.equal(built.input, undefined);
    assert.match(built.error ?? '', pattern);
  }
});

test('请求载荷：缺少 EULA、版本、有效目录、稳定号或任意非法设置时不生成请求', () => {
  const cases = [
    [{ acceptEula: false }, /EULA/],
    [{ serverVersion: '' }, /稳定版/],
    [{ serverVersion: 'preview' }, /版本号/],
    [{ directory: '/' }, /根目录/],
    [{ directory: '/a/../b' }, /上级目录/],
    [{ directoryView: 'file', directory: '/bedrock', directoryGeneration: '' }, /授权代次/],
    [{ nodeId: '' }, /目标节点/],
    [{ instanceName: '   ' }, /实例名称/],
    [{ requestId: '' }, /操作编号/],
    [{ settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS, serverName: 'a;b' } }, /服务器名称/],
    [{ settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS, serverPortV6: 0 } }, /IPv6/],
    [{ settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS, maxPlayers: 1001 } }, /最大玩家数/],
    [{ settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS, difficulty: 'impossible' } }, /难度/],
  ];
  for (const [overrides, pattern] of cases) {
    const built = buildInput(overrides);
    assert.equal(built.input, undefined);
    assert.match(built.error ?? '', pattern);
  }
});

test('请求指纹：节点、目录、版本、运行方式、镜像、EULA 及十二项设置任一变化都需换号', () => {
  const base = buildInput().input;
  const baseline = bedrockFingerprint(base);
  assert.equal(baseline, bedrockFingerprint({ ...base, requestId: 'another-request' }));

  const variations = [
    { ...base, nodeId: 'node-2' },
    { ...base, instanceName: '另一个名字' },
    { ...base, directory: '/srv/gsm/other' },
    { ...base, directoryView: 'file', directoryGeneration: 'gen-2' },
    { ...base, serverVersion: '1.21.91.0' },
    { ...base, settings: { ...base.settings, serverName: 'Other Server' } },
    { ...base, settings: { ...base.settings, levelName: 'Other level' } },
    { ...base, settings: { ...base.settings, gamemode: 'creative' } },
    { ...base, settings: { ...base.settings, difficulty: 'hard' } },
    { ...base, settings: { ...base.settings, maxPlayers: 20 } },
    { ...base, settings: { ...base.settings, serverPort: 19134 } },
    { ...base, settings: { ...base.settings, serverPortV6: 19135 } },
    { ...base, settings: { ...base.settings, transport: 'raknet' } },
    { ...base, settings: { ...base.settings, onlineMode: false } },
    { ...base, settings: { ...base.settings, allowCheats: true } },
    { ...base, settings: { ...base.settings, allowList: true } },
    { ...base, settings: { ...base.settings, enableLanVisibility: true } },
  ];
  for (const variation of variations) {
    assert.notEqual(bedrockFingerprint(variation), baseline);
  }

  const dockerBase = buildInput({ mode: 'docker', dockerImage: BEDROCK_IMAGE }).input;
  const dockerBaseline = bedrockFingerprint(dockerBase);
  assert.notEqual(dockerBaseline, baseline);
  assert.notEqual(
    bedrockFingerprint({ ...dockerBase, imageId: 'steam-games' }),
    dockerBaseline,
  );
  assert.notEqual(
    bedrockFingerprint({ ...dockerBase, expectedImageId: OTHER_IMAGE_SHA }),
    dockerBaseline,
  );
  assert.equal(
    bedrockFingerprint({ ...dockerBase, requestId: 'another-request' }),
    dockerBaseline,
  );
});

test('提交准备：先取真实候选号再组装，相同输入沿用原号、输入变化才换号', () => {
  const generator = idGenerator();
  const first = buildBedrockSubmission(submission(), null, generator.createId);
  assert.equal(first.error, undefined);
  assert.ok(first.input !== undefined && first.request !== undefined);
  assert.equal(first.request.id, first.input.requestId);
  assert.match(first.input.requestId, /^[0-9a-f-]{36}$/);
  assert.match(first.input.requestId, /^00000000-0000-4000-8000-000000000001$/);
  assert.equal(generator.count(), 1);

  // 同一输入沿用同一个号，不再新取 UUID
  const same = buildBedrockSubmission(submission(), first.request, generator.createId);
  assert.equal(same.error, undefined);
  assert.equal(same.input.requestId, first.input.requestId);
  assert.equal(same.request.id, first.request.id);
  assert.equal(generator.count(), 1);

  // 任一设置变化：同一次提交尝试不能换号，下次新输入必须换新号
  const changed = buildBedrockSubmission(
    submission({ settings: { ...MINECRAFT_BEDROCK_DEFAULT_SETTINGS, allowCheats: true } }),
    first.request,
    generator.createId,
  );
  assert.equal(changed.error, undefined);
  assert.notEqual(changed.request.id, first.request.id);
  assert.equal(changed.input.requestId, changed.request.id);
  assert.equal(generator.count(), 2);

  // 非法草稿不会生成可提交请求或更新引用
  const invalid = buildBedrockSubmission(submission({ acceptEula: false }), null, generator.createId);
  assert.equal(invalid.input, undefined);
  assert.match(invalid.error, /EULA/);
  assert.equal(invalid.request, undefined);

  // 旧状态若只有空号也不复用空串
  const recovered = buildBedrockSubmission(submission(), { id: '  ', fingerprint: 'old' }, generator.createId);
  assert.notEqual(recovered.input.requestId.trim(), '');
  assert.equal(recovered.input.requestId, recovered.request.id);
});

test('提交准备：切换方式、镜像目录项 ID 或同标签新构建都换新号，同输入沿用原号', () => {
  const generator = idGenerator();
  const pty = buildBedrockSubmission(submission(), null, generator.createId);
  const ptyAgain = buildBedrockSubmission(submission(), pty.request, generator.createId);
  assert.equal(ptyAgain.request?.id, pty.request?.id);
  assert.equal(generator.count(), 1);

  const dockerA = buildBedrockSubmission(
    submission({ mode: 'docker', dockerImage: BEDROCK_IMAGE }),
    pty.request,
    generator.createId,
  );
  assert.equal(dockerA.error, undefined);
  assert.notEqual(dockerA.request?.id, pty.request?.id);
  assert.equal(dockerA.input?.imageId, 'minecraft-bedrock');
  assert.equal(dockerA.input?.expectedImageId, BEDROCK_IMAGE_SHA);
  const dockerAAgain = buildBedrockSubmission(
    submission({ mode: 'docker', dockerImage: BEDROCK_IMAGE }),
    dockerA.request,
    generator.createId,
  );
  assert.equal(dockerAAgain.request?.id, dockerA.request?.id);
  assert.equal(generator.count(), 2);

  // 同标签指向新构建：expectedImageId 变化必须换号
  const dockerRebuilt = buildBedrockSubmission(
    submission({ mode: 'docker', dockerImage: { ...BEDROCK_IMAGE, imageId: OTHER_IMAGE_SHA } }),
    dockerA.request,
    generator.createId,
  );
  assert.notEqual(dockerRebuilt.request?.id, dockerA.request?.id);
  assert.notEqual(dockerRebuilt.input?.expectedImageId, dockerA.input?.expectedImageId);
  assert.equal(generator.count(), 3);

  // 换镜像目录项 ID 必须换号
  const dockerOtherCatalog = buildBedrockSubmission(
    submission({ mode: 'docker', dockerImage: STEAM_IMAGE }),
    dockerA.request,
    generator.createId,
  );
  assert.notEqual(dockerOtherCatalog.request?.id, dockerA.request?.id);
  assert.equal(dockerOtherCatalog.input?.imageId, 'steam-games');
  assert.equal(generator.count(), 4);

  // 切回 PTY 也不复用最初 PTY 的旧号；当前确认已变化
  const ptyBack = buildBedrockSubmission(submission(), dockerA.request, generator.createId);
  assert.notEqual(ptyBack.request?.id, pty.request?.id);
  assert.notEqual(ptyBack.request?.id, dockerA.request?.id);
  assert.equal(ptyBack.input?.mode, 'pty');
  assert.equal(generator.count(), 5);

  // 换节点后请求对象沿用也要换号
  const otherNode = buildBedrockSubmission(
    submission({ nodeId: 'node-2' }),
    pty.request,
    generator.createId,
  );
  assert.notEqual(otherNode.request?.id, pty.request?.id);
  assert.equal(generator.count(), 6);
});

test('受理结果不确定：所有 5xx（含 504）与网络异常均冻结，只有确定 4xx 允许修正重提', () => {
  for (const status of [null, 0, 500, 501, 502, 503, 504, 520, 599]) {
    assert.equal(bedrockSubmitFailureUncertain(status), true, `状态 ${status} 应按不确定处理`);
  }
  for (const status of [400, 401, 403, 404, 409, 412, 422]) {
    assert.equal(bedrockSubmitFailureUncertain(status), false, `状态 ${status} 是确定拒绝`);
  }
});

test('回执身份与成功判定：operationId、nodeId 不符不算受理，缺实例编号不算完成', () => {
  assert.equal(bedrockReceiptMatches({ operationId: REQUEST_ID, nodeId: NODE_ID }, REQUEST_ID, NODE_ID), true);
  assert.equal(bedrockReceiptMatches({ operationId: 'other', nodeId: NODE_ID }, REQUEST_ID, NODE_ID), false);
  assert.equal(bedrockReceiptMatches({ operationId: REQUEST_ID, nodeId: 'other' }, REQUEST_ID, NODE_ID), false);
  assert.equal(bedrockReceiptMatches({ operationId: '', nodeId: NODE_ID }, REQUEST_ID, NODE_ID), false);
  assert.equal(bedrockReceiptMatches({ operationId: REQUEST_ID, nodeId: '' }, REQUEST_ID, NODE_ID), false);
  assert.equal(bedrockReceiptMatches({ operationId: REQUEST_ID, nodeId: NODE_ID }, '', NODE_ID), false);

  assert.equal(bedrockAcceptedSucceeded({ phase: 'succeeded', instanceId: 'instance-1' }), true);
  assert.equal(bedrockAcceptedSucceeded({ phase: 'succeeded', instanceId: '' }), false);
  assert.equal(bedrockAcceptedSucceeded({ phase: 'succeeded', instanceId: '   ' }), false);
  assert.equal(bedrockAcceptedSucceeded({ phase: 'running', instanceId: 'instance-1' }), false);
  assert.equal(bedrockAcceptedSucceeded({ phase: 'needsReview', instanceId: 'instance-1' }), false);
});

test('提交回执提示：按阶段区分，不把受理/未知/缺实例编号说成成功', () => {
  const accepted = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: 'pending' }, 'Bedrock 生存服');
  assert.equal(accepted.tone, 'info');
  assert.match(accepted.text, /按原编号查看阶段与结果/);
  assert.match(accepted.text, /节点任务继续运行/);

  const failed = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: 'failed', error: '目录非空' }, 'Bedrock 生存服');
  assert.equal(failed.tone, 'danger');
  assert.match(failed.text, /目录非空/);
  assert.match(failed.text, /不要用新编号重发/);

  const cancelled = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: 'cancelled' }, 'Bedrock 生存服');
  assert.equal(cancelled.tone, 'warning');

  const review = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: 'needsReview' }, 'Bedrock 生存服');
  assert.equal(review.tone, 'warning');
  assert.match(review.text, /不因此认定节点已受理/);

  const missing = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: 'succeeded', instanceId: '' }, 'Bedrock 生存服');
  assert.equal(missing.tone, 'warning');
  assert.match(missing.title, /缺少实例编号/);
  assert.doesNotMatch(missing.text, /部署已完成/);

  const succeeded = bedrockSubmitNotice(
    { operationId: REQUEST_ID, phase: 'succeeded', instanceId: 'instance-1' },
    'Bedrock 生存服',
  );
  assert.equal(succeeded.tone, 'success');
  assert.match(succeeded.text, /实例保持停止/);
  assert.match(succeeded.text, /需手动启动/);

  const unknown = bedrockSubmitNotice({ operationId: REQUEST_ID, phase: '' }, 'Bedrock 生存服');
  assert.equal(unknown.tone, 'info');
  assert.match(unknown.text, /按原编号查看阶段与结果/);
});

test('源码约定：Bedrock 只读自身环境/稳定版，中止迟到查询，不读取 Java/JDK/Steam 信息', () => {
  const step = readFileSync(
    new URL('../src/pages/deployments/BedrockServerStep.tsx', import.meta.url),
    'utf8',
  );
  assert.match(step, /bedrockEnvironmentTrusted\(environment, environmentPhase, node\.id\)/);
  assert.match(step, /bedrockCatalogTrusted\(catalog, 'ready', node\.id, platform\)/);
  assert.match(step, /catalogAbortRef\.current\?\.abort\(\)/);
  assert.match(step, /if \(catalogGenerationRef\.current !== generation\)/);
  assert.match(step, /const catalogKey = `\$\{node\.id\}\|\$\{platform\}`;/);
  assert.match(step, /const catalogApplies = catalogState\.key === catalogKey;/);
  assert.doesNotMatch(step, /minecraftEnvironment\(/);
  assert.doesNotMatch(step, /minecraftCatalog\(/);
  assert.doesNotMatch(step, /steamAuthApi|steamcmd|pullCommand|InstanceConfigFields|PortPreview|resolveMinecraftRuntime/);
  assert.doesNotMatch(step, /javaPath|managedJdk|javaMajor|JDK_MIN|MINECRAFT_MEMORY/);
  assert.match(step, /gameDeploymentsApi\.createMinecraftBedrock/);
  assert.match(step, /Minecraft EULA/);
  assert.match(step, /resolveBedrockRunner\(/);
  assert.match(step, /bedrockEnvironmentRunnable\(environment\)/);
});

test('源码约定：Bedrock 表单暴露全部 12 项设置、默认 EULA 未勾选并使用共享目录选择', () => {
  const step = readFileSync(
    new URL('../src/pages/deployments/BedrockServerStep.tsx', import.meta.url),
    'utf8',
  );
  for (const key of [
    'serverName',
    'levelName',
    'gamemode',
    'difficulty',
    'maxPlayers',
    'serverPort',
    'serverPortV6',
    'transport',
    'onlineMode',
    'allowCheats',
    'allowList',
    'enableLanVisibility',
  ]) {
    assert.ok(step.includes(`.${key}`), `表单缺少设置字段 ${key}`);
  }
  assert.match(step, /defaultBedrockDraft\(node\.id\)/);
  assert.match(step, /<DirectoryPicker/);
  assert.match(step, /bedrockDirectorySuggestion\(options\)/);
  assert.match(step, /directoryGeneration: generation/);
  assert.match(step, /directoryView === 'file'/);
  assert.match(step, /switchDirectoryView\(/);
  assert.match(step, /acceptEula: event\.target\.checked === true/);
  assert.match(step, /实例保持停止，需手动启动/);
});

test('源码约定：UI 用真实候选号组装请求，回执身份、5xx 不确定与缺实例编号都按原号只读核对', () => {
  const step = readFileSync(
    new URL('../src/pages/deployments/BedrockServerStep.tsx', import.meta.url),
    'utf8',
  );
  // 不再先传空 requestId 再尝试赋值；准备函数由组件传入现有引用和真实 UUID 生成器
  assert.match(step, /buildBedrockSubmission\(/);
  assert.match(step, /requestRef\.current,\s*createRequestId,/);
  assert.match(step, /requestRef\.current = built\.request;/);
  assert.doesNotMatch(step, /buildBedrockInput\(/);
  assert.doesNotMatch(step, /requestId:\s*''/);

  const receiptCheckIndex = step.indexOf(
    'if (!bedrockReceiptMatches(submitted, built.input.requestId, node.id))',
  );
  const acceptedIndex = step.indexOf('setAcceptedOperation(submitted)');
  assert.ok(receiptCheckIndex > 0);
  assert.ok(acceptedIndex > receiptCheckIndex, '必须先核对回执身份再记录为受理成功');
  assert.match(step, /setUncertainOperationId\(operationId\)/);
  assert.match(step, /bedrockSubmitFailureUncertain\(error instanceof ApiError \? error\.status : null\)/);
  assert.doesNotMatch(step, /submitFailureUncertain\(/);
  assert.match(step, /acceptedOperation !== undefined && bedrockAcceptedSucceeded\(acceptedOperation\)/);
  assert.match(step, /回执缺少实例编号：不能视为部署完成/);
  assert.match(step, /本表单已冻结/);
  assert.match(step, /requestRef\.current = null;/);
  assert.match(step, /if \(!mountedRef\.current\)/);
  assert.match(step, /await onBeforeSubmit\(node\.id\)/);
  assert.match(step, /optionsPhase === 'loading'/);
  assert.match(step, /optionsPhase === 'error' && draft\.directoryView === 'file'/);
});

test('源码约定：页面接入 Bedrock 环境、目录刷新、原操作卡与帮助目录', () => {
  const page = readFileSync(
    new URL('../src/pages/deployments/GameDeployPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /bedrockEnvironmentTrusted\(/);
  assert.match(page, /bedrockEnvironmentView\(/);
  assert.match(page, /handleBedrockSubmitted/);
  assert.match(page, /handleBedrockUncertain/);
  assert.match(page, /trackOperation\(operation, context\.instanceName, context\.nodeName, 'bedrock'\)/);
  assert.match(page, /engine === 'minecraft' \|\| engine === 'bedrock'/);
  assert.match(page, /gameDeploymentsApi\.minecraftOperation/);
  assert.match(page, /\{ value: 'bedrock', label: 'Minecraft Bedrock' \}/);
  assert.match(page, /guideId=\{[\s\S]*?'minecraft-bedrock-deploy'/);

  // 头部刷新和 Bedrock 环境重检都同时重读共享目录选项，Steam 仍禁用
  const bedrockRefresh = page.match(/else if \(isBedrock\) \{([\s\S]*?)\} else \{/);
  assert.ok(bedrockRefresh !== null);
  assert.match(bedrockRefresh[1], /bedrockEnv\.reload\(\);/);
  assert.match(bedrockRefresh[1], /nodeData\.reloadAll\(\);/);
  const bedrockPanel = page.match(/const bedrockEnvironmentPanel =[\s\S]*?<BedrockEnvironmentPanel[\s\S]*?\/>/);
  assert.ok(bedrockPanel !== null);
  assert.match(bedrockPanel[0], /bedrockEnv\.reload\(\);/);
  assert.match(bedrockPanel[0], /nodeData\.reloadAll\(\);/);
  assert.match(page, /onBeforeSubmit=\{verifyBedrockContext\}/);
  assert.match(page, /optionsPhase=\{nodeData\.optionsPhase\}/);
  assert.match(page, /activeNodeIdRef\.current !== expectedNodeId/);
  assert.match(page, /bedrockEnvironmentRunnable\(bedrockEnv\.environment\)/);
  assert.match(page, /onOpenEnvironment=\{onOpenEnvironment\}/);
  assert.match(page, /onReloadEnvironment=\{/);
});

test('源码约定：Bedrock 环境面板展示运行方式与 Docker 镜像，不探测 Java/JDK/Steam 信息', () => {
  const panel = readFileSync(
    new URL('../src/pages/deployments/BedrockEnvironmentPanel.tsx', import.meta.url),
    'utf8',
  );
  assert.match(panel, /bedrockEnvironmentView\(/);
  assert.match(panel, /bedrockBlockerText\(/);
  assert.match(panel, /bedrockRunnerModesText\(/);
  assert.match(panel, /bedrockDockerImages\(/);
  assert.match(panel, /onOpenEnvironment\(node\.id\)/);
  assert.match(panel, /「环境管理」/);
  assert.match(panel, /不使用 Java、JDK 或 SteamCMD/);
  assert.doesNotMatch(panel, /minecraftRuntime|managedJdk|javaMajor|pullCommand/);
});

test('源码约定：类型卡只列后端类型，操作卡按 Bedrock 引擎展示停止态成功与缺实例告警', () => {
  const typeStep = readFileSync(
    new URL('../src/pages/deployments/DeployStepType.tsx', import.meta.url),
    'utf8',
  );
  assert.match(typeStep, /MINECRAFT_BEDROCK_TYPE_ID/);
  assert.match(typeStep, /displayedTypes\.map/);
  assert.match(typeStep, /官方当前稳定版/);
  assert.match(typeStep, /下载 Mojang 官方当前稳定版并创建实例/);
  assert.match(typeStep, /Linux x86_64 可选 Docker/);
  assert.match(typeStep, /默认 PTY · Linux 可选 Docker/);
  assert.match(typeStep, /type\.id === MINECRAFT_BEDROCK_TYPE_ID/);

  const card = readFileSync(
    new URL('../src/pages/deployments/OperationCard.tsx', import.meta.url),
    'utf8',
  );
  assert.match(card, /engine\?: 'steam' \| 'minecraft' \| 'bedrock'/);
  assert.match(card, /engine !== 'steam' && \(operation\.instanceId \?\? ''\)\.trim\(\) === ''/);
  assert.match(card, /engine !== 'steam'\s*\? '已按节点任务回执与实例保存结果确认完成；实例保持停止，需手动启动。'/);
  assert.match(card, /minecraftPreservedNote\(operation\)/);
});

test('源码约定：Bedrock 表单默认 PTY、Docker 镜像卡与失效重确认接线', () => {
  const step = readFileSync(
    new URL('../src/pages/deployments/BedrockServerStep.tsx', import.meta.url),
    'utf8',
  );
  assert.match(step, /resolveBedrockRunner\(/);
  assert.match(step, /mode: draft\.mode/);
  assert.match(step, /value="pty"/);
  assert.match(step, /value="docker"/);
  assert.match(step, /<RadioGroup[\s\S]*?type="card"[\s\S]*?aria-labelledby="bedrock-image-label"[\s\S]*?className=\{styles\.runtimeGroup\}/);
  assert.match(step, /setDraft\(\(previous\) => \(\{ \.\.\.previous, mode: next, dockerImageKey: '' \}\)\)/);
  assert.match(step, /dockerChangedOnRender/);
  assert.match(step, /dockerNeedsConfirm: dockerNeedsConfirm \|\| dockerChangedOnRender/);
  assert.match(step, /previous === null \|\| previous === dockerSignature/);
  assert.match(step, /setDockerNeedsConfirm\(true\)/);
  assert.match(step, /dockerImageKey: ''/);
  assert.match(step, /onOpenEnvironment\(node\.id\)/);
  assert.match(step, /onClick=\{onReloadEnvironment\}/);
  assert.match(step, /dockerImage: dockerSelection\?\.image/);
  assert.match(step, /刷新环境/);
  assert.match(step, /前往环境管理/);
});

test('样式约定：部署类型每行两个，窄屏收为单列', () => {
  const css = readFileSync(
    new URL('../src/pages/deployments/deployments.module.css', import.meta.url),
    'utf8',
  );
  assert.match(
    css,
    /\.typeGrid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
  );
  const narrow = css.match(/@media \(max-width: 768px\) \{([\s\S]*?)\n\}/);
  assert.ok(narrow !== null);
  assert.match(narrow[1], /\.typeGrid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
});

test('帮助目录：新增 Bedrock 指南 ID、标题、路径并从前端页面可达', () => {
  assert.equal(docsGuideArticle('minecraft-bedrock-deploy').title, '部署 Minecraft 基岩版服务端');
  assert.equal(
    docsGuideUrl('minecraft-bedrock-deploy'),
    'https://docs.gsm.xiaozhuhouses.asia/docs/deploy/usage/minecraft-bedrock-deploy/',
  );
});
