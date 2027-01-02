/**
 * 游戏部署页与 Steam 认证的纯逻辑测试：node --test tests/game-deployments.test.mjs。
 * 覆盖预检展示、清单筛选、目录建议与校验、载荷与请求指纹、操作阶段/进度、
 * 账号与挑战、实例市场标签与维护可用性，以及部署相关实例状态词。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BRANCH_SWITCH_VALIDATE_NOTICE,
  activeAccountOf,
  activeAccountText,
  authOperationNote,
  basePathText,
  branchSwitchTriggersValidate,
  buildDeploymentInput,
  buildMaintenanceInput,
  canProceedFromAccountStep,
  catalogShaOf,
  catalogSupportsDeleteAppManifest,
  canProceedFromNodeStep,
  canProceedFromTypeStep,
  catalogBlockerViews,
  catalogPlatformText,
  catalogWarningViews,
  challengeDeadline,
  challengeDeadlineAt,
  challengeExpired,
  challengeKindMeta,
  challengeRemainingText,
  defaultDeploySteamBranch,
  deploymentCatalogStale,
  deploymentDirectorySuggestion,
  deploymentFingerprint,
  deploymentGenerationStale,
  deleteAppManifestActionSupported,
  directoryOwnerText,
  effectiveSteamNativeRuntime,
  environmentCheckView,
  explicitNativeRuntimeOf,
  filterMarketGames,
  filterMarketGamesByLogin,
  formatSteamBranchOption,
  gameLoginText,
  gameModeText,
  gamePlatformsText,
  gamePortsText,
  instanceMarketTag,
  instanceBranchQuery,
  isOperationNodeUnresponsive,
  isLinuxSteamEnvironment,
  isCatalogConflictStatus,
  isCatalogMismatchStatus,
  isSteamTypeSupported,
  isUncertainSubmitStatus,
  isValidSteamBranch,
  imageMissingOf,
  launchCommandPreview,
  launchCommandState,
  launchDefaultCommandOf,
  maintenanceActionMeta,
  maintenanceBlockers,
  maintenanceConfirmError,
  maintenanceExplicitNativeRuntime,
  maintenanceFingerprint,
  maxReachableDeployStep,
  nativeFallbackConfirmRequired,
  normalizeSteamBranch,
  operationActionLabel,
  operationPhaseMeta,
  operationProgressIndeterminate,
  operationTaskNote,
  pollRetryDelayMs,
  resolveDeploySteamBranchForSelect,
  resolveSelectedAccountId,
  sanitizeDirectoryName,
  shortShaText,
  steamAnswerStillApplies,
  steamBranchDisplayLabel,
  steamBranchFallbackNotice,
  steamCatalogShaChanged,
  steamCatalogSourceText,
  steamCatalogUpdateBlockReason,
  steamCatalogUpdateOutcome,
  steamReadApplies,
  suggestGameDirectory,
  validateDeploymentDirectory,
  validateDeploymentDraft,
  validateLaunchCommand,
  validateSteamBranch,
} from '../src/pages/deployments/model.ts';
import { NODE_UNRESPONSIVE_TEXT, steamOperationProgressView } from '../src/lib/tasks.ts';
import {
  instanceStatusMeta,
  instanceStatusNote,
  instanceStatusOf,
} from '../src/pages/instances/model.ts';

const GAME = {
  marketGameId: 'steam:terraria',
  name: 'Terraria',
  appId: '105600',
  anonymous: true,
  platforms: ['linux', 'windows'],
  ports: [{ port: 7777, protocol: 'tcp' }],
  mode: 'docker',
  startCommand: 'bash start-server.sh',
  launchWarning: '',
};

function catalog(overrides = {}) {
  return {
    nodeId: 'node-1',
    platform: 'linux',
    architecture: 'amd64',
    basePath: '/srv/gsm',
    ready: true,
    probeRequired: false,
    blockers: [],
    games: [GAME],
    ...overrides,
  };
}

test('预检平台与目录起点只展示后端事实', () => {
  assert.equal(catalogPlatformText(undefined), '未读取');
  assert.equal(catalogPlatformText(catalog()), 'linux/amd64');
  assert.equal(catalogPlatformText(catalog({ platform: 'windows', architecture: 'x86_64' })), 'windows/x86_64');
  assert.equal(catalogPlatformText(catalog({ platform: '', architecture: '' })), '未返回平台信息');
  assert.equal(catalogPlatformText(catalog({ platform: 'linux', architecture: '' })), 'linux');
  assert.equal(basePathText(undefined), '未读取');
  assert.equal(basePathText(catalog()), '/srv/gsm');
  assert.equal(basePathText(catalog({ basePath: '  ' })), '未配置');
});

test('阻塞项保留代码并给出可读说明', () => {
  assert.deepEqual(catalogBlockerViews(undefined), []);
  assert.deepEqual(
    catalogBlockerViews([
      { code: 'imageMissing', message: '本地缺少镜像' },
      { code: 'steamcmdInvalid', message: '' },
      { code: '', message: '' },
    ]),
    [
      { code: 'imageMissing', text: '本地缺少镜像' },
      { code: 'steamcmdInvalid', text: '节点给出阻塞码，但没有说明原因' },
      { code: '', text: '节点没有给出阻塞原因' },
    ],
  );
});

test('缺镜像只按准确阻塞码判断', () => {
  assert.equal(imageMissingOf(undefined), false);
  assert.equal(imageMissingOf(catalog()), false);
  assert.equal(imageMissingOf(catalog({ blockers: [{ code: 'imageMissing', message: '' }] })), true);
  assert.equal(imageMissingOf(catalog({ blockers: [{ code: 'IMAGEMISSING', message: '忽略大小写' }] })), true);
  // 只认准确阻塞码；中文报错文本不参与判断，避免猜错原因
  assert.equal(imageMissingOf(catalog({ blockers: [{ code: 'X', message: '本地缺少镜像标签' }] })), false);
  assert.equal(imageMissingOf(catalog({ blockers: [{ code: 'steamcmdMissing', message: '未配置 SteamCMD 目录' }] })), false);
});

test('清单筛选按名称、市场 ID 与 AppID，忽略大小写与空白', () => {
  const games = [
    GAME,
    { ...GAME, marketGameId: 'steam:palworld', name: 'Palworld', appId: '1623730' },
    { ...GAME, marketGameId: 'steam:cs2', name: 'Counter-Strike 2', appId: '730' },
  ];
  assert.equal(filterMarketGames(games, '').length, 3);
  assert.deepEqual(filterMarketGames(games, '  PAL ').map((item) => item.name), ['Palworld']);
  assert.deepEqual(filterMarketGames(games, '1623730').map((item) => item.name), ['Palworld']);
  assert.deepEqual(filterMarketGames(games, 'steam:cs2').map((item) => item.name), ['Counter-Strike 2']);
  assert.deepEqual(filterMarketGames(games, '不存在'), []);
  assert.deepEqual(filterMarketGames(undefined, ''), []);
});

test('清单条目的端口、平台、登录与运行方式文案', () => {
  assert.equal(gamePortsText([{ port: 7777, protocol: 'tcp' }, { port: 7777, protocol: 'udp' }]), '7777/tcp、7777/udp');
  assert.equal(gamePortsText([]), '未提供端口');
  assert.equal(gamePlatformsText(['linux', ' windows ']), 'linux、windows');
  assert.equal(gamePlatformsText([]), '未声明平台');
  assert.equal(gameLoginText({ anonymous: true }), '默认匿名登录');
  assert.equal(gameLoginText({ anonymous: false }), '需要 Steam 账号登录');
  assert.equal(gameModeText('docker'), 'Docker');
  assert.equal(gameModeText('pty'), '通用控制台（PTY）');
  assert.equal(gameModeText('native'), '普通进程');
  assert.equal(gameModeText('weird'), 'weird');
  assert.equal(gameModeText(''), '未返回运行方式');
});

test('启动命令默认值：回退标记、留空与 NUL 校验', () => {
  assert.equal(launchDefaultCommandOf({ startCommand: '  bash run.sh  ' }), 'bash run.sh');
  assert.equal(launchDefaultCommandOf({ startCommand: '' }), '');
  assert.equal(launchDefaultCommandOf({}), '');
  assert.equal(
    launchDefaultCommandOf({
      startCommand: '  bash -lc "exec ./run.sh"  ',
      usesCommandLineFallback: true,
    }),
    'bash -lc "exec ./run.sh"',
  );
  // 默认状态只比较去掉首尾空白后的文本
  assert.equal(launchCommandState('bash run.sh', 'bash run.sh'), 'default');
  assert.equal(launchCommandState('bash run.sh', '  bash run.sh  '), 'default');
  assert.equal(launchCommandState('bash run.sh', 'bash run.sh --port 7777'), 'edited');
  assert.equal(launchCommandState('', 'bash run.sh'), 'edited');
  assert.equal(launchCommandState('bash run.sh', '   '), 'empty');
  // 卡片预览折叠成一行；非空回退命令照常预览，旧后端的空默认才提示手填
  assert.equal(launchCommandPreview('bash\n  start-server.sh'), 'bash start-server.sh');
  assert.equal(
    launchCommandPreview('bash -lc "exec ./start-server.sh"'),
    'bash -lc "exec ./start-server.sh"',
  );
  assert.equal(launchCommandPreview('  '), '未提供，部署时填写');
  assert.equal(launchCommandPreview(''), '未提供，部署时填写');
  // 节点有默认命令时留空可提交；旧后端无默认仍要求手填；NUL 始终拦下
  assert.equal(validateLaunchCommand('', true), undefined);
  assert.equal(validateLaunchCommand('   ', true), undefined);
  assert.equal(validateLaunchCommand('bash run.sh', false), undefined);
  assert.match(validateLaunchCommand(''), /请填写启动命令/);
  assert.match(validateLaunchCommand('   '), /请填写启动命令/);
  assert.match(validateLaunchCommand('bash run.sh\0'), /空字符/);
  assert.match(validateLaunchCommand('bash run.sh\0', true), /空字符/);
  assert.equal(validateLaunchCommand('bash run.sh'), undefined);
});

test('部署载荷与指纹：留空省略启动命令，非空提交改写值', () => {
  const base = {
    requestId: 'req-1',
    nodeId: 'node-1',
    game: { ...GAME, startCommand: '' },
    name: 'Terraria',
    directory: '/srv/gsm/terraria',
    loginMode: 'anonymous',
    accountId: '',
    nodeOs: 'linux',
    basePath: '/srv/gsm',
    startCommand: '  bash start-server.sh --port 7777  ',
  };
  const built = buildDeploymentInput(base);
  assert.equal(built.payload?.startCommand, 'bash start-server.sh --port 7777');
  // 旧后端空默认也不阻止用户自己填写命令，命令内容以用户输入为准
  assert.equal(buildDeploymentInput({ ...base, game: GAME }).payload?.startCommand, built.payload?.startCommand);
  // 预设非空或命令行回退时：留空/纯空白都生成载荷并省略 startCommand，由后端取节点默认
  const blank = buildDeploymentInput({ ...base, game: GAME, startCommand: '  ' });
  assert.equal(blank.error, undefined);
  assert.equal(blank.payload?.startCommand, undefined);
  assert.equal('startCommand' in (blank.payload ?? {}), false);
  const fallbackGame = {
    ...GAME,
    startCommand: 'bash -lc "exec ./start-server.sh"',
    usesCommandLineFallback: true,
  };
  const omitted = buildDeploymentInput({ ...base, game: fallbackGame, startCommand: '' });
  assert.equal(omitted.error, undefined);
  assert.equal(omitted.payload?.startCommand, undefined);
  assert.equal('startCommand' in (omitted.payload ?? {}), false);
  // 旧后端没有默认命令时不伪造空命令，也不允许跳过手填
  const legacy = buildDeploymentInput({
    ...base,
    game: { ...GAME, startCommand: '' },
    startCommand: '  ',
  });
  assert.match(legacy.error ?? '', /请填写启动命令/);
  assert.equal(legacy.payload, undefined);
  // 显式改写含 NUL 仍不能生成载荷
  const nul = buildDeploymentInput({ ...base, startCommand: 'bash run.sh\0' });
  assert.match(nul.error ?? '', /空字符/);
  assert.equal(nul.payload, undefined);
  const fingerprint = deploymentFingerprint(built.payload);
  assert.equal(fingerprint, deploymentFingerprint({ ...built.payload, requestId: 'req-2' }));
  // 换命令必须换新请求号：指纹不同
  assert.notEqual(
    fingerprint,
    deploymentFingerprint({ ...built.payload, startCommand: 'bash start-server.sh --port 7778' }),
  );
});

test('部署目录名只由稳定市场键推导并去掉路径保留字符', () => {
  assert.equal(sanitizeDirectoryName('steam:terraria'), 'terraria');
  assert.equal(sanitizeDirectoryName('steam:a/b\\c:d*e?f"g<h>i|j'), 'a-b-c-d-e-f-g-h-i-j');
  assert.equal(sanitizeDirectoryName('  .steam:  '), 'steam'); // 去前缀后仅剩空白 → 兜底
  assert.equal(sanitizeDirectoryName(''), 'steam-game');
  assert.equal(sanitizeDirectoryName('steam:'), 'steam-game');
  assert.equal(suggestGameDirectory('/srv/gsm', 'steam:terraria', 'linux'), '/srv/gsm/terraria');
  assert.equal(suggestGameDirectory('/srv/gsm/', 'steam:terraria', 'linux'), '/srv/gsm/terraria');
  assert.equal(suggestGameDirectory('D:\\GSM', 'steam:terraria', 'windows'), 'D:\\GSM\\terraria');
  assert.equal(suggestGameDirectory('', 'steam:terraria', 'linux'), '');
});

test('Linux 授权根部署建议：默认 / 路径与代次，Windows/旧节点降级宿主路径', () => {
  const virtualOptions = {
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
  assert.deepEqual(
    deploymentDirectorySuggestion(virtualOptions, { basePath: '/srv/gsm-root' }, GAME, 'linux'),
    { directory: '/req-virtual', view: 'file', generation: 'gen-root-1' },
  );
  // 授权根可用但没有 suggestedFilePath：不伪造 / 建议，也不读旧 suggestedPath
  assert.deepEqual(
    deploymentDirectorySuggestion(
      { ...virtualOptions, suggestedFilePath: '' },
      undefined,
      GAME,
      'linux',
    ),
    { directory: '', view: 'file', generation: 'gen-root-1' },
  );
  // Windows 保持宿主机起点，不返回代次
  assert.deepEqual(
    deploymentDirectorySuggestion(
      {
        ...virtualOptions,
        os: 'windows',
        basePath: 'D:\\GSM',
        hostBasePath: '',
        directoryGeneration: '',
        suggestedPath: 'D:\\GSM\\req',
      },
      { basePath: 'D:\\GSM' },
      GAME,
      'windows',
    ),
    { directory: 'D:\\GSM\\req', view: 'host' },
  );
  // Options 未到时 SteamCatalog.basePath 仍是宿主路径；按宿主根拼出 /terraria
  assert.deepEqual(
    deploymentDirectorySuggestion(undefined, { basePath: '/' }, GAME, 'linux'),
    { directory: '/terraria', view: 'host' },
  );
  // 旧版 Linux Options 只有宿主起点：仍按宿主建议，不伪造 / 与代次
  assert.deepEqual(
    deploymentDirectorySuggestion(
      {
        ...virtualOptions,
        hostBasePath: '',
        directoryGeneration: '',
        suggestedPath: '/srv/gsm/req',
      },
      { basePath: '/srv/gsm' },
      GAME,
      'linux',
    ),
    { directory: '/srv/gsm/req', view: 'host' },
  );

  // 授权根 / 与上级目录不能作为部署目标；代次必须显式携带
  const base = {
    requestId: 'req-1',
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria',
    directory: '/srv/gsm/terraria',
    loginMode: 'anonymous',
    accountId: '',
    nodeOs: 'linux',
    basePath: '/',
    startCommand: 'bash run.sh',
  };
  const fileBase = { ...base, directory: '/terraria' };
  assert.match(
    validateDeploymentDraft({ ...fileBase, directoryView: 'file', directoryGeneration: ' ' }),
    /缺少授权代次/,
  );
  assert.match(
    validateDeploymentDraft({ ...fileBase, directory: '/', directoryView: 'file', directoryGeneration: 'gen' }),
    /授权根/,
  );
  assert.match(
    validateDeploymentDraft({
      ...fileBase,
      directory: '/a/../b',
      directoryView: 'file',
      directoryGeneration: 'gen',
    }),
    /上级目录/,
  );
  assert.match(
    validateDeploymentDraft({
      ...fileBase,
      directory: '/a//b',
      directoryView: 'file',
      directoryGeneration: 'gen',
    }),
    /重复的 \//,
  );
  assert.match(
    validateDeploymentDraft({
      ...fileBase,
      directory: '/a ',
      directoryView: 'file',
      directoryGeneration: 'gen',
    }),
    /首尾不能有空格/,
  );
  // 换根后旧代次不得提交；宿主视图不参与比较
  assert.equal(
    deploymentGenerationStale('file', 'gen-root-0', virtualOptions),
    true,
  );
  assert.equal(
    deploymentGenerationStale('file', 'gen-root-1', virtualOptions),
    false,
  );
  assert.equal(deploymentGenerationStale('host', 'gen-root-0', virtualOptions), false);
  assert.equal(deploymentGenerationStale('file', 'any', { ...virtualOptions, directoryGeneration: '' }), false);
  const built = buildDeploymentInput({
    ...fileBase,
    directory: '/a/b/c',
    directoryView: 'file',
    directoryGeneration: ' gen ',
  });
  assert.equal(built.payload?.directory, '/a/b/c');
  assert.equal(built.payload?.directoryView, 'file');
  assert.equal(built.payload?.directoryGeneration, 'gen');
  // 非严格规范的 / 路径不再被静默折叠
  assert.match(
    buildDeploymentInput({
      ...fileBase,
      directory: '/a//b/./c',
      directoryView: 'file',
      directoryGeneration: 'gen',
    }).error ?? '',
    /重复的 \//,
  );
  // 宿主视图保持原文，不规范化成 / 路径
  const host = buildDeploymentInput({ ...base, directory: '/srv/gsm/terraria' });
  assert.equal(host.payload?.directory, '/srv/gsm/terraria');
  assert.equal('directoryView' in (host.payload ?? {}), false);
});

test('部署目录必须是宿主绝对路径，不把根目录或上级目录当部署目标', () => {
  assert.equal(validateDeploymentDirectory('', 'linux'), '请填写游戏部署目录');
  assert.match(validateDeploymentDirectory('relative/path', 'linux'), /绝对路径/);
  assert.match(validateDeploymentDirectory('/', 'linux'), /根目录/);
  assert.match(validateDeploymentDirectory('C:\\', 'windows'), /根目录/);
  assert.equal(validateDeploymentDirectory('/srv/gsm/terraria', 'linux'), undefined);
  assert.equal(validateDeploymentDirectory('D:\\GSM\\terraria', 'windows'), undefined);
  assert.match(validateDeploymentDirectory('/srv/gsm/../etc', 'linux'), /上级目录/);
  assert.match(validateDeploymentDirectory('/srv/gsm/terraria', 'windows'), /Windows 绝对路径/);
  assert.match(validateDeploymentDirectory('D:\\GSM\\terraria', 'linux'), /绝对路径/);
});

test('部署草稿校验：名称、目录与账号选择', () => {
  const base = {
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria 服',
    directory: '/srv/gsm/terraria',
    loginMode: 'anonymous',
    accountId: '',
    nodeOs: 'linux',
    startCommand: 'bash start-server.sh',
  };
  assert.equal(validateDeploymentDraft(base), undefined);
  assert.match(validateDeploymentDraft({ ...base, name: '  ' }), /实例名称/);
  // 节点有默认命令时清空不阻止部署；旧后端空默认仍要求手填；显式命令保留 NUL 校验
  assert.equal(validateDeploymentDraft({ ...base, startCommand: '  ' }), undefined);
  assert.match(
    validateDeploymentDraft({ ...base, game: { ...GAME, startCommand: '' }, startCommand: '  ' }),
    /请填写启动命令/,
  );
  assert.match(validateDeploymentDraft({ ...base, startCommand: 'bash run.sh\0' }), /空字符/);
  assert.match(validateDeploymentDraft({ ...base, directory: 'relative' }), /绝对路径/);
  assert.match(
    validateDeploymentDraft({ ...base, loginMode: 'account', accountId: ' ' }),
    /请选择一个账号/,
  );
  assert.equal(validateDeploymentDraft({ ...base, loginMode: 'account', accountId: 'acc-1' }), undefined);
  // Linux 默认起点跟随脚本授权根；未核实到起点时仍可手填合法绝对路径
  assert.equal(validateDeploymentDraft({ ...base, basePath: '' }), undefined);
  // Windows 仍要求先保存共用目录起点
  assert.match(
    validateDeploymentDraft({
      ...base,
      nodeOs: 'windows',
      directory: 'D:\\GSM\\terraria',
      basePath: '',
    }),
    /保存该节点的实例目录起点/,
  );
  assert.equal(validateDeploymentDraft({ ...base, basePath: '/srv/gsm' }), undefined);
  // 文件视图选择必须成对提交授权代次
  assert.match(
    validateDeploymentDraft({ ...base, directoryView: 'file', directoryGeneration: ' ' }),
    /缺少授权代次/,
  );
  assert.equal(
    validateDeploymentDraft({ ...base, directoryView: 'file', directoryGeneration: 'gen-1' }),
    undefined,
  );
});

test('首次部署载荷显式带上匿名或账号登录', () => {
  const input = {
    requestId: 'req-1',
    nodeId: 'node-1',
    game: GAME,
    name: '  Terraria 服  ',
    directory: '  /srv/gsm/terraria  ',
    loginMode: 'anonymous',
    accountId: '',
    nodeOs: 'linux',
    startCommand: 'bash run.sh',
  };
  const anonymous = buildDeploymentInput(input);
  assert.deepEqual(anonymous.payload, {
    requestId: 'req-1',
    nodeId: 'node-1',
    marketGameId: 'steam:terraria',
    name: 'Terraria 服',
    directory: '/srv/gsm/terraria',
    startCommand: 'bash run.sh',
    login: { mode: 'anonymous' },
    // 旧插件未声明网络能力：仍显式提交 bridge，由后端转换为隐式桥接
    networkMode: 'bridge',
  });
  const account = buildDeploymentInput({ ...input, loginMode: 'account', accountId: ' acc-9 ' });
  assert.deepEqual(account.payload?.login, { mode: 'account', accountId: 'acc-9' });
  assert.match(buildDeploymentInput({ ...input, name: '' }).error ?? '', /实例名称/);
  assert.equal(buildDeploymentInput({ ...input, name: '' }).payload, undefined);
});

test('文件视图目录与授权代次成对提交，手填路径不携带', () => {
  const base = {
    requestId: 'req-1',
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria',
    directory: '/srv/gsm/terraria',
    loginMode: 'anonymous',
    accountId: '',
    nodeOs: 'linux',
    basePath: '/srv/gsm',
    startCommand: 'bash run.sh',
  };
  const picked = buildDeploymentInput({
    ...base,
    directoryView: 'file',
    directoryGeneration: ' gen-1 ',
  });
  assert.equal(picked.payload?.directoryView, 'file');
  assert.equal(picked.payload?.directoryGeneration, 'gen-1');
  const manual = buildDeploymentInput(base);
  assert.equal('directoryView' in (manual.payload ?? {}), false);
  assert.equal('directoryGeneration' in (manual.payload ?? {}), false);
  assert.match(
    buildDeploymentInput({ ...base, directoryView: 'file' }).error ?? '',
    /缺少授权代次/,
  );
  // Linux 无默认起点也可手填合法绝对路径提交；Windows 保持原门槛
  assert.equal(buildDeploymentInput({ ...base, basePath: '' }).payload?.directory, '/srv/gsm/terraria');
  assert.match(
    buildDeploymentInput({
      ...base,
      nodeOs: 'windows',
      directory: 'D:\\GSM\\terraria',
      basePath: '',
    }).error ?? '',
    /保存该节点的实例目录起点/,
  );
});

test('请求指纹区分节点、目录、名称、登录方式与启动命令', () => {
  const payload = {
    requestId: 'req-1',
    nodeId: 'node-1',
    marketGameId: 'steam:terraria',
    name: 'Terraria',
    directory: '/srv/gsm/terraria',
    startCommand: 'bash run.sh',
    login: { mode: 'anonymous' },
  };
  const same = deploymentFingerprint({ ...payload, requestId: 'req-2' });
  assert.equal(deploymentFingerprint(payload), same);
  assert.notEqual(deploymentFingerprint(payload), deploymentFingerprint({ ...payload, directory: '/srv/gsm/x' }));
  assert.notEqual(
    deploymentFingerprint(payload),
    deploymentFingerprint({ ...payload, login: { mode: 'account', accountId: 'acc-1' } }),
  );
  assert.notEqual(
    deploymentFingerprint(payload),
    deploymentFingerprint({ ...payload, directoryView: 'file', directoryGeneration: 'gen-1' }),
  );
  assert.notEqual(
    deploymentFingerprint({ ...payload, directoryView: 'file', directoryGeneration: 'gen-1' }),
    deploymentFingerprint({ ...payload, directoryView: 'file', directoryGeneration: 'gen-2' }),
  );
  // 改启动命令必须换新请求号，不能沿用原编号提交不同输入
  assert.notEqual(
    deploymentFingerprint(payload),
    deploymentFingerprint({ ...payload, startCommand: 'bash run.sh --port 7777' }),
  );
  assert.notEqual(maintenanceFingerprint({ requestId: 'a', action: 'update' }), maintenanceFingerprint({ requestId: 'a', action: 'validate' }));
  assert.notEqual(
    maintenanceFingerprint({ requestId: 'a', action: 'reinstall' }),
    maintenanceFingerprint({ requestId: 'a', action: 'reinstall', confirmReinstall: true }),
  );
  assert.equal(
    maintenanceFingerprint({ requestId: 'a', action: 'update', steamAccountId: 'acc-1' }),
    maintenanceFingerprint({ requestId: 'b', action: 'update', steamAccountId: 'acc-1' }),
  );
  // 删除清单选项与默认省略必须区分，同一请求号不能覆盖不同原载荷
  assert.notEqual(
    maintenanceFingerprint({ requestId: 'a', action: 'update' }),
    maintenanceFingerprint({ requestId: 'a', action: 'update', deleteAppManifest: true }),
  );
  assert.notEqual(
    maintenanceFingerprint({ requestId: 'a', action: 'validate' }),
    maintenanceFingerprint({ requestId: 'a', action: 'validate', deleteAppManifest: true }),
  );
  assert.equal(
    maintenanceFingerprint({ requestId: 'a', action: 'update' }),
    maintenanceFingerprint({ requestId: 'b', action: 'update', deleteAppManifest: false }),
  );
});

test('删除 Steam 游戏文件清单：仅更新/校验、用户明确勾选且节点严格支持时提交 true', () => {
  assert.equal(catalogSupportsDeleteAppManifest(undefined), false);
  assert.equal(catalogSupportsDeleteAppManifest({ supportsDeleteAppManifest: undefined }), false);
  assert.equal(catalogSupportsDeleteAppManifest({ supportsDeleteAppManifest: false }), false);
  assert.equal(catalogSupportsDeleteAppManifest({ supportsDeleteAppManifest: 'true' }), false);
  assert.equal(catalogSupportsDeleteAppManifest({ supportsDeleteAppManifest: 1 }), false);
  assert.equal(catalogSupportsDeleteAppManifest({ supportsDeleteAppManifest: true }), true);
  assert.equal(deleteAppManifestActionSupported('update'), true);
  assert.equal(deleteAppManifestActionSupported('validate'), true);
  assert.equal(deleteAppManifestActionSupported('reinstall'), false);

  const draft = {
    requestId: 'req-delete-manifest',
    action: 'update',
    confirmReinstall: false,
    steamAccountId: '  acc-1  ',
    branch: '  staging  ',
    deleteAppManifest: false,
    supportsDeleteAppManifest: true,
  };
  // 默认未勾选：字段必须省略，不能发送 false；账号与分支保持既有 trim 规则
  const byDefault = buildMaintenanceInput(draft);
  assert.deepEqual(byDefault, {
    requestId: 'req-delete-manifest',
    action: 'update',
    steamAccountId: 'acc-1',
    branch: 'staging',
  });
  assert.equal('deleteAppManifest' in byDefault, false);

  for (const action of ['update', 'validate']) {
    const selected = buildMaintenanceInput({ ...draft, action, deleteAppManifest: true });
    assert.equal(selected.deleteAppManifest, true, `${action} 勾选且支持时应提交 true`);
    assert.equal('confirmReinstall' in selected, false);
  }
  for (const supports of [false, undefined, 'true', 1]) {
    const unsupported = buildMaintenanceInput({
      ...draft,
      action: 'validate',
      deleteAppManifest: true,
      supportsDeleteAppManifest: supports,
    });
    assert.equal('deleteAppManifest' in unsupported, false, '节点未严格返回 true 时不能提交');
  }
  // 重装不提供该选项：即使调用方误传勾选与支持，也不得把字段带给后端
  const reinstall = buildMaintenanceInput({
    ...draft,
    action: 'reinstall',
    confirmReinstall: true,
    deleteAppManifest: true,
  });
  assert.equal(reinstall.confirmReinstall, true);
  assert.equal('deleteAppManifest' in reinstall, false);
  // 重装确认未显式成立时不生成确认字段
  const unconfirmedReinstall = buildMaintenanceInput({
    ...draft,
    action: 'reinstall',
    confirmReinstall: false,
  });
  assert.equal('confirmReinstall' in unconfirmedReinstall, false);
});

test('操作阶段映射覆盖终态与需要人工核查的情况', () => {
  assert.deepEqual(
    ['pending', 'running', 'savingInstance'].map((phase) => operationPhaseMeta(phase).stopPolling),
    [false, false, false],
  );
  assert.equal(operationPhaseMeta('pending').label, '等待执行');
  assert.equal(operationPhaseMeta('running').label, '执行中');
  assert.equal(operationPhaseMeta('savingInstance').label, '正在保存实例');
  const review = operationPhaseMeta('needsReview');
  assert.equal(review.stopPolling, true);
  assert.equal(review.needsReview, true);
  assert.equal(review.success, false);
  const success = operationPhaseMeta('succeeded');
  assert.equal(success.success, true);
  assert.equal(success.tone, 'green');
  const failed = operationPhaseMeta('failed');
  assert.equal(failed.failure, true);
  assert.equal(failed.stopPolling, true);
  assert.equal(operationPhaseMeta('cancelled').label, '已取消');
  const unknown = operationPhaseMeta('compressing');
  assert.equal(unknown.known, false);
  assert.equal(unknown.label, 'compressing');
  assert.equal(unknown.stopPolling, false);
  assert.equal(operationPhaseMeta(undefined).label, '未返回阶段');
});

test('操作动作中文名与未知值原样展示', () => {
  assert.equal(operationActionLabel('install'), '首次部署');
  assert.equal(operationActionLabel('update'), '更新');
  assert.equal(operationActionLabel('validate'), '校验完整性');
  assert.equal(operationActionLabel('reinstall'), '重装');
  assert.equal(operationActionLabel('probe'), '环境探测');
  assert.equal(operationActionLabel('auth'), '账号认证');
  assert.equal(operationActionLabel('deleteAccount'), '删除账号缓存');
  assert.equal(operationActionLabel('mystery'), 'mystery');
  assert.equal(operationActionLabel(undefined), '未返回动作');
});

test('部署操作只按原操作的可信结构化字节计算进度', () => {
  const view = (progress) => steamOperationProgressView(progress, (bytes) => `${bytes} B`);
  const first = { phase: '正在下载游戏', bytes: '1037150145', totalBytes: '7180013985' };
  assert.deepEqual(view(first), { percent: 14.4, message: '正在下载游戏 · 1037150145 B / 7180013985 B' });
  assert.equal(view({ ...first, bytes: '2074300290' }).percent, 28.8);
  assert.equal(view({ bytes: '0', totalBytes: '100' }).percent, 0);
  assert.equal(view({ bytes: '50', totalBytes: '200' }).percent, 25);
  assert.equal(view({ bytes: '500', totalBytes: '200' }).percent, undefined);
  assert.equal(view({ bytes: '5', totalBytes: '0' }).percent, undefined);
  assert.equal(view({ bytes: '5' }).percent, undefined);
  assert.equal(view({ totalBytes: '5' }).percent, undefined);
  assert.equal(view({ bytes: 'x', totalBytes: '5' }).percent, undefined);
  assert.equal(view({ bytes: 2, totalBytes: '5' }).percent, undefined);
  assert.equal(view({ bytes: '5', totalBytes: '18446744073709551616' }).percent, undefined);
  assert.equal(view({ bytes: '9007199254740992', totalBytes: '9007199254740993' }).percent, 99.9);
  assert.deepEqual(view({ phase: '正在校验游戏文件', bytes: '9007199254740993', totalBytes: '9007199254740993' }), {
    percent: 99.9,
    message: '正在校验游戏文件 · 9007199254740993 字节 / 9007199254740993 字节',
  });
  assert.deepEqual(view(undefined), { percent: undefined, message: '' });
  assert.equal(view({ bytes: '1024' }).message, '已传输 1024 B');
  assert.deepEqual(view({ bytes: '9007199254740993' }), {
    percent: undefined,
    message: '已传输 9007199254740993 字节',
  });
  assert.equal(view({ phase: '正在下载游戏（5/10 字节）' }).percent, undefined);
  assert.equal(view({ ...first, bytes: '7180013986' }).message, first.phase);
  assert.equal(view({}).message, '');
});

test('回执不明与任务关联说明', () => {
  assert.equal(isUncertainSubmitStatus(0), true);
  assert.equal(isUncertainSubmitStatus(500), true);
  assert.equal(isUncertainSubmitStatus(502), true);
  assert.equal(isUncertainSubmitStatus(400), false);
  assert.equal(isUncertainSubmitStatus(409), false);
  const running = { operationId: 'op-1', nodeId: 'node-1', phase: 'running', action: 'install', taskId: 'task-9' };
  assert.match(operationTaskNote(running), /任务号 task-9/);
  assert.match(operationTaskNote({ ...running, taskId: undefined }), /按操作编号继续查询/);
  assert.equal(operationTaskNote({ ...running, phase: 'succeeded' }), '');
  assert.equal(operationTaskNote({ ...running, phase: 'needsReview' }), '');
});

test('节点当前账号与账号列表展示', () => {
  const accounts = {
    activeAccountId: 'acc-2',
    accounts: [
      { accountId: 'acc-1', loginName: 'alice' },
      { accountId: 'acc-2', loginName: 'bob' },
    ],
  };
  assert.equal(activeAccountOf(accounts)?.loginName, 'bob');
  assert.equal(activeAccountText(accounts), 'bob');
  assert.equal(activeAccountText({ accounts: [], activeAccountId: '' }), '尚未认证账号');
  assert.equal(activeAccountText({ accounts: [], activeAccountId: 'acc-x' }), 'acc-x（不在账号列表中）');
  assert.equal(activeAccountText(undefined), '未读取');
  assert.equal(activeAccountOf(undefined), undefined);
});

test('认证挑战类型：只有可识别且需要秘密的挑战收集输入', () => {
  for (const kind of ['password', 'emailCode', 'guardCode']) {
    const meta = challengeKindMeta(kind);
    assert.equal(meta.secret, true);
    assert.equal(meta.blocked, false);
    assert.notEqual(meta.placeholder, '');
  }
  assert.equal(
    challengeKindMeta('guardCode').description,
    'Steam Guard 验证码，请按 Steam 本次提示，从邮箱或手机令牌中获取。',
  );
  const device = challengeKindMeta('deviceApproval');
  assert.equal(device.secret, false);
  assert.equal(device.blocked, false);
  assert.match(device.description, /Steam 手机应用/);
  const unknown = challengeKindMeta('unknown');
  assert.equal(unknown.blocked, true);
  assert.equal(unknown.secret, false);
  assert.match(unknown.description, /不在此收集/);
  assert.equal(challengeKindMeta('sms').blocked, true);
  assert.equal(challengeKindMeta(undefined).label, '未返回挑战类型');
});

test('挑战有效期以收到回执的时刻起算', () => {
  const received = 1_000_000;
  assert.equal(challengeDeadline(60_000, received), 1_060_000);
  assert.equal(challengeDeadline(0, received), undefined);
  assert.equal(challengeDeadline(undefined, received), undefined);
  assert.equal(challengeRemainingText(undefined, received), '未返回有效期');
  assert.equal(challengeRemainingText(1_060_000, received), '约 1 分 0 秒后过期');
  assert.equal(challengeRemainingText(1_030_000, received), '约 30 秒后过期');
  assert.match(challengeRemainingText(999_000, received), /可能已过期/);
  assert.equal(challengeExpired(1_060_000, received), false);
  assert.equal(challengeExpired(1_000_000, received), true);
  assert.equal(challengeExpired(undefined, received), false);
});

test('实例市场标签只在有稳定市场 ID 时出现', () => {
  assert.deepEqual(instanceMarketTag({ marketGameId: 'steam:terraria', marketGameName: 'Terraria' }), {
    id: 'steam:terraria',
    label: 'Terraria',
  });
  assert.deepEqual(instanceMarketTag({ marketGameId: 'steam:terraria' }), {
    id: 'steam:terraria',
    label: 'steam:terraria',
  });
  assert.equal(instanceMarketTag({ marketGameName: 'Terraria' }), undefined);
  assert.equal(instanceMarketTag({ marketGameId: '  ' }), undefined);
});

test('实例维护动作文案与重装二次确认', () => {
  assert.equal(maintenanceActionMeta('update').label, '更新');
  assert.match(maintenanceActionMeta('update').description, /\+app_update/);
  assert.match(maintenanceActionMeta('validate').description, /覆盖已修改的原版文件/);
  const reinstall = maintenanceActionMeta('reinstall');
  assert.equal(reinstall.danger, true);
  assert.match(reinstall.description, /删除该实例部署目录的全部内容/);
  assert.match(maintenanceConfirmError('reinstall', false) ?? '', /勾选确认/);
  assert.equal(maintenanceConfirmError('reinstall', true), undefined);
  assert.equal(maintenanceConfirmError('update', false), undefined);
  assert.equal(directoryOwnerText(' 泰拉瑞亚 ', '/srv/gsm/terraria'), '泰拉瑞亚 · /srv/gsm/terraria');
  assert.equal(directoryOwnerText('', ''), '未命名实例 · （目录未读取）');
});

test('维护可用性：认后端明确的 Steam 绑定判据，展示用市场标识不再单独放行，且确实已停止', () => {
  assert.deepEqual(
    maintenanceBlockers({ status: 'normal', state: 'stopped', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true }),
    [],
  );
  assert.deepEqual(
    maintenanceBlockers({ status: 'normal', state: 'exited', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true }),
    [],
  );
  // 模板派生的存量实例会继承展示用市场标识，但后端明确 false 时不能出现 Steam 维护入口
  const templateDerived = maintenanceBlockers({
    status: 'normal',
    state: 'stopped',
    marketGameId: 'steam:terraria',
    steamMaintenanceAvailable: false,
  });
  assert.equal(templateDerived.length, 1);
  assert.match(templateDerived[0], /模板派生/);
  assert.match(templateDerived[0], /按模板维护/);
  assert.doesNotMatch(templateDerived[0], /没有市场游戏 ID/);
  // 旧后端缺省该字段时仍按原市场标识兼容
  assert.deepEqual(
    maintenanceBlockers({ status: 'normal', state: 'stopped', marketGameId: 'steam:terraria' }),
    [],
  );
  assert.deepEqual(
    maintenanceBlockers({ status: 'normal', state: 'stopped', marketGameId: 'steam:terraria', steamMaintenanceAvailable: undefined }),
    [],
  );
  assert.match(maintenanceBlockers({ status: 'normal', state: 'stopped' })[0], /没有市场游戏 ID/);
  assert.match(
    maintenanceBlockers({ status: 'normal', state: 'running', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true })[0],
    /要求实例已停止/,
  );
  assert.match(
    maintenanceBlockers({ status: 'normal', state: 'unknown', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true })[0],
    /不能当作已停止/,
  );
  const offline = maintenanceBlockers({ status: 'nodeOffline', state: 'unknown', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true });
  assert.equal(offline.length, 2);
  assert.match(offline[0], /节点离线/);
  const deploying = maintenanceBlockers({ status: 'deploying', state: 'stopped', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true });
  assert.match(deploying[0], /已有 Steam 部署\/维护操作/);
  assert.match(
    maintenanceBlockers({ status: 'deleting', state: 'stopped', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true })[0],
    /删除流程/,
  );
  assert.match(
    maintenanceBlockers({ status: 'creating', state: 'stopped', marketGameId: 'steam:terraria', steamMaintenanceAvailable: true })[0],
    /创建中/,
  );
  assert.deepEqual(maintenanceBlockers(undefined), ['实例详情尚未读取']);
});

test('认证操作说明不重放凭证', () => {
  assert.equal(authOperationNote(undefined), '');
  const running = { operationId: 'o', nodeId: 'n', phase: 'running', action: 'auth' };
  assert.match(authOperationNote(running), /密码与验证码仅用于本次应答/);
  assert.match(authOperationNote(running), /等待认证输出或在手机上批准登录/);
  assert.match(authOperationNote(running, true), /本次应答已提交/);
  assert.match(authOperationNote(running, true), /同一挑战只提交一次/);
  assert.match(authOperationNote({ ...running, phase: 'pending' }), /认证已受理/);
  const withChallenge = {
    ...running,
    challenge: { id: 'challenge-1', kind: 'password', expiresInMs: 60_000 },
  };
  assert.match(authOperationNote(withChallenge), /按上方提示完成本次挑战/);
  assert.match(authOperationNote(withChallenge, true), /本次应答已提交/);
  const needsReview = authOperationNote({ ...running, phase: 'needsReview' });
  assert.match(needsReview, /人工核对/);
  assert.match(needsReview, /原操作编号/);
  assert.match(needsReview, /重新读取/);
  assert.doesNotMatch(needsReview, /重新发起/);
  assert.match(authOperationNote({ ...running, phase: 'failed' }), /不能重放/);
  assert.match(authOperationNote({ ...running, phase: 'succeeded' }), /认证已完成/);
  assert.match(authOperationNote({ ...running, phase: 'weird' }), /未识别的阶段/);
});

test('挑战按每次有效快照计时，进行中失败继续查询，交错旧回执不写回', () => {
  assert.deepEqual(challengeDeadlineAt({ id: 'challenge-1', expiresInMs: 60_000 }, 1_000), {
    id: 'challenge-1',
    at: 61_000,
  });
  // 1.5 秒后的快照剩余 58.5 秒：按新快照重算，截止点不变，不会双倍倒计时
  assert.deepEqual(
    challengeDeadlineAt({ id: 'challenge-1', expiresInMs: 58_500 }, 2_500),
    { id: 'challenge-1', at: 61_000 },
  );
  assert.deepEqual(challengeDeadlineAt({ id: 'challenge-2', expiresInMs: 30_000 }, 5_000), {
    id: 'challenge-2',
    at: 35_000,
  });
  assert.equal(challengeDeadlineAt({ id: 'challenge-1', expiresInMs: 0 }, 1_000), undefined);
  assert.equal(challengeDeadlineAt(undefined, 1_000), undefined);

  // 进行中读取失败仍继续查询；只有终态/待核查的显式重读失败才停
  assert.equal(pollRetryDelayMs(false), 4_000);
  assert.equal(pollRetryDelayMs(true), undefined);

  // 交错的旧读取代次不一致时不能写回，避免覆盖新挑战或新状态
  assert.equal(steamReadApplies(3, 3), true);
  assert.equal(steamReadApplies(2, 3), false);
});

test('迟到的应答回执只写回仍进行中的同一操作', () => {
  const submitted = { operationId: 'op-1', challengeId: 'c1' };
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-1', phase: 'running', challengeId: '' }, submitted),
    true,
  );
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-1', phase: 'running', challengeId: 'c1' }, submitted),
    true,
  );
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-1', phase: 'pending', challengeId: '' }, submitted),
    true,
  );
  // 已换成新挑战：旧回执不能写回
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-1', phase: 'running', challengeId: 'c2' }, submitted),
    false,
  );
  // 终态/待核查：一律不可写旧回执
  for (const phase of ['failed', 'succeeded', 'cancelled', 'needsReview']) {
    assert.equal(
      steamAnswerStillApplies({ operationId: 'op-1', phase, challengeId: '' }, submitted),
      false,
    );
  }
  // 换了操作编号（重新发起认证）：旧回执不能写回
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-2', phase: 'running', challengeId: '' }, submitted),
    false,
  );
  // 交错：204 回来时快照已是 failed，即使挑战编号相同也不能写旧回执
  assert.equal(
    steamAnswerStillApplies({ operationId: 'op-1', phase: 'failed', challengeId: 'c1' }, submitted),
    false,
  );
});

test('部署弹窗不因建议目录后台刷新而重置已编辑草稿', () => {
  const source = readFileSync(
    new URL('../src/pages/deployments/DeployGameDialog.tsx', import.meta.url),
    'utf8',
  );
  // 建议目录与启动预设只在打开、换游戏、换节点或平台时初始化；后台重新校验不会清空草稿
  assert.match(
    source,
    /setDirectory\(suggestion\.directory\);[\s\S]*?setStartCommand\(game\.startCommand \?\? ''\);/,
  );
  assert.doesNotMatch(source, /\}, \[visible, game\.marketGameId, game\.name, suggestedDirectory\]\);/);
  const resetDeps = source.match(
    /setStartCommand\(game\.startCommand \?\? ''\);[\s\S]*?\}, \[([^\]]*)\]\);/,
  );
  assert.ok(resetDeps !== null, '初始化 effect 应重置启动命令草稿');
  // 换节点或平台必须清掉旧草稿；命令本身不能在依赖里，否则后台清单刷新会覆盖已编辑内容
  assert.match(resetDeps[1], /node\.id/);
  assert.match(resetDeps[1], /catalog\.platform/);
  assert.doesNotMatch(resetDeps[1], /startCommand/);
  // 编辑命令后清掉旧错误提示，提交草稿里带当前命令、网络类型与平台
  assert.match(source, /setStartCommand\(value\);[\s\S]*?setError\(null\);/);
  assert.match(source, /startCommand,\r?\n\s+networkMode:[\s\S]*?\r?\n\s+nodeOs:/);
  // 预设/命令行回退来源由现有状态内联标注，不声称已验证；只指向编辑实例入口
  assert.match(source, /game\.usesCommandLineFallback === true/);
  assert.match(source, /label: '命令行回退'/);
  assert.match(source, /label: '留空用默认'/);
  assert.match(source, /label: '需手填'/);
  assert.match(source, /'启动命令提示' : '启动预设提示'/);
  assert.doesNotMatch(source, /steam-launch-presets\.json/);
  assert.doesNotMatch(source, /默认命令来自本页/);
  assert.match(source, /「更新部署清单」/);
  assert.match(source, /已创建实例请在实例详情的「编辑实例」中修改启动命令/);
  assert.doesNotMatch(source, /游戏维护/);
  // 部署校验沿用目录页确认过的平台，避免节点 OS 缺失时把 Linux 当 Windows 拦下
  assert.match(
    source,
    /nodeOs: \(catalog\.platform \?\? ''\)\.trim\(\) === '' \? node\.os : catalog\.platform/,
  );
});

test('部署卡片对命令行回退只显示短提示，不展示冗长命令', () => {
  const source = readFileSync(
    new URL('../src/pages/deployments/DeployStepGames.tsx', import.meta.url),
    'utf8',
  );
  assert.match(source, /commandFallback \? '默认进入命令行' : launchCommandPreview\(defaultCommand\)/);
  assert.match(source, /\? '命令行回退，完整命令可在部署弹窗中查看'/);
});

test('部署相关实例状态词：部署中与部署失败', () => {
  const deploying = instanceStatusMeta('deploying');
  assert.equal(deploying.label, '部署中');
  assert.equal(deploying.tone, 'blue');
  assert.equal(deploying.kind, 'deploying');
  assert.equal(deploying.offline, false);
  const failed = instanceStatusMeta('deploymentFailed');
  assert.equal(failed.label, '部署失败');
  assert.equal(failed.tone, 'red');
  assert.equal(failed.kind, 'deploymentFailed');
  assert.equal(instanceStatusOf({ status: 'deploying' }).kind, 'deploying');
  // 旧响应缺 status 时仍只按 deleting 回退，部署状态不参与推断
  assert.equal(instanceStatusOf({}).kind, 'normal');
  assert.match(
    instanceStatusNote({ status: 'deploying', state: 'stopped', observedAt: '2026-12-12T00:00:00Z' }),
    /Steam 部署或维护操作进行中/,
  );
  assert.match(
    instanceStatusNote({ status: 'deploymentFailed', state: 'stopped' }),
    /最近一次 Steam 部署失败/,
  );
});

test('引导向导环境检测状态投影：未拿到当前节点结果前不判定就绪', () => {
  const idle = environmentCheckView(undefined, 'idle');
  assert.equal(idle.status, 'idle');
  assert.equal(idle.headline, '环境检测：等待选择节点');

  const loading = environmentCheckView(undefined, 'loading');
  assert.equal(loading.status, 'loading');
  assert.equal(loading.headline, '环境检测：检测中');

  const err = environmentCheckView(undefined, 'error', '节点连接超时');
  assert.equal(err.status, 'error');
  assert.equal(err.headline, '环境检测：读取失败');
  assert.match(err.description, /节点连接超时/);

  const ready = environmentCheckView(catalog({ ready: true, games: [GAME] }), 'ready');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.label, '就绪');
  assert.equal(ready.headline, '环境检测：就绪');
  assert.equal(ready.tone, 'green');
  assert.match(ready.description, /1 款游戏/);

  const notReady = environmentCheckView(
    catalog({ ready: false, blockers: [{ code: 'imageMissing', message: '本地缺少镜像' }] }),
    'ready',
  );
  assert.equal(notReady.status, 'notReady');
  assert.equal(notReady.headline, '环境检测：未就绪');
  assert.equal(notReady.tone, 'amber');
});

test('Linux 原生回落：缺 Docker 仅告警，确认前允许下一步但不得绕过显式 runtime', () => {
  const pending = catalog({
    ready: false,
    runtime: undefined,
    nativeConfirmationRequired: true,
    warnings: [{ code: 'dockerUnavailable', message: '未检测到可用 Docker 或镜像' }],
    blockers: [],
    games: [],
  });
  assert.equal(nativeFallbackConfirmRequired(pending, undefined, 'linux'), true);
  assert.equal(nativeFallbackConfirmRequired(pending, 'native', 'linux'), false);
  assert.equal(nativeFallbackConfirmRequired({ ...pending, ready: true }, undefined, 'linux'), false);
  assert.equal(
    nativeFallbackConfirmRequired(
      { ...pending, blockers: [{ code: 'steamcmdMissing', message: '缺少 SteamCMD' }] },
      undefined,
      'linux',
    ),
    false,
  );
  assert.equal(nativeFallbackConfirmRequired({ ...pending, platform: 'windows' }, undefined, 'windows'), false);
  assert.equal(
    nativeFallbackConfirmRequired({ ...pending, nativeConfirmationRequired: false }, undefined, 'linux'),
    false,
  );
  assert.equal(nativeFallbackConfirmRequired(undefined, undefined, 'linux'), false);
  // 只有 Linux 的 runtime=native 才需要显式发送；Windows 的 native 是默认语义，不发送该字段
  assert.equal(explicitNativeRuntimeOf(catalog({ runtime: 'native', platform: 'linux' }), 'linux'), 'native');
  assert.equal(explicitNativeRuntimeOf(catalog({ runtime: 'native', platform: 'windows' }), 'windows'), undefined);
  assert.equal(explicitNativeRuntimeOf(catalog({ runtime: 'docker', platform: 'linux' }), 'linux'), undefined);
  assert.equal(explicitNativeRuntimeOf(catalog({ platform: '', runtime: 'native' }), 'linux'), 'native');
  assert.equal(isLinuxSteamEnvironment(catalog({ platform: 'windows' }), 'linux'), false);
  // 节点直接返回 runtime=native（如只提供原生环境的容器节点）时即为生效原生模式；
  // 仅 Linux 如此，Windows 与等待原生确认的旧流程保持非原生语义
  assert.equal(effectiveSteamNativeRuntime(catalog({ runtime: 'native', platform: 'linux' }), false), 'native');
  assert.equal(effectiveSteamNativeRuntime(catalog({ runtime: 'native', platform: 'windows' }), false), undefined);
  assert.equal(effectiveSteamNativeRuntime(catalog({ runtime: 'docker', platform: 'linux' }), false), undefined);
  assert.equal(effectiveSteamNativeRuntime(pending, false), undefined);
  assert.equal(effectiveSteamNativeRuntime(pending, true), 'native');

  assert.deepEqual(catalogWarningViews(pending), [
    { code: 'dockerUnavailable', text: '未检测到可用 Docker 或镜像' },
  ]);
  assert.deepEqual(catalogWarningViews(undefined), []);
  const warned = environmentCheckView(pending, 'ready');
  assert.equal(warned.status, 'notReady');
  assert.equal(warned.label, '有警告');
  assert.equal(warned.tone, 'amber');
  assert.match(warned.description, /可继续下一步/);
});

test('原生部署 runtime 只随 Linux 载荷提交并参与请求指纹', () => {
  const base = {
    requestId: 'req-native',
    nodeId: 'node-1',
    game: { ...GAME, mode: 'pty' },
    name: 'Terraria',
    directory: '/srv/gsm/terraria',
    basePath: '/srv/gsm',
    loginMode: 'anonymous',
    accountId: '',
    startCommand: 'bash start-server.sh',
    nodeOs: 'linux',
  };
  const legacy = buildDeploymentInput(base);
  assert.equal(legacy.error, undefined);
  assert.equal('runtime' in (legacy.payload ?? {}), false);
  assert.equal('networkMode' in (legacy.payload ?? {}), false);
  const native = buildDeploymentInput({ ...base, runtime: 'native' });
  assert.equal(native.error, undefined);
  assert.equal(native.payload?.runtime, 'native');
  assert.equal('networkMode' in (native.payload ?? {}), false);
  assert.notEqual(deploymentFingerprint(native.payload), deploymentFingerprint(legacy.payload));
  const windowsNative = buildDeploymentInput({ ...base, runtime: 'native', nodeOs: 'windows' });
  assert.match(windowsNative.error ?? '', /仅适用于 Linux/);
  assert.equal(windowsNative.payload, undefined);
  // 维护本体不提交 runtime：只有 Linux PTY 实例的分支查询显式传
  assert.equal(maintenanceExplicitNativeRuntime('pty', 'linux'), 'native');
  assert.equal(maintenanceExplicitNativeRuntime('pty', 'windows'), undefined);
  assert.equal(maintenanceExplicitNativeRuntime('docker', 'linux'), undefined);
  assert.equal(maintenanceExplicitNativeRuntime('native', 'linux'), undefined);
  assert.equal(maintenanceExplicitNativeRuntime('pty', ''), undefined);
});

test('原生回落接线：确认复查、节点隔离、路径透传与维护查询均按当前节点与运行方式', () => {
  const src = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  const api = src('api/gameDeployments.ts');
  const authApi = src('api/steamAuth.ts');
  const page = src('pages/deployments/GameDeployPage.tsx');
  const hook = src('pages/deployments/useNodeDeployData.ts');
  const workspace = src('pages/deployments/NodeWorkspace.tsx');
  const stepNode = src('pages/deployments/DeployStepNode.tsx');
  const dialog = src('pages/deployments/DeployGameDialog.tsx');
  const games = src('pages/deployments/DeployStepGames.tsx');
  const account = src('pages/deployments/DeployStepAccount.tsx');
  const auth = src('pages/deployments/AuthDialog.tsx');
  const confirmDialog = src('pages/deployments/NativeFallbackDialog.tsx');
  const maintenance = src('pages/instances/detail/dialogs/GameDeploymentDialog.tsx');

  // API：catalog、branches 支持 runtime=native，探针/部署/认证输入均有该可选字段
  assert.match(api, /options\.runtime === 'native'[\s\S]*?runtime=native/);
  assert.match(api, /query\.set\('runtime', 'native'\)/);
  assert.match(api, /catalog: \(nodeId: string, options: \{ runtime\?: 'native' \} = \{\}\)/);
  assert.match(api, /runtime\?: 'native';\s*\n\s*requestId: string;\s*\n\s*nodeId: string;/);
  assert.match(authApi, /runtime\?: 'native';/);

  // 页面：确认入口只在当前节点/语境上打开；未就绪不越级；成功复查 ready 后才进入下一步
  assert.match(page, /useNodeDeployData\(activeNodeId, catalogSignal, steamEnabled, contextKey\)/);
  assert.match(page, /nativeFallbackConfirmRequired\(nodeData\.catalog, nodeData\.runtime, selectedNode\?\.os\)/);
  assert.match(page, /const advanceFromSteamNodeStep = \(\) => \{[\s\S]*?openNativeConfirm\(\)[\s\S]*?if \(!catalogReady\) \{\s*return;[\s\S]*?setStep\(2\)/);
  assert.match(page, /const confirmNativeAndContinue = async \(\) => \{[\s\S]*?nativeConfirmScopeRef\.current !== expectedKey[\s\S]*?await nodeData\.confirmNative\(\)[\s\S]*?result\.catalog\?\.ready === true[\s\S]*?setStep\(2\)[\s\S]*?result\.stale/);
  assert.match(page, /<NativeFallbackDialog[\s\S]*?nodeName=\{selectedNode\?\.name \?\? ''\}[\s\S]*?busy=\{nativeConfirmBusy\}/);
  assert.match(page, /runtime=\{nodeData\.runtime\}/);

  // 确认弹窗明确运行库责任，取消不越级
  assert.match(confirmDialog, /自行补齐游戏运行库/);
  assert.match(confirmDialog, /否则游戏可能启动失败/);
  assert.match(confirmDialog, /重新检查 SteamCMD 安装与插件配置路径/);
  assert.match(confirmDialog, /取消不会切换运行方式，也不会进入下一步/);
  assert.match(confirmDialog, /if \(!busy\) \{\s*onCancel\(\);/);

  // Hook：按节点+语境+请求代次隔离迟到的原生复查，换节点/模式清空确认
  assert.match(hook, /const gen = \+\+catalogGenRef\.current;[\s\S]*?gameDeploymentsApi\.catalog\(target, \{ runtime: 'native' \}\)/);
  assert.match(hook, /catalogGenRef\.current === gen &&\s*nodeIdRef\.current === target &&\s*scopeKeyRef\.current === scope &&\s*steamEnabledRef\.current/);
  assert.match(hook, /data\.nodeId !== target/);
  assert.match(hook, /nativeRuntimeRef\.current = null;\s*setNativeRuntime\(null\);/);
  assert.match(hook, /dataKey: catalogDataKey\(target, 'native'\)/);
  // NodeWorkspace：警告不阻塞、保留当前节点环境管理入口、原生探测带 runtime
  assert.match(workspace, /catalogWarningViews\(catalog\)/);
  assert.match(workspace, /当前未找到可用的 Docker 或 Steam Games 镜像/);
  assert.match(workspace, /onClick=\{\(\) => onOpenEnvironment\(node\.id\)\}/);
  assert.match(workspace, /\.\.\.\(nativeMode \? \{ runtime: 'native' as const \} : \{\}\)/);
  // 显式恢复默认检测入口：清除原生确认后走默认 GET；普通重新检测按钮仍保留原生确认
  assert.match(workspace, /onResetRuntime\?: \(\) => void;/);
  assert.match(workspace, /nativeMode && onResetRuntime !== undefined \? \([\s\S]*?onClick=\{onResetRuntime\}[\s\S]*?恢复默认检测/);
  assert.match(workspace, /onClick=\{onReload\}[\s\S]*?重新检测/);
  assert.match(stepNode, /onResetRuntime=\{onResetRuntime\}/);
  assert.match(hook, /const resetNative = useCallback\(\(\) => \{[\s\S]*?nativeRuntimeRef\.current = null;[\s\S]*?setNativeRuntime\(null\);[\s\S]*?loadCatalog\(target, undefined\);[\s\S]*?\}, \[loadCatalog\]\);/);
  // 节点直接返回 native 时生效运行方式随之为 native；只有本次确认过才允许「恢复默认检测」
  assert.match(hook, /const runtime = effectiveSteamNativeRuntime\(catalog, confirmedRuntime === 'native'\);/);
  assert.match(hook, /const runtimeConfirmed = confirmedRuntime === 'native';/);
  assert.match(hook, /const expectedCatalogKey = catalogDataKey\(nodeId, confirmedRuntime\);/);
  // 返回改选部署方式/步骤条回跳都经既有入口清除原生确认
  assert.match(page, /const handleReturnToEnvironment = \(\) => \{[\s\S]*?nodeData\.resetNative\(\);[\s\S]*?setStep\(boundTarget \? 0 : 1\);/);
  assert.match(page, /onBack=\{handleReturnToEnvironment\}/);
  assert.match(page, /onBack=\{\(\) => \{[\s\S]*?nodeData\.resetNative\(\);[\s\S]*?setStep\(0\);[\s\S]*?\}\}/);
  assert.equal(
    (page.match(/onResetRuntime=\{nodeData\.runtimeConfirmed \? nodeData\.resetNative : undefined\}/g) ?? []).length,
    2,
  );
  assert.equal(
    (page.match(/if \(step > internal && internal <= \(boundTarget \? 0 : 1\)\) \{\s*nodeData\.resetNative\(\);\s*\}/g) ?? []).length,
    2,
  );
  // 普通重新检测仍使用原刷新回调，不改变运行方式
  assert.match(page, /onReload=\{nodeData\.reloadCatalogAndOptions\}/);
  assert.match(page, /onReloadAll=\{nodeData\.reloadAll\}/);
  // 部署弹窗/账号：原生部署与分支、认证显式 runtime，账号列表/选用/删除不传
  assert.match(dialog, /runtime === 'native' \? \{ \.\.\.game, mode: 'pty', networkModes: undefined, defaultNetworkMode: undefined \} : game/);
  assert.match(dialog, /\.\.\.\(runtime === undefined \? \{\} : \{ runtime \}\)/);
  assert.match(dialog, /runtime,\s*\n\s*game: runtimeGame/);
  assert.match(games, /runtime=\{runtime\}/);
  assert.match(account, /runtime=\{runtime\}/);
  assert.match(auth, /\.\.\.\(runtime === undefined \? \{\} : \{ runtime \}\),\s*\n\s*requestId: requestIdRef\.current/);
  assert.doesNotMatch(auth, /steamAuthApi\.begin\([\s\S]*?runtime[\s\S]*?list\(/);
  // 维护对话框：仅分支查询（和能力读取）显式 native；维护提交本体不带 runtime
  assert.match(maintenance, /maintenanceExplicitNativeRuntime\(instance\.mode, nodeOs\)/);
  assert.match(maintenance, /getSteamBranches\([\s\S]*?\.\.\.\(branchRuntime === undefined \? \{\} : \{ runtime: branchRuntime \}\)/);
  assert.match(maintenance, /const draft = buildMaintenanceInput\(\{/);
});

test('引导向导步骤门控与绑定账号选择规则', () => {
  const accounts = {
    activeAccountId: 'acc-2',
    accounts: [
      { accountId: 'acc-1', loginName: 'alice' },
      { accountId: 'acc-2', loginName: 'bob' },
    ],
  };

  // 类型可用性：加载中不放行；后端明确返回空数组不放行；接口报错时沿用默认 Steam 允许选节点
  assert.equal(isSteamTypeSupported(undefined, true, undefined), false);
  assert.equal(isSteamTypeSupported([], false, undefined), false);
  assert.equal(isSteamTypeSupported([{ id: 'steam', label: 'Steam' }], false, undefined), true);
  assert.equal(isSteamTypeSupported(undefined, false, 'network error'), true);

  // 账号解析：保留仍存在的所选，否则回退节点默认或首个，空列表回空串
  assert.equal(resolveSelectedAccountId(accounts, 'acc-1'), 'acc-1');
  assert.equal(resolveSelectedAccountId(accounts, 'acc-removed'), 'acc-2');
  assert.equal(resolveSelectedAccountId({ accounts: [{ accountId: 'acc-1', loginName: 'alice' }] }, ''), 'acc-1');
  assert.equal(resolveSelectedAccountId({ accounts: [] }, 'acc-1'), '');
  assert.equal(resolveSelectedAccountId(undefined, 'acc-1'), '');

  // 步骤放行
  assert.equal(canProceedFromTypeStep('steam', true, false), true);
  assert.equal(canProceedFromTypeStep('steam', false, false), false);
  assert.equal(
    canProceedFromNodeStep({
      typeId: 'steam',
      steamSupported: true,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: false,
    }),
    false,
  );
  assert.equal(
    canProceedFromNodeStep({
      typeId: 'steam',
      steamSupported: true,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: true,
    }),
    true,
  );
  assert.equal(canProceedFromAccountStep('anonymous', undefined, ''), true);
  assert.equal(canProceedFromAccountStep('account', accounts, ''), false);
  assert.equal(canProceedFromAccountStep('account', accounts, 'acc-other-node'), false);
  assert.equal(canProceedFromAccountStep('account', accounts, 'acc-1'), true);

  // 最高可达步骤
  assert.equal(
    maxReachableDeployStep({
      typeId: 'steam',
      steamSupported: false,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: true,
      loginMode: 'anonymous',
      accounts,
      selectedAccountId: '',
    }),
    0,
  );
  assert.equal(
    maxReachableDeployStep({
      typeId: 'steam',
      steamSupported: true,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: false,
      loginMode: 'anonymous',
      accounts,
      selectedAccountId: '',
    }),
    1,
  );
  assert.equal(
    maxReachableDeployStep({
      typeId: 'steam',
      steamSupported: true,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: true,
      loginMode: 'account',
      accounts: { accounts: [] },
      selectedAccountId: '',
    }),
    2,
  );
  assert.equal(
    maxReachableDeployStep({
      typeId: 'steam',
      steamSupported: true,
      typesLoading: false,
      nodeSelected: true,
      catalogReady: true,
      loginMode: 'account',
      accounts,
      selectedAccountId: 'acc-2',
    }),
    3,
  );
});

test('游戏清单按登录方式与关键词组合筛选', () => {
  const games = [
    GAME,
    { ...GAME, marketGameId: 'steam:dst', name: 'Don\'t Starve Together', appId: '343050', anonymous: false },
    { ...GAME, marketGameId: 'steam:palworld', name: 'Palworld', appId: '2394010', anonymous: true },
  ];
  assert.equal(filterMarketGamesByLogin(games, '', 'all').length, 3);
  assert.deepEqual(
    filterMarketGamesByLogin(games, '', 'anonymous').map((item) => item.marketGameId),
    ['steam:terraria', 'steam:palworld'],
  );
  assert.deepEqual(
    filterMarketGamesByLogin(games, '', 'account').map((item) => item.marketGameId),
    ['steam:dst'],
  );
  assert.deepEqual(
    filterMarketGamesByLogin(games, 'pal', 'anonymous').map((item) => item.marketGameId),
    ['steam:palworld'],
  );
  assert.deepEqual(filterMarketGamesByLogin(games, 'pal', 'account'), []);
});

test('Steam 公开分支校验、选项格式化与降级文案', () => {
  for (const valid of ['public', 'staging', 'aux01', 'v1.2_beta-1', 'a'.repeat(64)]) {
    assert.equal(isValidSteamBranch(valid), true, valid);
    assert.equal(validateSteamBranch(valid), undefined, valid);
  }
  assert.equal(validateSteamBranch(''), undefined);
  assert.equal(validateSteamBranch('   '), undefined);
  assert.equal(validateSteamBranch(undefined), undefined);

  for (const invalid of ['', '-beta', 'a'.repeat(65), 'beta branch', '中文分支', 'a/b']) {
    assert.equal(isValidSteamBranch(invalid), false, invalid);
    if (invalid !== '') {
      assert.match(validateSteamBranch(invalid) ?? '', /Steam 分支名称无效/);
    }
  }

  assert.equal(normalizeSteamBranch(undefined), 'public');
  assert.equal(normalizeSteamBranch(''), 'public');
  assert.equal(normalizeSteamBranch('staging'), 'staging');
  assert.equal(steamBranchDisplayLabel(undefined), '默认（public）');
  assert.equal(steamBranchDisplayLabel(''), '默认（public）');
  assert.equal(steamBranchDisplayLabel('public'), '默认（public）');
  assert.equal(steamBranchDisplayLabel('staging'), 'staging');

  const pubOpt = formatSteamBranchOption({
    name: 'public',
    buildId: '15000001',
    description: 'Stable build',
    licenseRequired: false,
  });
  assert.equal(pubOpt.value, 'public');
  assert.equal(pubOpt.label, '默认（public） · Build 15000001 · Stable build');

  const betaOpt = formatSteamBranchOption({
    name: 'staging',
    buildId: '15000099',
    description: '',
    licenseRequired: true,
  });
  assert.equal(betaOpt.value, 'staging');
  assert.equal(betaOpt.label, 'staging · Build 15000099 · 需账号许可');

  assert.match(
    steamBranchFallbackNotice({ supported: false, available: false, reason: 'unsupportedNode', branches: [] }) ?? '',
    /升级节点 steam\.deployment 插件/,
  );
  assert.match(
    steamBranchFallbackNotice({ supported: false, available: false, reason: 'unsupportedDockerHelper', branches: [] }) ?? '',
    /Docker Helper 镜像/,
  );
  assert.match(
    steamBranchFallbackNotice({ supported: true, available: false, reason: 'anonymousAppInfoDenied', branches: [] }) ?? '',
    /限制匿名读取/,
  );
  assert.match(
    steamBranchFallbackNotice(undefined, '连接超时') ?? '',
    /自动获取公开分支失败（连接超时）/,
  );
  assert.equal(
    steamBranchFallbackNotice({
      supported: true,
      available: true,
      branches: [{ name: 'public', buildId: '1', description: '', licenseRequired: false }],
    }),
    undefined,
  );
});

test('部署和维护共用的分支降级提示不把留空解释为切回主线', () => {
  for (const notice of [
    steamBranchFallbackNotice(undefined, '连接超时'),
    steamBranchFallbackNotice({ supported: true, available: false, reason: 'anonymousAppInfoDenied', branches: [] }),
    steamBranchFallbackNotice({ supported: true, available: false, branches: [] }),
    steamBranchFallbackNotice({ supported: true, available: true, branches: [] }),
  ]) {
    assert.match(notice, /手动输入/);
    assert.doesNotMatch(notice, /留空|默认分支|主线/);
  }
});

test('Steam 分支载荷、幂等指纹与切换自动校验判定', () => {
  const baseDraft = {
    requestId: 'req-1',
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria',
    directory: '/srv/terraria',
    basePath: '/srv',
    loginMode: 'anonymous',
    accountId: '',
    startCommand: 'bash start-server.sh',
    nodeOs: 'linux',
  };

  // 空分支不携带 branch 字段，保持兼容旧节点。
  const withoutBranch = buildDeploymentInput({ ...baseDraft, branch: '' });
  assert.equal(withoutBranch.error, undefined);
  assert.equal('branch' in (withoutBranch.payload ?? {}), false);

  // 非法分支拒绝提交。
  const invalidBranch = buildDeploymentInput({ ...baseDraft, branch: '-invalid' });
  assert.equal(invalidBranch.payload, undefined);
  assert.match(invalidBranch.error ?? '', /Steam 分支名称无效/);

  // 显式分支写入载荷并纳入部署指纹。
  const staging = buildDeploymentInput({ ...baseDraft, branch: 'staging' });
  const pub = buildDeploymentInput({ ...baseDraft, branch: 'public' });
  assert.equal(staging.payload?.branch, 'staging');
  assert.equal(pub.payload?.branch, 'public');
  assert.notEqual(deploymentFingerprint(withoutBranch.payload), deploymentFingerprint(staging.payload));
  assert.notEqual(deploymentFingerprint(staging.payload), deploymentFingerprint(pub.payload));

  // 维护指纹纳入 branch：切换目标分支会刷新 requestId。
  const fpKeep = maintenanceFingerprint({ requestId: 'r1', action: 'update' });
  const fpStaging = maintenanceFingerprint({ requestId: 'r1', action: 'update', branch: 'staging' });
  const fpPublic = maintenanceFingerprint({ requestId: 'r1', action: 'update', branch: 'public' });
  assert.notEqual(fpKeep, fpStaging);
  assert.notEqual(fpStaging, fpPublic);

  // 切换分支触发自动校验规则（仅 update 且目标分支规范化后不同于当前分支）。
  assert.equal(BRANCH_SWITCH_VALIDATE_NOTICE, '切换分支将自动执行文件校验以清理旧分支残留。');
  assert.equal(branchSwitchTriggersValidate('update', undefined, ''), false);
  assert.equal(branchSwitchTriggersValidate('update', '', 'public'), false);
  assert.equal(branchSwitchTriggersValidate('update', 'public', 'public'), false);
  assert.equal(branchSwitchTriggersValidate('update', '', 'staging'), true);
  assert.equal(branchSwitchTriggersValidate('update', 'staging', ''), false);
  assert.equal(branchSwitchTriggersValidate('update', 'staging', 'staging'), false);
  assert.equal(branchSwitchTriggersValidate('update', 'staging', 'public'), true);
  assert.equal(branchSwitchTriggersValidate('update', 'staging', 'experimental'), true);
  assert.equal(branchSwitchTriggersValidate('validate', 'staging', 'public'), false);
  assert.equal(branchSwitchTriggersValidate('reinstall', 'staging', 'public'), false);
});

test('首次部署公开分支缺 public（仅 staging）时默认留空并省略 branch，保留用户主动选择', () => {
  const stagingOnly = [{ name: 'staging' }];
  const withPublicSecond = [{ name: 'staging' }, { name: 'public' }];
  const baseDraft = {
    requestId: 'req-staging-only',
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria',
    directory: '/srv/terraria',
    basePath: '/srv',
    loginMode: 'anonymous',
    accountId: '',
    startCommand: 'bash start-server.sh',
    nodeOs: 'linux',
  };

  // 自动加载仅 staging 列表：不得默认选 staging，必须留空，提交载荷省略 branch。
  const autoLoaded = defaultDeploySteamBranch(stagingOnly);
  assert.equal(autoLoaded, '');
  const autoPayload = buildDeploymentInput({ ...baseDraft, branch: autoLoaded });
  assert.equal(autoPayload.error, undefined);
  assert.equal('branch' in (autoPayload.payload ?? {}), false);

  // 从手填切回列表（无明确选择或手填项不在列表中）：缺 public 时仍留空并省略 branch。
  for (const manual of ['', '   ', 'unlisted-beta']) {
    const switched = resolveDeploySteamBranchForSelect(stagingOnly, manual);
    assert.equal(switched, '');
    const payload = buildDeploymentInput({ ...baseDraft, branch: switched });
    assert.equal(payload.error, undefined);
    assert.equal('branch' in (payload.payload ?? {}), false);
  }

  // 用户主动选择/输入 staging：切回列表保留主动选择，提交载荷携带 branch="staging"。
  assert.equal(resolveDeploySteamBranchForSelect(stagingOnly, 'staging'), 'staging');
  assert.equal(resolveDeploySteamBranchForSelect(stagingOnly, '  staging  '), 'staging');
  const explicitPayload = buildDeploymentInput({
    ...baseDraft,
    branch: resolveDeploySteamBranchForSelect(stagingOnly, 'staging'),
  });
  assert.equal(explicitPayload.error, undefined);
  assert.equal(explicitPayload.payload?.branch, 'staging');

  // 列表含 public（即使不在首位）时默认选 public，但仍保留用户主动选择的 staging。
  assert.equal(defaultDeploySteamBranch(withPublicSecond), 'public');
  assert.equal(resolveDeploySteamBranchForSelect(withPublicSecond, ''), 'public');
  assert.equal(resolveDeploySteamBranchForSelect(withPublicSecond, 'unlisted'), 'public');
  assert.equal(resolveDeploySteamBranchForSelect(withPublicSecond, 'staging'), 'staging');
  assert.equal(defaultDeploySteamBranch([]), '');
  assert.equal(resolveDeploySteamBranchForSelect([], 'staging'), '');

  // 核对 DeployGameDialog 自动加载与手填切回列表均走统一解析函数，不再回落到首个非 public 分支。
  const deploySource = readFileSync(
    new URL('../src/pages/deployments/DeployGameDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(deploySource, /setBranch\(defaultDeploySteamBranch\(list\)\)/);
  assert.match(deploySource, /setBranch\(resolveDeploySteamBranchForSelect\(branchList, branch\)\)/);
  assert.doesNotMatch(deploySource, /list\[0\]\.name/);
  assert.doesNotMatch(deploySource, /branchList\[0\]\.name/);
});

test('真实契约：Steam 公开分支端点、能力位与字段和 api/openapi.json 一致', () => {
  const openapi = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const branchesOp = openapi.paths['/api/v1/game-deployments/steam/branches']?.get;
  assert.ok(branchesOp !== undefined, '缺少 GET /api/v1/game-deployments/steam/branches');
  assert.equal(branchesOp.operationId, 'getSteamBranches');
  const queryParams = new Map(branchesOp.parameters.map((param) => [param.name, param]));
  assert.equal(queryParams.get('nodeId')?.required, true);
  assert.equal(queryParams.get('marketGameId')?.required, false);
  assert.equal(queryParams.get('appId')?.required, false);
  assert.equal(queryParams.get('refresh')?.required, false);
  assert.equal(
    branchesOp.responses['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SteamBranchesResponse',
  );

  const schemas = openapi.components.schemas;
  assert.deepEqual(schemas.SteamBranchesResponse.required, [
    'nodeId',
    'appId',
    'supported',
    'available',
    'branches',
    'cached',
  ]);
  for (const field of ['fallback', 'reason', 'publicBuildId']) {
    assert.ok(schemas.SteamBranchesResponse.properties[field] !== undefined, `缺少 ${field}`);
  }
  assert.deepEqual(schemas.SteamBranchItem.required, [
    'name',
    'buildId',
    'description',
    'licenseRequired',
  ]);
  assert.ok(schemas.SteamBranchItem.properties.timeUpdated !== undefined);

  assert.equal(schemas.SteamDeploymentCatalog.properties.supportsBetaBranch?.type, 'boolean');
  assert.equal(schemas.SteamDeploymentCatalog.properties.supportsBranchLookup?.type, 'boolean');
  assert.equal(schemas.SteamDeploymentCatalog.properties.supportsDeleteAppManifest?.type, 'boolean');
  assert.ok(!schemas.SteamDeploymentCatalog.required.includes('supportsDeleteAppManifest'));
  assert.equal(schemas.SteamDeploymentCatalog.properties.branchUnavailableReason?.type, 'string');
  assert.ok(!schemas.SteamDeploymentCatalog.required.includes('branchUnavailableReason'));
  assert.equal(schemas.SteamDeploymentInput.properties.branch?.type, 'string');
  assert.equal(schemas.SteamMaintenanceInput.properties.branch?.type, 'string');
  assert.equal(schemas.SteamMaintenanceInput.properties.deleteAppManifest?.type, 'boolean');
  assert.ok(!schemas.SteamMaintenanceInput.required.includes('deleteAppManifest'));
  assert.equal(schemas.InstanceView.properties.steamBranch?.type, 'string');

  // 校验部署与维护弹窗接入自动查询取消控制、刷新按钮及切换校验提示。
  const deploySource = readFileSync(
    new URL('../src/pages/deployments/DeployGameDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(deploySource, /catalog\.supportsBetaBranch/);
  assert.match(deploySource, /catalog\.supportsBranchLookup/);
  assert.match(deploySource, /new AbortController\(\)/);
  assert.match(deploySource, /刷新分支/);
  assert.match(deploySource, /\(catalog\.branchUnavailableReason \?\? ''\)\.trim\(\) !== ''/);
  assert.match(deploySource, /type="info" title="Steam 分支暂不可用" description=\{catalog\.branchUnavailableReason\}/);

  const maintainSource = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/GameDeploymentDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(maintainSource, /instance\.steamBranch/);
  assert.match(maintainSource, /BRANCH_SWITCH_VALIDATE_NOTICE/);
  assert.match(maintainSource, /setBranchUnavailableReason\(''\)/);
  assert.match(maintainSource, /setBranchUnavailableReason\(\(catalog\.branchUnavailableReason \?\? ''\)\.trim\(\)\)/);
  assert.match(maintainSource, /branchUnavailableReason !== '' \? \(\s*<InlineNotice type="info" title="Steam 分支切换暂不可用" description=\{branchUnavailableReason\}/);
  assert.match(maintainSource, /branchSwitchTriggersValidate/);
  assert.match(maintainSource, /new AbortController\(\)/);
  // 查询期间手输即锁定输入模式，迟到的列表不能替换正在编辑的输入框。
  for (const dialog of [deploySource, maintainSource]) {
    assert.match(dialog, /branchDirtyRef\.current = true;\s+setBranchMode\('manual'\);\s+set(?:Selected)?Branch\(value\)/);
    assert.match(dialog, /branchDirtyRef\.current \? current : 'select'/);
  }

  const detailSource = readFileSync(
    new URL('../src/pages/instances/detail/InstanceDetailPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(detailSource, /Steam 分支/);
  assert.match(detailSource, /steamBranchDisplayLabel\(instance\.steamBranch\)/);
});

test('面板级清单状态：来源、摘要缩写与在线更新前置', () => {
  assert.equal(catalogShaOf(undefined), '');
  assert.equal(catalogShaOf({ catalogSha256: '  abc  ' }), 'abc');
  assert.equal(catalogShaOf({}), '');

  assert.equal(steamCatalogSourceText('builtin'), '内置清单');
  assert.equal(steamCatalogSourceText('local'), '本地清单');
  assert.equal(steamCatalogSourceText('  '), '未返回来源');
  // 未识别来源原样展示，不猜语义
  assert.equal(steamCatalogSourceText('mirror'), 'mirror');

  assert.equal(shortShaText(''), '未返回摘要');
  assert.equal(shortShaText('   '), '未返回摘要');
  assert.equal(shortShaText('abc'), 'abc');
  assert.equal(shortShaText('0123456789abcdef0123'), '0123456789ab…');

  // 未读取状态时不能提交：必须先读到摘要
  assert.match(steamCatalogUpdateBlockReason(undefined) ?? '', /尚未读取清单状态/);
  assert.equal(steamCatalogUpdateBlockReason({ onlineAllowed: true }), undefined);
  assert.match(
    steamCatalogUpdateBlockReason({ onlineAllowed: false, onlineBlockedReason: '当前为离线模式' }) ?? '',
    /当前为离线模式/,
  );
  assert.match(steamCatalogUpdateBlockReason({ onlineAllowed: false }) ?? '', /不允许在线更新/);
  // 两个 409 语义分开：更新接口的争用是 409，部署草稿的清单过期是 412
  assert.equal(isCatalogConflictStatus(409), true);
  assert.equal(isCatalogConflictStatus(412), false);
  assert.equal(isCatalogMismatchStatus(412), true);
  assert.equal(isCatalogMismatchStatus(409), false);
});

test('清单更新结果：摘要不变但有修复写入时不能宣称没有写入', () => {
  const previous = { sha256: 'sha-a', source: 'builtin' };
  // 摘要变化：确实替换了清单
  assert.equal(steamCatalogUpdateOutcome(previous, { sha256: 'sha-b', source: 'local' }), 'updated');
  // 摘要、来源都没变且没有提示：官方内容与本地一致，没有写入
  assert.equal(steamCatalogUpdateOutcome(previous, { sha256: 'sha-a', source: 'builtin' }), 'latest');
  // 摘要相同但来源从 builtin 变 local：确实写入了一份有效本地清单
  assert.equal(steamCatalogUpdateOutcome(previous, { sha256: 'sha-a', source: 'local' }), 'repaired');
  // 摘要相同但服务端给出 warning（旧预设迁移失败后的修复写入）：同样不是「没有写入」
  assert.equal(
    steamCatalogUpdateOutcome(previous, { sha256: 'sha-a', source: 'builtin', warning: '旧预设迁移失败' }),
    'repaired',
  );
  // 之前没有摘要（理论上不提交）：任何结果都按已更新处理
  assert.equal(steamCatalogUpdateOutcome({ sha256: '', source: 'builtin' }, { sha256: 'sha-a', source: 'local' }), 'updated');

  // 读回状态是否值得刷新节点清单：只有真的变了才刷新
  assert.equal(steamCatalogShaChanged('sha-a', 'sha-b'), true);
  assert.equal(steamCatalogShaChanged('sha-a', 'sha-a'), false);
  assert.equal(steamCatalogShaChanged('', 'sha-a'), true);
  assert.equal(steamCatalogShaChanged('sha-a', ''), false);
});

test('部署草稿绑定清单摘要：随请求回送、旧摘要可判定过期', () => {
  const draft = {
    requestId: 'req-sha',
    nodeId: 'node-1',
    game: GAME,
    name: 'Terraria',
    directory: '/srv/terraria',
    basePath: '/srv',
    loginMode: 'anonymous',
    accountId: '',
    startCommand: 'bash start-server.sh',
    nodeOs: 'linux',
  };

  // 旧后端不返回摘要时不提交该字段，行为与此前一致
  const withoutSha = buildDeploymentInput({ ...draft, catalogSha256: '' });
  assert.equal(withoutSha.error, undefined);
  assert.equal('catalogSha256' in (withoutSha.payload ?? {}), false);

  const withSha = buildDeploymentInput({ ...draft, catalogSha256: '  sha-a  ' });
  assert.equal(withSha.error, undefined);
  assert.equal(withSha.payload?.catalogSha256, 'sha-a');
  // 摘要参与请求指纹：换清单后同一 requestId 不能复用，必须重新确认草稿
  assert.notEqual(deploymentFingerprint(withSha.payload), deploymentFingerprint(withoutSha.payload));
  const otherSha = buildDeploymentInput({ ...draft, catalogSha256: 'sha-b' });
  assert.notEqual(deploymentFingerprint(withSha.payload), deploymentFingerprint(otherSha.payload));

  // 草稿摘要与当前读取结果不同即视为过期提示（不改写草稿，是否接受仍由后端判定）
  assert.equal(deploymentCatalogStale('sha-a', 'sha-b'), true);
  assert.equal(deploymentCatalogStale('sha-a', 'sha-a'), false);
  assert.equal(deploymentCatalogStale('', 'sha-b'), false);
  assert.equal(deploymentCatalogStale('sha-a', ''), false);
});

test('实例维护分支查询优先使用已登记真实 AppID', () => {
  // 有真实 AppID：只传 appId，不带 marketGameId，避免清单变化后按旧映射查错游戏
  assert.deepEqual(instanceBranchQuery({ steamAppId: ' 105600 ', marketGameId: 'steam:terraria' }), {
    appId: '105600',
  });
  // 旧后端没有该字段：沿用原已登记的市场键
  assert.deepEqual(instanceBranchQuery({ marketGameId: 'steam:terraria' }), {
    marketGameId: 'steam:terraria',
  });
  assert.deepEqual(instanceBranchQuery({ steamAppId: '', marketGameId: ' steam:terraria ' }), {
    marketGameId: 'steam:terraria',
  });
  assert.equal(instanceBranchQuery({}), undefined);
  assert.equal(instanceBranchQuery({ steamAppId: '  ', marketGameId: '  ' }), undefined);
});

test('清单面板与部署弹窗按新契约接线，不改写已打开草稿', () => {
  const panel = readFileSync(
    new URL('../src/pages/deployments/SteamCatalogPanel.tsx', import.meta.url),
    'utf8',
  );
  // 只经面板接口读取与更新：不选节点、不轮询
  assert.match(panel, /gameDeploymentsApi\.catalogStatus\(\)/);
  assert.match(panel, /gameDeploymentsApi\.updateCatalog\(\{ expectedSha256: expected \}\)/);
  assert.doesNotMatch(panel, /setInterval/);
  // 一次只允许一项提交：更新中冻结按钮
  assert.match(panel, /if \(updating \|\| statusLoading\) \{\s+return;/);
  // 读取失败后不再用缓存摘要提交
  assert.match(panel, /const statusUnreadable = statusError !== undefined;/);
  assert.match(panel, /!statusUnreadable &&/);
  // 409 / 结果不明：读回状态，按摘要变化刷新当前节点清单，重发需手动操作
  assert.match(panel, /isCatalogConflictStatus\(apiStatus\)/);
  assert.match(panel, /syncNodeCatalog\(expected, next\)/);
  assert.doesNotMatch(panel, /updateCatalog\([^)]*\)[\s\S]{0,200}catch[\s\S]{0,400}updateCatalog\(/);

  const dialog = readFileSync(
    new URL('../src/pages/deployments/DeployGameDialog.tsx', import.meta.url),
    'utf8',
  );
  // 草稿按打开时读到的摘要提交；不留后台刷新改写草稿的依赖
  assert.match(dialog, /openCatalogShaRef\.current = catalogShaOf\(catalog\);/);
  assert.match(dialog, /catalogSha256: openCatalogShaRef\.current,/);
  assert.match(dialog, /if \(catalogStale\) \{\s+setError\(/);
  // 只有 412 视为清单过期；原有 409 仍按后端原因走通用失败提示
  assert.match(dialog, /isCatalogMismatchStatus\(status\)/);
  assert.doesNotMatch(dialog, /isCatalogConflictStatus/);
  assert.match(dialog, /setError\(`提交部署失败：\$\{messageOf\(submitError\)\}`\)/);
  assert.match(dialog, /catalogStale \|\|/);
  assert.doesNotMatch(dialog, /setStartCommand\(catalogShaOf/);

  const page = readFileSync(
    new URL('../src/pages/deployments/GameDeployPage.tsx', import.meta.url),
    'utf8',
  );
  // 面板级清单不依赖节点可用：不放在节点就绪分支里
  assert.match(page, /<SteamCatalogPanel onCatalogChanged=\{nodeData\.reloadCatalog\} \/>/);

  // 异步完成通知必须调用最新渲染的回调，不能沿用开始提交时的旧闭包
  assert.match(panel, /onCatalogChangedRef\.current = onCatalogChanged;/);
  assert.match(panel, /onCatalogChangedRef\.current\(\);/);
  assert.doesNotMatch(panel, /syncNodeCatalog\(before: string, next: SteamCatalogStatus \| undefined\) \{\s+if \(next !== undefined && steamCatalogShaChanged\(before, next\.sha256\)\) \{\s+onCatalogChanged\(\);/);
});

test('刷新入口读最新节点：更新完成后切节点不会去读旧节点或打断新预检', () => {
  const source = readFileSync(
    new URL('../src/pages/deployments/useNodeDeployData.ts', import.meta.url),
    'utf8',
  );
  // 刷新回调不再把 nodeId/steamEnabled 放进闭包依赖，而是每次读最新渲染值
  assert.match(source, /const nodeIdRef = useRef\(nodeId\);\s+nodeIdRef\.current = nodeId;/);
  assert.match(source, /const steamEnabledRef = useRef\(steamEnabled\);\s+steamEnabledRef\.current = steamEnabled;/);
  const reloadCatalog = source.match(
    /const reloadCatalog = useCallback\(\(\) => \{[\s\S]*?\}, \[([^\]]*)\]\);/,
  );
  assert.ok(reloadCatalog !== null, '应存在只刷新清单的 reloadCatalog');
  assert.doesNotMatch(reloadCatalog[1], /nodeId/);
  assert.doesNotMatch(reloadCatalog[1], /steamEnabled/);
  assert.match(reloadCatalog[0], /nodeIdRef\.current/);
  // 清单更新回调在无目标或非 Steam 语境下直接返回，不发起任何读取
  assert.match(reloadCatalog[0], /if \(target === ''\) \{\s+return;/);
  assert.match(reloadCatalog[0], /if \(!steamEnabledRef\.current\) \{\s+return;/);

  const fullReload = source.match(
    /const reloadAll = useCallback\(\(\) => \{[\s\S]*?\}, \[([^\]]*)\]\);/,
  );
  assert.ok(fullReload !== null, '应存在 reloadAll');
  assert.doesNotMatch(fullReload[1], /nodeId/);
  assert.match(fullReload[0], /nodeIdRef\.current/);
});

test('真实契约：面板级清单状态/更新端点与摘要字段和 api/openapi.json 一致', () => {
  const openapi = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const statusOp = openapi.paths['/api/v1/game-deployments/steam/catalog/status']?.get;
  assert.ok(statusOp !== undefined, '缺少 GET /api/v1/game-deployments/steam/catalog/status');
  assert.equal(statusOp.operationId, 'getSteamDeploymentCatalogStatus');
  assert.equal(
    statusOp.responses['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SteamDeploymentCatalogStatus',
  );

  const updateOp = openapi.paths['/api/v1/game-deployments/steam/catalog/update']?.post;
  assert.ok(updateOp !== undefined, '缺少 POST /api/v1/game-deployments/steam/catalog/update');
  assert.equal(updateOp.operationId, 'updateSteamDeploymentCatalog');
  const body = updateOp.requestBody?.content?.['application/json']?.schema;
  assert.deepEqual(body?.required, ['expectedSha256']);
  assert.equal(body?.properties?.expectedSha256?.type, 'string');
  // 清单已变化或并发更新返回 409：页面需重新读状态，重发需手动操作
  assert.ok(updateOp.responses['409'] !== undefined, '更新接口应声明 409');
  assert.equal(
    updateOp.responses['200']?.content?.['application/json']?.schema?.$ref,
    '#/components/schemas/SteamDeploymentCatalogStatus',
  );

  const statusSchema = openapi.components.schemas.SteamDeploymentCatalogStatus;
  assert.deepEqual(statusSchema.required, ['sha256', 'gameCount', 'source', 'onlineAllowed']);
  for (const field of ['onlineBlockedReason', 'warning']) {
    assert.equal(statusSchema.properties[field]?.type, 'string', `缺少 ${field}`);
  }
  assert.deepEqual(statusSchema.properties.source.enum, ['builtin', 'local']);

  // 节点预检带回本次清单摘要；新部署可选回送同一摘要
  assert.equal(openapi.components.schemas.SteamDeploymentCatalog.properties.catalogSha256?.type, 'string');
  assert.equal(openapi.components.schemas.SteamDeploymentInput.properties.catalogSha256?.type, 'string');
  assert.ok(
    !openapi.components.schemas.SteamDeploymentInput.required.includes('catalogSha256'),
    'catalogSha256 必须是可选字段，兼容旧客户端',
  );
  // 实例详情暴露已登记的真实 Steam AppID，供维护时按原 AppID 查询分支
  assert.equal(openapi.components.schemas.InstanceView.properties.steamAppId?.type, 'string');

  // 部署提交：412 专用于清单摘要过期，原 409（原请求/目录冲突、节点模式变化）保持独立
  const deployPost = openapi.paths['/api/v1/game-deployments']?.post;
  assert.ok(deployPost !== undefined, '缺少 POST /api/v1/game-deployments');
  assert.match(String(deployPost.responses['412']?.description ?? ''), /清单摘要已变化/);
  assert.match(String(deployPost.responses['409']?.description ?? ''), /冲突|模式/);
  assert.equal(isCatalogMismatchStatus(412), true);
});

test('操作连接提示仅在途生效并优先覆盖最后已知百分比，终态与待核查不沿用', () => {
  const base = {
    operationId: 'op-node-loss',
    nodeId: 'node-a',
    phase: 'running',
    action: 'install',
  };
  assert.equal(isOperationNodeUnresponsive(undefined), false);
  assert.equal(isOperationNodeUnresponsive(base), false);
  for (const value of ['true', 1, {}, null]) {
    assert.equal(isOperationNodeUnresponsive({ ...base, nodeUnresponsive: value }), false);
  }
  for (const phase of ['pending', 'running', 'savingInstance']) {
    assert.equal(
      isOperationNodeUnresponsive({ ...base, phase, nodeUnresponsive: true }),
      true,
      `${phase} 在途且实测无响应时应显示提示`,
    );
  }
  for (const phase of ['succeeded', 'failed', 'cancelled', 'needsReview']) {
    assert.equal(
      isOperationNodeUnresponsive({ ...base, phase, nodeUnresponsive: true }),
      false,
      `${phase} 不得沿用掉线提示`,
    );
  }

  // 最后已知 25% 不再作为当前进度：无响应时给不确定进度，恢复后才回到百分比
  assert.equal(operationProgressIndeterminate({ ...base, nodeUnresponsive: true }, 25), true);
  assert.equal(operationProgressIndeterminate(base, 25), false);
  assert.equal(operationProgressIndeterminate(base, undefined), true);
  assert.equal(operationProgressIndeterminate({ ...base, nodeUnresponsive: true }, undefined), true);
  for (const phase of ['succeeded', 'failed', 'cancelled', 'needsReview']) {
    assert.equal(
      operationProgressIndeterminate({ ...base, phase, nodeUnresponsive: true }, 25),
      false,
      `${phase} 即使残留旧百分比或提示也不能显示为进行中`,
    );
    assert.equal(
      operationProgressIndeterminate({ ...base, phase, nodeUnresponsive: true }, undefined),
      false,
    );
  }
});

test('部署卡与实例维护弹窗接线节点无响应，保留原编号、阶段说明与既有轮询重试', () => {
  const card = readFileSync(
    new URL('../src/pages/deployments/OperationCard.tsx', import.meta.url),
    'utf8',
  );
  const maintain = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/GameDeploymentDialog.tsx', import.meta.url),
    'utf8',
  );
  const hook = readFileSync(
    new URL('../src/pages/deployments/useSteamOperation.ts', import.meta.url),
    'utf8',
  );
  const api = readFileSync(
    new URL('../src/api/gameDeployments.ts', import.meta.url),
    'utf8',
  );

  assert.ok((api.match(/nodeUnresponsive\?: boolean;/g) ?? []).length >= 2);
  assert.match(
    card,
    /const nodeUnresponsive = isOperationNodeUnresponsive\(operation\);[\s\S]*?const progressIndeterminate = operationProgressIndeterminate\(operation, percent\);/,
  );
  assert.match(
    card,
    /\{progressIndeterminate \? \([\s\S]*?<Progress\s+indeterminate[\s\S]*?\) : percent === undefined \?/,
  );
  assert.match(
    card,
    /\{nodeUnresponsive \? \([\s\S]*?NODE_UNRESPONSIVE_TEXT[\s\S]*?progressCopy === ''/,
  );
  assert.match(
    card,
    /: nodeUnresponsive\s*\?\s*`最后已知：\$\{progressCopy\}`\s*:\s*progressCopy\}/,
  );
  assert.match(card, /operation\.operationId/);
  assert.match(card, /tracker\.readError === undefined/);

  assert.match(
    maintain,
    /const nodeUnresponsive = isOperationNodeUnresponsive\(operation \?\? undefined\);[\s\S]*?const progressIndeterminate = operationProgressIndeterminate\(operation \?\? undefined, percent\);/,
  );
  assert.match(
    maintain,
    /\{progressIndeterminate \? \([\s\S]*?<Progress\s+indeterminate[\s\S]*?\) : percent === undefined \? null :/,
  );
  assert.match(
    maintain,
    /\{nodeUnresponsive \? \([\s\S]*?NODE_UNRESPONSIVE_TEXT[\s\S]*?progressCopy === ''/,
  );
  assert.match(
    maintain,
    /: nodeUnresponsive\s*\?\s*`最后已知：\$\{progressCopy\}`\s*:\s*progressCopy\}/,
  );
  assert.match(maintain, /operation\.operationId/);
  assert.match(maintain, /setPollError\(messageOf\(error\)\);\s+timer = window\.setTimeout\(tick, 4_000\);/);
  assert.match(
    hook,
    /const retryMs = pollRetryDelayMs\(stopPolling\);[\s\S]*?timer = window\.setTimeout\(tick, retryMs\);/,
  );
});

test('实例维护弹窗接线删除 Steam 游戏文件清单：默认未选、动作与新请求重置、实例节点预检与未知回执锁定', () => {
  const maintain = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/GameDeploymentDialog.tsx', import.meta.url),
    'utf8',
  );

  // 默认不勾选；只在更新/校验显示单一复选框，并说明只移出旧清单、保留备份且不删除游戏数据
  assert.match(maintain, /const \[deleteAppManifest, setDeleteAppManifest\] = useState\(false\);/);
  assert.match(
    maintain,
    /if \(!submitting && !deleteManifestLookupOnly && !manifestSupported\) \{\s*setDeleteAppManifest\(false\);/,
  );
  assert.match(
    maintain,
    /\{deleteAppManifestActionSupported\(action\) \? \(\s*<div className=\{styles\.field\}>\s*<Checkbox[\s\S]*?删除 Steam 游戏文件清单[\s\S]*?<\/Checkbox>[\s\S]*?<\/div>\s*\) : null\}/,
  );
  assert.equal((maintain.match(/删除 Steam 游戏文件清单\s*<\/Checkbox>/g) ?? []).length, 1);
  assert.match(maintain, /aria-describedby="steam-maintenance-delete-manifest-hint"/);
  assert.match(
    maintain,
    /只移出当前游戏的旧 Steam 安装清单，并在原目录保留备份；不会删除游戏文件、存档或配置。Steam 可能因此重新校验或下载较多文件。/,
  );
  assert.match(maintain, /当前节点不支持此选项，请升级节点后重试；不勾选仍可正常更新或校验。/);
  assert.match(maintain, /未能确认当前节点是否支持此选项/);
  // 旧节点只禁用该复选框；提交按钮仍只受原有阻塞项、分支校验与在途状态约束
  assert.match(maintain, /disabled=\{formLocked \|\| !manifestSupported\}/);
  assert.match(
    maintain,
    /const primaryActionDisabled = deleteManifestLookupOnly\s*\?\s*submitting\s*:\s*busy \|\| blockers\.length > 0 \|\| branchIssue !== undefined;/,
  );

  // 同一实例绑定预检请求复用；能力状态绑定实例/节点/运行方式，迟到的其它节点回执不生效
  assert.equal((maintain.match(/gameDeploymentsApi\s*\.\s*catalog\(/g) ?? []).length, 1);
  assert.match(
    maintain,
    /gameDeploymentsApi\s*\.catalog\(instance\.nodeId, branchRuntime === undefined \? \{\} : \{ runtime: branchRuntime \}\)/,
  );
  assert.match(
    maintain,
    /const deleteAppManifestScope = `\$\{instance\.id\}\\n\$\{instance\.nodeId\}\\n\$\{branchRuntime \?\? ''\}`;/,
  );
  assert.match(
    maintain,
    /const scope = `\$\{instance\.id\}\\n\$\{instance\.nodeId\}\\n\$\{branchRuntime \?\? ''\}`;/,
  );
  assert.match(maintain, /if \(cancelled\) \{\s*return;\s*\}/);
  assert.match(maintain, /if \(catalog\.nodeId !== instance\.nodeId\) \{[\s\S]*?status: 'error'/);
  assert.match(maintain, /deleteAppManifestCapability\?\.scope === deleteAppManifestScope/);
  assert.match(maintain, /catalogSupportsDeleteAppManifest\(catalog\) \? 'supported' : 'unsupported'/);
  // 切换操作、切实例/新请求、终态失败后重新选择均清掉勾选
  assert.match(maintain, /setAction\(value\);\s*setConfirmed\(false\);\s*setDeleteAppManifest\(false\);/);
  assert.match(maintain, /setDeleteAppManifest\(false\);\s*setDeleteAppManifestCapability\(null\);\s*setOperation\(null\);/);
  assert.match(
    maintain,
    /requestRef\.current = null;\s*frozenSubmissionRef\.current = null;\s*setDeleteAppManifest\(false\);\s*setOperation\(null\);/,
  );
  assert.match(
    maintain,
    /else \{\s*const confirmError = maintenanceConfirmError\(action, confirmed\);[\s\S]*?const draft = buildMaintenanceInput\(\{[\s\S]*?deleteAppManifest,\s*supportsDeleteAppManifest: manifestSupported,\s*\}\);[\s\S]*?const fingerprint = maintenanceFingerprint\(draft\);/,
  );

  // 未知回执锁定表单与原载荷；普通维护保留人工同号原载荷重试，不在 uncertain 分支换新请求
  assert.match(maintain, /const formLocked = submitting \|\| uncertain;/);
  assert.ok((maintain.match(/disabled=\{formLocked(?:\s*\|\|[^}]*)?\}/g) ?? []).length >= 8);
  assert.match(
    maintain,
    /if \(uncertain\) \{[\s\S]*?const frozen = frozenSubmissionRef\.current;[\s\S]*?payload = frozen\.payload;\s*\} else \{/,
  );
  assert.match(
    maintain,
    /frozenSubmissionRef\.current = \{ instanceId: instance\.id, nodeId: instance\.nodeId, payload \};\s*setUncertain\(true\);/,
  );
  assert.match(maintain, /if \(uncertain\) \{[\s\S]*?payload = frozen\.payload;\s*\} else \{[\s\S]*?createRequestId\(\)/);
  assert.match(maintain, /已锁定并继续沿用。请刷新实例详情与「异步任务」核对实际状态，再决定是否用同一请求号重试。/);

  // checked 隔离绑定原提交所属实例/节点；切换节点后不继承旧勾选，也不把旧回执显示为新节点请求
  assert.match(
    maintain,
    /const deleteManifestLookupOnly =\s*uncertain &&\s*frozenSubmission !== null &&\s*frozenSubmission\.instanceId === instance\.id &&\s*frozenSubmission\.nodeId === instance\.nodeId &&\s*frozenSubmission\.payload\.deleteAppManifest === true;/,
  );
  assert.match(
    maintain,
    /const deleteAppManifestChecked = deleteAppManifest && \(manifestSupported \|\| deleteManifestLookupOnly\);/,
  );
  assert.match(maintain, /const targetKey = `\$\{instance\.id\}\\n\$\{instance\.nodeId\}`;/);
  assert.match(maintain, /if \(targetRef\.current === targetKey\)/);
  assert.match(maintain, /targetRef\.current = targetKey;/);
});

test('删除 Steam 游戏文件清单未知回执只读核对原操作：不 POST、不换号，404/失败保持待核查', () => {
  const maintain = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/GameDeploymentDialog.tsx', import.meta.url),
    'utf8',
  );
  const lookupStart = maintain.indexOf('const lookupOriginalOperation = async () => {');
  const submitStart = maintain.indexOf('const submit = async () => {', lookupStart);
  assert.ok(lookupStart > 0 && submitStart > lookupStart);
  const lookupBody = maintain.slice(lookupStart, submitStart);

  // 核对动作只调用按原 requestId 的 GET；不调用提交接口、不生成新请求号、不改请求引用
  assert.match(lookupBody, /gameDeploymentsApi\.operation\(requestId\)/);
  assert.doesNotMatch(lookupBody, /gameDeploymentsApi\.instanceAction|createRequestId|requestRef\.current\s*=|method:\s*'POST'/);
  // 只读回执必须命中同一操作编号、同一节点；允许后端将切换分支的 update 自动升级为 validate
  assert.match(lookupBody, /next\.operationId !== requestId/);
  assert.match(lookupBody, /next\.action === frozen\.payload\.action \|\|\s*\(frozen\.payload\.action === 'update' && next\.action === 'validate'\)/);
  assert.match(lookupBody, /next\.nodeId !== instance\.nodeId/);
  assert.match(lookupBody, /setOperation\(next\)/);
  assert.match(lookupBody, /setUncertain\(false\)/);

  // catch 只记录失败并保留 uncertain/原载荷/原请求号；404 明确指出可能尚未入库
  const catchStart = lookupBody.indexOf('} catch (error: unknown) {');
  const finallyStart = lookupBody.indexOf('} finally {', catchStart);
  assert.ok(catchStart > 0 && finallyStart > catchStart);
  const catchBody = lookupBody.slice(catchStart, finallyStart);
  assert.match(catchBody, /error instanceof ApiError && error\.status === 404/);
  assert.match(catchBody, /尚未查到原请求的回执/);
  assert.match(catchBody, /setFailure\(/);
  assert.doesNotMatch(
    catchBody,
    /setUncertain|setOperation|setFailure\(null\)|instanceAction|createRequestId|requestRef\.current\s*=|frozenSubmissionRef\.current\s*=/,
  );

  // 行动按钮在删除清单未知回执时只读核对；submit 入口本身也拒绝再次 POST 该路径
  assert.match(maintain, /disabled=\{primaryActionDisabled\}/);
  assert.match(
    maintain,
    /onClick=\{\(\) => void \(deleteManifestLookupOnly \? lookupOriginalOperation\(\) : submit\(\)\)\}/,
  );
  assert.match(maintain, /\{deleteManifestLookupOnly \? '核对原操作' : meta\.label\}/);
  const submitBody = maintain.slice(submitStart, maintain.indexOf('const busy =', submitStart));
  assert.match(submitBody, /if \(deleteManifestLookupOnly\) \{\s*return;\s*\}[\s\S]*?if \(uncertain\)/);
  // 待核查提示明确不会重新提交，404/失败时保留请求号
  assert.match(maintain, /删除 Steam 游戏文件清单不会自动重试或重新提交/);
  assert.match(maintain, /未查到回执时仍保持待核查，不会换号重发/);
  assert.match(maintain, /未重新提交，请求号 \$\{requestId\} 保持不变/);
});
