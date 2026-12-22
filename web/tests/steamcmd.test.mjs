/**
 * SteamCMD 节点插件配置与部署预检的纯逻辑/接线回归。
 * 不连接节点、不访问宿主路径、不启动浏览器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STEAMCMD_DIRECTORY_KEY,
  STEAM_SELF_UPDATE_KEY,
  STEAM_SELF_UPDATE_UNSUPPORTED,
  composeSteamConfigText,
  isSteamDeploymentPlugin,
  steamConfigDraftFrom,
  steamSelfUpdateSupport,
  steamSelfUpdateView,
  steamcmdDirectoryView,
  storedSteamSelfUpdate,
  validateSteamcmdDirectory,
} from '../src/lib/steamcmd.ts';
import { steamcmdMissingOf } from '../src/pages/deployments/model.ts';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('SteamCMD 路径只拦截非 Windows 绝对路径、无效 UNC 和控制字符', () => {
  for (const value of [
    '',
    '   ',
    'D:\\',
    'D:/',
    'D:\\SteamCMD',
    'D:/SteamCMD',
    'D:\\GSM\\..\\SteamCMD',
    `D:\\${'a'.repeat(600)}`,
    '\\\\fileserver\\tools\\SteamCMD',
    '//fileserver/tools/SteamCMD',
    '\\\\?\\C:\\SteamCMD',
    '\\\\?\\C:\\',
    '//?/C:/SteamCMD',
    '\\\\?\\UNC\\server\\share\\SteamCMD',
  ]) {
    assert.equal(validateSteamcmdDirectory(value), undefined, value);
  }

  for (const value of ['SteamCMD', '/opt/steamcmd', 'C:', 'C:SteamCMD']) {
    assert.match(validateSteamcmdDirectory(value), /Windows 绝对路径|UNC/, value);
  }
  for (const value of [
    '\\\\server',
    '//server/',
    '\\\\server\\\\share',
    '\\\\?\\',
    '\\\\?\\UNC\\server',
    '\\\\.\\pipe\\SteamCMD',
  ]) {
    assert.match(validateSteamcmdDirectory(value), /主机名和共享名|完整的 Windows 扩展/, value);
  }
  assert.match(validateSteamcmdDirectory('D:\\Steam\u0000CMD'), /控制字符/);
  assert.match(validateSteamcmdDirectory('D:\\Steam\nCMD'), /控制字符/);
  assert.match(validateSteamcmdDirectory('\\\\server\\sha\u007fre'), /控制字符/);
  // Linux 只接受 POSIX 绝对路径；Windows 盘符或相对路径不作为 Linux 路径提交
  assert.equal(validateSteamcmdDirectory('/opt/steamcmd', 'linux'), undefined);
  assert.equal(validateSteamcmdDirectory('/', 'linux'), undefined);
  assert.equal(validateSteamcmdDirectory('', 'linux'), undefined);
  assert.match(validateSteamcmdDirectory('D:\\SteamCMD', 'linux') ?? '', /Linux 绝对路径/);
  assert.match(validateSteamcmdDirectory('opt/steamcmd', 'linux') ?? '', /Linux 绝对路径/);
  assert.match(validateSteamcmdDirectory('/opt/steam\0cmd', 'linux') ?? '', /控制字符/);
});

test('默认开启且不把缺省键写成 true；显式 false 保留，未知大整数原文不动', () => {
  const fields = [
    { key: 'futureNumber', jsonValue: '9007199254740993' },
    { key: 'nested', jsonValue: '{ "flag": true }' },
    { key: STEAM_SELF_UPDATE_KEY, jsonValue: 'false' },
  ];
  const initial = steamConfigDraftFrom(fields);
  assert.deepEqual(initial, {
    directory: '',
    directoryTouched: false,
    disableSelfUpdate: false,
    disableTouched: false,
  });
  const untouched = composeSteamConfigText(fields, initial);
  assert.equal(untouched.ok, true);
  assert.match(untouched.text, /"futureNumber": 9007199254740993/);
  assert.match(untouched.text, /"nested": \{ "flag": true \}/);
  assert.match(untouched.text, /"disableSteamcmdSelfUpdate": false/);

  const enabled = composeSteamConfigText(fields, {
    ...initial,
    disableSelfUpdate: true,
    disableTouched: true,
  });
  assert.equal(enabled.ok, true);
  assert.match(enabled.text, /"disableSteamcmdSelfUpdate": true/);

  const defaults = composeSteamConfigText([], steamConfigDraftFrom([]));
  assert.equal(defaults.ok, true);
  assert.equal(defaults.text, '{\n}');
  const toggledBackToDefault = composeSteamConfigText([], {
    directory: '',
    directoryTouched: false,
    disableSelfUpdate: true,
    disableTouched: true,
  });
  assert.equal(toggledBackToDefault.ok, true);
  assert.doesNotMatch(toggledBackToDefault.text, /disableSteamcmdSelfUpdate/);
});

test('目录缺键与明确空串区分：缺键不迁移旧值，采用/清空只在明确操作后写入', () => {
  const fields = [{ key: 'keep', jsonValue: '{"a":1}' }];
  const initial = steamConfigDraftFrom(fields);

  const unrelated = composeSteamConfigText(fields, {
    ...initial,
    disableSelfUpdate: false,
    disableTouched: true,
  });
  assert.equal(unrelated.ok, true);
  assert.doesNotMatch(unrelated.text, /steamcmdDirectory/);
  assert.match(unrelated.text, /"disableSteamcmdSelfUpdate": false/);

  const adopted = composeSteamConfigText(fields, {
    ...initial,
    directory: '  \\\\fileserver\\tools\\SteamCMD  ',
    directoryTouched: true,
  });
  assert.equal(adopted.ok, true);
  assert.match(adopted.text, /"steamcmdDirectory": "\\\\\\\\fileserver\\\\tools\\\\SteamCMD"/);
  assert.doesNotMatch(adopted.text, /disableSteamcmdSelfUpdate/);

  const clearing = composeSteamConfigText(fields, {
    ...initial,
    directory: '',
    directoryTouched: true,
  });
  assert.equal(clearing.ok, true);
  assert.match(clearing.text, /"steamcmdDirectory": ""/);

  const explicitEmpty = [
    { key: STEAMCMD_DIRECTORY_KEY, jsonValue: '""' },
    { key: STEAM_SELF_UPDATE_KEY, jsonValue: 'true' },
  ];
  const explicitDraft = steamConfigDraftFrom(explicitEmpty);
  assert.equal(explicitDraft.directory, '');
  const disabled = composeSteamConfigText(explicitEmpty, {
    ...explicitDraft,
    disableSelfUpdate: false,
    disableTouched: true,
  });
  assert.equal(disabled.ok, true);
  assert.match(disabled.text, /"steamcmdDirectory": ""/);
  assert.match(disabled.text, /"disableSteamcmdSelfUpdate": false/);
});

test('语义校验拒绝错误类型和错误路径，不覆盖未知字段也不丢高精度值', () => {
  const numericDirectory = [{ key: STEAMCMD_DIRECTORY_KEY, jsonValue: '7' }];
  const badDir = composeSteamConfigText(numericDirectory, steamConfigDraftFrom(numericDirectory));
  assert.equal(badDir.ok, false);
  assert.match(badDir.errors.steamcmdDirectory, /JSON 字符串/);
  assert.equal(
    composeSteamConfigText(numericDirectory, {
      directory: 'D:\\SteamCMD',
      directoryTouched: true,
      disableSelfUpdate: true,
      disableTouched: false,
    }).ok,
    true,
  );

  const blankDirectory = [{ key: STEAMCMD_DIRECTORY_KEY, jsonValue: '"   "' }];
  const badBlank = composeSteamConfigText(blankDirectory, steamConfigDraftFrom(blankDirectory));
  assert.equal(badBlank.ok, false);
  assert.match(badBlank.errors.steamcmdDirectory, /只包含空白字符/);

  const nullToggle = [{ key: STEAM_SELF_UPDATE_KEY, jsonValue: 'null' }];
  const badToggle = composeSteamConfigText(nullToggle, steamConfigDraftFrom(nullToggle));
  assert.equal(badToggle.ok, false);
  assert.match(badToggle.errors.disableSteamcmdSelfUpdate, /true 或 false/);

  const relative = composeSteamConfigText([], {
    directory: 'SteamCMD',
    directoryTouched: true,
    disableSelfUpdate: true,
    disableTouched: false,
  });
  assert.equal(relative.ok, false);
  assert.match(relative.errors.steamcmdDirectory, /Windows 绝对路径/);
  const linuxRelative = composeSteamConfigText([], {
    directory: 'opt/steamcmd',
    directoryTouched: true,
    disableSelfUpdate: true,
    disableTouched: false,
  }, 'linux');
  assert.equal(linuxRelative.ok, false);
  assert.match(linuxRelative.errors.steamcmdDirectory, /Linux 绝对路径/);
  const linuxAbsolute = composeSteamConfigText([], {
    directory: '/opt/steamcmd',
    directoryTouched: true,
    disableSelfUpdate: true,
    disableTouched: false,
  }, 'linux');
  assert.equal(linuxAbsolute.ok, true);
  assert.match(linuxAbsolute.text, /"steamcmdDirectory": "\/opt\/steamcmd"/);

  const fields = [
    { key: 'steamcmdDirectory', jsonValue: '"D:\\\\SteamCMD"' },
    { key: 'disableSteamcmdSelfUpdate', jsonValue: 'true' },
    { key: 'future', jsonValue: '9007199254740993' },
  ];
  const changed = composeSteamConfigText(fields, {
    ...steamConfigDraftFrom(fields),
    directory: 'E:\\Steam Tools',
    directoryTouched: true,
    disableSelfUpdate: false,
    disableTouched: true,
  });
  assert.equal(changed.ok, true);
  assert.match(changed.text, /"future": 9007199254740993/);
  assert.match(changed.text, /"steamcmdDirectory": "E:\\\\Steam Tools"/);
  assert.match(changed.text, /"disableSteamcmdSelfUpdate": false/);
});

test('部署预检缺省是未知旧插件，不把缺键当关闭；明确空串不是回退旧值', () => {
  const catalog = (extra = {}) => ({
    nodeId: 'node-a',
    platform: 'windows',
    architecture: 'x86_64',
    basePath: '',
    ready: false,
    probeRequired: false,
    blockers: [],
    games: [],
    ...extra,
  });

  assert.equal(steamcmdDirectoryView(undefined).text, '未读取');
  assert.equal(steamcmdDirectoryView(catalog()).text, '预检未提供目录');
  assert.equal(steamcmdDirectoryView(catalog({ steamcmdDirectory: '' })).text, '未配置（已明确清空）');
  const pathView = steamcmdDirectoryView(catalog({ steamcmdDirectory: '  \\\\server\\share\\SteamCMD ' }));
  assert.equal(pathView.configured, true);
  assert.equal(pathView.path, '\\\\server\\share\\SteamCMD');

  assert.equal(steamSelfUpdateSupport(catalog()), 'unknown');
  assert.equal(steamSelfUpdateSupport(catalog({ disableSteamcmdSelfUpdate: false })), 'unknown');
  assert.equal(steamSelfUpdateSupport(catalog({ disableSteamcmdSelfUpdate: true })), 'supported');
  assert.equal(steamSelfUpdateView(catalog()).text, '未提供（旧插件或尚未核实）');
  assert.equal(steamSelfUpdateView(catalog({ disableSteamcmdSelfUpdate: false })).text, '配置为允许自身更新');
  assert.equal(steamSelfUpdateView(catalog({ disableSteamcmdSelfUpdate: true })).text, '配置为禁用自身更新');

  const unsupported = catalog({
    disableSteamcmdSelfUpdate: true,
    blockers: [{ code: STEAM_SELF_UPDATE_UNSUPPORTED, message: '请升级兼容组件' }],
  });
  assert.equal(steamSelfUpdateSupport(unsupported), 'unsupported');
  assert.equal(steamSelfUpdateView(unsupported).text, '配置已保存为禁用，但当前节点组合不支持');
  assert.equal(steamSelfUpdateView(unsupported).tone, 'amber');

  assert.equal(storedSteamSelfUpdate([]), undefined);
  assert.equal(storedSteamSelfUpdate([{ key: STEAM_SELF_UPDATE_KEY, jsonValue: 'false' }]), false);
  assert.equal(storedSteamSelfUpdate([{ key: STEAM_SELF_UPDATE_KEY, jsonValue: 'true' }]), true);
  assert.equal(storedSteamSelfUpdate([{ key: STEAM_SELF_UPDATE_KEY, jsonValue: '0' }]), undefined);
});

test('入口已从节点表单/详情/节点卡片移除；配置与部署仅走新接线', () => {
  assert.equal(isSteamDeploymentPlugin('steam.deployment'), true);
  assert.equal(isSteamDeploymentPlugin(' process.docker '), false);

  const nodeForm = source('../src/pages/nodes/NodeFormDialog.tsx');
  const nodeDetail = source('../src/pages/nodes/NodeDetail.tsx');
  const stepNode = source('../src/pages/deployments/DeployStepNode.tsx');
  const workspace = source('../src/pages/deployments/NodeWorkspace.tsx');
  const dialog = source('../src/pages/nodes/PluginConfigDialog.tsx');
  const pluginSection = source('../src/pages/nodes/PluginSection.tsx');
  const apiNodes = source('../src/api/nodes.ts');

  assert.doesNotMatch(nodeForm, /steamcmdDirectory|SteamCMD 安装目录/);
  assert.doesNotMatch(nodeDetail, /steamcmdDirectory|SteamCMD 目录/);
  assert.doesNotMatch(stepNode, /steamcmdDirectory|showSteamcmd|SteamCMD：/);
  assert.doesNotMatch(workspace, /node\.steamcmdDirectory|未配置（请前往节点管理填写）/);
  assert.match(workspace, /steamcmdDirectoryView\(catalog\)/);
  assert.match(workspace, /steamSelfUpdateView\(catalog\)/);
  assert.match(workspace, /SteamCMD 自身更新/);

  assert.match(dialog, /steamSelfUpdateSupport\(/);
  assert.match(dialog, /采用原节点目录/);
  assert.match(dialog, /明确清空目录/);
  assert.match(dialog, /aria-labelledby="node-steam-self-update-label"/);
  assert.match(dialog, /const selfUpdateEditable = steamDraft !== null;/);
  assert.match(dialog, /\{selfUpdateEditable \? \(/);
  assert.doesNotMatch(dialog, /steamSettingsReadOnly|linuxSupport === 'supported'/);
  assert.match(dialog, /disabled=\{reloading\}/);
  assert.match(dialog, /可关闭并保存以使用兼容路径/);
  assert.match(dialog, /const savedSelfUpdate = storedSteamSelfUpdate\(fields\);/);
  assert.match(dialog, /保存为 false 表示管理员选择允许自身更新/);
  assert.doesNotMatch(dialog, /savedSelfUpdate === true && steamDraft\.disableSelfUpdate/);
  assert.match(dialog, /expectedRevision: config\.revision/);
  assert.match(dialog, /读取节点当前配置（丢弃本次输入）/);
  assert.match(dialog, /const steamOs: 'windows' \| 'linux' \| undefined =/);
  assert.match(dialog, /\{steamOs !== undefined \? \(/);
  assert.match(dialog, /Linux 节点宿主绝对目录（如 \/opt\/steamcmd），目录内应包含 steamcmd\.sh 与 linux32\/steamcmd/);
  assert.match(dialog, /通过环境管理受管安装时无需再手工填写相同路径/);
  assert.match(dialog, /composeSteamConfigText\(fields, steamDraft, steamOs \?\? 'windows'\)/);
  assert.match(pluginSection, /nodeOs=\{node\.os\}/);
  assert.match(pluginSection, /legacySteamcmdDirectory=\{node\.steamcmdDirectory \?\? ''\}/);
  assert.match(apiNodes, /steamcmdDirectory\?: string;[\s\S]*?NodeUpdatePayload/);
  const updatePayload = apiNodes.slice(apiNodes.indexOf('export interface NodeUpdatePayload'));
  assert.doesNotMatch(updatePayload.slice(0, updatePayload.indexOf('}')), /steamcmdDirectory/);
});

test('Steam 缺镜像时只引导前往当前节点的环境管理', () => {
  const workspace = source('../src/pages/deployments/NodeWorkspace.tsx');
  const stepNode = source('../src/pages/deployments/DeployStepNode.tsx');
  const page = source('../src/pages/deployments/GameDeployPage.tsx');

  assert.match(workspace, /imageMissingOf\(catalog\)/);
  assert.match(workspace, /onOpenEnvironment\(node\.id\)/);
  assert.match(workspace, /立即前往/);
  assert.doesNotMatch(workspace, /pullCommandOf|copyWithNotice|复制拉取命令|查看节点插件状态|docker pull/);
  assert.match(stepNode, /onOpenEnvironment=\{onOpenEnvironment\}/);
  assert.match(page, /<NodeWorkspace[\s\S]*?onOpenEnvironment=\{onOpenEnvironment\}[\s\S]*?\/>/);
  assert.match(page, /<DeployStepNode[\s\S]*?onOpenEnvironment=\{onOpenEnvironment\}[\s\S]*?\/>/);
});

test('Steam 部署只在精确报告 SteamCMD 缺失时引导安装', () => {
  const catalog = (blockers = [], extra = {}) => ({
    nodeId: 'node-win',
    platform: 'windows',
    architecture: 'x86_64',
    basePath: 'D:\\GSM',
    ready: false,
    probeRequired: false,
    blockers,
    games: [],
    ...extra,
  });
  assert.equal(steamcmdMissingOf(undefined), false);
  for (const code of ['steamcmdMissing', 'STEAMCMDMISSING', '  steamcmdMissing  ']) {
    assert.equal(steamcmdMissingOf(catalog([{ code, message: '未安装受管 SteamCMD' }])), true, code);
  }
  // 离线、权限、旧插件配置、坏目录、待探测或其他 blocker 都不能被当作真正缺失
  for (const code of [
    '',
    'steamcmdDirectory',
    'steamcmdInvalid',
    'directoryMissing',
    'directoryInvalid',
    'notInitialized',
    'permissionDenied',
    'offline',
    'maintenance',
    'probeRequired',
    'environment',
    'imagemissing',
    'steamcmdMissingDirectory',
  ]) {
    assert.equal(steamcmdMissingOf(catalog([{ code, message: '缺少 SteamCMD 或目录未配置' }])), false, code);
  }
  // 旧插件只返回目录字段或为空，不凭字段推断受管缺失
  assert.equal(steamcmdMissingOf(catalog([], { steamcmdDirectory: '' })), false);
  assert.equal(steamcmdMissingOf(catalog([], { steamcmdDirectory: 'D:\\SteamCMD' })), false);
});

test('SteamCMD 缺失指引作用于 Windows 与已确认的 Linux 原生模式，并保留旧目录与探测展示', () => {
  const workspace = source('../src/pages/deployments/NodeWorkspace.tsx');
  const stepNode = source('../src/pages/deployments/DeployStepNode.tsx');
  const page = source('../src/pages/deployments/GameDeployPage.tsx');
  const app = source('../src/App.tsx');

  assert.match(workspace, /const showsSteamcmd = windows \|\| nativeMode;/);
  assert.match(workspace, /const steamcmdMissing = showsSteamcmd && steamcmdMissingOf\(catalog\);/);
  assert.match(
    workspace,
    /\{steamcmdMissing \? \([\s\S]*?<Button[\s\S]*?onClick=\{\(\) => onOpenEnvironment\(node\.id\)\}[\s\S]*?前往安装 SteamCMD/,
  );
  // 缺镜像指引与旧目录/自更新/持久探测展示保持不变
  assert.match(workspace, /const imageMissing = imageMissingOf\(catalog\);/);
  assert.match(workspace, /catalogWarningViews\(catalog\)/);
  assert.match(workspace, /Linux 运行环境警告（不阻塞下一步）/);
  assert.match(workspace, /onClick=\{\(\) => onOpenEnvironment\(node\.id\)\}/);
  assert.match(workspace, /\.\.\.\(nativeMode \? \{ runtime: 'native' as const \} : \{\}\)/);
  assert.match(workspace, /steamcmdDirectoryView\(catalog\)/);
  assert.match(workspace, /steamSelfUpdateView\(catalog\)/);
  assert.match(workspace, /\{catalog\?\.probeRequired === true \? \(/);
  assert.match(workspace, /开始环境探测/);
  // 单节点与多节点当前选择的节点均经同一回调带入环境管理
  assert.match(stepNode, /<NodeWorkspace[\s\S]*?node=\{selectedNode\}[\s\S]*?onOpenEnvironment=\{onOpenEnvironment\}/);
  assert.match(page, /const steamNodeWorkspace =[\s\S]*?<NodeWorkspace[\s\S]*?node=\{selectedNode\}[\s\S]*?onOpenEnvironment=\{onOpenEnvironment\}/);
  assert.match(app, /const handleOpenEnvironment = useCallback\([\s\S]*?environmentHash\(nodeId\)[\s\S]*?setLocation\(\{ route: 'environments', nodeId \}\);/);
});
