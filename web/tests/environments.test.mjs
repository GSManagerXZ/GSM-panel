/**
 * 节点环境管理与实例「运行环境」绑定的纯逻辑测试：
 * node --test tests/environments.test.mjs
 * 覆盖目标阻断、发行项选择与可用性结论、安装门禁、镜像状态与动作（含更新/卸载与待核对占用）、
 * 受管 JDK 卸载与同发行项关联、原操作阶段/字节进度、提交结果未知分类、请求号复用、
 * 星辰 Key 获取入口，以及实例绑定的省略/保留/null/Docker 隔离。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  blockingDockerOperation,
  blockingJavaOperation,
  blockingSteamcmdOperation,
  blockedTarget,
  catalogCheckView,
  channelLabel,
  conflictingJavaInstall,
  conflictingJavaUninstall,
  dockerBlockingReason,
  dockerConfirmState,
  dockerInstallGate,
  dockerPendingConflict,
  dockerRemoveConfirmState,
  dockerRemoveGate,
  dockerRemoveRequestKey,
  dockerRequestKey,
  dockerStatusMeta,
  dockerUpdateGate,
  downloadChannelLabel,
  environmentTargetNodeId,
  hasActiveOperations,
  imageActionMeta,
  imageRemoveMeta,
  imageStatusTag,
  imageUpdateMeta,
  initialJavaSelection,
  installationInstallTarget,
  installationView,
  isBlockingEnvironmentPhase,
  isCompleteImageId,
  isSettledEnvironmentPhase,
  javaEnvironmentSummary,
  javaImageManaged,
  javaInstallGate,
  javaRequestKey,
  javaStatusMeta,
  javaTargetKey,
  javaTargetLabel,
  javaTargetOf,
  javaUninstallConfirmState,
  javaUninstallGate,
  javaUninstallReason,
  javaUninstallRequestKey,
  javaUninstallSupported,
  mergeSubmittedOperation,
  needsEnvironmentPolling,
  operationKindLabel,  operationPhaseMeta,
  operationProgress,
  operationTitle,
  parseByteCount,
  parseJavaTarget,
  providerLabelOf,
  readyInstallations,
  retainedEnvironmentRequestCleared,
  retainedEnvironmentOperation,
  reuseRequestId,
  selectionForProvider,
  shortId,
  steamcmdInstallGate,
  steamcmdPlatformSupported,
  steamcmdReceiptNotice,
  steamcmdRequestKey,
  steamcmdStatusMeta,
  submitFailureMeta,
  validateJavaMajor,
  visibleEnvironmentState,
} from '../src/pages/environments/model.ts';
import {
  ENVIRONMENT_KEEP,
  environmentBindingHelp,
  environmentBindingOptions,
  environmentBindingPayload,
  environmentSelectState,
  initialEnvironmentSelection,
  savedEnvironmentId,
  withEnvironmentBinding,
} from '../src/pages/instances/environmentBinding.ts';
import { taskProgressView, taskTypeLabel } from '../src/lib/tasks.ts';
import { presetEditDiff } from '../src/pages/instances/gameConfigs/model.ts';
import { buildCreatePayload, newWizardDraft } from '../src/pages/instances/model.ts';
import {
  canAccess,
  environmentHash,
  locationHash,
  resolveLocation,
} from '../src/routes.ts';
import { inactivePreview, targetSignature } from '../src/state/nodeMode/model.ts';

const PROVIDERS = [
  { id: 'sponsor', label: '星辰全球源', majors: [21, 17], channels: ['ga'] },
  { id: 'adoptium', label: 'Eclipse Temurin', majors: [21], custom: true, channels: ['ga', 'ea'] },
  { id: 'azul', label: 'Azul Zulu', channels: ['ga', 'ea'] },
];

const READY = {
  environmentId: '11111111-1111-4111-8111-111111111111',
  version: '21.0.2+13-LTS',
  major: 21,
  provider: 'sponsor',
  channel: 'ga',
  state: 'ready',
};

const BROKEN = {
  environmentId: '22222222-2222-4222-8222-222222222222',
  state: 'unavailable',
  reason: '版本文件缺失',
};

const javaEnv = (overrides = {}) => ({
  status: 'ready',
  bindingReady: true,
  presets: [21, 17],
  providers: PROVIDERS,
  installations: [READY],
  ...overrides,
});

const operation = (overrides = {}) => ({
  operationId: 'op-1',
  nodeId: 'node-a',
  kind: 'java',
  target: 'sponsor:21:ga',
  phase: 'running',
  ...overrides,
});

/* ------------------------------ 目标 ------------------------------ */

test('没有唯一目标、离线维护或快照读取失败时都不允许提交', () => {
  assert.equal(blockedTarget({ targetNodeId: '', contextBlockers: [], nodeStatusBlocks: false }), true);
  assert.equal(
    blockedTarget({ targetNodeId: 'node-a', contextBlockers: [], nodeStatusBlocks: false }),
    false,
  );
  assert.equal(
    blockedTarget({ targetNodeId: 'node-a', contextBlockers: ['预览目标已撤销'], nodeStatusBlocks: false }),
    true,
  );
  assert.equal(
    blockedTarget({ targetNodeId: 'node-a', contextBlockers: [], nodeStatusBlocks: true }),
    true,
  );
  // 网络错误后保留的旧快照：可展示但不得派发
  assert.equal(
    blockedTarget({
      targetNodeId: 'node-a',
      contextBlockers: [],
      nodeStatusBlocks: false,
      staleSnapshot: true,
    }),
    true,
  );
});

test('环境页目标绑定：单节点/预览只用共享目标，多节点保持路由选中的节点', () => {
  // 单节点或临时预览：即使路由残留另一个节点，也只用共享上下文的唯一目标
  assert.equal(
    environmentTargetNodeId({ bound: true, boundNodeId: ' shared-node ', explicitNodeId: 'stale-node' }),
    'shared-node',
  );
  assert.equal(environmentTargetNodeId({ bound: true, boundNodeId: 'shared-node' }), 'shared-node');
  // 多节点：保持从节点详情或 Steam 部署所选节点进入的显式目标，不漏成默认节点
  assert.equal(
    environmentTargetNodeId({ bound: false, boundNodeId: 'ignored', explicitNodeId: ' selected-node ' }),
    'selected-node',
  );
  assert.equal(environmentTargetNodeId({ bound: false, explicitNodeId: 'node-b' }), 'node-b');
  // 多节点没有带入节点时不猜目标
  assert.equal(environmentTargetNodeId({ bound: false }), '');
  assert.equal(environmentTargetNodeId({ bound: false, explicitNodeId: '   ' }), '');
});

/* ------------------------------ 发行项 ------------------------------ */

test('首次选择取节点声明的首个发行方与其首个主版本，没有预设时留空', () => {
  assert.deepEqual(initialJavaSelection(javaEnv()), { provider: 'sponsor', major: '21', channel: 'ga' });
  assert.deepEqual(initialJavaSelection(javaEnv({ providers: [], presets: [] })), {
    provider: '',
    major: '',
    channel: '',
  });
  // 发行方没有 majors 时回落到节点预设
  const azulOnly = { ...javaEnv(), providers: [PROVIDERS[2]] };
  assert.deepEqual(initialJavaSelection(azulOnly), { provider: 'azul', major: '21', channel: 'ga' });
});

test('换发行方时主版本与通道收敛到对方声明的值', () => {
  // Temurin 支持自定义主版本：保留手填的 17
  const custom = selectionForProvider(PROVIDERS, 'adoptium', { provider: 'sponsor', major: '17', channel: 'ga' });
  assert.deepEqual(custom, { provider: 'adoptium', major: '17', channel: 'ga' });
  const ea = selectionForProvider(PROVIDERS, 'azul', { provider: 'sponsor', major: '21', channel: 'ea' });
  assert.deepEqual(ea, { provider: 'azul', major: '21', channel: 'ea' });
  // 只维护固定目录的发行方（星辰）收敛到其声明的版本
  const fixed = selectionForProvider(PROVIDERS, 'sponsor', { provider: 'adoptium', major: '23', channel: 'ga' });
  assert.deepEqual(fixed, { provider: 'sponsor', major: '21', channel: 'ga' });
});

test('主版本与目标解析只接受 1–65535 的正整数', () => {
  assert.equal(validateJavaMajor('21'), undefined);
  assert.notEqual(validateJavaMajor(''), undefined);
  assert.notEqual(validateJavaMajor('0'), undefined);
  assert.notEqual(validateJavaMajor('65536'), undefined);
  assert.notEqual(validateJavaMajor('21.5'), undefined);
  assert.deepEqual(javaTargetOf({ provider: 'sponsor', major: '21', channel: 'ga' }), {
    provider: 'sponsor',
    major: 21,
    channel: 'ga',
  });
  assert.equal(javaTargetOf({ provider: '', major: '21', channel: 'ga' }), undefined);
  assert.deepEqual(parseJavaTarget('sponsor:21:ga'), { provider: 'sponsor', major: 21, channel: 'ga' });
  assert.equal(parseJavaTarget('sponsor:x:ga'), undefined);
  assert.equal(parseJavaTarget('sponsor:21'), undefined);
  assert.equal(javaTargetKey(undefined), '');
  assert.equal(javaTargetKey({ provider: 'sponsor', major: 21, channel: 'ga' }), 'sponsor:21:ga');
  assert.equal(channelLabel('ea'), 'EA（预览）');
  assert.equal(channelLabel('beta'), 'beta');
  assert.equal(providerLabelOf(PROVIDERS, 'adoptium'), 'Eclipse Temurin');
  assert.equal(providerLabelOf(PROVIDERS, 'unknown'), 'unknown');
  assert.equal(javaTargetLabel({ provider: 'sponsor', major: 21, channel: 'ga' }, PROVIDERS), '星辰全球源 · Java 21 · GA（正式）');
});

/* ------------------------------ 可用性查询 ------------------------------ */

test('查询结论只在同一选择键上有效，不沿用旧结论', () => {
  const check = { key: 'sponsor:21:ga', available: true, archive: 'jdk-21_linux-x64.tar.gz' };
  const view = catalogCheckView(check, 'sponsor:21:ga');
  assert.equal(view.known, true);
  assert.equal(view.available, true);
  assert.match(view.text, /jdk-21_linux-x64/);
  // 换了主版本：旧结论失效，不能继续安装
  const stale = catalogCheckView(check, 'sponsor:17:ga');
  assert.equal(stale.known, false);
  assert.equal(stale.available, false);
  assert.match(stale.text, /还没有查询/);
  const missing = catalogCheckView({ key: 'sponsor:17:ga', available: false }, 'sponsor:17:ga');
  assert.equal(missing.available, false);
  assert.match(missing.text, /没有匹配的 JDK 资产/);
  const failed = catalogCheckView({ key: 'sponsor:21:ga', available: false, error: '连接超时' }, 'sponsor:21:ga');
  assert.match(failed.text, /查询失败：连接超时/);
});

/* ------------------------------ 安装门禁 ------------------------------ */

const gateInput = (overrides = {}) => ({
  statusReady: true,
  bindable: true,
  blocked: false,
  selection: { provider: 'sponsor', major: '21', channel: 'ga' },
  check: { key: 'sponsor:21:ga', available: true, archive: 'jdk.tar.gz' },
  submitting: false,
  ...overrides,
});

test('安装门禁要求状态、目标、选择与查询结论同时成立', () => {
  assert.equal(javaInstallGate(gateInput()).allowed, true);
  assert.match(
    javaInstallGate(gateInput({ imageManaged: true })).reason,
    /镜像提供.*不提供在线安装/,
  );
  assert.match(javaInstallGate(gateInput({ blocked: true })).reason, /目标节点当前不可提交/);
  assert.match(javaInstallGate(gateInput({ statusReady: false })).reason, /Java 运行环境未就绪/);
  assert.match(javaInstallGate(gateInput({ bindable: false })).reason, /Runner 不支持绑定 JDK/);
  assert.match(javaInstallGate(gateInput({ submitting: true })).reason, /正在提交/);
  assert.match(javaInstallGate(gateInput({ check: undefined })).reason, /先查询所选条目/);
  assert.match(
    javaInstallGate(gateInput({ check: { key: 'sponsor:21:ga', available: false } })).reason,
    /不可用/,
  );
  assert.match(
    javaInstallGate(gateInput({ selection: { provider: 'sponsor', major: '', channel: 'ga' } })).reason,
    /主版本/,
  );
});

/* ------------------------------ Docker ------------------------------ */

test('Docker 状态按节点回报区分未安装、未运行、无权与平台不支持', () => {
  assert.equal(dockerStatusMeta(undefined).ready, false);
  assert.match(dockerStatusMeta(undefined).hint, /不提供 Docker/);
  assert.equal(dockerStatusMeta({ status: 'ready', registryMirrors: [], images: [] }).ready, true);
  assert.equal(dockerStatusMeta({ status: 'permissionDenied', registryMirrors: [], images: [] }).ready, false);
  assert.match(dockerStatusMeta({ status: 'notDetected', registryMirrors: [], images: [] }).label, /未检测到/);
  assert.equal(dockerStatusMeta({ status: 'weird', registryMirrors: [], images: [] }).ready, false);
});

test('镜像状态决定动作：缺失拉取、已有标签只核验、已安装禁用重复安装', () => {
  const base = { id: 'steam-games', name: 'Steam 游戏', reference: 'docker.io/x/x:steam-games-latest' };
  assert.deepEqual(
    { label: imageActionMeta({ ...base, status: 'missing' }).label, disabled: imageActionMeta({ ...base, status: 'missing' }).disabled },
    { label: '安装镜像', disabled: false },
  );
  const present = imageActionMeta({ ...base, status: 'tagPresent' });
  assert.equal(present.kind, 'verify');
  assert.match(present.hint, /不替换本地镜像/);
  const installed = imageActionMeta({ ...base, status: 'installed', imageId: 'sha256:abc' });
  assert.equal(installed.disabled, true);
  assert.equal(installed.label, '已安装');
  const unknown = imageActionMeta({ ...base, status: 'pendingRebuild' });
  assert.equal(unknown.disabled, true);
  assert.match(unknown.hint, /不推测/);
  assert.deepEqual(imageStatusTag({ ...base, status: 'tagPresent' }), { label: '已有标签，未核验', tone: 'amber' });
  assert.equal(imageStatusTag({ ...base, status: 'installed' }).tone, 'green');
});

test('镜像安装门禁要求 Engine 就绪且不是已安装/未知状态', () => {
  const docker = { status: 'ready', registryMirrors: ['https://mirror.example'], images: [] };
  const missing = { id: 'minecraft-java', name: 'Minecraft', reference: 'ref', status: 'missing' };
  assert.equal(dockerInstallGate({ docker, image: missing, submitting: false, blocked: false }).allowed, true);
  assert.match(
    dockerInstallGate({ docker, image: missing, submitting: false, blocked: true }).reason,
    /目标节点当前不可提交/,
  );
  assert.match(
    dockerInstallGate({
      docker: { ...docker, status: 'notRunning' },
      image: missing,
      submitting: false,
      blocked: false,
    }).reason,
    /Docker Engine 未就绪/,
  );
  assert.match(
    dockerInstallGate({
      docker,
      image: { ...missing, status: 'installed' },
      submitting: false,
      blocked: false,
    }).reason,
    /已核验为已安装/,
  );
});

test('显式更新入口只对已找到的标签且节点声明可更新时出现', () => {
  const base = { id: 'steam-games', name: 'Steam 游戏', reference: 'docker.io/x/x:steam-games-latest' };
  const installed = imageUpdateMeta({ ...base, status: 'installed' }, true);
  assert.equal(installed.visible, true);
  assert.match(installed.hint, /仅拉取同标签镜像/);
  assert.match(installed.hint, /现有容器保持原状/);
  assert.match(installed.hint, /已在运行的容器仍使用原镜像/);
  assert.equal(imageUpdateMeta({ ...base, status: 'tagPresent' }, true).visible, true);
  // 旧节点（未返回或 false）与没有该标签的条目都不出现更新入口
  assert.equal(imageUpdateMeta({ ...base, status: 'installed' }, false).visible, false);
  assert.equal(imageUpdateMeta({ ...base, status: 'installed' }, undefined).visible, false);
  assert.equal(imageUpdateMeta({ ...base, status: 'missing' }, true).visible, false);
  assert.equal(imageUpdateMeta({ ...base, status: 'pendingRebuild' }, true).visible, false);
});

test('更新门禁：Engine 就绪、能力支持、已有标签且没有进行中的同目标操作', () => {
  const docker = { status: 'ready', registryMirrors: [], images: [] };
  const installed = { id: 'minecraft-java', name: 'Minecraft', reference: 'ref', status: 'installed' };
  assert.equal(
    dockerUpdateGate({ docker, image: installed, submitting: false, blocked: false, updateSupported: true }).allowed,
    true,
  );
  assert.match(
    dockerUpdateGate({ docker, image: installed, submitting: false, blocked: false, updateSupported: false }).reason,
    /未声明镜像更新能力/,
  );
  assert.match(
    dockerUpdateGate({
      docker,
      image: { ...installed, status: 'missing' },
      submitting: false,
      blocked: false,
      updateSupported: true,
    }).reason,
    /先安装镜像/,
  );
  assert.match(
    dockerUpdateGate({
      docker,
      image: installed,
      submitting: false,
      blocked: false,
      updateSupported: true,
      blockingOperation: operation({ kind: 'docker', target: 'minecraft-java', phase: 'running' }),
    }).reason,
    /进行中的操作/,
  );
  assert.match(
    dockerUpdateGate({
      docker,
      image: installed,
      submitting: false,
      blocked: false,
      updateSupported: true,
      blockingOperation: operation({ kind: 'docker', target: 'minecraft-java', phase: 'needsReview' }),
    }).reason,
    /待核对/,
  );
  assert.match(
    dockerUpdateGate({
      docker: { ...docker, status: 'notRunning' },
      image: installed,
      submitting: false,
      blocked: false,
      updateSupported: true,
    }).reason,
    /Docker Engine 未就绪/,
  );
  assert.match(
    dockerUpdateGate({ docker, image: installed, submitting: true, blocked: false, updateSupported: true }).reason,
    /正在提交/,
  );
  assert.match(
    dockerUpdateGate({ docker, image: installed, submitting: false, blocked: true, updateSupported: true }).reason,
    /目标节点当前不可提交/,
  );
  // 安装/核验同样不能与占用中的同目标操作并存；待核对也不能当作可重发
  assert.match(
    dockerInstallGate({
      docker,
      image: { ...installed, status: 'missing' },
      submitting: false,
      blocked: false,
      blockingOperation: operation({ kind: 'docker', target: 'minecraft-java', phase: 'running' }),
    }).reason,
    /进行中的操作/,
  );
  assert.match(
    dockerInstallGate({
      docker,
      image: installed,
      submitting: false,
      blocked: false,
      blockingOperation: operation({ kind: 'docker', target: 'minecraft-java', phase: 'needsReview' }),
    }).reason,
    /待核对/,
  );
  assert.match(
    dockerInstallGate({
      docker: { ...docker, updateSupported: true },
      image: installed,
      submitting: false,
      blocked: false,
    }).reason,
    /更新镜像/,
  );
});

test('镜像占用按目录 ID 匹配：needsReview 同样阻塞，其他类型或终态不阻塞', () => {
  const active = operation({ kind: 'docker', target: 'steam-games', phase: 'running' });
  const review = operation({ operationId: 'op-review', kind: 'docker', target: 'steam-games', phase: 'needsReview' });
  assert.equal(blockingDockerOperation([active], 'steam-games')?.operationId, 'op-1');
  assert.equal(blockingDockerOperation([review], 'steam-games')?.operationId, 'op-review');
  assert.equal(blockingDockerOperation([active], 'minecraft-java'), undefined);
  assert.equal(blockingDockerOperation([operation({ kind: 'java', target: 'steam-games' })], 'steam-games'), undefined);
  assert.equal(
    blockingDockerOperation([operation({ kind: 'docker', target: 'steam-games', phase: 'succeeded' })], 'steam-games'),
    undefined,
  );
  assert.equal(blockingDockerOperation([active], ''), undefined);
  assert.equal(isBlockingEnvironmentPhase('needsReview'), true);
  assert.equal(isBlockingEnvironmentPhase('succeeded'), false);
  // needsReview 不是可释放请求号的终态
  assert.equal(isSettledEnvironmentPhase('needsReview'), false);
  assert.equal(isSettledEnvironmentPhase('failed'), true);
  assert.equal(isSettledEnvironmentPhase('cancelled'), true);
  assert.match(dockerBlockingReason(review), /待核对/);
  assert.match(dockerBlockingReason(active), /进行中的操作/);
});

test('结果未定时不能换意图为同一标签生成新请求号，同键才复用原号', () => {
  const updateKey = dockerRequestKey('node-a', 'steam-games', 'update');
  const installKey = dockerRequestKey('node-a', 'steam-games');
  const pending = { key: updateKey, requestId: 'id-1' };
  assert.equal(dockerPendingConflict(undefined, installKey), undefined);
  assert.equal(dockerPendingConflict(pending, updateKey), undefined);
  assert.match(dockerPendingConflict(pending, installKey), /不能改用另一种操作/);
  assert.deepEqual(reuseRequestId(pending, updateKey, () => 'id-2'), { requestId: 'id-1', reused: true });
});

test('更新确认按当前快照复核：标签消失或状态回退后不能继续提交', () => {
  const base = { id: 'steam-games', name: 'Steam 游戏', reference: 'ref', status: 'installed' };
  const fresh = dockerConfirmState(base, [{ ...base, status: 'tagPresent' }]);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.image?.status, 'tagPresent');
  const removed = dockerConfirmState(base, []);
  assert.equal(removed.stale, true);
  assert.match(removed.reason, /不在当前项目目录/);
  const gone = dockerConfirmState(base, [{ ...base, status: 'missing' }]);
  assert.equal(gone.stale, true);
  assert.match(gone.reason, /不在本地镜像/);
  assert.equal(dockerConfirmState(undefined, [base]).stale, false);
});

test('镜像更新操作在标题与类型标签中与安装区分', () => {
  assert.equal(operationKindLabel('docker', 'update'), '镜像更新');
  assert.equal(operationKindLabel('docker'), '镜像安装');
  assert.match(
    operationTitle(operation({ kind: 'docker', target: 'unknown', action: 'update' }), { images: [] }),
    /镜像更新/,
  );
  assert.equal(dockerRequestKey('node-a', 'steam-games'), 'docker|node-a|steam-games');
  assert.equal(dockerRequestKey('node-a', 'steam-games', 'update'), 'docker|node-a|update|steam-games');
});

/* ------------------------------ 受管 JDK 卸载 ------------------------------ */

test('JDK 卸载入口只对节点支持且已就绪的受管 JDK 开放', () => {
  const java = javaEnv({ uninstallSupported: true });
  assert.equal(javaUninstallSupported(java), true);
  assert.equal(javaUninstallSupported(javaEnv()), false);
  const imageManaged = javaEnv({ imageManaged: true, uninstallSupported: true });
  assert.equal(javaUninstallSupported(imageManaged), false);
  assert.match(javaUninstallReason(imageManaged), /不提供网页卸载/);
  assert.equal(
    javaUninstallGate({ java: imageManaged, installation: READY, submitting: false, blocked: false }).allowed,
    false,
  );
  assert.match(javaUninstallReason(javaEnv({ uninstallReason: '节点未授予受管目录卸载' })), /未授予/);
  assert.match(javaUninstallReason(javaEnv()), /未声明卸载能力/);
  const base = { java, installation: READY, submitting: false, blocked: false };
  assert.equal(javaUninstallGate(base).allowed, true);
  assert.match(javaUninstallGate({ ...base, submitting: true }).reason, /正在提交/);
  assert.match(javaUninstallGate({ ...base, blocked: true }).reason, /目标节点当前不可提交/);
  assert.match(javaUninstallGate({ ...base, java: javaEnv() }).reason, /未声明卸载能力/);
  assert.match(javaUninstallGate({ ...base, java: { ...java, status: 'offline' } }).reason, /Java 运行环境未就绪/);
  assert.match(javaUninstallGate({ ...base, installation: BROKEN }).reason, /未就绪/);
  assert.match(
    javaUninstallGate({
      ...base,
      blockingOperation: operation({ kind: 'java', target: READY.environmentId, phase: 'needsReview' }),
    }).reason,
    /待核对/,
  );
  assert.match(
    javaUninstallGate({
      ...base,
      conflictingInstall: operation({ kind: 'java', target: 'sponsor:21:ga', phase: 'running' }),
    }).reason,
    /安装操作进行中/,
  );
});

test('同一 JDK 或在途安装按 UUID/发行项关联，其他目标与终态不阻塞', () => {
  const install = operation({ kind: 'java', target: 'sponsor:21:ga', phase: 'running' });
  const uninstall = operation({
    operationId: 'op-un',
    kind: 'java',
    action: 'remove',
    target: READY.environmentId,
    phase: 'needsReview',
  });
  assert.equal(blockingJavaOperation([uninstall], READY.environmentId)?.operationId, 'op-un');
  assert.equal(blockingJavaOperation([uninstall], 'other'), undefined);
  assert.equal(
    blockingJavaOperation([operation({ kind: 'java', target: READY.environmentId, phase: 'succeeded' })], READY.environmentId),
    undefined,
  );
  assert.equal(conflictingJavaInstall([install], READY)?.operationId, 'op-1');
  assert.equal(conflictingJavaInstall([uninstall], READY), undefined);
  assert.equal(conflictingJavaInstall([operation({ kind: 'java', target: 'azul:21:ga' })], READY), undefined);
  assert.equal(conflictingJavaInstall([{ ...install, phase: 'needsReview' }], READY)?.operationId, 'op-1');
  assert.equal(installationInstallTarget(READY)?.provider, 'sponsor');
  assert.equal(installationInstallTarget({ environmentId: 'x', state: 'ready' }), undefined);
  // 反方向：所选安装目标有同发行项的卸载在途
  assert.equal(
    conflictingJavaUninstall([uninstall], [READY], { provider: 'sponsor', major: 21, channel: 'ga' })?.operationId,
    'op-un',
  );
  assert.equal(
    conflictingJavaUninstall([uninstall], [READY], { provider: 'adoptium', major: 21, channel: 'ga' }),
    undefined,
  );
  assert.equal(
    conflictingJavaUninstall([install], [READY], { provider: 'sponsor', major: 21, channel: 'ga' }),
    undefined,
  );
});

test('镜像内置 JDK：保留清单与绑定，不声称可安装，隐藏下载/星辰 Key/卸载入口', () => {
  const hosted = javaEnv({
    imageManaged: true,
    providers: [],
    presets: [],
    reason: '此节点的 JDK 由镜像提供。可绑定列表中已就绪的 JDK；需要其他版本时请更换镜像。',
  });
  assert.equal(javaImageManaged(hosted), true);
  assert.equal(javaImageManaged(javaEnv()), false);
  assert.equal(javaImageManaged(javaEnv({ imageManaged: false })), false);
  assert.match(javaEnvironmentSummary(hosted), /镜像内置 JDK.*按主版本绑定/);
  assert.doesNotMatch(javaEnvironmentSummary(hosted), /可安装|下载|卸载/);
  assert.match(javaEnvironmentSummary({ ...hosted, bindingReady: false }), /暂不支持绑定/);
  assert.match(javaEnvironmentSummary({ ...hosted, status: 'offline' }), /当前不可用/);
  // 原宿主与缺字段保持原摘要与原能力语义
  assert.equal(javaEnvironmentSummary(javaEnv()), '可安装并按实例绑定');
  assert.equal(
    javaEnvironmentSummary(javaEnv({ status: 'offline' })),
    javaStatusMeta(javaEnv({ status: 'offline' })).hint,
  );
  assert.equal(javaInstallGate(gateInput({ imageManaged: false })).allowed, true);

  // providers/presets 为空也不影响已就绪内置 JDK 的实例绑定（创建与编辑同一套选择逻辑）
  const options = environmentBindingOptions(hosted.installations, hosted.providers, '');
  assert.deepEqual(options.map((item) => item.value), ['', READY.environmentId]);
  assert.match(options[1].label, /Java 21/);
  assert.equal(initialEnvironmentSelection(READY.environmentId, hosted.installations), READY.environmentId);
  assert.equal(
    environmentBindingPayload({
      mode: 'pty',
      selection: READY.environmentId,
      saved: '',
      bindable: hosted.bindingReady,
    }),
    READY.environmentId,
  );
  assert.equal(
    environmentBindingPayload({
      mode: 'pty',
      selection: READY.environmentId,
      saved: READY.environmentId,
      bindable: true,
    }),
    undefined,
  );
  assert.equal(
    environmentBindingPayload({
      mode: 'pty',
      selection: '',
      saved: READY.environmentId,
      bindable: true,
    }),
    null,
  );
  assert.equal(
    environmentSelectState({ bindingReady: true, phase: 'ready', statusReady: true }).canBind,
    true,
  );

  // 页面：镜像内置时不渲染发行方/主版本/通道、查询可用性、安装 JDK、星辰 Key、卸载与卸载确认
  const section = readFileSync(
    new URL('../src/pages/environments/JavaEnvironmentSection.tsx', import.meta.url),
    'utf8',
  );
  assert.match(section, /const imageManaged = javaImageManaged\(java\);/);
  assert.match(section, /imageManaged,\s*bindable: java\.bindingReady === true/);
  assert.match(section, /\{imageManaged \? null : \(\s*<div className=\{styles\.queryRow\}>[\s\S]*?星辰加速源（面板级）/);
  assert.match(
    section,
    /\{imageManaged \? null : \([\s\S]*?<div className=\{styles\.formGrid\}>[\s\S]*?查询可用性[\s\S]*?安装 JDK[\s\S]*?<\/>\s*\)\}/,
  );
  assert.match(
    section,
    /<span className=\{styles\.rowTitle\}>\{imageManaged \? '镜像内置 JDK' : '已安装 JDK'\}<\/span>/,
  );
  assert.match(section, /\{!imageManaged && !javaUninstallSupported\(java\) && readyCount > 0 \? \(/);
  assert.match(section, /\{!imageManaged && javaUninstallSupported\(java\) && readyCount > 0 \? \(/);
  assert.match(section, /const uninstallVisible = view\.ready && view\.environmentId !== '' && javaUninstallSupported\(java\);/);
  assert.match(section, /installationView\(installation, providers\)/);
  assert.match(section, /\{confirmUninstall === undefined \? null : \(/);
  assert.match(section, /imageManaged\s*\?\s*'当前镜像未提供可绑定的内置 JDK/);

  // 页面标题辅助说明与引导计划也不把镜像内置 JDK 说成可在线安装
  const page = readFileSync(
    new URL('../src/pages/environments/EnvironmentsPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /javaImageManaged\(env\.data\?\.java\)/);
  assert.match(page, /JDK 由镜像提供并随镜像更新，可在实例中绑定/);
  const onboarding = readFileSync(
    new URL('../src/onboarding/OnboardingStepEnvironment.tsx', import.meta.url),
    'utf8',
  );
  assert.match(onboarding, /const imageManagedJava = envData\?\.java\.imageManaged === true;/);
  assert.match(onboarding, /imageManagedJava\s*\? '根据节点已选装的插件，当前运行环境如下：'/);
});

test('JDK 卸载确认按当前清单复核，条目消失或回退后不能继续', () => {
  assert.equal(javaUninstallConfirmState(READY, [{ ...READY, state: 'ready' }]).stale, false);
  const removed = javaUninstallConfirmState(READY, []);
  assert.equal(removed.stale, true);
  assert.match(removed.reason, /不在节点清单中/);
  const broken = javaUninstallConfirmState(READY, [{ ...READY, state: 'unavailable' }]);
  assert.equal(broken.stale, true);
  assert.match(broken.reason, /不是就绪状态/);
  assert.equal(javaUninstallConfirmState(undefined, []).stale, false);
});

/* ------------------------------ 项目镜像卸载 ------------------------------ */

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const OTHER_IMAGE_ID = `sha256:${'b'.repeat(64)}`;
const imageBase = {
  id: 'steam-games',
  name: 'Steam 游戏',
  reference: 'docker.io/x/y:steam-games-latest',
  status: 'installed',
  imageId: IMAGE_ID,
};

test('镜像卸载入口要求节点支持、已有标签和完整镜像 ID', () => {
  const remove = imageRemoveMeta(imageBase, true);
  assert.equal(remove.visible, true);
  assert.match(remove.hint, /只移除本地当前标签/);
  assert.match(remove.hint, /请勿用外部 Docker CLI 修改/);
  assert.equal(imageRemoveMeta({ ...imageBase, status: 'tagPresent' }, true).visible, true);
  assert.equal(imageRemoveMeta(imageBase, false).visible, false);
  assert.equal(imageRemoveMeta(imageBase, undefined).visible, false);
  assert.equal(imageRemoveMeta({ ...imageBase, status: 'missing' }, true).visible, false);
  assert.equal(imageRemoveMeta({ ...imageBase, imageId: 'abc123' }, true).visible, false);
  assert.equal(isCompleteImageId(IMAGE_ID), true);
  assert.equal(isCompleteImageId('a'.repeat(64)), true);
  assert.equal(isCompleteImageId('abc123'), false);
  assert.equal(isCompleteImageId(`sha256:${'a'.repeat(63)}`), false);
  assert.equal(isCompleteImageId(undefined), false);
});

test('镜像卸载门禁校验完整 ID 与确认时的 expectedImageId', () => {
  const docker = { status: 'ready', registryMirrors: [], images: [], removeSupported: true };
  const base = { docker, image: imageBase, submitting: false, blocked: false, removeSupported: true };
  assert.equal(dockerRemoveGate(base).allowed, true);
  assert.match(dockerRemoveGate({ ...base, removeSupported: false }).reason, /未声明镜像移除能力/);
  assert.match(dockerRemoveGate({ ...base, image: { ...imageBase, imageId: '' } }).reason, /完整的镜像 ID/);
  assert.match(dockerRemoveGate({ ...base, image: { ...imageBase, status: 'missing' } }).reason, /本地还没有该标签/);
  assert.match(dockerRemoveGate({ ...base, submitting: true }).reason, /正在提交/);
  assert.match(dockerRemoveGate({ ...base, blocked: true }).reason, /目标节点当前不可提交/);
  assert.match(
    dockerRemoveGate({
      ...base,
      blockingOperation: operation({ kind: 'docker', target: 'steam-games', phase: 'needsReview' }),
    }).reason,
    /待核对/,
  );
  assert.equal(dockerRemoveGate({ ...base, expectedImageId: IMAGE_ID }).allowed, true);
  assert.equal(dockerRemoveGate({ ...base, expectedImageId: IMAGE_ID.toUpperCase() }).allowed, true);
  assert.match(dockerRemoveGate({ ...base, expectedImageId: OTHER_IMAGE_ID }).reason, /ID 已变化/);
  assert.match(dockerRemoveGate({ ...base, expectedImageId: 'abc' }).reason, /不完整/);
});

test('镜像卸载确认按当前标签与镜像 ID 复核，迟到快照不能替换目标', () => {
  const target = {
    imageId: 'steam-games',
    expectedImageId: IMAGE_ID,
    name: 'Steam 游戏',
    reference: 'docker.io/x/y:steam-games-latest',
  };
  const fresh = dockerRemoveConfirmState(target, [imageBase]);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.expectedImageId, IMAGE_ID);
  const removed = dockerRemoveConfirmState(target, []);
  assert.equal(removed.stale, true);
  assert.match(removed.reason, /不在当前项目目录/);
  const gone = dockerRemoveConfirmState(target, [{ ...imageBase, status: 'missing' }]);
  assert.equal(gone.stale, true);
  assert.match(gone.reason, /不在本地镜像/);
  const changed = dockerRemoveConfirmState(target, [{ ...imageBase, imageId: OTHER_IMAGE_ID }]);
  assert.equal(changed.stale, true);
  assert.match(changed.reason, /镜像 ID 已变化/);
  assert.equal(dockerRemoveConfirmState(undefined, [imageBase]).stale, false);
});

test('卸载操作与请求键区分，未知结果不能换意图重发', () => {
  assert.equal(operationKindLabel('java', 'remove'), 'JDK 卸载');
  assert.equal(operationKindLabel('docker', 'remove'), '镜像卸载');
  assert.equal(
    operationTitle(
      operation({
        kind: 'java',
        action: 'remove',
        target: READY.environmentId,
        targetLabel: '星辰全球源 · Java 21',
      }),
      { providers: PROVIDERS },
    ),
    'JDK 卸载 · 星辰全球源 · Java 21',
  );
  assert.match(
    operationTitle(operation({ kind: 'java', action: 'remove', target: READY.environmentId }), { providers: PROVIDERS }),
    /JDK 卸载 · 11111111/,
  );
  assert.match(
    operationTitle(operation({ kind: 'docker', action: 'remove', target: 'unknown' }), { images: [] }),
    /镜像卸载/,
  );
  assert.equal(javaUninstallRequestKey('node-a', READY.environmentId), `java-uninstall|node-a|${READY.environmentId}`);
  assert.equal(
    dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID),
    `docker|node-a|remove|steam-games|${IMAGE_ID}`,
  );
  // 同一标签指向新构建时键不同：未确定结果不能用原号提交不同构建，也不能换新号重发
  assert.notEqual(
    dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID),
    dockerRemoveRequestKey('node-a', 'steam-games', OTHER_IMAGE_ID),
  );
  assert.match(
    dockerPendingConflict(
      { key: dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID), requestId: 'id-1' },
      dockerRemoveRequestKey('node-a', 'steam-games', OTHER_IMAGE_ID),
    ),
    /不同标签构建/,
  );
  assert.equal(
    dockerPendingConflict(
      { key: dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID), requestId: 'id-1' },
      dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID),
    ),
    undefined,
  );
  assert.deepEqual(
    reuseRequestId(
      { key: dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID), requestId: 'id-1' },
      dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID),
      () => 'id-2',
    ),
    { requestId: 'id-1', reused: true },
  );
  // 换意图同样被拦
  assert.match(
    dockerPendingConflict(
      { key: dockerRemoveRequestKey('node-a', 'steam-games', IMAGE_ID), requestId: 'id-1' },
      dockerRequestKey('node-a', 'steam-games'),
    ),
    /不能改用另一种操作/,
  );
});

/* ------------------------------ Windows / Linux 受管 SteamCMD ------------------------------ */

const steamcmdEnv = (overrides = {}) => ({
  state: 'missing',
  actions: { install: { enabled: true } },
  ...overrides,
});

test('受管 SteamCMD 支持 Windows 与 Linux x86_64，其他平台与架构不展示', () => {
  assert.equal(steamcmdPlatformSupported('windows', 'x86_64'), true);
  assert.equal(steamcmdPlatformSupported(' Windows ', 'X86_64'), true);
  // 与后端既有 x64 口径和节点名册中的历史 amd64 写法兼容
  assert.equal(steamcmdPlatformSupported('windows', 'amd64'), true);
  assert.equal(steamcmdPlatformSupported('linux', 'x86_64'), true);
  assert.equal(steamcmdPlatformSupported(' Linux ', 'AMD64 '), true);
  assert.equal(steamcmdPlatformSupported('linux', 'arm64'), false);
  assert.equal(steamcmdPlatformSupported('windows', 'arm64'), false);
  assert.equal(steamcmdPlatformSupported('windows', 'x86'), false);
  assert.equal(steamcmdPlatformSupported('darwin', 'x86_64'), false);
  assert.equal(steamcmdPlatformSupported('', 'x86_64'), false);
  assert.equal(steamcmdPlatformSupported('windows', ''), false);
  assert.equal(steamcmdPlatformSupported(undefined, undefined), false);
});

test('SteamCMD 状态区分已安装、缺失、暂不可用、未知与旧插件缺省', () => {
  const installed = steamcmdStatusMeta(
    steamcmdEnv({ state: 'installed', directory: 'D:\\GSM\\steamcmd', reason: '部署时仍需首次探测' }),
  );
  assert.equal(installed.ready, true);
  assert.equal(installed.label, '已安装');
  assert.match(installed.hint, /首次探测/);

  const missing = steamcmdStatusMeta(steamcmdEnv());
  assert.equal(missing.ready, false);
  assert.equal(missing.label, '未安装');
  assert.equal(missing.tone, 'amber');

  const unavailable = steamcmdStatusMeta(steamcmdEnv({ state: 'unavailable', reason: '读取目录权限不足' }));
  assert.equal(unavailable.ready, false);
  assert.equal(unavailable.label, '暂不可用');
  assert.notEqual(unavailable.label, '未安装');

  const legacy = steamcmdStatusMeta(undefined);
  assert.equal(legacy.ready, false);
  assert.match(legacy.label, /未提供/);
  assert.match(legacy.hint, /不推断为缺失/);

  const unknown = steamcmdStatusMeta(steamcmdEnv({ state: 'checking' }));
  assert.equal(unknown.ready, false);
  assert.match(unknown.label, /未识别状态：checking/);
  assert.match(unknown.hint, /不把未知状态当成缺失/);
});

test('SteamCMD 安装门禁只放行节点明确缺失且动作允许的提交', () => {
  assert.equal(
    steamcmdInstallGate({ steamcmd: steamcmdEnv(), submitting: false, blocked: false }).allowed,
    true,
  );
  // 即使 node 声明可安装，本地目标阻断、提交中与未确认的旧插件状态都不开放提交
  assert.match(
    steamcmdInstallGate({ steamcmd: steamcmdEnv(), submitting: false, blocked: true }).reason,
    /目标节点当前不可提交/,
  );
  assert.match(
    steamcmdInstallGate({ steamcmd: steamcmdEnv(), submitting: true, blocked: false }).reason,
    /正在提交/,
  );
  assert.match(
    steamcmdInstallGate({ submitting: false, blocked: false }).reason,
    /未返回受管 SteamCMD 状态/,
  );
  // 已安装（含待部署探测）、unavailable、未知状态都不能按缺失重复安装
  assert.match(
    steamcmdInstallGate({
      steamcmd: steamcmdEnv({ state: 'installed', directory: 'D:\\GSM\\steamcmd' }),
      submitting: false,
      blocked: false,
    }).reason,
    /SteamCMD 已安装/,
  );
  const unavailableGate = steamcmdInstallGate({
    steamcmd: steamcmdEnv({ state: 'unavailable' }),
    submitting: false,
    blocked: false,
  });
  assert.equal(unavailableGate.allowed, false);
  assert.match(unavailableGate.reason, /当前不可用/);
  assert.match(
    steamcmdInstallGate({ steamcmd: steamcmdEnv({ state: 'checking' }), submitting: false, blocked: false })
      .reason,
    /状态未识别/,
  );
  // 后端动作声明是独立门禁；禁用时原样展示原因，缺原因也有明确阻断说明
  assert.equal(
    steamcmdInstallGate({
      steamcmd: steamcmdEnv({ actions: { install: { enabled: false, reason: '节点维护中，暂不受理安装' } } }),
      submitting: false,
      blocked: false,
    }).reason,
    '节点维护中，暂不受理安装',
  );
  assert.match(
    steamcmdInstallGate({
      steamcmd: steamcmdEnv({ actions: { install: { enabled: false } } }),
      submitting: false,
      blocked: false,
    }).reason,
    /不允许安装 SteamCMD/,
  );
  assert.match(
    steamcmdInstallGate({ steamcmd: { state: 'missing' }, submitting: false, blocked: false }).reason,
    /不允许安装 SteamCMD/,
  );
});

test('SteamCMD 在途与待核对操作独占目标，终态或无关操作不阻断', () => {
  const running = operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'running' });
  const pending = operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'pending' });
  const review = operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'needsReview' });
  assert.equal(blockingSteamcmdOperation([running]), running);
  assert.equal(blockingSteamcmdOperation([pending]), pending);
  assert.equal(blockingSteamcmdOperation([review]), review);
  assert.equal(blockingSteamcmdOperation([operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'succeeded' })]), undefined);
  assert.equal(blockingSteamcmdOperation([operation({ kind: 'steamcmd', target: 'java', phase: 'running' })]), undefined);
  assert.equal(blockingSteamcmdOperation([operation({ kind: 'java', target: 'steamcmd', phase: 'running' })]), undefined);
  assert.equal(blockingSteamcmdOperation([]), undefined);
  assert.match(
    steamcmdInstallGate({
      steamcmd: steamcmdEnv(),
      submitting: false,
      blocked: false,
      blockingOperation: running,
    }).reason,
    /SteamCMD 正在安装/,
  );
  assert.match(
    steamcmdInstallGate({
      steamcmd: steamcmdEnv(),
      submitting: false,
      blocked: false,
      blockingOperation: review,
    }).reason,
    /待核对/,
  );
  assert.equal(
    blockingSteamcmdOperation([
      operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'failed' }),
      operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'cancelled' }),
      operation({ kind: 'steamcmd', target: 'steamcmd', phase: 'succeeded' }),
    ]),
    undefined,
  );
  assert.equal(
    steamcmdInstallGate({ steamcmd: steamcmdEnv(), submitting: false, blocked: false }).allowed,
    true,
  );
});

test('SteamCMD 请求号按节点隔离，同一节点重试复用原号', () => {
  assert.equal(steamcmdRequestKey('node-a'), 'steamcmd|node-a');
  assert.notEqual(steamcmdRequestKey('node-a'), steamcmdRequestKey('node-b'));
  const key = steamcmdRequestKey('node-a');
  const first = reuseRequestId(undefined, key, () => 'request-1');
  assert.deepEqual(first, { requestId: 'request-1', reused: false });
  assert.deepEqual(reuseRequestId({ key, requestId: 'request-1' }, key, () => 'request-2'), {
    requestId: 'request-1',
    reused: true,
  });
  assert.deepEqual(
    reuseRequestId({ key, requestId: 'request-1' }, steamcmdRequestKey('node-b'), () => 'request-3'),
    { requestId: 'request-3', reused: false },
  );
});

test('SteamCMD 回执按真实阶段提示，不把失败或重放终态说成已受理', () => {
  const receipt = (phase, extra = {}) =>
    steamcmdReceiptNotice({ operationId: 'op-receipt', phase, error: '', message: '', ...extra });

  for (const phase of ['pending', 'running']) {
    const pending = receipt(phase);
    assert.equal(pending.tone, 'info');
    assert.match(pending.text, /已受理 SteamCMD 安装（操作 op-receipt）/);
    assert.match(pending.text, /本页继续按原编号查询/);
  }

  const succeeded = receipt('succeeded');
  assert.equal(succeeded.tone, 'success');
  assert.match(succeeded.text, /已完成/);
  assert.doesNotMatch(succeeded.text, /已受理/);

  const failed = receipt('failed', { error: '节点会话已失效' });
  assert.equal(failed.tone, 'danger');
  assert.match(failed.text, /安装失败（操作 op-receipt）：节点会话已失效/);
  assert.match(failed.text, /请核对后重新提交/);
  assert.doesNotMatch(failed.text, /已受理/);
  assert.match(receipt('failed', { message: '节点拒绝写入受管目录' }).text, /节点拒绝写入受管目录/);
  assert.match(receipt('failed').text, /节点未返回失败原因/);

  const cancelled = receipt('cancelled');
  assert.equal(cancelled.tone, 'warning');
  assert.match(cancelled.text, /已取消/);
  assert.doesNotMatch(cancelled.text, /已受理/);

  const review = receipt('needsReview');
  assert.equal(review.tone, 'warning');
  assert.match(review.text, /结果待核对/);
  assert.match(review.text, /按原编号查询/);
  assert.doesNotMatch(review.text, /已受理/);

  for (const phase of ['unexpected', '']) {
    const unknown = receipt(phase);
    assert.equal(unknown.tone, 'warning');
    assert.match(unknown.text, /阶段未识别/);
    assert.match(unknown.text, /op-receipt/);
    assert.doesNotMatch(unknown.text, /已受理/);
  }
  assert.match(receipt('').text, /未返回/);
  assert.match(steamcmdReceiptNotice({ operationId: '', phase: 'failed' }).text, /未返回操作编号/);
});

test('SteamCMD 操作使用既有快照、轮询、原号核对与任务标签', () => {
  const accepted = operation({
    kind: 'steamcmd',
    target: 'steamcmd',
    phase: 'running',
    operationId: 'steamcmd-op-1',
  });
  assert.equal(operationKindLabel('steamcmd'), 'SteamCMD 安装');
  assert.equal(operationTitle(accepted), 'SteamCMD 安装');
  assert.match(operationTitle(operation({ kind: 'steamcmd', target: 'future' })), /future/);
  assert.equal(taskTypeLabel('environment.steamcmd'), 'SteamCMD 安装');
  assert.equal(needsEnvironmentPolling([accepted]), true);
  assert.equal(needsEnvironmentPolling([{ ...accepted, phase: 'needsReview' }]), true);
  assert.equal(needsEnvironmentPolling([{ ...accepted, phase: 'succeeded' }]), false);
  const retained = { key: 'steamcmd|node-a', requestId: 'steamcmd-op-1' };
  assert.equal(retainedEnvironmentOperation(retained, [accepted]), accepted);
  assert.equal(
    retainedEnvironmentRequestCleared({ pending: retained, operations: [accepted], snapshotReady: true }),
    false,
  );
  assert.equal(
    retainedEnvironmentRequestCleared({
      pending: retained,
      operations: [{ ...accepted, phase: 'succeeded' }],
      snapshotReady: false,
    }),
    true,
  );
  const merged = mergeSubmittedOperation({ phase: 'ready', data: snapshot() }, accepted);
  assert.equal(merged.data.operations[0].operationId, 'steamcmd-op-1');
});

test('环境页只在 Windows/Linux x86_64 挂载 SteamCMD 区，回执、拒绝消息与原号核对接入完整', () => {
  const api = readFileSync(new URL('../src/api/environments.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../src/pages/environments/EnvironmentsPage.tsx', import.meta.url), 'utf8');
  const section = readFileSync(
    new URL('../src/pages/environments/SteamcmdEnvironmentSection.tsx', import.meta.url),
    'utf8',
  );
  assert.match(api, /export function nodeSteamcmdInstallPath\(nodeId: string\): string \{[\s\S]*?\/steamcmd\/install/);
  assert.match(api, /installSteamcmd: \(nodeId: string, input: SteamcmdInstallInput\)[\s\S]*?method: 'POST'[\s\S]*?body: JSON\.stringify\(input\)/);
  assert.match(page, /environmentTargetNodeId\(\{/);
  assert.match(page, /const showSteamcmd = env\.data !== undefined && steamcmdPlatformSupported\(env\.data\.os, env\.data\.arch\)/);
  // 离线快照没有已核实平台时不从节点名册补值，更不显示为缺失
  assert.doesNotMatch(page, /steamcmdPlatformSupported\([^)]*rosterNode/);
  assert.match(page, /目标节点的 JDK、Docker 与 SteamCMD 环境/);
  assert.doesNotMatch(page, /Windows 受管 SteamCMD 的安装、核验、更新、卸载/);
  assert.match(page, /\{showSteamcmd \? \([\s\S]*?<SteamcmdEnvironmentSection[\s\S]*?key=\{`steamcmd:\$\{workspaceKey\}`\}/);
  assert.doesNotMatch(section, /Modal/);
  assert.match(section, /const showInstall = state === 'missing'/);
  assert.match(section, /const gate = steamcmdInstallGate\(\{/);
  assert.match(section, /loading=\{submitting\}[\s\S]*?disabled=\{!gate\.allowed && !submitting\}[\s\S]*?aria-busy=\{submitting\}/);
  assert.match(section, /aria-describedby=\{`\$\{nodeId\}-steamcmd-install-note`\}/);
  assert.match(section, /blockingSteamcmdOperation\(env\.operations\)/);
  assert.match(section, /retainedEnvironmentRequestCleared\(\{/);
  assert.match(section, /retainedEnvironmentOperation\(pending, env\.operations\)/);
  assert.match(section, /environmentsApi\.installSteamcmd\(nodeId, \{[\s\S]*?requestId: next\.requestId/);
  assert.match(section, /onSubmitted\(operation\)/);
  assert.match(section, /onReload\(\)/);
  assert.match(section, /const receipt = steamcmdReceiptNotice\(operation\);[\s\S]*?onNotice\(receipt\.tone, receipt\.text\);/);
  assert.doesNotMatch(section, /onNotice\(\s*'info',\s*`已受理/);
  assert.match(section, /提交 SteamCMD 安装被拒绝：\$\{failure\.text\}。修正后重试会使用新的请求号。/);
  assert.match(section, /提交 SteamCMD 安装的结果未知：\$\{failure\.text\}。请点「刷新」核对原操作；重试沿用同一请求号，仅派发一次。/);
  assert.match(section, /failure\.unknown[\s\S]*?\{ key, requestId: next\.requestId, baseSeq: snapshotSeqRef\.current \}[\s\S]*?: undefined/);
  assert.match(section, /节点未提供受管 SteamCMD 状态/);
  assert.match(section, /SteamCMD 目录（节点回报）/);
});

/* ------------------------------ 已安装清单 ------------------------------ */

test('损坏项只有 UUID 时按编号兜底且不能进就绪选项', () => {
  const view = installationView(BROKEN, PROVIDERS);
  assert.equal(view.ready, false);
  assert.equal(view.environmentId, BROKEN.environmentId);
  assert.match(view.title, /不可用/);
  assert.equal(view.reason, '版本文件缺失');
  const readyView = installationView(READY, PROVIDERS);
  assert.equal(readyView.ready, true);
  assert.match(readyView.title, /Java 21 · 星辰全球源 · GA（正式） · 21\.0\.2/);
  assert.deepEqual(readyInstallations(javaEnv({ installations: [READY, BROKEN] })), [READY]);
  assert.equal(shortId('11111111-1111-4111-8111-111111111111'), '11111111');
});

/* ------------------------------ 原操作 ------------------------------ */

test('阶段映射：进行中才需要继续查询，待核查不是成功', () => {
  assert.deepEqual(
    { active: operationPhaseMeta('running').active, success: operationPhaseMeta('running').success },
    { active: true, success: false },
  );
  assert.equal(operationPhaseMeta('pending').active, true);
  assert.equal(operationPhaseMeta('needsReview').needsReview, true);
  assert.equal(operationPhaseMeta('needsReview').success, false);
  assert.equal(operationPhaseMeta('succeeded').success, true);
  assert.equal(operationPhaseMeta('failed').failure, true);
  assert.equal(operationPhaseMeta('cancelled').active, false);
  const raw = operationPhaseMeta('extracting');
  assert.equal(raw.label, 'extracting');
  assert.equal(raw.active, false);
  assert.equal(operationPhaseMeta('').label, '未返回阶段');
  assert.equal(hasActiveOperations([operation()]), true);
  assert.equal(hasActiveOperations([operation({ phase: 'succeeded' })]), false);
  assert.equal(operationKindLabel('java'), 'JDK 安装');
  assert.equal(operationKindLabel('docker'), '镜像安装');
  assert.equal(operationKindLabel('other'), 'other');
});

test('字节进度只在同时拿到可信已传与总量时给出百分比', () => {
  assert.equal(parseByteCount('123'), 123n);
  assert.equal(parseByteCount('-1'), undefined);
  assert.equal(parseByteCount('1.5'), undefined);
  assert.equal(parseByteCount(undefined), undefined);
  assert.deepEqual(operationProgress(operation({ bytes: '123' })), { sizes: '已传输 123 B' });
  const half = operationProgress(operation({ bytes: '50', totalBytes: '100' }));
  assert.equal(half.percent, 50);
  assert.equal(half.sizes, '50 B / 100 B');
  // 已传超过总量或总量为 0：不产生伪造百分比
  assert.deepEqual(operationProgress(operation({ bytes: '200', totalBytes: '100' })), { sizes: '已传输 200 B' });
  assert.deepEqual(operationProgress(operation({ bytes: '10', totalBytes: '0' })), { sizes: '已传输 10 B' });
  // 传完也不显示 100%
  assert.equal(operationProgress(operation({ bytes: '100', totalBytes: '100' })).percent, 99.9);
  assert.equal(downloadChannelLabel('public'), '同源公开通道');
  assert.equal(downloadChannelLabel('accelerated'), '星辰加速通道');
  assert.equal(downloadChannelLabel('existing'), '已有本地文件');
  assert.equal(downloadChannelLabel(undefined), '');
});

test('操作标题只翻译已知结构，未知 target 原样展示', () => {
  assert.equal(
    operationTitle(operation(), { providers: PROVIDERS, images: [] }),
    '星辰全球源 · Java 21 · GA（正式）',
  );
  assert.match(operationTitle(operation({ kind: 'java', target: 'legacy' }), { providers: PROVIDERS }), /legacy/);
  const images = [
    { id: 'steam-games', name: 'Steam 游戏', reference: 'docker.io/x/y:steam-games-latest', status: 'missing' },
  ];
  assert.equal(
    operationTitle(operation({ kind: 'docker', target: 'steam-games' }), { images }),
    'Steam 游戏（docker.io/x/y:steam-games-latest）',
  );
  assert.match(operationTitle(operation({ kind: 'docker', target: 'unknown' }), { images }), /unknown/);
});

/* ------------------------------ 提交与请求号 ------------------------------ */

/** 与 ApiError 同形状（status + message），避免测试依赖浏览器请求层模块 */
class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

test('提交结果未知与明确拒绝分开处理', () => {
  const timeout = new HttpError('请求超时', 0);
  assert.equal(submitFailureMeta(timeout).unknown, true);
  const serverError = new HttpError('后端处理失败', 502);
  assert.equal(submitFailureMeta(serverError).unknown, true);
  const rejected = new HttpError('请求被拒绝：返回 409（参数冲突）', 409);
  assert.equal(submitFailureMeta(rejected).unknown, false);
  assert.match(submitFailureMeta(rejected).text, /409/);
  assert.equal(submitFailureMeta(new Error('随机错误')).unknown, true);
});

test('同目标同参数沿用请求号，换节点或参数必须换新号', () => {
  const key = javaRequestKey('node-a', { provider: 'sponsor', major: 21, channel: 'ga' });
  assert.equal(key, 'java|node-a|sponsor:21:ga');
  const first = reuseRequestId(undefined, key, () => 'id-1');
  assert.deepEqual(first, { requestId: 'id-1', reused: false });
  const again = reuseRequestId({ key, requestId: 'id-1' }, key, () => 'id-2');
  assert.deepEqual(again, { requestId: 'id-1', reused: true });
  const otherTarget = javaRequestKey('node-a', { provider: 'sponsor', major: 17, channel: 'ga' });
  assert.deepEqual(reuseRequestId({ key, requestId: 'id-1' }, otherTarget, () => 'id-3'), {
    requestId: 'id-3',
    reused: false,
  });
  const otherNode = javaRequestKey('node-b', { provider: 'sponsor', major: 21, channel: 'ga' });
  assert.equal(otherNode, 'java|node-b|sponsor:21:ga');
});

/* ------------------------------ 实例绑定 ------------------------------ */

test('初始绑定：已保存项仍就绪时选中，不可用时保持原值', () => {
  assert.equal(savedEnvironmentId('native', { mode: 'native', startCommand: '', environmentId: READY.environmentId }), READY.environmentId);
  assert.equal(savedEnvironmentId('docker', { mode: 'docker', image: '', ports: [], mounts: [] }), '');
  assert.equal(savedEnvironmentId('native', { mode: 'native', startCommand: '' }), '');
  assert.equal(initialEnvironmentSelection(READY.environmentId, [READY, BROKEN]), READY.environmentId);
  assert.equal(initialEnvironmentSelection(BROKEN.environmentId, [READY, BROKEN]), ENVIRONMENT_KEEP);
  assert.equal(initialEnvironmentSelection(READY.environmentId, undefined), ENVIRONMENT_KEEP);
  assert.equal(initialEnvironmentSelection(undefined, [READY]), '');
});

test('绑定提交：省略保留、显式 null 清除、Docker 与不可绑定不提交', () => {
  const saved = READY.environmentId;
  // 新建不指定：省略字段
  assert.equal(environmentBindingPayload({ mode: 'native', selection: '', bindable: true }), undefined);
  // 编辑未改动：保持原绑定 → 省略，由后端保留
  assert.equal(
    environmentBindingPayload({ mode: 'native', selection: ENVIRONMENT_KEEP, saved, bindable: true }),
    undefined,
  );
  // 显式选择不指定且原来有绑定 → null
  assert.equal(environmentBindingPayload({ mode: 'native', selection: '', saved, bindable: true }), null);
  // 选择某 JDK → 字符串
  assert.equal(
    environmentBindingPayload({ mode: 'pty', selection: BROKEN.environmentId, saved, bindable: true }),
    BROKEN.environmentId,
  );
  // 编辑原值未变：同样省略，不重新提交同一个 UUID
  assert.equal(
    environmentBindingPayload({ mode: 'native', selection: saved, saved, bindable: true }),
    undefined,
  );
  // Runner 不可绑定：不提交新绑定，也不清空原值
  assert.equal(
    environmentBindingPayload({ mode: 'native', selection: saved, saved, bindable: false }),
    undefined,
  );
  // Docker 永不提交该字段
  assert.equal(environmentBindingPayload({ mode: 'docker', selection: saved, saved, bindable: true }), undefined);
  assert.equal(environmentBindingPayload({ mode: 'docker', selection: '', saved, bindable: true }), undefined);
});

test('写入配置时省略即删除字段，null 与 UUID 原样写入', () => {
  const base = { mode: 'native', startCommand: 'java -jar a.jar', environmentId: READY.environmentId };
  const omitted = withEnvironmentBinding(base, { mode: 'native', selection: ENVIRONMENT_KEEP, saved: READY.environmentId, bindable: true });
  assert.equal('environmentId' in omitted, false);
  const cleared = withEnvironmentBinding(base, { mode: 'native', selection: '', saved: READY.environmentId, bindable: true });
  assert.equal(cleared.environmentId, null);
  const bound = withEnvironmentBinding(
    { mode: 'pty', startCommand: 'bash run.sh' },
    { mode: 'pty', selection: BROKEN.environmentId, bindable: true },
  );
  assert.equal(bound.environmentId, BROKEN.environmentId);
  const docker = { mode: 'docker', image: 'x', ports: [], mounts: [] };
  assert.deepEqual(withEnvironmentBinding(docker, { mode: 'docker', selection: READY.environmentId, bindable: true }), docker);
});

test('选项只包含就绪项与当前保留项，清单未就绪时不列出旧 JDK', () => {
  const options = environmentBindingOptions([READY, BROKEN], PROVIDERS, '');
  assert.equal(options.length, 2);
  assert.equal(options[0].value, '');
  assert.match(options[1].label, /Java 21/);
  const keepOptions = environmentBindingOptions(undefined, PROVIDERS, ENVIRONMENT_KEEP);
  assert.deepEqual(keepOptions.map((item) => item.value), ['', ENVIRONMENT_KEEP]);
  assert.match(keepOptions[1].label, /保持原绑定/);
  // Java 清单未就绪：只留「不指定」与可读的原值标签，不给可选的旧 JDK
  const stale = environmentBindingOptions([READY], PROVIDERS, READY.environmentId, { allowSelect: false });
  assert.deepEqual(stale.map((item) => item.value), ['', READY.environmentId]);
  assert.match(stale[1].label, /清单未就绪/);
  // 后端只返回 UUID/状态/原因时也能给出可读标签
  assert.equal(initialEnvironmentSelection(BROKEN.environmentId, [BROKEN]), ENVIRONMENT_KEEP);
});

test('字段能力：Runner 就绪即可清除，旧 Runner 与读取失败只读保留', () => {
  const full = environmentSelectState({ bindingReady: true, phase: 'ready', statusReady: true });
  assert.deepEqual(full, { canBind: true, canClear: true, readOnly: false });
  // Runner 就绪但 Java 清单未就绪：只能清除，不能选 JDK
  const clearOnly = environmentSelectState({ bindingReady: true, phase: 'ready', statusReady: false });
  assert.equal(clearOnly.canBind, false);
  assert.equal(clearOnly.canClear, true);
  assert.equal(clearOnly.readOnly, false);
  assert.match(clearOnly.reason, /只能显式选择「不指定」清除|仍可显式选择「不指定」清除/);
  // 旧 Runner：整体只读
  const oldRunner = environmentSelectState({ bindingReady: false, phase: 'ready', statusReady: true });
  assert.equal(oldRunner.readOnly, true);
  assert.match(oldRunner.reason, /Runner 不支持绑定 JDK/);
  // 读取失败或读取中：只读保留
  assert.equal(environmentSelectState({ bindingReady: true, phase: 'error', error: '读取失败' }).readOnly, true);
  assert.match(environmentSelectState({ bindingReady: true, phase: 'loading' }).reason, /正在读取/);
  assert.match(environmentBindingHelp('docker'), /镜像内的 Java/);
  assert.match(environmentBindingHelp('native'), /下一次启动/);
  // 文案口径：把所选 JDK 的 bin 添加在原 PATH 之前，而不是把原 PATH 说成前缀
  assert.match(environmentBindingHelp('native'), /原 PATH 之前/);
  assert.match(installationView(READY, PROVIDERS).detail, /原 PATH 之前/);
});

/* ------------------------------ 新建实例的绑定提交 ------------------------------ */

const NODE_OPTIONS = {
  nodeId: 'node-a',
  basePath: '/srv',
  suggestedPath: '/srv/a',
  modes: ['native', 'pty'],
  directoryPreview: false,
  directoryBinding: false,
  limits: [],
  udp: true,
  env: true,
  workingDir: true,
  gracefulStop: true,
  forceStop: true,
  stopOnStdinEof: false,
  images: [],
  reasons: [],
  os: 'linux',
  fileRoot: '/',
  byMode: { native: { limits: true }, pty: {} },
};

const createDraft = (overrides = {}) => ({
  ...newWizardDraft(),
  nodeId: 'node-a',
  mode: 'native',
  name: '实例 A',
  // 手填已有宿主目录，避免依赖节点的建议目录创建能力
  workDir: '/srv/a',
  workDirSource: 'manual',
  workDirView: 'host',
  config: { ...newWizardDraft().config, startCommand: 'java -jar a.jar' },
  ...overrides,
});

test('新建时选了 JDK 但无法确认可绑定就阻止提交，不静默丢掉选择', () => {
  const withBinding = createDraft({
    config: {
      ...newWizardDraft().config,
      startCommand: 'java -jar a.jar',
      environmentId: READY.environmentId,
    },
  });
  const blocked = buildCreatePayload(withBinding, 'req-1', { options: NODE_OPTIONS, nodeOs: 'linux' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors.environmentId, /无法确认可绑定/);
  const allowed = buildCreatePayload(withBinding, 'req-1', {
    options: NODE_OPTIONS,
    nodeOs: 'linux',
    javaBindable: true,
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.payload.config.environmentId, READY.environmentId);
  // 没选运行环境：保持省略，不影响普通创建
  const none = buildCreatePayload(createDraft(), 'req-2', { options: NODE_OPTIONS, nodeOs: 'linux' });
  assert.equal(none.ok, true);
  assert.equal('environmentId' in none.payload.config, false);
});

/* ------------------------------ 只改预设的分支判定 ------------------------------ */

const editSnapshot = (overrides = {}) => ({
  gamePresetId: 'preset-1',
  name: '帕鲁主世界',
  workDir: '/srv/gsm/palworld',
  createDirectory: false,
  config: { mode: 'native', startCommand: 'java -jar server.jar' },
  stopInput: '',
  portChanges: [],
  ...overrides,
});

test('只改预设仍走元数据分支，改动运行环境必须计入运行参数', () => {
  // 只改预设、绑定意图未变（都省略）：presetOnly
  const presetOnly = presetEditDiff(editSnapshot(), editSnapshot({ gamePresetId: 'preset-2' }));
  assert.equal(presetOnly.presetChanged, true);
  assert.equal(presetOnly.runtimeChanged, false);
  assert.equal(presetOnly.presetOnly, true);
  // 显式清除绑定：即使只改了预设，也不能落到元数据分支
  const withClear = presetEditDiff(
    editSnapshot({ environmentBinding: undefined }),
    editSnapshot({ gamePresetId: 'preset-2', environmentBinding: null }),
  );
  assert.equal(withClear.runtimeChanged, true);
  assert.equal(withClear.presetOnly, false);
  // 绑定新 JDK 同样算运行参数变化
  const withBind = presetEditDiff(editSnapshot(), editSnapshot({ environmentBinding: 'uuid-1' }));
  assert.equal(withBind.runtimeChanged, true);
  assert.equal(withBind.presetOnly, false);
  // 只改绑定、预设未变：不是只改预设
  const bindOnly = presetEditDiff(
    editSnapshot({ environmentBinding: undefined }),
    editSnapshot({ environmentBinding: 'uuid-1' }),
  );
  assert.equal(bindOnly.presetChanged, false);
  assert.equal(bindOnly.presetOnly, false);
  // 完全未改动：既不算预设变化也不算运行参数变化
  const untouched = presetEditDiff(editSnapshot(), editSnapshot());
  assert.deepEqual(untouched, { presetChanged: false, runtimeChanged: false, presetOnly: false });
});

/* ------------------------------ 路由入口 ------------------------------ */

test('环境管理路由：单节点共享目标、多节点携带并解码节点编号、普通用户不进入', () => {
  // 单节点/预览：不带节点编号，页面用共享上下文的唯一目标
  assert.deepEqual(resolveLocation('#/environments', 'admin'), { route: 'environments' });
  assert.equal(locationHash({ route: 'environments' }), '#/environments');
  // 多节点：节点详情带明确编号进入，编码后解析回同一个 ID
  const nodeId = 'node-a/带空格 b';
  const hash = environmentHash(nodeId);
  assert.equal(hash, `#/environments/${encodeURIComponent(nodeId)}`);
  assert.deepEqual(resolveLocation(hash, 'admin'), { route: 'environments', nodeId });
  // 空编号段回落为不带目标，交给页面提示无唯一目标
  assert.deepEqual(resolveLocation('#/environments/', 'admin'), { route: 'environments' });
  // 普通用户既不认这个入口，也不会挂载环境页
  assert.equal(canAccess('environments', 'user'), false);
  assert.deepEqual(resolveLocation('#/environments/node-a', 'user'), { route: 'dashboard' });
});

/* ------------------------------ 工作区与回执合并 ------------------------------ */

const snapshot = (operations = []) => ({
  nodeId: 'node-a',
  nodeName: '节点 A',
  java: {
    status: 'ready',
    bindingReady: true,
    presets: [21],
    providers: PROVIDERS,
    installations: [READY],
  },
  starKeyConfigured: false,
  operations,
});

test('受理回执只并入同节点快照，读取失败后不恢复 ready', () => {
  const ready = mergeSubmittedOperation({ phase: 'ready', data: snapshot() }, operation());
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.data.operations[0].operationId, 'op-1');
  // 最近一次 GET 失败：原操作仍可见，但状态保持 error（写入继续阻断），等可信 GET 解除
  const failed = mergeSubmittedOperation(
    { phase: 'error', data: snapshot(), error: '面板后端超时' },
    operation(),
  );
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error, '面板后端超时');
  assert.equal(failed.data.operations.length, 1);
  // 没有快照或不是同节点：不写入
  assert.equal(mergeSubmittedOperation({ phase: 'error', error: 'x' }, operation()), undefined);
  assert.equal(
    mergeSubmittedOperation({ phase: 'ready', data: snapshot() }, operation({ nodeId: 'node-b' })),
    undefined,
  );
  // 同一操作重复合并只保留一条
  const twice = mergeSubmittedOperation(
    mergeSubmittedOperation({ phase: 'ready', data: snapshot() }, operation()),
    operation(),
  );
  assert.equal(twice.data.operations.filter((item) => item.operationId === 'op-1').length, 1);
});

test('同一节点换模式的那一帧不暴露旧工作区快照与能力', () => {
  const state = { phase: 'ready', data: snapshot() };
  // 同一 nodeId、旧工作区写入的 state：新工作区按读取中呈现，不显示旧能力
  const stale = visibleEnvironmentState({
    enabled: true,
    nodeId: 'node-a',
    workspaceKey: 'node-a|preview',
    stateWorkspaceKey: 'node-a|formal',
    state,
  });
  assert.equal(stale.phase, 'loading');
  assert.equal(stale.data, undefined);
  assert.equal(stale.error, undefined);
  // 同一工作区：正常返回
  const current = visibleEnvironmentState({
    enabled: true,
    nodeId: 'node-a',
    workspaceKey: 'node-a|formal',
    stateWorkspaceKey: 'node-a|formal',
    state,
  });
  assert.equal(current.phase, 'ready');
  assert.equal(current.data.nodeId, 'node-a');
  // 同工作区但读取失败：保留旧数据展示与 error（写入继续阻断）
  const failed = visibleEnvironmentState({
    enabled: true,
    nodeId: 'node-a',
    workspaceKey: 'node-a|formal',
    stateWorkspaceKey: 'node-a|formal',
    state: { phase: 'error', data: snapshot(), error: '面板后端超时' },
  });
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error, '面板后端超时');
  assert.equal(failed.data.nodeId, 'node-a');
  // 未启用或无节点：idle，不显示任何快照
  assert.deepEqual(
    visibleEnvironmentState({
      enabled: false,
      nodeId: 'node-a',
      workspaceKey: 'node-a|formal',
      stateWorkspaceKey: 'node-a|formal',
      state,
    }),
    { phase: 'idle' },
  );
});

test('环境轮询覆盖待核查；待核查或未证实终态不能释放本地请求号', () => {
  assert.equal(needsEnvironmentPolling([operation({ phase: 'pending' })]), true);
  assert.equal(needsEnvironmentPolling([operation({ phase: 'running' })]), true);
  assert.equal(needsEnvironmentPolling([operation({ phase: 'needsReview' })]), true);
  assert.equal(needsEnvironmentPolling([operation({ phase: 'succeeded' })]), false);
  assert.equal(
    needsEnvironmentPolling([operation({ phase: 'failed' }), operation({ phase: 'cancelled' })]),
    false,
  );
  assert.equal(needsEnvironmentPolling([]), false);
  assert.equal(needsEnvironmentPolling(undefined), false);

  // 已知原操作编号：确定终态立即释放；待核查/在途或提交前快照找不到原操作都继续保留
  const known = { key: 'docker|node-a|steam-games', requestId: 'req-1', operationId: 'op-1' };
  for (const phase of ['succeeded', 'failed', 'cancelled']) {
    assert.equal(
      retainedEnvironmentRequestCleared({
        pending: known,
        operations: [operation({ phase })],
        snapshotReady: false,
      }),
      true,
    );
  }
  for (const phase of ['pending', 'running', 'needsReview']) {
    assert.equal(
      retainedEnvironmentRequestCleared({
        pending: known,
        operations: [operation({ phase })],
        snapshotReady: true,
      }),
      false,
    );
  }
  assert.equal(
    retainedEnvironmentRequestCleared({ pending: known, operations: [], snapshotReady: false }),
    false,
  );
  assert.equal(
    retainedEnvironmentRequestCleared({
      pending: known,
      operations: [operation({ operationId: 'other', phase: 'running' })],
      snapshotReady: true,
    }),
    true,
  );
});

test('回执丢失按 requestId 即原操作编号精确匹配：未见原操作不释放，确认受理后才由新快照释放', () => {
  const lost = { key: 'docker|node-a|steam-games', requestId: 'op-lost' };
  const other = operation({ operationId: 'op-other', phase: 'running' });
  // 提交后第一次可信快照还没看到原操作：即使别的操作在跑或已空闲，也不能按目标推断释放原号
  assert.equal(
    retainedEnvironmentRequestCleared({
      pending: lost,
      operations: [other],
      snapshotReady: true,
    }),
    false,
  );
  assert.equal(
    retainedEnvironmentRequestCleared({ pending: lost, operations: [], snapshotReady: true }),
    false,
  );
  // 同一编号的操作出现时由 requestId 精确匹配，调用方会记下 operationId
  assert.equal(
    retainedEnvironmentOperation(lost, [operation({ operationId: 'op-lost', phase: 'running' })])
      ?.operationId,
    'op-lost',
  );
  // 同号原操作在途或待核查：保留原号
  for (const phase of ['pending', 'running', 'needsReview']) {
    assert.equal(
      retainedEnvironmentRequestCleared({
        pending: lost,
        operations: [operation({ operationId: 'op-lost', phase })],
        snapshotReady: true,
      }),
      false,
    );
  }
  // 同号原操作已到确定终态：释放
  for (const phase of ['succeeded', 'failed', 'cancelled']) {
    assert.equal(
      retainedEnvironmentRequestCleared({
        pending: lost,
        operations: [operation({ operationId: 'op-lost', phase })],
        snapshotReady: false,
      }),
      true,
    );
  }
  // 已在快照中确认过受理（operationId 已记录）：旧快照不释放，更新的可信快照找不到它才释放
  const confirmed = { ...lost, operationId: 'op-lost' };
  assert.equal(
    retainedEnvironmentRequestCleared({
      pending: confirmed,
      operations: [other],
      snapshotReady: false,
    }),
    false,
  );
  assert.equal(
    retainedEnvironmentRequestCleared({
      pending: confirmed,
      operations: [other],
      snapshotReady: true,
    }),
    true,
  );
});

test('环境页接线：待核查继续轮询，提交后的可信快照才释放保留请求号', () => {
  const hook = readFileSync(new URL('../src/hooks/useNodeEnvironments.ts', import.meta.url), 'utf8');
  assert.match(hook, /needsEnvironmentPolling\(state\.data\.operations\)/);
  assert.doesNotMatch(hook, /isActiveEnvironmentPhase/);
  assert.match(hook, /snapshotSeqRef\.current \+= 1/);

  const page = readFileSync(new URL('../src/pages/environments/EnvironmentsPage.tsx', import.meta.url), 'utf8');
  assert.equal((page.match(/snapshotSeq=\{env\.snapshotSeq\}/g) ?? []).length, 3);

  for (const file of ['JavaEnvironmentSection.tsx', 'DockerEnvironmentSection.tsx', 'SteamcmdEnvironmentSection.tsx']) {
    const source = readFileSync(new URL(`../src/pages/environments/${file}`, import.meta.url), 'utf8');
    assert.match(source, /retainedEnvironmentRequestCleared/);
    assert.match(source, /retainedEnvironmentOperation/);
    assert.match(source, /snapshotReady: snapshotSeq > (?:pending|item)\.baseSeq/);
    assert.doesNotMatch(source, /related:/);
  }
});

test('工作区指纹随模式/预览变化，名册轮询不改变它', () => {  const viewSingle = { mode: 'single', nodeCount: 1, singleNodeId: 'node-a' };
  const preview = { active: true, nodeId: 'node-a', source: 'explicit' };
  const formal = targetSignature(viewSingle, inactivePreview(), {
    nodeId: 'node-a',
    source: 'formalSingle',
    missing: false,
    revoked: false,
  });
  const previewed = targetSignature(viewSingle, preview, {
    nodeId: 'node-a',
    source: 'preview',
    missing: false,
    revoked: false,
  });
  // 同一个节点 ID，单节点与预览是不同工作区
  assert.notEqual(formal, previewed);
  // 同一模式与目标重复计算稳定（名册轮询不触发重建）
  assert.equal(
    formal,
    targetSignature(
      { mode: 'single', nodeCount: 1, singleNodeId: 'node-a' },
      inactivePreview(),
      { nodeId: 'node-a', source: 'formalSingle', missing: false, revoked: false },
    ),
  );
});

/* ------------------------------ 任务中心口径 ------------------------------ */
const taskOf = (overrides = {}) => ({
  id: 1,
  ownerId: 1,
  username: 'admin',
  type: 'environment.java',
  title: 'JDK 安装',
  status: 'running',
  progress: 0,
  message: '',
  error: '',
  createdAt: '2026-12-13T10:00:00Z',
  updatedAt: '2026-12-13T10:00:00Z',
  ...overrides,
});

const formatBytes = (bytes) => `${bytes} B`;

test('环境任务卡没有可信总量时不显示 0% 或估算进度', () => {
  assert.equal(taskTypeLabel('environment.java'), 'JDK 安装');
  assert.equal(taskTypeLabel('environment.docker'), '项目镜像安装');
  const noBytes = taskProgressView(taskOf(), formatBytes);
  assert.equal(noBytes.percent, undefined);
  assert.equal(noBytes.message, '');
  const downloaded = taskProgressView(
    taskOf({
      message: '正在下载 JDK（已下载 123 字节） 操作编号：11111111-1111-4111-8111-111111111111',
    }),
    formatBytes,
  );
  assert.equal(downloaded.percent, undefined);
  assert.match(downloaded.message, /正在下载 JDK（已下载 123 B）/);
  assert.match(downloaded.message, /操作编号：11111111/);
});

test('环境任务卡在拿到可信已传/总量时才给出百分比', () => {
  const half = taskProgressView(taskOf({ message: '正在下载 JDK（123/456 字节）' }), formatBytes);
  assert.equal(half.percent, 26.9);
  assert.equal(half.message, '正在下载 JDK（123 B / 456 B）');
  const done = taskProgressView(taskOf({ status: 'succeeded', message: '已完成（456/456 字节）' }), formatBytes);
  assert.equal(done.percent, 100);
});

/* ------------------------------ 星辰加速 Key 获取入口 ------------------------------ */

test('星辰加速 Key 获取入口原样使用固定地址并在新标签页安全打开', () => {
  const source = readFileSync(new URL('../src/pages/StarDownloadKeyCard.tsx', import.meta.url), 'utf8');
  // 用户提供的完整地址（含 utm 参数）必须原样保留，不能只留域名或重写参数
  assert.ok(
    source.includes(
      'https://afdian.com/item/cb614b5abd6811f189d95254001e7c00?utm_source=copylink&utm_medium=link',
    ),
  );
  // 常量是单个字面量：不拼接激活码、现有 Key 或其他用户输入
  assert.match(
    source,
    /const STAR_DOWNLOAD_KEY_ACQUIRE_URL =\s*'https:\/\/afdian\.com\/item\/cb614b5abd6811f189d95254001e7c00\?utm_source=copylink&utm_medium=link';/,
  );
  assert.match(source, /href:\s*STAR_DOWNLOAD_KEY_ACQUIRE_URL/);
  assert.match(source, /target:\s*'_blank'/);
  assert.match(source, /rel:\s*'noopener noreferrer'/);
  assert.ok(source.includes('获取星辰加速 Key'));
});

/* ------------------------------ 环境管理列表数据驱动 ------------------------------ */

test('环境管理列表数据驱动：新增镜像目录项与动作不被前端硬编码拦截', () => {
  const ubuntu = {
    id: 'minecraft-bedrock',
    name: 'Ubuntu 22.04 LTS',
    reference: 'ubuntu:22.04',
    status: 'missing',
  };
  const docker = {
    status: 'ready',
    registryMirrors: [],
    images: [ubuntu],
    updateSupported: true,
    removeSupported: true,
  };
  assert.equal(imageActionMeta(ubuntu).label, '安装镜像');
  assert.equal(
    dockerInstallGate({ docker, image: ubuntu, submitting: false, blocked: false }).allowed,
    true,
  );

  const imageId = `sha256:${'c'.repeat(64)}`;
  const installed = { ...ubuntu, status: 'installed', imageId };
  const dockerInstalled = { ...docker, images: [installed] };
  assert.equal(imageActionMeta(installed).kind, 'installed');
  assert.equal(
    dockerInstallGate({ docker: dockerInstalled, image: installed, submitting: false, blocked: false })
      .allowed,
    false,
  );
  assert.equal(
    dockerUpdateGate({
      docker: dockerInstalled,
      image: installed,
      submitting: false,
      blocked: false,
      updateSupported: true,
    }).allowed,
    true,
  );
  assert.equal(
    dockerRemoveGate({
      docker: dockerInstalled,
      image: installed,
      submitting: false,
      blocked: false,
      removeSupported: true,
      expectedImageId: imageId,
    }).allowed,
    true,
  );
  assert.equal(
    operationTitle(operation({ kind: 'docker', target: 'minecraft-bedrock' }), {
      images: [installed],
    }),
    'Ubuntu 22.04 LTS（ubuntu:22.04）',
  );

  // 列表与按钮只看节点返回的条目，不按已知镜像 ID 白名单过滤
  const future = { ...ubuntu, id: 'future-compatible-image', name: 'Future Image' };
  assert.equal(imageActionMeta(future).label, '安装镜像');
  assert.equal(
    dockerInstallGate({
      docker: { ...docker, images: [future] },
      image: future,
      submitting: false,
      blocked: false,
    }).allowed,
    true,
  );
  const section = readFileSync(
    new URL('../src/pages/environments/DockerEnvironmentSection.tsx', import.meta.url),
    'utf8',
  );
  assert.match(section, /images\.map\(\(image\) =>/);
  assert.doesNotMatch(section, /minecraft-java|steam-games|minecraft-bedrock/);
});
