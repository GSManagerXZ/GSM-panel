/**
 * 实例详情页的纯逻辑与协议测试：npm run test:detail
 * 覆盖终端/资源帧解析、电源按钮换形与能力位、操作阶段、删除预览乱序与
 * 重复确认、资源换算（缺值不填 0）、版本与成员 ID 的 int64 写请求，
 * 以及待核查编辑单的「核对原保存」（后端旗标、回执形状、三分支口径与防重复）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  allowTerminalKey,
  canSendInput,
  showTerminal,
  consoleViewOf,
  MAX_PENDING_INPUT_FRAMES,
  clampTerminalSize,
  compareU64,
  decodeBase64,
  encodeBase64,
  encodeInputFrame,
  encodeResizeFrame,
  isU64,
  MAX_INPUT_BYTES,
  nextTerminalIdentity,
  parseResourceEvent,
  parseTerminalEvent,
  readResourceSample,
  resourceSocketUrl,
  splitInputBytes,
  terminalAttachBlock,
  terminalAttachedMismatch,
  terminalFailureKind,
  terminalGapText,
  terminalOutputVerdict,
  terminalPlaceholder,
  terminalSocketUrl,
  terminalWritable,
} from '../src/pages/instances/detail/streams.ts';
import {
  STORAGE_QUOTA_MAX_MB,
  formatStorageBytes,
  formatStorageQuotaMb,
  storageQuotaBytes,
  storageUsagePercent,
  storageUsedBytes,
  storageWriteBlockedMessage,
} from '../src/pages/instances/storageQuota.ts';
import {
  activeRunGeneration,
  activeRunMode,
  applyPowerBlocks,
  applyStoragePowerBlock,
  blockPowerForOffline,
  canConfirmDelete,
  chartAreaPath,
  chartBounds,
  chartPath,
  deleteCountdown,
  deleteOperationPollId,
  describeEditOperation,
  describeReconcileOutcome,
  formatUptime,
  isTerminalPhase,
  memberIdsAsNumbers,
  modeChangedSinceRun,
  operationActive,
  operationDetailText,
  operationInFlight,
  operationPhase,
  powerButtons,
  powerResultText,
  previewLists,
  previewMatches,
  rateOf,
  readReconcileReceipt,
  readSaveReceipt,
  reconcileEditAvailable,
  reconcileUnconfirmedText,
  requireInstanceVersion,
  resourceCapable,
  storagePowerBlockHint,
  terminalCapable,
  toSafeInteger,
} from '../src/pages/instances/detail/power.ts';

test('终端帧：attached / output / gap / resized / exited / error', () => {
  assert.deepEqual(parseTerminalEvent(JSON.stringify({ attached: { instanceId: 'p-1', runId: 'r-1' } })), {
    kind: 'attached',
    instanceId: 'p-1',
    runId: 'r-1',
  });
  // attached 缺 runId 不能当成成功附着
  assert.equal(parseTerminalEvent(JSON.stringify({ attached: {} })), null);

  const output = parseTerminalEvent(JSON.stringify({ output: { seq: '12', data: 'aGk=' } }));
  assert.deepEqual(output, { kind: 'output', seq: '12', data: 'aGk=' });
  // seq 必须是十进制字符串，不能收 number
  assert.equal(parseTerminalEvent(JSON.stringify({ output: { seq: 12, data: 'aGk=' } })), null);

  assert.deepEqual(parseTerminalEvent(JSON.stringify({ gap: { firstAvailableSeq: '200' } })), {
    kind: 'gap',
    firstAvailableSeq: '200',
  });
  assert.deepEqual(parseTerminalEvent(JSON.stringify({ acceptedInputId: '3' })), {
    kind: 'acceptedInputId',
    id: '3',
  });

  const resized = parseTerminalEvent(
    JSON.stringify({ resized: { id: '4', applied: false, cols: 120, rows: 34, error: '' } }),
  );
  assert.deepEqual(resized, {
    kind: 'resized',
    id: '4',
    applied: false,
    cols: 120,
    rows: 34,
    error: undefined,
  });

  assert.deepEqual(parseTerminalEvent(JSON.stringify({ exited: {} })), { kind: 'exited', exitCode: undefined });
  assert.deepEqual(parseTerminalEvent(JSON.stringify({ exited: { exitCode: 3 } })), {
    kind: 'exited',
    exitCode: 3,
  });

  assert.deepEqual(parseTerminalEvent(JSON.stringify({ error: { code: 'NOT_FOUND', message: '没有该代次' } })), {
    kind: 'error',
    code: 'NOT_FOUND',
    message: '没有该代次',
  });

  // 多字段帧不符合「单键」约定，交给上层提示而不是猜
  assert.deepEqual(parseTerminalEvent(JSON.stringify({ attached: { runId: 'r' }, output: {} })), {
    kind: 'unknown',
    keys: ['attached', 'output'],
  });
  assert.equal(parseTerminalEvent('not json'), null);
});

test('uint64：只接受十进制字符串，比较不丢精度', () => {
  assert.equal(isU64('0'), true);
  assert.equal(isU64('18446744073709551615'), true);
  assert.equal(isU64('18446744073709551616'), false);
  assert.equal(isU64('01'), true);
  assert.equal(isU64(''), false);
  assert.equal(isU64('-1'), false);
  assert.equal(isU64('1.5'), false);
  assert.equal(isU64(12), false);

  assert.equal(compareU64('9', '10'), -1);
  assert.equal(compareU64('10', '10'), 0);
  assert.equal(compareU64('x', '10'), null);
});

test('终端输入与尺寸：16 KiB 切分、不越界、帧形状固定', () => {
  const bytes = new Uint8Array(MAX_INPUT_BYTES * 2 + 5).fill(65);
  const parts = splitInputBytes(bytes);
  assert.equal(parts.length, 3);
  assert.equal(parts[0].length, MAX_INPUT_BYTES);
  assert.equal(parts[2].length, 5);
  assert.deepEqual(splitInputBytes(new Uint8Array(0)), []);

  assert.equal(clampTerminalSize(0, 24), null);
  assert.equal(clampTerminalSize(120, 0), null);
  assert.equal(clampTerminalSize(120.5, 24), null);
  assert.deepEqual(clampTerminalSize(600, 400), { cols: 500, rows: 300 });
  assert.deepEqual(clampTerminalSize(120, 34), { cols: 120, rows: 34 });

  assert.deepEqual(JSON.parse(encodeInputFrame('7', 'aGk=')), { input: { id: '7', data: 'aGk=' } });
  assert.deepEqual(JSON.parse(encodeResizeFrame('8', 120, 34)), { resize: { id: '8', cols: 120, rows: 34 } });
});

test('输入准入：重复键等待回执，整次粘贴不发送前缀', () => {
  const key = { type: 'keydown', repeat: true, isComposing: false };
  assert.equal(allowTerminalKey(key, 0), true);
  assert.equal(allowTerminalKey(key, 1), false);
  assert.equal(allowTerminalKey({ ...key, repeat: false }, 1), true);
  assert.equal(allowTerminalKey({ ...key, isComposing: true }, 1), true);
  assert.equal(canSendInput(1, MAX_PENDING_INPUT_FRAMES, 0), false);
  assert.equal(canSendInput(MAX_INPUT_BYTES + 1, MAX_PENDING_INPUT_FRAMES - 1, 0), false);
  assert.equal(canSendInput(MAX_INPUT_BYTES + 1, MAX_PENDING_INPUT_FRAMES - 2, 0), true);
  assert.equal(canSendInput(3, 0, MAX_INPUT_BYTES * 2 + 1), false);
});

test('终端显示：停机保留视图，未测量或无授权不能新开流', () => {
  assert.equal(showTerminal(true, 'running', 'pty', 'pty', false), true);
  assert.equal(showTerminal(false, 'stopping', 'pty', 'pty', true), true);
  assert.equal(showTerminal(false, 'stopped', 'pty', undefined, true), true);
  assert.equal(showTerminal(false, 'stopped', 'native', undefined, false), false);
  assert.equal(showTerminal(false, 'running', 'pty', 'native', true), false);
});

test('终端附着：第一次看到就是 exited 代次可只读连接；无代次、未知方式、撤权依然拒绝', () => {
  const exited = {
    ready: true,
    measured: true,
    state: 'exited',
    capable: false,
    runId: 'r1',
    runMode: 'pty',
    exited: false,
    accessLost: false,
  };
  // 没有理由（null）即可以附着：第一次看到就是已退出代次，按已核实代次与实际方式只读回放，
  // 不因终态 terminal=false 拒绝
  assert.equal(terminalAttachBlock(exited), null);
  assert.equal(terminalAttachBlock({ ...exited, state: 'stopped' }), null);
  assert.equal(terminalAttachBlock({ ...exited, state: 'stopping' }), null);
  assert.equal(terminalAttachBlock({ ...exited, state: 'stopped', runMode: 'docker' }), null);
  assert.equal(terminalAttachBlock({ ...exited, runMode: ' Docker ' }), null);
  // 运行中仍只认节点核实的终端位
  assert.equal(terminalAttachBlock({ ...exited, state: 'running', capable: true }), null);
  assert.match(terminalAttachBlock({ ...exited, state: 'running', capable: false }), /网页终端/);
  // 没有代次不做无代次查询；未知方式与普通进程不猜
  assert.match(terminalAttachBlock({ ...exited, runId: undefined }), /运行代次/);
  assert.match(terminalAttachBlock({ ...exited, runId: '' }), /运行代次/);
  assert.match(terminalAttachBlock({ ...exited, runMode: undefined }), /运行方式/);
  assert.match(terminalAttachBlock({ ...exited, runMode: '' }), /运行方式/);
  assert.match(terminalAttachBlock({ ...exited, runMode: 'native' }), /运行方式/);
  // 撤权、本页已读过退出帧、启动中与未知状态一律不连，并给出可读理由
  assert.match(terminalAttachBlock({ ...exited, accessLost: true }), /访问已失效/);
  assert.match(terminalAttachBlock({ ...exited, exited: true }), /已退出/);
  assert.match(terminalAttachBlock({ ...exited, state: 'starting' }), /状态未确认/);
  assert.match(terminalAttachBlock({ ...exited, state: 'unknown' }), /状态未确认/);
  assert.match(terminalAttachBlock({ ...exited, ready: false }), /尚未就绪/);
  assert.match(terminalAttachBlock({ ...exited, measured: false }), /尚未量到尺寸/);
});

test('同代次 running→exited 不拆流：代次身份不变，不重挂也不换缓冲', () => {
  const running = nextTerminalIdentity({ instanceId: 'p-1', runId: '', runMode: '' }, 'p-1', 'r1', 'pty');
  assert.deepEqual(running, { instanceId: 'p-1', runId: 'r1', runMode: 'pty' });
  // 同一代次从 running 变成 exited：身份对象不变（面板 key 不变），连接不重开、不换缓冲
  assert.equal(nextTerminalIdentity(running, 'p-1', 'r1', 'pty'), running);
  // 快照暂时没有代次：保留已核实的那一代，不退回无代次
  assert.equal(nextTerminalIdentity(running, 'p-1', undefined, undefined), running);
  // 同一代次后续补上方式才更新身份
  assert.deepEqual(
    nextTerminalIdentity({ instanceId: 'p-1', runId: 'r1', runMode: '' }, 'p-1', 'r1', 'pty'),
    { instanceId: 'p-1', runId: 'r1', runMode: 'pty' },
  );
});

test('切换不串输出：换代次或切实例换一份缓冲，附着到的代次不符即断开，序号不重复写', () => {
  const first = { instanceId: 'p-1', runId: 'r1', runMode: 'pty' };
  assert.deepEqual(nextTerminalIdentity(first, 'p-1', 'r2', 'docker'), { instanceId: 'p-1', runId: 'r2', runMode: 'docker' });
  assert.deepEqual(nextTerminalIdentity(first, 'p-2', 'r9', 'pty'), { instanceId: 'p-2', runId: 'r9', runMode: 'pty' });
  // 换实例时不再沿用上一个实例的代次
  assert.deepEqual(nextTerminalIdentity(first, 'p-2', undefined, undefined), { instanceId: 'p-2', runId: '', runMode: '' });

  assert.equal(terminalAttachedMismatch(first, { instanceId: 'p-1', runId: 'r1' }), 'none');
  assert.equal(terminalAttachedMismatch(first, { instanceId: '', runId: 'r1' }), 'none');
  assert.equal(terminalAttachedMismatch(first, { instanceId: 'p-1', runId: 'r2' }), 'run');
  assert.equal(terminalAttachedMismatch(first, { instanceId: 'p-2', runId: 'r1' }), 'instance');

  assert.equal(terminalOutputVerdict(null, '1'), 'write');
  assert.equal(terminalOutputVerdict('10', '11'), 'write');
  assert.equal(terminalOutputVerdict('10', '10'), 'duplicate');
  assert.equal(terminalOutputVerdict('10', '9'), 'duplicate');
  assert.equal(terminalOutputVerdict('10', 'x'), 'invalid');
  assert.equal(terminalOutputVerdict('10', '18446744073709551616'), 'invalid');
});

test('停止与退出只读：不发输入与尺寸；缺口与无缓冲如实说明', () => {
  assert.equal(terminalWritable('running', true), true);
  assert.equal(terminalWritable('running', false), false);
  assert.equal(terminalWritable('stopping', true), false);
  assert.equal(terminalWritable('stopped', true), false);
  assert.equal(terminalWritable('exited', false), false);
  assert.equal(terminalWritable(undefined, true), false);

  // 缺口既可能是节点丢弃缓冲，也可能从未采集；不把两者都说成缓冲滚动
  const gap = terminalGapText('200');
  assert.match(gap, /#200/);
  assert.match(gap, /从未采集/);
  assert.match(gap, /没有补发/);

  const base = {
    ready: true,
    measured: true,
    state: 'exited',
    capable: false,
    runId: 'r1',
    runMode: 'pty',
    exited: false,
    accessLost: false,
  };
  // 没有缓冲：退出后如实说明，不留空白画布
  const empty = terminalPlaceholder({ ...base, phase: 'exited', hasOutput: false, exited: true });
  assert.match(empty, /没有可显示的输出/);
  // 不断言节点丢弃：进程本身也可能没有输出，缺口由缺口提示单独说明
  assert.doesNotMatch(empty, /已丢弃/);
  // 已有输出：画布不遮挡
  assert.equal(terminalPlaceholder({ ...base, phase: 'exited', hasOutput: true, exited: true }), null);
  // 连接中、已附着与失败：交给状态行与提示，不写死空态
  assert.equal(terminalPlaceholder({ ...base, phase: 'connecting', hasOutput: false }), null);
  assert.equal(terminalPlaceholder({ ...base, phase: 'attached', hasOutput: false }), null);
  assert.equal(terminalPlaceholder({ ...base, phase: 'error', hasOutput: false }), null);
  // 没有代次：沿用原有提示
  assert.match(terminalPlaceholder({ ...base, runId: '', phase: 'idle', hasOutput: false }), /程序未运行/);
  // 方式未知：不猜终端，也不当普通进程
  assert.match(terminalPlaceholder({ ...base, runMode: '', phase: 'idle', hasOutput: false }), /运行方式/);
});

test('失败分类：撤权仍拒绝并清空，staleRun 触发刷新后按核实代次回接', () => {
  assert.equal(terminalFailureKind('accessDenied'), 'accessLost');
  assert.equal(terminalFailureKind('sessionExpired'), 'accessLost');
  assert.equal(terminalFailureKind('staleRun'), 'stale');
  assert.equal(terminalFailureKind('unsupported'), 'other');
  assert.equal(terminalFailureKind(''), 'other');
  assert.equal(terminalFailureKind(undefined), 'other');

  const base = {
    ready: true,
    measured: true,
    state: 'exited',
    capable: false,
    runId: 'r1',
    runMode: 'pty',
    exited: false,
    accessLost: false,
  };
  // 撤权后不再附着；误判失败（staleRun）之后同代次仍可点「接回」
  assert.match(terminalAttachBlock({ ...base, accessLost: true }), /访问已失效/);
  assert.equal(terminalAttachBlock(base), null);
});

test('运行视图按活动代次 runMode：退出快照的旧 runMode 回退已保存方式', () => {
  // 活动代次只看 running/stopping + 代次编号；已退出快照仍可能带旧 runId/runMode
  assert.equal(activeRunGeneration('running', 'r1'), true);
  assert.equal(activeRunGeneration('stopping', 'r1'), true);
  assert.equal(activeRunGeneration('exited', 'r1'), false);
  assert.equal(activeRunGeneration('stopped', 'r1'), false);
  assert.equal(activeRunGeneration('unknown', 'r1'), false);
  assert.equal(activeRunGeneration('running', ''), false);

  // 有活动代次时优先 runMode；没有活动代次或节点未返回时才用已保存方式
  assert.equal(activeRunMode('native', 'pty', true), 'native');
  assert.equal(activeRunMode('pty', 'native', true), 'pty');
  assert.equal(activeRunMode(undefined, 'pty', true), 'pty');
  assert.equal(activeRunMode('', 'native', true), 'native');
  assert.equal(activeRunMode('native', 'pty', false), 'pty');
  assert.equal(activeRunMode('native', 'pty', activeRunGeneration('exited', 'r1')), 'pty');

  // 已保存方式与活动代次不同：只提示下次启动生效
  assert.equal(modeChangedSinceRun('native', 'pty', true), true);
  assert.equal(modeChangedSinceRun('pty', 'native', true), true);
  assert.equal(modeChangedSinceRun('native', 'native', true), false);
  assert.equal(modeChangedSinceRun('native', 'pty', false), false);
  assert.equal(modeChangedSinceRun(undefined, 'pty', true), false);
  assert.equal(modeChangedSinceRun('native', 'pty', activeRunGeneration('exited', 'r1')), false);

  // 普通活动代次 + 已保存 PTY：不显示终端；停止时才按已保存方式给出「终端未连接」
  assert.equal(showTerminal(false, 'running', 'pty', 'native', false), false);
  assert.equal(showTerminal(false, 'stopped', 'pty', undefined, false), true);
});

test('控制台视图：已核实的普通进程代次优先于 terminalView，活跃 PTY/Docker 仍优先', () => {
  // 保存 PTY、实际跑普通进程：stopping / exited 时 showTerminal 会误判成终端，日志视图必须优先
  for (const state of ['running', 'stopping', 'exited']) {
    assert.deepEqual(
      consoleViewOf({
        terminalAvailable: false,
        terminalView: showTerminal(false, state, 'pty', 'native', false),
        runMode: 'native',
        savedMode: 'pty',
        runId: 'r1',
      }),
      { view: 'logs', logRunId: 'r1' },
      state,
    );
  }

  // 活跃 PTY / Docker：核实终端优先，不被已保存方式或日志视图抢走
  assert.deepEqual(
    consoleViewOf({ terminalAvailable: true, terminalView: true, runMode: 'pty', savedMode: 'native', runId: 'r1' }),
    { view: 'terminal' },
  );
  assert.deepEqual(
    consoleViewOf({ terminalAvailable: true, terminalView: true, runMode: 'docker', savedMode: 'docker', runId: 'r1' }),
    { view: 'terminal' },
  );

  // 普通进程还没跑过：给日志面板，但不绑定代次（首次由后端取最新一代）
  assert.deepEqual(
    consoleViewOf({ terminalAvailable: false, terminalView: false, runMode: '', savedMode: 'native' }),
    { view: 'logs' },
  );
  // 旧 Runner 不返回 runMode：沿用已保存方式，并复用已核实的原代次
  assert.deepEqual(
    consoleViewOf({ terminalAvailable: false, terminalView: false, runMode: '', savedMode: 'native', runId: 'r2' }),
    { view: 'logs', logRunId: 'r2' },
  );

  // 退出快照实际是 PTY（已保存方式为普通进程）：读只读终端，不按日志代次读
  assert.deepEqual(
    consoleViewOf({
      terminalAvailable: false,
      terminalView: showTerminal(false, 'exited', 'native', 'pty', false),
      runMode: 'pty',
      savedMode: 'native',
      runId: 'r3',
    }),
    { view: 'terminal' },
  );
  // Docker 停止后沿用只读终端
  assert.deepEqual(
    consoleViewOf({
      terminalAvailable: false,
      terminalView: showTerminal(false, 'stopped', 'docker', undefined, false),
      runMode: '',
      savedMode: 'docker',
    }),
    { view: 'terminal' },
  );
  // 方式未知：不猜，保留原状态面板
  assert.deepEqual(
    consoleViewOf({ terminalAvailable: false, terminalView: false, runMode: '', savedMode: '' }),
    { view: 'status' },
  );
});

test('WS 地址：同源、按 runId 绑定、https 换 wss、afterSeq 可选', () => {
  const httpsBase = 'https://panel.example/instances/p-1';
  const withCursor = new URL(terminalSocketUrl('p-1', 'r-9', '12', httpsBase));
  assert.equal(withCursor.protocol, 'wss:');
  assert.equal(withCursor.pathname, '/api/v1/instances/p-1/terminal');
  assert.equal(withCursor.searchParams.get('runId'), 'r-9');
  assert.equal(withCursor.searchParams.get('afterSeq'), '12');

  const noCursor = new URL(terminalSocketUrl('p-1', 'r-9', null, 'http://127.0.0.1:8080/'));
  assert.equal(noCursor.protocol, 'ws:');
  assert.equal(noCursor.searchParams.has('afterSeq'), false);

  const resources = new URL(resourceSocketUrl('p 1', 'r-9', 'http://127.0.0.1:8080/'));
  assert.equal(resources.pathname, '/api/v1/instances/p%201/resources');
  assert.equal(resources.searchParams.get('runId'), 'r-9');
});

test('Base64：原始字节往返，非法输入返回 null', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const encoded = encodeBase64(bytes);
  assert.deepEqual(Array.from(decodeBase64(encoded)), Array.from(bytes));
  assert.deepEqual(Array.from(decodeBase64(encoded.replace(/\+/g, '-').replace(/\//g, '_'))), Array.from(bytes));
  assert.equal(decodeBase64('***'), null);
});

test('资源样本：字符串大整数、缺失项保留 null、不填 0', () => {
  const frame = {
    run: { instanceId: 'p-1', runId: 'r-1' },
    sampledAtUnixMs: '1735689600000',
    cpuPercent: 37.5,
    memoryBytes: '536870912',
    memoryKind: 'linux_cgroup_v2_memory_current',
    taskCount: '12',
    taskKind: 'linux_cgroup_v2_tasks',
    limits: { cpuMillicores: 500, memoryBytes: '1073741824', taskLimit: 32 },
  };
  const parsed = parseResourceEvent(JSON.stringify(frame));
  assert.equal(parsed.kind, 'sample');
  assert.equal(parsed.runId, 'r-1');
  assert.equal(parsed.sample.sampledAtUnixMs, 1735689600000);
  assert.equal(parsed.sample.cpuPercent, 37.5);
  assert.equal(parsed.sample.memoryBytes, 536870912);
  assert.equal(parsed.sample.taskCount, 12);
  assert.deepEqual(parsed.sample.limits, {
    cpuMillicores: 500,
    memoryBytes: 1073741824,
    taskLimit: 32,
  });

  const sparse = parseResourceEvent(JSON.stringify({ sampledAtUnixMs: '1', cpuPercent: 0 }));
  assert.equal(sparse.kind, 'sample');
  assert.equal(sparse.sample.cpuPercent, 0);
  assert.equal(sparse.sample.memoryBytes, null);
  assert.equal(sparse.sample.taskCount, null);
  assert.equal(sparse.sample.rxBytes, null);

  // 超出安全整数的字节数宁可不可用，也不近似
  const huge = parseResourceEvent(JSON.stringify({ sampledAtUnixMs: '1', memoryBytes: '9007199254740993' }));
  assert.equal(huge.sample.memoryBytes, null);
  // 负数与非法百分比不填 0
  const invalid = parseResourceEvent(JSON.stringify({ sampledAtUnixMs: '1', cpuPercent: -1 }));
  assert.equal(invalid.sample.cpuPercent, null);

  assert.equal(readResourceSample({ run: { runId: 'r' } }), null);
  assert.deepEqual(parseResourceEvent(JSON.stringify({ error: { code: 'X', message: '没有资源提供方' } })), {
    kind: 'error',
    code: 'X',
    message: '没有资源提供方',
  });
  assert.deepEqual(parseResourceEvent('{}'), { kind: 'unknown' });
});

test('电源按钮：按状态换形，能力位 false 时不冒充可用', () => {
  const running = powerButtons({ state: 'running', hasRun: true, busy: false, gracefulStop: true, forceStop: true });
  assert.deepEqual(
    running.map((button) => [button.action, button.disabled]),
    [
      ['restart', false],
      ['stop', false],
    ],
  );

  const runningOldRunner = powerButtons({
    state: 'running',
    hasRun: true,
    busy: false,
    gracefulStop: false,
    forceStop: true,
  });
  assert.equal(runningOldRunner.find((button) => button.action === 'stop').disabled, true);
  assert.match(runningOldRunner.find((button) => button.action === 'stop').hint, /Runner|正常停止/);

  const runningNoRun = powerButtons({
    state: 'running',
    hasRun: false,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  assert.equal(runningNoRun.every((button) => button.disabled), true);

  const stopping = powerButtons({
    state: 'stopping',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: false,
  });
  assert.deepEqual(
    stopping.map((button) => [button.action, button.disabled]),
    [
      ['forceStop', true],
      ['restart', true],
    ],
  );
  const stoppingReady = powerButtons({
    state: 'stopping',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  assert.equal(stoppingReady[0].disabled, false);

  const stopped = powerButtons({ state: 'stopped', hasRun: false, busy: false, gracefulStop: false, forceStop: false });
  assert.deepEqual(
    stopped.map((button) => [button.action, button.disabled]),
    [['start', false]],
  );

  const unknown = powerButtons({ state: 'mystery', hasRun: true, busy: false, gracefulStop: true, forceStop: true });
  assert.equal(unknown.every((button) => button.disabled), true);
});

test('操作阶段：needsReview 停止轮询，未识别值不宣告完成', () => {
  assert.equal(operationPhase('pending'), 'pending');
  assert.equal(operationPhase('running'), 'pending');
  assert.equal(operationPhase('completed'), 'completed');
  assert.equal(operationPhase('failed'), 'failed');
  assert.equal(operationPhase('needsReview'), 'needsReview');
  assert.equal(operationPhase('weird'), 'unknown');

  assert.equal(isTerminalPhase('needsReview'), true);
  assert.equal(isTerminalPhase('pending'), false);

  assert.equal(
    operationDetailText({ id: 'op-1', status: 'failed', message: '节点拒绝：原代次仍在运行' }),
    '节点拒绝：原代次仍在运行',
  );
  assert.equal(
    operationDetailText({
      id: 'op-1',
      status: 'failed',
      steps: [
        { action: 'stop', target: 'native', status: 'completed' },
        { action: 'start', target: 'native', status: 'failed', message: '端口占用' },
      ],
    }),
    'start native：端口占用',
  );
  assert.equal(operationDetailText(undefined), '');

  assert.match(powerResultText('stop', 'completed'), /已停止/);
  assert.match(powerResultText('restart', 'needsReview'), /待核查/);
  assert.match(powerResultText('start', 'failed'), /启动失败/);
});

test('停止轮询期间仍可独立立即终止：只阻塞同名动作', () => {
  // 原 stop 已受理并停在 stopping：轮询不锁死强停
  const stopping = powerButtons({
    state: 'stopping',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  const withStopPending = applyPowerBlocks(stopping, ['stop', 'start']);
  assert.equal(withStopPending[0].action, 'forceStop');
  assert.equal(withStopPending[0].disabled, false);
  assert.equal(withStopPending[1].action, 'restart');
  assert.equal(withStopPending[1].disabled, true);

  // 停止还没体现到 state（仍是 running）时，第二次 stop 被阻塞，强停按钮尚不存在；
  // 强停本身在 stopping 状态才会出现，所以不存在「盲发强停」
  const running = powerButtons({
    state: 'running',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  const stopPending = applyPowerBlocks(running, ['stop', 'start']);
  assert.equal(stopPending.find((button) => button.action === 'stop').disabled, true);
  assert.match(stopPending.find((button) => button.action === 'stop').hint, /已有在办操作/);

  // 已经发过一次强停：在同一个 stopping 状态不再允许重复提交
  const forcePending = applyPowerBlocks(stopping, ['forceStop', 'start']);
  assert.equal(forcePending[0].disabled, true);
  assert.match(forcePending[0].hint, /已有在办操作/);

  // 外来的在办操作不会连坐强停：只阻塞 start/stop/restart
  const foreign = applyPowerBlocks(stopping, ['start', 'stop', 'restart']);
  assert.equal(foreign[0].disabled, false);
});

test('节点离线：电源组保留原位但一律不可派发，原因只落在连接事实上', () => {
  const running = powerButtons({
    state: 'running',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  const blocked = blockPowerForOffline(running);
  assert.equal(blocked.length, running.length);
  for (const button of blocked) {
    assert.equal(button.disabled, true);
    assert.match(button.hint, /节点离线/);
    assert.doesNotMatch(button.hint, /缺少当前运行代次|旧 Runner|已有在办操作/);
  }
  // 覆盖已有的阻塞说明：离线是更强的、唯一的理由
  const withPending = blockPowerForOffline(applyPowerBlocks(running, ['start', 'stop']));
  assert.match(withPending[0].hint, /节点离线/);
  assert.equal(withPending[0].disabled, true);
});

test('删除倒计时：本地 3 秒与服务端 notBefore 取晚，非法时间不提前放行', () => {
  const armedAt = 1_000_000;
  assert.deepEqual(deleteCountdown({ notBefore: undefined, armedAt, now: armedAt + 1_000 }), {
    ready: false,
    remainingMs: 2_000,
  });
  assert.deepEqual(deleteCountdown({ notBefore: undefined, armedAt, now: armedAt + 3_000 }), {
    ready: true,
    remainingMs: 0,
  });
  const serverLater = new Date(armedAt + 9_000).toISOString();
  assert.deepEqual(deleteCountdown({ notBefore: serverLater, armedAt, now: armedAt + 4_000 }), {
    ready: false,
    remainingMs: 5_000,
  });
  // 非法 notBefore 不缩短本地等待
  assert.deepEqual(deleteCountdown({ notBefore: 'not-a-time', armedAt, now: armedAt + 1_000 }), {
    ready: false,
    remainingMs: 2_000,
  });
});

test('删除预览：乱序/换模式/换实例的回执必须被丢弃', () => {
  const expected = { seq: 3, instanceId: 'p-1', thorough: true };
  assert.equal(previewMatches(expected, { seq: 3, instanceId: 'p-1', thorough: true }), true);
  assert.equal(previewMatches(expected, { seq: 2, instanceId: 'p-1', thorough: true }), false);
  assert.equal(previewMatches(expected, { seq: 3, instanceId: 'p-2', thorough: true }), false);
  assert.equal(previewMatches(expected, { seq: 3, instanceId: 'p-1', thorough: false }), false);
  // 后端省略回显字段时按序号仍可接受
  assert.equal(previewMatches(expected, {}), true);

  const gate = {
    previewToken: 'tok-1',
    previewSeq: 3,
    currentSeq: 3,
    countdownReady: true,
    expired: false,
    busy: false,
    submitted: false,
  };
  assert.equal(canConfirmDelete(gate), true);
  assert.equal(canConfirmDelete({ ...gate, previewSeq: 2 }), false);
  assert.equal(canConfirmDelete({ ...gate, currentSeq: 4 }), false);
  assert.equal(canConfirmDelete({ ...gate, countdownReady: false }), false);
  assert.equal(canConfirmDelete({ ...gate, expired: true }), false);
  assert.equal(canConfirmDelete({ ...gate, submitted: true }), false);
  assert.equal(canConfirmDelete({ ...gate, busy: true }), false);
  assert.equal(canConfirmDelete({ ...gate, previewToken: null }), false);
});

test('续跑预览：必须带原操作编号，普通删除预览不得夹带续跑编号', () => {
  const resumeExpected = { seq: 4, instanceId: 'p-1', thorough: true, resume: true };
  assert.equal(
    previewMatches(resumeExpected, { seq: 4, instanceId: 'p-1', thorough: true, resumeOperationId: 'op-9' }),
    true,
  );
  // 续跑必须彻底清理，且必须拿到非空的原操作编号
  assert.equal(previewMatches(resumeExpected, { seq: 4, instanceId: 'p-1', thorough: false, resumeOperationId: 'op-9' }), false);
  assert.equal(previewMatches(resumeExpected, { seq: 4, instanceId: 'p-1', thorough: true }), false);
  assert.equal(previewMatches(resumeExpected, { seq: 4, instanceId: 'p-1', thorough: true, resumeOperationId: '  ' }), false);
  assert.equal(previewMatches(resumeExpected, { seq: 4, instanceId: 'p-1', thorough: true, resumeOperationId: 9 }), false);
  assert.equal(previewMatches(resumeExpected, { seq: 5, instanceId: 'p-1', thorough: true, resumeOperationId: 'op-9' }), false);
  // 普通删除预览若意外返回续跑编号，不落到确认按钮上
  const normalExpected = { seq: 4, instanceId: 'p-1', thorough: true, resume: false };
  assert.equal(previewMatches(normalExpected, { seq: 4, instanceId: 'p-1', thorough: true }), true);
  assert.equal(previewMatches(normalExpected, { seq: 4, instanceId: 'p-1', thorough: true, resumeOperationId: '' }), true);
  assert.equal(previewMatches(normalExpected, { seq: 4, instanceId: 'p-1', thorough: true, resumeOperationId: 'op-9' }), false);
});

test('续跑轮询固定原操作编号：回执异号停止轮询，普通删除沿用回执编号', () => {
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: 'op-9', acceptedId: 'op-9' }), { kind: 'ok', id: 'op-9' });
  // 回执缺编号时仍按预览里的原编号查询
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: 'op-9', acceptedId: '' }), { kind: 'ok', id: 'op-9' });
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: ' op-9 ', acceptedId: 'op-9' }), { kind: 'ok', id: 'op-9' });
  // 回执换成别的编号：不冒充原操作，也不轮询新编号
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: 'op-9', acceptedId: 'op-10' }), {
    kind: 'mismatch',
    originalId: 'op-9',
    acceptedId: 'op-10',
  });
  assert.deepEqual(deleteOperationPollId({ acceptedId: 'op-3' }), { kind: 'ok', id: 'op-3' });
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: '' }), { kind: 'missing' });
  assert.deepEqual(deleteOperationPollId({}), { kind: 'missing' });
  assert.deepEqual(deleteOperationPollId({ resumeOperationId: '  ', acceptedId: ' ' }), { kind: 'missing' });
});

test('续跑清理界面：仅后端旗标开放，默认彻底清理并沿用原操作编号', () => {
  const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');
  const api = read('../src/api/instances.ts');
  assert.match(api, /canResumeDeletion\?: boolean;/);
  const detailApi = read('../src/pages/instances/detail/api.ts');
  assert.match(detailApi, /canResumeDeletion: record\.canResumeDeletion === true/);
  assert.match(detailApi, /resumeOperationId\?: string;/);

  // 列表行菜单（右键与触屏「更多」共用）：仅管理员、仅严格 true 的候选换成「继续清理」
  const rowMenu = read('../src/pages/instances/rowMenuModel.ts');
  assert.match(rowMenu, /if \(role !== 'admin'\) \{\s*return \[ask\];\s*\}/);
  assert.match(rowMenu, /const resumable = instance\.canResumeDeletion === true;/);
  assert.match(rowMenu, /label: resumable \? '继续清理' : '删除'/);
  assert.match(rowMenu, /disabled: deleting && !resumable/);
  const listPage = read('../src/pages/instances/InstancesPage.tsx');
  assert.match(listPage, /const deleteLabel = deletingItem\?\.label \?\? '删除';/);
  assert.match(listPage, /title=\{deleteReason === '' \? `\$\{deleteLabel\}实例` : `\$\{deleteLabel\}（\$\{deleteReason\}）`\}/);

  // 详情侧栏：其它删除中保护不变，只放开「继续清理实例」入口
  const page = read('../src/pages/instances/detail/InstanceDetailPage.tsx');
  assert.match(page, /const resumeDelete = extras\.canResumeDeletion === true;/);
  assert.match(page, /disabled=\{extras\.deleting && !resumeDelete\}/);
  assert.match(page, /\{resumeDelete \? '继续清理实例' : '删除实例'\}/);
  assert.match(page, /该实例的删除已中断，可继续清理/);
  assert.match(page, /原实例定义已删除，不会重做停止或删除定义/);
  assert.match(page, /const blockedReason = extras\.deleting/);
  assert.match(page, /title=\{resumeDelete \? '该实例的删除已中断，可继续清理' : '该实例正在删除流程中'\}/);

  // 弹窗：默认彻底清理、固定范围、不重做定义、沿用原操作编号轮询
  const dialog = read('../src/pages/instances/detail/dialogs/DeleteDialog.tsx');
  assert.match(dialog, /const resume = instance\.canResumeDeletion === true;/);
  assert.match(dialog, /const \[thorough, setThorough\] = useState\(resume\);/);
  assert.match(dialog, /if \(resume && !mode\) \{\s*return;/);
  assert.match(dialog, /void loadPreview\(resume\);/);
  assert.match(dialog, /const expectation: PreviewExpectation = \{ seq, instanceId: instance\.id, thorough: mode, resume \};/);
  assert.match(dialog, /原实例定义已删除，本次不会重做停止或删除定义/);
  assert.match(dialog, /固定彻底清理原清单范围，不能改为仅删除实例/);
  // 续跑模式只显示固定范围说明，不渲染可切换的「彻底删除」勾选框
  assert.match(dialog, /\{resume \? \([\s\S]{0,260}?固定彻底清理原清单范围[\s\S]{0,600}?\) : \([\s\S]{0,260}?<Checkbox/);
  assert.match(dialog, /instanceDetailApi\.deletePreview\(instance\.id, mode\)/);
  assert.match(dialog, /instanceDetailApi\.remove\(instance\.id, current\.token\)/);
  assert.match(
    dialog,
    /deleteOperationPollId\(\{\s*resumeOperationId: current\.resumeOperationId,\s*acceptedId: operation\.id,\s*\}\)/,
  );
  assert.match(dialog, /waitOperation\(pollId, \{/);
  assert.match(dialog, /result\.phase === 'completed'/);

  // 批量删除不接入续跑
  const batch = read('../src/pages/instances/BatchDeleteDialog.tsx');
  assert.doesNotMatch(batch, /canResumeDeletion|resumeOperationId|继续清理/);
});

test('删除清单：delete/keep 分开，缺失原因留空', () => {
  const lists = previewLists({
    token: 't',
    paths: [
      { path: '/srv/a', remove: true },
      { path: '/srv/shared', remove: false, reason: '外部共享挂载' },
    ],
  });
  assert.deepEqual(lists.remove, ['/srv/a']);
  assert.deepEqual(lists.keep, [{ path: '/srv/shared', reason: '外部共享挂载' }]);
  assert.deepEqual(previewLists({ token: 't' }), { remove: [], keep: [] });
});

test('写请求：版本与成员按 int64 安全整数发送，非法值整体拒绝', () => {
  assert.equal(toSafeInteger(7), 7);
  assert.equal(toSafeInteger('7'), 7);
  assert.equal(toSafeInteger(7.5), null);
  assert.equal(toSafeInteger('abc'), null);
  assert.equal(toSafeInteger('9007199254740993'), null);

  assert.equal(requireInstanceVersion('9'), 9);
  assert.throws(() => requireInstanceVersion(undefined), /安全整数/);
  assert.deepEqual(memberIdsAsNumbers(['3', 4]), [3, 4]);
  assert.deepEqual(memberIdsAsNumbers(undefined), []);
  assert.throws(() => memberIdsAsNumbers(['3', 'x']), /安全整数/);

  const body = JSON.stringify({ version: requireInstanceVersion('9'), memberIds: memberIdsAsNumbers(['3', '4']) });
  assert.equal(body, '{"version":9,"memberIds":[3,4]}');
});

test('资源换算：速率只在同代次相邻有效样本之间求差', () => {
  const base = {
    sampledAtUnixMs: 1_000,
    cpuPercent: null,
    memoryBytes: null,
    memoryKind: '',
    taskCount: null,
    taskKind: '',
    rxBytes: 1_000,
    txBytes: 2_000,
    readBytes: null,
    writeBytes: null,
    limits: { cpuMillicores: null, memoryBytes: null, taskLimit: null },
  };
  const next = { ...base, sampledAtUnixMs: 2_000, rxBytes: 1_500, txBytes: 4_000 };
  assert.equal(rateOf(base, next, (sample) => sample.rxBytes), 500);
  assert.equal(rateOf(base, next, (sample) => sample.txBytes), 2000);
  // 计数器回退或样本时间倒流：不可用，不给 0 或负数
  assert.equal(rateOf({ ...base, rxBytes: 5_000 }, next, (sample) => sample.rxBytes), null);
  assert.equal(rateOf({ ...base, sampledAtUnixMs: null }, next, (sample) => sample.rxBytes), null);
  assert.equal(rateOf(base, { ...next, sampledAtUnixMs: 1_000 }, (sample) => sample.rxBytes), null);
});

test('图表：少于两点不出线，单值序列给中点', () => {
  assert.equal(chartPath([]), '');
  assert.equal(chartPath([42]), '');
  const line = chartPath([0, 50, 100]);
  assert.match(line, /^M0\.00,/);
  assert.match(line, / L/);
  assert.match(chartAreaPath([0, 50, 100]), /L100,32 L0,32 Z$/);
  assert.deepEqual(chartBounds([4, 8]), { max: 8, mid: 6, min: 4 });
  assert.deepEqual(chartBounds([5]), { max: 5, mid: 5, min: 5 });
  assert.deepEqual(chartBounds([]), { max: 0, mid: 0, min: 0 });
});

test('终端与资源只认服务器核实位 === true，不按模式猜支持', () => {
  // 后端只在「有运行代次 + 状态 running/stopping + runMode 对应」时置 true
  assert.equal(terminalCapable({ terminal: true }), true);
  assert.equal(resourceCapable({ resources: true }), true);
  assert.equal(terminalCapable({ terminal: false }), false);
  assert.equal(resourceCapable({ resources: false }), false);
  // 位缺失不猜：即使已保存配置是 PTY/Docker，也不显示、不订阅
  assert.equal(terminalCapable({}), false);
  assert.equal(resourceCapable({}), false);
});

test('在办操作含 needsReview（后端 opLive）；只有完成/失败是历史结果', () => {
  assert.equal(operationActive('pending'), true);
  assert.equal(operationActive('running'), true);
  // 待核查是关键业务保留的阻塞状态，不属于会自行推进的在途操作
  assert.equal(operationActive('needsReview'), false);
  assert.equal(operationActive('completed'), false);
  assert.equal(operationActive(undefined), false);
  assert.equal(operationInFlight('pending'), true);
  assert.equal(operationInFlight('running'), true);
  assert.equal(operationInFlight('needsReview'), true);
  assert.equal(operationInFlight('completed'), false);
  assert.equal(operationInFlight('failed'), false);
  assert.equal(operationInFlight(undefined), false);
});

test('保存回执：只认 id/status/action=edit|restart 的操作回执，畸形不当成功', () => {
  assert.deepEqual(readSaveReceipt({ id: 'op-1', status: 'pending', action: 'edit' }), {
    kind: 'operation',
    operation: { id: 'op-1', status: 'pending', action: 'edit' },
  });
  assert.equal(readSaveReceipt({ id: 'op-1', status: 'completed', action: 'restart' }).kind, 'operation');
  // 后端没有「直接返回实例」的旧接口：只有 id 没有操作字段一律畸形
  assert.equal(readSaveReceipt({ id: 'p-1', name: '实例' }).kind, 'malformed');
  assert.equal(readSaveReceipt({ id: '', status: 'completed', action: 'edit' }).kind, 'malformed');
  assert.equal(readSaveReceipt({ id: 'op-1', status: '', action: 'edit' }).kind, 'malformed');
  assert.equal(readSaveReceipt({ id: 'op-1', status: 'completed' }).kind, 'malformed');
  assert.equal(readSaveReceipt({ id: 'op-1', status: 'completed', action: 'power' }).kind, 'malformed');
  assert.equal(readSaveReceipt({ status: 'completed', action: 'edit' }).kind, 'malformed');
  assert.equal(readSaveReceipt({}).kind, 'malformed');
  assert.equal(readSaveReceipt(null).kind, 'malformed');
  assert.equal(readSaveReceipt([]).kind, 'malformed');
  assert.equal(readSaveReceipt(undefined).kind, 'malformed');
  assert.equal(readSaveReceipt('ok').kind, 'malformed');
});

test('保存并重启：action 区分阶段，不把 edit.completed 当重启成功', () => {
  const unconfirmed = describeEditOperation({
    action: 'edit',
    status: 'completed',
    restartRequested: true,
    message: '配置已保存；未能发起重启：runner 未就绪',
  });
  assert.equal(unconfirmed.kind, 'saved-restart-unconfirmed');
  assert.equal(unconfirmed.saved, true);
  assert.equal(unconfirmed.tone, 'warning');
  assert.match(unconfirmed.text, /配置已保存/);
  assert.match(unconfirmed.text, /没有拿到重启操作/);
  // 初始 message 原样保留
  assert.match(unconfirmed.text, /runner 未就绪/);

  const restartDone = describeEditOperation({
    action: 'restart',
    status: 'completed',
    restartRequested: true,
    message: '保存完成，开始重启',
  });
  assert.equal(restartDone.kind, 'saved-restarting');
  assert.equal(restartDone.saved, true);
  assert.equal(restartDone.tone, 'success');
  assert.match(restartDone.text, /完成重启/);
  assert.match(restartDone.text, /保存完成，开始重启/);

  const restartFailed = describeEditOperation({
    action: 'restart',
    status: 'failed',
    restartRequested: true,
    message: '配置已保存，重启派发失败',
    steps: [{ action: 'start', target: 'native', status: 'failed', message: '端口占用' }],
  });
  assert.equal(restartFailed.kind, 'saved-restart-failed');
  assert.equal(restartFailed.saved, true);
  assert.equal(restartFailed.tone, 'warning');
  assert.match(restartFailed.text, /配置已保存/);
  assert.match(restartFailed.text, /重启失败/);
  // 不能因为重启失败就报「保存失败」
  assert.doesNotMatch(restartFailed.text, /保存失败/);

  const saveStepDone = describeEditOperation({
    action: 'edit',
    status: 'failed',
    restartRequested: true,
    steps: [{ action: 'save', status: 'completed' }, { action: 'restart', status: 'failed', message: '无运行代次' }],
  });
  assert.equal(saveStepDone.kind, 'saved-step-failed');
  assert.equal(saveStepDone.saved, true);

  const saveFailed = describeEditOperation({
    action: 'edit',
    status: 'failed',
    restartRequested: false,
    message: '校验失败',
  });
  assert.equal(saveFailed.kind, 'save-failed');
  assert.equal(saveFailed.saved, false);
  assert.equal(saveFailed.tone, 'danger');

  const needsReview = describeEditOperation({
    action: 'edit',
    status: 'needsReview',
    restartRequested: true,
  });
  assert.equal(needsReview.kind, 'save-needs-review');
  assert.equal(needsReview.saved, false);

  const pending = describeEditOperation({
    action: 'edit',
    status: 'pending',
    restartRequested: true,
  });
  assert.equal(pending.kind, 'save-unconfirmed');
  assert.equal(pending.saved, false);

  const saveOnly = describeEditOperation({
    action: 'edit',
    status: 'completed',
    restartRequested: false,
  });
  assert.equal(saveOnly.kind, 'saved');
  assert.equal(saveOnly.saved, true);
  assert.doesNotMatch(saveOnly.text, /重启/);
});

test('运行时长：没有启动时间就不算时长', () => {
  const now = Date.parse('2026-01-02T03:04:05Z');
  assert.equal(formatUptime(undefined, now), '');
  assert.equal(formatUptime('2026-01-01T03:04:05Z', now), '1 天 00 小时');
  assert.equal(formatUptime('2026-01-02T02:04:05Z', now), '1 小时 00 分');
  assert.equal(formatUptime('2026-01-02T03:03:35Z', now), '30 秒');
});

test('核对原保存入口：只认后端旗标 === true，不按角色或状态自己算权限', () => {
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview', canReconcileEdit: true }), true);
  // 旗标缺失、false、字符串或数字一律不显示按钮：旧后端与普通用户拿不到入口
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview' }), false);
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview', canReconcileEdit: false }), false);
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview', canReconcileEdit: 'true' }), false);
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview', canReconcileEdit: 1 }), false);
  // 即使状态是待核查，没有旗标也不能开核对
  assert.equal(reconcileEditAvailable({ id: 'op-1', status: 'needsReview', canReconcileEdit: null }), false);
  assert.equal(reconcileEditAvailable(undefined), false);
});

test('操作详情弹窗：打开时固定原编号，详情刷新不清空，关闭或换实例才清空', () => {
  const page = readFileSync(
    new URL('../src/pages/instances/detail/InstanceDetailPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /const \[operationView, setOperationView\] = useState<string \| null>\(null\)/);
  assert.match(page, /onClick=\{\(\) => setOperationView\(extras\.operationId \?\? null\)\}/);
  // 弹窗按固定下来的原编号挂载：核对成功后详情刷新清掉 extras.operationId 也不影响回执显示
  assert.match(page, /\{isAdmin && operationView !== null \?/);
  assert.match(page, /operationId=\{operationView\}/);
  assert.match(page, /onClose=\{\(\) => setOperationView\(null\)\}/);
  assert.doesNotMatch(page, /operationOpen/);
  assert.doesNotMatch(page, /operationId=\{extras\.operationId\}/);
  // 换实例与节点离线两处重置都会清空，共 3 处置空（含 onClose）
  assert.ok(page.match(/setOperationView\(null\)/g).length >= 3);
});

test('核对回执：必须仍是同一个原操作编号，缺编号或状态不当结论', () => {
  assert.deepEqual(readReconcileReceipt({ id: 'op-1', status: 'completed', canReconcileEdit: false }, 'op-1'), {
    kind: 'operation',
    operation: { id: 'op-1', status: 'completed', canReconcileEdit: false },
  });
  assert.equal(readReconcileReceipt({ id: ' op-1 ', status: 'failed' }, 'op-1').kind, 'operation');
  // 换成别的操作、空编号、空状态都不能落进界面
  assert.equal(readReconcileReceipt({ id: 'op-2', status: 'completed' }, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt({ id: '', status: 'completed' }, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt({ id: 'op-1', status: '' }, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt({ id: 7, status: 'completed' }, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt({ ...{ id: 'op-1' } }, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt(null, 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt([], 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt('ok', 'op-1').kind, 'malformed');
  assert.equal(readReconcileReceipt(undefined, 'op-1').kind, 'malformed');
});

test('核对结论：completed 已应用；只有 editReconcileResult=notApplied 的 failed 才算未应用', () => {
  const applied = describeReconcileOutcome({
    id: 'op-1',
    status: 'completed',
    message: '节点按当前定义核实配置已写入',
  });
  assert.equal(applied.kind, 'applied');
  assert.equal(applied.tone, 'success');
  assert.match(applied.text, /已经写入/);
  assert.match(applied.text, /原单标记为已完成/);

  // 只有后端给出的明确标记才算「核实未应用」：给警告色，并带上原回执原因
  const notApplied = describeReconcileOutcome({
    id: 'op-1',
    status: 'failed',
    editReconcileResult: 'notApplied',
    message: '已确认原保存未生效并阻止迟到的原请求',
  });
  assert.equal(notApplied.kind, 'notApplied');
  assert.equal(notApplied.tone, 'warning');
  assert.match(notApplied.title, /未应用/);
  assert.match(notApplied.text, /没有写入/);
  // 原单结束不等于保存成功：不写「已经写入」；原因与步骤沿用原回执，不在提示里重抄
  assert.doesNotMatch(notApplied.text, /已经写入/);
  assert.doesNotMatch(notApplied.text, /已确认原保存未生效并阻止迟到的原请求/);

  // 其他 failed 不能误报成未应用，也不能报成已应用
  for (const extra of [{}, { editReconcileResult: 'somethingElse' }, { editReconcileResult: undefined }]) {
    const failed = describeReconcileOutcome({ id: 'op-1', status: 'failed', ...extra });
    assert.equal(failed.kind, 'failedOther');
    assert.equal(failed.tone, 'warning');
    assert.match(failed.text, /没有核实为「未应用」/);
    assert.match(failed.text, /不能据此认定/);
    // 既不当成已应用，也不当成本次按钮调用失败
    assert.doesNotMatch(failed.text, /原单标记为已完成|核对没有完成/);
    assert.doesNotMatch(failed.text, /核对没有完成/);
  }

  // needsReview / pending / 未识别状态：原单保留，不宣告结论
  for (const status of ['needsReview', 'pending', 'running', 'somethingNew']) {
    const undetermined = describeReconcileOutcome({ id: 'op-1', status });
    assert.equal(undetermined.kind, 'undetermined', status);
    assert.equal(undetermined.tone, 'warning', status);
    assert.match(undetermined.text, /待核查/);
  }

  // 失败步骤的原因原样带出，不用通用文案顶替
  const withStep = describeReconcileOutcome({
    id: 'op-1',
    status: 'failed',
    editReconcileResult: 'notApplied',
    steps: [{ action: 'save', target: 'instances/p-1', status: 'failed', message: '版本已变化，拒绝迟到写入' }],
  });
  assert.doesNotMatch(withStep.text, /版本已变化，拒绝迟到写入/);
});

test('回执不明：只说已按原编号重读，不断言原单没变、不直接提示重试', () => {
  const reread = reconcileUnconfirmedText({
    operationId: 'op-1',
    reason: '请求被拒绝：/api/v1/instance-operations/op-1/reconcile-edit 返回 502',
    rereadLabel: '待核查',
  });
  assert.match(reread, /op-1/);
  assert.match(reread, /返回 502/);
  assert.match(reread, /重新读取/);
  assert.match(reread, /待核查/);
  assert.match(reread, /再决定是否手动核对/);
  assert.match(reread, /再次提交需手动操作/);
  // 不能断言原单没有变化，也不能把「重试」当默认动作
  assert.doesNotMatch(reread, /没有变化|保持原样|未被改动/);
  assert.doesNotMatch(reread, /可以重试|请重试/);

  // 重读也失败：说明要人工核对，不假装有结论
  const readFailed = reconcileUnconfirmedText({ operationId: 'op-2', reason: '网络中断', rereadError: '返回 403' });
  assert.match(readFailed, /op-2/);
  assert.match(readFailed, /网络中断/);
  assert.match(readFailed, /重新读取也没有成功：返回 403/);
  assert.match(readFailed, /人工核对/);
  assert.doesNotMatch(readFailed, /没有变化|保持原样|可以重试/);

  // 接口没给原因时也要写清是「没有返回原因」
  assert.match(reconcileUnconfirmedText({ operationId: 'op-3', reason: '  ', rereadLabel: '失败' }), /没有返回原因/);
});

test('核对接线：POST 原编号、无 body、单层提示、防重复与旧回包隔离', () => {
  const api = readFileSync(new URL('../src/pages/instances/detail/api.ts', import.meta.url), 'utf8');
  const reconcileCall = api.slice(api.indexOf('reconcileEdit:'));
  assert.match(reconcileCall, /reconcile-edit/);
  assert.match(reconcileCall, /method: 'POST'/);
  // 不换目标、不带新配置：请求没有 body；signal 只用于丢弃旧回包
  assert.doesNotMatch(reconcileCall.slice(0, 320), /body:/);
  assert.match(reconcileCall, /signal/);

  const dialog = readFileSync(
    new URL('../src/pages/instances/detail/dialogs/OperationDialog.tsx', import.meta.url),
    'utf8',
  );
  // 入口只看后端旗标，不复制角色判断
  assert.match(dialog, /reconcileEditAvailable\(operation\)/);
  assert.doesNotMatch(dialog, /role\s*===\s*'admin'/);
  assert.match(dialog, /核对原保存/);
  // 防重复：同一旧编号的同步闸门 + 按钮 loading；有结论后不再给第二次核对
  assert.match(dialog, /reconcileInFlightRef\.current/);
  assert.match(dialog, /if \(reconcileInFlightRef\.current\) \{\s*return;/);
  assert.match(dialog, /loading=\{reconciling\}/);
  assert.match(dialog, /reconcileSettled/);
  // 切窗口/关闭取消在途核对，读取代次挡住旧回包
  assert.match(dialog, /reconcileAbortRef\.current\?\.abort\(\)/);
  assert.match(dialog, /scopeRef\.current !== scope/);
  // POST resolve 之后（成功分支）也要先判取消/换代次，再写状态与刷新
  assert.match(
    dialog,
    /await instanceDetailApi\.reconcileEdit\(operationId, controller\.signal\);[\s\S]{0,240}controller\.signal\.aborted \|\| scopeRef\.current !== scope/,
  );
  // 核对在途时不再接受另一次读取，footer 的 GET 刷新也禁用
  assert.match(dialog, /if \(reconcileInFlightRef\.current\) \{\s*return;\s*\}\s*const scope = scopeRef\.current/);
  assert.match(dialog, /disabled=\{reconciling\}/);
  // 进入核对时递增读取代次并收掉读取态：先前在途的 refresh GET 回包作废，不会覆盖核对回执
  assert.match(dialog, /const scope = \+\+scopeRef\.current;\s*setLoading\(false\);/);
  // 只有一个提示位：不再分别维护「结论」和「请求失败」两层提示
  assert.match(dialog, /reconcileNotice/);
  assert.doesNotMatch(dialog, /reconcileFailure\b/);
  assert.doesNotMatch(dialog, /reconcileFailureText/);
  // 回执不可信时只重读原单，不自动再提交
  const handler = dialog.slice(dialog.indexOf('const handleReconcile'), dialog.indexOf('const meta ='));
  assert.ok(handler.length > 0);
  assert.match(handler, /instanceDetailApi\.operation\(operationId\)/);
  assert.equal(handler.match(/instanceDetailApi\.reconcileEdit\(/g).length, 1);
  // 核对本身不派发电源或保存
  assert.doesNotMatch(handler, /\.power\(|\.update\(|\.setGamePreset\(/);
  // 成功后按既有模式刷新原实例（详情页传 reload）
  assert.match(dialog, /onReconciled\?\.\(\)/);
  const page = readFileSync(
    new URL('../src/pages/instances/detail/InstanceDetailPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /onReconciled=\{\(\) => \{[\s\S]{0,160}reload\(\);/);
  // 界面说明收窄成一句：只核对原编辑，不换目标、不重发保存、需手动启动
  assert.match(dialog, /不换目标、不重发保存、需手动启动/);

  // 与后端契约一致：同一路径、无请求体，旗标是只读布尔字段
  const doc = JSON.parse(readFileSync(new URL('../../api/openapi.json', import.meta.url), 'utf8'));
  const reconcilePath = doc.paths['/api/v1/instance-operations/{op}/reconcile-edit'];
  assert.ok(reconcilePath?.post, '核对接口须在 openapi 中声明');
  assert.equal(reconcilePath.post.operationId, 'reconcileInstanceEdit');
  assert.equal(reconcilePath.post.requestBody, undefined);
  const operationSchema = doc.components.schemas.InstanceOperation;
  assert.equal(operationSchema.properties.canReconcileEdit.type, 'boolean');
  assert.equal(operationSchema.properties.canReconcileEdit.readOnly, true);
  // 回执形状：核对返回的仍是原 InstanceOperation，不是新的目标或新编号
  assert.equal(reconcilePath.post.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/InstanceOperation');
});

test('磁盘配额展示：十进制字节字符串、未知不当零，进度仅用于展示且封顶', () => {
  assert.equal(storageUsedBytes(undefined), null);
  assert.equal(storageUsedBytes('0'), 0n);
  assert.equal(storageUsedBytes('abc'), null);
  assert.equal(storageUsedBytes('-1'), null);
  assert.equal(storageUsedBytes('18446744073709551615'), 18446744073709551615n);
  assert.equal(storageUsedBytes('18446744073709551616'), null);
  assert.equal(storageQuotaBytes(null), null);
  assert.equal(storageQuotaBytes(0), null);
  assert.equal(storageQuotaBytes(1), 1_000_000n);
  assert.equal(
    storageQuotaBytes(STORAGE_QUOTA_MAX_MB),
    BigInt(STORAGE_QUOTA_MAX_MB) * 1_000_000n,
  );
  assert.equal(formatStorageBytes(undefined), '—');
  assert.equal(formatStorageBytes('0'), '0 B');
  assert.equal(formatStorageBytes('1500000'), '1.5 MB');
  assert.equal(formatStorageQuotaMb(null), '不限制');
  assert.equal(formatStorageQuotaMb(1), '1 MB');
  assert.equal(formatStorageQuotaMb(1500), '1.5 GB');
  assert.equal(formatStorageBytes(storageQuotaBytes(STORAGE_QUOTA_MAX_MB)), '9.2 EB');
  assert.equal(storageUsagePercent(undefined, 100), null);
  assert.equal(storageUsagePercent('1500000', null), null);
  assert.equal(storageUsagePercent('500000', 1), 50);
  assert.equal(storageUsagePercent('1500000', 1), 100);
  assert.match(storageWriteBlockedMessage(''), /仅可查看、下载和删除/);
  assert.equal(
    storageWriteBlockedMessage('账本暂不可用'),
    '账本暂不可用。当前仅可查看、下载和删除文件；上传、编辑和其他写入已停用。',
  );
});

test('磁盘锁定电源矩阵：只禁用状态换形中的开启与重启，停止和立即终止保持可用', () => {
  const unlockCase = powerButtons({
    state: 'running',
    hasRun: true,
    busy: false,
    gracefulStop: true,
    forceStop: true,
  });
  assert.equal(applyStoragePowerBlock(unlockCase, { locked: false }), unlockCase);
  assert.match(storagePowerBlockHint(''), /不能启动或重启/);
  assert.match(storagePowerBlockHint('账本暂不可用'), /账本暂不可用/);

  const stopped = applyStoragePowerBlock(
    powerButtons({
      state: 'stopped',
      hasRun: false,
      busy: false,
      gracefulStop: true,
      forceStop: true,
    }),
    { locked: true, reason: '磁盘占用超出配额' },
  );
  assert.equal(stopped.find((button) => button.action === 'start')?.disabled, true);
  assert.match(stopped.find((button) => button.action === 'start')?.hint ?? '', /磁盘占用超出配额/);

  const running = applyStoragePowerBlock(
    powerButtons({
      state: 'running',
      hasRun: true,
      busy: false,
      gracefulStop: true,
      forceStop: true,
    }),
    { locked: true },
  );
  assert.equal(running.find((button) => button.action === 'restart')?.disabled, true);
  assert.equal(running.find((button) => button.action === 'stop')?.disabled, false);

  const stopping = applyStoragePowerBlock(
    powerButtons({
      state: 'stopping',
      hasRun: true,
      busy: false,
      gracefulStop: true,
      forceStop: true,
    }),
    { locked: true },
  );
  assert.equal(stopping.find((button) => button.action === 'forceStop')?.disabled, false);
  assert.equal(stopping.find((button) => button.action === 'restart')?.disabled, true);

  const existingBlocks = applyPowerBlocks(unlockCase, ['stop']);
  const storageStillAllowsStop = applyStoragePowerBlock(existingBlocks, { locked: true });
  assert.equal(storageStillAllowsStop.find((button) => button.action === 'stop')?.disabled, true);
  assert.equal(storageStillAllowsStop.find((button) => button.action === 'restart')?.disabled, true);
});
