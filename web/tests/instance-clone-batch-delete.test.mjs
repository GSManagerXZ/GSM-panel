import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  clearClonePendingRequestIfMatches,
  cloneCapabilityReason,
  clonePendingKey,
  clonePendingStorage,
  cloneProgressView,
  cloneResubmitLocked,
  cloneSourceGates,
  cloneStorageSyncAction,
  cloneSubmitFailureAction,
  cloneVerifyAction,
  defaultCloneName,
  isTrustedCloneOperation,
  loadClonePendingRequest,
  parseClonePendingPayload,
  saveClonePendingRequest,
  stopRequirementOf,
  suggestedCloneDirectory,
} from '../src/pages/instances/cloneModel.ts';
import {
  batchDeleteCountdown,
  batchDeleteInFlight,
  batchDeleteItemStatusMeta,
  batchDeleteSummary,
  isBatchDeleteStatus,
  previewItemPathSummary,
  splitBatchDeletePreview,
  validBatchDeletePreview,
  validBatchDeleteView,
} from '../src/pages/instances/batchDeleteModel.ts';
import { clampMenuPosition, rowMenuItems } from '../src/pages/instances/rowMenuModel.ts';
import { taskTypeLabel } from '../src/lib/tasks.ts';

// ---------- 克隆模型：默认名称与目标目录建议 ----------

test('克隆默认名称为原实例名加「 - 副本」', () => {
  assert.equal(defaultCloneName('mc-1'), 'mc-1 - 副本');
  assert.equal(defaultCloneName('  生存服  '), '生存服 - 副本');
  assert.equal(defaultCloneName('   '), '');
});

test('克隆目标目录建议保留路径分隔符并追加 -copy', () => {
  assert.equal(suggestedCloneDirectory('/srv/mc-1'), '/srv/mc-1-copy');
  assert.equal(suggestedCloneDirectory('/mc-1'), '/mc-1-copy');
  assert.equal(suggestedCloneDirectory('D:\\servers\\mc-1'), 'D:\\servers\\mc-1-copy');
  assert.equal(suggestedCloneDirectory('\\\\nas\\share\\mc-1'), '\\\\nas\\share\\mc-1-copy');
});

test('克隆目标目录建议剔除末尾斜杠，授权根与盘符根不给建议', () => {
  assert.equal(suggestedCloneDirectory('/srv/mc-1/'), '/srv/mc-1-copy');
  assert.equal(suggestedCloneDirectory('/srv/mc-1//'), '/srv/mc-1-copy');
  assert.equal(suggestedCloneDirectory('D:\\servers\\mc-1\\'), 'D:\\servers\\mc-1-copy');
  assert.equal(suggestedCloneDirectory('/'), '');
  assert.equal(suggestedCloneDirectory('C:\\'), '');
  assert.equal(suggestedCloneDirectory('   '), '');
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

test('超管行菜单固定为编辑、克隆、分配、删除四项', () => {
  const items = rowMenuItems({ status: 'normal', state: 'stopped' });
  assert.deepEqual(items.map((item) => item.action), ['edit', 'clone', 'assign', 'delete']);
  assert.deepEqual(items.map((item) => item.label), ['编辑', '克隆', '分配', '删除']);
  assert.equal(items.every((item) => !item.disabled), true);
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
    });
    assert.equal(backing.size, 1);
    const restored = loadClonePendingRequest('admin', 'inst-1');
    assert.deepEqual(restored, {
      requestId: 'req-1',
      name: '生存服 - 副本',
      workDir: '/srv/instances/target-copy',
      createdAt: '2026-12-22T00:00:00.000Z',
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
  });
});
