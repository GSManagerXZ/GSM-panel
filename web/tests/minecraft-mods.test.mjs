import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canCancelOperation, checkedOperation, claimInstall, installProblem, installRejected, modAccessDenied, modDialogPhase,
  pending, recall, release, sameTarget,
  storageKey, supported, targetProblem, validId, verifyAssignedTarget,
} from '../src/pages/instances/detail/mods/model.ts';

const target = { nodeId: 'a', instanceId: 'one' };
const input = {
  source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file',
  requestId: '177e341e-4d87-4bad-957c-6e1100457e49',
};
const op = { ...target, ...input, operationId: input.requestId, status: 'queued' };

test('只有部署绑定和预检一致才可安装，不根据实例名称或市场预设放行', () => {
  const data = { eligible: true, canInstall: true, minecraftVersion: '1.21', build: '42', runningState: 'exited' };
  for (const core of ['paper', 'forge', 'fabric']) {
    assert.equal(installProblem({ ...data, core }, core), '');
    assert.ok(installProblem({ ...data, core, build: '' }, core));
    assert.ok(installProblem({ ...data, core, eligible: false }, core));
    assert.equal(installProblem({ ...data, core, canInstall: false, reason: '节点版本不兼容' }, core), '节点版本不兼容');
  }
  for (const core of [undefined, 'vanilla', 'bedrock', 'other']) {
    assert.equal(supported(core), false);
    assert.ok(installProblem({ ...data, core }, core));
  }
  assert.ok(installProblem({ ...data, core: 'forge' }, 'paper'));
});

test('退出先停用工作区，重开等旧弹窗销毁，旧预检不能继续安装', async () => {
  let phase = modDialogPhase('closed', 'open');
  const late = Promise.withResolvers();
  const claim = claimInstall(storageKey('member', target), input, () => late.promise, () => phase === 'open');
  phase = modDialogPhase(phase, 'close');
  assert.equal(phase, 'closing');
  assert.equal(modDialogPhase(phase, 'afterClose'), 'closed');
  phase = modDialogPhase(phase, 'open');
  assert.equal(phase, 'reopening');
  late.resolve({ ok: true });
  await assert.rejects(claim, /目标已变更/);
  phase = modDialogPhase(phase, 'afterClose');
  assert.equal(phase, 'open');
  assert.equal(modDialogPhase(phase, 'afterClose'), 'open');
});

test('预检 404 收起工作区，单个操作或项目 404 不清空实例信息', () => {
  const base = '/api/v1/instances/one/minecraft';
  assert.ok(modAccessDenied(404, `${base}/maintenance`));
  assert.equal(modAccessDenied(503, `${base}/maintenance`), false);
  for (const path of [`${base}/operations/${input.requestId}`, `${base}/mods/versions`]) {
    assert.equal(modAccessDenied(404, path), false);
    assert.ok(modAccessDenied(401, path));
    assert.ok(modAccessDenied(403, path));
  }
});

test('提交后撤权或回执不明保留原号，仅明确拒绝允许清理', () => {
  for (const status of [401, 403, 404, 500, 0]) assert.equal(installRejected(status), false);
  for (const status of [400, 409, 422]) assert.equal(installRejected(status), true);
});

test('受配用户提交前按实例重新预检，目标、部署或停止态变化时不提交', () => {
  const data = { ...target, eligible: true, canInstall: true, core: 'paper', minecraftVersion: '1.21', build: '42' };
  assert.ok(verifyAssignedTarget(data, { ...data }).ok);
  for (const change of [
    { nodeId: 'b' }, { instanceId: 'two' }, { core: 'forge' }, { minecraftVersion: '1.20' },
    { build: '43' }, { eligible: false }, { runningState: 'running', canInstall: false },
  ]) {
    assert.equal(verifyAssignedTarget(data, { ...data, ...change }).ok, false);
  }
});

test('共享查证不代表允许取消，只有后端明确授权的排队中或运行中操作可取消', () => {
  for (const canCancel of [undefined, false, 'true', 1]) {
    assert.equal(canCancelOperation({ ...op, canCancel }), false);
  }
  const allowed = { ...op, canCancel: true };
  assert.ok(canCancelOperation(allowed));
  assert.ok(canCancelOperation({ ...allowed, status: 'running' }));
  assert.equal(canCancelOperation({ ...allowed, cancelRequested: true }), false);
  for (const status of ['preparing', 'needsReview', 'installed', 'canceled', 'failed', 'notPublished']) {
    assert.equal(canCancelOperation({ ...allowed, status }), false);
  }
});

test('共享单节点仅接受唯一目标，多节点或预览不允许同名实例串用回执', () => {
  const single = { mode: 'single', nodeCount: 1, singleNodeId: 'a' };
  assert.equal(targetProblem(single, 'a', 'a'), '');
  assert.ok(targetProblem(single, 'b'));
  assert.ok(targetProblem({ ...single, nodeCount: 2 }, 'a'));
  const multi = { mode: 'multi', nodeCount: 2 };
  assert.equal(targetProblem(multi, 'b'), '');
  assert.ok(targetProblem(multi, 'b', 'a'));
  const other = { ...target, nodeId: 'b', instanceName: '同名' };
  assert.equal(sameTarget({ ...target, instanceName: '同名' }, other), false);
  assert.notEqual(storageKey('admin', target), storageKey('admin', other));
  assert.notEqual(storageKey('admin', target), storageKey('other', target));
});

test('受理、请求取消和结果待查都不等于安装完成；必须核对操作、目标、文件及摘要', () => {
  const check = result => checkedOperation(target, input.requestId, result, input);
  assert.ok(pending(check(op)));
  assert.ok(pending(check({ ...op, status: 'running', cancelRequested: true })));
  for (const status of ['canceled', 'failed', 'needsReview', 'notPublished']) {
    assert.equal(pending(check({ ...op, status })), false);
  }
  const installed = { ...op, status: 'installed', installed: { name: 'a.jar', sha256: 'a'.repeat(64) } };
  assert.equal(check(installed).status, 'installed');
  for (const field of ['nodeId', 'instanceId', 'requestId', 'operationId', 'source', 'projectId', 'versionId', 'fileId', 'status']) {
    assert.throws(() => check({ ...installed, [field]: 'other' }), /不符/);
  }
  assert.throws(() => check({ ...op, status: 'installed' }), /SHA-256/);
  assert.equal(validId('..'), false);
  assert.ok(validId(input.requestId));
});

test('两个确认交错：先核实的请求先记原号，迟到确认、重新打开和旧回执均不覆盖或重投', async t => {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const key = storageKey('admin', target);
  const late = Promise.withResolvers();
  const verified = async () => ({ ok: true });
  const previous = { ...input, requestId: '277e341e-4d87-4bad-957c-6e1100457e49' };
  const sent = [];
  async function submit(selection, verify, active = () => true) {
    await claimInstall(key, selection, verify, active);
    assert.deepEqual(recall(key), selection);
    sent.push(selection.requestId);
  }
  const first = submit(previous, () => late.promise);
  await submit(input, verified);
  late.resolve({ ok: true });
  await assert.rejects(first, /先查证/);
  release(key, previous.requestId);
  assert.deepEqual(recall(key), input);
  await assert.rejects(submit(previous, verified), /先查证/);
  release(key, input.requestId);
  assert.equal(recall(key), undefined);
  await assert.rejects(submit(previous, verified, () => false), /目标已变更/);
  await assert.rejects(submit(previous, async () => ({ ok: false, reason: '节点已解绑' })), /解绑/);
  assert.deepEqual(sent, [input.requestId]);
});
