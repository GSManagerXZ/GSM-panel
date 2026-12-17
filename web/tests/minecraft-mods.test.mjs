import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  canCancelOperation, checkedOperation, claimInstall, coreLabel, defaultModVersion, installProblem, installRejected,
  modAccessDenied, modDialogPhase, modVersionProblem, pending, recall, release, sameTarget,
  storageKey, supported, targetFolder, targetProblem, validId, validMinecraftVersion, verifyAssignedTarget,
  COMMON_MINECRAFT_VERSIONS,
} from '../src/pages/instances/detail/mods/model.ts';

const target = { nodeId: 'a', instanceId: 'one' };
const input = {
  source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file',
  requestId: '177e341e-4d87-4bad-957c-6e1100457e49',
};
const op = { ...target, ...input, operationId: input.requestId, status: 'queued' };
const pluginCores = ['paper', 'spigot', 'bukkit', 'purpur', 'folia', 'leaves', 'pufferfish'];
const modCores = ['fabric', 'forge', 'neoforge'];
const ready = { eligible: true, canInstall: true, runningState: 'exited' };

test('按实例预设匹配的十种加载器都可安装，不要求原部署记录或加载器构建', () => {
  for (const core of [...pluginCores, ...modCores]) {
    assert.equal(supported(core), true, core);
    assert.ok(coreLabel(core), core);
    assert.equal(targetFolder(core), pluginCores.includes(core) ? 'plugins' : 'mods', core);
    // 手工或独立实例：没有原部署版本和构建，只要预检通过即可进入市场选择版本。
    assert.equal(installProblem({ ...ready, core }, core), '');
    assert.equal(installProblem({ ...ready, core, minecraftVersion: '1.21.4', build: '' }, core), '');
    assert.ok(installProblem({ ...ready, core, eligible: false }, core));
    assert.equal(installProblem({ ...ready, core, canInstall: false, reason: '节点版本不兼容' }, core), '节点版本不兼容');
    assert.ok(installProblem({ ...ready, core, canInstall: false, runningState: 'running' }));
  }
  for (const core of [undefined, 'vanilla', 'bedrock', 'other', 'Paper', '']) {
    assert.equal(supported(core), false);
    assert.equal(coreLabel(core), '');
    assert.equal(targetFolder(core), '');
    assert.ok(installProblem({ ...ready, core }, core));
  }
  // 预检核心须与实例详情一致，不能凭实例名称或别处的核心放行。
  assert.ok(installProblem({ ...ready, core: 'forge' }, 'paper'));
  assert.ok(installProblem({ ...ready, core: 'purpur' }, 'paper'));
  assert.equal(coreLabel('neoforge'), 'NeoForge');
  assert.equal(coreLabel('pufferfish'), 'Pufferfish');
});

test('目标版本由选择器提供：自动回填预检的默认版本，未选择或格式非法时提示', () => {
  assert.deepEqual([...COMMON_MINECRAFT_VERSIONS].slice(0, 3), ['1.21.11', '1.21.8', '1.21.5']);
  assert.ok(COMMON_MINECRAFT_VERSIONS.includes('1.12.2'));
  for (const version of ['1.21.11', '26.1', '1.20.1-pre.1', '1.12.2']) assert.ok(validMinecraftVersion(version), version);
  for (const version of ['', '1.21 1', '1.21/1', '../1', 'x'.repeat(129), '１.２']) assert.equal(validMinecraftVersion(version), false, version);
  const deployed = { ...ready, core: 'paper', minecraftVersion: '1.21.4', build: '42' };
  const manual = { ...ready, core: 'paper', minecraftVersion: '' };
  assert.equal(defaultModVersion(deployed), '1.21.4');
  assert.equal(defaultModVersion(manual), '');
  assert.equal(defaultModVersion({ ...manual, minecraftVersion: 'bad version' }), '');
  assert.equal(modVersionProblem(''), '请先选择目标 Minecraft 版本，再搜索和安装。');
  assert.match(modVersionProblem('1.21 1'), /格式无效/);
  assert.equal(modVersionProblem('1.21.4'), '');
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

test('受配用户提交前按实例重新预检，目标、默认版本、原部署构建或停止态变化时不提交', () => {
  const deployed = { ...target, eligible: true, canInstall: true, core: 'paper', minecraftVersion: '1.21', build: '42' };
  const manual = { ...target, eligible: true, canInstall: true, core: 'purpur' };
  assert.ok(verifyAssignedTarget(deployed, { ...deployed }).ok);
  assert.ok(verifyAssignedTarget(manual, { ...manual }).ok);
  for (const [previous, changes] of [[deployed, [
    { nodeId: 'b' }, { instanceId: 'two' }, { core: 'forge' }, { minecraftVersion: '1.20' }, { build: '43' },
    { minecraftVersion: undefined }, { build: undefined }, { eligible: false }, { runningState: 'running', canInstall: false },
  ]], [manual, [
    { nodeId: 'b' }, { instanceId: 'two' }, { core: 'spigot' }, { minecraftVersion: '1.20' }, { build: '7' },
    { eligible: false }, { runningState: 'running', canInstall: false },
  ]]]) {
    for (const change of changes) {
      assert.equal(verifyAssignedTarget(previous, { ...previous, ...change }).ok, false, JSON.stringify(change));
    }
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

test('受理、请求取消和结果待查都不等于安装完成；必须核对操作、目标、文件、版本及摘要', () => {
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
  // 按预设安装时随原号保存目标版本；回执带回的版本须与提交一致。
  const withVersion = { ...input, minecraftVersion: '1.21.4' };
  const versioned = { ...op, minecraftVersion: '1.21.4' };
  assert.equal(checkedOperation(target, input.requestId, versioned, withVersion).minecraftVersion, '1.21.4');
  assert.throws(() => checkedOperation(target, input.requestId, { ...versioned, minecraftVersion: '1.20.1' }, withVersion), /不符/);
  assert.ok(checkedOperation(target, input.requestId, op, withVersion));
  assert.ok(checkedOperation(target, input.requestId, versioned, input));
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

test('市场搜索、版本查询和安装把所选 Minecraft 版本透传给后端，未选择时不发送', async t => {
  // Node 直跑请求层时为无扩展名的相对导入补齐 .ts；正式构建仍由 Vite 解析。
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('.') && !specifier.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { modApi } = await import('../src/pages/instances/detail/mods/api.ts');
  const calls = [];
  const json = body => async (url, init) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  let denied = 0;
  const api = modApi(target, () => { denied += 1; });
  const base = '/api/v1/instances/one/minecraft';
  let respond = json({ projects: [] });
  t.mock.method(globalThis, 'fetch', (url, init) => respond(url, init));

  await api.search('modrinth', 'Example', { minecraftVersion: '1.21.1' });
  await api.search('modrinth', 'Example');
  await api.search('curseforge', 'Luck', { minecraftVersion: '' });
  assert.deepEqual(calls.map(([url]) => url), [
    `${base}/mods/catalog?source=modrinth&query=Example&minecraftVersion=1.21.1`,
    `${base}/mods/catalog?source=modrinth&query=Example`,
    `${base}/mods/catalog?source=curseforge&query=Luck`,
  ]);

  respond = json({ versions: [] });
  calls.length = 0;
  await api.versions({ source: 'modrinth', projectId: 'project', title: 't', description: 'd' }, { minecraftVersion: '1.20.6' });
  await api.versions({ source: 'modrinth', projectId: 'project', title: 't', description: 'd' });
  assert.deepEqual(calls.map(([url]) => url), [
    `${base}/mods/versions?source=modrinth&projectId=project&minecraftVersion=1.20.6`,
    `${base}/mods/versions?source=modrinth&projectId=project`,
  ]);

  respond = json({ ...op, status: 'queued' });
  calls.length = 0;
  await api.install({ source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file', requestId: input.requestId, minecraftVersion: '1.21.1' });
  await api.install({ source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file', requestId: input.requestId });
  assert.deepEqual(calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]), [
    [`${base}/mods`, 'POST', { source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file', requestId: input.requestId, minecraftVersion: '1.21.1' }],
    [`${base}/mods`, 'POST', { source: 'modrinth', projectId: 'project', versionId: 'v1', fileId: 'file', requestId: input.requestId }],
  ]);

  respond = async () => new Response('{"error":"x"}', { status: 404 });
  await assert.rejects(api.maintenance());
  await assert.rejects(api.get(input.requestId));
  await assert.rejects(api.cancel(input.requestId));
  assert.equal(denied, 1, '只有预检 404 收起工作区');
});
