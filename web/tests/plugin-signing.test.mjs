/**
 * 面板插件签名策略与节点签名判定的纯逻辑测试。
 * 运行：npm run test:plugin-signing 或 node --test tests/plugin-signing.test.mjs。
 * 不渲染浏览器，不访问面板或节点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  NODE_SIGNING_NON_WAIVABLE_REASON,
  PLUGIN_SIGNING_CHALLENGE_PATH,
  PLUGIN_SIGNING_MIN_WAIT_MS,
  PLUGIN_SIGNING_POLICY_PATH,
  applyNodeSigningState,
  nodeSignatureMeta,
  nodeSigningBlockReason,
  nodeSigningGate,
  parsePluginSigningChallenge,
  parsePluginSigningPolicy,
  pluginSigningChallengeDeletePath,
  pluginSigningCountdown,
  pluginSigningPolicyEditable,
  pluginSigningPolicyMeta,
  pluginSigningWaitMs,
} from '../src/lib/pluginSigning.ts';

test('签名策略解析：只接受固定字段与稳定原因', () => {
  assert.deepEqual(
    parsePluginSigningPolicy({
      allowUnsigned: true,
      canEnableUnsigned: false,
      disabledReason: 'deploymentPolicy',
      trustedKeyId: ' abcd ',
    }),
    {
      allowUnsigned: true,
      canEnableUnsigned: false,
      disabledReason: 'deploymentPolicy',
      trustedKeyId: 'abcd',
    },
  );

  assert.deepEqual(parsePluginSigningPolicy({ allowUnsigned: false, canEnableUnsigned: true }), {
    allowUnsigned: false,
    canEnableUnsigned: true,
  });

  assert.equal(parsePluginSigningPolicy({ allowUnsigned: true }), undefined);
  assert.equal(
    parsePluginSigningPolicy({
      allowUnsigned: false,
      canEnableUnsigned: true,
      disabledReason: 'someOtherReason',
    }),
    undefined,
  );
  assert.deepEqual(
    parsePluginSigningPolicy({
      allowUnsigned: false,
      canEnableUnsigned: true,
      trustedKeyId: '   ',
    }),
    { allowUnsigned: false, canEnableUnsigned: true },
  );
});

test('标准部署保留未签名例外原值，只能关闭不能新开', () => {
  for (const allowUnsigned of [true, false]) {
    const policy = parsePluginSigningPolicy({ allowUnsigned, canEnableUnsigned: false, disabledReason: 'offlineOnly' });
    assert.equal(policy.allowUnsigned, allowUnsigned);
    assert.equal(pluginSigningPolicyEditable(policy, 'ready', false), allowUnsigned);
    assert.equal(pluginSigningPolicyEditable(policy, 'ready', true), false);
    assert.match(pluginSigningPolicyMeta(policy).note, /离线更新/);
  }
});

test('一次性挑战解析：等待时间与有效期缺一不可', () => {
  assert.deepEqual(
    parsePluginSigningChallenge({
      challengeId: ' challenge-1 ',
      waitMs: 10000.9,
      expiresAt: '2026-12-14T12:00:00Z',
    }),
    {
      challengeId: 'challenge-1',
      waitMs: 10000,
      expiresAt: '2026-12-14T12:00:00Z',
    },
  );
  assert.equal(parsePluginSigningChallenge({ challengeId: 'c', waitMs: -1, expiresAt: '2026-12-14T12:00:00Z' }), undefined);
  assert.equal(parsePluginSigningChallenge({ challengeId: 'c', waitMs: 10000, expiresAt: 'not-a-date' }), undefined);
  assert.equal(parsePluginSigningChallenge({ challengeId: '', waitMs: 10000, expiresAt: '2026-12-14T12:00:00Z' }), undefined);
  assert.equal(parsePluginSigningChallenge({ challengeId: 'c', waitMs: 10000 }), undefined);
});

test('等待时间不低于 10 秒，倒计时按单调时钟推进', () => {
  assert.equal(PLUGIN_SIGNING_MIN_WAIT_MS, 10_000);
  assert.equal(pluginSigningWaitMs(9_999), 10_000);
  assert.equal(pluginSigningWaitMs(12_500), 12_500);
  assert.equal(pluginSigningWaitMs(Number.NaN), 10_000);

  const waiting = pluginSigningCountdown(10_000, 0);
  assert.equal(waiting.ready, false);
  assert.equal(waiting.remainingSeconds, 10);
  assert.equal(pluginSigningCountdown(10_000, 9_001).remainingSeconds, 1);
  assert.equal(pluginSigningCountdown(10_000, 10_000).ready, true);
  assert.equal(pluginSigningCountdown(10_000, 12_000).ready, true);
  assert.equal(pluginSigningCountdown(undefined, 12_000).ready, false);
});

test('策略开关可操作性：开启可关闭，未开启仅就绪且允许时开启，锁一律灰', () => {
  const enabled = { allowUnsigned: true, canEnableUnsigned: true };
  const disabled = { allowUnsigned: false, canEnableUnsigned: true };
  assert.equal(pluginSigningPolicyEditable(enabled, 'ready', false), true);
  assert.equal(pluginSigningPolicyEditable(disabled, 'ready', false), true);
  assert.equal(pluginSigningPolicyEditable(disabled, 'loading', false), false);
  assert.equal(pluginSigningPolicyEditable(disabled, 'error', false), false);
  assert.equal(pluginSigningPolicyEditable(enabled, 'error', false), true);
  assert.equal(pluginSigningPolicyEditable(enabled, 'ready', true), false);
  assert.equal(
    pluginSigningPolicyEditable(
      { allowUnsigned: false, canEnableUnsigned: false, disabledReason: 'deploymentPolicy' },
      'ready',
      false,
    ),
    false,
  );
});

test('部署锁优先于例外，稳定说明使用负责人给定的口径', () => {
  const locked = pluginSigningPolicyMeta({
    allowUnsigned: true,
    canEnableUnsigned: false,
    disabledReason: 'deploymentPolicy',
  });
  assert.equal(locked.label, '部署已锁定');
  assert.equal(locked.locked, true);
  assert.match(locked.note, /由于环境安全因素，此部署已禁用未签名插件安装。/);

  const allowed = pluginSigningPolicyMeta({ allowUnsigned: true, canEnableUnsigned: true });
  assert.equal(allowed.label, '允许未签名');
  assert.equal(allowed.tone, 'amber');
  assert.match(allowed.note, /不会逐包再次确认/);

  const strict = pluginSigningPolicyMeta({ allowUnsigned: false, canEnableUnsigned: true });
  assert.equal(strict.label, '仅受信签名');
  assert.equal(strict.tone, 'green');

  const trust = pluginSigningPolicyMeta({
    allowUnsigned: false,
    canEnableUnsigned: false,
    disabledReason: 'trustUnavailable',
  });
  assert.equal(trust.label, '受信公钥不可用');
  assert.equal(trust.locked, true);
});

test('节点签名状态区分已验证、未签名、不受信、无效与信任不可用', () => {
  assert.equal(nodeSignatureMeta('verified', 'key-1').tone, 'green');
  assert.equal(nodeSignatureMeta('verified', 'key-1').keyId, 'key-1');
  assert.equal(nodeSignatureMeta('absent').tone, 'amber');
  assert.equal(nodeSignatureMeta('untrusted').tone, 'red');
  assert.equal(nodeSignatureMeta('invalid').tone, 'red');
  assert.equal(nodeSignatureMeta('trust_unavailable').tone, 'red');
  assert.equal(nodeSignatureMeta(undefined).label, '节点签名未返回');
});

test('节点签名门禁：只有 verified 或已允许的 absent 可进入资格流程', () => {
  assert.equal(nodeSigningGate('verified', false, false).blocked, false);
  assert.equal(nodeSigningGate('verified', false, false).waivable, false);

  const waivable = nodeSigningGate('absent', false, true);
  assert.equal(waivable.blocked, false);
  assert.equal(waivable.waivable, true);
  assert.match(waivable.reason, /未签名/);

  const allowed = nodeSigningGate('absent', true, true);
  assert.equal(allowed.blocked, false);
  assert.equal(allowed.allowedUnsigned, true);

  const locked = nodeSigningGate('absent', false, false);
  assert.equal(locked.blocked, true);
  assert.match(locked.reason, /不允许开启未签名例外/);

  // 部署锁优先于已开启例外：即使返回 allowUnsigned，也不得进入目标资格流程。
  assert.equal(nodeSigningGate('absent', true, false).blocked, true);

  const unknownPolicy = nodeSigningGate('absent', false, true, false);
  assert.equal(unknownPolicy.blocked, true);
  assert.equal(unknownPolicy.waivable, false);
  assert.equal(unknownPolicy.policyKnown, false);
  assert.match(unknownPolicy.reason, /尚未读取|读取失败/);

  for (const status of ['untrusted', 'invalid', 'trust_unavailable']) {
    const gate = nodeSigningGate(status, true, true);
    assert.equal(gate.blocked, true, status);
    assert.equal(gate.waivable, false, status);
  }
  assert.equal(nodeSigningGate(undefined, false, true).blocked, false);
});

test('Agent 与文件组件组合永远不享受未签名例外', () => {
  const agent = {
    key: 'node:gsm-agent',
    kind: 'agent',
    title: '节点程序',
    versionText: '1',
    selectable: true,
    actionable: true,
    statusLabel: '可更新节点',
    statusTone: 'blue',
    selection: { kind: 'node', componentIds: ['gsm-agent'] },
  };
  const fileCombo = {
    key: 'node:file',
    kind: 'fileComponents',
    title: '文件组件组合',
    versionText: '1',
    selectable: true,
    actionable: true,
    statusLabel: '可更新节点',
    statusTone: 'blue',
    selection: { kind: 'node', componentIds: ['file.manager+gsm-file-executor'] },
  };
  const plugin = {
    ...agent,
    key: 'node:p',
    kind: 'plugin',
    title: 'p',
    selection: { kind: 'node', componentIds: ['p'] },
  };
  const gate = nodeSigningGate('absent', true, true);

  assert.equal(nodeSigningBlockReason([plugin], gate), undefined);
  assert.equal(nodeSigningBlockReason([agent], gate), NODE_SIGNING_NON_WAIVABLE_REASON);
  assert.equal(nodeSigningBlockReason([fileCombo], gate), NODE_SIGNING_NON_WAIVABLE_REASON);

  const blocked = applyNodeSigningState([agent, fileCombo, plugin], gate);
  assert.equal(blocked[0].actionable, false);
  assert.equal(blocked[0].reason, NODE_SIGNING_NON_WAIVABLE_REASON);
  assert.equal(blocked[1].actionable, false);
  assert.equal(blocked[1].reason, NODE_SIGNING_NON_WAIVABLE_REASON);
  assert.equal(blocked[2].actionable, true);
  assert.equal(blocked[2].statusLabel, '可安装（未签名）');
});

test('节点组件状态按门禁改写，Panel 与只读组件不受影响', () => {
  const items = [
    {
      key: 'panel',
      kind: 'panel',
      title: '面板程序',
      versionText: '1',
      selectable: true,
      actionable: true,
      statusLabel: '可更新',
      statusTone: 'green',
      selection: { kind: 'panel' },
    },
    {
      key: 'node:p',
      kind: 'plugin',
      title: 'p',
      versionText: '1',
      selectable: true,
      actionable: true,
      statusLabel: '可安装 / 更新',
      statusTone: 'violet',
      selection: { kind: 'node', componentIds: ['p'] },
    },
    {
      key: 'readonly:p',
      kind: 'plugin',
      title: 'p2',
      versionText: '1',
      selectable: false,
      actionable: false,
      statusLabel: '需独立插件包',
      statusTone: 'grey',
      selection: { kind: 'node', componentIds: ['p2'] },
    },
  ];

  const blocked = applyNodeSigningState(items, nodeSigningGate('invalid', false, true));
  assert.equal(blocked[0].actionable, true);
  assert.equal(blocked[1].actionable, false);
  assert.equal(blocked[1].statusTone, 'red');
  assert.match(blocked[1].reason, /签名无效/);
  assert.equal(blocked[2].actionable, false);
  assert.equal(blocked[2].statusLabel, '需独立插件包');

  const waivable = applyNodeSigningState(items, nodeSigningGate('absent', false, true));
  assert.equal(waivable[1].actionable, true);
  assert.equal(waivable[1].statusLabel, '待允许未签名');
  assert.equal(waivable[1].statusTone, 'amber');

  const allowed = applyNodeSigningState(items, nodeSigningGate('absent', true, true));
  assert.equal(allowed[1].actionable, true);
  assert.equal(allowed[1].statusLabel, '可安装（未签名）');

  assert.equal(applyNodeSigningState(items, nodeSigningGate('verified', false, true)), items);
});

test('挑战路径稳定且对挑战编号编码', () => {
  assert.equal(PLUGIN_SIGNING_POLICY_PATH, '/api/v1/system-upgrade/plugin-signing-policy');
  assert.equal(PLUGIN_SIGNING_CHALLENGE_PATH, `${PLUGIN_SIGNING_POLICY_PATH}/enable-challenge`);
  assert.equal(
    pluginSigningChallengeDeletePath('a/b c'),
    `${PLUGIN_SIGNING_CHALLENGE_PATH}/a%2Fb%20c`,
  );
});

test('真实契约：策略路径、字段与节点签名枚举与前端类型一致', () => {
  const source = JSON.parse(
    readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'),
  );
  const policyPath = source.paths[PLUGIN_SIGNING_POLICY_PATH];
  assert.equal(typeof policyPath.get, 'object');
  assert.equal(typeof policyPath.put, 'object');
  assert.equal(typeof source.paths[PLUGIN_SIGNING_CHALLENGE_PATH].post, 'object');
  assert.equal(
    typeof source.paths[`${PLUGIN_SIGNING_CHALLENGE_PATH}/{challengeID}`].delete,
    'object',
  );

  const policy = source.components.schemas.PluginSigningPolicy;
  assert.deepEqual(policy.required, ['allowUnsigned', 'canEnableUnsigned']);
  assert.deepEqual(policy.properties.disabledReason.enum, [
    'deploymentPolicy',
    'policyUnavailable',
    'trustUnavailable',
    'offlineOnly',
  ]);

  const challenge = source.components.schemas.PluginSigningChallenge;
  assert.deepEqual(challenge.required, ['challengeId', 'waitMs', 'expiresAt']);
  assert.equal(challenge.properties.waitMs.minimum, 10000);

  const result = source.components.schemas.SystemUpgradeInspectionResult;
  assert.deepEqual(result.properties.nodeSignatureStatus.enum, [
    'verified',
    'absent',
    'untrusted',
    'invalid',
    'trust_unavailable',
  ]);
});
