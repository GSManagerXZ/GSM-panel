/**
 * 内网穿透前端逻辑测试：npm run test:tunnels
 * 覆盖端口/主机/表单校验、客户端动作门槛、行编辑器跟随逻辑、操作回执、原编号跟踪存取与路由接线。
 * 只测纯函数与源码约定；不启动浏览器、不请求后端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CLIENT_PROGRAM_UNAVAILABLE_GUIDE,
  MAX_TRACKED_OPS,
  TARGET_CA_MAX_BYTES,
  TARGET_NAME_MAX_BYTES,
  TARGET_TOKEN_MAX_BYTES,
  TRACKED_OPS_KEY,
  addPortRow,
  allowedProtocols,
  buildClientActionPayload,
  buildCreatePayload,
  buildSaveTargetPayload,
  buildVerifyTargetPayload,
  changeRowProtocol,
  clientActionBlocker,
  clientActionLabel,
  clientActiveTunnels,
  clientCandidateText,
  clientProgramUnavailable,
  clientTag,
  createFingerprint,
  emptyTargetDraft,
  formatByteCount,
  initialRows,
  isActiveOperationPhase,
  isTerminalOperationPhase,
  isValidHost,
  joinHostPort,
  newRequestId,
  operationItemText,
  operationPhaseMeta,
  operationProgressText,
  operationSummary,
  parseByteCount,
  parsePortText,
  parseTrackedOps,
  protocolChoices,
  protocolLabel,
  providerLabel,
  readTrackedOps,
  removePortRow,
  removeTrackedOp,
  restorePublicFollow,
  rowFieldIds,
  rowsToCreateRows,
  setRowLocalPort,
  setRowPublicPort,
  suggestedPortsFor,
  targetDraftFingerprint,
  targetEditBinding,
  targetEditDraft,
  targetReadyForVerify,
  targetSaveFailure,
  targetSaveFailureText,
  targetStateMeta,
  targetVerifiedAddress,
  tlsModeLabel,
  tlsModeWarning,
  tunnelEndpoint,
  tunnelEndpointHint,
  tunnelExpectationNote,
  tunnelLocalText,
  tunnelsOnNode,
  tunnelStateMeta,
  trackedOpsFor,
  upsertTrackedOp,
  validateRows,
  validateTargetDraft,
  verifiedPortsFor,
} from '../src/pages/tunnels/model.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (relative) => readFileSync(join(ROOT, 'src', relative), 'utf8');

const PORTS = [
  { protocol: 'tcp', localPort: 25565, purpose: 'Minecraft Java', verified: true },
  { protocol: 'udp', localPort: 19132, purpose: 'Minecraft Bedrock', verified: true },
  { protocol: 'tcp', localPort: 8080, purpose: '面板，不用于发布', verified: false },
  { protocol: 'tcp', localPort: 25566, verified: true },
];

const FRP = { providerId: 'frp', protocols: ['tcp', 'udp'], requiresClient: true, requiresTarget: true, platforms: ['windows', 'linux'] };

function adminOpts(overrides = {}) {
  return { provider: FRP, ports: PORTS, canUseCustomPort: true, ...overrides };
}

function userOpts(overrides = {}) {
  return { provider: FRP, ports: PORTS, canUseCustomPort: false, ...overrides };
}

const CLIENT = {
  providerId: 'frp',
  installed: true,
  available: true,
  version: 'v0.61.0',
  sha256: 'a'.repeat(64),
  cleanupPending: false,
  release: null,
  lastCheck: {
    candidateId: 'cand-1',
    checkedAt: '2026-12-23T08:00:00Z',
    currentVersion: 'v0.61.0',
    updateAvailable: true,
    release: {
      tag: 'v0.62.0',
      version: '0.62.0',
      releaseId: 'rel-1',
      assetId: 'asset-1',
      asset: 'frp_0.62.0_windows_amd64.zip',
      archiveSha256: 'b'.repeat(64),
      size: 123,
    },
  },
};

function memoryStore(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = value;
    },
  };
}

test('端口解析严格限制 1–65535 且不接受前导零、小数或空白', () => {
  assert.equal(parsePortText('1'), 1);
  assert.equal(parsePortText('65535'), 65535);
  assert.equal(parsePortText(' 25565 '), 25565);
  for (const bad of ['0', '65536', '080', '1.5', '-1', '+1', '80a', '', ' ', '1 2', '999999']) {
    assert.equal(parsePortText(bad), null, bad);
  }
});

test('隧道状态只翻译已知值，未知值原样显示为灰色', () => {
  assert.deepEqual(tunnelStateMeta('online'), { label: '在线', tone: 'green', known: true });
  assert.deepEqual(tunnelStateMeta('pending'), { label: '等待核对', tone: 'blue', known: true });
  assert.deepEqual(tunnelStateMeta('disabled'), { label: '已停用', tone: 'grey', known: true });
  assert.deepEqual(tunnelStateMeta('offline'), { label: '离线', tone: 'amber', known: true });
  assert.deepEqual(tunnelStateMeta('error'), { label: '异常', tone: 'red', known: true });
  assert.deepEqual(tunnelStateMeta('unknown'), { label: '未知', tone: 'grey', known: true });
  assert.deepEqual(tunnelStateMeta('paused-by-future'), { label: 'paused-by-future', tone: 'grey', known: false });
  assert.equal(tunnelStateMeta(undefined).label, '状态未返回');
  assert.equal(targetStateMeta('online').label, '验证通过');
  assert.equal(targetStateMeta('error').label, '验证失败');
  assert.equal(targetStateMeta('future').tone, 'grey');
});

test('只有 online 且返回 endpoint 才展示公网地址，否则给出原因', () => {
  const base = {
    id: 't1',
    instanceId: 'i1',
    instanceName: '生存服',
    nodeId: 'n1',
    providerId: 'frp',
    targetId: 'edge',
    targetName: '华东',
    protocol: 'tcp',
    localAddress: '127.0.0.1',
    localPort: 25565,
    publicPort: 31000,
    enabled: true,
    state: 'online',
    endpoint: 'edge.example.org:31000',
  };
  assert.equal(tunnelEndpoint(base), 'edge.example.org:31000');
  assert.equal(tunnelEndpoint({ ...base, state: 'pending' }), '');
  assert.equal(tunnelEndpoint({ ...base, state: 'disabled', enabled: false }), '');
  assert.equal(tunnelEndpoint({ ...base, state: 'error' }), '');
  assert.equal(tunnelEndpoint({ ...base, state: 'offline' }), '');
  assert.equal(tunnelEndpoint({ ...base, state: 'online', endpoint: '   ' }), '');
  assert.match(tunnelEndpointHint({ ...base, state: 'disabled', enabled: false }), /已关闭/);
  assert.match(tunnelEndpointHint({ ...base, state: 'online', endpoint: '' }), /未返回公网地址/);
  assert.match(tunnelEndpointHint({ ...base, state: 'pending' }), /online/);
  assert.equal(tunnelEndpointHint(base), '');
  assert.equal(tunnelExpectationNote({ ...base, state: 'offline' }), '期望开启');
  assert.equal(tunnelExpectationNote({ ...base, state: 'online', enabled: false }), '期望关闭');
  assert.equal(tunnelExpectationNote(base), '');
});

test('本机目标与地址拼接正确处理 IPv6 和空主机', () => {
  assert.equal(joinHostPort('127.0.0.1', 25565), '127.0.0.1:25565');
  assert.equal(joinHostPort('fd00::1', 25565), '[fd00::1]:25565');
  assert.equal(joinHostPort('[fd00::1]', 80), '[fd00::1]:80');
  assert.equal(joinHostPort('', 80), ':80');
  assert.equal(tunnelLocalText({ localAddress: '172.17.0.2', localPort: 25565 }), '172.17.0.2:25565');
});

test('操作阶段映射与轮询停止口径', () => {
  assert.equal(operationPhaseMeta('pending').label, '已受理，等待执行');
  assert.equal(operationPhaseMeta('running').label, '执行中');
  assert.equal(operationPhaseMeta('succeeded').label, '已完成');
  assert.equal(operationPhaseMeta('failed').label, '执行失败');
  assert.equal(operationPhaseMeta('partial').label, '部分成功');
  assert.equal(operationPhaseMeta('needsReview').label, '结果待核对');
  assert.equal(operationPhaseMeta('cancelled').label, '已取消');
  assert.equal(operationPhaseMeta('odd-future').tone, 'grey');
  assert.equal(isActiveOperationPhase('pending'), true);
  assert.equal(isActiveOperationPhase('running'), true);
  for (const phase of ['succeeded', 'failed', 'partial', 'cancelled', 'needsReview', 'odd-future', '']) {
    assert.equal(isActiveOperationPhase(phase), false, phase);
  }
  for (const phase of ['succeeded', 'failed', 'partial', 'cancelled', 'needsReview']) {
    assert.equal(isTerminalOperationPhase(phase), true, phase);
  }
  assert.equal(isTerminalOperationPhase('running'), false);
  assert.equal(isTerminalOperationPhase('odd-future'), false);
});

test('回执摘要保留原操作编号与逐项错误', () => {
  const op = {
    id: 'op-1',
    phase: 'partial',
    error: '部分失败',
    items: [
      { tunnelId: 't1', phase: 'succeeded' },
      { taskId: 'task-9', phase: 'failed', error: '端口已被占用' },
    ],
  };
  assert.equal(operationSummary(op), '部分成功：部分失败');
  assert.equal(operationItemText(op.items[0], 0), '第 1 项：已完成 · 隧道 t1');
  assert.equal(operationItemText(op.items[1], 1), '第 2 项：执行失败 · 任务 task-9 · 原因：端口已被占用');
  assert.equal(operationSummary({ id: 'op-2', phase: 'needsReview', items: [] }), '结果待核对');
});

test('进度样本按实际字节显示，未知总量不伪造百分比', () => {
  assert.equal(parseByteCount('1024'), 1024n);
  assert.equal(parseByteCount('12.5'), null);
  assert.equal(parseByteCount(''), null);
  assert.equal(formatByteCount(512n), '512 B');
  assert.equal(formatByteCount(1024n), '1.0 KiB');
  assert.equal(formatByteCount(1536n), '1.5 KiB');
  assert.equal(formatByteCount(1048576n), '1.0 MiB');
  const withTotal = operationProgressText({
    phase: 'downloading',
    bytesTransferred: '512',
    totalBytes: '1024',
    bytesPerSecond: '2048',
  });
  assert.equal(withTotal, '下载中 · 已传输 512 B / 1.0 KiB（50.0%） · 2.0 KiB/s');
  const unknownTotal = operationProgressText({ phase: 'downloading', bytesTransferred: '4096' });
  assert.match(unknownTotal, /已传输 4\.0 KiB（总量未知）/);
  assert.doesNotMatch(unknownTotal, /%/);
  const badTotal = operationProgressText({ phase: 'verifying', bytesTransferred: '10', totalBytes: '0' });
  assert.doesNotMatch(badTotal, /%/);
  assert.equal(operationProgressText({ phase: 'extracting', bytesTransferred: '10', totalBytes: '5' }), '解压中 · 已传输 10 B / 5 B（100.0%）');
  assert.equal(operationProgressText({ phase: 'custom-phase', bytesTransferred: '' }), 'custom-phase');
});

test('主机校验覆盖域名、IPv4、IPv6 与常见错误输入', () => {
  for (const good of ['edge.example.org', '127.0.0.1', '255.255.255.255', '::1', 'fd00::1', '2001:db8::8a2e:370:7334', 'my_host', 'example.org.']) {
    assert.equal(isValidHost(good), true, good);
  }
  for (const bad of ['', ' edge.example.org', 'https://edge.example.org', 'edge.example.org:7000', 'edge.example.org/path', 'bad host', '-bad.example', 'bad-.example', '256.1.1.1', '1.2.3', 'a'.repeat(64) + '.org', '::1::2']) {
    assert.equal(isValidHost(bad), false, bad);
  }
});

test('Frps 表单校验与保存请求体形状', () => {
  const empty = validateTargetDraft(emptyTargetDraft());
  assert.ok(empty.name);
  assert.ok(empty.serverAddress);
  assert.equal(empty.serverPort, undefined);
  assert.equal(empty.token, undefined);

  const valid = { ...emptyTargetDraft(), name: ' 华东入口 ', serverAddress: 'edge.example.org', serverPort: '7000' };
  assert.deepEqual(validateTargetDraft(valid), {});

  assert.ok(validateTargetDraft({ ...valid, serverPort: '70000' }).serverPort);
  assert.ok(validateTargetDraft({ ...valid, serverAddress: 'edge.example.org:7000' }).serverAddress);
  assert.ok(validateTargetDraft({ ...valid, serverName: 'bad name' }).serverName);
  assert.ok(validateTargetDraft({ ...valid, token: ' secret' }).token);
  assert.ok(validateTargetDraft({ ...valid, tlsMode: 'customCa' }).caPem);
  assert.ok(validateTargetDraft({ ...valid, tlsMode: 'customCa', caPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END CERTIFICATE-----' }).caPem);
  assert.deepEqual(
    validateTargetDraft({
      ...valid,
      tlsMode: 'customCa',
      caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    }),
    {},
  );
  assert.ok(validateTargetDraft({ ...valid, tlsMode: 'encryptionOnly', caPem: 'x' }).caPem);
  assert.equal(validateTargetDraft({ ...valid, tlsMode: 'encryptionOnly' }).caPem, undefined);

  const payload = buildSaveTargetPayload(
    'frp',
    { ...valid, token: 'tok-123', tlsMode: 'system', serverName: ' edge.example.org ' },
    'req-1',
  );
  assert.deepEqual(payload, {
    requestId: 'req-1',
    providerId: 'frp',
    name: '华东入口',
    serverAddress: 'edge.example.org',
    serverPort: 7000,
    tlsMode: 'system',
    serverName: 'edge.example.org',
    token: 'tok-123',
  });
  const withCa = buildSaveTargetPayload(
    'frp',
    { ...valid, tlsMode: 'customCa', caPem: '  -----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----  ' },
    'req-2',
    { targetId: 'edge', expectedRevision: 'rev-1' },
  );
  assert.equal(withCa.targetId, 'edge');
  assert.equal(withCa.expectedRevision, 'rev-1');
  assert.match(withCa.caPem, /^-----BEGIN CERTIFICATE-----/);
  assert.equal(withCa.token, undefined);
  assert.equal(withCa.serverName, undefined);

  const noToken = buildSaveTargetPayload('frp', valid, 'req-3');
  assert.equal('token' in noToken, false);
  assert.equal('caPem' in noToken, false);
  assert.notEqual(
    targetDraftFingerprint('frp', valid, undefined),
    targetDraftFingerprint('frp', { ...valid, token: 'x' }, undefined),
  );
  assert.deepEqual(buildVerifyTargetPayload('frp', 'rev-1', 'req-9'), {
    requestId: 'req-9',
    providerId: 'frp',
    targetRevision: 'rev-1',
  });
  assert.equal(targetReadyForVerify({ revision: 'rev-1' }), true);
  assert.equal(targetReadyForVerify({ revision: '  ' }), false);
  assert.equal(targetReadyForVerify(undefined), false);
});

const EDIT_TARGET = {
  providerId: 'frp',
  targetId: 'edge-1',
  name: '华东入口',
  serverAddress: '203.0.***.***',
  verifiedServerAddress: 'edge.example.org',
  serverPort: 7443,
  tlsMode: 'customCa',
  revision: 'rev-7',
  state: 'online',
};

test('编辑预填：仅使用核实的公开主机，凭据与证书名称不回显', () => {
  const draft = targetEditDraft(EDIT_TARGET);
  assert.equal(draft.name, '华东入口');
  assert.equal(draft.serverAddress, 'edge.example.org');
  assert.equal(draft.serverPort, '7443');
  assert.equal(draft.tlsMode, 'customCa');
  assert.equal(draft.serverName, '');
  assert.equal(draft.caPem, '');
  assert.equal(draft.token, '');
  assert.equal(draft.clearToken, false);

  for (const tlsMode of ['system', 'customCa', 'encryptionOnly']) {
    assert.equal(targetEditDraft({ ...EDIT_TARGET, tlsMode }).tlsMode, tlsMode);
  }
  assert.equal(targetEditDraft({ ...EDIT_TARGET, serverPort: 0 }).serverPort, '');
  assert.equal(targetEditDraft({ ...EDIT_TARGET, verifiedServerAddress: '  edge.example.org  ' }).serverAddress, 'edge.example.org');

  // 脱敏、带端口/协议或空白的值不能填入编辑地址
  for (const bad of ['4***', '4***.***.***', '203.0.***.***', 'edge.***', 'edge.example.org:7000', 'https://edge.example.org', 'bad host', '']) {
    const target = { ...EDIT_TARGET, verifiedServerAddress: bad };
    assert.equal(targetVerifiedAddress(target), '', bad);
    assert.equal(targetEditDraft(target).serverAddress, '', bad);
  }
  // 缺少核实字段时留空；即使 serverAddress 恰好形似主机也不拿展示字段当输入
  assert.equal(
    targetEditDraft({ ...EDIT_TARGET, verifiedServerAddress: undefined, serverAddress: '203.0.113.7' }).serverAddress,
    '',
  );
  assert.equal(targetEditDraft({ ...EDIT_TARGET, verifiedServerAddress: undefined, serverAddress: '4***' }).serverAddress, '');
});

test('编辑绑定：保留原节点/配置编号/修订，双节点与刷新后的新修订不串写', () => {
  const bindingA = targetEditBinding('node-a', EDIT_TARGET);
  const bindingB = targetEditBinding('node-b', { ...EDIT_TARGET, revision: 'rev-9' });
  assert.deepEqual(bindingA, {
    nodeId: 'node-a',
    targetId: 'edge-1',
    expectedRevision: 'rev-7',
    name: '华东入口',
  });
  assert.equal(bindingB.nodeId, 'node-b');
  assert.equal(bindingB.expectedRevision, 'rev-9');
  assert.equal(targetEditBinding('', EDIT_TARGET), null);
  assert.equal(targetEditBinding('node-a', { ...EDIT_TARGET, revision: '  ' }), null);
  assert.equal(targetEditBinding('node-a', { ...EDIT_TARGET, targetId: '' }), null);
  assert.equal(targetEditBinding('node-a', undefined), null);

  const draft = targetEditDraft(EDIT_TARGET);
  const payload = buildSaveTargetPayload('frp', { ...draft, token: 'new-secret', caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----' }, 'req-1', bindingA);
  assert.equal(payload.targetId, 'edge-1');
  assert.equal(payload.expectedRevision, 'rev-7');
  assert.equal('nodeId' in payload, false);

  // 选项刷新后原配置的修订/地址变化，不改变当前表单打开时的绑定
  const refreshed = { ...EDIT_TARGET, revision: 'rev-8', name: '新名称', verifiedServerAddress: 'new.example.org' };
  const stalePayload = buildSaveTargetPayload('frp', { ...draft, token: 'new-secret', caPem: payload.caPem }, 'req-1', bindingA);
  assert.equal(stalePayload.expectedRevision, 'rev-7');
  assert.equal(stalePayload.targetId, 'edge-1');
  assert.equal(targetDraftFingerprint('frp', draft, bindingA) === targetDraftFingerprint('frp', draft, targetEditBinding('node-a', refreshed)), false);
  assert.notEqual(
    targetDraftFingerprint('frp', draft, bindingA),
    targetDraftFingerprint('frp', draft, targetEditBinding('node-b', EDIT_TARGET)),
  );
  assert.notEqual(
    targetDraftFingerprint('frp', draft, bindingA),
    targetDraftFingerprint('frp', draft, targetEditBinding('node-a', { ...EDIT_TARGET, targetId: 'edge-2' })),
  );
});

test('编辑凭据防误清：空令牌须显式选择不使用，CA 必填，证书名称可选重填', () => {
  const editDraft = targetEditDraft(EDIT_TARGET);
  const untouched = validateTargetDraft(editDraft, { editing: true });
  assert.ok(untouched.token, '空令牌未明确选择不使用时应阻断');
  assert.ok(untouched.caPem, '自定义 CA 原证书不回显，须重新填写');
  assert.equal(untouched.serverName, undefined, '证书名称可选');
  assert.equal(untouched.serverAddress, undefined, '核实地址已预填');

  const cleared = validateTargetDraft({ ...editDraft, clearToken: true }, { editing: true });
  assert.equal(cleared.token, undefined);
  assert.ok(cleared.caPem);
  const withToken = { ...editDraft, token: 'new-secret' };
  assert.equal(validateTargetDraft(withToken, { editing: true }).token, undefined);
  assert.equal(
    validateTargetDraft({ ...withToken, clearToken: true }, { editing: true }).token !== undefined,
    true,
    '填写令牌与选择不使用令牌不能同时成立',
  );

  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  const complete = { ...editDraft, token: 'new-secret', caPem: pem, serverName: '' };
  assert.deepEqual(validateTargetDraft(complete, { editing: true }), {});
  // 证书名称留空时按新地址校验：提交体不携带旧名称
  const filledPayload = buildSaveTargetPayload('frp', complete, 'req-full', targetEditBinding('node-a', EDIT_TARGET));
  assert.equal(filledPayload.token, 'new-secret');
  assert.equal(filledPayload.caPem.includes('BEGIN CERTIFICATE'), true);
  assert.equal('serverName' in filledPayload, false);

  // 显式不使用令牌：全量保存不携带 token（由节点清除原令牌），仍保留原编号与修订
  const clearedPayload = buildSaveTargetPayload(
    'frp',
    { ...editDraft, clearToken: true, caPem: pem },
    'req-clear',
    targetEditBinding('node-a', EDIT_TARGET),
  );
  assert.equal('token' in clearedPayload, false);
  assert.equal(clearedPayload.targetId, 'edge-1');
  assert.equal(clearedPayload.expectedRevision, 'rev-7');
  assert.equal(clearedPayload.caPem.includes('BEGIN CERTIFICATE'), true);

  // 新建流程保持原口径：令牌留空可不使用，无 targetId/expectedRevision
  const newDraft = { ...emptyTargetDraft(), name: '入口', serverAddress: 'edge.example.org', serverPort: '7000' };
  assert.deepEqual(validateTargetDraft(newDraft), {});
  const newPayload = buildSaveTargetPayload('frp', newDraft, 'req-new');
  assert.equal('token' in newPayload, false);
  assert.equal('targetId' in newPayload, false);
  assert.equal('expectedRevision' in newPayload, false);

  // 同一有效载荷临时改字段再改回，指纹一致可沿用原请求号；不同有效载荷指纹不同
  const binding = targetEditBinding('node-a', EDIT_TARGET);
  const fingerprint = targetDraftFingerprint('frp', complete, binding);
  assert.equal(targetDraftFingerprint('frp', { ...complete }, binding), fingerprint);
  assert.notEqual(targetDraftFingerprint('frp', { ...complete, name: '临时改名' }, binding), fingerprint);
  assert.notEqual(targetDraftFingerprint('frp', { ...complete, token: 'another' }, binding), fingerprint);
  assert.notEqual(targetDraftFingerprint('frp', { ...complete, clearToken: true }, binding), fingerprint);
  assert.equal(
    targetDraftFingerprint('frp', { ...editDraft, token: '' }, binding),
    targetDraftFingerprint('frp', { ...editDraft, token: '', clearToken: true }, binding),
  );
});

test('服务端配置长度与后端一致：名称 240 字节、令牌 4096 字节、CA PEM 64 KiB', () => {
  assert.equal(TARGET_NAME_MAX_BYTES, 240);
  assert.equal(TARGET_TOKEN_MAX_BYTES, 4096);
  assert.equal(TARGET_CA_MAX_BYTES, 65536);
  const base = { ...emptyTargetDraft(), name: '入口', serverAddress: 'edge.example.org', serverPort: '7000' };
  assert.equal(validateTargetDraft({ ...base, name: 'a'.repeat(240) }).name, undefined);
  assert.ok(validateTargetDraft({ ...base, name: 'a'.repeat(241) }).name);
  assert.equal(validateTargetDraft({ ...base, name: '中'.repeat(80) }).name, undefined);
  assert.ok(validateTargetDraft({ ...base, name: '中'.repeat(81) }).name);
  assert.equal(validateTargetDraft({ ...base, token: 'a'.repeat(4096) }).token, undefined);
  assert.ok(validateTargetDraft({ ...base, token: 'a'.repeat(4097) }).token);
  assert.ok(validateTargetDraft({ ...base, token: 'a\u0007b' }).token);

  const head = '-----BEGIN CERTIFICATE-----\n';
  const tail = '\n-----END CERTIFICATE-----';
  const pemOfBytes = (bytes) => {
    const overhead = Buffer.byteLength(head) + Buffer.byteLength(tail);
    return head + 'A'.repeat(bytes - overhead) + tail;
  };
  assert.equal(validateTargetDraft({ ...base, tlsMode: 'customCa', caPem: pemOfBytes(65536) }).caPem, undefined);
  assert.match(validateTargetDraft({ ...base, tlsMode: 'customCa', caPem: pemOfBytes(65537) }).caPem, /64 KiB/);
});

test('保存失败分类：409 冲突、其他 4xx 明确拒绝、503/网络结果未确认，均给出下一步', () => {
  assert.equal(targetSaveFailure(409), 'conflict');
  for (const status of [400, 401, 403, 404, 422]) {
    assert.equal(targetSaveFailure(status), 'rejected', String(status));
  }
  for (const status of [500, 502, 503, 0, undefined]) {
    assert.equal(targetSaveFailure(status), 'uncertain', String(status));
  }

  const conflict = targetSaveFailureText('conflict', '节点拒绝保存', true);
  assert.match(conflict, /含已关闭的隧道/);
  assert.match(conflict, /撤销相关隧道绑定/);
  assert.match(conflict, /另建一条 Frps 配置/);
  assert.match(conflict, /取消本次编辑并重新打开最新配置/);
  assert.match(conflict, /仍保留原配置编号与修订/);
  assert.doesNotMatch(targetSaveFailureText('conflict', '节点拒绝保存', false), /取消本次编辑/);

  const uncertain = targetSaveFailureText('uncertain', '网络超时', true);
  assert.match(uncertain, /结果未确认/);
  assert.match(uncertain, /核对本次修改是否已保存/);
  assert.match(uncertain, /沿用原请求编号/);
  assert.match(targetSaveFailureText('uncertain', '网络超时', false), /核对是否已新增该配置/);
  const rejected = targetSaveFailureText('rejected', '参数无效', true);
  assert.match(rejected, /未被接受/);
  assert.doesNotMatch(rejected, /结果未确认/);
});

test('编辑接线：同表单复用、节点切换卸载、409 不改旧修订、凭据显式选择与原号保留', () => {
  const targetPanel = readSource('pages/tunnels/TargetPanel.tsx');
  const page = readSource('pages/tunnels/TunnelsPage.tsx');
  const operations = readSource('pages/tunnels/useTunnelOperations.ts');

  // 同一张表单：编辑态只在打开编辑与重置时变化，选项刷新不会悄悄替换当前修订
  assert.match(targetPanel, /const \[editing, setEditing\] = useState<TargetEditBinding \| null>\(null\)/);
  assert.equal((targetPanel.match(/setEditing\(/g) ?? []).length, 2, '仅打开编辑与重置表单可修改编辑绑定');
  assert.match(targetPanel, /const binding = targetEditBinding\(nodeId, target\)/);
  assert.match(targetPanel, /setEditing\(binding\)/);
  assert.match(targetPanel, /setDraft\(targetEditDraft\(target\)\)/);
  assert.match(targetPanel, /onSave: \(draft: TargetFormDraft, requestId: string, existing\?: TargetEditBinding\) => Promise<void>;/);
  assert.match(targetPanel, /await onSave\(draft, requestId, editing \?\? undefined\);/);
  assert.match(targetPanel, /validateTargetDraft\(draft, \{ editing: editing !== null \}\)/);
  assert.match(targetPanel, /targetDraftFingerprint\(providerId, draft, editing \?\? undefined\)/);
  assert.match(targetPanel, /onClick=\{\(\) => startEdit\(target\)\}/);
  assert.match(targetPanel, /aria-expanded=\{editingThis\}/);
  assert.match(targetPanel, /disabled=\{busy \|\| blocked \|\| !editable \|\| showForm\}/);
  assert.match(targetPanel, /const showForm = !blocked && \(openFormInitially \|\| formOpen \|\| editing !== null\)/);
  assert.match(targetPanel, /editing === null \? '添加 Frps 服务端' : `编辑 Frps 服务端「\$\{editing\.name\}」`/);
  assert.match(targetPanel, /配置编号 \{editing\.targetId\}/);
  assert.match(targetPanel, /editing === null \? '保存并验证' : '保存修改并验证'/);

  // 临时改字段不清掉最后一次未确认尝试；仅取消/切换编辑对象与明确拒绝时重置
  const patchFieldBlock = targetPanel.slice(targetPanel.indexOf('const patchField'), targetPanel.indexOf('const patchClearToken'));
  const patchClearTokenBlock = targetPanel.slice(targetPanel.indexOf('const patchClearToken'), targetPanel.indexOf('const startEdit'));
  assert.equal(patchFieldBlock.includes('attemptRef.current = null'), false);
  assert.equal(patchClearTokenBlock.includes('attemptRef.current = null'), false);
  assert.equal((targetPanel.match(/attemptRef\.current = null/g) ?? []).length, 3);
  assert.match(targetPanel, /const kind = targetSaveFailure\(error instanceof ApiError \? error\.status : undefined\);/);
  assert.match(targetPanel, /if \(kind !== 'uncertain'\) \{\s*attemptRef\.current = null;\s*\}/);
  assert.match(targetPanel, /setFormError\(targetSaveFailureText\(kind, messageOf\(error\), editing !== null\)\);/);

  // 凭据：不回显、显式不使用令牌、自定义 CA 与证书名称需重填
  assert.match(targetPanel, /import \{ Button, Checkbox, Input, Select, Tag, TextArea \} from '@douyinfe\/semi-ui';/);
  assert.match(targetPanel, /checked=\{draft\.clearToken\}/);
  assert.match(targetPanel, /onChange=\{\(event\) => patchClearToken\(event\.target\.checked === true\)\}/);
  assert.match(targetPanel, /不使用令牌（清除已保存的令牌）/);
  assert.match(targetPanel, /disabled=\{saving \|\| \(editing !== null && draft\.clearToken\)\}/);
  assert.match(targetPanel, /该配置按本次内容整体替换/);
  assert.match(targetPanel, /不会回显/);
  assert.match(targetPanel, /自定义 CA 必须重新填写公共证书/);
  assert.match(targetPanel, /证书名称留空时按本次填写的服务端地址校验/);
  assert.match(targetPanel, /原 CA 不会回显，请重新填写公共证书/);
  assert.match(targetPanel, /上限 64 KiB/);

  // 两个挂载点都按节点 key 重挂；节点切换销毁旧编辑，父页面只接收显式绑定的原编号与修订
  assert.equal((page.match(/<TargetPanel\s+key=\{optionsNodeId\}/g) ?? []).length, 2);
  assert.match(page, /const handleSaveTarget = async \(\s*draft: TargetFormDraft,\s*requestId: string,\s*existing\?: TargetEditBinding,\s*\) => \{/);
  assert.match(page, /if \(existing !== undefined && existing\.nodeId !== nodeId\) \{/);
  assert.match(page, /buildSaveTargetPayload\('frp', draft, requestId, existing\)/);
  assert.match(page, /buildVerifyTargetPayload\(saved\.providerId \|\| 'frp', saved\.revision, verifyRequestId\)/);
  assert.match(page, /const verifyRecord: TrackedOp = \{\s*operationId: verifyRequestId,/);
  assert.match(page, /error\.status < 400 \|\| error\.status >= 500 \|\| error\.status === 409\) \{\s*reloadOptions\(\);/);

  // 选项不健康时仍以同一 key 挂载 TargetPanel（保留草稿与原请求号），只阻断新写
  assert.match(page, /const optionsUnhealthyReason =\s*options !== undefined && !optionsUsable/);
  assert.match(page, /\) : options === undefined \? \(/);
  assert.match(page, /\{!optionsUsable \? null : client === undefined \? \(/);
  assert.match(page, /disabledReason=\{targetBlockedReason \?\? optionsUnhealthyReason\}/);
  assert.match(page, /正在编辑的内容会保留/);

  // 保存后自动验证：4xx 提示手动验证；网络/5xx 保留 verifyRequestId 并按原号只读核对
  assert.match(page, /void start\(verifyRecord\);/);
  assert.match(page, /请核对配置后点击「验证连接」重新验证/);
  assert.match(page, /正在按原请求编号核对验证回执/);
  assert.match(operations, /async \(record: TrackedOp, initial\?: TunnelOperation\)/);
  assert.match(operations, /checking: initial === undefined \|\| isActiveOperationPhase\(initial\.phase\),/);
  assert.match(operations, /if \(initial === undefined\) \{\s*return await resume\(record, generation\);\s*\}/);
});

test('客户端动作门槛与请求体只携带需要的字段', () => {
  assert.equal(clientTag(undefined).tone, 'grey');
  assert.equal(clientTag({ ...CLIENT, installed: false, version: '' }).label, '未安装');
  assert.equal(clientTag({ ...CLIENT, installed: false, cleanupPending: true }).label, '卸载待清理');
  assert.equal(clientTag({ ...CLIENT, installed: false, available: false }).label, '未安装');
  assert.equal(clientTag(CLIENT).label, '已安装 v0.61.0');

  assert.match(clientCandidateText(CLIENT), /发现新版本 v0\.62\.0（当前 v0\.61\.0）/);
  assert.match(clientCandidateText({ ...CLIENT, lastCheck: { ...CLIENT.lastCheck, updateAvailable: false } }), /已是最新/);
  assert.equal(clientCandidateText({ ...CLIENT, lastCheck: null }), '尚未检查更新。');

  assert.match(clientActionBlocker(CLIENT, 'install'), /已安装/);
  assert.equal(clientActionBlocker({ ...CLIENT, available: false, installed: false }, 'install'), '');
  assert.match(clientActionBlocker({ ...CLIENT, cleanupPending: true }, 'install'), /待清理/);
  assert.equal(clientActionBlocker({ ...CLIENT, installed: false }, 'install'), '');
  assert.match(clientActionBlocker({ ...CLIENT, lastCheck: null }, 'update'), /先检查更新/);
  assert.match(clientActionBlocker({ ...CLIENT, lastCheck: { ...CLIENT.lastCheck, updateAvailable: false } }, 'update'), /已是最新/);
  assert.match(clientActionBlocker({ ...CLIENT, lastCheck: { ...CLIENT.lastCheck, candidateId: '' } }, 'update'), /候选编号/);
  assert.equal(clientActionBlocker(CLIENT, 'update'), '');
  assert.equal(clientActionBlocker(CLIENT, 'checkUpdate'), '');
  assert.match(clientActionBlocker({ ...CLIENT, version: '' }, 'uninstall'), /版本号/);
  assert.equal(clientActionBlocker(CLIENT, 'uninstall'), '');

  assert.deepEqual(buildClientActionPayload('frp', CLIENT, 'install', 'r1'), {
    requestId: 'r1',
    providerId: 'frp',
    action: 'install',
  });
  assert.deepEqual(buildClientActionPayload('frp', CLIENT, 'checkUpdate', 'r2'), {
    requestId: 'r2',
    providerId: 'frp',
    action: 'checkUpdate',
  });
  assert.deepEqual(buildClientActionPayload('frp', CLIENT, 'update', 'r3'), {
    requestId: 'r3',
    providerId: 'frp',
    action: 'update',
    expectedVersion: 'v0.61.0',
    candidateId: 'cand-1',
  });
  assert.deepEqual(buildClientActionPayload('frp', CLIENT, 'uninstall', 'r4'), {
    requestId: 'r4',
    providerId: 'frp',
    action: 'uninstall',
    expectedVersion: 'v0.61.0',
  });
  assert.equal(clientActionLabel('install'), '安装 Frpc 客户端');
  assert.equal(providerLabel('frp'), 'FRP 内网穿透');
  assert.equal(tlsModeLabel('encryptionOnly'), 'TLS · 仅加密');
  assert.equal(tlsModeWarning('encryptionOnly'), '仅加密、未验证服务端身份');
  assert.equal(tlsModeWarning('system'), '');
});

test('真实 Agent 首装回执 installed=false/available=false：按未安装处理且允许安装', () => {
  // 来自 network-tunnel install.rs Catalog::receipt(ok=false)：active=None 时 installed=false、available=false
  const fresh = {
    providerId: 'frp',
    installed: false,
    available: false,
    version: '',
    sha256: '',
    cleanupPending: false,
    release: null,
    lastCheck: null,
  };
  assert.equal(clientProgramUnavailable(fresh), false);
  assert.deepEqual(clientTag(fresh), { label: '未安装', tone: 'grey' });
  assert.equal(clientTag(fresh).label.includes('平台不可用'), false);
  // 按钮门禁：安装可用，其余动作因尚未安装而禁用；没有任何「平台不支持」推断
  assert.equal(clientActionBlocker(fresh, 'install'), '');
  assert.match(clientActionBlocker(fresh, 'checkUpdate'), /请先安装 Frpc 客户端/);
  assert.match(clientActionBlocker(fresh, 'update'), /请先安装 Frpc 客户端/);
  assert.match(clientActionBlocker(fresh, 'uninstall'), /Frpc 尚未安装/);
  assert.deepEqual(buildClientActionPayload('frp', fresh, 'install', 'req-fresh'), {
    requestId: 'req-fresh',
    providerId: 'frp',
    action: 'install',
  });
  // 清理门禁优先于首装允许
  const cleanup = { ...fresh, cleanupPending: true };
  assert.match(clientActionBlocker(cleanup, 'install'), /待清理/);
  assert.equal(clientTag(cleanup).label, '卸载待清理');
});

test('已登记但 available=false（程序缺失或摘要不符）：不能当修复/更新，保留安全卸载', () => {
  const broken = { ...CLIENT, installed: true, available: false };
  assert.equal(clientProgramUnavailable(broken), true);
  assert.equal(clientProgramUnavailable(CLIENT), false);
  assert.equal(clientProgramUnavailable({ ...CLIENT, installed: false, available: false }), false);
  assert.deepEqual(clientTag(broken), { label: '已登记，程序不可用', tone: 'amber' });
  // 安装不能当作修复
  assert.equal(clientActionBlocker(broken, 'install'), CLIENT_PROGRAM_UNAVAILABLE_GUIDE);
  assert.match(clientActionBlocker(broken, 'install'), /安装不能当作修复/);
  // 检查更新与更新都不可作为修复手段
  assert.equal(clientActionBlocker(broken, 'checkUpdate'), CLIENT_PROGRAM_UNAVAILABLE_GUIDE);
  assert.equal(clientActionBlocker(broken, 'update'), CLIENT_PROGRAM_UNAVAILABLE_GUIDE);
  assert.match(clientActionBlocker(broken, 'update'), /关闭该节点上的映射.*卸载并重新安装 Frpc/);
  // 卸载不被 available=false 封死（是否安全由服务器结合隧道与任务核对）
  assert.equal(clientActionBlocker(broken, 'uninstall'), '');
  assert.deepEqual(buildClientActionPayload('frp', broken, 'uninstall', 'req-uninstall'), {
    requestId: 'req-uninstall',
    providerId: 'frp',
    action: 'uninstall',
    expectedVersion: 'v0.61.0',
  });
  // 既有清理门禁与版本门禁保留
  assert.match(clientActionBlocker({ ...broken, cleanupPending: true }, 'uninstall'), /待清理/);
  assert.match(clientActionBlocker({ ...broken, version: '' }, 'uninstall'), /版本号/);
  assert.equal(clientActionBlocker({ ...broken, version: '' }, 'update'), CLIENT_PROGRAM_UNAVAILABLE_GUIDE);
});

test('读不到客户端状态：不猜测安装或平台结论，动作全部提示刷新后重试', () => {
  assert.deepEqual(clientTag(undefined), { label: '客户端状态未返回', tone: 'grey' });
  assert.equal(clientProgramUnavailable(undefined), false);
  assert.equal(clientActionBlocker(undefined, 'install'), '客户端状态未返回，请刷新后重试。');
  assert.equal(clientActionBlocker(undefined, 'checkUpdate'), '客户端状态未返回，请刷新后重试。');
  assert.equal(clientActionBlocker(undefined, 'update'), '客户端状态未返回，请刷新后重试。');
  assert.equal(clientActionBlocker(undefined, 'uninstall'), '客户端状态未返回，请刷新后重试。');
  assert.deepEqual(buildClientActionPayload('frp', undefined, 'install', 'req-unknown'), {
    requestId: 'req-unknown',
    providerId: 'frp',
    action: 'install',
  });
});

test('更新/卸载影响范围按节点与驱动筛选，稳定状态才算可能仍在工作', () => {
  const tunnels = [
    { id: 'a', nodeId: 'n1', providerId: 'frp', enabled: true, state: 'disabled' },
    { id: 'b', nodeId: 'n1', providerId: 'frp', enabled: false, state: 'online' },
    { id: 'c', nodeId: 'n1', providerId: 'frp', enabled: false, state: 'disabled' },
    { id: 'd', nodeId: 'n2', providerId: 'frp', enabled: true, state: 'online' },
  ];
  assert.deepEqual(tunnelsOnNode(tunnels, 'n1', 'frp').map((item) => item.id), ['a', 'b', 'c']);
  assert.deepEqual(clientActiveTunnels(tunnels).map((item) => item.id), ['a', 'b', 'd']);
});

test('行编辑器：默认取建议、公网端口默认跟随直到手改', () => {
  assert.deepEqual(allowedProtocols(FRP), ['tcp', 'udp']);
  assert.deepEqual(allowedProtocols(undefined), ['tcp', 'udp']);
  assert.deepEqual(verifiedPortsFor(PORTS, 'tcp').map((p) => p.localPort), [25565, 25566]);
  assert.deepEqual(suggestedPortsFor(PORTS, 'tcp', true).map((p) => p.localPort), [25565, 25566]);
  assert.deepEqual(suggestedPortsFor([PORTS[2]], 'tcp', true).map((p) => p.localPort), [8080]);
  assert.deepEqual(suggestedPortsFor([PORTS[2]], 'tcp', false), []);
  assert.deepEqual(suggestedPortsFor(PORTS, 'tcp', false).map((p) => p.localPort), [25565, 25566]);
  assert.deepEqual(protocolChoices(FRP, userOpts({ ports: [{ protocol: 'tcp', localPort: 25565, verified: false }] })), []);
  assert.deepEqual(protocolChoices(FRP, adminOpts()), ['tcp', 'udp']);

  const rows = initialRows(adminOpts(), 'r');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].protocol, 'tcp');
  assert.equal(rows[0].localPort, '25565');
  assert.equal(rows[0].publicPort, '25565');
  assert.equal(rows[0].publicTouched, false);

  const userRows = initialRows(userOpts(), 'u');
  assert.equal(userRows[0].localPort, '25565');

  let next = setRowLocalPort(rows, rows[0].key, '25570');
  assert.equal(next[0].publicPort, '25570');
  assert.equal(next[0].publicTouched, false);
  next = setRowPublicPort(next, rows[0].key, '31000');
  assert.equal(next[0].publicPort, '31000');
  assert.equal(next[0].publicTouched, true);
  next = setRowLocalPort(next, rows[0].key, '25571');
  assert.equal(next[0].localPort, '25571');
  assert.equal(next[0].publicPort, '31000');
  next = restorePublicFollow(next, rows[0].key);
  assert.equal(next[0].publicTouched, false);
  assert.equal(next[0].publicPort, '25571');
});

test('行编辑器：协议切换在本机端口未手改时换建议；普通用户只能核实端口', () => {
  const adminRows = initialRows(adminOpts(), 'r');
  const toUdp = changeRowProtocol(adminRows, adminRows[0].key, 'udp', adminOpts());
  assert.equal(toUdp[0].protocol, 'udp');
  assert.equal(toUdp[0].localPort, '19132');
  assert.equal(toUdp[0].publicPort, '19132');

  const touched = setRowLocalPort(adminRows, adminRows[0].key, '30000');
  const kept = changeRowProtocol(touched, adminRows[0].key, 'udp', adminOpts());
  assert.equal(kept[0].localPort, '30000');

  const userRows = initialRows(userOpts(), 'u');
  const userUdp = changeRowProtocol(userRows, userRows[0].key, 'udp', userOpts());
  assert.equal(userUdp[0].localPort, '19132');
  assert.equal(userUdp[0].publicPort, '19132');
});

test('行编辑器：添加行优先取未使用的建议端口，且只能通过核实端口校验', () => {
  let rows = initialRows(adminOpts(), 'r');
  rows = addPortRow(rows, adminOpts(), 'r-2');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].protocol, 'tcp');
  assert.equal(rows[1].localPort, '25566');
  assert.equal(rows[1].publicPort, '25566');

  let userRows = initialRows(userOpts(), 'u');
  userRows = addPortRow(userRows, userOpts(), 'u-2');
  assert.equal(userRows[1].localPort, '25566');
  assert.equal(removePortRow(userRows, 'u-1').length, 1);
  assert.equal(removePortRow([userRows[0]], 'u-1').length, 1);
});

test('行校验：范围、重复公网端口与未核实端口都会阻断', () => {
  let rows = initialRows(adminOpts(), 'r');
  rows = addPortRow(rows, adminOpts(), 'r-2');
  assert.equal(validateRows(rows, adminOpts()).valid, true);

  // 第 2 行公网端口改为与第 1 行相同且协议相同
  const dup = setRowPublicPort(rows, 'r-2', rows[0].publicPort);
  const dupValidation = validateRows(dup, adminOpts());
  assert.equal(dupValidation.valid, false);
  assert.match(dupValidation.rowErrors['r-2'].publicPort, /与第 1 行在同一协议下公网端口重复/);
  assert.equal(dupValidation.summary.length, 1);

  // 不同协议允许相同公网端口号（由 Frps 按协议判定）
  const udpSame = rows.map((row) =>
    row.key === 'r-2' ? { ...row, protocol: 'udp', localPort: '19132', publicPort: rows[0].publicPort } : row,
  );
  assert.equal(validateRows(udpSame, adminOpts()).valid, true);

  const badPort = rows.map((row) => (row.key === 'r-2' ? { ...row, localPort: '70000', publicPort: '0' } : row));
  const badValidation = validateRows(badPort, adminOpts());
  assert.match(badValidation.rowErrors['r-2'].localPort, /1–65535/);
  assert.match(badValidation.rowErrors['r-2'].publicPort, /1–65535/);

  // 普通用户填了未核实端口 / 无核实端口的协议
  const userUnverified = [
    { key: 'u1', protocol: 'tcp', localPort: '8080', publicPort: '8080', publicTouched: false, localTouched: false },
  ];
  assert.match(validateRows(userUnverified, userOpts()).rowErrors.u1.localPort, /已核实/);
  const userUnsupported = [
    { key: 'u2', protocol: 'udp', localPort: '25565', publicPort: '25565', publicTouched: false, localTouched: false },
  ];
  const unsupported = validateRows(userUnsupported, userOpts({ ports: [PORTS[0]] }));
  assert.match(unsupported.rowErrors.u2.protocol, /没有节点已核实/);

  assert.equal(rowsToCreateRows(badPort), null);
  const createRows = rowsToCreateRows(rows);
  assert.deepEqual(createRows, [
    { protocol: 'tcp', localPort: 25565, publicPort: 25565 },
    { protocol: 'tcp', localPort: 25566, publicPort: 25566 },
  ]);
  const payload = buildCreatePayload('frp', 'edge', 'rev-2', createRows, 'req-create');
  assert.deepEqual(payload, {
    requestId: 'req-create',
    providerId: 'frp',
    targetId: 'edge',
    targetRevision: 'rev-2',
    rows: createRows,
  });
  assert.equal('localAddress' in payload, false);
  assert.notEqual(
    createFingerprint('frp', 'edge', 'rev-2', createRows),
    createFingerprint('frp', 'edge', 'rev-3', createRows),
  );
});

test('多行端口控件 id 与 label 目标唯一：添加行、删除再添加、换协议与同页多实例都不重复', () => {
  // 模拟组件：初始行占用 row-1，之后每次添加都取下一个序号，永不复用
  let seq = 1;
  const nextKey = () => {
    seq += 1;
    return `row-${seq}`;
  };
  let rows = initialRows(adminOpts(), 'row');
  rows = addPortRow(rows, adminOpts(), nextKey());
  rows = addPortRow(rows, adminOpts(), nextKey());
  assert.deepEqual(rows.map((row) => row.key), ['row-1', 'row-2', 'row-3']);

  // 删除中间行后再添加，新 key 不与剩余行冲突
  rows = removePortRow(rows, 'row-2');
  rows = addPortRow(rows, adminOpts(), nextKey());
  assert.deepEqual(rows.map((row) => row.key), ['row-1', 'row-3', 'row-4']);

  const prefixA = 'tunnel-create-r0';
  const idsA = rows.flatMap((row) => Object.values(rowFieldIds(prefixA, row.key)));
  // 每行 5 个 id（协议、公网端口、本机端口、两条错误说明），全部唯一
  assert.equal(idsA.length, rows.length * 5);
  assert.equal(new Set(idsA).size, idsA.length);
  assert.deepEqual(rowFieldIds(prefixA, 'row-2'), {
    protocol: 'tunnel-create-r0-row-2-protocol',
    publicPort: 'tunnel-create-r0-row-2-public',
    localPort: 'tunnel-create-r0-row-2-local',
    publicError: 'tunnel-create-r0-row-2-public-error',
    localError: 'tunnel-create-r0-row-2-local-error',
  });

  // 同一页面出现第二个组件实例（不同 useId 前缀）时整体仍不冲突
  const prefixB = 'tunnel-create-r1';
  const idsB = rows.flatMap((row) => Object.values(rowFieldIds(prefixB, row.key)));
  assert.equal(new Set([...idsA, ...idsB]).size, idsA.length + idsB.length);

  // 切换穿透服务后重新生成初始行：seed 来自 nextKey，仍不会撞上后续添加的 row-N
  const seed = nextKey();
  const replaced = initialRows(adminOpts({ provider: { ...FRP, providerId: 'other' } }), seed);
  const afterAdd = addPortRow(replaced, adminOpts(), nextKey());
  assert.equal(new Set(afterAdd.map((row) => row.key)).size, 2);
});

test('原操作跟踪：只存编号与定位信息，损坏内容忽略，按来源隔离', () => {
  assert.deepEqual(parseTrackedOps(null), []);
  assert.deepEqual(parseTrackedOps('not json'), []);
  assert.deepEqual(parseTrackedOps('{"a":1}'), []);
  assert.deepEqual(parseTrackedOps('[{"operationId":"x"}]'), []);

  const record = {
    operationId: 'op-1',
    origin: 'global',
    kind: 'client',
    label: '安装 Frpc 客户端（节点 A）',
    requestId: 'req-1',
    startedAt: 1700000000000,
    nodeId: 'n1',
  };
  const store = memoryStore();
  assert.deepEqual(readTrackedOps(store), []);
  upsertTrackedOp(store, record);
  const parsed = readTrackedOps(store);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0], record);
  const raw = store.getItem(TRACKED_OPS_KEY);
  assert.match(raw, /op-1/);
  assert.equal('token' in parsed[0], false);
  assert.equal('caPem' in parsed[0], false);

  upsertTrackedOp(store, { ...record, label: '更新' });
  assert.equal(readTrackedOps(store).length, 1);
  assert.equal(readTrackedOps(store)[0].label, '更新');

  const instanceRecord = {
    operationId: 'op-2',
    origin: 'instance',
    kind: 'create',
    label: '创建 1 条隧道',
    requestId: 'req-2',
    startedAt: 1700000000001,
    instanceId: 'i1',
    rows: [{ protocol: 'tcp', localPort: 25565, publicPort: 31000 }],
  };
  upsertTrackedOp(store, instanceRecord);
  const all = readTrackedOps(store);
  assert.equal(all.length, 2);
  assert.deepEqual(trackedOpsFor(all, 'global'), [{ ...record, label: '更新' }]);
  assert.deepEqual(trackedOpsFor(all, 'instance', 'i1'), [instanceRecord]);
  assert.deepEqual(trackedOpsFor(all, 'instance', 'i2'), []);
  removeTrackedOp(store, 'op-1');
  assert.deepEqual(readTrackedOps(store).map((item) => item.operationId), ['op-2']);

  // 超出上限只保留最近记录
  const big = memoryStore();
  for (let index = 0; index < MAX_TRACKED_OPS + 3; index += 1) {
    upsertTrackedOp(big, { ...record, operationId: `op-${index}` });
  }
  const kept = readTrackedOps(big);
  assert.equal(kept.length, MAX_TRACKED_OPS);
  assert.equal(kept[kept.length - 1].operationId, `op-${MAX_TRACKED_OPS + 2}`);
  assert.equal(kept[0].operationId, 'op-3');

  const broken = {
    getItem() {
      throw new Error('storage disabled');
    },
    setItem() {
      throw new Error('storage disabled');
    },
  };
  assert.deepEqual(readTrackedOps(broken), []);
  assert.doesNotThrow(() => upsertTrackedOp(broken, record));
});

test('浏览器请求编号在无 randomUUID 时仍生成 UUID 形状', () => {
  const first = newRequestId();
  const second = newRequestId();
  assert.notEqual(first, second);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('路由与入口接线：全局入口仅超级管理、位于游戏部署右侧；实例侧栏与详情地址共用刷新', () => {
  const routes = readSource('routes.ts');
  assert.match(routes, /'tunnels'/);
  const adminBlock = routes.match(/const ADMIN_ROUTES[^=]*= new Set<PanelRoute>\(\[([\s\S]*?)\]\)/);
  assert.ok(adminBlock);
  assert.match(adminBlock[1], /'tunnels'/);
  assert.match(routes, /tunnels: '#\/tunnels'/);

  const topNav = readSource('layout/TopNav.tsx');
  const deployIndex = topNav.indexOf('renderLeaf(DEPLOYMENTS)');
  const tunnelsIndex = topNav.indexOf('renderLeaf(TUNNELS)');
  assert.ok(deployIndex > 0 && tunnelsIndex > deployIndex);
  assert.match(topNav, /isAdmin \? renderLeaf\(TUNNELS\)/);

  const app = readSource('App.tsx');
  assert.match(app, /case 'tunnels':[\s\S]*?role === 'admin' \? \([\s\S]*?<TunnelsPage/);
  assert.match(app, /onOpenTunnels=\{\(\) => callbacks\.onNavigate\('tunnels'\)\}/);

  // 全局页首屏先渲染穿透类型卡片，点击后才进入节点选择/引导；空节点不会跳过类型卡片
  const tunnelsPage = readSource('pages/tunnels/TunnelsPage.tsx');
  assert.match(tunnelsPage, /const \[entered, setEntered\] = useState\(false\)/);
  assert.match(tunnelsPage, /aria-label="FRP 内网穿透，进入设置"[\s\S]{0,80}onClick=\{\(\) => setEntered\(true\)\}/);
  assert.match(tunnelsPage, /\{entered && nodesUnavailable \? \(/);
  assert.match(tunnelsPage, /\{entered \? noNodes : null\}/);
  assert.match(tunnelsPage, /\{entered && nodes\.length > 0 \? \(/);
  assert.match(readSource('pages/tunnels/tunnels.module.css'), /\.typeCard\s*\{/);

  // 多行端口控件：id 由 useId 前缀 + 行 key 生成，label htmlFor 与控件 id 同源，且行 key 不复用
  const create = readSource('pages/tunnels/InstanceTunnelCreate.tsx');
  assert.match(create, /useId\(\)/);
  assert.match(create, /const keySeqRef = useRef\(1\)/);
  assert.match(create, /const ids = rowFieldIds\(idPrefix, row\.key\)/);
  for (const field of ['protocol', 'publicPort', 'localPort']) {
    assert.ok(create.includes(`htmlFor={ids.${field}}`), `label htmlFor ids.${field}`);
    assert.ok(create.includes(`id={ids.${field}}`), `control id ids.${field}`);
  }
  assert.ok(create.includes('htmlFor={`${idPrefix}-provider`}'));
  assert.ok(create.includes('id={`${idPrefix}-provider`}'));
  assert.ok(create.includes('htmlFor={`${idPrefix}-target`}'));
  assert.ok(create.includes('id={`${idPrefix}-target`}'));
  assert.equal(/\$\{row\.key\}-(public|local|protocol)/.test(create), false);

  const detail = readSource('pages/instances/detail/InstanceDetailPage.tsx');
  assert.match(detail, /<ConnectionAddresses[^>]*\/>\s*<TunnelAddresses/);
  assert.match(detail, /refreshKey=\{`\$\{detail\.updatedAt \?\? 0\}:\$\{tunnelRefresh\}`\}/);
  assert.match(detail, /tunnelsMounted \? \([\s\S]*?<InstanceTunnelsDialog[\s\S]*?onChanged=\{/);

  const addresses = readSource('pages/instances/detail/TunnelAddresses.tsx');
  assert.match(addresses, /resource\.phase === 'error' \|\| rows\.length === 0/);
  assert.match(addresses, /tunnelEndpoint\(tunnel\)/);
  assert.match(addresses, /copyWithNotice/);

  const nodesDetail = readSource('pages/nodes/NodeDetail.tsx');
  const nodesPage = readSource('pages/nodes/NodesPage.tsx');
  for (const source of [nodesDetail, nodesPage]) {
    assert.match(source, /节点上运行的穿透不会被停止；请先到内网穿透关闭不再使用的映射。/);
  }
});

test('首装状态门禁与文案：Frpc/Frps 大小写统一、阶段提示文案移除、异常已安装不进首次引导', () => {
  // 用转义构造被移除的文案，保证 grep 源码时不会命中这些旧字样
  const removedPhaseWord = '\u9996\u7248';
  const upperBrandNames = /\x46\x52\x50\x43|\x46\x52\x50\x53/;
  const lowerBrandNames = /\x66\x72\x70\x63|\x66\x72\x70\x73/;
  const copyFiles = [
    'api/tunnels.ts',
    'pages/tunnels/model.ts',
    'pages/tunnels/TunnelsPage.tsx',
    'pages/tunnels/ClientPanel.tsx',
    'pages/tunnels/TargetPanel.tsx',
    'pages/tunnels/InstanceTunnelCreate.tsx',
    'pages/tunnels/InstanceTunnelsDialog.tsx',
    'pages/instances/detail/TunnelAddresses.tsx',
  ];
  for (const relative of copyFiles) {
    const text = readSource(relative);
    assert.equal(text.includes(removedPhaseWord), false, `${relative} 不应再保留阶段提示文案`);
    assert.equal(upperBrandNames.test(text), false, `${relative} 不再使用全大写品牌写法`);
    assert.equal(lowerBrandNames.test(text), false, `${relative} 展示名称统一为 Frpc/Frps，保留的代码标识只有 frp`);
  }
  const design = readFileSync(join(ROOT, 'docs', 'design-principles.md'), 'utf8');
  assert.equal(design.includes(removedPhaseWord), false, '设计记录不应再保留阶段提示文案');

  const page = readSource('pages/tunnels/TunnelsPage.tsx');
  assert.match(page, /const needOnboarding =[\s\S]*?optionsReady &&[\s\S]*?client !== undefined &&[\s\S]*?!programUnavailable &&/);
  assert.match(page, /const targetBlockedReason = programUnavailable[\s\S]*?Frpc 已登记但程序缺失或摘要不符/);
  assert.equal((page.match(/disabledReason=\{targetBlockedReason/g) ?? []).length, 2);
  // 依赖/插件 unavailable（options.issue 或读取失败）与在途操作门禁保留
  assert.match(page, /const optionsUsable =\s*options !== undefined && optionsIssue === '' && optionsRes\.phase !== 'error'/);
  assert.match(page, /const panelBusy = busy \|\| optionsRes\.phase === 'loading' \|\| clientSubmitting !== null/);
  assert.match(page, /optionsRes\.phase === 'ready' && optionsIssue === '' && optionsError === ''/);

  const clientPanel = readSource('pages/tunnels/ClientPanel.tsx');
  // 已安装异常的提示与卸载保留；安装按钮只看 busy/installBlocker，不再因 available=false 推断平台不可用
  assert.equal(/client\.available/.test(clientPanel), false);
  assert.match(clientPanel, /const programUnavailable = clientProgramUnavailable\(client\)/);
  assert.match(clientPanel, /id="tunnel-client-unavailable" role="status"/);
  assert.match(clientPanel, /disabled=\{busy \|\| installBlocker !== ''\}/);
  assert.match(clientPanel, /disabled=\{busy \|\| uninstallBaseBlocker !== ''\}/);
  assert.match(clientPanel, /okButtonProps=\{\{ disabled: busy \|\| uninstallBlocker !== '' \}\}/);
  assert.equal(clientPanel.includes('当前平台不可用'), false);
  assert.equal(clientPanel.includes('平台暂不支持'), false);

  const targetPanel = readSource('pages/tunnels/TargetPanel.tsx');
  assert.match(targetPanel, /const blocked = disabledReason !== undefined/);
  assert.match(targetPanel, /disabled={busy \|\| blocked \|\| !canVerify}/);
  assert.match(targetPanel, /const showForm = !blocked && \(openFormInitially \|\| formOpen \|\| editing !== null\)/);
});
