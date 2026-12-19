/**
 * 节点模式、临时预览与 Steam 网络类型的纯逻辑测试：
 * node --test tests/node-mode.test.mjs
 * 覆盖目标解析、预览进入校验、模式切换前置条件、向导可见步骤映射，
 * 以及 Docker 网络默认/显式选择、请求指纹、旧插件桥接与 Windows 不提交。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWizardSteps,
  deployWizardSteps,
  hasBoundTarget,
  inactivePreview,
  modeSwitchGate,
  nodeModeSummary,
  resolveEffectiveTarget,
  resolvePreviewTarget,
  shiftVisibleStep,
  targetBlockers,
  targetSignature,
  visibleStepIndex,
  visibleStepText,
} from '../src/state/nodeMode/model.ts';
import {
  HOST_NETWORK_NOTICE,
  LEGACY_BRIDGE_NOTICE,
  NO_BRIDGE_NOTICE,
  buildDeploymentInput,
  deployNetworkModeDecision,
  deploymentFingerprint,
  gameNetworkModes,
  validateDeploymentDraft,
  validateNetworkMode,
} from '../src/pages/deployments/model.ts';

const nodeA = { id: 'node-a', name: '节点 A', endpoint: 'https://a', status: 'online' };
const nodeB = { id: 'node-b', name: '节点 B', endpoint: 'https://b', status: 'offline' };
const viewSingle = {
  mode: 'single',
  nodeCount: 1,
  singleNodeId: 'node-a',
  localNodeId: 'node-a',
};
const viewMulti = { mode: 'multi', nodeCount: 2, localNodeId: 'node-a' };

const dockerGame = (overrides = {}) => ({
  marketGameId: 'steam:2394010',
  name: '幻兽帕鲁',
  appId: '2394010',
  anonymous: true,
  platforms: ['linux'],
  ports: [{ port: 8211, protocol: 'udp' }],
  mode: 'docker',
  startCommand: './start.sh',
  launchWarning: '',
  ...overrides,
});

const baseDraft = (game, overrides = {}) => ({
  nodeId: 'node-a',
  game,
  name: '帕鲁主世界',
  directory: '/srv/gsm/palworld',
  loginMode: 'anonymous',
  accountId: '',
  startCommand: './start.sh',
  nodeOs: 'linux',
  deploymentMode: 'multi',
  preview: false,
  ...overrides,
});

/* ------------------------------ 目标解析 ------------------------------ */

test('多节点正式模式没有隐式目标', () => {
  const target = resolveEffectiveTarget(viewMulti, [nodeA, nodeB], inactivePreview());
  assert.equal(target.nodeId, undefined);
  assert.equal(target.source, undefined);
  assert.equal(hasBoundTarget(target), false);
  assert.deepEqual(targetBlockers(target), []);
});

test('单节点正式模式按 singleNodeId 绑定，不按名称或顺序猜', () => {
  const target = resolveEffectiveTarget(viewSingle, [nodeB, nodeA], inactivePreview());
  assert.equal(target.nodeId, 'node-a');
  assert.equal(target.node?.name, '节点 A');
  assert.equal(target.source, 'formalSingle');
  assert.equal(target.missing, false);
  assert.equal(hasBoundTarget(target), true);
});

test('预览优先于正式模式，并用稳定 ID 在名册匹配', () => {
  const preview = { active: true, nodeId: 'node-b', source: 'explicit' };
  const target = resolveEffectiveTarget(viewSingle, [nodeA, nodeB], preview);
  assert.equal(target.nodeId, 'node-b');
  assert.equal(target.node?.id, 'node-b');
  assert.equal(target.source, 'preview');
});

test('预览目标撤销时保留原目标、标记阻断，不自动换目标', () => {
  const preview = { active: true, nodeId: 'node-gone', source: 'local' };
  const target = resolveEffectiveTarget(viewSingle, [nodeA], preview);
  assert.equal(target.nodeId, 'node-gone');
  assert.equal(target.revoked, true);
  assert.equal(target.node, undefined);
  assert.equal(targetBlockers(target).length, 1);
  assert.match(targetBlockers(target)[0], /不会自动换目标/);
});

test('正式单节点的目标被移除时同样阻断，不换成别的节点', () => {
  const target = resolveEffectiveTarget(viewSingle, [nodeB], inactivePreview());
  assert.equal(target.nodeId, 'node-a');
  assert.equal(target.missing, true);
  assert.equal(target.revoked, false);
  assert.match(targetBlockers(target)[0], /不在当前登记名册/);
});

/* ---------------------------- 预览进入校验 ---------------------------- */

test('默认预览只信任本机节点 ID', () => {
  const resolved = resolvePreviewTarget(viewSingle, [nodeA, nodeB], undefined);
  assert.equal(resolved.active, true);
  assert.equal(resolved.nodeId, 'node-a');
  assert.equal(resolved.source, 'local');
});

test('没有本机记录时说明原因，不按名称/在线情况猜默认目标', () => {
  const resolved = resolvePreviewTarget({ ...viewMulti, localNodeId: '' }, [nodeA, nodeB]);
  assert.equal(resolved.active, false);
  assert.match(resolved.reason, /没有记录本机 Agent 节点/);
  assert.match(resolved.reason, /gsmNodePreview\.enter/);
});

test('本机节点不在名册时拒绝进入预览', () => {
  const resolved = resolvePreviewTarget(
    { ...viewSingle, localNodeId: 'node-unknown' },
    [nodeA],
  );
  assert.equal(resolved.active, false);
  assert.match(resolved.reason, /不在已登记名册/);
});

test('显式指定已登记节点可预览，未登记则拒绝', () => {
  const ok = resolvePreviewTarget(viewMulti, [nodeA, nodeB], ' node-b ');
  assert.equal(ok.active, true);
  assert.equal(ok.nodeId, 'node-b');
  assert.equal(ok.source, 'explicit');

  const bad = resolvePreviewTarget(viewMulti, [nodeA, nodeB], 'node-x');
  assert.equal(bad.active, false);
  assert.match(bad.reason, /不在已登记名册/);
});

test('零节点与模式未读取时不能进入预览', () => {
  const empty = resolvePreviewTarget({ mode: 'multi', nodeCount: 0 }, []);
  assert.equal(empty.active, false);
  assert.match(empty.reason, /还没有登记节点/);

  const noView = resolvePreviewTarget(undefined, [nodeA]);
  assert.equal(noView.active, false);
  assert.match(noView.reason, /尚未读取成功/);
});

/* ---------------------------- 模式切换门控 ---------------------------- */

test('只有恰好一个节点时允许切单节点，零/多节点给出原因', () => {
  assert.equal(modeSwitchGate(viewSingle, 'single').allowed, true);
  assert.equal(modeSwitchGate(viewSingle, 'multi').allowed, true);

  const zero = modeSwitchGate({ mode: 'multi', nodeCount: 0 }, 'single');
  assert.equal(zero.allowed, false);
  assert.match(zero.reason, /还没有登记节点/);

  const two = modeSwitchGate({ mode: 'multi', nodeCount: 2 }, 'single');
  assert.equal(two.allowed, false);
  assert.match(two.reason, /恰好一个节点/);

  assert.equal(modeSwitchGate(undefined, 'single').allowed, false);
  assert.equal(modeSwitchGate(undefined, 'multi').allowed, false);
});

test('模式摘要按登记数展示，不按在线数', () => {
  assert.match(nodeModeSummary(viewSingle), /单节点 · 1 个已登记节点/);
  assert.match(nodeModeSummary(viewMulti), /多节点 · 2 个已登记节点/);
  assert.equal(nodeModeSummary(undefined), '节点模式未读取');
});

/* ------------------------------ 向导步骤 ------------------------------ */

test('单节点创建向导从运行方式开始，步骤索引按可见 children 换算', () => {
  const bound = createWizardSteps(true);
  assert.deepEqual(bound, [2, 3, 4, 5]);
  assert.equal(visibleStepIndex(bound, 2), 0);
  assert.equal(visibleStepIndex(bound, 5), 3);
  assert.equal(visibleStepText(bound, 3), '第 2 步 / 共 4 步');
  assert.equal(shiftVisibleStep(bound, 2, 1), 3);
  assert.equal(shiftVisibleStep(bound, 2, -1), 2);
  assert.equal(shiftVisibleStep(bound, 5, 1), 5);

  const multi = createWizardSteps(false);
  assert.deepEqual(multi, [1, 2, 3, 4, 5]);
  assert.equal(visibleStepIndex(multi, 1), 0);
});

test('单节点 Steam 部署向导跳过节点步骤并返回正确索引', () => {
  const bound = deployWizardSteps(true);
  assert.deepEqual(bound, [0, 2, 3]);
  assert.equal(visibleStepIndex(bound, 2), 1);
  assert.equal(visibleStepIndex(bound, 3), 2);
  assert.equal(shiftVisibleStep(bound, 2, -1), 0);
  assert.equal(shiftVisibleStep(bound, 2, 1), 3);

  const multi = deployWizardSteps(false);
  assert.deepEqual(multi, [0, 1, 2, 3]);
});

test('上下文指纹随正式模式、预览与目标变化', () => {
  const formalSingle = resolveEffectiveTarget(viewSingle, [nodeA], inactivePreview());
  const preview = { active: true, nodeId: 'node-b', source: 'explicit' };
  const previewTarget = resolveEffectiveTarget(viewSingle, [nodeA, nodeB], preview);
  const multi = resolveEffectiveTarget(viewMulti, [nodeA, nodeB], inactivePreview());

  const s1 = targetSignature(viewSingle, inactivePreview(), formalSingle);
  const s2 = targetSignature(viewSingle, preview, previewTarget);
  const s3 = targetSignature(viewMulti, inactivePreview(), multi);
  assert.notEqual(s1, s2);
  assert.notEqual(s1, s3);
  assert.equal(targetSignature(viewSingle, inactivePreview(), formalSingle), s1);

  // 同一目标 ID 的单节点↔预览上下文变化也必须产生不同指纹
  const samePreview = { active: true, nodeId: 'node-a', source: 'local' };
  const sameTarget = resolveEffectiveTarget(viewSingle, [nodeA], samePreview);
  assert.notEqual(
    s1,
    targetSignature(viewSingle, samePreview, sameTarget),
  );
});

/* ---------------------------- 网络类型规则 ---------------------------- */

test('只有 Docker 条目出现网络选项，旧插件按可用桥接兼容', () => {
  const docker = dockerGame({ networkModes: ['bridge', 'host'] });
  assert.deepEqual(gameNetworkModes(docker), ['bridge', 'host']);

  const legacy = dockerGame();
  assert.deepEqual(gameNetworkModes(legacy), ['bridge']);
  const legacyDecision = deployNetworkModeDecision(legacy, { mode: 'multi', preview: false });
  assert.equal(legacyDecision.legacyBridgeOnly, true);
  assert.equal(legacyDecision.defaultMode, 'bridge');

  const windows = dockerGame({ mode: 'pty', networkModes: undefined });
  assert.deepEqual(gameNetworkModes(windows), []);
  assert.deepEqual(deployNetworkModeDecision(windows, { mode: 'single', preview: true }).options, []);
});

test('默认网络按最新模式推导：单节点/预览 Host，正式多节点只用桥接，旧清单默认不自动选 Host', () => {
  const both = dockerGame({ networkModes: ['bridge', 'host'], defaultNetworkMode: 'bridge' });
  assert.equal(deployNetworkModeDecision(both, { mode: 'single', preview: true }).defaultMode, 'host');
  // 已知正式单节点优先 Host，不沿用清单读取时的 bridge 默认
  assert.equal(
    deployNetworkModeDecision(both, { mode: 'single', preview: false }).defaultMode,
    'host',
  );
  assert.equal(
    deployNetworkModeDecision(both, { mode: 'multi', preview: false }).defaultMode,
    'bridge',
  );

  // 陈旧默认交叉：清单默认 Host 也不能让正式多节点自动选 Host
  const staleHostDefault = dockerGame({
    networkModes: ['bridge', 'host'],
    defaultNetworkMode: 'host',
  });
  assert.equal(
    deployNetworkModeDecision(staleHostDefault, { mode: 'multi', preview: false }).defaultMode,
    'bridge',
  );
  assert.equal(
    deployNetworkModeDecision(staleHostDefault, { mode: 'single', preview: false }).defaultMode,
    'host',
  );
  assert.equal(
    deployNetworkModeDecision(staleHostDefault, { mode: 'single', preview: true }).defaultMode,
    'host',
  );

  // 只有正式模式未知时才使用服务端清单默认
  assert.equal(
    deployNetworkModeDecision(staleHostDefault, { preview: false }).defaultMode,
    'host',
  );
  const noDefault = dockerGame({ networkModes: ['bridge', 'host'] });
  assert.equal(
    deployNetworkModeDecision(noDefault, { mode: 'single', preview: false }).defaultMode,
    'host',
  );
  assert.equal(
    deployNetworkModeDecision(noDefault, { mode: 'multi', preview: false }).defaultMode,
    'bridge',
  );
  assert.equal(deployNetworkModeDecision(noDefault, { preview: false }).defaultMode, 'bridge');
});

test('正式多节点只有 Host 时不自动选，必须显式选择；预览与单节点可选 Host', () => {
  const hostOnly = dockerGame({ networkModes: ['host'] });
  const multi = deployNetworkModeDecision(hostOnly, { mode: 'multi', preview: false });
  assert.equal(multi.defaultMode, undefined);
  assert.equal(multi.requiresExplicitChoice, true);
  assert.match(validateNetworkMode(multi, ''), /请选择网络类型/);
  assert.equal(validateNetworkMode(multi, 'host'), undefined);
  assert.match(validateNetworkMode(multi, 'bridge'), /不支持/);

  const preview = deployNetworkModeDecision(hostOnly, { mode: 'multi', preview: true });
  assert.equal(preview.defaultMode, 'host');
  assert.equal(preview.requiresExplicitChoice, false);

  const single = deployNetworkModeDecision(hostOnly, { mode: 'single', preview: false });
  assert.equal(single.defaultMode, 'host');
});

test('网络提示说明 Host 直连与端口是说明、旧插件桥接、无桥接需显式选择', () => {
  assert.match(HOST_NETWORK_NOTICE, /不再生成 Docker 端口映射/);
  assert.match(HOST_NETWORK_NOTICE, /端口冲突/);
  assert.match(HOST_NETWORK_NOTICE, /防火墙/);
  assert.match(LEGACY_BRIDGE_NOTICE, /桥接网络（bridge）/);
  assert.match(NO_BRIDGE_NOTICE, /不自动替你选择/);
});

/* ------------------------ 提交载荷、校验与指纹 ------------------------ */

test('Docker 首次部署显式提交网络类型，非 Docker/Windows 不提交', () => {
  const both = dockerGame({ networkModes: ['bridge', 'host'] });
  const draft = baseDraft(both, { networkMode: 'host', preview: true, deploymentMode: 'single' });
  assert.equal(validateDeploymentDraft(draft), undefined);
  const built = buildDeploymentInput({
    ...draft,
    requestId: 'req-1',
    game: both,
  });
  assert.equal(built.payload.networkMode, 'host');

  const windowsDraft = baseDraft(
    dockerGame({ mode: 'pty' }),
    { networkMode: 'host', deploymentMode: 'single', nodeOs: 'windows', directory: 'D:\\GSM\\x' },
  );
  const windowsBuilt = buildDeploymentInput({ ...windowsDraft, requestId: 'req-2' });
  assert.equal(windowsBuilt.payload.networkMode, undefined);
});

test('正式多节点只有 Host 时未选择网络不能提交，显式 Host 可以提交', () => {
  const hostOnly = dockerGame({ networkModes: ['host'] });
  const missing = baseDraft(hostOnly, { networkMode: '' });
  assert.match(validateDeploymentDraft(missing), /请选择网络类型/);

  const chosen = baseDraft(hostOnly, { networkMode: 'host' });
  assert.equal(validateDeploymentDraft(chosen), undefined);
  const built = buildDeploymentInput({ ...chosen, requestId: 'req-3', game: hostOnly });
  assert.equal(built.payload.networkMode, 'host');
});

test('清单旧 default 不会让正式多节点自动 Host，单节点也不沿用旧 bridge', () => {
  const staleHost = dockerGame({
    networkModes: ['bridge', 'host'],
    defaultNetworkMode: 'host',
  });
  const multiDraft = baseDraft(staleHost, { deploymentMode: 'multi', networkMode: '' });
  assert.equal(validateDeploymentDraft(multiDraft), undefined);
  const multiBuilt = buildDeploymentInput({
    ...multiDraft,
    requestId: 'req-stale-multi',
    game: staleHost,
  });
  assert.equal(multiBuilt.payload.networkMode, 'bridge');

  const staleBridge = dockerGame({
    networkModes: ['bridge', 'host'],
    defaultNetworkMode: 'bridge',
  });
  const singleDraft = baseDraft(staleBridge, { deploymentMode: 'single', networkMode: '' });
  const singleBuilt = buildDeploymentInput({
    ...singleDraft,
    requestId: 'req-stale-single',
    game: staleBridge,
  });
  assert.equal(singleBuilt.payload.networkMode, 'host');
});

test('网络类型参与请求指纹：重试不会偷偷换网络', () => {
  const game = dockerGame({ networkModes: ['bridge', 'host'] });
  const first = buildDeploymentInput({
    ...baseDraft(game, { networkMode: 'bridge', preview: true, deploymentMode: 'single' }),
    requestId: 'req-4',
    game,
  }).payload;
  const second = { ...first, networkMode: 'host' };
  assert.notEqual(deploymentFingerprint(first), deploymentFingerprint(second));
  assert.equal(deploymentFingerprint(first), deploymentFingerprint({ ...first }));
});

test('旧节点提交 bridge 由后端转换，Web 仍显式带字段', () => {
  const legacy = dockerGame();
  const draft = baseDraft(legacy, { networkMode: 'bridge' });
  assert.equal(validateDeploymentDraft(draft), undefined);
  const built = buildDeploymentInput({ ...draft, requestId: 'req-5', game: legacy });
  assert.equal(built.payload.networkMode, 'bridge');
});

test('单节点与多节点共用默认启动命令：留空省略、改写显式提交', () => {
  const presetGame = dockerGame({ startCommand: './start.sh' });
  const fallbackGame = dockerGame({
    startCommand: 'bash -lc "exec ./start.sh"',
    usesCommandLineFallback: true,
  });
  for (const deploymentMode of ['single', 'multi']) {
    for (const game of [presetGame, fallbackGame]) {
      const draft = baseDraft(game, {
        startCommand: '  ',
        deploymentMode,
        networkMode: 'bridge',
      });
      assert.equal(validateDeploymentDraft(draft), undefined);
      const built = buildDeploymentInput({
        ...draft,
        requestId: `req-default-${deploymentMode}`,
        game,
      });
      assert.equal(built.error, undefined);
      assert.equal('startCommand' in (built.payload ?? {}), false);
    }

    const custom = baseDraft(presetGame, {
      startCommand: '  ./custom-start.sh --port 8211  ',
      deploymentMode,
      networkMode: 'bridge',
    });
    const builtCustom = buildDeploymentInput({
      ...custom,
      requestId: `req-custom-${deploymentMode}`,
      game: presetGame,
    });
    assert.equal(builtCustom.payload?.startCommand, './custom-start.sh --port 8211');

    const nul = buildDeploymentInput({
      ...custom,
      requestId: `req-nul-${deploymentMode}`,
      game: presetGame,
      startCommand: './custom-start.sh\0',
    });
    assert.match(nul.error ?? '', /空字符/);
    assert.equal(nul.payload, undefined);
  }
});
