/**
 * 完整发行包（一次上传、按节点候选确认）的纯逻辑与契约测试。
 * 用 Node 自带的测试运行器执行：npm run test:release。
 * 最后一组只在 api/openapi.json 已登记 release 接口时才核对方法，避免在后端落地前误报。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  RELEASE_PATH,
  agentUploadFile,
  buildReleaseSubmitPayload,
  canUploadStep,
  classifyReleaseSubmitStatus,
  clearReleaseSubmission,
  createReleaseConfirmationId,
  defaultReleaseSelection,
  isReleaseConfirmationId,
  isReleaseSelectionEmpty,
  isTerminalReleaseStatus,
  needsArchiveFile,
  normalizeReleaseConfirmationId,
  parseDistribution,
  parseDistributionSlice,
  parseReleaseOptions,
  parseReleaseRecord,
  readReleaseSubmission,
  releaseNodeSelectionState,
  releaseEmptyEnabledNodes,
  releaseOptionsFingerprint,
  releaseOptionsPath,
  releasePanelMeta,
  releasePluginMeta,
  releaseRetryDelay,
  releaseSelectionCounts,
  releaseSelectionKey,
  releaseScopedNodes,
  releaseStatusMeta,
  releaseStatusPath,
  releaseStepKindLabel,
  releaseStepStatusMeta,
  releaseSubmitNodes,
  releaseSubmitHint,
  releaseSubmitPath,
  releaseSummary,
  releaseVersionText,
  setReleaseNodeAllPlugins,
  setReleaseNodeEnabled,
  setReleasePanelSelected,
  setReleasePluginSelected,
  sliceArchive,
  sliceBoundsOf,
  stepDeadlineExpired,
  stepSliceKind,
  stepUploadPlan,
  stepsAwaitingUpload,
  storeReleaseSubmission,
  ticketFailureScope,
} from '../src/lib/releaseUpgrade.ts';

const ARCHIVE_SHA = 'a'.repeat(64);
const MAIN_SHA = 'b'.repeat(64);
const COMBO_SHA = 'c'.repeat(64);
const CONFIRMATION = '0123456789abcdef0123456789abcdef';
/** 契约规定 panel/plugin 的 snapshot 是 64 位小写十六进制摘要 */
const SNAP_PANEL = '1'.repeat(64);
const SNAP_PROCESS = '2'.repeat(64);
const SNAP_FILE = '3'.repeat(64);
const SNAP_PTY = '4'.repeat(64);

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    this.map.set(key, String(value));
  }

  removeItem(key) {
    this.map.delete(key);
  }
}

function useWindowStorage() {
  const storage = new MemoryStorage();
  globalThis.window = { sessionStorage: storage };
  return storage;
}

function optionsFixture(overrides = {}) {
  return {
    inspectionId: 'insp-1',
    archiveSha256: ARCHIVE_SHA,
    size: 40_000,
    main: { offset: 1_000, size: 30_000, sha256: MAIN_SHA },
    fileComponents: { offset: 31_000, size: 8_000, sha256: COMBO_SHA },
    panel: {
      currentVersion: '0.1.9',
      version: '0.2.0',
      available: true,
      defaultSelected: true,
      compatible: true,
      signatureStatus: 'verified',
      snapshot: SNAP_PANEL,
    },
    nodes: [
      {
        nodeId: 'node-a',
        name: '香港节点',
        os: 'linux',
        arch: 'x86_64',
        agentVersion: '0.8.0',
        plugins: [
          {
            id: 'process.native',
            version: '0.4.0',
            currentVersion: '0.3.1',
            eligible: true,
            operation: 'upgrade',
            defaultSelected: true,
            snapshot: SNAP_PROCESS,
          },
          {
            id: 'file.manager',
            version: '0.3.0',
            currentVersion: '0.3.0',
            eligible: true,
            operation: 'upgrade',
            defaultSelected: false,
            snapshot: SNAP_FILE,
          },
          {
            id: 'network.egress',
            version: '0.2.0',
            currentVersion: '0.2.0',
            eligible: false,
            reason: '节点不认识本次发行包的插件摘要',
            snapshot: '',
          },
        ],
      },
      {
        nodeId: 'node-b',
        name: 'Window 节点',
        os: 'windows',
        arch: 'x86_64',
        plugins: [
          {
            id: 'terminal.pty',
            version: '0.2.0',
            eligible: true,
            operation: 'install',
            defaultSelected: false,
            snapshot: SNAP_PTY,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function recordFixture(overrides = {}) {
  return {
    id: CONFIRMATION,
    inspectionId: 'insp-1',
    archiveSha256: ARCHIVE_SHA,
    size: 40_000,
    status: 'pending',
    main: { offset: 1_000, size: 30_000, sha256: MAIN_SHA },
    fileComponents: { offset: 31_000, size: 8_000, sha256: COMBO_SHA },
    steps: [
      {
        kind: 'plugins',
        nodeId: 'node-a',
        name: '香港节点',
        componentIds: ['process.native'],
        status: 'pending',
        batchId: 'batch-1',
      },
      {
        kind: 'fileComponents',
        nodeId: 'node-b',
        name: 'Window 节点',
        componentIds: ['file.manager', 'gsm-file-executor'],
        status: 'waiting',
      },
    ],
    ...overrides,
  };
}

test('路径与确认编号：沿用 system-upgrade 下的一致命名', () => {
  assert.equal(releaseOptionsPath('abc'), '/api/v1/system-upgrade/inspections/abc/release-options');
  assert.equal(releaseSubmitPath('abc'), '/api/v1/system-upgrade/inspections/abc/release');
  assert.equal(releaseStatusPath(CONFIRMATION), `${RELEASE_PATH}/${CONFIRMATION}`);
  assert.equal(releaseOptionsPath('a/b c'), '/api/v1/system-upgrade/inspections/a%2Fb%20c/release-options');

  // 确认编号与旧 node confirmation 同格式：32 位小写十六进制
  for (let index = 0; index < 5; index += 1) {
    const id = createReleaseConfirmationId();
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(isReleaseConfirmationId(id), true);
    assert.equal(isReleaseConfirmationId(id.toUpperCase()), true);
  }
  assert.equal(isReleaseConfirmationId('abc'), false);
  assert.equal(isReleaseConfirmationId(`${CONFIRMATION}0`), false);
});

test('子包区间解析：负偏移、零长度、非法摘要都视为不可用', () => {
  const good = { offset: 10, size: 20, sha256: MAIN_SHA.toUpperCase() };
  assert.deepEqual(parseDistributionSlice(good), { offset: 10, size: 20, sha256: MAIN_SHA });
  assert.equal(parseDistributionSlice({ ...good, offset: -1 }), undefined);
  assert.equal(parseDistributionSlice({ ...good, size: 0 }), undefined);
  assert.equal(parseDistributionSlice({ ...good, size: 1.5 }), undefined);
  assert.equal(parseDistributionSlice({ ...good, sha256: 'zz' }), undefined);

  assert.deepEqual(parseDistribution({ main: good })?.main.sha256, MAIN_SHA);
  assert.equal(parseDistribution({ main: good, fileComponents: { offset: 0 } }), undefined);
  assert.equal(parseDistribution({}), undefined);
  // 旧包没有 distribution
  assert.equal(parseDistribution(undefined), undefined);
});

test('候选解析：eligible 项必须带快照，缺编号或摘要整份不可用', () => {
  const parsed = parseReleaseOptions(optionsFixture());
  assert.ok(parsed);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.nodes[0].plugins.length, 3);
  assert.equal(parsed.nodes[0].plugins[2].eligible, false);
  assert.equal(parsed.nodes[0].plugins[1].defaultSelected, false);
  assert.equal(parsed.fileComponents?.sha256, COMBO_SHA);

  // 可勾选却没有快照：无法证明提交的是预检看到的那一版
  const noSnapshot = optionsFixture();
  delete noSnapshot.nodes[0].plugins[0].snapshot;
  assert.equal(parseReleaseOptions(noSnapshot), undefined);

  // 不可勾选项允许没有快照
  const ineligibleNoSnapshot = optionsFixture();
  delete ineligibleNoSnapshot.nodes[0].plugins[2].snapshot;
  delete ineligibleNoSnapshot.nodes[0].plugins[2].eligible;
  assert.ok(parseReleaseOptions(ineligibleNoSnapshot));

  assert.equal(parseReleaseOptions({ ...optionsFixture(), inspectionId: '' }), undefined);
  assert.equal(parseReleaseOptions({ ...optionsFixture(), archiveSha256: 'short' }), undefined);
  assert.equal(parseReleaseOptions({ ...optionsFixture(), size: 0 }), undefined);
  assert.equal(parseReleaseOptions({ ...optionsFixture(), main: undefined }), undefined);
  assert.equal(parseReleaseOptions({ ...optionsFixture(), panel: undefined }), undefined);
  assert.equal(parseReleaseOptions({ ...optionsFixture(), nodes: 'x' }), undefined);
  // 面板可更新却没有快照同样不可用
  const panelNoSnapshot = optionsFixture();
  delete panelNoSnapshot.panel.snapshot;
  assert.equal(parseReleaseOptions(panelNoSnapshot), undefined);
  // 没有节点插件候选仍是合法响应
  assert.ok(parseReleaseOptions(optionsFixture({ nodes: [] })));
});

test('多节点默认不纳入任何节点：节点插件一律不预选，面板仍按后端默认勾选', () => {
  const options = parseReleaseOptions(optionsFixture());
  // 这台节点存在后端判定的默认插件，仍然不预选
  assert.equal(options.nodes[0].plugins.some((plugin) => plugin.defaultSelected), true);

  const selection = defaultReleaseSelection(options);
  assert.equal(selection.panel, true);
  assert.deepEqual(selection.enabledNodes, []);
  assert.deepEqual(selection.plugins, {});
  assert.deepEqual(releaseSubmitNodes(options, selection), []);
  // 只有面板一个目标，没有任何节点目标
  assert.deepEqual(releaseSelectionCounts(selection, options), {
    panel: true,
    nodes: 0,
    plugins: 0,
    emptyNodes: 0,
    targets: 1,
  });
  // 取消面板后就是完全空的提交
  assert.equal(isReleaseSelectionEmpty({ ...selection, panel: false }, options), true);

  const panelUnavailable = parseReleaseOptions(
    optionsFixture({
      panel: { ...optionsFixture().panel, available: false, defaultSelected: true, compatible: false },
    }),
  );
  assert.equal(defaultReleaseSelection(panelUnavailable).panel, false);

  // 当前版本更高（后端给出 available=false / defaultSelected=false）时不预选
  const stale = parseReleaseOptions(
    optionsFixture({
      panel: { ...optionsFixture().panel, available: false, defaultSelected: false },
    }),
  );
  assert.equal(defaultReleaseSelection(stale).panel, false);
  assert.equal(releasePanelMeta(stale.panel).label, '不可更新');
  // 只是旧版本、仍兼容：中性灰；不兼容才用红色
  assert.equal(releasePanelMeta(stale.panel).tone, 'grey');
  const incompatible = parseReleaseOptions(
    optionsFixture({ panel: { ...optionsFixture().panel, available: false, compatible: false } }),
  );
  assert.equal(releasePanelMeta(incompatible.panel).tone, 'red');
});

test('单节点共享模式：默认纳入唯一目标并预填它的默认插件', () => {
  const options = parseReleaseOptions(optionsFixture());
  const selection = defaultReleaseSelection(options, { lockedNodeId: 'node-a' });
  assert.deepEqual(selection.enabledNodes, ['node-a']);
  assert.deepEqual(selection.plugins['node-a'], ['process.native']);
  assert.equal(selection.panel, true);
  assert.deepEqual(releaseSubmitNodes(options, selection), [
    { nodeId: 'node-a', plugins: [{ id: 'process.native', snapshot: SNAP_PROCESS }] },
  ]);

  // 绑定的目标不在候选里时不猜：不启用任何节点
  const missing = defaultReleaseSelection(options, { lockedNodeId: 'node-x' });
  assert.deepEqual(missing.enabledNodes, []);
  assert.deepEqual(missing.plugins, {});
});

test('启用节点只带默认插件：首装、同版必须由用户手动勾选', () => {
  const options = parseReleaseOptions(optionsFixture());
  const initial = defaultReleaseSelection(options);

  // node-b 只有首装候选：启用它也不会带出任何插件
  const enabledB = setReleaseNodeEnabled(options, initial, 'node-b', true);
  assert.deepEqual(enabledB.enabledNodes, ['node-b']);
  assert.deepEqual(enabledB.plugins, {});
  assert.deepEqual(releaseSubmitNodes(options, enabledB), []);
  assert.deepEqual(releaseEmptyEnabledNodes(enabledB, options), ['Window 节点']);

  // 启用 node-a 只填它的默认插件（不含同版 file.manager、不含不可选的 network.egress）
  const enabledA = setReleaseNodeEnabled(options, initial, 'node-a', true);
  assert.deepEqual(enabledA.plugins['node-a'], ['process.native']);
  assert.deepEqual(releaseSubmitNodes(options, enabledA), [
    { nodeId: 'node-a', plugins: [{ id: 'process.native', snapshot: SNAP_PROCESS }] },
  ]);

  // 手动勾首装项：自动纳入该节点，且只带这一项
  const manual = setReleasePluginSelected(options, initial, 'node-b', 'terminal.pty', true);
  assert.deepEqual(manual.enabledNodes, ['node-b']);
  assert.deepEqual(manual.plugins['node-b'], ['terminal.pty']);

  // 手动勾同版项
  const sameVersion = setReleasePluginSelected(options, enabledA, 'node-a', 'file.manager', true);
  assert.deepEqual(sameVersion.plugins['node-a'], ['process.native', 'file.manager']);

  // 不可勾选的不接受
  const blocked = setReleasePluginSelected(options, enabledA, 'node-a', 'network.egress', true);
  assert.equal(blocked, enabledA);

  // 取消启用会清掉该节点插件
  const disabled = setReleaseNodeEnabled(options, sameVersion, 'node-a', false);
  assert.deepEqual(disabled.enabledNodes, []);
  assert.equal(disabled.plugins['node-a'], undefined);

  // 显式「全部可选插件」是与启用开关分开的动作，才包含首装与同版
  const all = setReleaseNodeAllPlugins(options, initial, 'node-a', true);
  assert.deepEqual(all.plugins['node-a'], ['process.native', 'file.manager']);
  assert.deepEqual(all.enabledNodes, ['node-a']);
  const clearedAll = setReleaseNodeAllPlugins(options, all, 'node-a', false);
  assert.equal(clearedAll.plugins['node-a'], undefined);
  assert.deepEqual(clearedAll.enabledNodes, ['node-a'], '清空插件不会取消节点启用');

  assert.equal(releaseNodeSelectionState(initial, options.nodes[0]), 'none');
  assert.equal(releaseNodeSelectionState(enabledA, options.nodes[0]), 'some');
  assert.equal(releaseNodeSelectionState(all, options.nodes[0]), 'all');
});

test('两个节点均有默认插件：初始 nodes=[]，启用一个只含它的默认，再人工勾其他', () => {
  // 让 node-b 也有一个后端判定的默认升级项
  const bothDefault = optionsFixture({
    nodes: [
      optionsFixture().nodes[0],
      {
        ...optionsFixture().nodes[1],
        plugins: [
          {
            id: 'terminal.pty',
            version: '0.2.0',
            currentVersion: '0.1.0',
            eligible: true,
            operation: 'upgrade',
            defaultSelected: true,
            snapshot: SNAP_PTY,
          },
        ],
      },
    ],
  });
  const options = parseReleaseOptions(bothDefault);
  const initial = defaultReleaseSelection(options);
  assert.deepEqual(releaseSubmitNodes(options, initial), [], '初始不提交任何节点');

  const enabledB = setReleaseNodeEnabled(options, initial, 'node-b', true);
  assert.deepEqual(releaseSubmitNodes(options, enabledB), [
    { nodeId: 'node-b', plugins: [{ id: 'terminal.pty', snapshot: SNAP_PTY }] },
  ]);

  // 再启用 node-a 并人工勾一个非默认的同版插件
  const enabledA = setReleaseNodeEnabled(options, enabledB, 'node-a', true);
  const manual = setReleasePluginSelected(options, enabledA, 'node-a', 'file.manager', true);
  assert.deepEqual(releaseSubmitNodes(options, manual), [
    {
      nodeId: 'node-a',
      plugins: [
        { id: 'process.native', snapshot: SNAP_PROCESS },
        { id: 'file.manager', snapshot: SNAP_FILE },
      ],
    },
    { nodeId: 'node-b', plugins: [{ id: 'terminal.pty', snapshot: SNAP_PTY }] },
  ]);

  const built = buildReleaseSubmitPayload(options, manual, CONFIRMATION);
  assert.equal(built.ok, true);
  assert.equal(built.payload.nodes.length, 2);
  assert.equal(built.payload.panelSnapshot, SNAP_PANEL);
});

test('面板勾选：不可更新时不允许勾上', () => {
  const options = parseReleaseOptions(optionsFixture());
  const off = setReleasePanelSelected(
    options,
    { panel: true, enabledNodes: [], plugins: {} },
    false,
  );
  assert.equal(off.panel, false);
  const unavailable = parseReleaseOptions(
    optionsFixture({ panel: { ...optionsFixture().panel, available: false } }),
  );
  assert.equal(
    setReleasePanelSelected(unavailable, { panel: false, enabledNodes: [], plugins: {} }, true).panel,
    false,
  );
});

test('计数与选择指纹：只统计已启用且仍可勾选的插件', () => {
  const options = parseReleaseOptions(optionsFixture());
  const selection = {
    panel: true,
    enabledNodes: ['node-a'],
    plugins: { 'node-a': ['process.native', 'network.egress'] },
  };
  assert.deepEqual(releaseSelectionCounts(selection, options), {
    panel: true,
    nodes: 1,
    plugins: 1,
    emptyNodes: 0,
    targets: 2,
  });
  // 未启用的节点即使用户先前勾过插件也不计入提交
  assert.deepEqual(
    releaseSelectionCounts(
      { panel: false, enabledNodes: [], plugins: { 'node-a': ['process.native'] } },
      options,
    ),
    { panel: false, nodes: 0, plugins: 0, emptyNodes: 0, targets: 0 },
  );
  // 只启用节点、没有插件：计为「已纳入但空」
  assert.deepEqual(
    releaseSelectionCounts({ panel: false, enabledNodes: ['node-a'], plugins: {} }, options),
    { panel: false, nodes: 0, plugins: 0, emptyNodes: 1, targets: 0 },
  );
  assert.equal(
    releaseSelectionKey({ panel: true, enabledNodes: ['node-a'], plugins: { 'node-a': ['b', 'a'] } }),
    releaseSelectionKey({ panel: true, enabledNodes: ['node-a'], plugins: { 'node-a': ['a', 'b'] } }),
  );
  assert.notEqual(
    releaseSelectionKey({ panel: true, enabledNodes: [], plugins: {} }),
    releaseSelectionKey({ panel: false, enabledNodes: [], plugins: {} }),
  );
  assert.notEqual(
    releaseSelectionKey({ panel: false, enabledNodes: ['node-a'], plugins: {} }),
    releaseSelectionKey({ panel: false, enabledNodes: [], plugins: {} }),
    '启用节点本身也进入指纹',
  );
  assert.equal(
    isReleaseSelectionEmpty({ panel: false, enabledNodes: [], plugins: { 'node-a': [] } }, options),
    true,
  );
  assert.equal(
    isReleaseSelectionEmpty({ panel: false, enabledNodes: ['node-a'], plugins: {} }, options),
    true,
    '只启用节点、没有插件时不算有目标',
  );
});

test('提交体：只带勾选项与原顺序，面板未勾选时省略 panelSnapshot', () => {
  const options = parseReleaseOptions(optionsFixture());
  const selection = {
    panel: true,
    enabledNodes: ['node-b', 'node-a'],
    plugins: { 'node-b': ['terminal.pty'], 'node-a': ['file.manager', 'process.native'] },
  };
  const built = buildReleaseSubmitPayload(options, selection, CONFIRMATION);
  assert.equal(built.ok, true);
  assert.deepEqual(built.payload, {
    confirmationId: CONFIRMATION,
    archiveSha256: ARCHIVE_SHA,
    nodes: [
      {
        nodeId: 'node-a',
        plugins: [
          { id: 'process.native', snapshot: SNAP_PROCESS },
          { id: 'file.manager', snapshot: SNAP_FILE },
        ],
      },
      { nodeId: 'node-b', plugins: [{ id: 'terminal.pty', snapshot: SNAP_PTY }] },
    ],
    panelSnapshot: SNAP_PANEL,
  });

  const nodeOnly = buildReleaseSubmitPayload(
    options,
    { panel: false, enabledNodes: ['node-a'], plugins: { 'node-a': ['process.native'] } },
    CONFIRMATION,
  );
  assert.equal(nodeOnly.ok, true);
  assert.equal('panelSnapshot' in nodeOnly.payload, false);
  assert.equal(nodeOnly.payload.nodes.length, 1);

  // 只有面板、没有节点时 nodes 为空数组
  const panelOnly = buildReleaseSubmitPayload(
    options,
    { panel: true, enabledNodes: [], plugins: {} },
    CONFIRMATION,
  );
  assert.equal(panelOnly.ok, true);
  assert.deepEqual(panelOnly.payload.nodes, []);

  // 只启用节点、没有勾插件：不提交，并点名是哪台节点
  assert.match(
    buildReleaseSubmitPayload(
      options,
      { panel: false, enabledNodes: ['node-b'], plugins: {} },
      CONFIRMATION,
    ).reason,
    /Window 节点.*已纳入本次升级，但还没有勾选任何插件/,
  );
  assert.match(
    buildReleaseSubmitPayload(
      options,
      { panel: false, enabledNodes: [], plugins: {} },
      CONFIRMATION,
    ).reason,
    /还没有勾选任何目标/,
  );
  assert.match(
    buildReleaseSubmitPayload(
      options,
      { panel: true, enabledNodes: [], plugins: {} },
      'short',
    ).reason,
    /确认编号/,
  );
  assert.match(
    buildReleaseSubmitPayload(
      options,
      { panel: true, enabledNodes: ['node-a'], plugins: { 'node-a': ['network.egress'] } },
      CONFIRMATION,
    ).reason,
    /不可勾选/,
  );
  assert.match(
    buildReleaseSubmitPayload(undefined, { panel: true, enabledNodes: [], plugins: {} }, CONFIRMATION)
      .reason,
    /候选清单/,
  );
});

test('回执解析：阶段状态、编号与面板交接可选', () => {
  const parsed = parseReleaseRecord(recordFixture());
  assert.ok(parsed);
  assert.equal(parsed.steps.length, 2);
  assert.equal(parsed.steps[0].kind, 'plugins');
  assert.equal(parsed.steps[1].kind, 'fileComponents');
  assert.equal(parsed.panel, undefined);

  const withPanel = parseReleaseRecord(
    recordFixture({ panel: { version: '0.2.0', status: 'succeeded', message: '已重启' } }),
  );
  assert.equal(withPanel.panel.version, '0.2.0');

  const uploading = parseReleaseRecord(
    recordFixture({
      steps: [{ ...recordFixture().steps[0], status: 'uploading', uploadId: 'f'.repeat(32) }],
    }),
  );
  assert.equal(uploading.steps[0].status, 'uploading');

  assert.equal(parseReleaseRecord(recordFixture({ id: '' })), undefined);
  assert.equal(parseReleaseRecord(recordFixture({ status: '' })), undefined);
  assert.equal(parseReleaseRecord(recordFixture({ main: undefined })), undefined);
  assert.equal(parseReleaseRecord(recordFixture({ archiveSha256: 'x' })), undefined);
  assert.equal(
    parseReleaseRecord(recordFixture({ steps: [{ ...recordFixture().steps[0], kind: 'other' }] })),
    undefined,
  );
  assert.equal(parseReleaseRecord(recordFixture({ fileComponents: { offset: -5 } })), undefined);
});

test('上传资格：只对未领票、未过期且已到阶段的节点上传', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const step = recordFixture().steps[0];
  assert.equal(canUploadStep(step, now), true);
  assert.equal(canUploadStep({ ...step, uploadId: 'x' }, now), false);
  assert.equal(canUploadStep({ ...step, batchId: '' }, now), false);
  assert.equal(canUploadStep({ ...step, status: 'uploading' }, now), false);
  assert.equal(canUploadStep({ ...step, status: 'waiting' }, now), false);
  assert.equal(canUploadStep({ ...step, status: 'succeeded' }, now), false);
  assert.equal(
    canUploadStep({ ...step, deadline: '2025-12-31T23:59:59Z' }, now),
    false,
    '已过期不再上传',
  );
  assert.equal(canUploadStep({ ...step, deadline: '2026-01-02T00:00:00Z' }, now), true);
  // 时间无法解析时交给票据接口判时效，不在页面猜
  assert.equal(canUploadStep({ ...step, deadline: 'not-a-date' }, now), true);
  assert.equal(stepDeadlineExpired({ ...step, deadline: '2025-12-31T23:59:59Z' }, now), true);
  assert.equal(stepDeadlineExpired({ ...step, deadline: 'not-a-date' }, now), false);

  const record = parseReleaseRecord(
    recordFixture({
      steps: [
        recordFixture().steps[0],
        { ...recordFixture().steps[1], status: 'pending', batchId: 'batch-2' },
      ],
    }),
  );
  assert.equal(stepsAwaitingUpload(record, now).length, 2);
  assert.equal(needsArchiveFile(record, now), true);
});

test('切片：按区间取原字节，越界拒绝且不截断', () => {
  const slice = { offset: 1_000, size: 30_000, sha256: MAIN_SHA };
  assert.deepEqual(sliceBoundsOf(slice, 40_000), { start: 1_000, end: 31_000 });
  assert.equal(sliceBoundsOf(slice, 20_000), undefined, '越过文件末尾不可切片');
  assert.equal(sliceBoundsOf(slice, 0), undefined);
  assert.equal(sliceBoundsOf({ ...slice, size: 0 }, 40_000), undefined);

  const archive = new Blob([new Uint8Array(40_000)]);
  const cut = sliceArchive(archive, slice);
  assert.equal(cut.size, 30_000);
  assert.equal(sliceArchive(archive, { ...slice, offset: 39_000 }), undefined);
});

test('阶段上传计划：插件用 main，文件组合用组合子包', () => {
  const options = parseReleaseOptions(optionsFixture());
  const record = parseReleaseRecord(recordFixture());
  const archive = new Blob([new Uint8Array(40_000)]);

  assert.equal(stepSliceKind(record.steps[0]), 'main');
  assert.equal(stepSliceKind(record.steps[1]), 'fileComponents');

  const mainPlan = stepUploadPlan(record, record.steps[0], archive);
  assert.equal(mainPlan.ok, true);
  assert.equal(mainPlan.plan.blob.size, 30_000);
  assert.equal(mainPlan.plan.sha256, MAIN_SHA);
  assert.equal(mainPlan.plan.alreadySliced, false);

  const comboPlan = stepUploadPlan(record, record.steps[1], archive);
  assert.equal(comboPlan.ok, true);
  assert.equal(comboPlan.plan.blob.size, 8_000);
  assert.equal(comboPlan.plan.sha256, COMBO_SHA);

  // 已经是同一子包时不再二次切片
  const sliced = new Blob([new Uint8Array(options.main.size)]);
  const reuse = stepUploadPlan(record, record.steps[0], sliced);
  assert.equal(reuse.ok, true);
  assert.equal(reuse.plan.alreadySliced, true);
  assert.equal(reuse.plan.blob, sliced);

  // 文件比区间还小：拒绝并说明重新选择原包
  const tiny = new Blob([new Uint8Array(100)]);
  const outOfRange = stepUploadPlan(record, record.steps[0], tiny);
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.reason, /重新选择/);

  // 包内没有文件组件组合子包时明确拒绝该阶段
  const noCombo = parseReleaseRecord(recordFixture({ fileComponents: undefined }));
  const missing = stepUploadPlan(noCombo, noCombo.steps[1], archive);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /本机安装入口/);
});

test('Agent 本体：节点收到 main 切片，旧包沿用整包摘要', () => {
  const distribution = parseDistribution({
    main: { offset: 2_000, size: 20_000, sha256: MAIN_SHA },
    fileComponents: { offset: 22_000, size: 8_000, sha256: COMBO_SHA },
  });
  const archiveBytes = new Uint8Array(40_000);
  const archive = new File([archiveBytes], 'gsm-release.zip', { type: 'application/zip' });
  const prepared = agentUploadFile(archive, distribution, ARCHIVE_SHA);
  assert.equal('reason' in prepared, false);
  assert.equal(prepared.size, 20_000);
  assert.equal(prepared.sha256, MAIN_SHA);
  assert.equal(prepared.sliced, true);
  assert.equal(prepared.file.size, 20_000);
  assert.match(prepared.file.name, /main-slice/);

  const alreadySliced = new File([new Uint8Array(20_000)], 'gsm-main.zip');
  const reuse = agentUploadFile(alreadySliced, distribution, ARCHIVE_SHA);
  assert.equal(reuse.sliced, false);
  assert.equal(reuse.file, alreadySliced);

  // 旧包（无 distribution）沿用整包摘要
  const legacy = agentUploadFile(archive, undefined, ARCHIVE_SHA);
  assert.equal(legacy.sliced, false);
  assert.equal(legacy.sha256, ARCHIVE_SHA);
  assert.equal(agentUploadFile(archive, undefined, 'bad').reason !== undefined, true);

  // 文件比记录还小：拒绝，让用户重新选择原包
  const small = new File([new Uint8Array(1_000)], 'x.zip');
  assert.match(agentUploadFile(small, distribution, ARCHIVE_SHA).reason, /重新选择/);
});

test('状态口径：中文名、配色、终态与退避', () => {
  assert.equal(releaseStatusMeta('pending').label, '进行中');
  assert.equal(releaseStatusMeta('succeeded').tone, 'green');
  assert.equal(releaseStatusMeta('failed').tone, 'red');
  assert.equal(releaseStatusMeta('needsReview').tone, 'amber');
  // 未识别状态原样显示，不推测结果
  assert.deepEqual(
    { label: releaseStatusMeta('paused').label, tone: releaseStatusMeta('paused').tone },
    { label: 'paused', tone: 'grey' },
  );
  assert.equal(isTerminalReleaseStatus('succeeded'), true);
  assert.equal(isTerminalReleaseStatus('needsreview'), true);
  assert.equal(isTerminalReleaseStatus('pending'), false);

  assert.equal(releaseStepStatusMeta('pending').label, '等待浏览器上传');
  assert.equal(releaseStepStatusMeta('uploading').label, '正在接收上传');
  assert.equal(releaseStepStatusMeta('waiting').tone, 'grey');
  assert.equal(releaseStepStatusMeta('preparing').tone, 'blue');
  assert.equal(releaseStepStatusMeta('updated').label, '已更新');
  assert.equal(releaseStepStatusMeta('alreadyCurrent').label, '已是该版本');
  assert.equal(releaseStepStatusMeta('rolledBack').label, '已回退');
  assert.equal(releaseStepStatusMeta('需要人工').label, '需要人工');
  assert.equal(releaseStepKindLabel('plugins'), '节点插件');
  assert.equal(releaseStepKindLabel('fileComponents'), '文件组件组合');

  assert.equal(releasePluginMeta({ eligible: true, operation: 'upgrade' }).label, '可升级');
  assert.equal(releasePluginMeta({ eligible: true, operation: 'install' }).label, '可安装');
  assert.equal(releasePluginMeta({ eligible: false }).tone, 'grey');
  assert.equal(releaseVersionText('0.1.0', '0.2.0'), '0.1.0 → 0.2.0');
  assert.equal(releaseVersionText('', '0.2.0'), '0.2.0');
  assert.equal(releaseVersionText('0.2.0', '0.2.0'), '0.2.0');

  assert.equal(releaseRetryDelay(0), undefined);
  assert.ok(releaseRetryDelay(1) > 0);
  assert.equal(releaseRetryDelay(30), undefined);

  assert.match(releaseSubmitHint(403), /超级管理/);
  assert.equal(classifyReleaseSubmitStatus(409), 'rejected');
  assert.equal(classifyReleaseSubmitStatus(500), 'uncertain');
  assert.equal(classifyReleaseSubmitStatus(0), 'uncertain');
});

test('回执摘要：按阶段状态归类，不把未知当成功', () => {
  const record = parseReleaseRecord(
    recordFixture({
      steps: [
        { ...recordFixture().steps[0], status: 'succeeded' },
        { ...recordFixture().steps[1], status: 'failed' },
        { ...recordFixture().steps[1], nodeId: 'node-c', status: 'pending', batchId: 'b3' },
        { ...recordFixture().steps[1], nodeId: 'node-d', status: 'needsReview' },
        { ...recordFixture().steps[1], nodeId: 'node-e', status: 'waiting' },
        { ...recordFixture().steps[1], nodeId: 'node-f', status: 'preparing' },
        { ...recordFixture().steps[1], nodeId: 'node-g', status: 'updated' },
        { ...recordFixture().steps[1], nodeId: 'node-h', status: 'notSubmitted' },
      ],
      panel: { version: '0.2.0', status: 'waiting' },
    }),
  );
  const summary = releaseSummary(record);
  assert.equal(summary.total, 8);
  assert.equal(summary.succeeded, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.pendingUpload, 1);
  assert.equal(summary.needsReview, 1);
  assert.equal(summary.waiting, 2);
  assert.equal(summary.active, 1);
  assert.equal(summary.panelStatus, 'waiting');
});

test('候选指纹：版本或快照变化才算变化，节点名变化不重置勾选', () => {
  const base = parseReleaseOptions(optionsFixture());
  const renamed = parseReleaseOptions(
    optionsFixture({
      nodes: [
        { ...optionsFixture().nodes[0], name: '改名后的节点' },
        optionsFixture().nodes[1],
      ],
    }),
  );
  assert.equal(releaseOptionsFingerprint(base), releaseOptionsFingerprint(renamed));

  const bumped = parseReleaseOptions(
    optionsFixture({
      nodes: [
        {
          ...optionsFixture().nodes[0],
          plugins: [
            { ...optionsFixture().nodes[0].plugins[0], version: '0.5.0', snapshot: 'e'.repeat(64) },
            ...optionsFixture().nodes[0].plugins.slice(1),
          ],
        },
        optionsFixture().nodes[1],
      ],
    }),
  );
  assert.notEqual(releaseOptionsFingerprint(base), releaseOptionsFingerprint(bumped));
});

test('候选指纹绑定共享模式目标：上下文晚到或模式切换必须重算默认勾选', () => {
  const base = parseReleaseOptions(optionsFixture());
  const renamed = parseReleaseOptions(
    optionsFixture({
      nodes: [
        { ...optionsFixture().nodes[0], name: '改名后的节点' },
        optionsFixture().nodes[1],
      ],
    }),
  );

  // 同一份候选：多节点与单节点（绑定 node-a）的指纹必须不同，否则旧指纹会短路掉重算
  assert.notEqual(
    releaseOptionsFingerprint(base, { lockedNodeId: undefined }),
    releaseOptionsFingerprint(base, { lockedNodeId: 'node-a' }),
  );
  assert.notEqual(
    releaseOptionsFingerprint(base, { lockedNodeId: 'node-a' }),
    releaseOptionsFingerprint(base, { lockedNodeId: 'node-b' }),
  );
  // 目标没变、只是节点名变了：仍视为同一份依据，不能因为改名重置用户勾选
  assert.equal(
    releaseOptionsFingerprint(base, { lockedNodeId: 'node-a' }),
    releaseOptionsFingerprint(renamed, { lockedNodeId: 'node-a' }),
  );
  // 空白目标等价于多节点
  assert.equal(
    releaseOptionsFingerprint(base, { lockedNodeId: '  ' }),
    releaseOptionsFingerprint(base),
  );

  // 与默认勾选同源：范围变了，默认选择也随之不同
  assert.deepEqual(defaultReleaseSelection(base, { lockedNodeId: undefined }).enabledNodes, []);
  assert.deepEqual(
    defaultReleaseSelection(base, { lockedNodeId: 'node-a' }).plugins['node-a'],
    ['process.native'],
  );
});

test('本地恢复记录：编号与摘要都要合法，损坏内容安全降级', () => {
  const storage = useWindowStorage();
  const record = {
    confirmationId: CONFIRMATION,
    inspectionId: 'insp-1',
    archiveSha256: ARCHIVE_SHA,
    size: 40_000,
    createdAt: 1,
  };
  storeReleaseSubmission(record);
  assert.deepEqual(readReleaseSubmission(), record);
  clearReleaseSubmission();
  assert.equal(readReleaseSubmission(), undefined);

  storage.setItem('gsm.system-upgrade.release', '{"confirmationId":"x"}');
  assert.equal(readReleaseSubmission(), undefined);
  storage.setItem('gsm.system-upgrade.release', 'not json');
  assert.equal(readReleaseSubmission(), undefined);
  storage.setItem('gsm.system-upgrade.release', JSON.stringify({ ...record, archiveSha256: 'abc' }));
  assert.equal(readReleaseSubmission(), undefined);

  // 存储被禁用时读写都不抛错
  globalThis.window = {
    sessionStorage: {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
      removeItem() {
        throw new Error('denied');
      },
    },
  };
  storeReleaseSubmission(record);
  assert.equal(readReleaseSubmission(), undefined);
  clearReleaseSubmission();
});

test('真实契约：三条 release 路径、字段名与快照格式和 api/openapi.json 一致', () => {
  const doc = JSON.parse(readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'));
  const paths = doc.paths ?? {};
  const optionsEntry = paths['/api/v1/system-upgrade/inspections/{inspectionID}/release-options'];
  const submitEntry = paths['/api/v1/system-upgrade/inspections/{inspectionID}/release'];
  const statusEntry = paths['/api/v1/system-upgrade/releases/{confirmationID}'];
  assert.ok(optionsEntry?.get, 'release-options 应为 GET');
  assert.ok(submitEntry?.post, 'release 应为 POST');
  assert.ok(statusEntry?.get, 'releases/{confirmationID} 应为 GET');

  // operationId 与 MCP/后端登记一致，前端不再另起名字
  assert.equal(optionsEntry.get.operationId, 'getReleaseUpgradeOptions');
  assert.equal(submitEntry.post.operationId, 'submitReleaseUpgrade');
  assert.equal(statusEntry.get.operationId, 'getReleaseUpgrade');

  // 回执路径参数在路径项上声明，编号格式与前端确认编号一致
  const idParam = (statusEntry.parameters ?? []).find((item) => item.name === 'confirmationID');
  assert.ok(idParam, '回执路径应声明 confirmationID');
  assert.equal(idParam.required, true);
  assert.equal(idParam.schema?.pattern, '^[0-9a-f]{32}$');

  const schemas = doc.components?.schemas ?? {};
  const slice = schemas.ReleaseArchiveSlice;
  assert.deepEqual([...slice.required].sort(), ['offset', 'sha256', 'size']);
  assert.equal(slice.properties.offset.minimum, 0);
  assert.equal(slice.properties.size.minimum, 1);
  assert.equal(slice.properties.sha256.pattern, '^[0-9a-f]{64}$');

  const options = schemas.ReleaseUpgradeOptions;
  assert.deepEqual([...options.required].sort(), [
    'archiveSha256',
    'inspectionId',
    'main',
    'nodes',
    'panel',
    'size',
  ]);
  // 面板快照只是字符串，插件快照才是摘要
  assert.equal(options.properties.panel.properties.snapshot.type, 'string');
  const pluginSchema = options.properties.nodes.items.properties.plugins.items;
  assert.deepEqual([...pluginSchema.required].sort(), [
    'defaultSelected',
    'eligible',
    'id',
    'snapshot',
    'version',
  ]);
  assert.deepEqual(pluginSchema.properties.operation.enum, ['install', 'upgrade']);
  assert.equal(pluginSchema.properties.snapshot.type, 'string');

  const confirmation = schemas.ReleaseUpgradeConfirmation;
  assert.deepEqual([...confirmation.required].sort(), [
    'archiveSha256',
    'confirmationId',
    'nodes',
  ]);
  assert.equal(confirmation.properties.confirmationId.pattern, '^[0-9a-f]{32}$');
  assert.equal(confirmation.properties.panelSnapshot.pattern, '^[0-9a-f]{64}$');
  const submittedPlugin = confirmation.properties.nodes.items.properties.plugins.items;
  assert.deepEqual([...submittedPlugin.required].sort(), ['id', 'snapshot']);
  assert.equal(submittedPlugin.properties.snapshot.pattern, '^[0-9a-f]{64}$');
  assert.equal(confirmation.properties.nodes.items.additionalProperties, false);

  const receipt = schemas.ReleaseUpgradeReceipt;
  assert.deepEqual([...receipt.required].sort(), [
    'archiveSha256',
    'id',
    'inspectionId',
    'main',
    'size',
    'status',
    'steps',
  ]);
  assert.deepEqual(receipt.properties.status.enum, ['pending', 'succeeded', 'failed', 'needsReview']);
  assert.deepEqual(receipt.properties.steps.items.properties.kind.enum, ['plugins', 'fileComponents']);
  assert.equal(receipt.properties.steps.items.properties.deadline.format, 'date-time');
  // 契约里任务编号是字符串；前端按字符串展示，不按数字推断
  assert.equal(receipt.properties.steps.items.properties.applyTaskId.type, 'string');

  // 预检结果上的 distribution 才代表外层完整包
  const inspection = schemas.SystemUpgradeInspectionResult;
  assert.ok(inspection, '应存在预检结果 schema');
  assert.equal(inspection.properties.distribution.$ref, '#/components/schemas/ReleaseDistribution');
});

test('源码核验：完整发行包只走一次提交，回执页只读并按区间切片上传', () => {
  const page = readFileSync(new URL('../src/pages/system-upgrade/UpgradePage.tsx', import.meta.url), 'utf8');
  const detail = readFileSync(new URL('../src/pages/system-upgrade/ReleaseDetail.tsx', import.meta.url), 'utf8');
  const candidates = readFileSync(
    new URL('../src/pages/system-upgrade/ReleaseCandidates.tsx', import.meta.url),
    'utf8',
  );

  // 只有预检结果带 distribution 才进入一次提交的候选页
  assert.match(page, /inspectionResult\?\.distribution/);
  assert.match(page, /releaseMode/);
  assert.match(page, /<ReleaseCandidates/);
  assert.match(page, /<ReleaseDetail/);
  // 提交前先落盘确认编号，再调用 submitRelease
  const storeIndex = page.indexOf('storeReleaseSubmission(');
  const submitIndex = page.indexOf('await submitRelease(');
  assert.ok(storeIndex > 0 && submitIndex > storeIndex, '确认编号必须先落盘再提交');

  // 回执页不持有提交能力：只读原编号、领票上传、通知核对
  assert.doesNotMatch(detail, /submitRelease/);
  assert.doesNotMatch(detail, /uploadInspection/);
  assert.match(detail, /getRelease\(/);
  assert.match(detail, /createNodeUploadTicket\(/);
  assert.match(detail, /putArchiveToNode\(/);
  assert.match(detail, /markNodeUploaded\(/);
  // 不把整包读进内存：只按区间切片
  assert.doesNotMatch(detail, /archiveFile[^\n]*arrayBuffer\(/);
  assert.match(detail, /stepUploadPlan\(/);
  // 单节点失败只锁该节点：只有会话/权限失效与原文件对不上才停全局
  assert.doesNotMatch(detail, /haltedRef/);
  assert.match(detail, /ticketFailureScope\(status\)/);
  assert.match(detail, /haltAll\('session'/);
  assert.match(detail, /haltAll\(\s*'archive'/);
  assert.match(detail, /只锁这一台节点/);

  // 候选页把勾选交给纯逻辑函数，不在组件里重算默认值
  assert.match(candidates, /setReleaseNodeEnabled\(/);
  assert.match(candidates, /setReleaseNodeAllPlugins\(/);
  // 选点开关与「全选可选插件」是两件事：选中节点不得带出首装/同版
  assert.match(candidates, /纳入本次升级/);
  assert.match(candidates, /setReleasePluginSelected\(/);
  assert.match(candidates, /setReleasePanelSelected\(/);
  assert.doesNotMatch(candidates, /defaultReleaseSelection/);
});

test('领票失败范围：只有会话/权限失效才停全局，单节点问题只锁该节点', () => {
  assert.equal(ticketFailureScope(401), 'session');
  assert.equal(ticketFailureScope(403), 'session');
  for (const status of [400, 404, 409, 410, 413, 422, 429, 500, 503, 0]) {
    assert.equal(ticketFailureScope(status), 'node', `${status} 应只影响单个节点`);
  }
});

test('面板快照同样按 64 位小写 SHA-256 校验', () => {
  const hex = 'f'.repeat(64);
  const accepted = parseReleaseOptions(
    optionsFixture({ panel: { ...optionsFixture().panel, snapshot: hex } }),
  );
  assert.equal(accepted.panel.snapshot, hex);
  // 大写摘要按小写归一后再提交，后端比较的是同一份十六进制值
 assert.equal(
    parseReleaseOptions(
      optionsFixture({ panel: { ...optionsFixture().panel, snapshot: 'F'.repeat(64) } }),
    ).panel.snapshot,
    hex,
  );
  for (const bad of ['panel-0.2.0', 'f'.repeat(63), `${hex}a`, 'g'.repeat(64)]) {
    assert.equal(
      parseReleaseOptions(optionsFixture({ panel: { ...optionsFixture().panel, snapshot: bad } })),
      undefined,
      `面板快照 ${bad.slice(0, 12)} 不应通过`,
    );
  }
});

test('原确认编号重开：输入按小写去空白归一，格式不对直接拒绝', () => {
  assert.equal(normalizeReleaseConfirmationId(`  ${CONFIRMATION.toUpperCase()} `), CONFIRMATION);
  assert.equal(normalizeReleaseConfirmationId(CONFIRMATION), CONFIRMATION);
  for (const bad of ['', '   ', 'abc', `${CONFIRMATION}0`, 'g'.repeat(32), `${CONFIRMATION.slice(0, 31)}z`]) {
    assert.equal(normalizeReleaseConfirmationId(bad), undefined, `应拒绝 ${bad.slice(0, 10)}`);
  }
});

test('源码核验：按原确认编号只读重开，回执页可复制编号（HTTP 有降级）', () => {
  const page = readFileSync(new URL('../src/pages/system-upgrade/UpgradePage.tsx', import.meta.url), 'utf8');
  const detail = readFileSync(new URL('../src/pages/system-upgrade/ReleaseDetail.tsx', import.meta.url), 'utf8');
  // 入口只有一处：输入编号 → 打开原回执，不发确认
  assert.match(page, /按原确认编号查看回执/);
  assert.match(page, /normalizeReleaseConfirmationId\(/);
  assert.match(page, /setActiveResult\(\{ kind: 'release', confirmationId: normalized \}\)/);
  // 打开回执时会用服务端事实回写本地记录，刷新后仍能定位
  assert.match(page, /storeReleaseSubmission\(/);

  // 回执页提供确认编号复制；HTTP 下 copyWithNotice 会退回手动复制
  assert.match(detail, /copyWithNotice\(record\.id, '确认编号'/);
  assert.match(detail, /aria-label="复制确认编号"/);
  // 重开路径不会提交确认
  assert.doesNotMatch(detail, /submitRelease/);
});

test('单节点共享模式只使用已绑定节点：渲染、统计与提交都排除其它节点', () => {
  const options = parseReleaseOptions(optionsFixture());
  // 多节点：全部候选
  assert.deepEqual(
    releaseScopedNodes(options).map((node) => node.nodeId),
    ['node-a', 'node-b'],
  );
  // 锁定 node-a：只保留它
  assert.deepEqual(
    releaseScopedNodes(options, { lockedNodeId: 'node-a' }).map((node) => node.nodeId),
    ['node-a'],
  );
  // 锁定了但后端没列出该节点：界面上没有可用节点，不退回“全部”
  assert.deepEqual(releaseScopedNodes(options, { lockedNodeId: 'node-x' }), []);

  // 切换模式残留的其它节点勾选：不进入统计与提交
  const stale = {
    panel: true,
    enabledNodes: ['node-a', 'node-b'],
    plugins: {
      'node-a': ['process.native'],
      'node-b': ['terminal.pty'],
    },
  };
  assert.deepEqual(releaseSubmitNodes(options, stale, { lockedNodeId: 'node-a' }), [
    { nodeId: 'node-a', plugins: [{ id: 'process.native', snapshot: SNAP_PROCESS }] },
  ]);
  assert.deepEqual(releaseSelectionCounts(stale, options, { lockedNodeId: 'node-a' }), {
    panel: true,
    nodes: 1,
    plugins: 1,
    emptyNodes: 0,
    targets: 2,
  });
  assert.deepEqual(releaseEmptyEnabledNodes(stale, options, { lockedNodeId: 'node-x' }), []);

  const built = buildReleaseSubmitPayload(options, stale, CONFIRMATION, { lockedNodeId: 'node-a' });
  assert.equal(built.ok, true);
  assert.deepEqual(built.payload.nodes.map((node) => node.nodeId), ['node-a']);

  // 锁定到另一台时，只带那一台；同时面板勾选与节点范围无关
  const lockedB = buildReleaseSubmitPayload(options, stale, CONFIRMATION, { lockedNodeId: 'node-b' });
  assert.equal(lockedB.ok, true);
  assert.deepEqual(lockedB.payload.nodes, [
    { nodeId: 'node-b', plugins: [{ id: 'terminal.pty', snapshot: SNAP_PTY }] },
  ]);
  assert.equal(lockedB.payload.panelSnapshot, SNAP_PANEL);

  // 候选页的渲染也走同一个过滤函数
  const candidates = readFileSync(
    new URL('../src/pages/system-upgrade/ReleaseCandidates.tsx', import.meta.url),
    'utf8',
  );
  assert.match(candidates, /releaseScopedNodes\(options, \{ lockedNodeId \}\)/);
  assert.match(candidates, /scopedNodes\.map\(/);
});
