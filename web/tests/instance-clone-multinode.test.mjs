import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClonePayload,
  buildClonePrefill,
  cloneNeedsConnectivity,
  cloneWorkDirHostDirectory,
  isTrustedCloneConnectivity,
  normalizeCloneDockerMounts,
  osFamily,
  rebaseCloneWorkDirMounts,
  reconcileCloneWorkDirChange,
  samePlatform,
} from '../src/pages/instances/cloneDraft.ts';
import { cloneProgressView } from '../src/pages/instances/cloneModel.ts';

function modeCaps(overrides = {}) {
  return {
    native: {
      terminal: false,
      resources: true,
      limits: true,
      gracefulStop: true,
      forceStop: true,
      managedStdin: true,
      cpuCores: true,
    },
    pty: {
      terminal: true,
      resources: false,
      limits: false,
      gracefulStop: true,
      forceStop: true,
      stopInput: true,
    },
    docker: {
      terminal: true,
      resources: true,
      limits: true,
      udp: true,
      env: true,
      workingDir: true,
      gracefulStop: true,
      forceStop: true,
      stopInput: true,
      cpuCores: true,
      networkMode: true,
    },
    ...overrides,
  };
}

function options(nodeId, os, patch = {}) {
  const windows = os === 'windows';
  return {
    nodeId,
    nodeName: nodeId,
    basePath: windows ? 'D:\\GSM' : '/srv/gsm',
    suggestedPath: windows ? 'D:\\GSM\\instance-target' : '/srv/gsm/instance-target',
    requestId: 'req-target',
    modes: ['native', 'pty', 'docker'],
    directoryPreview: true,
    directoryBinding: true,
    directoryClone: true,
    limits: ['native', 'docker'],
    udp: true,
    env: true,
    workingDir: true,
    gracefulStop: true,
    forceStop: true,
    stopOnStdinEof: false,
    images: ['game/server:1'],
    reasons: [],
    os,
    fileRoot: '',
    byMode: modeCaps(),
    ...patch,
  };
}

const sourceOptions = options('node-a', 'linux');
const targetOptions = options('node-b', 'linux');
const windowsOptions = options('node-win', 'windows');
const virtualOptions = options('node-a', 'linux', {
  basePath: '/srv/gsm-root',
  hostBasePath: '/srv/gsm-root',
  directoryGeneration: 'gen-1',
  fileRoot: '/',
  suggestedPath: '/srv/gsm-root/instance-new',
  suggestedFilePath: '/req-new',
});

const source = {
  id: 'inst-1',
  nodeId: 'node-a',
  nodeName: 'Linux A',
  name: '生存服',
  mode: 'native',
  status: 'normal',
  state: 'stopped',
  workDir: '/srv/gsm/game',
  gamePresetId: 'builtin:minecraft-java',
};

const nativeDetail = {
  ...source,
  version: 1,
  workDir: '/srv/gsm/game',
  config: {
    mode: 'native',
    startCommand: 'java -jar server.jar',
    cwd: '/srv/gsm/game',
    recordLogs: true,
    managedStdin: true,
    limits: { cpuMillicores: 2000, memoryBytes: '2147483648', taskLimit: 128 },
    cpuCores: [0, 2],
    environmentId: 'java-uuid-a',
  },
  stopInput: null,
  memberIds: [7],
  expiresAt: '2030-01-01T00:00:00Z',
  autoDelete: true,
  deleteAfterDays: 3,
};

const dockerSource = { ...source, mode: 'docker' };
const dockerDetail = {
  ...dockerSource,
  version: 1,
  config: {
    mode: 'docker',
    image: 'game/server:1',
    startCommand: 'sh start.sh',
    ports: [
      { hostPort: 25565, containerPort: 25565, protocol: 'tcp' },
      { hostPort: 25566, containerPort: 19132, protocol: 'udp' },
    ],
    mounts: [
      { source: '/srv/data', target: '/data' },
      { useWorkDir: true, target: '/game' },
    ],
    env: { EULA: 'TRUE' },
    workingDir: '/data',
    limits: { cpuMillicores: 1000, taskLimit: 64 },
    cpuCores: [0],
    networkMode: 'host',
  },
  stopInput: 'stop',
  memberIds: [],
  expiresAt: null,
  autoDelete: false,
  deleteAfterDays: 0,
};

const ptySource = { ...source, mode: 'pty' };
const ptyDetail = {
  ...ptySource,
  version: 1,
  config: {
    mode: 'pty',
    startCommand: 'java -jar server.jar',
    cwd: '/srv/gsm/game',
    cols: 120,
    rows: 40,
  },
  stopInput: 'stop\n',
};

test('平台家族只认 Linux/Windows；未知按跨平台保守处理', () => {
  assert.equal(osFamily('linux'), 'linux');
  assert.equal(osFamily('Linux 6.x'), 'linux');
  assert.equal(osFamily('windows'), 'windows');
  assert.equal(osFamily('Win32'), 'windows');
  assert.equal(osFamily(''), 'unknown');
  assert.equal(samePlatform('linux', 'linux'), true);
  assert.equal(samePlatform('windows', 'windows'), true);
  assert.equal(samePlatform('linux', 'windows'), false);
  assert.equal(samePlatform('', 'linux'), false);
  assert.equal(samePlatform('linux', 'darwin'), false);
});

test('跨节点克隆预填：目标全新目录、名称/预设/同平台参数可用，但节点绑定点与硬件点不继承', () => {
  const prefill = buildClonePrefill({
    source,
    detail: nativeDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  assert.equal(prefill.sameNode, false);
  assert.equal(prefill.samePlatform, true);
  const { draft } = prefill;
  assert.equal(draft.nodeId, 'node-b');
  assert.equal(draft.mode, 'native');
  assert.equal(draft.name, '生存服 - 副本');
  assert.equal(draft.gamePresetId, 'builtin:minecraft-java');
  // 目标目录来自目标节点建议，不是源目录，也不能复用已有目录
  assert.equal(draft.workDir, '/srv/gsm/instance-target');
  assert.notEqual(draft.workDir, source.workDir);
  assert.equal(draft.workDirSource, 'suggested');
  assert.equal(draft.createDirectory, true);
  // 同平台可复用启动命令、限额与端口无关参数
  assert.equal(draft.config.startCommand, 'java -jar server.jar');
  assert.equal(draft.config.cpuMillicores, '2000');
  assert.equal(draft.config.memoryMiB, '2048');
  assert.equal(draft.config.taskLimit, '128');
  assert.equal(draft.config.recordLogs, true);
  assert.equal(draft.config.managedStdin, true);
  // 节点绑定的 JDK 与硬件核心绑定不继承
  assert.equal(draft.config.environmentId, '');
  assert.equal(draft.config.cpuCores, '');
  assert.ok(prefill.notes.some((note) => note.includes('运行环境（JDK）')));
  assert.ok(prefill.notes.some((note) => note.includes('CPU 核心绑定')));
  // 成员、到期与自动删除不继承源实例，只保留创建默认值
  assert.deepEqual(draft.memberIds, []);
  assert.equal(draft.expiresAt, undefined);
  assert.equal(draft.autoDelete, false);
  assert.equal(draft.deleteAfterDays, '7');
});

test('同节点克隆保留源环境与核心绑定，目标目录取目标节点本次创建建议并强制新建', () => {
  const prefill = buildClonePrefill({
    source,
    detail: nativeDetail,
    targetNodeId: 'node-a',
    targetOptions: sourceOptions,
    sourceOptions,
  });
  assert.equal(prefill.sameNode, true);
  const { draft } = prefill;
  // 同节点也直接用目标节点本次请求的创建建议目录，不再从源目录拼接 -copy
  assert.equal(draft.workDir, '/srv/gsm/instance-target');
  assert.notEqual(draft.workDir, source.workDir);
  assert.equal(draft.workDirSource, 'suggested');
  assert.equal(draft.createDirectory, true);
  assert.equal(draft.workDirView, 'host');
  assert.equal(draft.config.environmentId, 'java-uuid-a');
  assert.equal(draft.config.cpuCores, '0 2');
  assert.equal(draft.config.startCommand, 'java -jar server.jar');
  assert.deepEqual(draft.memberIds, []);
  assert.equal(draft.autoDelete, false);
});

test('Linux 授权根内同节点克隆：默认目录取建议的 / 路径并携带目标代次', () => {
  const virtualSource = { ...source, workDir: '/srv/gsm-root/game' };
  const prefill = buildClonePrefill({
    source: virtualSource,
    detail: { ...nativeDetail, ...virtualSource },
    targetNodeId: 'node-a',
    targetOptions: virtualOptions,
    sourceOptions: virtualOptions,
  });
  assert.equal(prefill.draft.workDirView, 'file');
  // 不再从源目录派生 /game-copy，而是使用目标节点返回的 file 视图创建建议
  assert.equal(prefill.draft.workDir, '/req-new');
  assert.notEqual(prefill.draft.workDir, '/game-copy');
  assert.equal(prefill.draft.directoryGeneration, 'gen-1');
  assert.equal(prefill.draft.createDirectory, true);
  assert.equal(prefill.draft.workDirSource, 'suggested');
});

test('同节点建议目录缺失时不回退到源目录拼接：目录留空待手填，仍要求创建新目录', () => {
  const missingSuggestion = options('node-a', 'linux', { suggestedPath: '' });
  const prefill = buildClonePrefill({
    source,
    detail: nativeDetail,
    targetNodeId: 'node-a',
    targetOptions: missingSuggestion,
    sourceOptions: missingSuggestion,
  });
  assert.equal(prefill.sameNode, true);
  assert.equal(prefill.draft.workDir, '');
  assert.equal(prefill.draft.workDirSource, 'manual');
  assert.equal(prefill.draft.createDirectory, true);
});

test('跨平台原生克隆：保留可移植限额与名称/预设，清空命令、路径、环境 ID 与核心绑定', () => {
  const winSource = { ...source, nodeId: 'node-win', mode: 'native', workDir: 'D:\\GSM\\game' };
  const winDetail = {
    ...nativeDetail,
    ...winSource,
    config: {
      ...nativeDetail.config,
      startCommand: 'server.exe',
      cwd: 'D:\\GSM\\game',
    },
  };
  const prefill = buildClonePrefill({
    source: winSource,
    detail: winDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions: windowsOptions,
  });
  assert.equal(prefill.samePlatform, false);
  const { draft } = prefill;
  assert.equal(draft.mode, 'native');
  assert.equal(draft.name, '生存服 - 副本');
  assert.equal(draft.gamePresetId, 'builtin:minecraft-java');
  assert.equal(draft.workDir, '/srv/gsm/instance-target');
  assert.equal(draft.config.startCommand, '');
  assert.equal(draft.config.environmentId, '');
  assert.equal(draft.config.cpuCores, '');
  assert.equal(draft.config.cpuMillicores, '2000');
  assert.equal(draft.config.memoryMiB, '2048');
  assert.equal(draft.config.recordLogs, true);
  assert.ok(prefill.notes.some((note) => note.includes('启动命令')));
  assert.deepEqual(draft.memberIds, []);
  assert.equal(draft.expiresAt, undefined);
});

test('跨平台 Docker 克隆：不沿用命令、挂载、容器工作目录、host 网络与停止命令；核对目标镜像', () => {
  const winDockerSource = { ...dockerSource, nodeId: 'node-win', workDir: 'D:\\GSM\\game' };
  const winDockerDetail = {
    ...dockerDetail,
    ...winDockerSource,
    config: {
      ...dockerDetail.config,
      startCommand: 'cmd /c start.bat',
    },
  };
  const prefill = buildClonePrefill({
    source: winDockerSource,
    detail: winDockerDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions: windowsOptions,
  });
  assert.equal(prefill.samePlatform, false);
  const { draft } = prefill;
  assert.equal(draft.mode, 'docker');
  // 目标节点确有该镜像时保留镜像名，并提示核对目标平台/架构
  assert.equal(draft.config.image, 'game/server:1');
  assert.ok(prefill.notes.some((note) => note.includes('目标平台与架构')));
  assert.equal(draft.config.startCommand, '');
  assert.equal(draft.config.stopInput, '');
  assert.deepEqual(draft.config.mounts, []);
  assert.equal(draft.config.workingDir, '');
  assert.equal(draft.config.networkMode, 'bridge');
  assert.equal(draft.config.cpuCores, '');
  // 端口、环境变量、限额与目标能力匹配的字段仍可预填
  assert.equal(draft.config.ports.length, 2);
  assert.deepEqual(draft.config.env, [{ key: 'EULA', value: 'TRUE' }]);
  assert.equal(draft.config.cpuMillicores, '1000');
  assert.ok(prefill.notes.some((note) => note.includes('挂载')));
  assert.ok(prefill.notes.some((note) => note.includes('停止命令')));
});

test('同平台跨节点 Docker 克隆：保留使用工作目录的挂载，不沿用源宿主绝对路径挂载', () => {
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: dockerDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  const { draft } = prefill;
  assert.equal(draft.mode, 'docker');
  assert.equal(draft.config.image, 'game/server:1');
  assert.equal(draft.config.startCommand, 'sh start.sh');
  assert.equal(draft.config.stopInput, 'stop');
  assert.equal(draft.config.networkMode, 'host');
  assert.deepEqual(draft.config.mounts, [{ source: '', useWorkDir: true, target: '/game', readOnly: false }]);
  assert.equal(draft.config.workingDir, '/data');
  assert.equal(draft.config.cpuCores, '');
  assert.equal(draft.config.ports.length, 2);
  assert.ok(prefill.notes.some((note) => note.includes('宿主绝对路径挂载')));
  assert.ok(prefill.notes.some((note) => note.includes('CPU 核心绑定')));
});

// ---------- Docker 详情回显挂载：工作目录挂载归一化 ----------

/** 详情回显形状：工作目录挂载只剩实际宿主 source，没有写入时的 useWorkDir 标记 */
function echoedDockerDetail(patch = {}) {
  return {
    ...dockerSource,
    version: 1,
    config: {
      mode: 'docker',
      image: 'game/server:1',
      startCommand: 'sh start.sh',
      ports: [],
      mounts: [
        { source: '/srv/gsm/game', target: '/game' },
        { source: '/srv/gsm/game/', target: '/game-ro', readOnly: true },
        { source: '/srv/gsm/game/data', target: '/data', readOnly: true },
        { source: '/srv/gsm/game2/extra', target: '/extra' },
        { source: '/srv/data', target: '/external' },
        { useWorkDir: true, target: '/explicit' },
      ],
      networkMode: 'bridge',
    },
    stopInput: '',
    ...patch,
  };
}

test('同节点 Docker 克隆：回显的工作目录挂载恢复为 useWorkDir，子路径挂载改到新建议目录，外部与同前缀兄弟路径不动', () => {
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: echoedDockerDetail(),
    targetNodeId: 'node-a',
    targetOptions: sourceOptions,
    sourceOptions,
  });
  const { draft } = prefill;
  assert.equal(draft.workDir, '/srv/gsm/instance-target');
  assert.equal(draft.workDirView, 'host');
  assert.deepEqual(draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '', useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '/srv/gsm/instance-target/data', useWorkDir: false, target: '/data', readOnly: true },
    { source: '/srv/gsm/game2/extra', useWorkDir: false, target: '/extra', readOnly: false },
    { source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false },
    { source: '', useWorkDir: true, target: '/explicit', readOnly: false },
  ]);
  // 不再有任何挂载指向源工作目录本身或其内部
  for (const mount of draft.config.mounts) {
    if (mount.useWorkDir === true) continue;
    assert.ok(
      mount.source !== '/srv/gsm/game' && !mount.source.startsWith('/srv/gsm/game/'),
      `挂载仍指向源工作目录：${mount.source}`,
    );
  }
  assert.ok(prefill.notes.some((note) => note.includes('使用工作目录')));
  assert.ok(prefill.notes.some((note) => note.includes('子路径挂载')));

  const built = buildClonePayload(draft, 'req-clone-docker', true, {
    options: sourceOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.equal(built.payload.workDir, '/srv/gsm/instance-target');
  assert.deepEqual(built.payload.config.mounts, [
    { useWorkDir: true, target: '/game' },
    { useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '/srv/gsm/instance-target/data', target: '/data', readOnly: true },
    { source: '/srv/gsm/game2/extra', target: '/extra' },
    { source: '/srv/data', target: '/external' },
    { useWorkDir: true, target: '/explicit' },
  ]);
});

test('同平台跨节点 Docker 克隆：回显的工作目录挂载恢复为 useWorkDir 并保留，子路径与其他宿主挂载按既有规则不跨节点沿用', () => {
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: echoedDockerDetail(),
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  assert.equal(prefill.sameNode, false);
  assert.equal(prefill.draft.workDir, '/srv/gsm/instance-target');
  // 只保留真正跟随工作目录的挂载：回显为源工作目录路径的条目已归一化为 useWorkDir
  assert.deepEqual(prefill.draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '', useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '', useWorkDir: true, target: '/explicit', readOnly: false },
  ]);
  assert.ok(prefill.notes.some((note) => note.includes('使用工作目录')));
  assert.ok(prefill.notes.some((note) => note.includes('宿主绝对路径挂载只在源节点有效')));
  // 跨节点不改写子路径到目标建议目录，也不报「无法确认新工作目录」
  assert.ok(!prefill.notes.some((note) => note.includes('按新工作目录的实际宿主路径改写')));
  assert.ok(!prefill.notes.some((note) => note.includes('无法确认新工作目录的宿主路径')));
});

test('跨平台 Docker 克隆：即使回显 source 等于源工作目录也不恢复 useWorkDir，挂载一律不预填', () => {
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: echoedDockerDetail(),
    targetNodeId: 'node-win',
    targetOptions: windowsOptions,
    sourceOptions,
  });
  assert.equal(prefill.samePlatform, false);
  assert.equal(prefill.draft.workDir, 'D:\\GSM\\instance-target');
  assert.deepEqual(prefill.draft.config.mounts, []);
  assert.ok(prefill.notes.some((note) => note.includes('跨平台未预填挂载')));
  assert.ok(!prefill.notes.some((note) => note.includes('使用工作目录')));
  assert.ok(!prefill.notes.some((note) => note.includes('子路径挂载')));
});

test('Linux 授权根内同节点 Docker 克隆：新目录用建议的 / 路径，子路径挂载改写到对应宿主目录', () => {
  const virtualDockerSource = { ...dockerSource, workDir: '/srv/gsm-root/game' };
  const detail = {
    ...virtualDockerSource,
    version: 1,
    config: {
      mode: 'docker',
      image: 'game/server:1',
      startCommand: 'sh start.sh',
      ports: [],
      mounts: [
        { source: '/srv/gsm-root/game', target: '/game' },
        { source: '/srv/gsm-root/game/data', target: '/data', readOnly: true },
        { source: '/srv/other', target: '/external' },
      ],
      networkMode: 'bridge',
    },
    stopInput: '',
  };
  const prefill = buildClonePrefill({
    source: virtualDockerSource,
    detail,
    targetNodeId: 'node-a',
    targetOptions: virtualOptions,
    sourceOptions: virtualOptions,
  });
  const { draft } = prefill;
  assert.equal(draft.workDir, '/req-new');
  assert.equal(draft.workDirView, 'file');
  assert.equal(draft.directoryGeneration, 'gen-1');
  assert.deepEqual(draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '/srv/gsm-root/req-new/data', useWorkDir: false, target: '/data', readOnly: true },
    { source: '/srv/other', useWorkDir: false, target: '/external', readOnly: false },
  ]);
  // 新工作目录实际宿主路径由目标授权根映射得出，file 视图与代次照常提交
  assert.equal(cloneWorkDirHostDirectory(draft, virtualOptions), '/srv/gsm-root/req-new');
  const built = buildClonePayload(draft, 'req-clone-docker-file', true, {
    options: virtualOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.equal(built.payload.workDir, '/req-new');
  assert.equal(built.payload.directoryView, 'file');
  assert.equal(built.payload.directoryGeneration, 'gen-1');
  assert.deepEqual(built.payload.config.mounts, [
    { useWorkDir: true, target: '/game' },
    { source: '/srv/gsm-root/req-new/data', target: '/data', readOnly: true },
    { source: '/srv/other', target: '/external' },
  ]);
});

test('同节点 Docker 克隆无法确定新目录宿主路径时：根挂载仍跟随工作目录，子路径挂载不保留源路径并提示', () => {
  const noSuggestion = options('node-a', 'linux', { suggestedPath: '' });
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: echoedDockerDetail(),
    targetNodeId: 'node-a',
    targetOptions: noSuggestion,
    sourceOptions: noSuggestion,
  });
  assert.equal(prefill.draft.workDir, '');
  assert.equal(prefill.draft.workDirSource, 'manual');
  assert.equal(prefill.draft.createDirectory, true);
  assert.deepEqual(prefill.draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '', useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '/srv/gsm/game2/extra', useWorkDir: false, target: '/extra', readOnly: false },
    { source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false },
    { source: '', useWorkDir: true, target: '/explicit', readOnly: false },
  ]);
  assert.ok(prefill.notes.some((note) => note.includes('无法确认新工作目录的宿主路径')));
});

test('normalizeCloneDockerMounts：按路径分段识别工作目录与子路径，不误伤同前缀兄弟路径和外部挂载', () => {
  const mounts = [
    { source: '/srv/game/', useWorkDir: false, target: '/a', readOnly: false },
    { source: '/srv/game/mods', useWorkDir: false, target: '/b', readOnly: true },
    { source: '/srv/game/mods/config', useWorkDir: false, target: '/c', readOnly: false },
    { source: '/srv/game2', useWorkDir: false, target: '/d', readOnly: false },
    { source: '/srv/game2/mods', useWorkDir: false, target: '/e', readOnly: false },
    { source: '/srv/other', useWorkDir: false, target: '/f', readOnly: false },
    { useWorkDir: true, target: '/g', readOnly: false },
  ];
  const adjusted = normalizeCloneDockerMounts(mounts, {
    sourceWorkDir: '/srv/game',
    sameNode: true,
    newHostDir: '/srv/new-game/',
  });
  assert.deepEqual(adjusted, {
    mounts: [
      { source: '', useWorkDir: true, target: '/a', readOnly: false },
      { source: '/srv/new-game/mods', useWorkDir: false, target: '/b', readOnly: true },
      { source: '/srv/new-game/mods/config', useWorkDir: false, target: '/c', readOnly: false },
      { source: '/srv/game2', useWorkDir: false, target: '/d', readOnly: false },
      { source: '/srv/game2/mods', useWorkDir: false, target: '/e', readOnly: false },
      { source: '/srv/other', useWorkDir: false, target: '/f', readOnly: false },
      { useWorkDir: true, target: '/g', readOnly: false },
    ],
    followed: 1,
    rebased: 2,
    dropped: 0,
  });
});

test('normalizeCloneDockerMounts：跨节点只恢复根挂载，子路径不改写也不丢弃（交由跨节点规则处理）', () => {
  const mounts = [
    { source: '/srv/game', useWorkDir: false, target: '/a', readOnly: false },
    { source: '/srv/game/mods', useWorkDir: false, target: '/b', readOnly: false },
  ];
  const adjusted = normalizeCloneDockerMounts(mounts, {
    sourceWorkDir: '/srv/game',
    sameNode: false,
    newHostDir: '',
  });
  assert.deepEqual(adjusted, {
    mounts: [
      { source: '', useWorkDir: true, target: '/a', readOnly: false },
      { source: '/srv/game/mods', useWorkDir: false, target: '/b', readOnly: false },
    ],
    followed: 1,
    rebased: 0,
    dropped: 0,
  });
});

test('normalizeCloneDockerMounts：同节点新宿主路径不可用时丢弃子路径挂载，根挂载与外部挂载保留', () => {
  const mounts = [
    { source: '/srv/game', useWorkDir: false, target: '/a', readOnly: false },
    { source: '/srv/game/mods', useWorkDir: false, target: '/b', readOnly: false },
    { source: '/srv/other', useWorkDir: false, target: '/c', readOnly: false },
  ];
  for (const newHostDir of ['', '/']) {
    const adjusted = normalizeCloneDockerMounts(mounts, {
      sourceWorkDir: '/srv/game',
      sameNode: true,
      newHostDir,
    });
    assert.deepEqual(adjusted, {
      mounts: [
        { source: '', useWorkDir: true, target: '/a', readOnly: false },
        { source: '/srv/other', useWorkDir: false, target: '/c', readOnly: false },
      ],
      followed: 1,
      rebased: 0,
      dropped: 1,
    });
  }
});

/** 更换新工作目录前后的最小 Docker 草稿：根挂载已归一化，子路径挂载派生自旧的新目录宿主路径 */
function dockerDraftForRebase(patch = {}) {
  return {
    nodeId: 'node-a',
    mode: 'docker',
    name: '生存服 - 副本',
    workDir: '/srv/gsm/instance-next',
    workDirSource: 'manual',
    workDirView: 'host',
    createDirectory: true,
    config: {
      startCommand: 'sh start.sh',
      recordLogs: true,
      managedStdin: false,
      cols: '',
      rows: '',
      image: 'game/server:1',
      ports: [],
      env: [],
      workingDir: '',
      cpuMillicores: '',
      memoryMiB: '',
      taskLimit: '',
      cpuCores: '',
      networkMode: 'bridge',
      environmentId: '',
      stopInput: '',
      mounts: [
        { source: '', useWorkDir: true, target: '/game', readOnly: false },
        { source: '/srv/gsm/instance-old/data', useWorkDir: false, target: '/data', readOnly: true },
        { source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false },
        { source: '/srv/gsm/instance-old2/x', useWorkDir: false, target: '/sibling', readOnly: false },
      ],
    },
    gamePresetId: '',
    memberIds: [],
    autoDelete: false,
    deleteAfterDays: '7',
    ...patch,
  };
}

test('rebaseCloneWorkDirMounts：用户换成另一个新目录后派生挂载迁到新宿主路径，useWorkDir/外部/同前缀兄弟挂载不动', () => {
  const draft = dockerDraftForRebase();
  const rebased = rebaseCloneWorkDirMounts(draft, '/srv/gsm/instance-old/', sourceOptions);
  assert.notEqual(rebased, draft);
  assert.deepEqual(rebased.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '/srv/gsm/instance-next/data', useWorkDir: false, target: '/data', readOnly: true },
    { source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false },
    { source: '/srv/gsm/instance-old2/x', useWorkDir: false, target: '/sibling', readOnly: false },
  ]);
  // 原草稿不被就地修改
  assert.equal(draft.config.mounts[1].source, '/srv/gsm/instance-old/data');
});

test('rebaseCloneWorkDirMounts：新宿主目录无法确定、非 Docker 或没有可迁移挂载时原样返回', () => {
  const draft = dockerDraftForRebase();
  // 清空目录或只剩无法映射的代次时不能确定新宿主目录，保持原样（输入途中不丢挂载）
  const empty = dockerDraftForRebase({ workDir: '' });
  assert.equal(rebaseCloneWorkDirMounts(empty, '/srv/gsm/instance-old', sourceOptions), empty);
  const stale = dockerDraftForRebase({
    workDir: '/req-next',
    workDirSource: 'preview',
    workDirView: 'file',
    directoryGeneration: 'gen-old',
  });
  assert.equal(rebaseCloneWorkDirMounts(stale, '/srv/gsm/root-old', virtualOptions), stale);
  const native = dockerDraftForRebase({ mode: 'native' });
  assert.equal(rebaseCloneWorkDirMounts(native, '/srv/gsm/instance-old', sourceOptions), native);
  const unrelated = dockerDraftForRebase({
    config: {
      ...dockerDraftForRebase().config,
      mounts: [{ source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false }],
    },
  });
  assert.equal(rebaseCloneWorkDirMounts(unrelated, '/srv/gsm/instance-old', sourceOptions), unrelated);
});

test('rebaseCloneWorkDirMounts：file 视图按目标授权根把派生挂载迁到新 / 路径对应的宿主目录', () => {
  const draft = dockerDraftForRebase({
    workDir: '/req-next',
    workDirSource: 'preview',
    workDirView: 'file',
    directoryGeneration: 'gen-1',
    config: {
      ...dockerDraftForRebase().config,
      mounts: [
        { source: '', useWorkDir: true, target: '/game', readOnly: false },
        { source: '/srv/gsm-root/req-new/data', useWorkDir: false, target: '/data', readOnly: true },
        { source: '/srv/gsm-root/req-new2/data', useWorkDir: false, target: '/sibling', readOnly: false },
      ],
    },
  });
  const rebased = rebaseCloneWorkDirMounts(draft, '/srv/gsm-root/req-new', virtualOptions);
  assert.deepEqual(rebased.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '/srv/gsm-root/req-next/data', useWorkDir: false, target: '/data', readOnly: true },
    { source: '/srv/gsm-root/req-new2/data', useWorkDir: false, target: '/sibling', readOnly: false },
  ]);
  // commit 时仍按 file 视图提交新的 / 路径与目标代次
  const built = buildClonePayload(rebased, 'req-clone-rebase', true, {
    options: virtualOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.equal(built.payload.workDir, '/req-next');
  assert.equal(built.payload.directoryView, 'file');
  assert.equal(built.payload.directoryGeneration, 'gen-1');
  assert.deepEqual(built.payload.config.mounts, [
    { useWorkDir: true, target: '/game' },
    { source: '/srv/gsm-root/req-next/data', target: '/data', readOnly: true },
    { source: '/srv/gsm-root/req-new2/data', target: '/sibling' },
  ]);
});

test('reconcileCloneWorkDirChange：同节点 Docker 先清空目录再输入新目录，派生子路径挂载仍迁到新目录', () => {
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: echoedDockerDetail(),
    targetNodeId: 'node-a',
    targetOptions: sourceOptions,
    sourceOptions,
  });
  let draft = prefill.draft;
  // 预填应用后以该目录的宿主路径初始化记忆
  let memory = cloneWorkDirHostDirectory(draft, sourceOptions);
  assert.equal(memory, '/srv/gsm/instance-target');

  // 用户先清空输入：派生挂载暂不改写，但记忆保留上一次可确定的宿主路径
  const cleared = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: '', workDirSource: 'manual' },
    memory,
    sourceOptions,
  );
  draft = cleared.draft;
  memory = cleared.lastHostDir;
  assert.equal(draft.workDir, '');
  assert.equal(memory, '/srv/gsm/instance-target');
  assert.equal(
    draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm/instance-target/data',
  );

  // 再输入新目录：previous 当前路径为空时回退记忆，把派生挂载迁到新目录
  const typed = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: '/srv/gsm/instance-typed', workDirSource: 'manual' },
    memory,
    sourceOptions,
  );
  draft = typed.draft;
  memory = typed.lastHostDir;
  assert.equal(draft.workDir, '/srv/gsm/instance-typed');
  assert.equal(memory, '/srv/gsm/instance-typed');
  assert.deepEqual(draft.config.mounts, [
    { source: '', useWorkDir: true, target: '/game', readOnly: false },
    { source: '', useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '/srv/gsm/instance-typed/data', useWorkDir: false, target: '/data', readOnly: true },
    { source: '/srv/gsm/game2/extra', useWorkDir: false, target: '/extra', readOnly: false },
    { source: '/srv/data', useWorkDir: false, target: '/external', readOnly: false },
    { source: '', useWorkDir: true, target: '/explicit', readOnly: false },
  ]);

  // 继续修改目录时也会把当前有效路径作为基准继续迁移
  const more = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: '/srv/gsm/instance-typed-2', workDirSource: 'manual' },
    memory,
    sourceOptions,
  );
  assert.equal(
    more.draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm/instance-typed-2/data',
  );
  assert.equal(more.lastHostDir, '/srv/gsm/instance-typed-2');

  // 提交载荷指向最终目录，不残留源目录或中间输入路径
  const built = buildClonePayload(more.draft, 'req-clone-typed', true, {
    options: sourceOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.equal(built.payload.workDir, '/srv/gsm/instance-typed-2');
  assert.deepEqual(built.payload.config.mounts, [
    { useWorkDir: true, target: '/game' },
    { useWorkDir: true, target: '/game-ro', readOnly: true },
    { source: '/srv/gsm/instance-typed-2/data', target: '/data', readOnly: true },
    { source: '/srv/gsm/game2/extra', target: '/extra' },
    { source: '/srv/data', target: '/external' },
    { useWorkDir: true, target: '/explicit' },
  ]);
});

test('reconcileCloneWorkDirChange：file 视图清空后重新输入 / 路径，派生挂载按新路径对应宿主目录迁移；暂时无法映射时保留记忆', () => {
  const virtualDockerSource = { ...dockerSource, workDir: '/srv/gsm-root/game' };
  const detail = {
    ...virtualDockerSource,
    version: 1,
    config: {
      mode: 'docker',
      image: 'game/server:1',
      startCommand: 'sh start.sh',
      ports: [],
      mounts: [
        { source: '/srv/gsm-root/game', target: '/game' },
        { source: '/srv/gsm-root/game/data', target: '/data', readOnly: true },
      ],
      networkMode: 'bridge',
    },
    stopInput: '',
  };
  const prefill = buildClonePrefill({
    source: virtualDockerSource,
    detail,
    targetNodeId: 'node-a',
    targetOptions: virtualOptions,
    sourceOptions: virtualOptions,
  });
  let draft = prefill.draft;
  let memory = cloneWorkDirHostDirectory(draft, virtualOptions);
  assert.equal(memory, '/srv/gsm-root/req-new');

  // 清空：file 视图路径为空无法映射；记忆保留上一次宿主目录，派生挂载不被丢弃
  const cleared = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: '', workDirSource: 'manual' },
    memory,
    virtualOptions,
  );
  draft = cleared.draft;
  memory = cleared.lastHostDir;
  assert.equal(memory, '/srv/gsm-root/req-new');
  assert.equal(
    draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm-root/req-new/data',
  );

  // 输入非法中间态（不是 / 路径）：不改写、不丢失记忆
  const invalid = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: 'req-next', workDirSource: 'manual' },
    memory,
    virtualOptions,
  );
  assert.equal(
    invalid.draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm-root/req-new/data',
  );
  assert.equal(invalid.lastHostDir, '/srv/gsm-root/req-new');

  // 输入完整的新 / 路径：回退记忆作基准，按目标授权根迁到 /srv/gsm-root/req-next 下的对应宿主目录
  const typed = reconcileCloneWorkDirChange(
    invalid.draft,
    { ...invalid.draft, workDir: '/req-next', workDirSource: 'manual', workDirView: 'file', directoryGeneration: 'gen-1' },
    invalid.lastHostDir,
    virtualOptions,
  );
  assert.equal(typed.lastHostDir, '/srv/gsm-root/req-next');
  assert.equal(
    typed.draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm-root/req-next/data',
  );
  assert.equal(typed.draft.config.mounts.find((mount) => mount.target === '/game').useWorkDir, true);
  assert.equal(typed.draft.workDir, '/req-next');
  assert.equal(typed.draft.workDirView, 'file');
});

test('reconcileCloneWorkDirChange：当前路径可确定时以当前宿主路径为迁移基准，新路径为空或无法映射时保留原记忆', () => {
  const draft = dockerDraftForRebase();
  // previous 当前路径 /srv/gsm/instance-old 可确定：以它为准迁移，不采用过期的记忆
  const withMemory = reconcileCloneWorkDirChange(
    { ...draft, workDir: '/srv/gsm/instance-old' },
    draft,
    '/stale/other',
    sourceOptions,
  );
  assert.equal(
    withMemory.draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm/instance-next/data',
  );
  assert.equal(withMemory.lastHostDir, '/srv/gsm/instance-next');

  // 新路径为空：不改写派生挂载，记忆保持原值
  const cleared = reconcileCloneWorkDirChange(
    draft,
    { ...draft, workDir: '' },
    '/srv/gsm/instance-next',
    sourceOptions,
  );
  assert.equal(
    cleared.draft.config.mounts.find((mount) => mount.target === '/data').source,
    '/srv/gsm/instance-old/data',
  );
  assert.equal(cleared.lastHostDir, '/srv/gsm/instance-next');
});

test('cloneWorkDirHostDirectory：host 视图原样返回，file 视图按授权根与当前代次映射，其余返回空串', () => {
  const hostDraft = dockerDraftForRebase();
  assert.equal(cloneWorkDirHostDirectory(hostDraft, sourceOptions), '/srv/gsm/instance-next');
  // 文件视图：路径不是 / 路径或代次不匹配时都不能确定宿主目录
  const fileDraft = dockerDraftForRebase({
    workDir: '/req-next',
    workDirSource: 'preview',
    workDirView: 'file',
    directoryGeneration: 'gen-1',
  });
  assert.equal(cloneWorkDirHostDirectory(fileDraft, virtualOptions), '/srv/gsm-root/req-next');
  assert.equal(cloneWorkDirHostDirectory({ ...fileDraft, directoryGeneration: 'gen-old' }, virtualOptions), '');
  assert.equal(cloneWorkDirHostDirectory({ ...fileDraft, workDir: '' }, virtualOptions), '');
  // host 视图的目录为空时同样没有可用的宿主路径
  assert.equal(cloneWorkDirHostDirectory(dockerDraftForRebase({ workDir: '' }), sourceOptions), '');
});

test('克隆弹窗的工作目录输入、视图切换与「使用建议目录」统一经 changeCloneWorkDir 迁移派生挂载，并记忆最近一次可确定的新目录宿主路径', () => {
  const dialog = readFileSync(
    new URL('../src/pages/instances/CloneInstanceDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.ok(dialog.includes("const lastCloneWorkDirHostRef = useRef('');"));
  const changeStart = dialog.indexOf('const changeCloneWorkDir = ');
  const changeEnd = dialog.indexOf('};', changeStart);
  assert.ok(changeStart >= 0 && changeEnd > changeStart, '未定位到 changeCloneWorkDir');
  const changeBody = dialog.slice(changeStart, changeEnd);
  assert.ok(changeBody.includes('const previous = draftRef.current;'));
  assert.ok(changeBody.includes('reconcileCloneWorkDirChange('));
  assert.ok(changeBody.includes('lastCloneWorkDirHostRef.current = result.lastHostDir;'));
  // 预填应用后初始化记忆为预填目录的实际宿主路径
  const prefillStart = dialog.indexOf(
    'prefillRef.current = { identity: prefillIdentity, signature: prefillSignature };',
  );
  const prefillEnd = dialog.indexOf('}, [prefill, prefillIdentity, prefillSignature, phase, targetData]);', prefillStart);
  assert.ok(prefillStart >= 0 && prefillEnd > prefillStart, '未定位到预填应用逻辑');
  assert.ok(
    dialog
      .slice(prefillStart, prefillEnd)
      .includes('lastCloneWorkDirHostRef.current = cloneWorkDirHostDirectory(prefill.draft, targetData);'),
  );
  // 打开/换源重置：在 !visible 提前返回之前清理，避免沿用上一个源实例的记忆
  const resetStart = dialog.indexOf('// 打开时重置表单与预检状态');
  const resetGuard = dialog.indexOf('if (!visible) {', resetStart);
  assert.ok(resetStart >= 0 && resetGuard > resetStart, '未定位到打开重置逻辑');
  assert.ok(dialog.slice(resetStart, resetGuard).includes("lastCloneWorkDirHostRef.current = '';"));
  // 节点模式上下文切换时清理
  const switchStart = dialog.indexOf('// 多节点↔单节点/预览上下文切换');
  const switchEnd = dialog.indexOf('}, [boundTarget, visible, invalidatePrecheck]);', switchStart);
  assert.ok(switchStart >= 0 && switchEnd > switchStart, '未定位到节点模式上下文切换逻辑');
  assert.ok(dialog.slice(switchStart, switchEnd).includes("lastCloneWorkDirHostRef.current = '';"));
  // 换目标节点时清理
  const targetStart = dialog.indexOf('const handleTargetChange = ');
  const targetEnd = dialog.indexOf('};', targetStart);
  assert.ok(targetStart >= 0 && targetEnd > targetStart, '未定位到目标节点切换处理');
  assert.ok(dialog.slice(targetStart, targetEnd).includes("lastCloneWorkDirHostRef.current = '';"));
  const onChangeStart = dialog.indexOf('id="clone-workdir"');
  const onChangeEnd = dialog.indexOf('使用建议目录', onChangeStart);
  assert.ok(onChangeStart >= 0 && onChangeEnd > onChangeStart, '未定位到克隆工作目录输入框');
  assert.ok(dialog.slice(onChangeStart, onChangeEnd).includes('changeCloneWorkDir('));
  const viewStart = dialog.indexOf('const handleWorkDirViewChange =');
  const viewEnd = dialog.indexOf('const useSuggestedWorkDir =', viewStart);
  assert.ok(viewStart >= 0 && viewEnd > viewStart, '未定位到路径类型切换处理');
  assert.ok(dialog.slice(viewStart, viewEnd).includes('changeCloneWorkDir('));
  const suggestEnd = dialog.indexOf('const canSubmit =', viewEnd);
  assert.ok(suggestEnd > viewEnd, '未定位到使用建议目录处理');
  assert.ok(dialog.slice(viewEnd, suggestEnd).includes('changeCloneWorkDir('));
});

test('目标能力不足时清洗预填：缺镜像/UDP/环境变量/工作目录/限额/网络类型/停止命令/核心绑定', () => {
  const limitedTarget = options('node-b', 'linux', {
    images: [],
    limits: [],
    byMode: modeCaps({
      docker: {
        terminal: true,
        resources: true,
        limits: false,
        udp: false,
        env: false,
        workingDir: false,
        stopInput: false,
        cpuCores: false,
        networkMode: false,
      },
    }),
  });
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: dockerDetail,
    targetNodeId: 'node-b',
    targetOptions: limitedTarget,
    sourceOptions,
  });
  const { draft } = prefill;
  assert.equal(draft.mode, 'docker');
  assert.equal(draft.config.image, '');
  assert.deepEqual(
    draft.config.ports.map((port) => port.protocol),
    ['tcp'],
  );
  assert.deepEqual(draft.config.env, []);
  assert.equal(draft.config.workingDir, '');
  assert.equal(draft.config.cpuMillicores, '');
  assert.equal(draft.config.taskLimit, '');
  assert.equal(draft.config.networkMode, 'bridge');
  assert.equal(draft.config.stopInput, '');
  assert.equal(draft.config.cpuCores, '');
  for (const keyword of ['源镜像', 'UDP', '环境变量', '容器工作目录', '资源限额', '网络类型', '停止命令', 'CPU 核心']) {
    assert.ok(
      prefill.notes.some((note) => note.includes(keyword)),
      `应提示 ${keyword} 未预填或已调整`,
    );
  }
});

test('目标不支持源运行方式时不预填方式与参数，只保留名称/预设/目录建议并说明', () => {
  const nativeOnly = options('node-b', 'linux', { modes: ['native'], byMode: modeCaps() });
  const prefill = buildClonePrefill({
    source: dockerSource,
    detail: dockerDetail,
    targetNodeId: 'node-b',
    targetOptions: nativeOnly,
    sourceOptions,
  });
  assert.equal(prefill.draft.mode, '');
  assert.equal(prefill.draft.config.startCommand, '');
  assert.equal(prefill.draft.config.image, '');
  assert.equal(prefill.draft.name, '生存服 - 副本');
  assert.equal(prefill.draft.workDir, '/srv/gsm/instance-target');
  assert.ok(prefill.notes.some((note) => note.includes('不支持源实例的运行方式')));
});

test('源详情不可用时仍按列表信息给出名称、预设与目标新目录，不虚构运行参数', () => {
  const prefill = buildClonePrefill({
    source,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  assert.equal(prefill.draft.mode, 'native');
  assert.equal(prefill.draft.name, '生存服 - 副本');
  assert.equal(prefill.draft.gamePresetId, 'builtin:minecraft-java');
  assert.equal(prefill.draft.workDir, '/srv/gsm/instance-target');
  assert.equal(prefill.draft.config.startCommand, '');
  assert.equal(prefill.draft.config.image, '');
});

test('克隆载荷与创建同形：携带 nodeId/mode/config/assignment/gamePresetId，强制新目录并保留完整备份开关', () => {
  const prefill = buildClonePrefill({
    source,
    detail: nativeDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  const draft = { ...prefill.draft, createDirectory: false };
  const build = buildClonePayload(draft, 'req-clone-1', true, {
    options: targetOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(build.ok, true, JSON.stringify(build.errors ?? {}));
  const payload = build.payload;
  assert.equal(payload.requestId, 'req-clone-1');
  assert.equal(payload.nodeId, 'node-b');
  assert.equal(payload.name, '生存服 - 副本');
  assert.equal(payload.mode, 'native');
  assert.equal(payload.workDir, '/srv/gsm/instance-target');
  assert.equal(payload.createDirectory, true);
  assert.equal('directoryView' in payload, false);
  assert.equal(payload.excludeMinecraftSaves, true);
  assert.equal(payload.gamePresetId, 'builtin:minecraft-java');
  assert.equal('stopInput' in payload, false);
  assert.equal(payload.config.mode, 'native');
  assert.equal(payload.config.startCommand, 'java -jar server.jar');
  assert.equal(payload.config.cwd, '/srv/gsm/instance-target');
  assert.equal(payload.config.recordLogs, true);
  assert.equal(payload.config.managedStdin, true);
  assert.deepEqual(payload.config.limits, {
    cpuMillicores: 2000,
    memoryBytes: '2147483648',
    taskLimit: 128,
  });
  assert.equal('environmentId' in payload.config, false);
  assert.equal('cpuCores' in payload.config, false);
  assert.deepEqual(payload.assignment, {
    memberIds: [],
    expiresAt: null,
    autoDelete: false,
    deleteAfterDays: 0,
  });

  const fullBackup = buildClonePayload(draft, 'req-clone-2', false, {
    options: targetOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(fullBackup.ok, true);
  assert.equal(fullBackup.payload.excludeMinecraftSaves, false);
  assert.equal(fullBackup.payload.createDirectory, true);

  // 清空游戏预设为「通用」时必须显式送空串，避免后端按省略误判为继承源预设
  const generic = buildClonePayload({ ...draft, gamePresetId: '' }, 'req-clone-2b', true, {
    options: targetOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(generic.ok, true);
  assert.equal(generic.payload.gamePresetId, '');
});

test('显式分配/到期/到期清理与停止命令进入克隆载荷，未填时不继承源实例', () => {
  const prefill = buildClonePrefill({
    source,
    detail: nativeDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  const assigned = {
    ...prefill.draft,
    memberIds: ['9'],
    expiresAt: new Date(2031, 0, 1, 12, 0, 0),
    autoDelete: true,
    deleteAfterDays: '5',
  };
  const built = buildClonePayload(assigned, 'req-clone-3', true, {
    options: targetOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.deepEqual(built.payload.assignment.memberIds, [9]);
  assert.equal(typeof built.payload.assignment.expiresAt, 'string');
  assert.match(built.payload.assignment.expiresAt, /^2031-01-01T04:00:00/);
  assert.equal(built.payload.assignment.autoDelete, true);
  assert.equal(built.payload.assignment.deleteAfterDays, 5);

  const ptyPrefill = buildClonePrefill({
    source: ptySource,
    detail: ptyDetail,
    targetNodeId: 'node-b',
    targetOptions,
    sourceOptions,
  });
  assert.equal(ptyPrefill.draft.mode, 'pty');
  assert.equal(ptyPrefill.draft.config.stopInput, 'stop\n');
  const ptyBuilt = buildClonePayload(ptyPrefill.draft, 'req-clone-4', true, {
    options: targetOptions,
    nodeOs: 'linux',
    javaBindable: false,
  });
  assert.equal(ptyBuilt.ok, true, JSON.stringify(ptyBuilt.errors ?? {}));
  assert.equal(ptyBuilt.payload.stopInput, 'stop\n');
  assert.equal(ptyBuilt.payload.config.mode, 'pty');
  // 与创建载荷一致：创建原生/PTY 不提交终端行列，克隆也不额外提交
  assert.equal('cols' in ptyBuilt.payload.config, false);
  assert.equal('rows' in ptyBuilt.payload.config, false);
  assert.equal('stopInput' in ptyBuilt.payload.config, false);
});

test('file 视图克隆载荷携带 directoryView 与目标授权代次', () => {
  const virtualSource = { ...source, workDir: '/srv/gsm-root/game' };
  const prefill = buildClonePrefill({
    source: virtualSource,
    detail: { ...nativeDetail, ...virtualSource },
    targetNodeId: 'node-a',
    targetOptions: virtualOptions,
    sourceOptions: virtualOptions,
  });
  const built = buildClonePayload(prefill.draft, 'req-clone-5', true, {
    options: virtualOptions,
    nodeOs: 'linux',
    javaBindable: true,
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? {}));
  assert.equal(built.payload.workDir, '/req-new');
  assert.equal(built.payload.directoryView, 'file');
  assert.equal(built.payload.directoryGeneration, 'gen-1');
  assert.equal(built.payload.createDirectory, true);
  assert.equal(built.payload.config.environmentId, 'java-uuid-a');
  assert.deepEqual(built.payload.config.cpuCores, [0, 2]);
});

test('连通性预检回执必须明确 reachable=true 且源/目标一致；同节点不需要预检', () => {
  assert.equal(
    isTrustedCloneConnectivity(
      { reachable: true, sourceNodeId: 'node-a', targetNodeId: 'node-b' },
      'node-a',
      'node-b',
    ),
    true,
  );
  for (const bad of [
    undefined,
    null,
    {},
    { reachable: false, sourceNodeId: 'node-a', targetNodeId: 'node-b' },
    { reachable: true, sourceNodeId: 'node-a', targetNodeId: 'node-c' },
    { reachable: true, sourceNodeId: 'node-x', targetNodeId: 'node-b' },
    { reachable: 'true', sourceNodeId: 'node-a', targetNodeId: 'node-b' },
    { reachable: true },
  ]) {
    assert.equal(isTrustedCloneConnectivity(bad, 'node-a', 'node-b'), false);
  }
  assert.equal(cloneNeedsConnectivity('node-a', 'node-a'), false);
  assert.equal(cloneNeedsConnectivity('node-a', 'node-b'), true);
  assert.equal(cloneNeedsConnectivity('node-a', ''), false);
});

test('跨节点预检按源实例编号取路径、按源节点编号核对回执，实例编号与节点编号不同也能通过', () => {
  const dialog = readFileSync(
    new URL('../src/pages/instances/CloneInstanceDialog.tsx', import.meta.url),
    'utf8',
  );
  const start = dialog.indexOf('const runPrecheck = useCallback(');
  const end = dialog.indexOf('[source.id, source.nodeId],', start);
  assert.ok(start >= 0 && end > start, '未定位到克隆连通性预检回调');
  const body = dialog.slice(start, end);
  const request = body.match(/instancesApi\.checkCloneConnectivity\(([^,]+),\s*([^)]+)\)/);
  const receipt = body.match(/isTrustedCloneConnectivity\(\s*result\s*,\s*([^,]+),\s*([^)]+)\)/);
  assert.ok(request, '未找到克隆连通性预检请求');
  assert.ok(receipt, '未找到连通性回执核对');
  const fixture = { id: 'inst-1', nodeId: 'node-a' };
  const targetId = 'node-b';
  const valueOf = (expr) => {
    const trimmed = expr.trim();
    assert.match(trimmed, /^source\.(id|nodeId)$/, `只接受 source.id 或 source.nodeId，实际为 ${trimmed}`);
    return trimmed === 'source.id' ? fixture.id : fixture.nodeId;
  };
  // 请求路径与回执校验各用各的编号，且目标必须透传本次选择
  assert.equal(valueOf(request[1]), 'inst-1');
  assert.equal(valueOf(receipt[1]), 'node-a');
  assert.equal(request[2].trim(), 'targetId');
  assert.equal(receipt[2].trim(), 'targetId');
  // 正确回执按源节点校验放行；退回按源实例编号校验会误拒
  const trusted = { reachable: true, sourceNodeId: 'node-a', targetNodeId: 'node-b' };
  assert.equal(isTrustedCloneConnectivity(trusted, valueOf(receipt[1]), targetId), true);
  assert.equal(isTrustedCloneConnectivity(trusted, valueOf(request[1]), targetId), false);
  // 过期代次先被拒绝，不进入回执核对；同节点请求前即返回
  assert.ok(body.indexOf('generation !== precheckGen.current') >= 0);
  assert.ok(body.indexOf('generation !== precheckGen.current') < body.indexOf('isTrustedCloneConnectivity'));
  assert.match(body, /targetId === source\.nodeId/);
});

test('克隆连通性回执不一致的提示不混淆源实例与源节点，不重复句号也不要求改节点', () => {
  const dialog = readFileSync(
    new URL('../src/pages/instances/CloneInstanceDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.ok(dialog.includes('连通性检测回执的源节点或目标节点与本次请求不一致，无法确认检测结果。'));
  assert.ok(!dialog.includes('连通性检测返回的内容与当前源实例或目标节点不一致'));
  assert.ok(!dialog.includes('${checkFailure}。'));
  assert.ok(dialog.includes('withFullStop(checkFailure)'));
  assert.ok(!/请修正目标节点或源节点后重试|修正源节点或目标节点后重试/.test(dialog));
});

test('克隆弹窗接入连通性预检、两段式流程与失败后的重新克隆语义说明', () => {
  const dialog = readFileSync(
    new URL('../src/pages/instances/CloneInstanceDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(dialog, /checkCloneConnectivity/);
  assert.match(dialog, /目标节点/);
  assert.match(dialog, /克隆配置/);
  assert.match(dialog, /完整 TAR 打包/);
  assert.match(dialog, /不支持断点续传/);
  assert.match(dialog, /重新克隆/);
  assert.match(dialog, /needsreview/);
  assert.match(dialog, /成员、计划任务与到期设置不会默认继承/);
  assert.match(dialog, /仅排除 \.gsm-mc-saves 受管备份库/);
  assert.match(dialog, /活动世界目录（如 world）仍会完整复制/);
  assert.doesNotMatch(dialog, /全新存档/);
  assert.doesNotMatch(dialog, /默认复制成员|继承成员/);
});

test('跨节点克隆进度按后端步骤显示：源节点打包、传输校验并解包、保存实例', () => {
  const packing = cloneProgressView({
    status: 'running',
    canCancel: false,
    steps: [
      { action: 'file.cloneDirectory.export.submit', status: 'running', message: '正在生成 TAR' },
      { action: 'file.cloneDirectory.import.submit', status: 'pending' },
      { action: 'instance.save', status: 'pending' },
    ],
  });
  assert.match(packing.text, /源节点打包/);
  assert.equal(packing.percent, undefined);
  const importing = cloneProgressView({
    status: 'running',
    canCancel: true,
    steps: [
      { action: 'file.cloneDirectory.export.submit', status: 'completed', message: '已传输 100 / 100 字节' },
      { action: 'file.cloneDirectory.import.submit', status: 'running', message: '已传输 50 / 100 字节' },
    ],
  });
  assert.match(importing.text, /传输、校验并解包/);
  assert.equal(importing.percent, 50);
  assert.equal(importing.canCancel, true);
});
