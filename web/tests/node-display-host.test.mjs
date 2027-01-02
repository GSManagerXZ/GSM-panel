import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNodePayload, validateNodeDraft } from '../src/pages/nodes/model.ts';

const base = {
  name: '机房 A',
  endpoint: 'https://192.0.2.10:9443',
  token: 'node-token',
  fingerprint: '',
  clearFingerprint: false,
};

test('登记节点可携带归一化后的对外显示地址；留空省略该字段', () => {
  const withHost = buildNodePayload({ ...base, displayHost: '  game.example.com  ' }, 'create');
  assert.equal(withHost.ok, true);
  assert.equal(withHost.payload.displayHost, 'game.example.com');

  const ipv6 = buildNodePayload({ ...base, displayHost: '[2001:db8::10]' }, 'create');
  assert.equal(ipv6.ok, true);
  assert.equal(ipv6.payload.displayHost, '2001:db8::10');

  const empty = buildNodePayload({ ...base, displayHost: '   ' }, 'create');
  assert.equal(empty.ok, true);
  assert.equal('displayHost' in empty.payload, false);

  const legacy = buildNodePayload(base, 'create');
  assert.equal(legacy.ok, true);
  assert.equal('displayHost' in legacy.payload, false);
});

test('编辑接入信息：未改动省略保留，改值提交新主机，清空显式提交空串', () => {
  const unchanged = buildNodePayload(
    { ...base, token: '', displayHost: 'game.example.com', originalDisplayHost: 'game.example.com' },
    'edit',
  );
  assert.equal(unchanged.ok, true);
  assert.equal('displayHost' in unchanged.payload, false);
  assert.equal('token' in unchanged.payload, false);

  const changed = buildNodePayload(
    { ...base, token: '', displayHost: '203.0.113.20', originalDisplayHost: 'game.example.com' },
    'edit',
  );
  assert.equal(changed.ok, true);
  assert.equal(changed.payload.displayHost, '203.0.113.20');

  const cleared = buildNodePayload(
    { ...base, token: '', displayHost: '', originalDisplayHost: 'game.example.com' },
    'edit',
  );
  assert.equal(cleared.ok, true);
  assert.equal(cleared.payload.displayHost, '');

  const blank = buildNodePayload(
    { ...base, token: '', displayHost: '   ', originalDisplayHost: '' },
    'edit',
  );
  assert.equal(blank.ok, true);
  assert.equal('displayHost' in blank.payload, false);
});

test('对外显示地址只接受主机名或 IP：拒绝协议、端口、路径与作用域', () => {
  for (const bad of [
    'https://game.example.com',
    'game.example.com:25565',
    'game.example.com/path',
    'fe80::1%eth0',
    'bad host',
  ]) {
    const errors = validateNodeDraft({ ...base, displayHost: bad }, 'create');
    assert.ok(errors.displayHost, `应拒绝：${bad}`);
    const built = buildNodePayload({ ...base, displayHost: bad }, 'create');
    assert.equal(built.ok, false);
    assert.ok(built.errors.displayHost);
  }
  for (const good of ['game.example.com', '203.0.113.10', '2001:db8::1', '[2001:db8::1]']) {
    assert.deepEqual(validateNodeDraft({ ...base, displayHost: good }, 'create'), {});
  }
});

test('对外显示地址已移到共享节点表单，端口池只维护范围并省略该字段', () => {
  const form = readFileSync(
    new URL('../src/pages/nodes/NodeFormDialog.tsx', import.meta.url),
    'utf8',
  );
  assert.match(form, /field="displayHost"/);
  assert.match(form, /对外显示地址（可选）/);
  assert.match(form, /normalizeDisplayHost/);
  assert.match(form, /只填主机名或 IP，不要带 http:\/\/、路径或端口/);
  assert.match(form, /用于显示实例连接地址，也用于跨节点克隆时由目标节点直连源节点/);
  assert.match(form, /留空时回退使用节点接入地址的主机；直连沿用原 Agent 管理协议与端口/);
  assert.match(form, /不改变面板接入、TLS 校验或普通文件代理/);
  assert.match(form, /disabled=\{locked\}/);

  const detail = readFileSync(
    new URL('../src/pages/nodes/NodeDetail.tsx', import.meta.url),
    'utf8',
  );
  assert.match(detail, /key: '对外显示地址'/);

  const pool = readFileSync(
    new URL('../src/pages/nodes/PortPoolSection.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(pool, /id="node-port-display-host"/);
  assert.doesNotMatch(pool, /node-port-display-host/);
  const save = pool.slice(pool.indexOf('await portPoolApi.savePool'));
  assert.match(save, /version: pool\.version/);
  assert.doesNotMatch(save.slice(0, save.indexOf('});')), /displayHost/);

  const api = readFileSync(new URL('../src/api/portPool.ts', import.meta.url), 'utf8');
  assert.match(api, /displayHost\?: string;/);
  const nodesApi = readFileSync(new URL('../src/api/nodes.ts', import.meta.url), 'utf8');
  assert.match(nodesApi, /displayHost\?: string;/);
  assert.match(nodesApi, /displayHost\?: string;[\s\S]*displayHost\?: string;/);
});
