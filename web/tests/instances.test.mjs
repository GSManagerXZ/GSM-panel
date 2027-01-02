/**
 * 实例列表与创建向导的纯逻辑测试：node --test tests/instances.test.mjs。
 * 覆盖状态词、到期策略、节点/方式能力、路径建议、目录分页、创建载荷与操作终态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  assignmentText,
  assignmentWithoutLimits,
  availableModes,
  buildCreatePayload,
  buildInstanceConfig,
  configDraftFromValue,
  configValueFromDraft,
  cpuCoresLabel,
  cpuCoresSubmission,
  cpuCoresText,
  createRequestId,
  createUniqueToken,
  describeInstanceListConditions,
  directoryEntries,
  draftWithManualWorkDirInput,
  draftWithMode,
  draftWithNode,
  draftWithDirectoryOptions,
  draftWithPreviewWorkDir,
  draftWithSuggestedWorkDir,
  draftWithWorkDirView,
  suggestedWorkDirFor,
  workDirViewOf,
  editFieldFeatures,
  editStopInputValue,
  expiryPolicyText,
  featuresForMode,
  featuresFromCapabilities,
  formatChinaTimestamp,
  hasResourceLimits,
  INSTANCE_STATUS_FILTER_OPTIONS,
  instanceExpiryMeta,
  instanceModeLabel,
  instanceModeMeta,
  instancePageRangeText,
  instanceStateMeta,
  instanceStateNote,
  instanceStatusMeta,
  instanceStatusNote,
  instanceStatusFilterLabel,
  instanceStatusOf,
  isAbsoluteNodePath,
  isInstanceListFiltered,
  isInstanceStatusFilter,
  isIpAddress,
  isUncertainCreateStatus,
  joinNodePath,
  memoryBytesFromMiB,
  mergeDirectoryPage,
  modeAvailability,
  modeSwitchChoices,
  nativeConfigForMode,
  networkModeLabel,
  newWizardDraft,
  nodeChoiceMeta,
  nodeFilterOptions,
  normalizeInstanceListPage,
  offlineSelectedCount,
  operationErrorText,
  operationOutcome,
  operationStepStatusMeta,
  parentDirectoryPath,
  parseCpuCoresText,
  pathCrumbs,
  resolveOutOfRangePage,
  shortInstanceId,
  showNodeFilter,
  stopInputSentText,
  suggestInstanceWorkDir,
  trimTrailingSeparators,
  utf8Length,
  validateBasePath,
  validateConfigDraft,
  validateCpuCoresText,
  validateDockerNetwork,
  validateEditConfig,
  validateEditStopInput,
  validateStopInput,
  validateInstanceName,
  validateWizardStep,
  validateWorkDir,
  submittedHostWorkDir,
  withCpuCores,
} from '../src/pages/instances/model.ts';
import {
  cpuLimitError,
  cpuLimitFieldConfig,
  cpuMillicoresForDisplay,
  cpuMillicoresFromInput,
  memoryLimitError,
  memoryMinMiB,
  taskLimitError,
  validateInstanceLimits,
} from '../src/pages/instances/limitsModel.ts';
import {
  defaultDirectoryView,
  directoryRootOf,
  editableInstanceDirectory,
  canonicalVirtualDirectory,
  directoryViewSwitchNotice,
  effectiveHostDirectory,
  hostPathFromVirtual,
  instanceDirectoryDisplay,
  looksLikeHostPath,
  suggestedFilePathOf,
  switchDirectoryView,
  validateVirtualDirectory,
  virtualPathFromHost,
} from '../src/pages/instances/directoryModel.ts';
import { presetEditDiff } from '../src/pages/instances/gameConfigs/model.ts';
import {
  formatInstanceResourceSummary,
  instanceListExpiryView,
  instanceListPlatformView,
  instanceListStatusView,
  instanceResourceKey,
} from '../src/pages/instances/listModel.ts';
import {
  buildAssignableOptions,
  filterAssignableOption,
  mergeUsersById,
  normalizeSelectedMemberIds,
  removeAssignedMember,
  resolveAssignedMembers,
} from '../src/pages/instances/detail/dialogs/assignModel.ts';
import { instanceListPath } from '../src/api/instanceListPath.ts';
import { submissionConfig } from '../src/pages/instances/portModel.ts';
import { resolveLocation, locationHash } from '../src/routes.ts';
import {
  STORAGE_QUOTA_MAX_MB,
  formatStorageBytes,
  parseStorageQuotaMb,
  storageQuotaEditValue,
  storageQuotaModeSupported,
} from '../src/pages/instances/storageQuota.ts';

const options = {
  nodeId: 'node-1',
  nodeName: '机房 A',
  basePath: '/srv/gsm',
  suggestedPath: '/srv/gsm/instance-a1b2',
  requestId: 'req-1',
  modes: ['native', 'pty', 'docker'],
  directoryPreview: true,
  directoryBinding: true,
  limits: ['native', 'docker'],
  udp: true,
  env: true,
  workingDir: true,
  gracefulStop: true,
  forceStop: true,
  stopOnStdinEof: false,
  images: ['itzg/minecraft-server:latest'],
  reasons: [],
  os: 'linux',
  fileRoot: '/',
  byMode: {
    native: { terminal: false, resources: true, limits: true, gracefulStop: true, forceStop: true },
    pty: { terminal: true, resources: false, limits: false, gracefulStop: true, forceStop: true },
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
    },
  },
};

/** 新版 Linux Options：fileRoot=/、hostBasePath、代次与 suggestedFilePath；旧字段仍是宿主路径 */
const virtualOptions = {
  ...options,
  basePath: '/srv/gsm-root',
  hostBasePath: '/srv/gsm-root',
  directoryGeneration: 'gen-root-1',
  suggestedPath: '/srv/gsm-root/req-host',
  suggestedFilePath: '/req-virtual',
  requestId: 'req-virtual',
};

function baseDraft(mode = 'native', patch = {}) {
  const draft = newWizardDraft();
  return {
    ...draft,
    nodeId: 'node-1',
    mode,
    name: '生存服',
    workDir: '/srv/gsm/instance-a1b2',
    workDirSource: 'suggested',
    createDirectory: true,
    config: { ...draft.config, startCommand: '/opt/game/server --port 25565' },
    ...patch,
  };
}

function dockerDraft(patch = {}) {
  const draft = baseDraft('docker', {
    config: {
      ...newWizardDraft().config,
      image: 'itzg/minecraft-server:latest',
      startCommand: '-p 25565:25565',
      ports: [{ hostIp: '', hostPort: '25565', containerPort: '25565', protocol: 'tcp' }],
      mounts: [{ source: '/srv/gsm/instance-a1b2', target: '/data', readOnly: false }],
      env: [{ key: 'EULA', value: 'TRUE' }],
      workingDir: '/data',
    },
  });
  return { ...draft, ...patch };
}

test('启动命令保留原文，文件视图引用工作目录而不混入宿主 source', () => {
  const command = `"/opt/game server" 'first\nsecond' --name "hello world"`;
  for (const mode of ['native', 'pty']) {
    const draft = baseDraft(mode, { config: { ...baseDraft().config, startCommand: command, stopInput: 'stop\n' } });
    const result = buildCreatePayload(draft, 'cmd', { options, nodeOs: 'linux' });
    assert.equal(result.ok, true);
    assert.equal(result.payload.config.startCommand, command);
    assert.equal('program' in result.payload.config, false);
    assert.equal('args' in result.payload.config, false);
    if (mode === 'pty') assert.equal(result.payload.stopInput, 'stop\n');
    const empty = { ...draft.config, startCommand: '  ' };
    assert.ok(validateConfigDraft(mode, draft.name, empty, featuresForMode(options, mode), draft.workDir).startCommand);
  }
  const selected = draftWithPreviewWorkDir(dockerDraft(), '/game', 'generation-1');
  selected.config = { ...selected.config, startCommand: '', mounts: [
    { source: '', useWorkDir: true, target: '/data', readOnly: true },
    { source: '/srv/shared', target: '/shared', readOnly: false },
  ] };
  const built = buildCreatePayload(selected, 'mount', { options, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.directoryView, 'file');
  assert.equal(built.payload.directoryGeneration, 'generation-1');
  assert.equal(built.payload.workDir, '/game');
  assert.deepEqual(built.payload.config.mounts, [
    { useWorkDir: true, target: '/data', readOnly: true },
    { source: '/srv/shared', target: '/shared' },
  ]);
  assert.equal(built.payload.config.startCommand, '');
  const saved = { mode: 'docker', image: 'local', startCommand: command, ports: [], mounts: [
    { source: '/root/Code/test/game', target: '/data' }, { source: '/outside', target: '/shared' },
  ] };
  const editDraft = configDraftFromValue('docker', saved, newWizardDraft().config);
  assert.deepEqual(configValueFromDraft('docker', editDraft), saved);
  const editWithReference = configDraftFromValue('docker', { ...saved, mounts: [
    { useWorkDir: true, target: '/data' }, saved.mounts[1],
  ] }, editDraft);
  assert.deepEqual(buildInstanceConfig('docker', editWithReference, featuresForMode(options, 'docker'), '/game').mounts,
    [{ useWorkDir: true, target: '/data' }, { source: '/outside', target: '/shared' }]);
  assert.equal(buildInstanceConfig('docker', editWithReference, featuresForMode(options, 'docker'), '/game').startCommand, command);
  const moved = { ...selected, workDir: '/other' };
  assert.equal(buildCreatePayload(moved, 'mount', { options, nodeOs: 'linux' }).payload.config.mounts[0].useWorkDir, true);
  const externalOnly = { ...selected.config, mounts: [{ source: '/game', target: '/data', readOnly: false }] };
  assert.ok(validateConfigDraft('docker', selected.name, externalOnly, featuresForMode(options, 'docker'), '/game', 'linux', 'preview').mounts);
});

test('编辑只校验启动命令与挂载，已有 UDP 不依赖详情能力表', () => {
  const config = {
    mode: 'docker', image: 'local', startCommand: '',
    ports: [{ hostPort: 25565, containerPort: 25565, protocol: 'udp' }],
    mounts: [{ source: '/srv/game', target: '/data' }],
    limits: { memoryBytes: '1099512676352' }, workingDir: '/data',
  };
  const fallback = featuresFromCapabilities(undefined);
  assert.equal(fallback.udp, false);
  assert.deepEqual(validateEditConfig(config, '服', fallback, '/srv/game', 'manual'), {});
  const actual = featuresForMode(options, 'docker');
  assert.equal(actual.udp, true);
  assert.equal(actual.workingDir, true);
  assert.match(validateEditConfig({ ...config, mounts: [] }, '服', fallback, '/srv/game', 'manual').mounts, /工作目录/);
  assert.match(validateEditConfig({ ...config, mounts: [{ useWorkDir: true, target: 'relative' }] }, '服', fallback, '/game', 'preview')['mounts.0.target'], /绝对/);
  assert.ok(validateEditConfig({ mode: 'native', startCommand: '' }, '服', fallback, '/srv/game', 'manual').startCommand);
});

test('实例状态：未知不是已停止，已知状态有语义色', () => {
  assert.equal(instanceStateMeta('running').label, '运行中');
  assert.equal(instanceStateMeta('running').tone, 'green');
  assert.equal(instanceStateMeta('stopped').label, '已停止');
  assert.equal(instanceStateMeta('stopped').active, false);
  assert.equal(instanceStateMeta('exited').label, '已退出');
  assert.equal(instanceStateMeta('starting').tone, 'amber');
  assert.equal(instanceStateMeta('weird').known, false);
  assert.equal(instanceStateMeta('weird').label, 'weird');
  assert.equal(instanceStateMeta('weird').tone, 'grey');
  assert.equal(instanceStateMeta('').label, '未返回状态');
  assert.match(instanceStateNote({ state: 'weird', observedAt: '2026-12-08T04:00:00Z' }), /不能当作已停止/);
  assert.match(instanceStateNote({ state: 'unknown' }), /状态未知；不能当作已停止/);
  assert.equal(
    instanceStateNote({ state: 'running', observedAt: '2026-12-08T04:00:00Z' }),
    '最后观测 2026-12-08 12:00:00',
  );
  assert.match(
    instanceStateNote({ state: 'stopped', expiryPending: true, observedAt: '2026-12-08T04:00:00Z' }),
    /已到期，待停机/,
  );
});

test('面板维护状态：四个中文值、离线优先，且不从运行 state 推断', () => {
  assert.deepEqual(
    ['normal', 'creating', 'deleting', 'nodeOffline'].map((status) => instanceStatusMeta(status).label),
    ['正常', '创建中', '删除中', '节点离线'],
  );
  // 状态位展示规则：离线与创建中不显示运行状态，正常与删除中仍可读运行事实
  assert.deepEqual(
    ['normal', 'creating', 'deleting', 'nodeOffline'].map((status) => instanceStatusMeta(status).showState),
    [true, false, true, false],
  );
  // 离线优先：即使带着删除标记、state 还写着 running，也只认离线
  const offline = instanceStatusOf({ status: 'nodeOffline', deleting: true, state: 'running' });
  assert.equal(offline.kind, 'nodeOffline');
  assert.equal(offline.offline, true);
  // 旧响应缺 status 时才按 deleting 回退；其余字段不参与推断
  assert.equal(instanceStatusOf({ deleting: true, state: 'running' }).kind, 'deleting');
  assert.equal(instanceStatusOf({ state: 'running' }).kind, 'normal');
  assert.equal(instanceStatusOf(undefined).label, '正常');
  // 未识别字符串原样灰色展示，不猜成离线
  const unknown = instanceStatusMeta('paused');
  assert.equal(unknown.label, 'paused');
  assert.equal(unknown.tone, 'grey');
  assert.equal(unknown.known, false);
  assert.equal(unknown.offline, false);
});

test('列表状态说明：离线不写成已停止，正常沿用运行状态口径', () => {
  const offline = instanceStatusNote({ status: 'nodeOffline', state: 'unknown' });
  assert.match(offline, /节点离线/);
  assert.match(offline, /不能派发操作/);
  assert.doesNotMatch(offline, /已停止/);
  assert.match(
    instanceStatusNote({ status: 'nodeOffline', state: 'unknown', expiryPending: true }),
    /已到期，待停机/,
  );
  assert.match(instanceStatusNote({ status: 'creating', state: 'unknown' }), /创建操作进行中/);
  assert.match(instanceStatusNote({ status: 'deleting', state: 'running' }), /删除操作进行中/);
  assert.match(instanceStatusNote({ status: 'normal', state: 'unknown' }), /状态未知；不能当作已停止/);
  assert.match(instanceStatusNote({ state: 'unknown', deleting: true }), /删除操作进行中/);
});

test('所选里只统计节点离线的实例：旧 deleting 字段不算离线', () => {
  assert.equal(offlineSelectedCount([]), 0);
  assert.equal(
    offlineSelectedCount([{ status: 'nodeOffline' }, { status: 'normal' }, { deleting: true }, {}]),
    1,
  );
});

test('到期策略：不限期、自动删除默认 7 天、到期状态与北京时间展示', () => {
  const none = instanceExpiryMeta({});
  assert.equal(none.label, '不限期');
  assert.equal(none.autoDelete, false);
  assert.equal(expiryPolicyText(none), '不限期，需手动停机或删除');

  const future = instanceExpiryMeta(
    { expiresAt: '2026-12-20T00:00:00Z', autoDelete: true },
    new Date('2026-12-08T00:00:00Z'),
  );
  assert.equal(future.expired, false);
  assert.equal(future.deleteAfterDays, 7);
  assert.equal(future.label, '2026-12-20 08:00:00');
  assert.match(expiryPolicyText(future), /到期后 7 天彻底删除/);

  const expired = instanceExpiryMeta(
    { expiresAt: '2026-12-01T00:00:00Z', autoDelete: true, deleteAfterDays: 5 },
    new Date('2026-12-08T00:00:00Z'),
  );
  assert.equal(expired.expired, true);
  assert.match(expiryPolicyText(expired), /^已到期；按策略将在到期后 5 天彻底删除/);

  const keep = instanceExpiryMeta(
    { expiresAt: '2026-12-20T00:00:00Z', autoDelete: false },
    new Date('2026-12-08T00:00:00Z'),
  );
  assert.equal(keep.autoDelete, false);
  assert.equal(keep.deleteAfterDays, undefined);
  assert.match(expiryPolicyText(keep), /到期只停机/);

  assert.equal(formatChinaTimestamp('2026-12-08T04:05:06.789Z'), '2026-12-08 12:05:06');
  assert.equal(formatChinaTimestamp('2026-12-31T16:30:00Z'), '2027-01-01 00:30:00');
  assert.equal(formatChinaTimestamp('not-a-date'), 'not-a-date');
  assert.equal(assignmentText([]), '仅超级管理');
  assert.equal(assignmentText([3, 4]), '已分配给 2 个普通用户');
});

test('实例方式与节点状态：维护/离线/未知都不可选且给出原因', () => {
  assert.equal(instanceModeLabel('native'), '普通进程');
  assert.equal(instanceModeLabel('pty'), '通用控制台（PTY）');
  assert.equal(instanceModeLabel('docker'), 'Docker');
  assert.equal(instanceModeMeta('other').known, false);
  assert.equal(instanceModeMeta('other').label, 'other');

  assert.equal(nodeChoiceMeta({ id: 'n', name: 'A', status: 'online' }).selectable, true);
  const maintenance = nodeChoiceMeta({ id: 'n', name: 'A', status: 'maintenance' });
  assert.equal(maintenance.selectable, false);
  assert.match(maintenance.reason, /维护下线/);
  const offline = nodeChoiceMeta({ id: 'n', name: 'A', status: 'offline' });
  assert.equal(offline.selectable, false);
  assert.match(offline.reason, /不在线/);
  assert.equal(nodeChoiceMeta({ id: 'n', name: 'A', status: 'strange' }).selectable, false);
});

test('节点能力：只列真实支持的方式，PTY 不伪装限额，旧节点不显示缺失字段', () => {
  assert.deepEqual(availableModes(options), ['native', 'pty', 'docker']);
  assert.equal(modeAvailability(options, 'docker').available, true);
  assert.equal(modeAvailability(undefined, 'native').available, false);
  assert.match(modeAvailability(undefined, 'native').reason, /尚未读取/);

  const nativeOnly = { ...options, modes: ['native'] };
  assert.deepEqual(availableModes(nativeOnly), ['native']);
  assert.match(modeAvailability(nativeOnly, 'docker').reason, /未提供/);

  const withReason = { ...options, modes: [], reasons: ['Docker 提供方未启用'] };
  assert.match(modeAvailability(withReason, 'docker').reason, /Docker 提供方未启用/);

  const nativeFeatures = featuresForMode(options, 'native');
  assert.equal(nativeFeatures.limits, true);
  assert.equal(nativeFeatures.stopInput, false);
  assert.equal(nativeFeatures.udp, false);

  const ptyFeatures = featuresForMode(options, 'pty');
  assert.equal(ptyFeatures.limits, false);
  assert.equal(ptyFeatures.stopInput, true);
  assert.equal(ptyFeatures.recordLogs, false);

  const dockerFeatures = featuresForMode(options, 'docker');
  assert.equal(dockerFeatures.limits, true);
  assert.equal(dockerFeatures.udp, true);
  assert.equal(dockerFeatures.env, true);
  assert.equal(dockerFeatures.workingDir, true);
  assert.equal(dockerFeatures.stopInput, true);

  const oldDocker = {
    ...options,
    modes: ['docker'],
    byMode: { docker: { terminal: true, resources: true, limits: false } },
    limits: [],
  };
  const oldFeatures = featuresForMode(oldDocker, 'docker');
  assert.equal(oldFeatures.limits, false);
  assert.equal(oldFeatures.udp, false);
  assert.equal(oldFeatures.env, false);
  assert.equal(oldFeatures.workingDir, false);
  assert.equal(oldFeatures.stopInput, false);

  assert.deepEqual(featuresFromCapabilities({ limits: true, ports: true, env: true }), {
    limits: true,
    udp: true,
    env: true,
    workingDir: false,
    stopInput: false,
    recordLogs: true,
    managedStdin: false,
    cpuCores: false,
    networkMode: false,
  });
});

test('编辑切换：只列普通进程与 PTY，目标能力按节点真实 modes，目标不支持的字段不提交', () => {
  const choices = modeSwitchChoices(options);
  assert.deepEqual(
    choices.map((choice) => [choice.mode, choice.available]),
    [
      ['native', true],
      ['pty', true],
    ],
  );
  assert.deepEqual(
    choices.map((choice) => choice.label),
    ['普通进程', '通用控制台（PTY）'],
  );
  // Docker 不参与切换，也不作为可选项
  assert.equal(
    choices.some((choice) => choice.mode === 'docker'),
    false,
  );

  const ptyOnly = { ...options, modes: ['pty'], byMode: { pty: options.byMode.pty } };
  const ptyChoices = modeSwitchChoices(ptyOnly);
  assert.equal(ptyChoices[0].available, false);
  assert.match(ptyChoices[0].reason, /未提供/);
  assert.equal(ptyChoices[1].available, true);

  const unknown = modeSwitchChoices(undefined);
  assert.equal(
    unknown.every((choice) => !choice.available),
    true,
  );
  assert.match(unknown[0].reason, /尚未读取/);

  const native = {
    mode: 'native',
    startCommand: '/opt/game --port 1',
    cwd: '/srv/game',
    recordLogs: false,
    limits: { cpuMillicores: 1000 },
    cpuCores: [0, 2],
    stopOnStdinEof: true,
    managedStdin: true,
  };
  assert.deepEqual(
    nativeConfigForMode(native, 'pty'),
    {
      mode: 'pty',
      startCommand: '/opt/game --port 1',
      cwd: '/srv/game',
      recordLogs: false,
    },
    '普通进程专用字段不进入 PTY；recordLogs 两种方式共享，按原值保留',
  );

  const back = nativeConfigForMode(
    { mode: 'pty', startCommand: '/bin/sh', cwd: '/srv/game', recordLogs: false, cols: 120, rows: 30 },
    'native',
  );
  assert.deepEqual(back, {
    mode: 'native',
    startCommand: '/bin/sh',
    cwd: '/srv/game',
    recordLogs: false,
  }, '切回普通进程不提交终端列行');

  assert.deepEqual(nativeConfigForMode({ mode: 'pty', startCommand: '/bin/sh', cols: 120, rows: 30 }, 'pty'), {
    mode: 'pty',
    startCommand: '/bin/sh',
    cols: 120,
    rows: 30,
  });
  assert.deepEqual(nativeConfigForMode(native, 'native'), native);
});

test('编辑表单能力：同模式普通进程的限额以节点 byMode 为准，详情能力表只兜底，PTY/Docker 口径不变', () => {
  // 详情还没投影限额能力、节点按方式声明支持：同模式普通进程要能改限额
  const fromNode = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: { managedStdin: true },
    options,
  });
  assert.equal(fromNode.limits, true);
  assert.equal(fromNode.managedStdin, true, '受管 stdin 仍按详情能力表');
  assert.equal(fromNode.recordLogs, true);
  assert.equal(fromNode.cpuCores, false, '节点未声明 CPU 核心绑定时不显示该字段');
  assert.equal(
    editFieldFeatures({
      targetMode: 'native',
      savedMode: 'native',
      capabilities: {},
      options: { ...options, byMode: { native: { ...options.byMode.native, cpuCores: true } } },
    }).cpuCores,
    true,
  );

  // 节点还没读到（读取中/失败）时用详情能力表兜底
  const fallback = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: { limits: true },
    options: undefined,
  });
  assert.equal(fallback.limits, true);
  assert.equal(fallback.cpuCores, false, '未读到节点选项时不显示假的核心绑定');

  // 旧节点：能力表与实际都没确认，不显示假字段
  const oldNode = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: undefined,
    options: { ...options, byMode: { native: { terminal: false, limits: false } }, limits: [] },
  });
  assert.equal(oldNode.limits, false);

  // 本次已读到 byMode 且声明 false：详情能力表的旧 true 不能把结论盖回去（能力与权限可变）
  const changedCapability = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: { limits: true },
    options: { ...options, byMode: { native: { limits: false } }, limits: [] },
  });
  assert.equal(changedCapability.limits, false);
  // 反过来：byMode 明确 true 时即使详情还没投影也给可编辑
  const declaredTrue = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: undefined,
    options,
  });
  assert.equal(declaredTrue.limits, true);

  // 节点按方式明确声明不支持，详情能力表也不认：仍不显示
  const undeclaredNode = editFieldFeatures({
    targetMode: 'native',
    savedMode: 'native',
    capabilities: { limits: false },
    options: { ...options, modes: ['pty'], byMode: {}, limits: [] },
  });
  assert.equal(undeclaredNode.limits, false);

  // PTY 不提供限额：即使节点实例选项写了，也不改变已交付的 PTY 口径
  const pty = editFieldFeatures({
    targetMode: 'pty',
    savedMode: 'pty',
    capabilities: { limits: false },
    options,
  });
  assert.equal(pty.limits, false);

  // 切换方式时只认本次读取到的节点选项
  const switchToPty = editFieldFeatures({ targetMode: 'pty', savedMode: 'native', capabilities: { limits: true }, options });
  assert.equal(switchToPty.limits, false);
  assert.equal(switchToPty.stopInput, true, 'PTY 的停止命令按节点 gracefulStop');
  const switchToNative = editFieldFeatures({ targetMode: 'native', savedMode: 'pty', capabilities: {}, options });
  assert.equal(switchToNative.limits, true);

  // 节点选项没读到时不确认目标方式在切换后可提交
  const switchUnread = editFieldFeatures({ targetMode: 'pty', savedMode: 'native', capabilities: { limits: true }, options: undefined });
  assert.equal(switchUnread.limits, false);
  assert.equal(switchUnread.stopInput, false);

  // Docker 保持原口径：方式字段按节点 byMode，网络类型只认节点声明
  const docker = editFieldFeatures({ targetMode: 'docker', savedMode: 'docker', capabilities: {}, options });
  assert.equal(docker.limits, true);
  assert.equal(docker.env, true);
  assert.equal(docker.udp, true);
  assert.equal(docker.networkMode, false, '节点未声明 networkMode 时为 false');
  assert.equal(
    editFieldFeatures({
      targetMode: 'docker',
      savedMode: 'docker',
      capabilities: {},
      options: { ...options, byMode: { docker: { ...options.byMode.docker, networkMode: true } } },
    }).networkMode,
    true,
  );

  // 未识别方式：不猜任何字段
  const unknown = editFieldFeatures({ targetMode: '', savedMode: 'native', capabilities: { limits: true }, options });
  assert.deepEqual(unknown, {
    limits: false,
    udp: false,
    env: false,
    workingDir: false,
    stopInput: false,
    recordLogs: false,
    managedStdin: false,
    cpuCores: false,
    networkMode: false,
  });
});

test('编辑提交：已保存限额不被表单静默丢掉，清空后省略 limits 才算解除', () => {
  const saved = {
    mode: 'native',
    startCommand: '/opt/game --port 25565',
    limits: { cpuMillicores: 1500, memoryBytes: '536870912', taskLimit: 4 },
  };
  // 节点未确认限额能力时表单只回显，提交仍是原值：不能因为没渲染可编辑字段就悄悄清空
  assert.deepEqual(submissionConfig(saved).limits, saved.limits);
  // 清空某一项只丢该项
  assert.deepEqual(
    submissionConfig({ ...saved, limits: { taskLimit: 4 } }).limits,
    { taskLimit: 4 },
  );
  // 三项都清空：完整保存中省略 limits，节点按解除限额处理（JSON 里没有这个键）
  const cleared = JSON.parse(JSON.stringify(submissionConfig({ ...saved, limits: undefined })));
  assert.equal('limits' in cleared, false);
});

test('内存限额回写：整 MiB 按 MiB 换算，非整 MiB 且显示未变时保留原始字节', () => {
  assert.equal(memoryBytesFromMiB(2048), '2147483648');
  assert.equal(memoryBytesFromMiB(512, '536870912'), '536870912');
  // 1500000000 字节 ≈ 1430.5 MiB，界面显示 1431：未改动就保留原字节，不改写
  assert.equal(memoryBytesFromMiB(1431, '1500000000'), '1500000000');
  // 用户真的改成别的 MiB 数：按新值换算
  assert.equal(memoryBytesFromMiB(2048, '1500000000'), '2147483648');
  // 非法/缺失的已保存值只用输入值换算
  assert.equal(memoryBytesFromMiB(1, '不是数字'), '1048576');
  assert.equal(memoryBytesFromMiB(1), '1048576');
});

test('路径：建议目录用唯一子名，绝对路径按节点 OS 校验，根目录拒绝', () => {
  assert.equal(suggestInstanceWorkDir('/srv/gsm/', 'ABC-123'), '/srv/gsm/instance-abc123');
  assert.equal(suggestInstanceWorkDir('D:\\GSM', 'abc123', 'windows'), 'D:\\GSM\\instance-abc123');
  assert.equal(suggestInstanceWorkDir('', 'abc'), '');
  assert.equal(joinNodePath('/srv/gsm/', 'data'), '/srv/gsm/data');
  assert.equal(joinNodePath('C:\\GSM', 'data', 'windows'), 'C:\\GSM\\data');
  assert.equal(trimTrailingSeparators('/srv/gsm///'), '/srv/gsm');
  assert.equal(trimTrailingSeparators('/'), '/');
  assert.equal(isAbsoluteNodePath('/srv/gsm', 'linux'), true);
  assert.equal(isAbsoluteNodePath('/srv/gsm', 'windows'), false);
  assert.equal(isAbsoluteNodePath('C:\\GSM', 'windows'), true);
  assert.equal(isAbsoluteNodePath('relative/path', 'linux'), false);
  assert.equal(validateWorkDir('', 'linux'), '请填写实例的工作目录');
  assert.match(validateWorkDir('relative', 'linux'), /绝对路径/);
  assert.match(validateWorkDir('/', 'linux'), /根目录/);
  assert.match(validateWorkDir('C:\\', 'windows'), /根目录/);
  assert.equal(validateWorkDir('C:\\GSM\\data', 'windows'), undefined);
  assert.equal(validateBasePath('/srv/gsm'), undefined);
  assert.match(validateBasePath('relative'), /绝对路径/);

  assert.deepEqual(
    pathCrumbs('/srv/gsm/data', 'linux').map((item) => item.path),
    ['/', '/srv', '/srv/gsm', '/srv/gsm/data'],
  );
  assert.equal(parentDirectoryPath('/srv/gsm/data', 'linux'), '/srv/gsm');
  assert.equal(parentDirectoryPath('/', 'linux'), undefined);
  assert.deepEqual(
    pathCrumbs('C:\\GSM\\data', 'windows').map((item) => item.path),
    ['C:\\', 'C:\\GSM', 'C:\\GSM\\data'],
  );

  assert.equal(isIpAddress('192.0.2.10'), true);
  assert.equal(isIpAddress('999.0.2.10'), false);
  assert.equal(isIpAddress('::1'), true);
  assert.equal(isIpAddress('2001:db8::1'), true);
  assert.equal(isIpAddress('2001:db8::1::2'), false);
  assert.equal(isIpAddress('not-an-ip'), false);

  assert.equal(createUniqueToken().length > 0, true);
  assert.match(
    createRequestId(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test('目录预览：只留目录项；分页只在同路径同授权代次时合并', () => {
  const entries = directoryEntries([
    { name: 'data', path: '/srv/data' },
    { name: ' ', path: '/bad' },
    { name: 'ok', path: '/srv/ok' },
  ]);
  assert.deepEqual(entries.map((item) => item.name), ['data', 'ok']);

  const first = { path: '/srv/gsm', generation: 'g1', entries: [{ name: 'a', path: '/srv/gsm/a' }], nextCursor: 'c1' };
  const second = { path: '/srv/gsm', generation: 'g1', entries: [{ name: 'b', path: '/srv/gsm/b' }], nextCursor: '' };
  const merged = mergeDirectoryPage(first, second, true);
  assert.deepEqual(merged.entries.map((item) => item.name), ['a', 'b']);
  assert.equal(merged.nextCursor, '');

  const otherPath = { path: '/srv/other', generation: 'g1', entries: [{ name: 'c', path: '/srv/other/c' }] };
  assert.deepEqual(mergeDirectoryPage(first, otherPath, true).entries.map((item) => item.name), ['c']);
  const otherGeneration = { path: '/srv/gsm', generation: 'g2', entries: [{ name: 'd', path: '/srv/gsm/d' }] };
  assert.deepEqual(mergeDirectoryPage(first, otherGeneration, true).entries.map((item) => item.name), ['d']);
  assert.deepEqual(mergeDirectoryPage(first, second, false).entries.map((item) => item.name), ['b']);
});

test('实例名称与配置校验：参数不拼 Shell，Docker 路径/端口/挂载逐项核对', () => {
  assert.equal(validateInstanceName(''), '请填写实例名称');
  assert.match(validateInstanceName('名'.repeat(65)), /最多 64/);
  assert.match(validateInstanceName('带\n换行'), /控制字符/);
  assert.equal(validateInstanceName('正常名称'), undefined);

  const nativeErrors = validateConfigDraft(
    'native',
    '服',
    { ...newWizardDraft().config, startCommand: '' },
    featuresForMode(options, 'native'),
    '/srv/gsm/x',
    'linux',
    'suggested',
  );
  assert.equal(nativeErrors.startCommand, '请填写启动命令');

  const ptyErrors = validateConfigDraft(
    'pty',
    '服',
    { ...newWizardDraft().config, startCommand: '/bin/sh', cols: '0', rows: '99999' },
    featuresForMode(options, 'pty'),
    '/srv/gsm/x',
    'linux',
    'suggested',
  );
  assert.equal(ptyErrors.cols, undefined);
  assert.equal(ptyErrors.rows, undefined);
  assert.equal(
    validateConfigDraft(
      'pty',
      '服',
      { ...newWizardDraft().config, startCommand: '/bin/sh', cols: '', rows: '' },
      featuresForMode(options, 'pty'),
      '/srv/gsm/x',
      'linux',
      'suggested',
    ).cols,
    undefined,
    'PTY 初始尺寸是可选项，留空不阻止提交',
  );

  const stopInput = validateConfigDraft(
    'pty',
    '服',
    { ...newWizardDraft().config, startCommand: '/bin/sh', stopInput: 'x'.repeat(4097) },
    featuresForMode(options, 'pty'),
    '/srv/gsm/x',
    'linux',
    'suggested',
  );
  assert.match(stopInput.stopInput, /4096 字节/);
  assert.equal(utf8Length('中文'), 6);

  const docker = dockerDraft();
  assert.deepEqual(
    validateConfigDraft('docker', docker.name, docker.config, featuresForMode(options, 'docker'), docker.workDir, 'linux', 'suggested'),
    {},
  );

  const badPorts = dockerDraft({
    config: {
      ...docker.config,
      ports: [
        { hostIp: '999.1.1.1', hostPort: '0', containerPort: '70000', protocol: 'udp' },
        { hostIp: '', hostPort: '25565', containerPort: '25565', protocol: 'udp' },
        { hostIp: '', hostPort: '25565', containerPort: '25565', protocol: 'udp' },
      ],
    },
  });
  const portErrors = validateConfigDraft(
    'docker',
    badPorts.name,
    badPorts.config,
    featuresForMode(options, 'docker'),
    badPorts.workDir,
    'linux',
    'suggested',
  );
  assert.match(portErrors['ports.0.hostPort'], /1–65535/);
  assert.match(portErrors['ports.0.containerPort'], /1–65535/);
  assert.match(portErrors['ports.0.hostIp'], /IP 地址/);
  assert.match(portErrors['ports.2.hostPort'], /重复/);

  const badMount = dockerDraft({
    config: { ...docker.config, mounts: [{ source: 'relative', target: 'relative', readOnly: false }] },
  });
  const mountErrors = validateConfigDraft(
    'docker',
    badMount.name,
    badMount.config,
    featuresForMode(options, 'docker'),
    badMount.workDir,
    'linux',
    'suggested',
  );
  assert.match(mountErrors['mounts.0.source'], /绝对 Unix 路径/);
  assert.match(mountErrors['mounts.0.target'], /绝对 Unix 路径/);
  assert.match(mountErrors.mounts, /工作目录添加为持久数据挂载/);

  const badEnv = dockerDraft({
    config: { ...docker.config, env: [{ key: 'A=B', value: 'x' }, { key: 'A=B', value: 'y' }], workingDir: 'relative' },
  });
  const envErrors = validateConfigDraft(
    'docker',
    badEnv.name,
    badEnv.config,
    featuresForMode(options, 'docker'),
    badEnv.workDir,
    'linux',
    'suggested',
  );
  assert.match(envErrors['env.0.key'], /等号/);
  assert.match(envErrors.workingDir, /绝对 Unix 路径/);

  const previewDraft = draftWithPreviewWorkDir(dockerDraft(), '/data', 'g1');
  const previewErrors = validateConfigDraft(
    'docker',
    previewDraft.name,
    { ...previewDraft.config, mounts: [] },
    featuresForMode(options, 'docker'),
    previewDraft.workDir,
    'linux',
    'preview',
  );
  assert.match(previewErrors.mounts, /工作目录添加为持久数据挂载/);
});

test('限额与配置形状：内存按 MiB 输入、字节字符串提交，PTY 不带限额', () => {
  const draft = baseDraft('native', {
    config: { ...baseDraft().config, cpuMillicores: '1500', memoryMiB: '512', taskLimit: '4' },
  });
  assert.equal(hasResourceLimits(draft.config), true);
  const config = buildInstanceConfig('native', draft.config, featuresForMode(options, 'native'), draft.workDir);
  assert.equal(config.mode, 'native');
  assert.equal(config.cwd, '/srv/gsm/instance-a1b2');
  assert.equal(config.recordLogs, true);
  assert.equal(config.limits.cpuMillicores, 1500);
  assert.equal(config.limits.memoryBytes, '536870912');
  assert.equal(config.limits.taskLimit, 4);

  const ptyConfig = buildInstanceConfig(
    'pty',
    { ...draft.config, cols: '100', rows: '40' },
    featuresForMode(options, 'pty'),
    draft.workDir,
  );
  assert.equal(ptyConfig.mode, 'pty');
  assert.equal(ptyConfig.cols, undefined);
  assert.equal(ptyConfig.rows, undefined);
  assert.equal(ptyConfig.limits, undefined);
  const oldPty = { mode: 'pty', startCommand: '/bin/sh', cols: 90, rows: 25 };
  const oldDraft = configDraftFromValue('pty', oldPty, newWizardDraft().config);
  const oldRoundTrip = configValueFromDraft('pty', oldDraft);
  assert.equal(oldRoundTrip.cols, 90);
  assert.equal(oldRoundTrip.rows, 25);

  const docker = dockerDraft();
  const dockerConfig = buildInstanceConfig(
    'docker',
    docker.config,
    featuresForMode(options, 'docker'),
    docker.workDir,
  );
  assert.equal(dockerConfig.mode, 'docker');
  assert.deepEqual(dockerConfig.ports, [{ hostPort: 25565, containerPort: 25565 }]);
  assert.deepEqual(dockerConfig.mounts, [
    { source: '/srv/gsm/instance-a1b2', target: '/data' },
  ]);
  assert.deepEqual(dockerConfig.env, { EULA: 'TRUE' });
  assert.equal(dockerConfig.workingDir, '/data');

  const oldDockerConfig = buildInstanceConfig(
    'docker',
    docker.config,
    featuresForMode({ ...options, modes: ['docker'], byMode: { docker: { limits: false } }, limits: [] }, 'docker'),
    docker.workDir,
  );
  assert.equal(oldDockerConfig.env, undefined);
  assert.equal(oldDockerConfig.workingDir, undefined);
  assert.equal(oldDockerConfig.limits, undefined);

  const asValue = configValueFromDraft('docker', docker.config);
  const roundTrip = configDraftFromValue('docker', asValue, docker.config);
  assert.equal(roundTrip.image, 'itzg/minecraft-server:latest');
  assert.equal(roundTrip.ports[0].hostPort, '25565');
  assert.equal(roundTrip.env[0].key, 'EULA');
  assert.equal(roundTrip.stopInput, docker.config.stopInput);

  const nativeValue = configValueFromDraft('native', draft.config);
  const nativeRoundTrip = configDraftFromValue('native', nativeValue, draft.config);
  assert.equal(nativeRoundTrip.memoryMiB, '512');
  assert.equal(nativeRoundTrip.cpuMillicores, '1500');
});

test('受管 stdin：只有普通原生进程且节点声明能力时显示与提交，PTY/Docker 与旧节点不提交', () => {
  const withStdin = {
    ...options,
    byMode: { ...options.byMode, native: { ...options.byMode.native, managedStdin: true } },
  };

  // 能力表：只对 native 方式生效；PTY/Docker 与未声明的节点都是 false
  assert.equal(featuresForMode(withStdin, 'native').managedStdin, true);
  assert.equal(featuresForMode(withStdin, 'pty').managedStdin, false);
  assert.equal(featuresForMode(withStdin, 'docker').managedStdin, false);
  assert.equal(featuresForMode(options, 'native').managedStdin, false);
  assert.equal(featuresFromCapabilities({ managedStdin: true }).managedStdin, true);
  assert.equal(featuresFromCapabilities({}).managedStdin, false);
  assert.equal(featuresFromCapabilities(undefined).managedStdin, false);

  // 草稿默认关闭；PTY 的表单值不带该字段
  assert.equal(newWizardDraft().config.managedStdin, false);
  const draft = baseDraft('native', { config: { ...baseDraft().config, managedStdin: true } });
  assert.equal(configValueFromDraft('native', draft.config).managedStdin, true);
  assert.equal('managedStdin' in configValueFromDraft('pty', draft.config), false);
  assert.equal(
    configDraftFromValue('native', { mode: 'native', startCommand: '/game', managedStdin: true }, newWizardDraft().config)
      .managedStdin,
    true,
  );
  assert.equal(
    configDraftFromValue('pty', { mode: 'pty', startCommand: '/game', managedStdin: true }, newWizardDraft().config)
      .managedStdin,
    false,
  );

  // 提交：节点声明能力时显式提交 true/false；旧节点、PTY 都不出现该字段
  const built = buildCreatePayload(draft, 'stdin-1', { options: withStdin, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.config.managedStdin, true);
  assert.equal(
    buildInstanceConfig('native', draft.config, featuresForMode(withStdin, 'native'), draft.workDir).managedStdin,
    true,
  );

  // 节点声明能力但未勾选：显式提交 false，表示明确不启用 / 清除
  const uncheckedConfig = { ...baseDraft().config, managedStdin: false };
  const unchecked = buildCreatePayload(
    baseDraft('native', { config: uncheckedConfig }),
    'stdin-2',
    { options: withStdin, nodeOs: 'linux' },
  );
  assert.equal(unchecked.payload.config.managedStdin, false);
  assert.equal(
    buildInstanceConfig('native', uncheckedConfig, featuresForMode(withStdin, 'native'), '/srv/gsm/instance-a1b2')
      .managedStdin,
    false,
  );

  const oldNode = buildCreatePayload(draft, 'stdin-3', { options, nodeOs: 'linux' });
  assert.equal('managedStdin' in oldNode.payload.config, false);

  const pty = baseDraft('pty', { config: { ...baseDraft().config, startCommand: '/bin/sh', managedStdin: true } });
  const ptyBuilt = buildCreatePayload(pty, 'stdin-4', { options: withStdin, nodeOs: 'linux' });
  assert.equal('managedStdin' in ptyBuilt.payload.config, false);
  assert.equal(
    'managedStdin' in buildInstanceConfig('pty', pty.config, featuresForMode(withStdin, 'pty'), pty.workDir),
    false,
  );

  // 编辑：已有配置经表单往返保留勾选；旧节点不声明能力时开关不显示
  const saved = { mode: 'native', startCommand: '/game', managedStdin: true };
  const editDraft = configDraftFromValue('native', saved, newWizardDraft().config);
  assert.equal(editDraft.managedStdin, true);
  assert.equal(configValueFromDraft('native', editDraft).managedStdin, true);
  assert.equal(featuresForMode(options, 'native').managedStdin, false);
});

test('创建载荷：成员 ID 必须是数字，PTY 停止输入在顶层，目录视图只在预览时提交', () => {
  const draft = baseDraft('native', {
    memberIds: ['12', '34'],
    // DatePicker 的 Date 以本地字段承载北京时间墙上时刻：2026-12-20 08:00 北京时间
    expiresAt: new Date(2026, 11, 20, 8, 0, 0),
    autoDelete: true,
    deleteAfterDays: '3',
  });
  const built = buildCreatePayload(draft, 'req-1', {
    options,
    nodeOs: 'linux',
    now: new Date('2026-12-08T00:00:00Z'),
  });
  assert.equal(built.ok, true);
  assert.equal(built.payload.requestId, 'req-1');
  assert.equal(built.payload.mode, 'native');
  assert.deepEqual(built.payload.assignment.memberIds, [12, 34]);
  assert.equal(built.payload.assignment.expiresAt, '2026-12-20T00:00:00.000Z');
  assert.equal(built.payload.assignment.autoDelete, true);
  assert.equal(built.payload.assignment.deleteAfterDays, 3);
  assert.equal(built.payload.directoryView, undefined);
  assert.equal(built.payload.stopInput, undefined);

  // 北京时间跨日：00:30 北京时间对应前一天的 16:30 UTC，不能按浏览器本地时区直接 toISOString
  const crossDay = buildCreatePayload(
    baseDraft('native', { expiresAt: new Date(2026, 11, 20, 0, 30, 0) }),
    'req-cross-day',
    { options, nodeOs: 'linux', now: new Date('2026-12-19T00:00:00Z') },
  );
  assert.equal(crossDay.ok, true);
  assert.equal(crossDay.payload.assignment.expiresAt, '2026-12-19T16:30:00.000Z');

  const pty = baseDraft('pty', {
    config: { ...baseDraft().config, startCommand: '/bin/sh', cols: '120', rows: '30', stopInput: 'stop\n' },
  });
  const ptyBuilt = buildCreatePayload(pty, 'req-2', { options, nodeOs: 'linux' });
  assert.equal(ptyBuilt.ok, true);
  assert.equal(ptyBuilt.payload.stopInput, 'stop\n');
  assert.equal(typeof ptyBuilt.payload.assignment.autoDelete, 'boolean');
  assert.equal(ptyBuilt.payload.assignment.expiresAt, null);
  assert.equal(ptyBuilt.payload.assignment.deleteAfterDays, 0);

  const noStopInput = buildCreatePayload(pty, 'req-2b', {
    options: {
      ...options,
      byMode: { ...options.byMode, pty: { ...options.byMode.pty, gracefulStop: false } },
    },
    nodeOs: 'linux',
  });
  assert.equal(noStopInput.ok, true);
  assert.equal(noStopInput.payload.stopInput, undefined, '节点未声明正常停止能力时不提交停止输入');

  const preview = draftWithPreviewWorkDir(baseDraft('native'), '/game/data', 'gen-9');
  const previewBuilt = buildCreatePayload(preview, 'req-3', { options, nodeOs: 'linux' });
  assert.equal(previewBuilt.ok, true);
  assert.equal(previewBuilt.payload.directoryView, 'file');
  assert.equal(previewBuilt.payload.directoryGeneration, 'gen-9');
  assert.equal(previewBuilt.payload.workDir, '/game/data');
  assert.equal(previewBuilt.payload.createDirectory, false);

  const invalidMember = buildCreatePayload(baseDraft('native', { memberIds: ['abc'] }), 'req-4', {
    options,
    nodeOs: 'linux',
  });
  assert.equal(invalidMember.ok, false);
  assert.match(invalidMember.errors['memberIds.0'], /用户 ID/);

  const duplicateMember = buildCreatePayload(baseDraft('native', { memberIds: ['3', '3'] }), 'req-5', {
    options,
    nodeOs: 'linux',
  });
  assert.equal(duplicateMember.ok, false);
  assert.match(duplicateMember.errors.memberIds, /不能重复/);

  const noOptions = buildCreatePayload(baseDraft('native'), 'req-6', { nodeOs: 'linux' });
  assert.equal(noOptions.ok, false);
  assert.match(noOptions.errors.nodeId, /能力尚未读取/);
});

test('分步校验：节点/方式/目录/配置/期限逐项拦截，分配未设限额只提示', () => {
  assert.deepEqual(validateWizardStep(1, baseDraft(), { options }), {});
  assert.match(
    validateWizardStep(1, { ...baseDraft(), nodeId: '' }, { options }).nodeId,
    /选择一个节点/,
  );
  assert.match(
    validateWizardStep(2, baseDraft('native'), { options: { ...options, modes: ['docker'] } }).mode,
    /未提供/,
  );
  assert.deepEqual(validateWizardStep(2, baseDraft('native'), { options: { ...options, modes: ['native'] } }), {});
  assert.match(
    validateWizardStep(3, { ...baseDraft(), workDir: 'relative' }, { options, nodeOs: 'linux' }).workDir,
    /绝对路径/,
  );
  assert.match(
    validateWizardStep(
      3,
      { ...baseDraft(), workDirSource: 'preview', directoryGeneration: '' },
      { options, nodeOs: 'linux' },
    ).workDir,
    /授权代次/,
  );

  const past = new Date('2020-01-01T00:00:00Z');
  const future = new Date(Date.now() + 86_400_000);
  assert.match(
    validateWizardStep(
      5,
      baseDraft('native', { expiresAt: past, autoDelete: true, deleteAfterDays: '0' }),
      { options, now: new Date() },
    ).expiresAt,
    /晚于当前时间/,
  );
  const autoDeleteErrors = validateWizardStep(
    5,
    baseDraft('native', { expiresAt: future, autoDelete: true, deleteAfterDays: '0' }),
    { options, now: new Date() },
  );
  assert.match(autoDeleteErrors.deleteAfterDays, /整数天/);
  assert.equal(
    validateWizardStep(5, baseDraft('native', { expiresAt: future, autoDelete: true, deleteAfterDays: '7' }), {
      options,
      now: new Date(),
    }).autoDelete,
    undefined,
  );

  assert.equal(
    assignmentWithoutLimits(baseDraft('native', { memberIds: ['3'] })),
    true,
  );
  assert.equal(
    assignmentWithoutLimits(
      baseDraft('native', {
        memberIds: ['3'],
        config: { ...baseDraft().config, taskLimit: '2' },
      }),
    ),
    false,
  );
  assert.equal(assignmentWithoutLimits(baseDraft('pty', { memberIds: ['3'] })), false);
});

test('停止命令：创建、编辑、旧节点和 UTF-8 转换边界', () => {
  assert.equal(validateStopInput(''), undefined);
  assert.equal(validateStopInput('stop\r\n'), undefined);
  assert.equal(validateStopInput('x'.repeat(4095)), undefined);
  assert.equal(validateStopInput('x'.repeat(4095) + '\r'), undefined);
  assert.match(validateStopInput('x'.repeat(4096)), /4096 字节/);
  assert.match(validateStopInput('x'.repeat(4095) + '\r\n'), /4096 字节/);
  assert.match(validateStopInput('x\0'), /空字符/);
  assert.equal(validateStopInput('中'.repeat(1365)), undefined);
  assert.match(validateStopInput('中'.repeat(1366)), /4096 字节/);

  const draft = dockerDraft();
  draft.config.stopInput = 'stop\r\n';
  const built = buildCreatePayload(draft, 'docker-stop', { options, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.stopInput, 'stop\r\n');
  assert.equal(built.payload.config.stopInput, undefined);
  const oldOptions = { ...options, byMode: { ...options.byMode, docker: { ...options.byMode.docker, stopInput: false } } };
  assert.equal(featuresForMode(oldOptions, 'docker').stopInput, false);
  assert.match(buildCreatePayload(draft, 'old', { options: oldOptions, nodeOs: 'linux' }).errors.stopInput, /不支持/);
  draft.config.stopInput = '';
  const oldBuilt = buildCreatePayload(draft, 'old', { options: oldOptions, nodeOs: 'linux' });
  assert.equal(oldBuilt.ok, true);
  assert.equal(oldBuilt.payload.stopInput, undefined);

  assert.equal(validateEditStopInput('stop', 'stop', false), undefined);
  assert.match(validateEditStopInput('x\0', 'x\0', false), /空字符/);
  assert.match(validateEditStopInput('x'.repeat(4096), 'x'.repeat(4096), false), /4096 字节/);
  assert.equal(validateEditStopInput('', 'stop', false), undefined);
  assert.match(validateEditStopInput('quit', 'stop', false), /保留原命令、清空/);
  assert.match(validateEditStopInput('stop', '', false), /不支持/);
  assert.equal(validateEditStopInput('quit', 'stop', true), undefined);
  assert.equal(editStopInputValue('docker', 'stop\r\n'), 'stop\r\n');
  assert.equal(JSON.stringify({ stopInput: editStopInputValue('docker', '') }), '{"stopInput":""}');
  assert.equal(editStopInputValue('pty', ''), '');
  assert.equal(editStopInputValue('native', 'stop'), undefined);
});

test('切换方式/节点：清除不适用值，保留可复用名称与程序', () => {
  const native = baseDraft('native', { config: { ...baseDraft().config, stopInput: 'x' } });
  const pty = draftWithMode(native, 'pty');
  assert.equal(pty.mode, 'pty');
  assert.equal(pty.config.startCommand, '/opt/game/server --port 25565');
  assert.equal(pty.name, '生存服');

  const docker = draftWithMode({ ...pty, config: { ...pty.config, stopInput: 'pty stop' } }, 'docker');
  assert.equal(docker.config.stopInput, '');
  const dockerWithStop = { ...docker, config: { ...docker.config, stopInput: 'docker stop', cpuCores: '0 2' } };
  assert.equal(draftWithMode(dockerWithStop, 'docker').config.stopInput, 'docker stop');
  assert.equal(draftWithMode(dockerWithStop, 'pty').config.stopInput, '');
  assert.equal(draftWithNode(dockerWithStop).config.stopInput, '');
  // 核心绑定按节点运行时能力声明，换节点不带旧值
  assert.equal(draftWithNode(dockerWithStop).config.cpuCores, '');

  const reset = draftWithNode(native);
  assert.equal(reset.nodeId, '');
  assert.equal(reset.mode, '');
  assert.equal(reset.workDir, '');
  assert.equal(reset.name, '生存服');
  assert.equal(reset.config.startCommand, '/opt/game/server --port 25565');

  const suggested = draftWithSuggestedWorkDir(newWizardDraft(), options, true);
  assert.equal(suggested.workDir, '/srv/gsm/instance-a1b2');
  assert.equal(suggested.workDirView, 'host');
  assert.equal(suggested.createDirectory, true);
  assert.equal(suggested.workDirSource, 'suggested');
  const suggestedFile = draftWithSuggestedWorkDir(
    { ...newWizardDraft(), workDirView: 'file' },
    virtualOptions,
    true,
  );
  assert.equal(suggestedFile.workDir, '/req-virtual');
  assert.equal(suggestedFile.workDirView, 'file');
  assert.equal(suggestedFile.directoryGeneration, 'gen-root-1');
});

test('建议目录预填：无目录能力也填真实值，手填/清空/预览不被刷新覆盖', () => {
  const noBinding = { ...options, directoryBinding: false };
  const filled = draftWithDirectoryOptions(newWizardDraft(), options);
  assert.equal(filled.workDir, '/srv/gsm/instance-a1b2');
  assert.equal(filled.workDirSource, 'suggested');
  assert.equal(filled.createDirectory, true, '有能力时默认勾选提交时创建');

  const filledNoBinding = draftWithDirectoryOptions(newWizardDraft(), noBinding);
  assert.equal(filledNoBinding.workDir, '/srv/gsm/instance-a1b2', '没有绑定能力也必须预填真实建议值');
  assert.equal(filledNoBinding.createDirectory, false, '没有能力时不默认勾选创建');

  const manual = {
    ...newWizardDraft(),
    workDir: '/root/Code/test/existing',
    workDirSource: 'manual',
    createDirectory: true,
  };
  assert.deepEqual(draftWithDirectoryOptions(manual, options), manual);
  const cleared = { ...newWizardDraft(), workDir: '', workDirSource: 'manual' };
  assert.equal(draftWithDirectoryOptions(cleared, options).workDir, '');
  const preview = draftWithPreviewWorkDir(newWizardDraft(), '/game/data', 'gen-1');
  assert.deepEqual(draftWithDirectoryOptions(preview, options), preview);

  const stale = {
    ...newWizardDraft(),
    workDir: '/srv/gsm/instance-old',
    workDirSource: 'suggested',
    createDirectory: false,
  };
  const paired = draftWithDirectoryOptions(stale, {
    ...options,
    requestId: 'req-2',
    suggestedPath: '/srv/gsm/instance-new',
  });
  assert.equal(paired.workDir, '/srv/gsm/instance-new', '重新读取能力后改用同一请求生成的新建议路径');
  assert.equal(paired.createDirectory, true);

  const unchecked = {
    ...newWizardDraft(),
    workDir: '/srv/gsm/instance-a1b2',
    workDirSource: 'suggested',
    createDirectory: false,
  };
  assert.equal(
    draftWithDirectoryOptions(unchecked, options).createDirectory,
    false,
    '同一路径重读保留用户取消的勾选',
  );
  assert.equal(
    draftWithDirectoryOptions({ ...unchecked, createDirectory: true }, noBinding).createDirectory,
    false,
    '能力失效后不保留创建勾选',
  );
});

test('Linux 授权根：/ 路径、段级映射与代次降级', () => {
  const root = directoryRootOf(virtualOptions);
  assert.deepEqual(root, {
    virtualRoot: '/',
    hostRoot: '/srv/gsm-root',
    generation: 'gen-root-1',
  });
  assert.equal(directoryRootOf({ ...virtualOptions, os: 'windows' }), undefined);
  assert.equal(directoryRootOf({ ...virtualOptions, directoryGeneration: '' }), undefined);
  assert.equal(directoryRootOf({ ...virtualOptions, fileRoot: '/other' }), undefined);
  assert.equal(directoryRootOf({ ...virtualOptions, hostBasePath: '' }), undefined);
  assert.equal(suggestedFilePathOf(virtualOptions), '/req-virtual');
  assert.equal(suggestedFilePathOf({ ...virtualOptions, suggestedFilePath: '/a//b' }), undefined);
  // 旧 suggestedPath 只作宿主建议，不能进入 file 建议
  assert.equal(suggestedWorkDirFor('file', virtualOptions), '/req-virtual');
  assert.equal(suggestedWorkDirFor('host', virtualOptions), '/srv/gsm-root/req-host');
  assert.equal(suggestedWorkDirFor('file', options), '');
  assert.equal(defaultDirectoryView(virtualOptions), 'file');
  assert.equal(defaultDirectoryView(options), 'host');

  // 段级映射：防前缀误判；根目录本身映射为 /
  assert.equal(virtualPathFromHost('/srv/gsm-root/world', '/srv/gsm-root'), '/world');
  assert.equal(virtualPathFromHost('/srv/gsm-root/world/sub', '/srv/gsm-root/'), '/world/sub');
  assert.equal(virtualPathFromHost('/srv/gsm-root', '/srv/gsm-root'), '/');
  assert.equal(virtualPathFromHost('/srv/gsm-root2/world', '/srv/gsm-root'), undefined);
  assert.equal(virtualPathFromHost('/srv/gsm-root-old', '/srv/gsm-root'), undefined);
  assert.equal(hostPathFromVirtual('/world/sub', '/srv/gsm-root'), '/srv/gsm-root/world/sub');
  assert.equal(hostPathFromVirtual('/', '/srv/gsm-root'), '/srv/gsm-root');
  assert.equal(hostPathFromVirtual('/../escape', '/srv/gsm-root'), undefined);
  assert.equal(virtualPathFromHost('/srv/gsm-root\\world', '/srv/gsm-root'), undefined);
  // 无法无损表达时不自动转换：尾随空格、重复分隔符、. 段都保持宿主路径。
  assert.equal(virtualPathFromHost('/srv/gsm-root/world ', '/srv/gsm-root'), undefined);
  assert.equal(virtualPathFromHost('/srv/gsm-root//world', '/srv/gsm-root'), undefined);
  assert.equal(virtualPathFromHost('/srv/gsm-root/./world', '/srv/gsm-root'), undefined);
  // 目录根尾随分隔符不代表目录名，允许映射
  assert.equal(virtualPathFromHost('/srv/gsm-root/world', '/srv/gsm-root/'), '/world');
  assert.equal(canonicalVirtualDirectory('/a/b/c'), '/a/b/c');
  assert.equal(canonicalVirtualDirectory('/a//b/./c'), undefined);
  assert.equal(canonicalVirtualDirectory('/a/../c'), undefined);
  assert.equal(canonicalVirtualDirectory('/a/'), undefined);
  // 宿主根前缀只提示不自动转换；相邻根目录不算命中
  assert.equal(looksLikeHostPath('/srv/gsm-root/world', '/srv/gsm-root'), true);
  assert.equal(looksLikeHostPath('/srv/gsm-root', '/srv/gsm-root'), true);
  assert.equal(looksLikeHostPath('/srv/gsm-root2/world', '/srv/gsm-root'), false);
  assert.equal(looksLikeHostPath('/world', '/srv/gsm-root'), false);
  assert.equal(looksLikeHostPath('', '/srv/gsm-root'), false);
  assert.equal(looksLikeHostPath('/srv/gsm-root/world', ''), false);

  // 授权根 / 不能直接作为实例或部署目录
  assert.match(validateVirtualDirectory('/'), /授权根 \/ 直接/);
  assert.match(validateVirtualDirectory('relative'), /\/ 开头/);
  assert.match(validateVirtualDirectory('/a/../b'), /上级目录/);
  assert.match(validateVirtualDirectory('/a\\b'), /反斜杠/);
  assert.match(validateVirtualDirectory('/a//b'), /重复的 \//);
  assert.match(validateVirtualDirectory('/a/ '), /首尾不能有空格/);
  assert.match(validateVirtualDirectory('/a/./b'), /\. 段/);
  assert.match(validateVirtualDirectory('/a/'), /不能以 \/ 结尾/);
  assert.equal(validateVirtualDirectory('/a/b'), undefined);

  // 新建议：/UUID + 当前代次；file 载荷显式携带代次与创建意图
  const filled = draftWithDirectoryOptions(newWizardDraft(), virtualOptions);
  assert.equal(filled.workDir, '/req-virtual');
  assert.equal(workDirViewOf(filled), 'file');
  assert.equal(filled.directoryGeneration, 'gen-root-1');
  const built = buildCreatePayload(
    {
      ...filled,
      nodeId: 'node-1',
      mode: 'native',
      name: '生存服',
      config: baseDraft().config,
    },
    'req-v',
    { options: virtualOptions, nodeOs: 'linux' },
  );
  assert.equal(built.ok, true);
  assert.equal(built.payload.workDir, '/req-virtual');
  assert.equal(built.payload.directoryView, 'file');
  assert.equal(built.payload.directoryGeneration, 'gen-root-1');
  assert.equal(built.payload.createDirectory, true);

  // 代次变化后旧草稿不能继续提交
  const stale = { ...filled, directoryGeneration: 'gen-root-0' };
  assert.match(
    validateWizardStep(3, stale, { options: virtualOptions, nodeOs: 'linux' }).workDir,
    /代次已变化/,
  );
  assert.equal(
    buildCreatePayload(stale, 'req-stale', { options: virtualOptions, nodeOs: 'linux' }).ok,
    false,
  );

  // 视图切换：根内互转；根外不冒充映射，回退建议路径
  const inside = {
    ...newWizardDraft(),
    workDir: '/srv/gsm-root/world',
    workDirSource: 'manual',
    workDirView: 'host',
  };
  const toFile = draftWithWorkDirView(inside, 'file', virtualOptions);
  assert.equal(toFile.draft.workDir, '/world');
  assert.equal(toFile.draft.workDirView, 'file');
  assert.equal(toFile.draft.directoryGeneration, 'gen-root-1');
  assert.equal(toFile.reset, false);
  assert.equal(toFile.notice, undefined);
  const toHost = draftWithWorkDirView(toFile.draft, 'host', virtualOptions);
  assert.equal(toHost.draft.workDir, '/srv/gsm-root/world');
  assert.equal(toHost.draft.workDirView, 'host');
  assert.equal(toHost.draft.directoryGeneration, undefined);
  assert.equal(toHost.notice, undefined);

  const outside = {
    ...newWizardDraft(),
    workDir: '/opt/other',
    workDirSource: 'manual',
    workDirView: 'host',
  };
  const fallback = draftWithWorkDirView(outside, 'file', virtualOptions);
  assert.equal(fallback.reset, true);
  assert.equal(fallback.draft.workDir, '/req-virtual');
  assert.equal(fallback.draft.workDirView, 'file');
  assert.match(fallback.notice ?? '', /不在当前授权根内/);
  // 授权根本身不能作为实例目录；同样回退建议路径
  const atRoot = {
    ...newWizardDraft(),
    workDir: '/srv/gsm-root',
    workDirSource: 'manual',
    workDirView: 'host',
  };
  const rootFallback = draftWithWorkDirView(atRoot, 'file', virtualOptions);
  assert.equal(rootFallback.reset, true);
  assert.equal(rootFallback.draft.workDir, '/req-virtual');
  assert.match(rootFallback.notice ?? '', /授权根本身/);

  // 代次不一致/缺少根时 file→host 不能把 / 字符串原样当宿主路径
  const staleFile = {
    ...newWizardDraft(),
    workDir: '/world',
    workDirSource: 'manual',
    workDirView: 'file',
    directoryGeneration: 'gen-old',
    createDirectory: true,
  };
  const staleHost = draftWithWorkDirView(staleFile, 'host', virtualOptions);
  assert.equal(staleHost.reset, true);
  assert.equal(staleHost.draft.workDir, '');
  assert.equal(staleHost.draft.createDirectory, false);
  assert.match(staleHost.notice ?? '', /代次/);

  const noRootFile = {
    ...newWizardDraft(),
    workDir: '/world',
    workDirSource: 'manual',
    workDirView: 'file',
    directoryGeneration: 'gen-9',
    createDirectory: true,
  };
  const noRootHost = draftWithWorkDirView(noRootFile, 'host', options);
  assert.equal(noRootHost.reset, true);
  assert.equal(noRootHost.draft.workDir, '');
  assert.equal(noRootHost.draft.createDirectory, false);
  assert.match(noRootHost.notice ?? '', /无法核实/);

  const windowsFile = {
    ...newWizardDraft(),
    workDir: 'C:\\GSM\\world',
    workDirSource: 'manual',
    workDirView: 'file',
    directoryGeneration: 'gen-win',
  };
  const windowsHost = draftWithWorkDirView(windowsFile, 'host', { ...options, os: 'windows' });
  assert.equal(windowsHost.reset, true);
  assert.equal(windowsHost.draft.workDir, '');
  assert.match(windowsHost.notice ?? '', /无法核实/);

  // 共享切换逻辑直接回归：同一代次才映射，否则清空
  const direct = switchDirectoryView(
    { path: '/world', view: 'file', generation: 'gen-root-1' },
    'host',
    virtualOptions,
  );
  assert.equal(direct.path, '/srv/gsm-root/world');
  assert.equal(direct.reset, false);
  assert.equal(directoryViewSwitchNotice(direct), undefined);
  const directMissing = switchDirectoryView(
    { path: '/world', view: 'file', generation: 'gen-root-1' },
    'host',
    options,
  );
  assert.equal(directMissing.reset, true);
  assert.equal(directMissing.path, '');
  assert.match(directoryViewSwitchNotice(directMissing) ?? '', /无法核实/);
  const directLossy = switchDirectoryView(
    { path: '/a//b', view: 'file', generation: 'gen-root-1' },
    'host',
    virtualOptions,
  );
  assert.equal(directLossy.reset, true);
  assert.equal(directLossy.path, '');
  assert.match(directoryViewSwitchNotice(directLossy) ?? '', /无法可靠转换/);
  const directRoot = switchDirectoryView(
    { path: '/', view: 'file', generation: 'gen-root-1' },
    'host',
    virtualOptions,
  );
  assert.equal(directRoot.reset, true);
  assert.equal(directRoot.path, '');
  assert.match(directoryViewSwitchNotice(directRoot) ?? '', /授权根本身/);

  // 手填 file 路径不因 Options 刷新静默改绑代次
  const manual = draftWithManualWorkDirInput(staleFile, '/other');
  assert.equal(manual.directoryGeneration, 'gen-old');

  // 尾随空格等无法无损表达的旧宿主路径保持宿主路径，不自动映射
  assert.deepEqual(editableInstanceDirectory('/srv/gsm-root/old ', virtualOptions), {
    path: '/srv/gsm-root/old ',
    view: 'host',
  });
  assert.equal(instanceDirectoryDisplay('/srv/gsm-root/old ', virtualOptions).mapped, false);
  const trailingVirtual = {
    ...filled,
    nodeId: 'node-1',
    mode: 'native',
    name: '生存服',
    config: baseDraft().config,
    workDir: '/req-virtual ',
  };
  assert.match(
    validateWizardStep(3, trailingVirtual, { options: virtualOptions, nodeOs: 'linux' }).workDir,
    /首尾不能有空格/,
  );

  // 旧实例宿主路径映射；根外保持宿主视图
  assert.deepEqual(editableInstanceDirectory('/srv/gsm-root/old', virtualOptions), {
    path: '/old',
    view: 'file',
    generation: 'gen-root-1',
  });
  assert.deepEqual(editableInstanceDirectory('/opt/old', virtualOptions), {
    path: '/opt/old',
    view: 'host',
  });
  const display = instanceDirectoryDisplay('/srv/gsm-root/old', virtualOptions);
  assert.equal(display.path, '/old');
  assert.equal(display.hostPath, '/srv/gsm-root/old');
  assert.equal(display.mapped, true);
  assert.equal(instanceDirectoryDisplay('/opt/old', virtualOptions).outsideRoot, true);
  assert.equal(instanceDirectoryDisplay('/srv/gsm-root/old', options).mapped, false);
});

test('编辑只改预设：同代次 / 路径与宿主路径不算目录变化，换子路径算', () => {
  const initial = {
    gamePresetId: 'preset-a',
    name: '生存服',
    workDir: '/srv/gsm-root/game',
    createDirectory: false,
    config: { mode: 'native', startCommand: './run.sh' },
    stopInput: '',
    portChanges: [],
  };
  const sameHost = effectiveHostDirectory('/game', 'file', 'gen-root-1', virtualOptions);
  assert.equal(sameHost, '/srv/gsm-root/game');
  assert.deepEqual(
    presetEditDiff(initial, {
      ...initial,
      gamePresetId: 'preset-b',
      workDir: sameHost,
    }),
    { presetChanged: true, runtimeChanged: false, presetOnly: true },
  );
  const otherHost = effectiveHostDirectory('/other', 'file', 'gen-root-1', virtualOptions);
  assert.equal(otherHost, '/srv/gsm-root/other');
  assert.equal(
    presetEditDiff(initial, {
      ...initial,
      gamePresetId: 'preset-b',
      workDir: otherHost,
    }).presetOnly,
    false,
  );
  // 旧代次无法确认映射：按目录变化处理，不能静默当未变
  const staleHost = effectiveHostDirectory('/game', 'file', 'gen-root-0', virtualOptions);
  assert.equal(staleHost, undefined);
  assert.equal(
    presetEditDiff(initial, {
      ...initial,
      gamePresetId: 'preset-b',
      workDir: staleHost,
    }).presetOnly,
    false,
  );
  // 创建勾选基线为 false：仅勾选创建也算运行配置变化
  assert.equal(
    presetEditDiff(initial, {
      ...initial,
      gamePresetId: 'preset-b',
      workDir: sameHost,
      createDirectory: true,
    }).presetOnly,
    false,
  );
  // 宿主视图保持原字符串（含尾随空白）精确比较
  const spaced = { ...initial, workDir: '/srv/gsm-root/game ' };
  assert.equal(
    presetEditDiff(spaced, {
      ...spaced,
      gamePresetId: 'preset-b',
      workDir: effectiveHostDirectory('/srv/gsm-root/game ', 'host', undefined, virtualOptions),
    }).presetOnly,
    true,
  );
  // 未编辑的宿主目录原样提交，不静默去掉合法尾随空白；已编辑保持旧 trim
  assert.equal(submittedHostWorkDir('/srv/gsm-root/game ', '/srv/gsm-root/game '), '/srv/gsm-root/game ');
  assert.equal(submittedHostWorkDir('/srv/gsm-root/other ', '/srv/gsm-root/game '), '/srv/gsm-root/other');
});

test('编辑 Docker：同代次宿主路径按 manual 匹配既有 host 挂载', () => {
  const config = {
    mode: 'docker',
    image: 'local',
    startCommand: 'bash run.sh',
    ports: [],
    mounts: [{ source: '/srv/gsm-root/game', target: '/data' }],
  };
  const features = featuresForMode(virtualOptions, 'docker');
  assert.equal(
    validateEditConfig(config, '生存服', features, '/srv/gsm-root/game', 'manual').mounts,
    undefined,
  );
  assert.match(
    validateEditConfig(config, '生存服', features, '/game', 'preview').mounts,
    /工作目录/,
  );
});

test('无目录能力：建议目录与显式创建被拦下，手填已有路径可提交', () => {
  const noBinding = { ...options, directoryBinding: false };
  assert.match(
    validateWizardStep(3, baseDraft(), { options: noBinding, nodeOs: 'linux' }).workDir,
    /建议目录尚未创建/,
  );
  assert.equal(
    buildCreatePayload(baseDraft(), 'req-suggested', { options: noBinding, nodeOs: 'linux' }).ok,
    false,
    '不能默默提交未创建的建议目录',
  );

  const manual = {
    ...baseDraft(),
    workDir: '/root/Code/test/existing',
    workDirSource: 'manual',
    createDirectory: false,
  };
  assert.deepEqual(validateWizardStep(3, manual, { options: noBinding, nodeOs: 'linux' }), {});
  const allowed = buildCreatePayload(manual, 'req-manual', { options: noBinding, nodeOs: 'linux' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.payload.createDirectory, false);

  const manualCreate = { ...manual, createDirectory: true };
  assert.match(
    validateWizardStep(3, manualCreate, { options: noBinding, nodeOs: 'linux' }).workDir,
    /取消勾选/,
  );
  assert.equal(
    buildCreatePayload(manualCreate, 'req-manual-create', { options: noBinding, nodeOs: 'linux' }).ok,
    false,
    '用户显式勾选的创建不能在能力失效后悄悄改成已有路径',
  );

  const preview = draftWithPreviewWorkDir(baseDraft('native'), '/game/data', 'gen-9');
  assert.match(
    validateWizardStep(3, preview, { options: noBinding, nodeOs: 'linux' }).workDir,
    /目录预览/,
  );
  assert.deepEqual(validateWizardStep(3, baseDraft(), { options, nodeOs: 'linux' }), {});
  assert.deepEqual(
    validateWizardStep(3, baseDraft(), { nodeOs: 'linux' }),
    {},
    '能力尚未读取时不用目录能力误判步骤 3',
  );
});

test('创建操作：202 受理不是成功，needsReview 停止并保留核查', () => {
  assert.equal(operationOutcome({ id: 'op', status: 'pending' }).kind, 'pending');
  assert.equal(operationOutcome({ id: 'op', status: 'running' }).kind, 'pending');
  assert.deepEqual(operationOutcome({ id: 'op', status: 'completed', instanceId: 'i-1' }).kind, 'success');
  const noId = operationOutcome({ id: 'op', status: 'completed' });
  assert.equal(noId.kind, 'unknown');
  assert.match(noId.message, /不要按同名认领/);
  const review = operationOutcome({ id: 'op', status: 'needsReview', message: '节点结果未核实' });
  assert.equal(review.kind, 'unknown');
  assert.match(review.message, /重放需手动操作/);
  const failed = operationOutcome({
    id: 'op',
    status: 'failed',
    steps: [{ action: 'instance.save', status: 'failed', message: '镜像不存在' }],
  });
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /镜像不存在/);
  assert.equal(operationOutcome({ id: 'op', status: 'weird' }).kind, 'unknown');

  assert.equal(operationErrorText({ id: 'op', status: 'failed', message: '面板拒绝' }), '面板拒绝');
  assert.equal(operationErrorText({ id: 'op', status: 'failed' }), '操作失败，节点未给出原因');
  assert.equal(operationStepStatusMeta('leftUnchanged').label, '未改动');
  assert.equal(operationStepStatusMeta('needsReview').tone, 'amber');
  assert.equal(operationStepStatusMeta('something').known, false);

  assert.equal(isUncertainCreateStatus(0), true);
  assert.equal(isUncertainCreateStatus(500), true);
  assert.equal(isUncertainCreateStatus(502), true);
  assert.equal(isUncertainCreateStatus(400), false);
  assert.equal(isUncertainCreateStatus(409), false);
  assert.equal(shortInstanceId('short'), 'short');
  assert.match(shortInstanceId('0123456789abcdef'), /…/);
});

test('路由：实例列表两种角色可见，详情带实例 ID，管理页仍按角色拦截', () => {
  assert.deepEqual(resolveLocation('#/instances', 'user'), { route: 'instances' });
  assert.deepEqual(resolveLocation('#/instances', 'admin'), { route: 'instances' });
  assert.deepEqual(resolveLocation('#/instances/i-1', 'user'), {
    route: 'instances',
    instanceId: 'i-1',
  });
  assert.deepEqual(resolveLocation('#/instances/a%2Fb', 'admin'), {
    route: 'instances',
    instanceId: 'a/b',
  });
  assert.equal(locationHash({ route: 'instances', instanceId: 'a/b' }), '#/instances/a%2Fb');
  assert.equal(locationHash({ route: 'instances' }), '#/instances');
  assert.deepEqual(resolveLocation('#/nodes', 'user'), { route: 'dashboard' });
  assert.deepEqual(resolveLocation('#/users', 'user'), { route: 'dashboard' });
  assert.deepEqual(resolveLocation('#/unknown', 'admin'), { route: 'dashboard' });
  assert.deepEqual(resolveLocation('', 'admin'), { route: 'dashboard' });
});

test('真实契约：创建载荷字段、操作状态与目录/选项形状与 api/openapi.json 一致', () => {
  const openapi = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas = openapi.components.schemas;
  const create = schemas.InstanceCreateInput;
  assert.equal(create.additionalProperties, false);
  for (const key of ['requestId', 'nodeId', 'name', 'mode', 'workDir', 'createDirectory', 'config', 'assignment']) {
    assert.ok(create.required.includes(key), `创建输入必须包含 ${key}`);
  }
  assert.deepEqual(
    [...schemas.InstanceInitialAssignment.required].sort(),
    ['autoDelete', 'deleteAfterDays', 'expiresAt', 'memberIds'],
  );
  assert.equal(schemas.InstanceInitialAssignment.properties.memberIds.items.type, 'integer');
  assert.deepEqual(schemas.InstanceInitialAssignment.properties.expiresAt.type, ['string', 'null']);

  const built = buildCreatePayload(baseDraft('native'), 'req-contract', {
    options,
    nodeOs: 'linux',
  });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.payload.assignment).sort(), [
    'autoDelete',
    'deleteAfterDays',
    'expiresAt',
    'memberIds',
  ]);
  assert.deepEqual(
    Object.keys(built.payload).filter((key) => !(key in create.properties)),
    [],
    '创建载荷不能带 openapi 未声明的字段',
  );

  const config = schemas.InstanceConfig;
  assert.equal(config.additionalProperties, false);
  const nativeConfig = buildInstanceConfig(
    'native',
    { ...newWizardDraft().config, startCommand: '/opt/server a', cpuMillicores: '500' },
    featuresForMode(options, 'native'),
    '/srv/gsm/x',
  );
  assert.deepEqual(
    Object.keys(nativeConfig).filter((key) => !(key in config.properties)),
    [],
  );
  const dockerConfig = buildInstanceConfig(
    'docker',
    dockerDraft().config,
    featuresForMode(options, 'docker'),
    '/srv/gsm/x',
  );
  assert.deepEqual(
    Object.keys(dockerConfig).filter((key) => !(key in config.properties)),
    [],
  );
  assert.deepEqual(
    Object.keys(dockerConfig.ports[0]).filter(
      (key) => !(key in schemas.InstancePort.properties),
    ),
    [],
  );
  assert.deepEqual(
    Object.keys(dockerConfig.mounts[0]).filter(
      (key) => !(key in schemas.InstanceMount.properties),
    ),
    [],
  );
  assert.equal(schemas.InstanceLimits.properties.memoryBytes.type, 'string');

  const optionsSchema = schemas.NodeInstanceOptions;
  for (const key of [
    'basePath',
    'hostBasePath',
    'directoryGeneration',
    'suggestedPath',
    'suggestedFilePath',
    'requestId',
    'modes',
    'directoryPreview',
    'directoryBinding',
    'limits',
    'udp',
    'env',
    'workingDir',
    'gracefulStop',
    'forceStop',
    'stopOnStdinEof',
    'images',
    'reasons',
    'os',
    'fileRoot',
    'byMode',
  ]) {
    assert.ok(optionsSchema.properties[key] !== undefined, `节点选项缺少 ${key}`);
  }
  assert.deepEqual(schemas.NodeInstanceDirectory.required.sort(), ['name', 'path']);
  assert.deepEqual(schemas.InstanceOperation.properties.status.enum, [
    'pending',
    'running',
    'needsReview',
    'completed',
    'failed',
  ]);
  assert.ok(schemas.InstanceOperationStep.properties.status.enum.includes('leftUnchanged'));
  assert.ok(schemas.InstanceView.required.includes('provider'));
  assert.ok(schemas.InstanceView.properties.expiryPending !== undefined);
  assert.ok(schemas.InstanceView.properties.gracefulStop !== undefined);
  assert.ok(schemas.InstanceView.properties.forceStop !== undefined);
  assert.equal(openapi.paths['/api/v1/nodes/{nodeId}/instance-options'].get !== undefined, true);
  assert.equal(openapi.paths['/api/v1/nodes/{nodeId}/instance-options'].put !== undefined, true);
  assert.equal(openapi.paths['/api/v1/nodes/{nodeId}/instance-directories'].get !== undefined, true);
  assert.equal(openapi.paths['/api/v1/instances'].post.responses['202'] !== undefined, true);
  assert.equal(openapi.paths['/api/v1/instance-operations/{op}'].get !== undefined, true);

  const listGet = openapi.paths['/api/v1/instances'].get;
  const queryParams = Object.fromEntries((listGet.parameters ?? []).map((p) => [p.name, p]));
  assert.equal(queryParams.page?.in, 'query');
  assert.equal(queryParams.pageSize?.in, 'query');
  assert.equal(queryParams.pageSize?.schema?.default, 20);
  assert.equal(queryParams.query?.in, 'query');
  assert.equal(queryParams.status?.in, 'query');
  assert.equal(queryParams.nodeId?.in, 'query');
  assert.equal(queryParams.nodeId?.schema?.type, 'string');
  // 界面可选的状态筛选值必须与契约枚举逐项一致，顺序不限
  assert.deepEqual(
    [...schemas.InstanceListStatusFilter.enum].sort(),
    INSTANCE_STATUS_FILTER_OPTIONS.map((option) => option.value).sort(),
  );
  assert.equal(queryParams.status?.schema?.$ref, '#/components/schemas/InstanceListStatusFilter');
  assert.deepEqual([...schemas.InstanceListNode.required].sort(), ['id', 'name']);
  assert.deepEqual(
    [...schemas.InstanceListPage.required].sort(),
    ['instances', 'nodes', 'page', 'pageSize', 'summary', 'total', 'totalPages'],
  );
  assert.deepEqual(
    [...schemas.InstanceListSummary.required].sort(),
    ['other', 'running', 'stopped', 'total'],
  );
});

test('后端分页与搜索归整：区间文案、状态汇总兜底与末页删除回退', () => {
  const normalized = normalizeInstanceListPage(
    {
      instances: [{ id: 'a', nodeId: 'n1', name: '服一', mode: 'native', state: 'running' }],
      page: 2,
      pageSize: 20,
      total: 21,
      totalPages: 2,
      query: '  服一  ',
      summary: { total: 21, running: 10, stopped: 8, other: 3 },
    },
    1,
    20,
  );
  assert.equal(normalized.page, 2);
  assert.equal(normalized.pageSize, 20);
  assert.equal(normalized.total, 21);
  assert.equal(normalized.totalPages, 2);
  assert.equal(normalized.query, '服一');
  assert.deepEqual(normalized.summary, { total: 21, running: 10, stopped: 8, other: 3 });

  // 缺省 summary 时不将未知实例猜成已停止
  const fallback = normalizeInstanceListPage(
    { instances: [{ id: 'a', nodeId: 'n1', name: '服一', mode: 'native', state: 'unknown' }] },
    1,
    20,
  );
  assert.deepEqual(fallback.summary, { total: 1, running: 0, stopped: 0, other: 1 });
  assert.equal(fallback.totalPages, 1);

  assert.equal(instancePageRangeText(1, 20, 20, 42), '第 1–20 项，共 42 项');
  assert.equal(instancePageRangeText(2, 20, 5, 25), '第 21–25 项，共 25 项');
  assert.equal(instancePageRangeText(1, 20, 0, 0), '共 0 项');

  assert.equal(resolveOutOfRangePage(1, 0, 0), undefined);
  assert.equal(resolveOutOfRangePage(2, 0, 0), 1);
  assert.equal(resolveOutOfRangePage(3, 2, 0), 2);
  assert.equal(resolveOutOfRangePage(2, 2, 5), undefined);
});

test('实例列表请求路径：只带非空的筛选条件，节点按编号而不是名称', () => {
  assert.equal(instanceListPath({}), '/api/v1/instances');
  assert.equal(instanceListPath({ status: '', nodeId: '  ' }), '/api/v1/instances');
  assert.equal(
    instanceListPath({ page: 2, pageSize: 50, query: ' mc ', status: 'running', nodeId: ' node-1 ' }),
    '/api/v1/instances?page=2&pageSize=50&query=mc&status=running&nodeId=node-1',
  );
  // 特殊字符被编码，不会拼成额外的查询参数
  assert.equal(
    instanceListPath({ nodeId: 'a&status=stopped' }),
    '/api/v1/instances?nodeId=a%26status%3Dstopped',
  );
});

test('状态筛选项：值与中文名一一对应，未识别值原样返回', () => {
  const values = INSTANCE_STATUS_FILTER_OPTIONS.map((option) => option.value);
  assert.equal(new Set(values).size, values.length);
  assert.equal(new Set(INSTANCE_STATUS_FILTER_OPTIONS.map((option) => option.label)).size, values.length);
  for (const value of values) {
    assert.equal(isInstanceStatusFilter(value), true, value);
    assert.notEqual(instanceStatusFilterLabel(value), value, value);
  }
  assert.equal(isInstanceStatusFilter(''), false);
  assert.equal(isInstanceStatusFilter('Running'), false);
  assert.equal(isInstanceStatusFilter('__all__'), false);
  assert.equal(instanceStatusFilterLabel('running'), '运行中');
  assert.equal(instanceStatusFilterLabel('nodeOffline'), '节点离线');
  assert.equal(instanceStatusFilterLabel('mystery'), 'mystery');
});

test('节点筛选项：已选节点失去实例后仍可见，只有一个节点时不显示', () => {
  const nodes = [
    { id: 'n-1', name: '上海机房' },
    { id: 'n-2', name: '北京机房' },
  ];
  assert.deepEqual(nodeFilterOptions(nodes, ''), [
    { value: 'n-1', label: '上海机房' },
    { value: 'n-2', label: '北京机房' },
  ]);
  assert.deepEqual(nodeFilterOptions(nodes, 'n-2'), nodeFilterOptions(nodes, ''));
  const stale = nodeFilterOptions(nodes, 'node-gone-0123456789');
  assert.equal(stale.length, 3);
  assert.equal(stale[2].value, 'node-gone-0123456789');
  assert.match(stale[2].label, /当前无可访问实例/);

  assert.equal(showNodeFilter([], ''), false);
  assert.equal(showNodeFilter([nodes[0]], ''), false);
  assert.equal(showNodeFilter(nodes, ''), true);
  // 已选择节点时，即使只剩一个或没有选项也要能看见并清除
  assert.equal(showNodeFilter([nodes[0]], 'n-1'), true);
  assert.equal(showNodeFilter([], 'n-1'), true);
});

test('搜索与筛选的条件文案', () => {
  assert.equal(isInstanceListFiltered({ query: '', status: '', nodeId: '' }), false);
  assert.equal(isInstanceListFiltered({ query: '  ', status: '', nodeId: '' }), false);
  assert.equal(isInstanceListFiltered({ query: 'a', status: '', nodeId: '' }), true);
  assert.equal(isInstanceListFiltered({ query: '', status: 'running', nodeId: '' }), true);
  assert.equal(isInstanceListFiltered({ query: '', status: '', nodeId: 'n-1' }), true);
  assert.equal(
    describeInstanceListConditions({ query: ' mc ', status: 'stopped', nodeName: '上海机房' }),
    '关键词「mc」、状态「已停止」、节点「上海机房」',
  );
  assert.equal(
    describeInstanceListConditions({ query: '', status: 'nodeOffline', nodeName: '' }),
    '状态「节点离线」',
  );
});

test('列表响应的节点选项：去重、补名称，缺省时为空数组', () => {
  const page = normalizeInstanceListPage(
    {
      instances: [],
      nodes: [
        { id: ' n-1 ', name: ' 上海机房 ' },
        { id: 'n-1', name: '重复' },
        { id: 'n-2', name: '   ' },
        { id: '', name: '无编号' },
        { name: '缺编号' },
        null,
      ],
    },
    1,
    20,
  );
  assert.deepEqual(page.nodes, [
    { id: 'n-1', name: '上海机房' },
    { id: 'n-2', name: 'n-2' },
  ]);
  assert.deepEqual(normalizeInstanceListPage({ instances: [] }, 1, 20).nodes, []);
  assert.deepEqual(normalizeInstanceListPage({ instances: [], nodes: 'bad' }, 1, 20).nodes, []);
  assert.deepEqual(normalizeInstanceListPage(undefined, 1, 20).nodes, []);
});

const coreOptions = {
  ...options,
  byMode: {
    native: { ...options.byMode.native, cpuCores: true },
    pty: { ...options.byMode.pty },
    docker: { ...options.byMode.docker, cpuCores: true, networkMode: true },
  },
};

test('CPU 核心：空格分隔解析、去重升序与非法项', () => {
  assert.deepEqual(parseCpuCoresText(''), { ok: true });
  assert.deepEqual(parseCpuCoresText('   '), { ok: true });
  assert.deepEqual(parseCpuCoresText('0'), { ok: true, cores: [0] });
  assert.deepEqual(parseCpuCoresText('0 2 4'), { ok: true, cores: [0, 2, 4] });
  // 空格、制表符与重复项都应归整成升序去重结果
  assert.deepEqual(parseCpuCoresText(' 4\t2  2 0 '), { ok: true, cores: [0, 2, 4] });
  for (const bad of ['-1', '1.5', 'x', '0,y', '0 2 4a']) {
    const parsed = parseCpuCoresText(bad);
    assert.equal(parsed.ok, false, bad);
    assert.match(parsed.error, /非负整数/, bad);
  }
  // 服务端只接受 0–65535 的核心序号，超出范围在本地就说明
  assert.deepEqual(parseCpuCoresText('65535'), { ok: true, cores: [65535] });
  assert.match(parseCpuCoresText('65536').error, /0–65535/);
  assert.equal(cpuCoresLabel(undefined), '未绑定');
  assert.equal(cpuCoresLabel([]), '未绑定');
  assert.equal(cpuCoresLabel([0, 2]), '0、2');
  assert.equal(cpuCoresText([0, 2, 4]), '0 2 4');
  assert.equal(cpuCoresText(undefined), '');
  assert.equal(validateCpuCoresText('0 2', true), undefined);
  assert.match(validateCpuCoresText('0 x', true), /非负整数/);
  // 旧 Runner：字段不渲染也不提交，残留文本不阻塞提交
  assert.equal(validateCpuCoresText('', false), undefined);
  assert.equal(validateCpuCoresText('0 2', false), undefined);
});

test('CPU 核心提交：未填写省略，清空已绑定提交空数组，缺能力不提交', () => {
  assert.deepEqual(cpuCoresSubmission(undefined, ''), { ok: true });
  assert.deepEqual(cpuCoresSubmission([], ''), { ok: true });
  assert.deepEqual(cpuCoresSubmission([0, 1], ''), { ok: true, cores: [] });
  assert.deepEqual(cpuCoresSubmission([0, 1], '3 1'), { ok: true, cores: [1, 3] });

  assert.equal(featuresForMode(coreOptions, 'native').cpuCores, true);
  assert.equal(featuresForMode(coreOptions, 'docker').cpuCores, true);
  assert.equal(featuresForMode(coreOptions, 'pty').cpuCores, false);

  const draft = baseDraft('native', { config: { ...baseDraft().config, cpuCores: '0 2' } });
  const built = buildCreatePayload(draft, 'cores', { options: coreOptions, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.deepEqual(built.payload.config.cpuCores, [0, 2]);

  const emptyBuilt = buildCreatePayload(baseDraft('native'), 'cores', { options: coreOptions, nodeOs: 'linux' });
  assert.equal('cpuCores' in emptyBuilt.payload.config, false);

  // PTY 不适用：即使草稿里残留文本也不提交
  const ptyDraft = baseDraft('pty', { config: { ...baseDraft().config, cpuCores: '0 2' } });
  const ptyBuilt = buildCreatePayload(ptyDraft, 'cores', { options: coreOptions, nodeOs: 'linux' });
  assert.equal('cpuCores' in ptyBuilt.payload.config, false);

  // 节点未声明运行时能力：不显示也不提交，草稿里的文本不提交也不阻塞
  const oldDraft = baseDraft('native', { config: { ...baseDraft().config, cpuCores: '0 2' } });
  const oldErrors = validateConfigDraft(
    'native',
    oldDraft.name,
    oldDraft.config,
    featuresForMode(options, 'native'),
    oldDraft.workDir,
  );
  assert.equal(oldErrors.cpuCores, undefined);
  const oldBuilt = buildCreatePayload(baseDraft('native'), 'cores', { options, nodeOs: 'linux' });
  assert.equal('cpuCores' in oldBuilt.payload.config, false);

  // 编辑侧写回：解除绑定传空数组，写回不丢其他字段
  const edited = withCpuCores({ mode: 'docker', image: 'local', ports: [], mounts: [], networkMode: 'host', cpuCores: [0] }, []);
  assert.deepEqual(edited.cpuCores, []);
  assert.equal(edited.networkMode, 'host');
  assert.equal('cpuCores' in withCpuCores({ mode: 'native', startCommand: 'x', cpuCores: [2] }, undefined), false);
});

test('停止命令 ^C：独立一行转 Ctrl+C 控制码，行内不转换，长度按发送内容', () => {
  assert.equal(validateStopInput('^C'), undefined);
  assert.equal(stopInputSentText(''), '');
  assert.equal(stopInputSentText('^C'), '\u0003');
  assert.equal(stopInputSentText('^C\n'), '\u0003');
  assert.equal(stopInputSentText('quit'), 'quit\r');
  assert.equal(stopInputSentText('quit\n'), 'quit\r');
  assert.equal(stopInputSentText('stop\r\n'), 'stop\r');
  assert.equal(stopInputSentText('quit\n^C'), 'quit\r\u0003');
  assert.equal(stopInputSentText('^C\nquit\n'), '\u0003quit\r');
  // 行内与带空白的 ^C 不转换，按普通文本补回车
  assert.equal(stopInputSentText('say ^C please'), 'say ^C please\r');
  assert.equal(stopInputSentText(' ^C'), ' ^C\r');
  assert.equal(stopInputSentText('a^C'), 'a^C\r');
  // 单独的 CR 不是独立一行（文本框不会产生），与面板后端一致按普通文本发送
  assert.equal(stopInputSentText('^C\r'), '^C\r');
  assert.equal(stopInputSentText('a\rb'), 'a\rb\r');
  // 控制码只占 1 字节，不额外补回车
  assert.equal(utf8Length(stopInputSentText('^C')), 1);
  assert.equal(validateStopInput('x'.repeat(4095)), undefined);
  assert.match(validateStopInput('x'.repeat(4096)), /4096 字节/);

  // 前端原样提交，转换由面板后端按行完成
  const ptyDraft = baseDraft('pty', { config: { ...baseDraft().config, stopInput: 'say hi\n^C' } });
  const built = buildCreatePayload(ptyDraft, 'stop', { options, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.stopInput, 'say hi\n^C');
  assert.equal(editStopInputValue('pty', 'say hi\n^C'), 'say hi\n^C');
});

test('Docker 网络：能力声明时可选 bridge/host 并真实提交，host 与端口映射互斥', () => {
  assert.equal(featuresForMode(coreOptions, 'docker').networkMode, true);
  assert.equal(featuresForMode(options, 'docker').networkMode, false);
  assert.equal(featuresForMode(coreOptions, 'native').networkMode, false);

  // 展示口径：缺省等价 bridge；host 说明端口映射不生效；未识别值原样展示
  assert.equal(networkModeLabel(undefined), 'bridge（桥接网络，默认）');
  assert.equal(networkModeLabel('bridge'), 'bridge（桥接网络）');
  assert.equal(networkModeLabel('host'), 'host（主机网络，端口映射不生效）');
  assert.match(networkModeLabel('vlan'), /未识别的网络类型/);

  // 新建默认 bridge；节点声明能力时显式提交所选值
  const built = buildCreatePayload(dockerDraft(), 'net', { options: coreOptions, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.config.networkMode, 'bridge');

  const hostDraft = dockerDraft({
    config: { ...dockerDraft().config, ports: [], networkMode: 'host' },
  });
  const hostBuilt = buildCreatePayload(hostDraft, 'net', { options: coreOptions, nodeOs: 'linux' });
  assert.equal(hostBuilt.ok, true);
  assert.equal(hostBuilt.payload.config.networkMode, 'host');
  assert.deepEqual(hostBuilt.payload.config.ports, []);

  // host 与已有端口映射冲突：阻止提交、报出明确原因，端口行原样保留不静默丢弃
  const conflictDraft = dockerDraft({ config: { ...dockerDraft().config, networkMode: 'host' } });
  const conflict = buildCreatePayload(conflictDraft, 'net', { options: coreOptions, nodeOs: 'linux' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.errors.networkMode, /host 主机网络.*不允许端口映射/);
  assert.equal(conflictDraft.config.ports.length, 1);

  // 桥接仍可带端口
  const bridgePorts = buildCreatePayload(dockerDraft(), 'net', { options: coreOptions, nodeOs: 'linux' });
  assert.equal(bridgePorts.payload.config.ports.length, 1);

  // 节点未声明能力：不提交该字段，草稿残留的 host 不伪造提交、也不因此阻塞
  for (const draft of [hostDraft, conflictDraft]) {
    const legacy = buildCreatePayload(draft, 'net', { options, nodeOs: 'linux' });
    assert.equal(legacy.ok, true);
    assert.equal('networkMode' in legacy.payload.config, false);
  }

  // 编辑转换往返：已有 host 保留，切回 bridge 生效，原未设置时按 bridge 显示且不新增字段
  const savedHost = { mode: 'docker', image: 'local', ports: [], mounts: [], networkMode: 'host' };
  const fromHost = configDraftFromValue('docker', savedHost, newWizardDraft().config);
  assert.equal(fromHost.networkMode, 'host');
  assert.equal(configValueFromDraft('docker', fromHost).networkMode, 'host');
  const fromBridge = configDraftFromValue('docker', { ...savedHost, networkMode: 'bridge' }, fromHost);
  assert.equal(fromBridge.networkMode, 'bridge');
  assert.equal('networkMode' in configValueFromDraft('docker', fromBridge), false);
  const fromUnset = configDraftFromValue(
    'docker',
    { mode: 'docker', image: 'local', ports: [], mounts: [] },
    fromHost,
  );
  assert.equal(fromUnset.networkMode, 'bridge');
  assert.equal('networkMode' in configValueFromDraft('docker', fromUnset), false);
  assert.equal(buildInstanceConfig('docker', fromHost, featuresForMode(coreOptions, 'docker'), '/game').networkMode, 'host');
  assert.equal(
    'networkMode' in buildInstanceConfig('docker', fromHost, featuresForMode(options, 'docker'), '/game'),
    false,
  );

  // 编辑写回不丢网络类型；host 带端口时本窗口先拦截，桥接带端口放行
  assert.equal(withCpuCores(savedHost, [0, 2]).networkMode, 'host');
  assert.equal(withCpuCores(savedHost, undefined).networkMode, 'host');
  assert.match(
    validateDockerNetwork({ ...savedHost, ports: [{ containerPort: 25565 }] }),
    /host 主机网络.*不允许端口映射/,
  );
  assert.equal(validateDockerNetwork({ ...savedHost, ports: [] }), undefined);
  assert.equal(
    validateDockerNetwork({ mode: 'docker', image: 'local', ports: [{ containerPort: 25565 }], mounts: [] }),
    undefined,
  );
  assert.equal(validateDockerNetwork({ mode: 'native', startCommand: 'x' }), undefined);

  // 换节点回到默认 bridge，不把旧节点的 host 带过去
  assert.equal(draftWithNode(hostDraft).config.networkMode, 'bridge');
});

test('实例列表状态符号：正常只显示电源状态图标，维护异常切换异常图标并给悬停原因', () => {
  const running = instanceListStatusView({ status: 'normal', state: 'running', observedAt: '2026-12-08T04:00:00Z' });
  assert.equal(running.category, 'power');
  assert.equal(running.symbol, 'running');
  assert.equal(running.tone, 'green');
  assert.equal(running.title, '运行中');
  assert.match(running.detail, /2026-12-08 12:00:00/);

  const stopped = instanceListStatusView({ status: 'normal', state: 'stopped' });
  assert.equal(stopped.category, 'power');
  assert.equal(stopped.symbol, 'stopped');
  assert.equal(stopped.title, '已停止');

  const starting = instanceListStatusView({ status: 'normal', state: 'starting' });
  assert.equal(starting.category, 'power');
  assert.equal(starting.symbol, 'transitioning');
  assert.equal(starting.spin, true);

  const unknown = instanceListStatusView({ status: 'normal', state: 'unknown' });
  assert.equal(unknown.category, 'power');
  assert.equal(unknown.symbol, 'unknown');
  assert.match(unknown.detail, /不能当作已停止/);

  // 实例维护状态不正常：优先显示异常符号并带真实原因
  const offline = instanceListStatusView({ status: 'nodeOffline', state: 'running' });
  assert.equal(offline.category, 'anomaly');
  assert.equal(offline.symbol, 'anomaly-error');
  assert.equal(offline.title, '节点离线');
  assert.match(offline.detail, /节点离线/);
  assert.doesNotMatch(offline.detail, /当前进程：运行中/);

  const deployFailed = instanceListStatusView({
    status: 'deploymentFailed',
    state: 'stopped',
    deploymentError: 'SteamCMD 校验失败：磁盘空间不足',
  });
  assert.equal(deployFailed.category, 'anomaly');
  assert.equal(deployFailed.symbol, 'anomaly-error');
  assert.equal(deployFailed.title, '部署失败');
  assert.match(deployFailed.detail, /磁盘空间不足/);
  assert.match(deployFailed.detail, /当前进程：已停止/);

  const creating = instanceListStatusView({ status: 'creating', state: 'unknown' });
  assert.equal(creating.category, 'anomaly');
  assert.equal(creating.symbol, 'anomaly-working');
  assert.equal(creating.title, '创建中');

  const deleting = instanceListStatusView({ status: 'deleting', state: 'running' });
  assert.equal(deleting.category, 'anomaly');
  assert.equal(deleting.symbol, 'anomaly-error');
  assert.equal(deleting.title, '删除中');

  const pendingExpiry = instanceListStatusView({ status: 'normal', state: 'running', expiryPending: true });
  assert.equal(pendingExpiry.category, 'anomaly');
  assert.equal(pendingExpiry.symbol, 'anomaly-warning');
  assert.equal(pendingExpiry.title, '已到期，待停机');

  const needsReview = instanceListStatusView({ status: 'normal', state: 'stopped', operationStatus: 'needsReview' });
  assert.equal(needsReview.category, 'anomaly');
  assert.equal(needsReview.symbol, 'anomaly-warning');
  assert.equal(needsReview.title, '操作待核查');

  const procErr = instanceListStatusView({ status: 'normal', state: 'error' });
  assert.equal(procErr.category, 'anomaly');
  assert.equal(procErr.symbol, 'anomaly-error');
});

test('列表状态说明：可续跑的删除中实例提示继续清理，普通删除中不变', () => {
  const resumable = instanceListStatusView({
    status: 'deleting',
    deleting: true,
    canResumeDeletion: true,
    state: 'running',
  });
  assert.equal(resumable.category, 'anomaly');
  assert.equal(resumable.symbol, 'anomaly-error');
  assert.equal(resumable.title, '删除中');
  assert.match(resumable.detail, /继续清理/);
  assert.match(resumable.detail, /原实例定义已删除，不会重做/);
  assert.match(resumable.ariaLabel, /继续清理/);

  const plain = instanceListStatusView({ status: 'deleting', state: 'running' });
  assert.match(plain.detail, /删除操作进行中/);
  assert.doesNotMatch(plain.detail, /继续清理/);
  // 非布尔真值不开放续跑提示
  const loose = instanceListStatusView({ status: 'deleting', state: 'running', canResumeDeletion: 'true' });
  assert.doesNotMatch(loose.detail, /继续清理/);
  assert.match(loose.detail, /删除操作进行中/);
});

test('实例列表到期时间：有到期时间显示北京时间，没有则显示横杠 —', () => {
  const unset = instanceListExpiryView({ memberIds: [] }, true);
  assert.equal(unset.text, '—');
  assert.equal(unset.empty, true);
  assert.equal(unset.expired, false);
  assert.match(unset.tooltip, /不限期/);

  const active = instanceListExpiryView(
    { expiresAt: '2026-12-30T00:00:00Z', autoDelete: true, deleteAfterDays: 5, memberIds: [1, 2] },
    true,
    new Date('2026-12-24T00:00:00Z'),
  );
  assert.equal(active.text, '2026-12-30 08:00:00');
  assert.equal(active.empty, false);
  assert.equal(active.expired, false);
  assert.match(active.tooltip, /已分配给 2 个普通用户/);
  assert.match(active.tooltip, /到期后 5 天彻底删除/);

  const expired = instanceListExpiryView(
    { expiresAt: '2026-12-20T00:00:00Z' },
    false,
    new Date('2026-12-24T00:00:00Z'),
  );
  assert.equal(expired.text, '2026-12-20 08:00:00');
  assert.equal(expired.expired, true);
  assert.match(expired.tooltip, /已到期/);
});

test('实例列表一次性资源快照：仅运行中且支持资源时采样，缺失项不补 0', () => {
  assert.equal(
    instanceResourceKey({ id: 'inst-1', status: 'normal', state: 'running', resources: true, runId: 'run-9' }),
    'inst-1:run-9',
  );
  assert.equal(
    instanceResourceKey({ id: 'inst-1', status: 'normal', state: 'stopped', resources: true, runId: 'run-9' }),
    null,
  );
  assert.equal(
    instanceResourceKey({ id: 'inst-1', status: 'normal', state: 'running', resources: false, runId: 'run-9' }),
    null,
  );
  assert.equal(
    instanceResourceKey({ id: 'inst-1', status: 'nodeOffline', state: 'running', resources: true, runId: 'run-9' }),
    null,
  );
  assert.equal(
    instanceResourceKey({ id: 'inst-1', status: 'normal', state: 'running', resources: true, runId: '' }),
    null,
  );

  const summary = formatInstanceResourceSummary(
    {
      sampledAtUnixMs: Date.parse('2026-12-24T04:20:00Z'),
      cpuPercent: 35.6,
      memoryBytes: 512 * 1024 * 1024,
      memoryKind: 'cgroup_usage',
      taskCount: 24,
      taskKind: 'cgroup_tasks',
      rxBytes: 1024 * 1024,
      txBytes: 2048 * 1024,
      readBytes: 4096,
      writeBytes: 8192,
      limits: { cpuMillicores: null, memoryBytes: 2 * 1024 * 1024 * 1024, taskLimit: 128 },
    },
    'docker',
  );
  assert.ok(summary !== null);
  assert.equal(summary.cpu, '35.6%');
  assert.equal(summary.memory, '512 MiB / 2.0 GiB');
  assert.equal(summary.tasks, '24 / 128');
  assert.ok(summary.tooltipLines.some((line) => line.includes('不自动刷新')));
  assert.ok(summary.tooltipLines.some((line) => line.includes('网络累计')));
  assert.ok(summary.tooltipLines.some((line) => line.includes('块 I/O')));

  const emptySample = formatInstanceResourceSummary(
    {
      sampledAtUnixMs: null,
      cpuPercent: null,
      memoryBytes: null,
      memoryKind: '',
      taskCount: null,
      taskKind: '',
      rxBytes: null,
      txBytes: null,
      readBytes: null,
      writeBytes: null,
      limits: { cpuMillicores: null, memoryBytes: null, taskLimit: null },
    },
    'native',
  );
  assert.equal(emptySample, null);
});

test('分配实例弹窗纯逻辑：可输入多选、封禁禁用、选择后才展示已分配列表', () => {
  const page1 = [
    { id: 10, username: 'alice', banned: false },
    { id: 11, username: 'bob', banned: true },
  ];
  const merged = mergeUsersById(
    page1,
    [
      { id: 11, username: 'bob', banned: true },
      { id: 12, username: 'charlie', banned: false },
    ],
    false,
  );
  assert.deepEqual(
    merged.map((user) => user.id),
    [10, 11, 12],
  );

  // 未选任何用户时，已分配列表为空
  assert.deepEqual(resolveAssignedMembers(merged, []), []);

  const options = buildAssignableOptions(merged, ['10', '99']);
  const bob = options.find((item) => item.value === '11');
  assert.equal(bob?.disabled, true);
  assert.match(bob?.label ?? '', /已封禁/);
  const missing = options.find((item) => item.value === '99');
  assert.equal(missing?.missing, true);
  assert.equal(missing?.disabled, false);

  assert.equal(filterAssignableOption('ALI', options[0]), true);
  assert.equal(filterAssignableOption('char', options[0]), false);
  assert.equal(filterAssignableOption('10', options[0]), true);

  assert.deepEqual(normalizeSelectedMemberIds(['10', '12', '10', '']), ['10', '12']);
  const assigned = resolveAssignedMembers(merged, ['10', '99']);
  assert.deepEqual(assigned, [
    { id: '10', displayName: 'alice', banned: false, missing: false },
    { id: '99', displayName: '未核实账号 #99', banned: false, missing: true },
  ]);
  assert.deepEqual(removeAssignedMember(['10', '99'], '10'), ['99']);
});

test('实例列表平台图标判定：Steam 独有 marketGameId 优先，我的世界按游戏预设识别，不按实例名称猜测', () => {
  // Steam 部署独有标识：steam:<key>（大小写不敏感，带/不带显示名）
  const palworld = instanceListPlatformView({
    marketGameId: 'steam:Palworld',
    marketGameName: 'Palworld',
  });
  assert.equal(palworld.platform, 'steam');
  assert.equal(palworld.label, 'Steam');
  assert.equal(palworld.tooltip, 'Steam · Palworld');
  assert.equal(palworld.ariaLabel, 'Steam 平台：Palworld');

  const steamNoName = instanceListPlatformView({ marketGameId: 'STEAM:cs2' });
  assert.equal(steamNoName.platform, 'steam');
  assert.equal(steamNoName.tooltip, 'Steam 部署实例');

  // Steam 部署的 Terraria 同时绑定内置 Terraria 预设时仍归属 Steam
  const steamTerraria = instanceListPlatformView({
    marketGameId: 'steam:Terraria',
    marketGameName: 'Terraria',
    gamePresetId: 'builtin:terraria',
    gamePreset: { id: 'builtin:terraria', source: 'builtin', typeName: 'Terraria', displayName: 'Terraria' },
  });
  assert.equal(steamTerraria.platform, 'steam');
  assert.equal(steamTerraria.tooltip, 'Steam · Terraria');

  // 非 steam: 前缀或空后缀的 marketGameId 不能误判为 Steam
  assert.equal(instanceListPlatformView({ marketGameId: 'steam:' }).platform, 'generic');
  assert.equal(instanceListPlatformView({ marketGameId: 'other:demo' }).platform, 'generic');

  // 全部 19 个内置我的世界相关预设（含 Java / 模组 / 插件 / 代理 / MCDR / 基岩版）均识别为我的世界
  const builtinMinecraftIds = [
    'builtin:minecraft-java',
    'builtin:bukkit',
    'builtin:spigot',
    'builtin:paper',
    'builtin:folia',
    'builtin:leaves',
    'builtin:pufferfish',
    'builtin:purpur',
    'builtin:forge',
    'builtin:neoforge',
    'builtin:fabric',
    'builtin:sponge',
    'builtin:mohist',
    'builtin:bungeecord',
    'builtin:velocity',
    'builtin:geyser',
    'builtin:mcdr',
    'builtin:minecraft-bedrock',
    'builtin:bds',
  ];
  for (const presetId of builtinMinecraftIds) {
    const view = instanceListPlatformView({ gamePresetId: presetId });
    assert.equal(view.platform, 'minecraft', `${presetId} 应识别为我的世界平台`);
    assert.equal(view.label, '我的世界');
  }

  // 带预设摘要时悬停文案展示预设名
  const paper = instanceListPlatformView({
    gamePresetId: 'builtin:paper',
    minecraftSaveEdition: 'java',
    gamePreset: {
      id: 'builtin:paper',
      source: 'builtin',
      typeName: 'Minecraft（Paper）',
      displayName: 'Minecraft（Paper）',
    },
  });
  assert.equal(paper.platform, 'minecraft');
  assert.equal(paper.tooltip, '我的世界 · Minecraft（Paper）');
  assert.equal(paper.ariaLabel, '我的世界平台：Minecraft（Paper）');

  // 仅返回 minecraftSaveEdition 时也能识别并展示版本
  const bedrockByEdition = instanceListPlatformView({ minecraftSaveEdition: 'bedrock' });
  assert.equal(bedrockByEdition.platform, 'minecraft');
  assert.equal(bedrockByEdition.tooltip, '我的世界 · Bedrock');

  // 本地自定义我的世界预设按预设元数据识别
  const localMc = instanceListPlatformView({
    gamePresetId: 'local:custom-1',
    gamePreset: {
      id: 'local:custom-1',
      source: 'local',
      typeName: 'Minecraft（Arclight）',
      displayName: '我的世界整合包',
    },
  });
  assert.equal(localMc.platform, 'minecraft');
  assert.equal(localMc.tooltip, '我的世界 · 我的世界整合包');

  // 非我的世界预设（Terraria / Hytale / 其他本地预设）归为通用并保留预设提示
  const manualTerraria = instanceListPlatformView({
    gamePresetId: 'builtin:terraria',
    gamePreset: { id: 'builtin:terraria', source: 'builtin', typeName: 'Terraria', displayName: 'Terraria' },
  });
  assert.equal(manualTerraria.platform, 'generic');
  assert.equal(manualTerraria.tooltip, '游戏预设：Terraria');

  const hytale = instanceListPlatformView({
    gamePresetId: 'builtin:hytale',
    gamePreset: { id: 'builtin:hytale', source: 'builtin', typeName: 'Hytale', displayName: 'Hytale' },
  });
  assert.equal(hytale.platform, 'generic');

  // 未选预设、非 Steam 部署的实例归为通用（绝不按实例名称猜测）
  const generic = instanceListPlatformView({});
  assert.equal(generic.platform, 'generic');
  assert.equal(generic.tooltip, '通用实例');
  assert.equal(generic.ariaLabel, '通用实例');
});

test('源码结构核验：实例列表 6 列无 ID、平台图标、状态图标无呼吸灯、Docker Logo、一次性资源采样与分配多选弹窗', () => {
  const listPage = readFileSync(new URL('../src/pages/instances/InstancesPage.tsx', import.meta.url), 'utf8');
  const statusSymbol = readFileSync(new URL('../src/pages/instances/StatusSymbol.tsx', import.meta.url), 'utf8');
  const modeVisual = readFileSync(new URL('../src/pages/instances/ModeVisual.tsx', import.meta.url), 'utf8');
  const platformVisual = readFileSync(
    new URL('../src/pages/instances/PlatformVisual.tsx', import.meta.url),
    'utf8',
  );
  const listResources = readFileSync(
    new URL('../src/pages/instances/useInstanceListResources.ts', import.meta.url),
    'utf8',
  );
  const assignDialog = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/AssignDialog.tsx', import.meta.url),
    'utf8',
  );

  // 实例列表严格 6 列：实例名称 / 状态 / 所属节点 / 运行方式 / 到期时间 / 电源，且不显示 ID
  assert.match(listPage, /title:\s*'实例名称'/);
  assert.match(listPage, /title:\s*'状态'/);
  assert.match(listPage, /title:\s*'所属节点'/);
  assert.match(listPage, /title:\s*'运行方式'/);
  assert.match(listPage, /title:\s*'到期时间'/);
  assert.match(listPage, /title:\s*'电源'/);
  assert.doesNotMatch(listPage, /title:\s*'操作'/);
  assert.doesNotMatch(listPage, /shortInstanceId/);
  assert.doesNotMatch(listPage, /StatusDot/);
  assert.match(listPage, /useInstanceListResources\(/);

  // 实例名称前展示平台图标徽章（内置我的世界与 Steam 矢量图标，经 Semi Icon + Tooltip 渲染）
  assert.match(listPage, /<InstancePlatformBadge view=\{platformView\} \/>[\s\S]*?<Typography\.Text/);
  assert.match(platformVisual, /<Icon svg=\{<MinecraftLogoSvg \/>\}/);
  assert.match(platformVisual, /svg=\{<SteamMarkSvg size="1em" \/>\}/);
  assert.match(platformVisual, /<Tooltip content=\{view\.tooltip\}/);

  // 状态符号用图标而非呼吸灯
  assert.match(statusSymbol, /IconPlayCircle/);
  assert.match(statusSymbol, /IconMinusCircle/);
  assert.match(statusSymbol, /IconAlertTriangle/);
  assert.doesNotMatch(statusSymbol, /pulse|StatusDot/);

  // Docker 使用自定义 SVG Logo 经 Semi Icon 渲染
  assert.match(modeVisual, /<Icon svg=\{<DockerLogoSvg \/>\}/);

  // 列表资源一次性采样：收到首条 sample 即关闭连接，不设周期自动刷新
  assert.match(listResources, /setSnapshots[\s\S]*finish\(\)/);
  assert.doesNotMatch(listResources, /setInterval/);

  // 分配弹窗：去掉原搜索框与勾选列表，改为可输入多选 Select，选择后再展示已分配列表
  assert.match(assignDialog, /<Select[\s\S]*multiple[\s\S]*filter=\{filterAssignableOption\}/);
  assert.match(assignDialog, /assignedMembers\.length > 0 \?/);
  assert.doesNotMatch(assignDialog, /assign-search/);
  assert.doesNotMatch(assignDialog, /memberList/);
});

test('磁盘配额解析与节点资格：空为不限额、有限值为上限内整数 MB，未知能力不显示', () => {
  assert.deepEqual(parseStorageQuotaMb(''), { ok: true, value: null });
  assert.deepEqual(parseStorageQuotaMb('   '), { ok: true, value: null });
  assert.deepEqual(parseStorageQuotaMb(' 12 '), { ok: true, value: 12 });
  assert.deepEqual(parseStorageQuotaMb(String(STORAGE_QUOTA_MAX_MB)), {
    ok: true,
    value: STORAGE_QUOTA_MAX_MB,
  });
  for (const invalid of ['0', '-1', '1.5', '1e3', '1,000', 'abc', String(STORAGE_QUOTA_MAX_MB + 1)]) {
    const parsed = parseStorageQuotaMb(invalid);
    assert.equal(parsed.ok, false, `${invalid} 不能通过配额校验`);
    assert.match(parsed.error, /整数 MB/);
  }

  const quotaOptions = {
    ...options,
    storageUsageSupported: true,
    storageQuotaModes: ['native', 'docker'],
  };
  assert.equal(storageQuotaModeSupported(quotaOptions, 'native'), true);
  assert.equal(storageQuotaModeSupported(quotaOptions, 'docker'), true);
  assert.equal(storageQuotaModeSupported(quotaOptions, 'pty'), false);
  assert.equal(storageQuotaModeSupported({ ...options, storageUsageSupported: true }, 'native'), false);
  assert.equal(storageQuotaModeSupported({ ...options, storageQuotaModes: ['native'] }, 'native'), false);
  assert.equal(storageQuotaModeSupported(options, 'native'), false);
  assert.equal(formatStorageBytes('1500000'), '1.5 MB');
  assert.deepEqual(storageQuotaEditValue(100, '100'), { ok: true, value: 100, changed: false });
  assert.deepEqual(storageQuotaEditValue(100, ''), { ok: true, value: null, changed: true });
  assert.deepEqual(storageQuotaEditValue(null, ''), { ok: true, value: null, changed: false });
  assert.deepEqual(storageQuotaEditValue(null, '256'), { ok: true, value: 256, changed: true });
  assert.equal(storageQuotaEditValue(100, '0').ok, false);
});

test('创建向导磁盘配额：按当前节点与方式校验、提交，留空与旧节点省略且草稿跨切换保留', () => {
  const quotaOptions = {
    ...options,
    storageUsageSupported: true,
    storageQuotaModes: ['native', 'docker'],
  };
  const draft = baseDraft('native', { storageQuotaMb: '1500' });
  const built = buildCreatePayload(draft, 'quota-1', { options: quotaOptions, nodeOs: 'linux' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.storageQuotaMb, 1500);

  const blank = buildCreatePayload(baseDraft('native', { storageQuotaMb: '   ' }), 'quota-2', {
    options: quotaOptions,
    nodeOs: 'linux',
  });
  assert.equal(blank.ok, true);
  assert.equal('storageQuotaMb' in blank.payload, false);

  const pty = buildCreatePayload(baseDraft('pty', { storageQuotaMb: '1500' }), 'quota-3', {
    options: quotaOptions,
    nodeOs: 'linux',
  });
  assert.equal(pty.ok, true);
  assert.equal('storageQuotaMb' in pty.payload, false);

  const invalid = buildCreatePayload(baseDraft('native', { storageQuotaMb: '1.5' }), 'quota-4', {
    options: quotaOptions,
    nodeOs: 'linux',
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.storageQuotaMb, /整数 MB/);

  const oldNode = buildCreatePayload(baseDraft('native', { storageQuotaMb: '1.5' }), 'quota-5', {
    options,
    nodeOs: 'linux',
  });
  assert.equal(oldNode.ok, true);
  assert.equal('storageQuotaMb' in oldNode.payload, false);
  assert.equal(draftWithNode(draft).storageQuotaMb, '1500');
  assert.equal(draftWithMode(draft, 'docker').storageQuotaMb, '1500');
});

test('真实契约：磁盘配额输入、实例存储视图与独立保存接口已在 OpenAPI 声明', () => {
  const openapi = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const schemas = openapi.components.schemas;
  assert.ok(schemas.InstanceCreateInput.properties.storageQuotaMb);
  assert.ok(schemas.InstanceEditInput.properties.storageQuotaMb);
  assert.equal(schemas.InstanceView.properties.storage.$ref, '#/components/schemas/InstanceStorageView');
  assert.equal(schemas.InstanceStorageQuotaMb.type, 'integer');
  assert.equal(schemas.InstanceStorageQuotaMb.nullable, true);
  for (const key of ['quotaMb', 'scanStatus', 'locked', 'canSetQuota', 'syncStatus']) {
    assert.ok(schemas.InstanceStorageView.required.includes(key), `存储视图必须包含 ${key}`);
  }
  const quotaPath = openapi.paths['/api/v1/instances/{id}/storage-quota'];
  assert.equal(quotaPath.put.operationId, 'setInstanceStorageQuota');
  assert.ok(schemas.SetInstanceStorageQuotaInput.required.includes('storageQuotaMb'));
  assert.equal(schemas.SetInstanceStorageQuotaInput.properties.version.type, 'integer');
  assert.equal(schemas.NodeInstanceOptions.properties.storageUsageSupported.type, 'boolean');
  assert.equal(
    schemas.NodeInstanceOptions.properties.storageQuotaModes.items.$ref,
    '#/components/schemas/InstanceMode',
  );
  assert.deepEqual(schemas.InstanceMode.enum, ['native', 'pty', 'docker']);
});

test('CPU 单位：Docker 表单按「核」展示并换算回毫核，原生/PTY 仍按毫核；已有合法毫核精确往返', () => {
  const dockerField = cpuLimitFieldConfig('docker');
  assert.equal(dockerField.label, 'CPU（核）');
  assert.equal(dockerField.suffix, '核');
  assert.equal(dockerField.min, 0.01);
  assert.equal(dockerField.max, 92233.72);
  assert.equal(dockerField.precision, 3);
  const nativeField = cpuLimitFieldConfig('native');
  assert.equal(nativeField.label, 'CPU（毫核）');
  assert.equal(nativeField.suffix, '毫核');
  assert.equal(nativeField.min, 1);
  assert.equal(nativeField.max, 4294967295);
  assert.equal(nativeField.precision, 0);
  assert.equal(cpuLimitFieldConfig('pty').label, 'CPU（毫核）');

  // 显示：wire / 草稿的毫核整数 → Docker 输入框的核（125 → 0.125，2 核 → 2000 毫核）。
  assert.equal(cpuMillicoresForDisplay('docker', 125), 0.125);
  assert.equal(cpuMillicoresForDisplay('docker', 2000), 2);
  assert.equal(cpuMillicoresForDisplay('docker', 10), 0.01);
  assert.equal(cpuMillicoresForDisplay('docker', 92233720), 92233.72);
  assert.equal(cpuMillicoresForDisplay('docker', undefined), undefined);
  assert.equal(cpuMillicoresForDisplay('native', 125), 125);
  assert.equal(cpuMillicoresForDisplay('pty', 2), 2);
  // 提交：输入框的核 → 毫核整数（0.125 → 125，2 → 2000，0.01 → 10）。
  assert.equal(cpuMillicoresFromInput('docker', 0.125), 125);
  assert.equal(cpuMillicoresFromInput('docker', 2), 2000);
  assert.equal(cpuMillicoresFromInput('docker', 0.01), 10);
  assert.equal(cpuMillicoresFromInput('docker', 0.29), 290);
  assert.equal(cpuMillicoresFromInput('docker', undefined), undefined);
  assert.equal(cpuMillicoresFromInput('native', 2), 2);
  assert.equal(cpuMillicoresFromInput('pty', 1500), 1500);

  // 草稿中的毫核文本往返：2 核进入草稿是 '2000'，不会变成 '2'；125 毫核仍是 '125'。
  const twoCores = cpuMillicoresFromInput('docker', 2);
  assert.equal(String(twoCores), '2000');
  assert.equal(cpuMillicoresForDisplay('docker', Number('2000')), 2);
  const roundtripped = configDraftFromValue(
    'docker',
    configValueFromDraft('docker', {
      ...dockerDraft().config,
      cpuMillicores: '2000',
      memoryMiB: '2048',
    }),
    dockerDraft().config,
  );
  assert.equal(roundtripped.cpuMillicores, '2000');
  assert.equal(roundtripped.memoryMiB, '2048');
});

test('Docker 限额范围：CPU 最低 10 毫核（0.01 核）、内存最低 6 MiB；原生/PTY 规则不变；编辑载荷校验共享', () => {
  // 旧载荷 cpuMillicores:2 在 Docker 下必须被本地拦截；2 核输入换算为 2000 后合法。
  assert.match(cpuLimitError('docker', '2'), /0\.01–92233\.72 核/);
  assert.match(cpuLimitError('docker', '9'), /10–92233720 毫核/);
  assert.equal(cpuLimitError('docker', '10'), undefined);
  assert.equal(cpuLimitError('docker', '125'), undefined);
  assert.equal(cpuLimitError('docker', '2000'), undefined);
  assert.equal(cpuLimitError('docker', '92233720'), undefined);
  assert.match(cpuLimitError('docker', '92233721'), /0\.01–92233\.72 核/);
  assert.match(cpuLimitError('docker', '1.5'), /0\.01–92233\.72 核/);
  assert.equal(cpuLimitError('docker', ''), undefined);
  assert.equal(cpuLimitError('native', '1'), undefined);
  assert.equal(cpuLimitError('native', '2'), undefined);
  assert.equal(cpuLimitError('native', '4294967295'), undefined);
  assert.match(cpuLimitError('native', '4294967296'), /整数毫核/);
  assert.equal(cpuLimitError('pty', '1'), undefined);

  assert.equal(memoryMinMiB('docker'), 6);
  assert.equal(memoryMinMiB('native'), 1);
  assert.equal(memoryMinMiB('pty'), 1);
  assert.match(memoryLimitError('docker', '5'), /6–1048576.*最低 6 MiB/);
  assert.equal(memoryLimitError('docker', '6'), undefined);
  assert.equal(memoryLimitError('docker', '2048'), undefined);
  assert.match(memoryLimitError('docker', '1048577'), /6–1048576/);
  assert.equal(memoryLimitError('native', '1'), undefined);
  assert.match(memoryLimitError('native', '0'), /1–1048576/);
  assert.equal(memoryLimitError('docker', ''), undefined);
  assert.equal(taskLimitError('1'), undefined);
  assert.match(taskLimitError('0'), /1–4294967295/);
  assert.match(taskLimitError('4294967296'), /1–4294967295/);

  // 完整创建校验：Docker 草稿 2 毫核 / 1 MiB 被字段级拦截；2 核（2000 毫核）/ 2048 MiB 通过。
  const options = { os: 'linux', modes: ['docker'], byMode: { docker: { limits: true } }, limits: ['docker'] };
  const features = featuresForMode(options, 'docker');
  const invalidDraft = dockerDraft({ config: { ...dockerDraft().config, cpuMillicores: '2', memoryMiB: '1' } });
  const invalidErrors = validateConfigDraft(
    'docker', invalidDraft.name, invalidDraft.config, features, invalidDraft.workDir, 'linux', 'manual',
  );
  assert.match(invalidErrors.cpuMillicores, /Docker 的 CPU 限额必须是 0\.01–92233\.72 核/);
  assert.match(invalidErrors.memoryMiB, /Docker 的内存限额必须是 6–1048576/);
  const validDraft = dockerDraft({ config: { ...dockerDraft().config, cpuMillicores: '2000', memoryMiB: '2048' } });
  const validErrors = validateConfigDraft(
    'docker', validDraft.name, validDraft.config, features, validDraft.workDir, 'linux', 'manual',
  );
  assert.equal(validErrors.cpuMillicores, undefined);
  assert.equal(validErrors.memoryMiB, undefined);
  const built = buildInstanceConfig('docker', validDraft.config, featuresForMode({
    ...options, byMode: { docker: { limits: true, udp: true, env: true, workingDir: true } },
  }, 'docker'), validDraft.workDir);
  assert.equal(built.limits.cpuMillicores, 2000);
  assert.equal(built.limits.memoryBytes, '2147483648');

  // 编辑载荷（InstanceConfig.limits）用同一规则校验；合法旧值如 125 毫核与 2048 MiB 不误报。
  assert.match(validateInstanceLimits('docker', { cpuMillicores: 2 }).cpuMillicores, /0\.01–92233\.72 核/);
  assert.equal(validateInstanceLimits('docker', { cpuMillicores: 125 }).cpuMillicores, undefined);
  assert.equal(validateInstanceLimits('docker', { cpuMillicores: 2000, memoryBytes: '2147483648' }).memoryMiB, undefined);
  assert.match(validateInstanceLimits('docker', { memoryBytes: '6291455' }).memoryMiB, /最低 6 MiB/);
  assert.equal(validateInstanceLimits('docker', { memoryBytes: '6291456' }).memoryMiB, undefined);
  assert.match(validateInstanceLimits('docker', { taskLimit: 0 }).taskLimit, /1–4294967295/);
  assert.equal(validateInstanceLimits('native', { cpuMillicores: 2, memoryBytes: '1048576' }).cpuMillicores, undefined);
  assert.equal(validateInstanceLimits('native', { memoryBytes: '1048576' }).memoryMiB, undefined);
});

test('切换运行方式单位族时清空 CPU 限额草稿，不让旧数字被当作另一种单位的数值', () => {
  const native = baseDraft('native', { config: { ...baseDraft().config, cpuMillicores: '2000', memoryMiB: '512' } });
  const toDocker = draftWithMode(native, 'docker');
  assert.equal(toDocker.config.cpuMillicores, '');
  assert.equal(toDocker.config.memoryMiB, '512');
  // 原生 ↔ PTY 单位相同，保留数值。
  const toPty = draftWithMode(native, 'pty');
  assert.equal(toPty.config.cpuMillicores, '2000');
  const docker = dockerDraft({ config: { ...dockerDraft().config, cpuMillicores: '2000' } });
  assert.equal(draftWithMode(docker, 'docker').config.cpuMillicores, '2000');
  assert.equal(draftWithMode(docker, 'pty').config.cpuMillicores, '');
  // 未知方式（''）切到 Docker 也按单位族变化清空。
  assert.equal(draftWithMode({ ...native, mode: '' }, 'docker').config.cpuMillicores, '');
  // 模板规格弹窗切换单位族同样清空草稿（源码约定）。
  const specDialog = readFileSync(
    new URL('../src/pages/instanceTemplates/TemplateSpecDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(specDialog, /\(next === 'docker'\) !== \(mode === 'docker'\)[\s\S]*cpuMillicores: ''/);
});
