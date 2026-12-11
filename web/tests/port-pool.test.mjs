/**
 * 节点端口池与实例端口变量的纯逻辑测试：
 * `node --test tests/port-pool.test.mjs`（Node 22+ 直接加载 TypeScript 源码）。
 * 覆盖范围校验、对外显示地址、台账状态词、变量解析、自动宿主端口、
 * 端口归属的释放/换号、连接地址拼接与提交形状。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addRangeDraft,
  draftFromPool,
  emptyPoolDraft,
  isPoolVersionConflict,
  ledgerEmptyText,
  normalizeDisplayHost,
  poolDirty,
  portStatusMeta,
  protocolNames,
  rangePortCount,
  removeRangeDraft,
  updateRangeDraft,
  validatePoolDraft,
} from '../src/pages/nodes/portPoolModel.ts';
import {
  assignmentUsage,
  autoPortHint,
  buildPortChanges,
  connectionAddress,
  connectionStateNote,
  draftForAssignment,
  draftsFromAssignments,
  parsePortVariables,
  portVariableName,
  protocolsLabel,
  submissionConfig,
  validateDockerPorts,
} from '../src/pages/instances/portModel.ts';

const dockerConfig = (ports, startCommand = '') => ({
  mode: 'docker',
  image: 'local/game',
  startCommand,
  ports,
  mounts: [{ source: '/srv/game', target: '/data' }],
});

test('端口范围：闭区间边界、起止颠倒、越界、重叠与排序提交', () => {
  const ok = validatePoolDraft({
    tcp: [
      { start: 1, end: 1 },
      { start: 65535, end: 65535 },
    ],
    udp: [],
    displayHost: '',
  });
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(ok.value?.tcp, [
    { start: 1, end: 1 },
    { start: 65535, end: 65535 },
  ]);

  const reversed = validatePoolDraft({
    tcp: [{ start: 300, end: 200 }],
    udp: [],
    displayHost: '',
  });
  assert.match(reversed.errors['tcp.0.start'], /不能大于/);
  assert.equal(reversed.value, undefined);

  const outOfRange = validatePoolDraft({
    tcp: [{ start: 0, end: 65536 }],
    udp: [{ start: 1, end: undefined }],
    displayHost: '',
  });
  assert.match(outOfRange.errors['tcp.0.start'], /1–65535/);
  assert.match(outOfRange.errors['tcp.0.end'], /1–65535/);
  assert.match(outOfRange.errors['udp.0.end'], /1–65535/);

  const overlap = validatePoolDraft({
    tcp: [
      { start: 100, end: 200 },
      { start: 200, end: 300 },
    ],
    udp: [],
    displayHost: '',
  });
  assert.match(overlap.errors['tcp.1.start'], /重叠/);

  const unordered = validatePoolDraft({
    tcp: [
      { start: 500, end: 600 },
      { start: 100, end: 200 },
    ],
    udp: [],
    displayHost: '',
  });
  assert.deepEqual(unordered.value?.tcp, [
    { start: 100, end: 200 },
    { start: 500, end: 600 },
  ]);

  assert.equal(rangePortCount([{ start: 1, end: 10 }, { start: 20, end: 20 }]), 11);
});

test('端口范围草稿：增删改不改动其它协议组', () => {
  const base = { ...emptyPoolDraft(), displayHost: ' game.example.com ' };
  const added = addRangeDraft(base, 'udp');
  assert.equal(added.udp.length, 1);
  assert.equal(added.displayHost, ' game.example.com ');
  const updated = updateRangeDraft(added, 'udp', 0, { start: 25565, end: 25570 });
  assert.deepEqual(updated.udp[0], { start: 25565, end: 25570 });
  const removed = removeRangeDraft(updated, 'udp', 0);
  assert.deepEqual(removed.udp, []);
  assert.deepEqual(base.tcp, []);
});

test('对外显示地址：只接受主机名或 IP，去掉 IPv6 方括号并拒绝端口/协议/作用域', () => {
  assert.deepEqual(normalizeDisplayHost('   '), { host: '' });
  assert.equal(normalizeDisplayHost('game.example.com').host, 'game.example.com');
  assert.equal(normalizeDisplayHost('example.com.').host, 'example.com.');
  assert.equal(normalizeDisplayHost('203.0.113.10').host, '203.0.113.10');
  assert.equal(normalizeDisplayHost('::1').host, '::1');
  assert.equal(normalizeDisplayHost('[2001:db8::1]').host, '2001:db8::1');
  for (const bad of [
    'http://game.example.com',
    'game.example.com:25565',
    'game.example.com/path',
    'fe80::1%eth0',
    'bad_host',
    '游戏.example.com',
    '[example.com]',
    '[::1',
  ]) {
    assert.ok(normalizeDisplayHost(bad).error, `应拒绝：${bad}`);
  }
});

test('端口池脏检查：与已保存范围逐项比较，空草稿不会被误认为已保存', () => {
  const pool = {
    version: 3,
    tcp: [{ start: 25565, end: 25570 }],
    udp: [{ start: 30000, end: 30010 }],
    displayHost: 'game.example.com',
  };
  assert.equal(poolDirty(draftFromPool(pool), pool), false);
  assert.equal(poolDirty(emptyPoolDraft(), pool), true);
  assert.equal(poolDirty({ ...draftFromPool(pool), displayHost: 'other.example.com' }, pool), true);
  assert.equal(
    poolDirty(
      { ...draftFromPool(pool), tcp: [...draftFromPool(pool).tcp, { start: 40000, end: 40001 }] },
      pool,
    ),
    true,
  );
});

test('台账状态词与空态：已知状态有中文名与语义色，未知原样展示', () => {
  assert.deepEqual(portStatusMeta('available'), { label: '待分配', tone: 'grey', known: true });
  assert.deepEqual(portStatusMeta('reserved'), { label: '分配中', tone: 'amber', known: true });
  assert.deepEqual(portStatusMeta('assigned'), { label: '已分配', tone: 'green', known: true });
  assert.deepEqual(portStatusMeta('needsReview'), { label: '待核查', tone: 'amber', known: true });
  assert.equal(portStatusMeta('mystery').label, 'mystery');
  assert.equal(portStatusMeta('').known, false);
  assert.equal(protocolNames(['tcp', 'udp']), 'TCP + UDP');
  assert.equal(protocolNames([]), '—');
  assert.equal(protocolNames(['sctp']), 'sctp');
  assert.match(ledgerEmptyText(undefined), /尚未配置/);
  assert.match(ledgerEmptyText({ version: 1, tcp: [{ start: 1, end: 2 }], udp: [], displayHost: '' }), /没有可显示/);
});

test('409 分类：只有端口池版本变化才强制重新读取，缩池占用冲突可改草稿后重试', () => {
  assert.equal(
    isPoolVersionConflict('节点端口池版本已变化；请刷新设置后重试'),
    true,
  );
  assert.equal(
    isPoolVersionConflict(
      '实例状态已变化或操作尚未核实，请刷新核对：端口配置或占用已变化：节点端口池版本已变化；请刷新设置后重试',
    ),
    true,
  );
  assert.equal(
    isPoolVersionConflict('端口 25565 仍有占用或待核查；请先迁移或释放相关分配，再缩小范围'),
    false,
  );
  assert.equal(isPoolVersionConflict(''), false);
  assert.equal(isPoolVersionConflict(undefined), false);
});

test('启动命令端口变量：双协议/专用、重复引用一次、无前导零、编号上限', () => {
  const command =
    '/opt/game --port {gsm_port25565} --tcp {gsm_port25565_tcp} --udp {gsm_port25565_udp} --again {gsm_port25565}';
  const variables = parsePortVariables(command);
  assert.deepEqual(
    variables.map((item) => item.raw),
    ['{gsm_port25565}', '{gsm_port25565_tcp}', '{gsm_port25565_udp}'],
  );
  assert.deepEqual(
    variables.map((item) => item.protocol),
    ['both', 'tcp', 'udp'],
  );
  assert.equal(parsePortVariables('{gsm_port01}').length, 0);
  assert.equal(parsePortVariables('{gsm_port0}').length, 0);
  assert.deepEqual(
    parsePortVariables('{gsm_port65535} {gsm_port65536}').map((item) => item.raw),
    ['{gsm_port65535}'],
  );
  assert.equal(portVariableName(25565, 'both'), '{gsm_port25565}');
  assert.equal(portVariableName(25565, 'tcp'), '{gsm_port25565_tcp}');
  assert.equal(portVariableName(25565, 'udp'), '{gsm_port25565_udp}');
});

test('Docker 自动宿主端口：变量编号取容器端口，两协议同目标才提示通用变量', () => {
  const paired = [
    { containerPort: 25565, protocol: 'tcp', autoHostPort: true },
    { containerPort: 25565, protocol: 'udp', autoHostPort: true },
  ];
  assert.deepEqual(autoPortHint(paired, 0), {
    containerPort: 25565,
    dedicated: '{gsm_port25565_tcp}',
    generic: '{gsm_port25565}',
    bothProtocols: true,
  });
  assert.equal(autoPortHint(paired, 1).dedicated, '{gsm_port25565_udp}');

  const single = [
    { containerPort: 25565, protocol: 'tcp', autoHostPort: true },
    { containerPort: 25565, protocol: 'udp' },
  ];
  assert.deepEqual(autoPortHint(single, 0), {
    containerPort: 25565,
    dedicated: '{gsm_port25565_tcp}',
    bothProtocols: false,
  });
  assert.deepEqual(autoPortHint([{ containerPort: 0, autoHostPort: true }], 0), {
    bothProtocols: false,
  });
});

test('提交形状：自动宿主端口行省略 hostPort，手动行保留数字，原生配置不变', () => {
  const config = dockerConfig(
    [
      { hostPort: 25565, containerPort: 25565, protocol: 'tcp' },
      { containerPort: 25565, protocol: 'udp', autoHostPort: true, hostPort: 25566 },
      { containerPort: 30000, hostIp: '0.0.0.0' },
    ],
    '--port {gsm_port25565}',
  );
  const submitted = submissionConfig(config);
  assert.equal('hostPort' in submitted.ports[0], true);
  assert.equal(submitted.ports[0].hostPort, 25565);
  assert.equal('hostPort' in submitted.ports[1], false);
  assert.equal(submitted.ports[1].autoHostPort, true);
  assert.equal(submitted.ports[2].hostIp, '0.0.0.0');
  assert.equal(submitted.startCommand, '--port {gsm_port25565}');
  assert.equal(submissionConfig({ mode: 'native', startCommand: '/opt/game' }).startCommand, '/opt/game');
});

test('Docker 端口行校验：容器端口必须有效，同目标同协议只能自动一次，手动端口也不越界', () => {
  assert.deepEqual(
    validateDockerPorts(
      dockerConfig([{ containerPort: 0, autoHostPort: true }]),
    ),
    { 'ports.0.containerPort': '自动分配需要 1–65535 的整数容器端口，变量编号取自它' },
  );
  const duplicate = validateDockerPorts(
    dockerConfig([
      { containerPort: 25565, protocol: 'tcp', autoHostPort: true },
      { containerPort: 25565, protocol: 'tcp', autoHostPort: true },
    ]),
  );
  assert.match(duplicate['ports.1.containerPort'], /只能启用一次/);
  assert.deepEqual(
    validateDockerPorts(dockerConfig([{ hostPort: 25565, containerPort: 25565 }])),
    {},
  );
  assert.match(
    validateDockerPorts(dockerConfig([{ hostPort: 0, containerPort: 25565 }]))['ports.0.hostPort'],
    /宿主端口/,
  );
  const manualDuplicate = validateDockerPorts(
    dockerConfig([
      { hostPort: 25565, containerPort: 25565 },
      { hostPort: 25565, containerPort: 25566 },
    ]),
  );
  assert.match(manualDuplicate['ports.1.hostPort'], /重复映射/);
});

test('端口占用判断：启动命令变量与 Docker 宿主端口都算仍在使用', () => {
  const assignment = {
    port: 25565,
    protocols: ['tcp', 'udp'],
    variables: ['{gsm_port25565}', '{gsm_port25565_tcp}'],
  };
  assert.equal(assignmentUsage(assignment, dockerConfig([], '--port {gsm_port25565}')).used, true);
  assert.match(
    assignmentUsage(assignment, dockerConfig([], '--port {gsm_port25565_tcp}')).reasons[0],
    /启动命令/,
  );
  assert.equal(assignmentUsage(assignment, dockerConfig([], '--port 25565')).used, false);
  const mapped = assignmentUsage(
    assignment,
    dockerConfig([{ hostPort: 25565, containerPort: 25565, protocol: 'tcp' }], ''),
  );
  assert.equal(mapped.used, true);
  assert.match(mapped.reasons[0], /仍使用宿主端口 25565/);
  assert.equal(assignmentUsage(assignment, undefined).used, true);
});

test('端口处置：未改动不提交，用途/释放/换号合成 portChanges，冲突给出字段错误', () => {
  const assignments = [
    { port: 25565, protocols: ['tcp', 'udp'], variables: ['{gsm_port25565}'] },
    { port: 25566, protocols: ['tcp'], variables: ['{gsm_port25566_tcp}'] },
  ];
  const config = dockerConfig([], '--port {gsm_port25565}');
  const drafts = draftsFromAssignments(assignments);
  assert.deepEqual(buildPortChanges(assignments, drafts, config), { ok: true, changes: [] });

  const purpose = { ...drafts, 25566: { ...draftForAssignment(assignments[1]), purpose: '语音端口' } };
  assert.deepEqual(buildPortChanges(assignments, purpose, config), {
    ok: true,
    changes: [{ port: 25566, purpose: '语音端口' }],
  });

  const blocked = buildPortChanges(
    assignments,
    { ...drafts, 25565: { ...draftForAssignment(assignments[0]), released: true } },
    config,
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors['port.25565'], /仍被当前配置使用/);

  const released = buildPortChanges(
    assignments,
    { ...drafts, 25565: { ...draftForAssignment(assignments[0]), released: true } },
    dockerConfig([], '--port 9000'),
  );
  assert.deepEqual(released, { ok: true, changes: [{ port: 25565, release: true }] });

  const swap = buildPortChanges(
    assignments,
    { ...drafts, 25566: { ...draftForAssignment(assignments[1]), replacement: 30000 } },
    config,
  );
  assert.deepEqual(swap, {
    ok: true,
    changes: [{ port: 25566, replacementPort: 30000 }],
  });

  for (const [replacement, pattern] of [
    [25566, /与当前不同/],
    [0, /1–65535/],
    [70000, /1–65535/],
    [25565, /已归属此实例/],
  ]) {
    const invalid = buildPortChanges(
      assignments,
      { ...drafts, 25566: { ...draftForAssignment(assignments[1]), replacement } },
      config,
    );
    assert.equal(invalid.ok, false, `应拒绝换号 ${replacement}`);
    assert.match(invalid.errors['port.25566'], pattern);
  }

  const both = buildPortChanges(
    assignments,
    {
      ...drafts,
      25566: {
        ...draftForAssignment(assignments[1]),
        released: true,
        replacement: 30000,
      },
    },
    config,
  );
  assert.equal(both.ok, false);
  assert.match(both.errors['port.25566'], /不能同时释放和换号/);

  const duplicated = buildPortChanges(assignments, {
    ...drafts,
    25565: { ...draftForAssignment(assignments[0]), replacement: 30000 },
    25566: { ...draftForAssignment(assignments[1]), replacement: 30000 },
  }, config);
  assert.equal(duplicated.ok, false);
  assert.match(duplicated.errors['port.25566'], /已在另一次换号中使用/);

  const longPurpose = buildPortChanges(
    assignments,
    { ...drafts, 25566: { ...draftForAssignment(assignments[1]), purpose: '端'.repeat(121) } },
    config,
  );
  assert.equal(longPurpose.ok, false);
  assert.match(longPurpose.errors['port.25566'], /最多 120/);
});

test('连接地址：节点主机、IPv6 方括号规范化、回环改用面板主机与缺少主机', () => {
  assert.equal(
    connectionAddress({ port: 25565, protocols: ['tcp'], host: '203.0.113.10' }, 'panel.local')
      .address,
    '203.0.113.10:25565',
  );
  assert.equal(
    connectionAddress({ port: 25565, protocols: ['tcp'], host: '2001:db8::1' }, 'panel.local')
      .address,
    '[2001:db8::1]:25565',
  );
  assert.equal(
    connectionAddress({ port: 25565, protocols: ['tcp'], host: '[2001:db8::1]' }, 'panel.local')
      .address,
    '[2001:db8::1]:25565',
  );
  assert.equal(
    connectionAddress({ port: 25565, protocols: ['tcp'], host: '[[::1]]' }, 'panel.local').address,
    '[::1]:25565',
  );
  assert.equal(
    connectionAddress({ port: 25565, protocols: ['tcp'], panelHost: true, host: 'ignored' }, '::1')
      .address,
    '[::1]:25565',
  );
  assert.deepEqual(connectionAddress({ port: 25565, protocols: ['tcp'] }, 'panel.local'), {
    address: '',
    host: '',
    port: 25565,
    missingHost: true,
  });
  assert.equal(protocolsLabel(['tcp', 'udp']), 'TCP + UDP');
  assert.equal(protocolsLabel([]), '—');
});

test('连接地址说明：只有明确 stopped/exited 说未运行，未知与异常一律未核实', () => {
  assert.equal(connectionStateNote('stopped').kind, 'stopped');
  assert.match(connectionStateNote('stopped').text, /实例未运行/);
  assert.equal(connectionStateNote('exited').kind, 'stopped');
  assert.match(connectionStateNote('exited').text, /实例未运行/);

  for (const state of ['running', 'starting', 'stopping']) {
    const note = connectionStateNote(state);
    assert.equal(note.kind, 'running', state);
    assert.match(note.text, /只保存而未重启的端口改动也可能尚未在当前运行代次生效/);
  }

  for (const state of ['unknown', 'error', 'failed', 'expired', '', 'future-state']) {
    const note = connectionStateNote(state);
    assert.equal(note.kind, 'unverified', state);
    assert.match(note.text, /当前运行状态未核实/, state);
    assert.doesNotMatch(note.text, /实例未运行/, state);
  }
});
