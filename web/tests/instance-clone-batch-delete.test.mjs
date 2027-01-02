import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  CLONE_SUBMIT_LEASE_MS,
  beginCloneSubmitFlight,
  clearClonePendingRequestIfMatches,
  cloneCapabilityReason,
  clonePendingKey,
  clonePendingSnapshot,
  clonePendingStorage,
  cloneProgressView,
  cloneResubmitLocked,
  cloneSourceGates,
  cloneStorageSyncAction,
  cloneSubmitFailureAction,
  cloneSubmittingLeaseAlive,
  cloneVerifyAction,
  cloneVerifyMissingOutcome,
  defaultCloneName,
  endCloneSubmitFlight,
  hasActiveCloneSubmitFlight,
  isTrustedCloneOperation,
  loadClonePendingRequest,
  parseClonePendingPayload,
  reconcileClonePendingRequest,
  reclaimExpiredCloneSubmitting,
  releaseOwnedCloneSubmitting,
  saveClonePendingRequest,
  saveClonePendingRequestVerify,
  stopRequirementOf,
  touchOwnedCloneSubmitting,
} from '../src/pages/instances/cloneModel.ts';
import {
  batchDeleteCountdown,
  batchDeleteInFlight,
  batchDeleteItemStatusMeta,
  batchDeleteSubmitFailureAction,
  batchDeleteSummary,
  isBatchDeleteStatus,
  previewItemPathSummary,
  splitBatchDeletePreview,
  validBatchDeletePreview,
  validBatchDeleteView,
} from '../src/pages/instances/batchDeleteModel.ts';
import { clampMenuPosition, rowMenuItems } from '../src/pages/instances/rowMenuModel.ts';
import { taskTypeLabel } from '../src/lib/tasks.ts';

// ---------- 克隆模型：默认名称 ----------

test('克隆默认名称为原实例名加「 - 副本」', () => {
  assert.equal(defaultCloneName('mc-1'), 'mc-1 - 副本');
  assert.equal(defaultCloneName('  生存服  '), '生存服 - 副本');
  assert.equal(defaultCloneName('   '), '');
});

// ---------- 克隆模型：源实例前置判定 ----------

test('已停止或已退出的源实例可以克隆', () => {
  const stopped = cloneSourceGates({ status: 'normal', state: 'stopped' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopReason, undefined);
  assert.equal(stopped.blockedReason, undefined);
  const exited = cloneSourceGates({ status: 'normal', state: 'exited' });
  assert.equal(exited.ok, true);
  assert.equal(stopRequirementOf('stopped'), undefined);
  assert.equal(stopRequirementOf('Exited'), undefined);
});

test('运行、启动、停止中或未知状态要求先停服', () => {
  const running = cloneSourceGates({ status: 'normal', state: 'running' });
  assert.equal(running.ok, false);
  assert.match(running.stopReason ?? '', /克隆前请先停止原实例/);
  const stopping = cloneSourceGates({ status: 'normal', state: 'stopping' });
  assert.match(stopping.stopReason ?? '', /当前运行状态为「stopping」/);
  const unknown = cloneSourceGates({ status: 'normal', state: 'unknown' });
  assert.match(unknown.stopReason ?? '', /克隆前请先停止原实例/);
  const missing = cloneSourceGates({ status: 'normal' });
  assert.match(missing.stopReason ?? '', /不能确认已停服/);
});

test('删除中与节点离线的实例给出阻塞原因', () => {
  const deleting = cloneSourceGates({ status: 'deleting', state: 'stopped' });
  assert.equal(deleting.ok, false);
  assert.match(deleting.blockedReason ?? '', /删除流程/);
  assert.equal(cloneSourceGates({ status: 'normal', deleting: true }).ok, false);
  const offline = cloneSourceGates({ status: 'nodeOffline', state: 'stopped' });
  assert.equal(offline.ok, false);
  assert.match(offline.blockedReason ?? '', /节点离线/);
});

test('节点未声明 directoryClone 时给出升级提示并禁用提交依据', () => {
  assert.equal(cloneCapabilityReason('ready', undefined, true), undefined);
  assert.match(cloneCapabilityReason('ready', undefined, false) ?? '', /file\.manager >= 0\.2\.4/);
  assert.match(cloneCapabilityReason('ready', undefined, undefined) ?? '', /目录克隆/);
  assert.match(cloneCapabilityReason('error', '节点超时', undefined) ?? '', /读取节点实例能力失败/);
  assert.equal(cloneCapabilityReason('loading', undefined, undefined), undefined);
});

// ---------- 克隆模型：进度与协作取消 ----------

const CLONE_ACTION = 'file.cloneDirectory.submit';

test('克隆进行中展示阶段与已传输字节百分比', () => {
  const view = cloneProgressView({
    status: 'running',
    canCancel: true,
    steps: [
      { action: CLONE_ACTION, status: 'running', message: '正在复制目录：copying，已传输 500 / 1000 字节' },
    ],
  });
  assert.equal(view.phase, 'running');
  assert.match(view.text, /复制目录/);
  assert.match(view.text, /500 B \/ 1000 B|500 B\/1000 B|已传输/);
  assert.equal(view.percent, 50);
  assert.equal(view.canCancel, true);
});

test('字节进度封顶 99.9%，等待中的步骤不给百分比', () => {
  const capped = cloneProgressView({
    status: 'running',
    canCancel: true,
    steps: [{ action: CLONE_ACTION, status: 'running', message: '已传输 1200 / 1000 字节' }],
  });
  assert.equal(capped.percent, 99.9);
  const waiting = cloneProgressView({
    status: 'pending',
    canCancel: false,
    steps: [{ action: CLONE_ACTION, status: 'pending' }],
  });
  assert.match(waiting.text, /等待复制目录/);
  assert.equal(waiting.percent, undefined);
  assert.equal(waiting.canCancel, false);
});

test('克隆后续阶段按操作步骤给出中文文案', () => {
  const saving = cloneProgressView({
    status: 'running',
    steps: [
      { action: CLONE_ACTION, status: 'completed', message: '' },
      { action: 'instance.save', status: 'running', message: '' },
    ],
  });
  assert.match(saving.text, /保存实例定义/);
  const events = cloneProgressView({
    status: 'running',
    steps: [
      { action: CLONE_ACTION, status: 'completed', message: '' },
      { action: 'instance.save', status: 'completed', message: '' },
      { action: 'instance.events.save', status: 'pending', message: '' },
    ],
  });
  assert.match(events.text, /等待同步事件策略/);
});

test('克隆终态：completed 才是成功，failed 与 needsReview 只给原因不重试', () => {
  const done = cloneProgressView({ status: 'completed', message: '' });
  assert.equal(done.phase, 'completed');
  assert.equal(done.percent, 100);
  assert.equal(done.canCancel, false);
  const failed = cloneProgressView({ status: 'failed', message: '目录复制未完成：节点断开' });
  assert.equal(failed.phase, 'failed');
  assert.match(failed.text, /目录复制未完成/);
  const review = cloneProgressView({ status: 'needsReview', message: '' });
  assert.equal(review.phase, 'needsReview');
  assert.match(review.text, /待核查/);
  assert.equal(review.percent, undefined);
});

test('canCancel 只在操作明确给出 true 且仍在进行时为真', () => {
  assert.equal(cloneProgressView({ status: 'running', canCancel: true, steps: [{ action: CLONE_ACTION, status: 'running' }] }).canCancel, true);
  assert.equal(cloneProgressView({ status: 'running', steps: [{ action: CLONE_ACTION, status: 'running' }] }).canCancel, false);
  assert.equal(cloneProgressView({ status: 'completed', canCancel: true }).canCancel, false);
  assert.equal(cloneProgressView({ status: 'unknown' }).phase, 'unknown');
});

// ---------- 批量删除模型 ----------

const previewItem = (overrides = {}) => ({
  instanceId: 'i-1',
  name: '生存服',
  nodeId: 'n-1',
  nodeName: '节点一',
  mode: 'docker',
  state: 'running',
  willStopFirst: true,
  dataScope: '实例目录与授权',
  paths: [{ path: '/srv/mc-1', remove: true, reason: '实例工作目录' }],
  blocked: false,
  reason: '',
  ...overrides,
});

const preview = (overrides = {}) => ({
  token: 'tok-1',
  thorough: false,
  canConfirm: true,
  notBefore: new Date(Date.now() - 1000).toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  readyCount: 1,
  blockedCount: 0,
  items: [previewItem()],
  ...overrides,
});

test('预览回执形状核对拒绝畸形载荷', () => {
  assert.equal(validBatchDeletePreview(preview()), true);
  assert.equal(validBatchDeletePreview({ ...preview(), token: '' }), true);
  assert.equal(validBatchDeletePreview({ ...preview(), items: 'nope' }), false);
  assert.equal(validBatchDeletePreview({ ...preview(), canConfirm: 'yes' }), false);
  assert.equal(validBatchDeletePreview(null), false);
});

test('阻塞项拆分：canConfirm=false 时阻塞项连同原因高亮', () => {
  const dockerBlock = previewItem({
    instanceId: 'i-2',
    name: 'Docker 服',
    mode: 'docker',
    blocked: true,
    reason: '该实例已启动过，只删实例模式不允许；请勾选彻底删除',
  });
  const result = preview({
    canConfirm: false,
    readyCount: 1,
    blockedCount: 1,
    items: [previewItem(), dockerBlock],
  });
  const split = splitBatchDeletePreview(result);
  assert.equal(split.ready.length, 1);
  assert.equal(split.blocked.length, 1);
  assert.match(split.blocked[0].reason, /彻底删除/);
  assert.equal(result.canConfirm, false);
  assert.equal(result.blockedCount, split.blocked.length);
});

test('路径摘要按 remove 拆分为将删除与将保留', () => {
  const summary = previewItemPathSummary({
    paths: [
      { path: '/srv/mc-1', remove: true, reason: '实例工作目录' },
      { path: '/srv/shared', remove: false },
      { path: '', remove: true },
    ],
  });
  assert.deepEqual(summary.remove, ['/srv/mc-1']);
  assert.deepEqual(summary.keep, [{ path: '/srv/shared', reason: '' }]);
});

test('冷静期倒计时取本地 3 秒与服务端 notBefore 的较晚者', () => {
  const armedAt = 1_000_000;
  const localOnly = batchDeleteCountdown({ notBefore: undefined, armedAt, now: armedAt + 2_000 });
  assert.equal(localOnly.ready, false);
  assert.equal(localOnly.remainingSeconds, 1);
  assert.equal(batchDeleteCountdown({ notBefore: undefined, armedAt, now: armedAt + 3_000 }).ready, true);
  const serverLater = batchDeleteCountdown({
    notBefore: new Date(armedAt + 10_000).toISOString(),
    armedAt,
    now: armedAt + 3_000,
  });
  assert.equal(serverLater.ready, false);
  assert.equal(serverLater.remainingSeconds, 7);
  const serverPassed = batchDeleteCountdown({
    notBefore: new Date(armedAt - 10_000).toISOString(),
    armedAt,
    now: armedAt,
  });
  assert.equal(serverPassed.ready, false);
  assert.equal(serverPassed.remainingMs, 3_000);
  assert.equal(batchDeleteCountdown({ notBefore: 'not-a-date', armedAt, now: armedAt + 3_000 }).ready, true);
});

test('批次回执核对：同编号同目标才可信', () => {
  const ids = ['i-1', 'i-2'];
  const batch = {
    id: 'b-1',
    thorough: false,
    status: 'running',
    createdAt: '',
    updatedAt: '',
    items: [
      { instanceId: 'i-1', name: '甲', status: 'completed', message: '' },
      { instanceId: 'i-2', name: '乙', status: 'running', message: '' },
    ],
  };
  assert.equal(validBatchDeleteView(batch, 'b-1', ids), true);
  assert.equal(validBatchDeleteView(batch, 'b-2', ids), false);
  assert.equal(validBatchDeleteView({ ...batch, items: batch.items.slice(0, 1) }, 'b-1', ids), false);
  assert.equal(validBatchDeleteView({ ...batch, status: 'unknown' }, 'b-1', ids), false);
  assert.equal(batchDeleteInFlight('running'), true);
  assert.equal(batchDeleteInFlight('pending'), true);
  assert.equal(batchDeleteInFlight('completed'), false);
  assert.equal(batchDeleteInFlight('needsReview'), false);
});

test('批次状态汇总与逐项中文文案', () => {
  const summary = batchDeleteSummary({
    status: 'running',
    items: [
      { status: 'completed' },
      { status: 'failed' },
      { status: 'needsReview' },
      { status: 'pending' },
    ],
  });
  assert.equal(summary.total, 4);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.needsReview, 1);
  assert.equal(summary.settled, false);
  const settled = batchDeleteSummary({
    status: 'failed',
    items: [{ status: 'completed' }, { status: 'failed' }],
  });
  assert.equal(settled.settled, true);
  assert.equal(batchDeleteItemStatusMeta('pending').label, '等待');
  assert.equal(batchDeleteItemStatusMeta('running').label, '进行中');
  assert.equal(batchDeleteItemStatusMeta('completed').label, '已完成');
  assert.equal(batchDeleteItemStatusMeta('failed').label, '失败');
  assert.equal(batchDeleteItemStatusMeta('needsReview').label, '待核查');
  assert.equal(batchDeleteItemStatusMeta('').label, '未返回状态');
  assert.equal(batchDeleteItemStatusMeta('weird').label, 'weird');
});

// ---------- 行管理菜单模型 ----------

test('超管行菜单固定为询问 AI、编辑、克隆、分配、删除五项', () => {
  const items = rowMenuItems({ status: 'normal', state: 'stopped' });
  assert.deepEqual(items.map((item) => item.action), ['ask', 'edit', 'clone', 'assign', 'delete']);
  assert.deepEqual(items.map((item) => item.label), ['询问 AI', '编辑', '克隆', '分配', '删除']);
  assert.equal(items.every((item) => !item.disabled), true);
});

test('普通用户行菜单只有询问 AI，且离线或删除中仍可用', () => {
  const items = rowMenuItems({ status: 'nodeOffline', deleting: true }, 'user');
  assert.deepEqual(items.map((item) => item.action), ['ask']);
  assert.deepEqual(items.map((item) => item.label), ['询问 AI']);
  assert.equal(items[0].disabled, false);
  assert.equal(items[0].reason, '');
  assert.equal(rowMenuItems({ status: 'deleting' }, 'admin').find((item) => item.action === 'ask').disabled, false);
});

test('离线与删除中禁用克隆并给出原因', () => {
  const offline = rowMenuItems({ status: 'nodeOffline' });
  const cloneOffline = offline.find((item) => item.action === 'clone');
  assert.equal(cloneOffline.disabled, true);
  assert.match(cloneOffline.reason, /节点离线/);
  const deleting = rowMenuItems({ status: 'deleting' });
  assert.equal(deleting.find((item) => item.action === 'clone').disabled, true);
  assert.match(deleting.find((item) => item.action === 'clone').reason, /删除流程/);
  assert.equal(deleting.find((item) => item.action === 'delete').disabled, true);
  assert.match(deleting.find((item) => item.action === 'delete').reason, /重复发起删除/);
  // 编辑与分配保留可用，错误由弹窗按后端回执说明
  assert.equal(deleting.find((item) => item.action === 'edit').disabled, false);
  assert.equal(deleting.find((item) => item.action === 'assign').disabled, false);
  assert.equal(rowMenuItems({ deleting: true }).find((item) => item.action === 'delete').disabled, true);
});

test('删除中的已知中断候选仅由管理员继续清理，其余保护不变', () => {
  const resumable = { status: 'deleting', deleting: true, canResumeDeletion: true };
  const admin = rowMenuItems(resumable, 'admin');
  const remove = admin.find((item) => item.action === 'delete');
  assert.equal(remove.label, '继续清理');
  assert.equal(remove.disabled, false);
  assert.equal(remove.reason, '');
  // 删除中的其它保护不变：克隆仍禁用，编辑与分配口径不动
  assert.equal(admin.find((item) => item.action === 'clone').disabled, true);
  assert.match(admin.find((item) => item.action === 'clone').reason, /删除流程/);
  // 普通用户即使拿到旗标也看不到任何管理项
  assert.deepEqual(rowMenuItems(resumable, 'user').map((item) => item.action), ['ask']);
  // 无旗标的删除中实例仍保持原禁用与原因
  const blocked = rowMenuItems({ status: 'deleting', deleting: true }, 'admin').find((item) => item.action === 'delete');
  assert.equal(blocked.label, '删除');
  assert.equal(blocked.disabled, true);
  assert.match(blocked.reason, /不能重复发起删除/);
  // 旗标只认严格 true
  const loose = rowMenuItems({ status: 'deleting', deleting: true, canResumeDeletion: 'true' }, 'admin').find(
    (item) => item.action === 'delete',
  );
  assert.equal(loose.disabled, true);
});

test('右键菜单坐标收进视口边界', () => {
  assert.deepEqual(clampMenuPosition(10, 10, 168, 208, 1000, 800), { x: 10, y: 10 });
  assert.deepEqual(clampMenuPosition(990, 700, 168, 208, 1000, 800), { x: 832, y: 592 });
  assert.deepEqual(clampMenuPosition(-20, -5, 168, 208, 1000, 800), { x: 0, y: 0 });
  assert.deepEqual(clampMenuPosition(Number.NaN, 40, 168, 208, 1000, 800), { x: 0, y: 40 });
  assert.deepEqual(clampMenuPosition(50, 50, 168, 208, 0, 0), { x: 0, y: 0 });
});

// ---------- 任务中心类型映射与接口路径契约 ----------

test('任务中心为克隆与批量删除提供中文标题', () => {
  assert.equal(taskTypeLabel('instance.clone'), '克隆实例');
  assert.equal(taskTypeLabel('instance.delete.batch'), '批量删除实例');
  assert.notEqual(taskTypeLabel('instance.clone'), 'instance.clone');
  assert.notEqual(taskTypeLabel('instance.delete.batch'), 'instance.delete.batch');
});

test('前端请求路径与阶段 2A 的 OpenAPI 契约一致', async () => {
  // api/instances.ts 内部有无扩展名相对导入；Node ESM 需要临时 resolve 钩子补 .ts
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const extensionless =
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !specifier.includes('.', specifier.lastIndexOf('/'));
      return nextResolve(extensionless ? `${specifier}.ts` : specifier, context);
    },
  });
  try {
    const { instanceClonePath, instanceDeleteBatchPath, instanceDeleteBatchPreviewPath, instanceOperationCancelPath } =
      await import('../src/api/instances.ts');
    assert.equal(instanceClonePath('abc'), '/api/v1/instances/abc/clone');
    assert.equal(instanceOperationCancelPath('op-1'), '/api/v1/instances/operations/op-1/cancel');
    assert.equal(instanceDeleteBatchPreviewPath(), '/api/v1/instances/delete-batch/preview');
    assert.equal(instanceDeleteBatchPath('b-1'), '/api/v1/instances/delete-batch/b-1');
    assert.equal(instanceDeleteBatchPath('a/b'), '/api/v1/instances/delete-batch/a%2Fb');
  } finally {
    hook.deregister();
  }
});

// ---------- B13：批次状态按后端精确枚举校验 ----------

test('批次状态按后端精确枚举校验，needsReview 不再转小写', () => {
  assert.equal(isBatchDeleteStatus('needsReview'), true);
  assert.equal(isBatchDeleteStatus('needsreview'), false);
  assert.equal(isBatchDeleteStatus('pending'), true);
  assert.equal(isBatchDeleteStatus('completed'), true);
  assert.equal(isBatchDeleteStatus('unknown'), false);
  assert.equal(isBatchDeleteStatus(undefined), false);
  assert.equal(batchDeleteInFlight('needsReview'), false);
  assert.equal(batchDeleteInFlight('running'), true);
});

test('顶层与逐项 needsReview 的批次回执可信，刷新能看到逐项结果', () => {
  const batch = {
    id: 'b-1',
    thorough: false,
    status: 'needsReview',
    createdAt: '',
    updatedAt: '',
    items: [
      { instanceId: 'i-1', name: '甲', status: 'needsReview', message: '结果待核查' },
      { instanceId: 'i-2', name: '乙', status: 'completed', message: '' },
    ],
  };
  assert.equal(validBatchDeleteView(batch, 'b-1', ['i-1', 'i-2']), true);
  assert.equal(validBatchDeleteView({ ...batch, status: 'needsreview' }, 'b-1', ['i-1', 'i-2']), false);
  const summary = batchDeleteSummary(batch);
  assert.equal(summary.status.label, '待核查');
  assert.equal(summary.needsReview, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.settled, true);
  assert.equal(batchDeleteItemStatusMeta('needsReview').label, '待核查');
  assert.equal(batchDeleteItemStatusMeta('needsReview').tone, 'amber');
  assert.equal(batchDeleteItemStatusMeta('needsreview').label, 'needsreview');
});

// ---------- B14：克隆提交断线保留原编号 ----------

test('提交断线或 5xx 保留原编号查证；4xx 明确拒绝可换新号', () => {
  assert.equal(cloneSubmitFailureAction({ status: 0, retryable: true }), 'verify');
  assert.equal(cloneSubmitFailureAction({ status: 500, retryable: true }), 'verify');
  assert.equal(cloneSubmitFailureAction({ status: 503 }), 'verify');
  assert.equal(cloneSubmitFailureAction(new TypeError('fetch failed')), 'verify');
  assert.equal(cloneSubmitFailureAction({ status: 400 }), 'reset');
  assert.equal(cloneSubmitFailureAction({ status: 403 }), 'reset');
  assert.equal(cloneSubmitFailureAction({ status: 409 }), 'reset');
});

test('待查期间锁定新编号重提', () => {
  assert.equal(cloneResubmitLocked({ pendingRequestId: 'req-1', verifyState: 'unverified' }), true);
  assert.equal(cloneResubmitLocked({ pendingRequestId: 'req-1', verifyState: 'idle' }), false);
  assert.equal(cloneResubmitLocked({ pendingRequestId: 'req-1', verifyState: 'missing' }), false);
  assert.equal(cloneResubmitLocked({ pendingRequestId: null, verifyState: 'unverified' }), false);
});

test('按原编号查证：404 确认未受理才重置，其余失败继续持号', () => {
  assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
  assert.equal(cloneVerifyAction({ status: 500, retryable: true }), 'keep');
  assert.equal(cloneVerifyAction(new TypeError('fetch failed')), 'keep');
});

// ---------- B14a：POST 与 GET 共用严格克隆回执校验 ----------

/** 后端克隆回执的最小可信形状：action 固定为 clone，instanceId 指向源实例 */
const CLONE_RECEIPT_SOURCE = 'src-inst';
const trustedCloneReceipt = (overrides = {}) => ({
  id: 'req-1',
  action: 'clone',
  instanceId: CLONE_RECEIPT_SOURCE,
  status: 'running',
  ...overrides,
});

test('空 202、undefined 与非对象回执一律不可信', () => {
  // POST 返回空 202 时 readJson 得到 undefined：不得清号进入进度。
  assert.equal(isTrustedCloneOperation(undefined, 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(null, 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation('nope', 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(202, 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation([], 'req-1', CLONE_RECEIPT_SOURCE), false);
});

test('错编号、错源实例或错动作的回执被拒', () => {
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ id: 'req-other' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ id: undefined }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ instanceId: 'other-inst' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ instanceId: undefined }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  // 后端克隆动作精确为 clone；delete/start 等相邻动作或缺失都不能解锁克隆进度。
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ action: 'delete' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ action: 'Clone' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ action: undefined }), 'req-1', CLONE_RECEIPT_SOURCE), false);
});

test('后端枚举外的操作状态被拒，needsReview 必须精确大小写', () => {
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: 'unknown' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: 'needsreview' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: '' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: undefined }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: 7 }), 'req-1', CLONE_RECEIPT_SOURCE), false);
});

test('编号、动作与源实例全对且状态为后端合法枚举时回执可信', () => {
  for (const status of ['pending', 'running', 'completed', 'failed', 'needsReview']) {
    assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status }), 'req-1', CLONE_RECEIPT_SOURCE), true, status);
  }
});

// ---------- B4：畸形嵌套回执整单拒绝，绝不带病进入渲染 ----------

test('steps 非数组或元素非空对象（如 steps:[null]）的运行中克隆回执被拒', () => {
  // 复现：running 克隆带 steps:[null]，渲染读取 null.status 会崩溃。
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: [null] }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: [7] }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: ['copy'] }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: [undefined] }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: 'copying' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ steps: {} }), 'req-1', CLONE_RECEIPT_SOURCE), false);
});

test('步骤字段类型不合法（数字状态/动作/消息）的克隆回执被拒', () => {
  assert.equal(
    isTrustedCloneOperation(trustedCloneReceipt({ steps: [{ action: CLONE_ACTION, status: 7 }] }), 'req-1', CLONE_RECEIPT_SOURCE),
    false,
  );
  assert.equal(
    isTrustedCloneOperation(trustedCloneReceipt({ steps: [{ action: 42, status: 'running' }] }), 'req-1', CLONE_RECEIPT_SOURCE),
    false,
  );
  assert.equal(
    isTrustedCloneOperation(
      trustedCloneReceipt({ steps: [{ action: CLONE_ACTION, status: 'running', message: 500 }] }),
      'req-1',
      CLONE_RECEIPT_SOURCE,
    ),
    false,
  );
});

test('顶层消息类型不合法的克隆回执被拒；合法步骤齐全的回执仍可信', () => {
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ message: 5 }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ message: null }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  // 后端正常回执：status 必有、message 可省略（202 受理常无 message）。
  assert.equal(
    isTrustedCloneOperation(
      trustedCloneReceipt({
        steps: [
          { action: CLONE_ACTION, status: 'running', message: '正在复制目录：copying，已传输 500 / 1000 字节' },
          { action: 'instance.save', status: 'pending' },
        ],
      }),
      'req-1',
      CLONE_RECEIPT_SOURCE,
    ),
    true,
  );
  // steps 缺省（空 202 之外的极简回执）仍按顶层字段判定。
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt(), 'req-1', CLONE_RECEIPT_SOURCE), true);
});

// ---------- B14：未查证请求编号按账号 + 源实例持久化 ----------

/** 无 DOM 的单测环境：临时挂一个内存 localStorage 再执行断言 */
function withFakeStorage(fn) {
  const backing = new Map();
  const storage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => backing.set(key, String(value)),
    removeItem: (key) => backing.delete(key),
  };
  const previous = globalThis.window;
  globalThis.window = { localStorage: storage };
  try {
    fn(backing);
  } finally {
    globalThis.window = previous;
  }
}

test('未查证请求按账号 + 源实例隔离持久化并可恢复', () => {
  withFakeStorage((backing) => {
    assert.equal(clonePendingKey(' admin ', 'inst-1'), 'gsm.clone.pending:admin:inst-1');
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'req-1',
      name: '生存服 - 副本',
      workDir: '/srv/instances/target-copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    });
    assert.equal(backing.size, 1);
    const restored = loadClonePendingRequest('admin', 'inst-1');
    assert.deepEqual(restored, {
      requestId: 'req-1',
      name: '生存服 - 副本',
      workDir: '/srv/instances/target-copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    });
    // 换账号或换源实例互不可见，绝不把他人的待查编号恢复出来。
    assert.equal(loadClonePendingRequest('root', 'inst-1'), null);
    assert.equal(loadClonePendingRequest('admin', 'inst-2'), null);
  });
});

test('无 DOM 或存储被禁用时静默降级，不阻塞提交与查证', () => {
  // node --test 没有 window：读取安全返回 null，写入与清除不抛错。
  assert.equal(clonePendingStorage.read('gsm.clone.pending:a:b'), null);
  assert.doesNotThrow(() => clonePendingStorage.write('gsm.clone.pending:a:b', '{}'));
  assert.doesNotThrow(() => clonePendingStorage.remove('gsm.clone.pending:a:b'));
  assert.equal(loadClonePendingRequest('a', 'b'), null);
  assert.doesNotThrow(() =>
    saveClonePendingRequest('a', 'b', { requestId: 'req-1', name: '', workDir: '', createdAt: '' }),
  );
  assert.doesNotThrow(() => clearClonePendingRequestIfMatches('a', 'b', 'req-1'));
});

test('残缺或损坏的持久化载荷视为无并顺手清除', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    backing.set(key, '{not json');
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
    assert.equal(backing.has(key), false);
    backing.set(key, JSON.stringify({ name: '缺编号' }));
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
    assert.equal(backing.has(key), false);
    backing.set(key, JSON.stringify({ requestId: 'req-1', name: 'x' }));
    assert.equal(loadClonePendingRequest('admin', 'inst-1').workDir, '');
  });
});

test('只有明确结论清除锁定：404 与可信回执解除，5xx 与断线持续锁定不换号', () => {
  withFakeStorage(() => {
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'req-1',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    // 断线与 5xx 属于回执未核实：处置是查证而非清除，持久化编号原样保留。
    assert.equal(cloneSubmitFailureAction(new TypeError('fetch failed')), 'verify');
    assert.equal(cloneSubmitFailureAction({ status: 503 }), 'verify');
    assert.equal(cloneVerifyAction({ status: 500, retryable: true }), 'keep');
    assert.notEqual(loadClonePendingRequest('admin', 'inst-1'), null);
    // 明确 404：确认面板从未受理，解除锁定并清除持久化编号。
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    clearClonePendingRequestIfMatches('admin', 'inst-1', 'req-1');
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
    // 明确 4xx 拒绝：确认未落库受理，同样允许清除后换新号。
    assert.equal(cloneSubmitFailureAction({ status: 400 }), 'reset');
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'req-2',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    clearClonePendingRequestIfMatches('admin', 'inst-1', 'req-2');
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
  });
});

// ---------- B14b：双标签并发不覆盖、条件清除不误删 ----------

test('标签 A 断线留下的待查编号：标签 B 提交前重读恢复 reqA 而不生成 reqB', () => {
  withFakeStorage(() => {
    // 标签 A 提交并断线：reqA 已持久化，页面随后关闭。
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    // 标签 B 在 A 断线后打开弹窗、点击提交：生成新 UUID 前同步重读持久化记录，
    // 恢复 reqA 进入查证态，绝不生成 reqB 覆盖，也不再 POST。
    const recovered = loadClonePendingRequest('admin', 'inst-1');
    assert.notEqual(recovered, null);
    assert.equal(recovered.requestId, 'reqA');
    // 弹窗打开时与提交前的重读口径一致：同一 (账号, 源实例) 只有一个待查编号。
    assert.equal(loadClonePendingRequest('admin', 'inst-1').requestId, 'reqA');
  });
});

test('标签 B 持 reqB 调条件清除不误删标签 A 的 reqA；仅匹配 reqA 时才清除', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
    });
    // 标签 B 忽略重读强提了 reqB，拿到明确 409/404 后按自己的编号调条件清除：
    // 存储里的编号是 reqA，与 reqB 不匹配，绝不误删另一标签的待查记录。
    clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqB');
    assert.equal(backing.has(key), true);
    assert.equal(loadClonePendingRequest('admin', 'inst-1').requestId, 'reqA');
    // 仅当传入的编号与存储一致（reqA）时才真正清除。
    clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA');
    assert.equal(backing.has(key), false);
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
    // 记录已不存在时条件清除同样静默：不抛错、不回写任何内容。
    clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA');
    assert.equal(backing.has(key), false);
  });
});

// ---------- B14b：跨标签实时 storage 同步 ----------

const CLONE_STORAGE_KEY = clonePendingKey('admin', 'inst-1');

function cloneStorageEvent(overrides) {
  return cloneStorageSyncAction({
    phase: 'form',
    pendingRequestId: null,
    eventKey: CLONE_STORAGE_KEY,
    storageKey: CLONE_STORAGE_KEY,
    newValue: null,
    oldValue: null,
    ...overrides,
  });
}

test('另一标签写入/更新同一持久化键时，本弹窗立即采纳编号并锁定查证态', () => {
  const payload = JSON.stringify({
    requestId: 'reqA',
    name: '生存服 - 副本',
    workDir: '/srv/copy',
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  // 表单态收到另一标签的写入：采纳 reqA 并进入查证态，绝不留在表单生成新编号。
  assert.deepEqual(cloneStorageEvent({ newValue: payload }), {
    requestId: 'reqA',
    verifyState: 'unverified',
    phase: 'unverified',
  });
  // 已在查证态持有 reqB 时另一标签更新为 reqA：同样采纳最新编号保持锁定。
  assert.deepEqual(
    cloneStorageEvent({ phase: 'unverified', pendingRequestId: 'reqB', newValue: payload }),
    { requestId: 'reqA', verifyState: 'unverified', phase: 'unverified' },
  );
});

test('另一标签清空且被删编号正是本弹窗持有的待查证号时，同步解除锁定回到表单', () => {
  const oldPayload = JSON.stringify({
    requestId: 'reqA',
    name: 'n',
    workDir: '/srv/copy',
    createdAt: '2026-12-22T00:00:00.000Z',
  });
  assert.deepEqual(cloneStorageEvent({ phase: 'unverified', pendingRequestId: 'reqA', oldValue: oldPayload }), {
    requestId: null,
    verifyState: 'idle',
    phase: 'form',
  });
});

test('清空的是其他编号、载荷残缺或事件无关时，本弹窗状态保持不动', () => {
  const otherPayload = JSON.stringify({ requestId: 'reqOther', name: '', workDir: '', createdAt: '' });
  // 被删编号与本弹窗持有的 reqA 不同：不解锁，继续按 reqA 锁定。
  assert.equal(
    cloneStorageEvent({ phase: 'unverified', pendingRequestId: 'reqA', oldValue: otherPayload }),
    null,
  );
  // 旧值残缺（无法解析出编号）：视为无关事件。
  assert.equal(
    cloneStorageEvent({ phase: 'unverified', pendingRequestId: 'reqA', oldValue: '{not json' }),
    null,
  );
  // 写入的载荷缺有效 requestId：不采纳。
  assert.equal(cloneStorageEvent({ newValue: JSON.stringify({ name: '缺编号' }) }), null);
  // 无关键（其他账号/源实例的键）：无关。
  assert.equal(cloneStorageEvent({ eventKey: clonePendingKey('root', 'inst-1'), newValue: '{}' }), null);
  // eventKey 为 null（批量清空）：无关。
  assert.equal(cloneStorageEvent({ eventKey: null }), null);
});

test('提交中、进度与终态不受另一标签的写入或清空影响', () => {
  const payload = JSON.stringify({ requestId: 'reqA', name: '', workDir: '', createdAt: '' });
  for (const phase of ['submitting', 'progress', 'ended']) {
    assert.equal(cloneStorageEvent({ phase, pendingRequestId: 'reqA', newValue: payload }), null, phase);
    assert.equal(cloneStorageEvent({ phase, pendingRequestId: 'reqA', oldValue: payload }), null, phase);
  }
});

test('持久化载荷解析：空值与残缺返回 null，完整载荷按原字段恢复', () => {
  assert.equal(parseClonePendingPayload(null), null);
  assert.equal(parseClonePendingPayload('{not json'), null);
  assert.equal(parseClonePendingPayload('42'), null);
  assert.deepEqual(parseClonePendingPayload(JSON.stringify({ requestId: ' reqA ' })), {
    requestId: ' reqA ',
    name: '',
    workDir: '',
    createdAt: '',
    // 旧版本载荷没有 phase/version：按 verify + 版本 1 兜底，404 清除口径不受影响。
    phase: 'verify',
    version: 1,
  });
  // 畸形的 phase / version 一律按兜底值处理，绝不让坏数据解锁或锁死清除。
  assert.equal(parseClonePendingPayload(JSON.stringify({ requestId: 'r', phase: 'running' })).phase, 'verify');
  assert.equal(parseClonePendingPayload(JSON.stringify({ requestId: 'r', version: 0 })).version, 1);
  assert.equal(parseClonePendingPayload(JSON.stringify({ requestId: 'r', version: 1.5 })).version, 1);
  assert.equal(parseClonePendingPayload(JSON.stringify({ requestId: 'r', version: '3' })).version, 1);
  assert.equal(parseClonePendingPayload(JSON.stringify({ requestId: 'r', phase: 'submitting', version: 4 })).version, 4);
});

// ---------- B15：批删提交 409 清号重预览，回执未知保留编号手动查证 ----------

test('批删提交失败处置：4xx 明确拒绝清号重预览，断线与 5xx 保留编号查证', () => {
  // 后端在落库前拒绝（确认无效、冷静期、实例漂移）：确认未受理，可清号重预览。
  assert.equal(batchDeleteSubmitFailureAction({ status: 409, retryable: false }), 'reset');
  assert.equal(batchDeleteSubmitFailureAction({ status: 400, retryable: false }), 'reset');
  assert.equal(batchDeleteSubmitFailureAction({ status: 403 }), 'reset');
  // 断线、超时与 5xx：批次可能已受理，保留原编号进入可手动查证状态。
  assert.equal(batchDeleteSubmitFailureAction({ status: 0, retryable: true }), 'verify');
  assert.equal(batchDeleteSubmitFailureAction({ status: 500, retryable: true }), 'verify');
  assert.equal(batchDeleteSubmitFailureAction({ status: 503 }), 'verify');
  // 受理回执为空或畸形时按未知结果处置：保留原编号查证，绝不误报成功或未受理。
  assert.equal(batchDeleteSubmitFailureAction(new TypeError('fetch failed')), 'verify');
  assert.equal(batchDeleteSubmitFailureAction(new Error('受理回执为空或与原请求不一致')), 'verify');
});

test('空成功正文与错号批次回执不可信，保留原编号查证', () => {
  // http 层把空成功正文返回为 undefined：直接写状态会在读取 batch.items 时崩溃。
  assert.equal(validBatchDeleteView(undefined, 'b-1', ['i-1']), false);
  assert.equal(validBatchDeleteView(null, 'b-1', ['i-1']), false);
  assert.equal(validBatchDeleteView('nope', 'b-1', ['i-1']), false);
  // 错号批次回执同样不可信：不接受成轮询/查证目标。
  const batch = {
    id: 'b-other',
    thorough: false,
    status: 'running',
    createdAt: '',
    updatedAt: '',
    items: [{ instanceId: 'i-1', name: '甲', status: 'running', message: '' }],
  };
  assert.equal(validBatchDeleteView(batch, 'b-1', ['i-1']), false);
});

// ---------- B4：畸形嵌套批次回执整单拒绝，绝不带病进入渲染 ----------

test('同号同实例但逐项状态为数字的批次回执被拒，不再让 .trim() 崩溃', () => {
  const ids = ['i-1'];
  const batch = {
    id: 'b-1',
    thorough: false,
    status: 'running',
    createdAt: '',
    updatedAt: '',
    items: [{ instanceId: 'i-1', name: '甲', status: 5, message: '' }],
  };
  // 校验本身不得抛错：畸形回执按不可信整单拒绝，留在手动查证提示里。
  assert.doesNotThrow(() => validBatchDeleteView(batch, 'b-1', ids));
  assert.equal(validBatchDeleteView(batch, 'b-1', ids), false);
  // 消息与顶层状态同理：非字符串一律拒绝。
  assert.equal(
    validBatchDeleteView(
      { ...batch, items: [{ instanceId: 'i-1', name: '甲', status: 'running', message: 9 }] },
      'b-1',
      ids,
    ),
    false,
  );
  assert.equal(validBatchDeleteView({ ...batch, status: 3, items: batch.items }, 'b-1', ids), false);
  // 缺状态的逐项与空对象逐项同样不可信；合法回执仍通过。
  assert.equal(
    validBatchDeleteView({ ...batch, items: [{ instanceId: 'i-1', name: '甲', message: '' }] }, 'b-1', ids),
    false,
  );
  assert.equal(validBatchDeleteView({ ...batch, items: [null] }, 'b-1', ids), false);
  assert.equal(
    validBatchDeleteView(
      { ...batch, items: [{ instanceId: 'i-1', name: '甲', status: 'running', message: '正在删除' }] },
      'b-1',
      ids,
    ),
    true,
  );
  // 通过校验进入渲染的都是可信回执：汇总函数对合法载荷正常推进与收口。
  const summary = batchDeleteSummary({ status: 'running', items: [{ status: 'running' }] });
  assert.equal(summary.settled, false);
  assert.equal(batchDeleteSummary({ status: 'completed', items: [{ status: 'completed' }] }).settled, true);
});

// ---------- B16/B2：跨标签提前与迟到 404 都不得清空共享待查编号 ----------

test('标签 A 提交在途：标签 B 的提前 404 无法清空 submitting 共享记录，A 转查证后 B 重新锁定', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    const payload = {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    };
    saveClonePendingRequest('admin', 'inst-1', payload);
    // 标签 A 的 POST 仍在途；标签 B 按原号查证拿到 404（请求尚未到达服务端的竞态）：
    // submitting 期间发起的查询绝不凭 404 清号，共享记录原样保留。
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(payload)),
      false,
      '提交中的记录不得被提前 404 清除',
    );
    assert.equal(backing.has(key), true);
    // A 的 POST 断线：回执未核实。转查证态并把共享记录推进为 verify + 版本递增。
    assert.equal(cloneSubmitFailureAction(new TypeError('fetch failed')), 'verify');
    saveClonePendingRequestVerify('admin', 'inst-1', payload);
    const advanced = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(advanced?.requestId, 'reqA');
    assert.equal(advanced?.phase, 'verify');
    assert.equal(advanced?.version, 2);
    // B 仍在提交阶段拿到的旧快照：即便记录已是 verify，阶段/版本双重失配也不得清除。
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(payload)),
      false,
      '过期快照不得清除已推进的记录',
    );
    // B 收到 A 的重新写入事件后重新采纳 reqA 并锁定查证态。
    assert.deepEqual(
      cloneStorageSyncAction({
        phase: 'form',
        pendingRequestId: null,
        eventKey: key,
        storageKey: key,
        newValue: JSON.stringify({ ...payload, phase: 'verify', version: 2 }),
        oldValue: null,
      }),
      { requestId: 'reqA', verifyState: 'unverified', phase: 'unverified' },
    );
    // A 在提交中收到任何清空事件：保持本弹窗状态不动（保留编号，不误解锁）。
    assert.equal(
      cloneStorageSyncAction({
        phase: 'submitting',
        pendingRequestId: 'reqA',
        eventKey: key,
        storageKey: key,
        newValue: null,
        oldValue: JSON.stringify(payload),
      }),
      null,
    );
  });
});

test('反序响应：B 的迟到 404 撞上 A 已推进的共享记录时清号失败，记录保留且保持锁定', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    // ① 标签 A 提交：持久化 submitting 记录，POST 在途。
    const submitting = {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    };
    saveClonePendingRequest('admin', 'inst-1', submitting);
    // ② 标签 B 启动查询：固化发起查询时读到的快照（submitting + 版本 1）。
    const snapshotOfB = clonePendingSnapshot(loadClonePendingRequest('admin', 'inst-1'));
    assert.deepEqual(snapshotOfB, { requestId: 'reqA', phase: 'submitting', version: 1 });
    // ③ 标签 A 的 POST 回执未知：转查证态并补写同号（verify + 版本递增）。
    saveClonePendingRequestVerify('admin', 'inst-1', submitting);
    // ④ 标签 B 的迟到 404 到达：记录已非发起查询时的快照（阶段与版本都变了），清除被拒。
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', snapshotOfB),
      false,
      '迟到 404 不得清除已推进的共享记录',
    );
    // ⑤ 共享记录仍保留且保持锁定：刷新后仍按原编号恢复查证，无法换号重提。
    const kept = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(kept?.requestId, 'reqA');
    assert.equal(kept?.phase, 'verify');
    assert.equal(kept?.version, 2);
    assert.equal(backing.has(key), true);
    // ⑥ 即便记录侥幸被第三方清掉，submitting 阶段的清空事件也不会解锁 B。
    assert.equal(
      cloneStorageSyncAction({
        phase: 'unverified',
        pendingRequestId: 'reqA',
        eventKey: key,
        storageKey: key,
        newValue: null,
        oldValue: JSON.stringify(submitting),
      }),
      null,
      'submitting 载荷的清空事件不得触发解锁',
    );
  });
});

test('查证态记录与快照完全一致时，迟到 404 的条件清除才放行', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    const verify = {
      requestId: 'reqA',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'verify',
      version: 2,
    };
    saveClonePendingRequest('admin', 'inst-1', verify);
    // 快照阶段/版本与记录一致且非 submitting：确认未受理的 404 可以正常清号。
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(verify)),
      true,
    );
    assert.equal(backing.has(key), false);
    // submitting 记录即使快照一致，404 清除也必须被拒；只有可信回执这类正面结论可放行。
    const submitting = { ...verify, phase: 'submitting', version: 1 };
    saveClonePendingRequest('admin', 'inst-1', submitting);
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(submitting)),
      false,
    );
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(submitting), {
        allowSubmitting: true,
      }),
      true,
      '可信回执可按本标签写入的快照放行提交中记录',
    );
    assert.equal(backing.has(key), false);
  });
});

// ---------- 三轮收口 B2：迟到 404 清除被拒时的弹窗状态转换 ----------

test('迟到 404 清除被拒：按重读结果保留查证态或改持新号，只有记录消失才解锁', () => {
  withFakeStorage(() => {
    const submitting = {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    };
    // 清除成功：解锁回表单，可重新提交。
    assert.deepEqual(cloneVerifyMissingOutcome({ requestId: 'reqA', cleared: true, stored: null }), {
      requestId: null,
      verifyState: 'missing',
      phase: 'form',
      failure: '原编号 reqA 未受理（查询返回不存在）；已解除锁定，可重新提交克隆。',
    });
    // 清除被拒、重读无记录（另一标签已合法清掉）：锁定自然消失，同样解锁。
    assert.equal(
      cloneVerifyMissingOutcome({ requestId: 'reqA', cleared: false, stored: null }).requestId,
      null,
    );
    // B 在 A 提交在途时拿到迟到 404：清除被拒，保留编号与查证态，绝不误报可重提。
    saveClonePendingRequest('admin', 'inst-1', submitting);
    const outcomeDuringSubmit = cloneVerifyMissingOutcome({
      requestId: 'reqA',
      cleared: false,
      stored: loadClonePendingRequest('admin', 'inst-1'),
    });
    assert.equal(outcomeDuringSubmit.requestId, 'reqA');
    assert.equal(outcomeDuringSubmit.verifyState, 'unverified');
    assert.equal(outcomeDuringSubmit.phase, 'unverified');
    assert.ok(outcomeDuringSubmit.failure.includes('保留查证态'));
    // A 已把记录推进为 verify（版本递增）：同样保留编号与查证态。
    saveClonePendingRequestVerify('admin', 'inst-1', submitting);
    const outcomeAdvanced = cloneVerifyMissingOutcome({
      requestId: 'reqA',
      cleared: false,
      stored: loadClonePendingRequest('admin', 'inst-1'),
    });
    assert.equal(outcomeAdvanced.requestId, 'reqA');
    assert.equal(outcomeAdvanced.verifyState, 'unverified');
    assert.equal(outcomeAdvanced.phase, 'unverified');
    // 共享记录已被换成新编号：改持新编号继续查证，不解锁也不生成更新编号。
    saveClonePendingRequest('admin', 'inst-1', { ...submitting, requestId: 'reqB' });
    const outcomeReplaced = cloneVerifyMissingOutcome({
      requestId: 'reqA',
      cleared: false,
      stored: loadClonePendingRequest('admin', 'inst-1'),
    });
    assert.equal(outcomeReplaced.requestId, 'reqB');
    assert.equal(outcomeReplaced.verifyState, 'unverified');
    assert.equal(outcomeReplaced.phase, 'unverified');
  });
});

// ---------- 三轮收口 B2：submitting 在途存活（ownerId + 心跳续租 + 30s 租约） ----------

test('pagehide 释放：本页拥有的 submitting 立即推进 verify，新快照 404 才能清号解锁', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: 1_000,
    });
    // 其他页面的在途提交不受本页退出影响：ownerId 不符一律不动。
    assert.equal(releaseOwnedCloneSubmitting('admin', 'inst-1', 'page-B'), null);
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.phase, 'submitting');
    // 本页 pagehide：立即把同号 submitting 推进为 verify 并递增版本，存活字段随之剥离。
    const released = releaseOwnedCloneSubmitting('admin', 'inst-1', 'page-A');
    assert.equal(released?.requestId, 'reqA');
    assert.equal(released?.phase, 'verify');
    assert.equal(released?.version, 2);
    assert.equal(released?.ownerId, undefined);
    assert.equal(released?.updatedAt, undefined);
    // 推进后按新 verify 快照重新 GET：确定 404 允许清号解锁。
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(released)),
      true,
    );
    assert.equal(backing.has(key), false);
  });
});

test('心跳续租只刷新 updatedAt，不改阶段与版本；不属于本页的记录一律不碰', () => {
  withFakeStorage(() => {
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: 1_000,
    });
    // ownerId 或编号不符：心跳放弃，绝不动其他标签页的记录。
    touchOwnedCloneSubmitting('admin', 'inst-1', 'page-B', 'reqA', 6_000);
    touchOwnedCloneSubmitting('admin', 'inst-1', 'page-A', 'reqOther', 6_000);
    let current = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(current?.updatedAt, 1_000);
    // 本页本号心跳：仅续租，发起提交时的快照字段保持不变。
    touchOwnedCloneSubmitting('admin', 'inst-1', 'page-A', 'reqA', 6_000);
    current = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(current?.updatedAt, 6_000);
    assert.equal(current?.phase, 'submitting');
    assert.equal(current?.version, 1);
    // verify 记录没有租约概念：心跳同样不动。
    saveClonePendingRequestVerify('admin', 'inst-1', current);
    touchOwnedCloneSubmitting('admin', 'inst-1', 'page-A', 'reqA', 7_000);
    current = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(current?.phase, 'verify');
    assert.equal(current?.updatedAt, undefined);
  });
});

test('租约未过期的 submitting：收口不动作，迟到的 404 依旧不能清号解锁', () => {
  withFakeStorage((backing) => {
    const now = 60_000;
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: now - 1_000,
    });
    // 租约边界：不足 30s 仍存活，满 30s 无心跳即视为已死。
    assert.equal(cloneSubmittingLeaseAlive(loadClonePendingRequest('admin', 'inst-1'), now), true);
    assert.equal(
      cloneSubmittingLeaseAlive(
        loadClonePendingRequest('admin', 'inst-1'),
        now + CLONE_SUBMIT_LEASE_MS - 2_000,
      ),
      true,
    );
    assert.equal(
      cloneSubmittingLeaseAlive(
        loadClonePendingRequest('admin', 'inst-1'),
        now + CLONE_SUBMIT_LEASE_MS - 1_000,
      ),
      false,
    );
    // 存活结算不动作：记录原样保留在 submitting。
    const settled = reconcileClonePendingRequest('admin', 'inst-1', now);
    assert.equal(settled.reclaimedFromSubmitting, false);
    assert.equal(settled.request?.phase, 'submitting');
    // 提交仍在途：即使 404 与快照完全一致，也不得清号（不是确定结论）。
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(settled.request)),
      false,
    );
    assert.equal(backing.has(clonePendingKey('admin', 'inst-1')), true);
  });
});

test('租约过期（硬崩溃无 pagehide）：重开 CAS 推进 verify，新快照 404 才解锁', () => {
  withFakeStorage((backing) => {
    const now = 120_000;
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-dead',
      updatedAt: now - 31_000,
    });
    // 存活结算把遗留 submitting CAS 推进为 verify 并递增版本。
    const settled = reconcileClonePendingRequest('admin', 'inst-1', now);
    assert.equal(settled.reclaimedFromSubmitting, true);
    assert.equal(settled.request?.phase, 'verify');
    assert.equal(settled.request?.version, 2);
    // 旧 submitting 快照的 404 依旧被拒：只有推进后新快照的确定 404 才能清号解锁。
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', {
        requestId: 'reqA',
        phase: 'submitting',
        version: 1,
      }),
      false,
    );
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(settled.request)),
      true,
    );
    assert.equal(backing.has(clonePendingKey('admin', 'inst-1')), false);
  });
});

test('旧版本遗留的 submitting（无存活字段）按租约已过期兜底收口，绝无永久挡回', () => {
  withFakeStorage(() => {
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqOld',
      name: 'n',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
    });
    const settled = reconcileClonePendingRequest('admin', 'inst-1', Date.now());
    assert.equal(settled.reclaimedFromSubmitting, true);
    assert.equal(settled.request?.requestId, 'reqOld');
    assert.equal(settled.request?.phase, 'verify');
    assert.equal(settled.request?.version, 2);
  });
});

// ---------- B17：克隆轮询与取消回执共用可信校验 ----------

test('克隆轮询与取消的空正文、错号回执不可写状态，保留原编号查证', () => {
  // 轮询 GET 返回空正文（undefined）：直接写状态会在读取 operation.status 时崩溃。
  assert.equal(isTrustedCloneOperation(undefined, 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(null, 'req-1', CLONE_RECEIPT_SOURCE), false);
  // 错号或错源的回执不改变轮询目标：继续按原编号轮询与查证。
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ id: 'req-other' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ instanceId: 'other-inst' }), 'req-1', CLONE_RECEIPT_SOURCE), false);
  // 取消回执取消后为 failed（原操作编号、克隆动作与源实例一致）：可信，可写入进度展示。
  assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ status: 'failed' }), 'req-1', CLONE_RECEIPT_SOURCE), true);
});

// ---------- 四轮终审收口 ②：submitting 期间发起的查询，迟到 404 撞上受理清号也不得解锁 ----------

test('精确交错：B 在 A 提交在途发起查询，A 拿可信回执清号后 B 的迟到 404 到达——保留原号并提示重新查证，不解锁', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    // ① 标签 A 发起提交：持久化 submitting 记录，POST 在途。
    const submitting = {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: 1_000,
    };
    saveClonePendingRequest('admin', 'inst-1', submitting);
    // ② 标签 B 在 A 仍 submitting 时发起查询：固化发起时的阶段快照。
    const snapshotOfB = clonePendingSnapshot(loadClonePendingRequest('admin', 'inst-1'));
    assert.deepEqual(snapshotOfB, { requestId: 'reqA', phase: 'submitting', version: 1 });
    // ③ A 延迟返回的 POST 拿到可信受理回执：清号解锁（正面结论可放行 submitting）。
    assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ id: 'reqA' }), 'reqA', CLONE_RECEIPT_SOURCE), true);
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', snapshotOfB, { allowSubmitting: true }),
      true,
    );
    assert.equal(backing.has(key), false);
    // ④ B 迟到的 404 到达：条件清除返回 false（记录已被合法清掉），重读为空。
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    const cleared = clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', snapshotOfB);
    assert.equal(cleared, false);
    const stored = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(stored, null);
    // ⑤ 修复后：查询发起于 submitting，清除失败且重读为空也绝不解锁——保留原
    // 编号与查证态，提示按原号重新查证，绝不误报未受理、绝不允许换号重提。
    const outcome = cloneVerifyMissingOutcome({
      requestId: 'reqA',
      cleared,
      stored,
      snapshotPhase: snapshotOfB.phase,
    });
    assert.equal(outcome.requestId, 'reqA');
    assert.equal(outcome.verifyState, 'unverified');
    assert.equal(outcome.phase, 'unverified');
    assert.match(outcome.failure, /提交仍在途时发起/);
    assert.match(outcome.failure, /按原编号重新查证/);
    assert.doesNotMatch(outcome.failure, /解除锁定|可重新提交/);
    // ⑥ B 按原号重新查证：A 的 POST 实际已受理，拿到可信回执即可接管进度，
    // 全程不会出现第二次克隆。
    assert.equal(
      isTrustedCloneOperation(trustedCloneReceipt({ id: 'reqA', status: 'completed' }), 'reqA', CLONE_RECEIPT_SOURCE),
      true,
    );
    // ⑦ 对照：POST 已结束后发起的查询（无 submitting 快照）遇记录为空，仍是正常解锁路径。
    const afterEnded = cloneVerifyMissingOutcome({ requestId: 'reqA', cleared: false, stored: null });
    assert.equal(afterEnded.requestId, null);
    assert.equal(afterEnded.phase, 'form');
  });
});

// ---------- 四轮终审收口 ③：在途提交生命周期绑定模块级，弹窗卸载不推进 verify ----------

/** 假页面宿主：可控时钟、可枚举的定时器与 pagehide 监听器（模型不依赖 DOM） */
function fakeFlightHost() {
  let now = 1_000;
  const timers = new Map();
  const pagehideListeners = new Set();
  let handleSeq = 1;
  const host = {
    setInterval(handler, ms) {
      const handle = handleSeq++;
      timers.set(handle, { handler, ms });
      return handle;
    },
    clearInterval(handle) {
      timers.delete(handle);
    },
    addPagehideListener(listener) {
      pagehideListeners.add(listener);
    },
    removePagehideListener(listener) {
      pagehideListeners.delete(listener);
    },
    now: () => now,
  };
  return {
    host,
    timers,
    pagehideListeners,
    fireHeartbeats: () => {
      for (const timer of [...timers.values()]) {
        timer.handler();
      }
    },
    firePagehide: () => {
      for (const listener of [...pagehideListeners]) {
        listener();
      }
    },
    setNow: (value) => {
      now = value;
    },
  };
}

test('弹窗卸载时在途 POST 仍心跳续租不推进 verify：重开查证凭提前 404 清不了号，POST 结束后正常收口', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    const page = fakeFlightHost();
    // ① 弹窗发起提交：写入 submitting 记录并绑定模块级在途生命周期（心跳 + pagehide）。
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: 1_000,
    });
    const handleA = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-1', requestId: 'reqA', ownerId: 'page-A', version: 1 },
      page.host,
    );
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 1);
    assert.equal(page.pagehideListeners.size, 1);
    // ② SPA 切页卸载弹窗：不推进任何东西（组件卸载只解绑 UI 订阅），
    // 模块级心跳按真实时钟持续续租，30s 租约始终存活。
    page.setNow(7_000);
    page.fireHeartbeats();
    const duringFlight = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(duringFlight?.phase, 'submitting');
    assert.equal(duringFlight?.updatedAt, 7_000);
    assert.equal(cloneSubmittingLeaseAlive(duringFlight, 7_000 + CLONE_SUBMIT_LEASE_MS - 1_000), true);
    // ③ 重开弹窗查证：POST 仍在途，先到的 GET 404 按发起时快照清不了号（仍是 submitting）。
    const earlySnapshot = clonePendingSnapshot(loadClonePendingRequest('admin', 'inst-1'));
    assert.deepEqual(earlySnapshot, { requestId: 'reqA', phase: 'submitting', version: 1 });
    assert.equal(cloneVerifyAction({ status: 404 }), 'reset');
    assert.equal(clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', earlySnapshot), false);
    assert.equal(backing.has(key), true);
    // ④ POST 在弹窗仍卸载时确定结束（回执未核实）：共享记录推进为 verify，
    // 生命周期同时收口——心跳停、pagehide 监听注销，无泄漏。
    saveClonePendingRequestVerify('admin', 'inst-1', duringFlight);
    endCloneSubmitFlight(handleA);
    assert.equal(hasActiveCloneSubmitFlight(), false);
    assert.equal(page.timers.size, 0);
    assert.equal(page.pagehideListeners.size, 0);
    const advanced = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(advanced?.phase, 'verify');
    assert.equal(advanced?.version, 2);
    // ⑤ 重开查证按新 verify 快照拿到确定 404：正常清号解锁，收口完成。
    const freshSnapshot = clonePendingSnapshot(loadClonePendingRequest('admin', 'inst-1'));
    assert.deepEqual(freshSnapshot, { requestId: 'reqA', phase: 'verify', version: 2 });
    assert.equal(clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', freshSnapshot), true);
    assert.equal(backing.has(key), false);
  });
});

test('pagehide 立即推进本页在途 submitting 为 verify 并清理全部模块级定时器与监听', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    const page = fakeFlightHost();
    saveClonePendingRequest('admin', 'inst-1', {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-A',
      updatedAt: 1_000,
    });
    const handlePage = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-1', requestId: 'reqA', ownerId: 'page-A', version: 1 },
      page.host,
    );
    // 退出/刷新页面（pagehide）：遍历活跃句柄，立即把句柄名下仍精确匹配的
    // submitting 推进为 verify 并递增版本，同时清理全部模块级定时器与监听；
    // 硬崩溃（无 pagehide）仍由 30s 租约兜底收口。
    page.firePagehide();
    const released = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(released?.phase, 'verify');
    assert.equal(released?.version, 2);
    assert.equal(hasActiveCloneSubmitFlight(), false);
    assert.equal(page.timers.size, 0);
    assert.equal(page.pagehideListeners.size, 0);
    // pagehide 已收回全部句柄：对旧句柄重复 end 为空操作，不再有任何副作用。
    endCloneSubmitFlight(handlePage);
    assert.equal(hasActiveCloneSubmitFlight(), false);
    assert.equal(page.timers.size, 0);
    // 推进后的记录按新快照的确定 404 正常清号解锁。
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(released)),
      true,
    );
    assert.equal(backing.has(key), false);
  });
});

// ---------- 五轮终审收口 ③①：多并发 flight 按句柄独立 + 推进 verify 的严格 CAS ----------

test('同页并发 A+B 切页提交：各 flight 按句柄独立续租互不中断，旧句柄重复 end 无副作用', () => {
  withFakeStorage(() => {
    const page = fakeFlightHost();
    // ① 提交实例 A（POST 在途）后 SPA 切页：弹窗卸载，flight A 留在模块级继续续租。
    const submittingA = {
      requestId: 'reqA',
      name: '甲 - 副本',
      workDir: '/srv/a-copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-1',
      updatedAt: 1_000,
    };
    saveClonePendingRequest('admin', 'inst-1', submittingA);
    const handleA = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-1', requestId: 'reqA', ownerId: 'page-1', version: 1 },
      page.host,
    );
    // ② 切回后为另一源实例提交 B：同页第二个并发 flight，独立句柄与心跳。
    saveClonePendingRequest('admin', 'inst-2', {
      ...submittingA,
      requestId: 'reqB',
      name: '乙 - 副本',
      workDir: '/srv/b-copy',
    });
    const handleB = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-2', requestId: 'reqB', ownerId: 'page-1', version: 1 },
      page.host,
    );
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 2);
    assert.equal(page.pagehideListeners.size, 1, '多 flight 共享一份 pagehide 监听');
    // ③ B 启动绝不打断 A 的续租：推进时钟触发全部心跳，两条记录都被各自 flight 续租。
    page.setNow(7_000);
    page.fireHeartbeats();
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.updatedAt, 7_000);
    assert.equal(loadClonePendingRequest('admin', 'inst-2')?.updatedAt, 7_000);
    // ④ A 的 POST 先结束：只收回 A 的句柄——B 的心跳与共享 pagehide 监听不受影响。
    endCloneSubmitFlight(handleA);
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 1);
    assert.equal(page.pagehideListeners.size, 1);
    page.setNow(13_000);
    page.fireHeartbeats();
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.updatedAt, 7_000, '已收口的 A 不再续租');
    assert.equal(loadClonePendingRequest('admin', 'inst-2')?.updatedAt, 13_000, 'B 续租不受 A 收口影响');
    // ⑤ 旧句柄重复 end 与 null 句柄均为空操作：绝不波及异号的活跃 flight。
    endCloneSubmitFlight(handleA);
    endCloneSubmitFlight(null);
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 1);
    assert.equal(page.pagehideListeners.size, 1);
    // ⑥ 同号同归属再次绑定获得新令牌：旧句柄再重复 end 也不影响同身份的新 flight。
    saveClonePendingRequest('admin', 'inst-1', submittingA);
    const handleA2 = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-1', requestId: 'reqA', ownerId: 'page-1', version: 1 },
      page.host,
    );
    assert.notEqual(handleA2.token, handleA.token);
    assert.equal(page.timers.size, 2);
    endCloneSubmitFlight(handleA);
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 2, '同身份的新 flight 不受旧句柄重复 end 影响');
    page.setNow(19_000);
    page.fireHeartbeats();
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.updatedAt, 19_000, '新 flight 正常续租');
    assert.equal(loadClonePendingRequest('admin', 'inst-2')?.updatedAt, 19_000);
    // ⑦ 逐个正常收口：活跃集合清空后共享 pagehide 监听才注销，无泄漏。
    endCloneSubmitFlight(handleA2);
    assert.equal(page.pagehideListeners.size, 1, '仍有活跃 flight 时不注销监听');
    endCloneSubmitFlight(handleB);
    assert.equal(hasActiveCloneSubmitFlight(), false);
    assert.equal(page.timers.size, 0);
    assert.equal(page.pagehideListeners.size, 0);
  });
});

test('另一标签清掉已受理 A 并提交 B：A 迟到断线与无效回执不覆盖 B，pagehide 多 flight 按句柄独立', () => {
  withFakeStorage((backing) => {
    const key = clonePendingKey('admin', 'inst-1');
    const page = fakeFlightHost();
    // ① 标签 1（page-1）提交 A：submitting v1，模块级 flight 在途。
    const requestA = {
      requestId: 'reqA',
      name: '生存服 - 副本',
      workDir: '/srv/copy',
      createdAt: '2026-12-22T00:00:00.000Z',
      phase: 'submitting',
      version: 1,
      ownerId: 'page-1',
      updatedAt: 1_000,
    };
    saveClonePendingRequest('admin', 'inst-1', requestA);
    const handleA = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-1', requestId: 'reqA', ownerId: 'page-1', version: 1 },
      page.host,
    );
    // ② 另一标签凭可信 GET 查证 A 已受理：按快照条件清除（正面结论可放行 submitting）。
    assert.equal(isTrustedCloneOperation(trustedCloneReceipt({ id: 'reqA' }), 'reqA', CLONE_RECEIPT_SOURCE), true);
    assert.equal(
      clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(requestA), {
        allowSubmitting: true,
      }),
      true,
    );
    assert.equal(loadClonePendingRequest('admin', 'inst-1'), null);
    // ③ 另一标签（page-2）为同源提交 B：submitting v1、归属 page-2。
    saveClonePendingRequest('admin', 'inst-1', { ...requestA, requestId: 'reqB', ownerId: 'page-2', updatedAt: 2_000 });
    // ④ 标签 1 的 A 迟到断线（回执未核实）：严格 CAS 推进——存储已换成 reqB
    //    （编号/归属失配），写回被拒，B 原样保留、不丢号。
    assert.equal(cloneSubmitFailureAction(new TypeError('fetch failed')), 'verify');
    assert.equal(saveClonePendingRequestVerify('admin', 'inst-1', requestA), false, '迟到断线不得覆盖 B');
    const keptB = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(keptB?.requestId, 'reqB');
    assert.equal(keptB?.phase, 'submitting');
    assert.equal(keptB?.version, 1);
    assert.equal(keptB?.ownerId, 'page-2');
    assert.equal(keptB?.updatedAt, 2_000);
    // ⑤ A 的无效回执（空 202）按同一 CAS 处置：同样被拒，绝不覆盖。
    assert.equal(isTrustedCloneOperation(undefined, 'reqA', CLONE_RECEIPT_SOURCE), false);
    assert.equal(saveClonePendingRequestVerify('admin', 'inst-1', requestA), false, '无效回执不得覆盖 B');
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.requestId, 'reqB');
    // ⑥ B 的续租完全正常；A 的旧 flight 心跳（目标 reqA）与 reqB 编号失配，绝不给 B 续租。
    touchOwnedCloneSubmitting('admin', 'inst-1', 'page-2', 'reqB', 9_000, 1);
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.updatedAt, 9_000);
    page.setNow(10_000);
    page.fireHeartbeats();
    assert.equal(loadClonePendingRequest('admin', 'inst-1')?.updatedAt, 9_000, '旧 flight 心跳不给 B 续租');
    // ⑦ pagehide 多 flight：本页再为另一源实例提交 C，两个活跃句柄仍共享一份监听。
    saveClonePendingRequest('admin', 'inst-2', { ...requestA, requestId: 'reqC' });
    const handleC = beginCloneSubmitFlight(
      { account: 'admin', instanceId: 'inst-2', requestId: 'reqC', ownerId: 'page-1', version: 1 },
      page.host,
    );
    assert.equal(hasActiveCloneSubmitFlight(), true);
    assert.equal(page.timers.size, 2);
    assert.equal(page.pagehideListeners.size, 1);
    // ⑧ pagehide 遍历全部活跃句柄：A 名下的记录已换成 page-2 的 reqB，绝不推进；
    //    C 名下的记录精确匹配，推进为 verify v2。集合清空后监听才注销。
    page.firePagehide();
    const afterHideB = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(afterHideB?.requestId, 'reqB');
    assert.equal(afterHideB?.phase, 'submitting', '另一页的在途提交不受本页 pagehide 影响');
    assert.equal(afterHideB?.version, 1);
    const afterHideC = loadClonePendingRequest('admin', 'inst-2');
    assert.equal(afterHideC?.requestId, 'reqC');
    assert.equal(afterHideC?.phase, 'verify');
    assert.equal(afterHideC?.version, 2);
    assert.equal(hasActiveCloneSubmitFlight(), false);
    assert.equal(page.timers.size, 0);
    assert.equal(page.pagehideListeners.size, 0);
    // ⑨ B 仍在提交阶段：旧 flight 的迟到 404 即便拿旧快照也清不了号，绝无换号重提。
    assert.equal(clearClonePendingRequestIfMatches('admin', 'inst-1', 'reqA', clonePendingSnapshot(requestA)), false);
    assert.equal(backing.has(key), true);
    // ⑩ 对照：存储仍是 A 本人的 submitting v1 时，同一写回按 CAS 正常推进为 verify。
    saveClonePendingRequest('admin', 'inst-1', requestA);
    assert.equal(saveClonePendingRequestVerify('admin', 'inst-1', requestA), true);
    const advancedA = loadClonePendingRequest('admin', 'inst-1');
    assert.equal(advancedA?.phase, 'verify');
    assert.equal(advancedA?.version, 2);
    assert.equal(advancedA?.ownerId, undefined);
  });
});

test('克隆提示区分受管备份库和活动世界', () => {
  const dialog = readFileSync(new URL('../src/pages/instances/CloneInstanceDialog.tsx', import.meta.url), 'utf8');
  assert.match(dialog, /仅排除 \.gsm-mc-saves 受管备份库/);
  assert.match(dialog, /活动世界目录（如 world）仍会完整复制/);
  assert.doesNotMatch(dialog, /全新存档/);
});
