/**
 * Minecraft Java 部署的定向测试：node --test tests/minecraft-deployments.test.mjs。
 * 覆盖契约路径与载荷、运行环境筛选与默认方式、实例运行参数、草稿校验、幂等指纹、默认目录、
 * 环境与操作投影、向导步骤映射，以及「Steam 与 Minecraft 不互相触发探测」和路由角色守卫的源码约定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MINECRAFT_DEPLOYMENT_PATH,
  minecraftCatalogPath,
  minecraftEnvironmentPath,
  minecraftOperationPath,
} from '../src/api/minecraftPaths.ts';
import {
  MINECRAFT_ATTRIBUTION,
  MINECRAFT_DEFAULT_MEMORY_MAX_MB,
  MINECRAFT_DEFAULT_MEMORY_MIN_MB,
  MINECRAFT_DEFAULT_NAME,
  MINECRAFT_DEFAULT_SERVER,
  MINECRAFT_FIXED_STOP_NOTICE,
  MINECRAFT_HOME,
  MINECRAFT_RESERVED_MOUNT_ROOT,
  MINECRAFT_TYPE_ID,
  buildMinecraftInput,
  buildMinecraftInstance,
  defaultMinecraftDraft,
  minecraftDefaultInstanceConfig,
  isMinecraftTypeSupported,
  minecraftAttributionOf,
  minecraftBlockerText,
  minecraftBuildSummary,
  minecraftCoreMeta,
  minecraftDefaultDockerPort,
  minecraftDefaultMode,
  minecraftDirectorySuggestion,
  minecraftDraftWithRuntime,
  minecraftDraftWithServerPort,
  minecraftEnvironmentTrusted,
  minecraftEnvironmentView,
  minecraftFingerprint,
  minecraftInstanceConfigForMode,
  minecraftInstanceFieldErrors,
  minecraftInstanceModeLabel,
  minecraftJavaMajorText,
  minecraftMountTargetIssue,
  minecraftPlatformText,
  minecraftPreservedNote,
  minecraftRuntimeCandidates,
  minecraftRuntimeDeployModeText,
  minecraftRuntimeDetail,
  minecraftRuntimeKeyOf,
  minecraftRuntimeModes,
  minecraftRuntimeSummary,
  minecraftRuntimeTitle,
  minecraftSourceText,
  minecraftSubmitNotice,
  minecraftVersions,
  resolveMinecraftRuntime,
  utf8ByteLength,
  validateMinecraftBuild,
  validateMinecraftDirectory,
  validateMinecraftMemory,
  validateMinecraftName,
  validateMinecraftServer,
} from '../src/pages/deployments/minecraftModel.ts';
import { submitFailureUncertain } from '../src/pages/deployments/model.ts';
import { taskProgressView, taskTypeLabel } from '../src/lib/tasks.ts';
import {
  deployWizardSteps,
  minecraftWizardSteps,
  visibleStepIndex,
} from '../src/state/nodeMode/model.ts';
import { ROUTE_HASH, resolveLocation } from '../src/routes.ts';

const NODE_OPTIONS = {
  nodeId: 'node-1',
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
};

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;

/** 受管 JDK：新服务端只为 Minecraft 部署声明固定 PTY */
const RUNTIME_JDK = {
  kind: 'managedJdk',
  environmentId: 'env-jdk-21',
  version: '21.0.5+11',
  provider: 'temurin',
  javaMajors: [21],
  modes: ['pty'],
};

/** 官方 Java 多 JDK 镜像：只有 Docker */
const RUNTIME_IMAGE = {
  kind: 'image',
  engineId: 'minecraft-java',
  expectedImageId: IMAGE_ID,
  reference: 'docker.io/xiaozhu674/game_container:minecraft-java-latest',
  javaMajors: [21],
  modes: ['docker'],
};

/** 旧版本 JDK：与当前版本所需 Java 不匹配 */
const RUNTIME_JDK17 = {
  kind: 'managedJdk',
  environmentId: 'env-jdk-17',
  version: '17.0.13+11',
  provider: 'temurin',
  javaMajors: [17],
  modes: ['pty'],
};

/** 旧节点/旧服务端只声明普通原生：新部署不可用，也不回退 */
const RUNTIME_JDK_NATIVE_ONLY = {
  ...RUNTIME_JDK,
  environmentId: 'env-jdk-21-native-only',
  modes: ['native'],
};

/** 旧服务端同时返回两种方式：新部署只取固定 PTY，不提供普通原生 */
const RUNTIME_JDK_LEGACY_MODES = {
  ...RUNTIME_JDK,
  environmentId: 'env-jdk-21-legacy-modes',
  modes: ['native', 'pty'],
};

function nativeFeatures(overrides = {}) {
  return {
    limits: true,
    udp: false,
    env: false,
    workingDir: false,
    stopInput: false,
    recordLogs: true,
    managedStdin: true,
    cpuCores: true,
    networkMode: false,
    ...overrides,
  };
}

function dockerFeatures(overrides = {}) {
  return {
    limits: true,
    udp: true,
    env: true,
    workingDir: true,
    stopInput: true,
    recordLogs: false,
    managedStdin: false,
    cpuCores: true,
    networkMode: true,
    ...overrides,
  };
}

function draft(overrides = {}) {
  return {
    ...defaultMinecraftDraft(),
    nodeId: 'node-1',
    minecraftVersion: '1.21.4',
    directory: '/srv/gsm/minecraft',
    core: 'vanilla',
    acceptEula: true,
    ...overrides,
  };
}

/**
 * 组一份可提交的完整输入：按平台/所需 Java 解析运行环境，实例参数默认与解析出的方式一致。
 * 默认 Linux + 受管 JDK（固定原生 PTY）。
 */
function buildDraft(overrides = {}) {
  const base = draft(overrides);
  const platform = overrides.platform ?? 'linux';
  const javaMajor = overrides.javaMajor ?? 21;
  const runtimes = overrides.runtimes ?? [RUNTIME_JDK];
  const runtimeExplicit = overrides.runtimeExplicit ?? Boolean(overrides.runtimeKey);
  const state = resolveMinecraftRuntime({
    runtimes,
    javaMajor,
    key: overrides.runtimeKey ?? base.runtimeKey,
    explicit: runtimeExplicit,
  });
  const mode = overrides.mode ?? state.mode ?? 'pty';
  return {
    ...base,
    requestId: overrides.requestId ?? 'req-1',
    platform,
    javaMajor,
    runtime: overrides.runtime ?? state.runtime,
    mode,
    runtimeKey: overrides.runtimeKey ?? state.key,
    runtimeExplicit: overrides.runtimeExplicit ?? state.explicit,
    features: overrides.features ?? nativeFeatures(),
    config: overrides.config ?? minecraftDefaultInstanceConfig(mode, base.server.port),
  };
}

test('契约路径：环境、清单与按原编号查询的地址稳定', () => {
  assert.equal(MINECRAFT_DEPLOYMENT_PATH, '/api/v1/game-deployments/minecraft');
  assert.equal(
    minecraftEnvironmentPath('node 1'),
    '/api/v1/game-deployments/minecraft/environment?nodeId=node%201',
  );
  // 只带节点：读版本列表；带核心才限定来源
  assert.equal(
    minecraftCatalogPath({ nodeId: 'n1' }),
    '/api/v1/game-deployments/minecraft/catalog?nodeId=n1',
  );
  assert.equal(
    minecraftCatalogPath({ nodeId: 'n1', core: 'paper' }),
    '/api/v1/game-deployments/minecraft/catalog?nodeId=n1&core=paper',
  );
  // 不带版本时不发送版本与构建；空构建表示使用上游推荐
  assert.equal(
    minecraftCatalogPath({ nodeId: 'n1', core: 'paper', build: '123' }),
    '/api/v1/game-deployments/minecraft/catalog?nodeId=n1&core=paper',
  );
  assert.equal(
    minecraftCatalogPath({ nodeId: 'n1', core: 'paper', minecraftVersion: '1.21.4' }),
    '/api/v1/game-deployments/minecraft/catalog?nodeId=n1&core=paper&minecraftVersion=1.21.4',
  );
  assert.equal(
    minecraftCatalogPath({
      nodeId: 'n1',
      core: 'paper',
      minecraftVersion: '1.21.4',
      build: ' 496 ',
    }),
    '/api/v1/game-deployments/minecraft/catalog?nodeId=n1&core=paper&minecraftVersion=1.21.4&build=496',
  );
  assert.equal(
    minecraftOperationPath('op/1'),
    '/api/v1/game-deployments/minecraft/operations/op%2F1',
  );
});

test('部署类型：Minecraft 只在后端返回时可用，加载中不放行', () => {
  assert.equal(MINECRAFT_TYPE_ID, 'minecraft');
  assert.equal(isMinecraftTypeSupported(undefined, true), false);
  assert.equal(isMinecraftTypeSupported([{ id: 'steam', label: 'Steam' }], false), false);
  assert.equal(
    isMinecraftTypeSupported(
      [
        { id: 'steam', label: 'Steam' },
        { id: 'minecraft', label: 'Minecraft Java' },
      ],
      false,
    ),
    true,
  );
});

test('向导步骤：Minecraft 没有 Steam 账户步骤，单节点隐藏目标步骤', () => {
  assert.deepEqual(minecraftWizardSteps(false), [0, 1, 3]);
  assert.deepEqual(minecraftWizardSteps(true), [0, 3]);
  // Steam 步骤映射保持不变
  assert.deepEqual(deployWizardSteps(false), [0, 1, 2, 3]);
  assert.deepEqual(deployWizardSteps(true), [0, 2, 3]);
  assert.equal(visibleStepIndex(minecraftWizardSteps(true), 3), 1);
  assert.equal(visibleStepIndex(minecraftWizardSteps(false), 3), 2);
  assert.equal(visibleStepIndex(minecraftWizardSteps(true), 2), 0);
  const page = readFileSync(new URL('../src/pages/deployments/GameDeployPage.tsx', import.meta.url), 'utf8');
  // Semi 对每个直接子元素注入 stepNumber；Fragment 不能接收，也不能合并两步。
  const steps = page.match(/<Steps\s[\s\S]*?<\/Steps>/)?.[0];
  assert.doesNotMatch(steps, /<>|<([\w.]+\.)?Fragment\b/);
});

test('默认草稿：名称、内存与服务端选项取契约默认值，EULA 默认未勾选', () => {
  const fresh = defaultMinecraftDraft();
  assert.equal(fresh.instanceName, MINECRAFT_DEFAULT_NAME);
  assert.equal(fresh.core, 'vanilla');
  assert.equal(fresh.minecraftVersion, '');
  assert.equal(fresh.build, '');
  assert.equal(fresh.directory, '');
  assert.equal(fresh.memoryMinMb, MINECRAFT_DEFAULT_MEMORY_MIN_MB);
  assert.equal(fresh.memoryMaxMb, MINECRAFT_DEFAULT_MEMORY_MAX_MB);
  assert.deepEqual(fresh.server, MINECRAFT_DEFAULT_SERVER);
  assert.equal(fresh.server.port, 25565);
  assert.equal(fresh.server.onlineMode, true);
  assert.equal(fresh.server.maxPlayers, 20);
  assert.equal(fresh.server.motd, 'A Minecraft Server');
  assert.equal(fresh.server.levelName, 'world');
  assert.equal(fresh.acceptEula, false);
  // 运行环境默认未选择；实例参数默认按固定原生 PTY，启动命令交给部署结果生成
  assert.equal(fresh.runtimeKey, '');
  assert.equal(fresh.runtimeExplicit, false);
  assert.equal(fresh.config.mode, 'pty');
  assert.equal(fresh.commandCustom, false);
  assert.equal(fresh.startCommand, '');
  assert.equal('stopInput' in fresh, false);
  assert.equal('modeChoice' in fresh, false);
  assert.equal(fresh.cpuCoresText, '');
  assert.equal('javaPath' in fresh, false);
  // 每次返回新的 server 对象，避免共享引用
  assert.notEqual(defaultMinecraftDraft().server, fresh.server);
  // 核心元数据覆盖四种核心，原版不支持构建号
  for (const core of ['vanilla', 'paper', 'fabric', 'forge']) {
    assert.ok(minecraftCoreMeta(core) !== undefined);
  }
  assert.equal(minecraftCoreMeta('vanilla')?.supportsBuild, false);
  assert.equal(minecraftCoreMeta('Paper')?.id, 'paper');
  assert.equal(minecraftCoreMeta('unknown'), undefined);
});

test('校验：名称按 UTF-8 字节计，拒绝空值与控制字符', () => {
  assert.match(validateMinecraftName(''), /请填写实例名称/);
  assert.match(validateMinecraftName('   '), /请填写实例名称/);
  assert.equal(validateMinecraftName('Minecraft Java'), undefined);
  // 21 个汉字 = 63 字节通过；22 个汉字 = 66 字节超出
  const bytes21 = '汉'.repeat(21);
  assert.equal(utf8ByteLength(bytes21), 63);
  assert.equal(validateMinecraftName(bytes21), undefined);
  assert.match(validateMinecraftName('汉'.repeat(22)), /64 个 UTF-8 字节，当前 66 字节/);
  assert.match(validateMinecraftName('a\u0000b'), /控制字符/);
});

test('校验：内存 MiB 整数 128..262144，最小不大于最大', () => {
  assert.equal(validateMinecraftMemory(128, 128), undefined);
  assert.equal(validateMinecraftMemory(1024, 4096), undefined);
  assert.equal(validateMinecraftMemory(262144, 262144), undefined);
  assert.match(validateMinecraftMemory(undefined, 4096), /最小内存/);
  assert.match(validateMinecraftMemory(1024, undefined), /最大内存/);
  assert.match(validateMinecraftMemory(127, 4096), /最小内存/);
  assert.match(validateMinecraftMemory(1024, 262145), /最大内存/);
  assert.match(validateMinecraftMemory(1024.5, 4096), /最小内存/);
  assert.match(validateMinecraftMemory(8192, 4096), /不能大于最大内存/);
});

test('校验：服务端选项的端口、人数、MOTD 字节与世界名', () => {
  const base = { ...MINECRAFT_DEFAULT_SERVER };
  assert.equal(validateMinecraftServer(base), undefined);
  assert.match(validateMinecraftServer({ ...base, port: 0 }), /1–65535/);
  assert.match(validateMinecraftServer({ ...base, port: 65536 }), /1–65535/);
  assert.match(validateMinecraftServer({ ...base, port: 25565.5 }), /1–65535/);
  assert.match(validateMinecraftServer({ ...base, maxPlayers: 0 }), /1–1000/);
  assert.match(validateMinecraftServer({ ...base, maxPlayers: 1001 }), /1–1000/);
  assert.match(validateMinecraftServer({ ...base, motd: 'a\u0007b' }), /控制字符/);
  assert.equal(utf8ByteLength('汉'.repeat(42)), 126);
  assert.equal(validateMinecraftServer({ ...base, motd: '汉'.repeat(42) }), undefined);
  assert.match(validateMinecraftServer({ ...base, motd: '汉'.repeat(43) }), /128 个 UTF-8 字节/);
  assert.match(validateMinecraftServer({ ...base, levelName: '..' }), /不能是 \. 或 \.\./);
  assert.match(validateMinecraftServer({ ...base, levelName: '.' }), /不能是 \. 或 \.\./);
  assert.match(validateMinecraftServer({ ...base, levelName: 'a b' }), /字母、数字/);
  assert.match(validateMinecraftServer({ ...base, levelName: '' }), /字母、数字/);
  assert.match(validateMinecraftServer({ ...base, levelName: 'a'.repeat(65) }), /字母、数字/);
  assert.equal(validateMinecraftServer({ ...base, levelName: 'world_1.21-test' }), undefined);
});

test('校验：构建号按核心区分，空值表示使用上游推荐', () => {
  assert.equal(validateMinecraftBuild('vanilla', ''), undefined);
  assert.match(validateMinecraftBuild('vanilla', '496'), /原版（Vanilla）不使用构建号/);
  assert.equal(validateMinecraftBuild('paper', ''), undefined);
  assert.equal(validateMinecraftBuild('paper', '496'), undefined);
  assert.equal(validateMinecraftBuild('paper', '123456789'), undefined);
  assert.match(validateMinecraftBuild('paper', '1234567890'), /1–9 位数字/);
  assert.match(validateMinecraftBuild('paper', '1a'), /1–9 位数字/);
  assert.equal(validateMinecraftBuild('fabric', '0.16.9'), undefined);
  assert.equal(validateMinecraftBuild('forge', '1.21.4-54.0.16'), undefined);
  assert.match(validateMinecraftBuild('forge', 'x'.repeat(33)), /32 个版本字符/);
  assert.match(validateMinecraftBuild('fabric', '  '.repeat(1) + 'ok\u0001'), /控制字符/);
});

test('运行环境：只按所需 Java 主版本精确筛选，不从别的主版本推断', () => {
  assert.deepEqual(
    minecraftRuntimeCandidates([RUNTIME_JDK, RUNTIME_IMAGE, RUNTIME_JDK17], 21).map(
      (item) => item.environmentId ?? item.engineId,
    ),
    ['env-jdk-21', 'minecraft-java'],
  );
  assert.deepEqual(
    minecraftRuntimeCandidates([RUNTIME_JDK, RUNTIME_IMAGE, RUNTIME_JDK17], 17).map((item) =>
      minecraftRuntimeKeyOf(item),
    ),
    ['managedJdk:env-jdk-17'],
  );
  // 未读取到所需 Java、或没有匹配项时不给候选
  assert.deepEqual(minecraftRuntimeCandidates([RUNTIME_JDK], undefined), []);
  assert.deepEqual(minecraftRuntimeCandidates([RUNTIME_JDK17], 21), []);
  // 没有声明固定运行方式的条目不作为候选，也不回退到普通原生
  assert.deepEqual(
    minecraftRuntimeCandidates([{ ...RUNTIME_JDK, modes: [] }], 21),
    [],
  );
  assert.deepEqual(minecraftRuntimeCandidates([RUNTIME_JDK_NATIVE_ONLY], 21), []);
  assert.deepEqual(
    minecraftRuntimeCandidates([{ ...RUNTIME_IMAGE, modes: ['native', 'pty'] }], 21),
    [],
  );
  // 旧服务端同时声明 native 与 pty 时仍作为候选，但固定方式只取 pty
  assert.deepEqual(
    minecraftRuntimeCandidates([RUNTIME_JDK_LEGACY_MODES], 21).map((item) => item.environmentId),
    ['env-jdk-21-legacy-modes'],
  );
  // 重复项按稳定键去重
  assert.equal(minecraftRuntimeCandidates([RUNTIME_JDK, { ...RUNTIME_JDK }], 21).length, 1);
  assert.deepEqual(minecraftRuntimeModes(RUNTIME_JDK), ['pty']);
  assert.deepEqual(minecraftRuntimeModes({ ...RUNTIME_IMAGE, modes: ['docker', 'weird'] }), ['docker']);
  assert.equal(minecraftInstanceModeLabel('pty'), '原生 PTY');
  assert.equal(minecraftInstanceModeLabel(''), '未确定');
  // 标题/明细/摘要只按后端返回值展示，缺字段不编造
  assert.match(minecraftRuntimeTitle(RUNTIME_JDK), /受管 JDK · Java 21/);
  assert.match(minecraftRuntimeTitle(RUNTIME_IMAGE), /官方 Java 多 JDK 镜像 · Java 21/);
  assert.match(minecraftRuntimeDetail(RUNTIME_JDK), /21\.0\.5\+11 · temurin/);
  assert.match(minecraftRuntimeDetail(RUNTIME_IMAGE), /minecraft-java-latest/);
  assert.match(
    minecraftRuntimeDetail({ kind: 'managedJdk', environmentId: 'env-x', javaMajors: [21], modes: ['pty'] }),
    /版本未返回 · 来源未返回/,
  );
  assert.equal(minecraftRuntimeDeployModeText(RUNTIME_JDK), '原生 PTY（固定）');
  assert.equal(minecraftRuntimeDeployModeText(RUNTIME_IMAGE), 'Docker 容器（固定）');
  assert.match(minecraftRuntimeDeployModeText(RUNTIME_JDK_NATIVE_ONLY), /不可部署/);
  const both = minecraftRuntimeSummary([RUNTIME_JDK, RUNTIME_IMAGE]);
  assert.deepEqual(both.modes, ['pty', 'docker']);
  assert.match(both.text, /2 项（受管 JDK 1 · 官方 Java 镜像 1）/);
  assert.deepEqual(minecraftRuntimeSummary([RUNTIME_JDK_NATIVE_ONLY]).modes, []);
  assert.match(minecraftRuntimeSummary(undefined).text, /未返回可用运行环境/);
});

test('运行环境：唯一候选自动选中，多个候选必须显式选择，默认固定 PTY/Docker', () => {
  // 唯一候选：自动选中；受管 JDK 在 Linux 与 Windows 都默认固定 PTY，不接受普通原生
  const linux = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK],
    javaMajor: 21,
    key: '',
  });
  assert.equal(linux.runtime?.environmentId, 'env-jdk-21');
  assert.equal(linux.mode, 'pty');
  assert.equal(linux.key, 'managedJdk:env-jdk-21');
  assert.equal(linux.requirement, undefined);

  const windows = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK],
    javaMajor: 21,
    key: '',
  });
  assert.equal(windows.mode, 'pty');
  assert.equal(minecraftDefaultMode(RUNTIME_JDK, 'linux'), 'pty');
  assert.equal(minecraftDefaultMode(RUNTIME_JDK, 'windows'), 'pty');
  assert.equal(minecraftDefaultMode(RUNTIME_JDK_NATIVE_ONLY, 'linux'), undefined);
  assert.equal(minecraftDefaultMode(RUNTIME_JDK_NATIVE_ONLY, 'windows'), undefined);
  // 旧服务端同时报 native/pty 也只取固定 PTY，不存在改选普通原生的入口
  assert.equal(minecraftDefaultMode(RUNTIME_JDK_LEGACY_MODES, 'linux'), 'pty');
  assert.equal(
    resolveMinecraftRuntime({ runtimes: [RUNTIME_JDK_LEGACY_MODES], javaMajor: 21 }).mode,
    'pty',
  );

  const windowsImage = resolveMinecraftRuntime({
    runtimes: [RUNTIME_IMAGE],
    javaMajor: 21,
    key: '',
  });
  assert.equal(windowsImage.mode, 'docker');
  assert.equal(minecraftDefaultMode(RUNTIME_IMAGE, 'linux'), 'docker');
  assert.equal(minecraftDefaultMode({ ...RUNTIME_IMAGE, modes: ['pty', 'native'] }, 'linux'), undefined);

  // 没有匹配 PTY 的受管 JDK：明确不可部署，不从 native 回落
  const noPty = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK_NATIVE_ONLY],
    javaMajor: 21,
    key: '',
  });
  assert.equal(noPty.runtime, undefined);
  assert.equal(noPty.mode, undefined);
  assert.equal(noPty.candidates.length, 0);
  assert.match(noPty.requirement ?? '', /不可部署/);
  assert.match(noPty.requirement ?? '', /所需的固定运行方式/);
  // 没有 Docker 能力的项目镜像同样不回落
  const noDocker = resolveMinecraftRuntime({
    runtimes: [{ ...RUNTIME_IMAGE, modes: ['pty'] }],
    javaMajor: 21,
    key: '',
  });
  assert.equal(noDocker.runtime, undefined);
  assert.equal(noDocker.mode, undefined);
  assert.match(noDocker.requirement ?? '', /不可部署/);
  assert.match(noDocker.requirement ?? '', /所需的固定运行方式/);

  // 多个候选：不自动选择，必须显式
  const multiple = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK, RUNTIME_IMAGE],
    javaMajor: 21,
    key: '',
  });
  assert.equal(multiple.runtime, undefined);
  assert.equal(multiple.key, '');
  assert.match(multiple.requirement ?? '', /请手动选择一个/);
  assert.equal(multiple.candidates.length, 2);

  // 用户显式选择后保持；选择键与镜像 ID 绑定
  const explicit = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK, RUNTIME_IMAGE],
    javaMajor: 21,
    key: minecraftRuntimeKeyOf(RUNTIME_IMAGE),
    explicit: true,
  });
  assert.equal(explicit.runtime?.engineId, 'minecraft-java');
  assert.equal(explicit.mode, 'docker');
  assert.equal(explicit.explicit, true);

  // 旧选择不在新候选里：清空并要求重选
  const stale = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK17],
    javaMajor: 21,
    key: minecraftRuntimeKeyOf(RUNTIME_JDK),
    explicit: true,
  });
  assert.equal(stale.runtime, undefined);
  assert.match(stale.requirement ?? '', /没有与 Java 21 匹配/);
  assert.match(stale.requirement ?? '', /不可部署/);

  // 尚未解析出 Java 前不展示候选，避免误读唯一环境
  const beforeVersion = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK],
    javaMajor: undefined,
    key: '',
  });
  assert.equal(beforeVersion.runtime, undefined);
  assert.match(beforeVersion.requirement ?? '', /先选择 Minecraft 版本/);

  // 唯一候选是自动推荐，不是用户显式确认
  assert.equal(linux.explicit, false);
});

test('运行环境：自动唯一候选不算显式选择，出现多个候选必须重新确认', () => {
  const unique = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK],
    javaMajor: 21,
    key: '',
    explicit: false,
  });
  assert.equal(unique.explicit, false);
  assert.equal(unique.mode, 'pty');

  // 自动推荐会写入草稿供提交与字段推荐使用，但不算用户确认
  const auto = minecraftDraftWithRuntime(draft(), unique.runtime, unique.explicit);
  assert.equal(auto.runtimeKey, minecraftRuntimeKeyOf(RUNTIME_JDK));
  assert.equal(auto.runtimeExplicit, false);
  assert.equal(auto.config.mode, 'pty');
  assert.ok(buildMinecraftInput(buildDraft({ runtimes: [RUNTIME_JDK] })).input !== undefined);

  // 同页刷新环境/版本后出现第二个候选：旧 key 不再被当成用户选择
  const two = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK, RUNTIME_IMAGE],
    javaMajor: 21,
    key: auto.runtimeKey,
    explicit: auto.runtimeExplicit,
  });
  assert.equal(two.runtime, undefined);
  assert.equal(two.key, '');
  assert.match(two.requirement ?? '', /请手动选择一个/);

  // 再次写回同一运行环境且未确认：固定方式不变，explicit 仍为 false
  const repeated = minecraftDraftWithRuntime(auto, unique.runtime, false);
  assert.equal(repeated.config.mode, 'pty');
  assert.equal(repeated.runtimeExplicit, false);

  // 点确认（或点已有默认项）即视为明确选择，之后多候选中仍保持
  const confirmed = minecraftDraftWithRuntime(auto, unique.runtime, true);
  assert.equal(confirmed.runtimeExplicit, true);
  assert.equal(confirmed.runtimeKey, minecraftRuntimeKeyOf(RUNTIME_JDK));
  assert.equal(confirmed.config.mode, 'pty');
  const kept = resolveMinecraftRuntime({
    runtimes: [RUNTIME_JDK, RUNTIME_IMAGE],
    javaMajor: 21,
    key: confirmed.runtimeKey,
    explicit: confirmed.runtimeExplicit,
  });
  assert.equal(kept.runtime?.environmentId, 'env-jdk-21');
  assert.equal(kept.explicit, true);

  // 提交只在显式选择时核对 key；自动推荐不因 key 为空被拦下
  const autoBase = buildDraft({ runtimes: [RUNTIME_JDK] });
  assert.equal(autoBase.runtimeExplicit, false);
  assert.match(
    buildMinecraftInput({ ...autoBase, runtimeKey: 'managedJdk:other', runtimeExplicit: true }).error ??
      '',
    /运行环境选择已变化/,
  );
});

test('版本详情返回的首帧：PTY 草稿切到唯一 Docker 环境，不等副作用写回', () => {
  const base = minecraftDraftWithServerPort(draft(), 25566);
  assert.equal(base.config.mode, 'pty');
  for (const [runtimes, javaMajor] of [[[RUNTIME_IMAGE], undefined], [undefined, 21], [null, 21], [[], 21]]) {
    const state = resolveMinecraftRuntime({ runtimes, javaMajor });
    assert.equal(state.mode, undefined);
    assert.equal(minecraftDraftWithRuntime(base, state.runtime, state.explicit), base);
  }
  const state = resolveMinecraftRuntime({ runtimes: [RUNTIME_IMAGE], javaMajor: 21 });
  const current = minecraftDraftWithRuntime(base, state.runtime, state.explicit);
  assert.equal(current.config.mode, 'docker');
  assert.deepEqual(current.config.mounts, []);
  assert.deepEqual(current.config.ports, [{ hostPort: 25566, containerPort: 25566, protocol: 'tcp' }]);
  const built = buildMinecraftInput({
    ...current, ...state, requestId: 'req-1', platform: 'linux', features: dockerFeatures(),
  });
  // TCP 为提交协议默认值，不重复发送。
  assert.deepEqual(built.input?.instance.config.ports, [{ hostPort: 25566, containerPort: 25566 }], built.error);

  const step = readFileSync(new URL('../src/pages/deployments/MinecraftServerStep.tsx', import.meta.url), 'utf8');
  assert.match(step, /const runtimeDraft = minecraftDraftWithRuntime\(draft, runtime, runtimeState.explicit\)/);
  assert.match(step, /<InstanceConfigFields\s+mode=\{mode\}\s+value=\{runtimeDraft.config\}/);
  assert.doesNotMatch(step, /\bdraft\.(config|stopInput)\b/);
  assert.match(step, /buildMinecraftInput\(\{\s*\.\.\.runtimeDraft,/);
});

test('运行方式固定：换算实例参数但不写入任意停止命令，也不回退普通原生', () => {
  const base = draft();
  const toDocker = minecraftDraftWithRuntime(base, RUNTIME_IMAGE);
  assert.equal(toDocker.runtimeKey, minecraftRuntimeKeyOf(RUNTIME_IMAGE));
  assert.equal(toDocker.config.mode, 'docker');
  assert.deepEqual(
    (toDocker.config.ports ?? []).map((port) => [port.hostPort, port.containerPort, port.protocol]),
    [[25565, 25565, 'tcp']],
  );
  assert.equal('stopInput' in toDocker, false);

  const toPty = minecraftDraftWithRuntime(base, RUNTIME_JDK);
  assert.equal(toPty.config.mode, 'pty');
  assert.equal('stopInput' in toPty, false);
  // 旧服务端同时声明 native 与 pty：草稿仍只换算为固定 PTY
  const legacy = minecraftDraftWithRuntime(base, RUNTIME_JDK_LEGACY_MODES);
  assert.equal(legacy.config.mode, 'pty');
  // 没有声明固定方式的运行环境不改变草稿，不回退到普通原生
  assert.equal(minecraftDraftWithRuntime(base, RUNTIME_JDK_NATIVE_ONLY), base);
  const fromPty = draft({ config: minecraftDefaultInstanceConfig('pty', 25565) });
  assert.equal(minecraftDraftWithRuntime(fromPty, RUNTIME_JDK_NATIVE_ONLY).config.mode, 'pty');
  assert.equal(fromPty.config.mode, 'pty');
  // 未解析出运行环境时不改动草稿
  assert.equal(minecraftDraftWithRuntime(base, undefined), base);

  // 显式确认运行环境：记下确认位，换到另一个受管 JDK 仍固定 PTY
  const ptyChoice = minecraftDraftWithRuntime(base, RUNTIME_JDK, true);
  assert.equal(ptyChoice.runtimeExplicit, true);
  assert.equal(ptyChoice.config.mode, 'pty');
  const otherJdk = minecraftDraftWithRuntime(
    ptyChoice,
    { ...RUNTIME_JDK, environmentId: 'env-jdk-21-other' },
  );
  assert.equal(otherJdk.config.mode, 'pty');
  assert.equal(otherJdk.runtimeKey, 'managedJdk:env-jdk-21-other');

  const nativeConfig = minecraftInstanceConfigForMode(
    { mode: 'native', startCommand: '', recordLogs: false, managedStdin: true, limits: { taskLimit: 2 } },
    'pty',
    25565,
  );
  assert.deepEqual(nativeConfig, { mode: 'pty', startCommand: '' });
  const backToNative = minecraftInstanceConfigForMode(
    { mode: 'docker', image: 'x', startCommand: '', ports: [], mounts: [] },
    'native',
    25565,
  );
  assert.equal(backToNative.mode, 'native');
  assert.equal(backToNative.recordLogs, true);
  assert.equal('ports' in backToNative, false);
  assert.deepEqual(minecraftDefaultDockerPort(30000), {
    hostPort: 30000,
    containerPort: 30000,
    protocol: 'tcp',
  });
  assert.deepEqual(minecraftDefaultDockerPort(Number.NaN), {
    hostPort: 25565,
    containerPort: 25565,
    protocol: 'tcp',
  });
});

test('Docker 端口：改服务端端口只同步未改动的单条默认 Bridge 映射', () => {
  const docker = minecraftDraftWithRuntime(draft(), RUNTIME_IMAGE);
  const synced = minecraftDraftWithServerPort(docker, 25566);
  assert.equal(synced.server.port, 25566);
  assert.deepEqual(synced.config.ports, [
    { hostPort: 25566, containerPort: 25566, protocol: 'tcp' },
  ]);
  // 连续修改继续跟随
  assert.deepEqual(minecraftDraftWithServerPort(synced, 25570).config.ports, [
    { hostPort: 25570, containerPort: 25570, protocol: 'tcp' },
  ]);

  const keep = (config) => {
    const draftValue = { ...docker, config: { ...docker.config, ...config } };
    assert.deepEqual(
      minecraftDraftWithServerPort(draftValue, 25566).config.ports,
      draftValue.config.ports,
    );
  };
  // 手动映射、自动分配、主机地址、host 网络与显式空映射都保留
  keep({ ports: [{ hostPort: 30000, containerPort: 25565, protocol: 'tcp' }] });
  keep({ ports: [{ containerPort: 25565, autoHostPort: true }] });
  keep({ ports: [{ hostIp: '0.0.0.0', hostPort: 25565, containerPort: 25565, protocol: 'tcp' }] });
  keep({ ports: [{ hostPort: 25565, containerPort: 25565, protocol: 'udp' }] });
  keep({ networkMode: 'host' });
  keep({ ports: [] });

  // 非 Docker 草稿没有端口行，只改服务端端口：默认的固定 PTY 与残留的普通原生草稿都一样
  const pty = minecraftDraftWithServerPort(draft(), 25566);
  assert.equal(pty.server.port, 25566);
  assert.equal(pty.config.mode, 'pty');
  assert.equal('ports' in pty.config, false);
  const native = minecraftDraftWithServerPort(
    draft({ config: minecraftDefaultInstanceConfig('native', 25565) }),
    25566,
  );
  assert.equal(native.server.port, 25566);
  assert.equal(native.config.mode, 'native');
  assert.equal('ports' in native.config, false);
});

test('实例参数：额外挂载不能覆盖 /data 及其祖先或子路径', () => {
  assert.equal(minecraftMountTargetIssue('/config'), undefined);
  assert.equal(minecraftMountTargetIssue('/data-backup'), undefined);
  assert.match(minecraftMountTargetIssue('/data'), /主数据挂载/);
  assert.match(minecraftMountTargetIssue('/data/'), /主数据挂载/);
  assert.match(minecraftMountTargetIssue('/data/world'), /主数据挂载/);
  assert.match(minecraftMountTargetIssue('/'), /容器根目录/);
  assert.match(minecraftMountTargetIssue('data'), /绝对 Unix 路径/);
  assert.match(minecraftMountTargetIssue(''), /不能为空/);
  assert.equal(MINECRAFT_RESERVED_MOUNT_ROOT, '/data');
});

test('校验：目录按视图区分，宿主路径拒绝根目录与上级目录', () => {
  assert.equal(validateMinecraftDirectory('/srv/gsm/mc', 'host', 'linux'), undefined);
  assert.match(validateMinecraftDirectory('/', 'host', 'linux'), /根目录/);
  assert.match(validateMinecraftDirectory('/srv/../etc', 'host', 'linux'), /上级目录/);
  assert.equal(validateMinecraftDirectory('/srv/gsm/mc', 'file', 'linux'), undefined);
  assert.match(validateMinecraftDirectory('/', 'file', 'linux'), /授权根/);
  assert.match(validateMinecraftDirectory('/a//b', 'file', 'linux'), /重复的 \//);
});

test('默认目录：Linux 授权根用 / 建议与代次，Windows/旧节点用宿主起点', () => {
  assert.deepEqual(minecraftDirectorySuggestion(NODE_OPTIONS), {
    directory: '/req-virtual',
    view: 'file',
    generation: 'gen-root-1',
  });
  assert.deepEqual(
    minecraftDirectorySuggestion({ ...NODE_OPTIONS, suggestedFilePath: '' }),
    { directory: '', view: 'file', generation: 'gen-root-1' },
  );
  assert.deepEqual(
    minecraftDirectorySuggestion({
      ...NODE_OPTIONS,
      os: 'windows',
      basePath: 'D:\\GSM',
      hostBasePath: '',
      directoryGeneration: '',
      suggestedPath: 'D:\\GSM\\req',
    }),
    { directory: 'D:\\GSM\\req', view: 'host' },
  );
  // 旧节点只有宿主起点：按宿主建议，不伪造 / 与代次
  assert.deepEqual(
    minecraftDirectorySuggestion({
      ...NODE_OPTIONS,
      hostBasePath: '',
      directoryGeneration: '',
      suggestedFilePath: '',
      suggestedPath: '/srv/gsm/req',
    }),
    { directory: '/srv/gsm/req', view: 'host' },
  );
  assert.deepEqual(minecraftDirectorySuggestion(undefined), { directory: '', view: 'host' });
});

test('载荷：服务端五字段齐全、EULA 显式同意、运行环境与实例参数显式提交', () => {
  const hostBuilt = buildMinecraftInput(
    buildDraft({
      requestId: 'req-1',
      server: { port: 25566, onlineMode: false, maxPlayers: 30, motd: '测试服', levelName: 'world2' },
    }),
  );
  assert.deepEqual(hostBuilt.input, {
    requestId: 'req-1',
    nodeId: 'node-1',
    instanceName: MINECRAFT_DEFAULT_NAME,
    core: 'vanilla',
    minecraftVersion: '1.21.4',
    directory: '/srv/gsm/minecraft',
    acceptEula: true,
    memory: { minMb: 1024, maxMb: 4096 },
    server: { port: 25566, onlineMode: false, maxPlayers: 30, motd: '测试服', levelName: 'world2' },
    runtime: { kind: 'managedJdk', environmentId: 'env-jdk-21' },
    // 受管 JDK 固定原生 PTY：没有可选运行参数，也不提交停止命令
    instance: { mode: 'pty' },
  });
  // 宿主路径不携带 directoryView / directoryGeneration；不再提交任意 Java 路径
  assert.equal('directoryView' in (hostBuilt.input ?? {}), false);
  assert.equal('directoryGeneration' in (hostBuilt.input ?? {}), false);
  assert.equal('build' in (hostBuilt.input ?? {}), false);
  assert.equal('javaPath' in (hostBuilt.input ?? {}), false);

  // 本地草稿不等于选定运行环境：残留的普通原生参数与停止命令不会混进固定 PTY 的载荷
  const staleNative = buildMinecraftInput(
    buildDraft({
      requestId: 'req-1b',
      config: {
        mode: 'native',
        startCommand: '',
        recordLogs: false,
        managedStdin: true,
        limits: { taskLimit: 2 },
      },
      cpuCoresText: '0 2',
      stopInput: 'stop',
    }),
  );
  assert.deepEqual(staleNative.input?.instance, { mode: 'pty' });
  // 旧草稿里的普通原生方式本身不可提交
  assert.match(
    buildMinecraftInput(buildDraft({ requestId: 'req-1c', mode: 'native' })).error ?? '',
    /固定为原生 PTY/,
  );

  const fileBuilt = buildMinecraftInput(
    buildDraft({
      requestId: 'req-2',
      directory: '/mc',
      directoryView: 'file',
      directoryGeneration: ' gen-1 ',
    }),
  );
  assert.equal(fileBuilt.input?.directory, '/mc');
  assert.equal(fileBuilt.input?.directoryView, 'file');
  assert.equal(fileBuilt.input?.directoryGeneration, 'gen-1');

  // 镜像运行环境：只提交 engineId 与已核验镜像 ID；Docker 端口显式提交
  const dockerBuilt = buildMinecraftInput(
    buildDraft({
      runtimes: [RUNTIME_IMAGE],
      requestId: 'req-5',
      features: dockerFeatures(),
      cpuCoresText: '1',
      config: {
        mode: 'docker',
        image: '',
        startCommand: '',
        ports: [{ containerPort: 25565, protocol: 'tcp', autoHostPort: true }],
        mounts: [{ source: '/srv/gsm/extra', target: '/extra', readOnly: true }],
        env: { JAVA_OPTS: '-Dx=1' },
        networkMode: 'bridge',
        limits: { cpuMillicores: 2000 },
      },
    }),
  );
  assert.deepEqual(dockerBuilt.input?.runtime, {
    kind: 'image',
    engineId: 'minecraft-java',
    expectedImageId: IMAGE_ID,
  });
  assert.equal(dockerBuilt.input?.instance.mode, 'docker');
  assert.deepEqual(dockerBuilt.input?.instance.config, {
    networkMode: 'bridge',
    // 自动宿主端口行省略宿主端口；未声明 udp 时也不写协议字段
    ports: [{ containerPort: 25565, autoHostPort: true }],
    mounts: [{ source: '/srv/gsm/extra', target: '/extra', readOnly: true }],
    env: { JAVA_OPTS: '-Dx=1' },
    limits: { cpuMillicores: 2000 },
    cpuCores: [1],
  });
  // 程序、镜像、工作目录、运行环境与启动命令都由后端补，不进入 config
  for (const key of ['mode', 'program', 'args', 'cwd', 'environmentId', 'image', 'workingDir', 'startCommand']) {
    assert.equal(key in (dockerBuilt.input?.instance.config ?? {}), false, key);
  }

  // 端口行删空即显式不发布：仍然是空数组，不会被省略成“后端补默认”
  const noPorts = buildMinecraftInput(
    buildDraft({
      runtimes: [RUNTIME_IMAGE],
      requestId: 'req-6',
      features: dockerFeatures(),
      config: { mode: 'docker', image: '', startCommand: '', ports: [], mounts: [], env: {}, networkMode: 'bridge' },
    }),
  );
  assert.deepEqual(noPorts.input?.instance.config?.ports, []);

  // 自定义命令去空白后提交；受管 JDK 固定 PTY，页面不提交任何停止命令
  const command = '  java -Xms1G -Xmx2G -jar server.jar nogui  ';
  const ptyBuilt = buildMinecraftInput(
    buildDraft({
      requestId: 'req-7',
      mode: 'pty',
      features: nativeFeatures({ stopInput: true, limits: false, managedStdin: false, recordLogs: false }),
      commandCustom: true,
      startCommand: command,
      stopInput: 'stop',
      cpuCoresText: '',
    }),
  );
  assert.equal(ptyBuilt.input?.instance.mode, 'pty');
  assert.equal(ptyBuilt.input?.instance.startCommand, 'java -Xms1G -Xmx2G -jar server.jar nogui');
  assert.equal('stopInput' in (ptyBuilt.input?.instance ?? {}), false);
  assert.equal('config' in (ptyBuilt.input?.instance ?? {}), false);

  // Docker 即使节点声明停止输入能力、草稿又残留 stopInput，也不提交停止命令
  const dockerStop = buildMinecraftInput(
    buildDraft({
      runtimes: [RUNTIME_IMAGE],
      requestId: 'req-8',
      features: dockerFeatures({ stopInput: true }),
      stopInput: 'stop',
    }),
  );
  assert.equal(dockerStop.input?.instance.mode, 'docker');
  assert.equal('stopInput' in (dockerStop.input?.instance ?? {}), false);
  // 正常停机固定由后端发送 stop 并回车，页面只展示说明
  assert.match(MINECRAFT_FIXED_STOP_NOTICE, /stop/);
});

test('构建：非原版只提交本次已解析的构建，原版省略', () => {
  // 本次 ready 详情解析出的构建优先：手填留空也按准确构建提交，不让后端改按上游默认重查
  assert.equal(
    buildMinecraftInput(buildDraft({ core: 'paper', build: '', resolvedBuild: '512' })).input?.build,
    '512',
  );
  assert.equal(
    buildMinecraftInput(buildDraft({ core: 'paper', build: ' 496 ', resolvedBuild: '496' })).input
      ?.build,
    '496',
  );
  assert.equal(
    buildMinecraftInput(buildDraft({ core: 'forge', resolvedBuild: '1.21.4-54.0.16' })).input?.build,
    '1.21.4-54.0.16',
  );
  // 手填了构建但本页没有对应解析结果：不提交
  assert.match(
    buildMinecraftInput(buildDraft({ core: 'paper', build: '496' })).error ?? '',
    /构建尚未解析完成/,
  );
  // 原版不使用构建号，即使误带解析值也不提交
  assert.equal(
    buildMinecraftInput(buildDraft({ core: 'vanilla', resolvedBuild: '496' })).input?.build,
    undefined,
  );
});

test('实例参数：禁用能力时只提交显式端口，不写未声明的字段', () => {
  const docker = buildMinecraftInstance({
    mode: 'docker',
    config: {
      mode: 'docker',
      image: '',
      startCommand: '',
      ports: [],
      mounts: [],
      env: { A: 'b' },
      networkMode: 'host',
      limits: { taskLimit: 3 },
    },
    features: dockerFeatures({ networkMode: false, limits: false, cpuCores: false, env: false }),
    cpuCoresText: '',
    commandCustom: false,
    startCommand: '',
  });
  // 节点未声明网络类型/环境变量/限额时不提交；端口仍显式提交为空数组
  assert.deepEqual(docker.instance, { mode: 'docker', config: { ports: [] } });
});

test('实例参数校验：host 端口冲突、/data 挂载保护、CPU 文本与启动命令；停止命令不再校验或提交', () => {
  const base = {
    mode: 'docker',
    config: {
      mode: 'docker',
      image: '',
      startCommand: '',
      ports: [{ hostPort: 25565, containerPort: 25565, protocol: 'tcp' }],
      mounts: [
        { source: '/srv/a', target: '/data/world' },
        { source: '/srv/b', target: '' },
      ],
      env: {},
      networkMode: 'host',
    },
    features: dockerFeatures(),
    cpuCoresText: 'x',
    commandCustom: true,
    startCommand: '  ',
  };
  const errors = minecraftInstanceFieldErrors(base);
  assert.match(errors.networkMode ?? '', /host/);
  assert.match(errors['mounts.0.target'] ?? '', /主数据挂载/);
  assert.match(errors['mounts.1.target'] ?? '', /不能为空/);
  assert.match(errors.cpuCores ?? '', /核心/);
  assert.match(errors.startCommand ?? '', /请填写自定义启动命令/);
  // 停止命令不再由页面校验：夹带的 stopInput 不产生错误
  assert.equal(errors.stopInput, undefined);
  assert.equal(minecraftInstanceFieldErrors({ ...base, stopInput: 'a\u0000b' }).stopInput, undefined);

  // 停止命令也不进入载荷：Docker 声明该能力且夹带 stopInput 时仍只提交运行参数
  const stray = buildMinecraftInstance({
    mode: 'docker',
    config: {
      mode: 'docker',
      image: '',
      startCommand: '',
      ports: [{ hostPort: 25565, containerPort: 25565, protocol: 'tcp' }],
      mounts: [],
      env: {},
      networkMode: 'bridge',
    },
    features: dockerFeatures(),
    cpuCoresText: '',
    commandCustom: false,
    startCommand: '',
    stopInput: 'stop',
  });
  assert.equal(stray.error, undefined);
  assert.equal('stopInput' in (stray.instance ?? {}), false);

  // 节点未声明 UDP 时拒绝 udp 映射；取值本身（宿主端口等）由后端复核
  const udp = minecraftInstanceFieldErrors({
    ...base,
    features: dockerFeatures({ udp: false }),
    config: {
      ...base.config,
      ports: [{ hostPort: 30001, containerPort: 25565, protocol: 'udp' }],
    },
  });
  assert.match(udp['ports.0.protocol'] ?? '', /UDP/);

  // 运行参数与运行方式不一致时直接阻止：Docker 参数不能配给固定 PTY
  const mismatch = buildMinecraftInstance({
    mode: 'pty',
    config: base.config,
    features: nativeFeatures(),
    cpuCoresText: '',
    commandCustom: false,
    startCommand: '',
  });
  assert.equal(mismatch.instance, undefined);
  assert.match(mismatch.error ?? '', /不一致/);

  // 本地草稿里的普通原生参数配固定 PTY：不提交任何原生字段
  const staleNative = buildMinecraftInstance({
    mode: 'pty',
    config: {
      mode: 'native',
      startCommand: '',
      recordLogs: false,
      managedStdin: true,
      limits: { taskLimit: 2 },
    },
    features: nativeFeatures(),
    cpuCoresText: '0 2',
    commandCustom: false,
    startCommand: '',
  });
  assert.deepEqual(staleNative.instance, { mode: 'pty' });
});

test('载荷：缺少 EULA、版本、节点、运行环境或目录时不生成请求体', () => {
  const valid = buildMinecraftInput(buildDraft());
  assert.equal(valid.error, undefined);
  assert.ok(valid.input !== undefined);
  assert.match(
    buildMinecraftInput(buildDraft({ acceptEula: false })).error ?? '',
    /同意 Minecraft EULA/,
  );
  assert.match(
    buildMinecraftInput(buildDraft({ minecraftVersion: '  ' })).error ?? '',
    /选择 Minecraft 版本/,
  );
  assert.match(buildMinecraftInput(buildDraft({ nodeId: ' ' })).error ?? '', /缺少目标节点/);
  assert.match(buildMinecraftInput(buildDraft({ directory: '' })).error ?? '', /部署目录/);
  assert.match(
    buildMinecraftInput(buildDraft({ directoryView: 'file', directoryGeneration: ' ' })).error ?? '',
    /缺少授权代次/,
  );
  assert.match(
    buildMinecraftInput(buildDraft({ core: 'vanilla', build: '496' })).error ?? '',
    /原版（Vanilla）不使用构建号/,
  );
  assert.match(
    buildMinecraftInput(buildDraft({ memoryMinMb: 8192 })).error ?? '',
    /不能大于最大内存/,
  );
  // 未解析出运行环境时不能提交
  assert.match(
    buildMinecraftInput({ ...buildDraft(), runtime: undefined, mode: undefined }).error ?? '',
    /请选择运行环境/,
  );
  // 草稿里的显式选择键与本次解析结果不一致：不允许用旧草稿提交
  const explicitBase = buildDraft();
  assert.match(
    buildMinecraftInput({
      ...explicitBase,
      runtimeKey: 'managedJdk:env-jdk-other',
      runtimeExplicit: true,
    }).error ?? '',
    /运行环境选择已变化/,
  );
  // 运行参数与运行方式不一致
  assert.match(
    buildMinecraftInput(
      buildDraft({ config: { mode: 'docker', image: '', startCommand: '', ports: [], mounts: [] } }),
    ).error ?? '',
    /不一致/,
  );
  const failed = buildMinecraftInput(buildDraft({ acceptEula: false }));
  assert.equal(failed.input, undefined);
});

test('请求指纹：忽略请求编号；构建/版本/运行环境/实例参数变化都要换号', () => {
  const built = buildMinecraftInput(
    buildDraft({ core: 'paper', build: '496', resolvedBuild: '496', requestId: 'req-1' }),
  );
  assert.ok(built.input !== undefined);
  const input = built.input;
  const fingerprint = minecraftFingerprint(input);
  assert.equal(fingerprint, minecraftFingerprint({ ...input, requestId: 'req-2' }));
  assert.notEqual(fingerprint, minecraftFingerprint({ ...input, build: '497' }));
  assert.notEqual(fingerprint, minecraftFingerprint({ ...input, minecraftVersion: '1.21.3' }));
  assert.notEqual(fingerprint, minecraftFingerprint({ ...input, core: 'fabric' }));
  assert.notEqual(fingerprint, minecraftFingerprint({ ...input, directory: '/srv/gsm/other' }));
  assert.notEqual(fingerprint, minecraftFingerprint({ ...input, memory: { minMb: 2048, maxMb: 4096 } }));
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({ ...input, server: { ...input.server, motd: '另一个描述' } }),
  );
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({ ...input, runtime: { kind: 'managedJdk', environmentId: 'env-jdk-17' } }),
  );
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({ ...input, instance: { ...input.instance, startCommand: 'java -jar x.jar' } }),
  );
  // 停止命令不再进入请求：即使误带 stopInput 也不换新请求编号
  assert.equal(
    fingerprint,
    minecraftFingerprint({ ...input, instance: { ...input.instance, stopInput: 'stop' } }),
  );
  // 运行方式变化仍要换号
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({ ...input, instance: { ...input.instance, mode: 'docker' } }),
  );
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({ ...input, instance: { ...input.instance, config: { recordLogs: false } } }),
  );
  assert.notEqual(
    fingerprint,
    minecraftFingerprint({
      ...input,
      directoryView: 'file',
      directoryGeneration: 'gen-1',
    }),
  );
  // 环境变量的输入顺序不影响幂等指纹（载荷按后端契约重新排序后提交）
  const envOne = buildMinecraftInput(
    buildDraft({
      runtimes: [RUNTIME_IMAGE],
      features: dockerFeatures(),
      config: {
        mode: 'docker',
        image: '',
        startCommand: '',
        ports: [],
        mounts: [],
        env: { B: '2', A: '1' },
        networkMode: 'bridge',
      },
    }),
  );
  const envTwo = buildMinecraftInput(
    buildDraft({
      runtimes: [RUNTIME_IMAGE],
      features: dockerFeatures(),
      config: {
        mode: 'docker',
        image: '',
        startCommand: '',
        ports: [],
        mounts: [],
        env: { A: '1', B: '2' },
        networkMode: 'bridge',
      },
    }),
  );
  assert.ok(envOne.input !== undefined && envTwo.input !== undefined);
  assert.deepEqual(envOne.input.instance.config?.env, { A: '1', B: '2' });
  assert.equal(minecraftFingerprint(envOne.input), minecraftFingerprint(envTwo.input));
});

test('环境投影：未拿到当前节点结果前不判定就绪', () => {
  const idle = minecraftEnvironmentView(undefined, 'idle');
  assert.equal(idle.status, 'idle');
  assert.match(idle.headline, /等待选择节点/);

  const loading = minecraftEnvironmentView(undefined, 'loading');
  assert.equal(loading.status, 'loading');
  assert.equal(loading.tone, 'blue');

  const failed = minecraftEnvironmentView(undefined, 'error', '节点连接超时');
  assert.equal(failed.status, 'error');
  assert.match(failed.description, /节点连接超时/);

  const ready = minecraftEnvironmentView(
    {
      nodeId: 'node-1',
      platform: 'linux',
      architecture: 'amd64',
      ready: true,
      blockers: [],
      attribution: MINECRAFT_ATTRIBUTION,
      home: MINECRAFT_HOME,
    },
    'ready',
  );
  assert.equal(ready.status, 'ready');
  assert.equal(ready.tone, 'green');
  assert.match(ready.description, /linux\/amd64/);
  assert.match(ready.description, /受管 JDK 或官方 Java 多 JDK 镜像/);

  const notReady = minecraftEnvironmentView(
    {
      nodeId: 'node-1',
      platform: 'windows',
      architecture: '',
      ready: false,
      blockers: [
        { code: 'networkEgressMissing', message: '节点缺少联网能力' },
        { code: 'nativeRunnerMissing', message: '' },
      ],
      attribution: '',
      home: '',
    },
    'ready',
  );
  assert.equal(notReady.status, 'notReady');
  assert.equal(notReady.tone, 'amber');
  assert.match(notReady.description, /2 项阻塞条件/);

  // 刷新中/刷新失败时保留的旧成功结果只能当过期数据，不能显示为就绪
  const readyEnv = {
    nodeId: 'node-1',
    platform: 'linux',
    architecture: 'amd64',
    ready: true,
    blockers: [],
    attribution: MINECRAFT_ATTRIBUTION,
    home: MINECRAFT_HOME,
  };
  const refreshing = minecraftEnvironmentView(readyEnv, 'loading');
  assert.equal(refreshing.status, 'loading');
  assert.match(refreshing.description, /不作为就绪依据/);
  const refreshFailed = minecraftEnvironmentView(readyEnv, 'error', '节点连接超时');
  assert.equal(refreshFailed.status, 'error');
  assert.match(refreshFailed.description, /已过期/);
  assert.match(refreshFailed.description, /节点连接超时/);
});

test('可信就绪：必须本次读取成功、回执编号匹配且 ready=true', () => {
  const env = (overrides = {}) => ({
    nodeId: 'node-1',
    platform: 'linux',
    architecture: 'amd64',
    ready: true,
    blockers: [],
    attribution: MINECRAFT_ATTRIBUTION,
    home: MINECRAFT_HOME,
    ...overrides,
  });
  assert.equal(minecraftEnvironmentTrusted(env(), 'ready', 'node-1'), true);
  // 刷新中/刷新失败：即使手里是同节点上一次的成功结果也不可信
  assert.equal(minecraftEnvironmentTrusted(env(), 'loading', 'node-1'), false);
  assert.equal(minecraftEnvironmentTrusted(env(), 'error', 'node-1'), false);
  assert.equal(minecraftEnvironmentTrusted(env(), 'idle', 'node-1'), false);
  // 回执编号与目标不一致、目标为空、未就绪都不放行
  assert.equal(minecraftEnvironmentTrusted(env({ nodeId: 'node-2' }), 'ready', 'node-1'), false);
  assert.equal(minecraftEnvironmentTrusted(env(), 'ready', ''), false);
  assert.equal(minecraftEnvironmentTrusted(env({ ready: false }), 'ready', 'node-1'), false);
  assert.equal(minecraftEnvironmentTrusted(undefined, 'ready', 'node-1'), false);
});

test('提交失败分类：非 ApiError 与 0/500/502 一样按结果不确定冻结，只有确定 4xx 允许重提', () => {
  // 非 ApiError（底层抛错、解析失败）没有 HTTP 状态，按原编号对账而不是重发
  assert.equal(submitFailureUncertain(null), true);
  assert.equal(submitFailureUncertain(0), true);
  assert.equal(submitFailureUncertain(500), true);
  assert.equal(submitFailureUncertain(502), true);
  assert.equal(submitFailureUncertain(400), false);
  assert.equal(submitFailureUncertain(409), false);
  assert.equal(submitFailureUncertain(422), false);
});

test('提交回执提示：HTTP 受理不等于节点已开始，按阶段区分且保留原编号', () => {
  const op = (overrides = {}) => ({ operationId: 'op-1', nodeId: 'node-1', phase: 'pending', ...overrides });
  // 普通 202：用 info，不写成功字样
  const pending = minecraftSubmitNotice(op(), 'MC 服');
  assert.equal(pending.tone, 'info');
  assert.match(pending.text, /已受理「MC 服」的 Minecraft 部署/);
  assert.match(pending.text, /按原编号查看阶段与结果/);
  assert.match(pending.text, /操作编号 op-1/);
  // 回执直接是失败/已取消/待核查时不能声称受理或成功
  const failed = minecraftSubmitNotice(op({ phase: 'failed', error: '缺少 EULA' }), 'MC 服');
  assert.equal(failed.tone, 'danger');
  assert.match(failed.title, /节点拒绝/);
  assert.match(failed.text, /缺少 EULA/);
  assert.match(failed.text, /op-1/);
  const cancelled = minecraftSubmitNotice(op({ phase: 'cancelled' }), 'MC 服');
  assert.equal(cancelled.tone, 'warning');
  assert.match(cancelled.title, /已取消/);
  const review = minecraftSubmitNotice(op({ phase: 'needsReview' }), 'MC 服');
  assert.equal(review.tone, 'warning');
  assert.match(review.text, /不因此认定节点已受理或已开始安装/);
  assert.doesNotMatch(review.text, /成功|已完成/);
  // 成功终态才用 success，并说明实例保持停止；缺实例编号不声称完成
  const noInstance = minecraftSubmitNotice(op({ phase: 'succeeded' }), 'MC 服');
  assert.equal(noInstance.tone, 'warning');
  assert.match(noInstance.title, /缺少实例编号/);
  assert.match(noInstance.text, /不能据此认定/);
  assert.doesNotMatch(noInstance.text, /部署完成。|已完成/);
  const done = minecraftSubmitNotice(op({ phase: 'succeeded', instanceId: 'inst-1' }), 'MC 服');
  assert.equal(done.tone, 'success');
  assert.match(done.text, /实例 inst-1/);
  assert.match(done.text, /实例保持停止/);
  // 实例名为空时仍给出可读文案
  assert.match(minecraftSubmitNotice(op(), '  ').text, /本次部署/);
});

test('任务中心：区分 Minecraft 服务端部署与模组插件安装', () => {
  assert.equal(taskTypeLabel('minecraft.mod.install'), 'Minecraft 模组与插件安装');
  assert.equal(taskTypeLabel('minecraft.install'), 'Minecraft 服务端部署');
  assert.equal(taskTypeLabel(' minecraft.install '), 'Minecraft 服务端部署');
  // 既有 Steam 与未知类型不受影响
  assert.equal(taskTypeLabel('steam.install'), 'Steam 首次部署');
  assert.equal(taskTypeLabel('minecraft.unknown'), 'minecraft.unknown');
  assert.equal(taskTypeLabel(''), '异步任务');
});

test('任务中心进度：minecraft.install 只在有可信总量时给百分比', () => {
  const format = (bytes) => `${bytes} B`;
  const task = (overrides) => ({
    id: 1,
    title: 'Minecraft 服务端部署',
    type: 'minecraft.install',
    status: 'running',
    message: '',
    ...overrides,
  });
  // 排队/核查没有字节：不给 0% 假进度
  const queued = taskProgressView(task({ status: 'queued', message: '等待执行' }), format);
  assert.equal(queued.percent, undefined);
  assert.equal(queued.message, '等待执行');
  assert.equal(
    taskProgressView(task({ status: 'running', message: '正在核对节点环境' }), format).percent,
    undefined,
  );
  // 后端给出可信总量才显示百分比，并保留操作编号
  const running = taskProgressView(
    task({
      message: '正在下载服务端（50/200 字节） 操作编号：3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    }),
    format,
  );
  assert.equal(running.percent, 25);
  assert.match(running.message, /正在下载服务端（50 B \/ 200 B）/);
  assert.match(running.message, /操作编号：3f2504e0-4f89-11d3-9a0c-0305e82c3301/);
  // 只有已下载字节时只显示字节，不猜总数
  const partial = taskProgressView(task({ message: '正在解压服务端（1024 字节）' }), format);
  assert.equal(partial.percent, undefined);
  assert.match(partial.message, /1024 B/);
  // 终态成功给 100%，失败不带伪造百分比
  assert.deepEqual(taskProgressView(task({ status: 'succeeded', message: '已完成' }), format), {
    percent: 100,
    message: '已完成',
  });
  assert.equal(taskProgressView(task({ status: 'failed', message: '失败' }), format).percent, undefined);
});

test('环境事实：平台文本、阻塞说明、署名与主页回退', () => {
  assert.equal(minecraftPlatformText(undefined), '未读取');
  assert.equal(
    minecraftPlatformText({
      nodeId: 'n',
      platform: 'linux',
      architecture: 'amd64',
      ready: true,
      blockers: [],
      attribution: '',
      home: '',
    }),
    'linux/amd64',
  );
  assert.equal(
    minecraftPlatformText({
      nodeId: 'n',
      platform: '',
      architecture: '',
      ready: false,
      blockers: [],
      attribution: '',
      home: '',
    }),
    '未返回平台信息',
  );
  assert.equal(minecraftBlockerText({ code: 'x', message: '原因' }), '原因');
  assert.match(minecraftBlockerText({ code: 'x', message: '' }), /没有说明原因/);
  assert.match(minecraftBlockerText({ code: '', message: '' }), /没有给出阻塞原因/);
  assert.deepEqual(minecraftAttributionOf(undefined), {
    text: MINECRAFT_ATTRIBUTION,
    home: MINECRAFT_HOME,
  });
  assert.deepEqual(
    minecraftAttributionOf({
      nodeId: 'n',
      platform: 'linux',
      architecture: 'amd64',
      ready: true,
      blockers: [],
      attribution: '本服务由MSL开服器提供',
      home: 'https://www.mslmc.cn',
    }),
    { text: '本服务由MSL开服器提供', home: 'https://www.mslmc.cn' },
  );
  assert.equal(MINECRAFT_ATTRIBUTION, '本服务由MSL开服器提供');
  assert.equal(MINECRAFT_HOME, 'https://www.mslmc.cn');
});

test('清单：来源、版本列表与解析结果只按后端返回值展示', () => {
  assert.equal(minecraftSourceText('msl'), 'MSL 开服器');
  assert.equal(minecraftSourceText('mojang'), 'Mojang 官方');
  assert.equal(minecraftSourceText('papermc'), 'PaperMC');
  assert.equal(minecraftSourceText('forge'), 'Forge');
  assert.equal(minecraftSourceText(' mysterious '), 'mysterious');
  assert.equal(minecraftSourceText(''), '未返回来源');
  assert.deepEqual(minecraftVersions(undefined), []);
  assert.deepEqual(
    minecraftVersions({
      nodeId: 'n',
      core: 'paper',
      source: 'papermc',
      versions: ['1.21.4', ' 1.21.3 ', ''],
    }),
    ['1.21.4', '1.21.3'],
  );
  assert.equal(minecraftBuildSummary(undefined), '未读取');
  assert.equal(
    minecraftBuildSummary({
      nodeId: 'n',
      core: 'paper',
      source: 'papermc',
      versions: [],
      resolvedBuild: '496',
    }),
    '496',
  );
  assert.match(
    minecraftBuildSummary({ nodeId: 'n', core: 'paper', source: 'papermc', versions: [] }),
    /使用上游推荐/,
  );
  assert.equal(minecraftJavaMajorText(undefined), '未读取');
  assert.equal(
    minecraftJavaMajorText({ nodeId: 'n', core: 'paper', source: 'papermc', versions: [], javaMajor: 21 }),
    'Java 21',
  );
  assert.match(
    minecraftJavaMajorText({ nodeId: 'n', core: 'paper', source: 'papermc', versions: [] }),
    /未返回所需 Java 版本/,
  );
});

test('回执：成功且复用 server.properties 时给出保留提示', () => {
  const base = { operationId: 'op-1', nodeId: 'node-1' };
  assert.equal(minecraftPreservedNote(undefined), undefined);
  assert.equal(minecraftPreservedNote({ ...base, phase: 'running' }), undefined);
  assert.equal(
    minecraftPreservedNote({ ...base, phase: 'succeeded', serverPropertiesPreserved: true }),
    '保留已有 server.properties，本次表单参数未覆盖原配置',
  );
  assert.equal(minecraftPreservedNote({ ...base, phase: 'succeeded' }), undefined);
  // 非成功阶段即使带标记也不提示，避免把在途或失败当成已保留
  assert.equal(
    minecraftPreservedNote({ ...base, phase: 'needsReview', serverPropertiesPreserved: true }),
    undefined,
  );
});

test('路由：游戏部署仍是仅超级管理可见', () => {
  assert.equal(ROUTE_HASH.deployments, '#/deployments');
  assert.equal(resolveLocation('#/deployments', 'admin').route, 'deployments');
  assert.equal(resolveLocation('#/deployments', 'user').route, 'dashboard');
});

test('源码约定：Minecraft 与 Steam 互不触发对方探测，迟到查询按代次丢弃', () => {
  const page = readFileSync(
    new URL('../src/pages/deployments/GameDeployPage.tsx', import.meta.url),
    'utf8',
  );
  // Steam 预检/账号只在 Steam 类型下读取；Minecraft 与 Bedrock 环境各按自己的类型读取
  assert.match(page, /const steamEnabled = !isMinecraft && !isBedrock;/);
  assert.match(page, /useNodeDeployData\(activeNodeId, catalogSignal, steamEnabled, contextKey\)/);
  assert.match(page, /useMinecraftEnvironment\(isMinecraft \? activeNodeId : ''\)/);
  // 换类型回到类型步骤，并清掉另一类型的账号选择
  assert.match(page, /setTypeId\(next\);[\s\S]*?setLoginMode\('anonymous'\);[\s\S]*?setStep\(0\);/);
  // 提交前的上下文核对使用草稿依据的指纹
  assert.match(page, /verifyTargetContext\(expected\)/);

  const step = readFileSync(
    new URL('../src/pages/deployments/MinecraftServerStep.tsx', import.meta.url),
    'utf8',
  );
  // 换核心与换版本清除不适用参数
  assert.match(step, /core: next, minecraftVersion: '', build: ''/);
  assert.match(step, /patch\(\{ minecraftVersion: picked, build: '' \}\)/);
  // 版本列表与详情查询都有取消与代次保护，迟到响应不写回
  assert.match(step, /listAbortRef\.current\?\.abort\(\)/);
  assert.match(step, /if \(listGenerationRef\.current !== generation\)/);
  assert.match(step, /if \(detailGenerationRef\.current !== generation/);
  assert.match(step, /controller\.abort\(\)/);
  // 不提交换代码；提交走 Minecraft 专用受理接口
  assert.match(step, /gameDeploymentsApi\.createMinecraft/);
  assert.match(step, /Minecraft EULA/);
  // 不读取 Steam 账号、SteamCMD 或镜像拉取命令
  assert.doesNotMatch(step, /steamAuthApi|steamcmd|pullCommand/i);
  // 不再提交任意 Java 路径；运行环境按 javaMajor 精确筛选并显式进载荷
  assert.doesNotMatch(step, /javaPath/);
  assert.match(step, /resolveMinecraftRuntime\(\{/);
  assert.match(step, /minecraftInstanceFieldErrors\(/);
  assert.match(step, /minecraftDraftWithRuntime\(/);
  // 运行方式固定：不再提供普通原生/原生 PTY 的改选入口，也不提交或校验停止命令
  assert.doesNotMatch(step, /minecraftDraftWithMode\(|mc-mode-label|stopInput/);
  assert.match(step, /MINECRAFT_FIXED_STOP_NOTICE/);
  // 平台不再影响运行方式：解析运行环境时不传平台，Windows 与 Linux 都是固定 PTY/Docker
  const resolveCall = step.match(/resolveMinecraftRuntime\(\{[\s\S]*?\}\)/)?.[0] ?? '';
  assert.notEqual(resolveCall, '');
  assert.doesNotMatch(resolveCall, /platform/);
  assert.match(step, /resolvedBuild:/);
  assert.match(step, /runtime,\s*mode,\s*features: instanceFeatures,/);
  // 实例表单由部署显式接管镜像、命令、容器内工作目录与运行环境
  assert.match(step, /hide=\{\{ image: true, command: true, workingDir: true, environment: true \}\}/);
  assert.match(step, /<PortPreview/);
  // 环境面板与模型不再宣称固定 Temurin JRE / 任意 Java 路径
  const panel = readFileSync(
    new URL('../src/pages/deployments/MinecraftEnvironmentPanel.tsx', import.meta.url),
    'utf8',
  );
  const model = readFileSync(
    new URL('../src/pages/deployments/minecraftModel.ts', import.meta.url),
    'utf8',
  );
  assert.match(panel, /minecraftRuntimeSummary\(/);
  assert.doesNotMatch(panel, /Temurin/);
  assert.doesNotMatch(model, /Temurin|validateMinecraftJavaPath|javaPath/);
  // 正常停机由后端固定，模型不再校验或组装停止命令
  assert.doesNotMatch(model, /validateStopInput/);
  assert.match(model, /MINECRAFT_FIXED_STOP_NOTICE/);
  assert.match(model, /minecraftRuntimeCandidates\(/);
  assert.match(model, /MINECRAFT_RESERVED_MOUNT_ROOT/);

  // 环境就绪只认本次成功读取且回执编号匹配；刷新中/失败沿用旧结果时不放行
  assert.match(page, /minecraftEnvironmentTrusted\(/);
  assert.match(step, /minecraftEnvironmentTrusted\(environment, environmentPhase, node\.id\)/);
  // 202 之后冻结提交；快速双击由同步 ref 拦住，不能发出第二次 POST
  assert.match(step, /if \(inFlightRef\.current \|\| acceptedOperation !== undefined \|\| uncertain\)/);
  assert.match(step, /setAcceptedOperation\(submitted\)/);
  assert.match(step, /inFlightRef\.current = false/);
  // 回执阶段可能是失败/待核查/已取消：提示按阶段区分，不固定写“已受理”
  assert.match(step, /minecraftSubmitNotice\(acceptedOperation, draft\.instanceName\)/);
  // 非 ApiError 与 0/500/502 一样冻结，并把原编号交给页面加入只读跟踪
  assert.match(step, /submitFailureUncertain\(error instanceof ApiError \? error\.status : null\)/);
  assert.match(step, /onUncertain\(/);
  assert.match(page, /handleMinecraftUncertain/);
  // 只有确定拒绝才清空请求编号，允许修正后显式重新提交
  assert.match(step, /requestRef\.current = null;[\s\S]*?提交 Minecraft 部署失败/);

  const typeStep = readFileSync(
    new URL('../src/pages/deployments/DeployStepType.tsx', import.meta.url),
    'utf8',
  );
  // 类型步骤不再内嵌 Steam 环境探测，Minecraft 面板由页面组合
  assert.doesNotMatch(typeStep, /NodeWorkspace/);
  assert.match(typeStep, /boundEnvironment/);

  const card = readFileSync(
    new URL('../src/pages/deployments/OperationCard.tsx', import.meta.url),
    'utf8',
  );
  // 回执卡不分引擎地保留原编号，并在成功时提示保留了已有 server.properties
  assert.match(card, /minecraftPreservedNote\(operation\)/);
  assert.match(card, /保留已有配置文件/);
  // 读取失败不声称“仍在执行”；成功后缺实例编号不声称完成；终态不显示进行中动画
  assert.match(card, /无法确认原操作当前状态/);
  assert.doesNotMatch(card, /操作仍在节点上执行/);
  assert.match(card, /回执缺少实例编号/);
  assert.match(card, /\{progressIndeterminate \?[\s\S]*?: percent === undefined \?[\s\S]*?: \(/);
});
