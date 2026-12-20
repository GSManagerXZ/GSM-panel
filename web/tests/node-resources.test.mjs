/**
 * 节点资源监控纯逻辑回归：响应校验、缺失值口径、旧样本状态、逐核/内存条文案、
 * 24 小时历史缺口断线、轮询间隔与迟到响应闸门。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_REFRESH_MS,
  LIVE_REFRESH_MS,
  MAX_HISTORY_POINTS,
  buildChartSegments,
  chartMaxValue,
  coreAriaLabel,
  coreCountText,
  cpuModelText,
  formatByteValue,
  formatPercent,
  formatRate,
  formatRateString,
  formatChinaClock,
  historyDomain,
  historyRangeText,
  historyRefreshDelay,
  historyValueSeries,
  livePollDelay,
  liveRetryDelay,
  memoryModuleSpec,
  memoryModuleTitle,
  memoryUsedPercent,
  parseByteString,
  readNodeResourceHistory,
  readNodeResourceView,
  resourceDisplayState,
  resourceStateMeta,
  resourceStateNotice,
  sampleTimeText,
  shouldApplyResourceResponse,
  usageStrokeColor,
  recentHistoryDomain,
  nearestTimedValue,
  formatCompactSampleClock,
} from '../src/components/nodeResources/model.ts';

function validView() {
  return {
    state: 'available',
    sampledAt: '2026-12-13T05:00:00Z',
    sample: {
      cpu: {
        model: 'AMD EPYC 7B13',
        usagePercent: 12.5,
        cores: [
          { id: '0', usagePercent: 10 },
          { id: '1', usagePercent: null },
        ],
      },
      memory: {
        totalBytes: '34359738368',
        availableBytes: '17179869184',
        usedBytes: '17179869184',
        modules: [
          {
            partNumber: 'M393A2K43DB3',
            type: 'DDR4',
            capacityBytes: '17179869184',
            speedMTs: 3200,
            configuredSpeedMTs: 2933,
          },
        ],
      },
      network: { receiveBytesPerSecond: '1024', sendBytesPerSecond: '2048' },
      disk: { readBytesPerSecond: '4096', writeBytesPerSecond: '8192' },
    },
  };
}

test('实时视图：保留缺失项与逐核 null，未知状态或畸形 sample 不猜', () => {
  const view = readNodeResourceView(validView());
  assert.equal(view.state, 'available');
  assert.equal(view.sampledAt, '2026-12-13T05:00:00Z');
  assert.equal(view.sample.cpu.model, 'AMD EPYC 7B13');
  assert.equal(view.sample.cpu.usagePercent, 12.5);
  assert.equal(view.sample.cpu.cores[1].usagePercent, null);
  assert.equal(view.sample.memory.totalBytes, '34359738368');
  assert.equal(view.sample.memory.modules[0].partNumber, 'M393A2K43DB3');
  assert.equal(view.sample.network.receiveBytesPerSecond, '1024');
  assert.equal(view.sample.disk.writeBytesPerSecond, '8192');

  assert.equal(readNodeResourceView({ state: 'unknown', sampledAt: null, sample: null }), null);
  assert.equal(readNodeResourceView({ state: 'available', sampledAt: 'bad', sample: 'bad' }), null);
  assert.equal(readNodeResourceView({ state: 'offline', sampledAt: 'bad', sample: null }).sampledAt, null);

  const waiting = readNodeResourceView({ state: 'waiting', sampledAt: null, sample: null });
  assert.equal(waiting.sample, null);
  const partial = readNodeResourceView({
    state: 'partial',
    sampledAt: '2026-12-13T05:00:00Z',
    sample: { cpu: { model: null, usagePercent: null, cores: [] } },
  });
  assert.equal(partial.state, 'partial');
  assert.equal(partial.sample.cpu.model, null);
  assert.equal(partial.sample.memory.totalBytes, null);
  assert.equal(partial.sample.network.receiveBytesPerSecond, null);
});

test('历史解析：排序、重复覆盖、to 排他、坏点跳过、最多 1440 点', () => {
  const points = [
    { at: '2026-12-13T00:02:00Z', cpuUsagePercent: 20, memoryUsagePercent: 30 },
    { at: '2026-12-13T00:00:00Z', cpuUsagePercent: 10, memoryUsagePercent: null },
    { at: '2026-12-13T00:03:00Z', cpuUsagePercent: 40, memoryUsagePercent: 50 },
    { at: 'bad', cpuUsagePercent: 60, memoryUsagePercent: 60 },
    { at: '2026-12-13T00:02:00Z', cpuUsagePercent: 22, memoryUsagePercent: 32 },
  ];
  const history = readNodeResourceHistory({
    from: '2026-12-13T00:00:00Z',
    to: '2026-12-13T00:03:00Z',
    stepSeconds: 60,
    points,
  });
  assert.equal(history.points.length, 2);
  assert.equal(history.points[0].at, '2026-12-13T00:00:00Z');
  assert.equal(history.points[1].cpuUsagePercent, 22);
  assert.equal(history.points[1].memoryUsagePercent, 32);
  assert.equal(history.points.some((point) => point.at === '2026-12-13T00:03:00Z'), false);

  const many = Array.from({ length: 1500 }, (_, index) => ({
    at: new Date(Date.UTC(2026, 11, 12, 0, index)).toISOString(),
    cpuUsagePercent: index % 100,
    memoryUsagePercent: 50,
    receiveBytesPerSecond: '0',
    sendBytesPerSecond: '0',
    readBytesPerSecond: '0',
    writeBytesPerSecond: '0',
  }));
  const capped = readNodeResourceHistory({
    from: '2026-12-12T00:00:00Z',
    to: '2026-12-14T00:00:00Z',
    stepSeconds: 60,
    points: many,
  });
  assert.equal(capped.points.length, MAX_HISTORY_POINTS);
  assert.equal(capped.points[0].at, many[60].at);

  assert.equal(
    readNodeResourceHistory({ from: '2026-12-13T00:00:00Z', to: '2026-12-13T00:00:00Z', stepSeconds: 60, points: [] }),
    null,
  );
  assert.equal(
    readNodeResourceHistory({ from: '2026-12-13T00:00:00Z', to: '2026-12-13T01:00:00Z', stepSeconds: 0, points: [] }),
    null,
  );
});

test('缺失值显示：null 不当 0，字节串与速率按实际换算', () => {
  assert.equal(parseByteString('0'), 0);
  assert.equal(parseByteString('1024'), 1024);
  assert.equal(parseByteString(null), null);
  assert.equal(parseByteString('-1'), null);
  assert.equal(parseByteString('1.5'), null);
  assert.equal(formatPercent(null), '—');
  assert.equal(formatPercent(0), '0.0%');
  assert.equal(formatPercent(12.34), '12.3%');
  assert.equal(formatRate(null), '—');
  assert.equal(formatRate(0), '0 B/s');
  assert.equal(formatRate(1536), '1.5 KiB/s');
  assert.equal(formatRateString('2048'), '2.0 KiB/s');
  assert.equal(formatByteValue('17179869184'), '16 GiB');
  assert.equal(formatByteValue(null), '—');
});

test('内存与 CPU 文案：用量只由 used/total 计算，型号缺失明确说明', () => {
  const memory = { totalBytes: '100', availableBytes: '20', usedBytes: '80', modules: null };
  assert.equal(memoryUsedPercent(memory), 80);
  assert.equal(memoryUsedPercent({ ...memory, totalBytes: '0' }), null);
  assert.equal(memoryUsedPercent({ ...memory, usedBytes: null }), null);
  assert.equal(memoryUsedPercent({ ...memory, usedBytes: '200' }), 100);

  const sample = validView().sample;
  assert.equal(cpuModelText(sample), 'AMD EPYC 7B13');
  assert.equal(cpuModelText({ ...sample, cpu: { ...sample.cpu, model: null } }), '节点未提供 CPU 型号');
  assert.equal(coreCountText([]), '节点未提供逐核心占用');
  assert.equal(coreCountText(sample.cpu.cores), '共 2 个逻辑核心，其中 1 个未报告');
  assert.equal(coreAriaLabel({ id: '0', usagePercent: 10 }), '逻辑核心 0：10.0%');
  assert.equal(coreAriaLabel({ id: '1', usagePercent: null }), '逻辑核心 1：节点未报告占用');
});

test('内存条：料号/规格缺失逐项显示，不把 null 拼进文案', () => {
  assert.equal(memoryModuleTitle({ partNumber: null }), '未提供料号');
  assert.equal(memoryModuleTitle({ partNumber: '  ' }), '未提供料号');
  assert.equal(memoryModuleTitle({ partNumber: 'X' }), 'X');
  assert.equal(
    memoryModuleSpec({
      partNumber: null,
      type: 'DDR4',
      capacityBytes: '17179869184',
      speedMTs: 3200,
      configuredSpeedMTs: 2933,
    }),
    'DDR4 · 16 GiB · 3200 MT/s · 配置 2933 MT/s',
  );
  assert.equal(
    memoryModuleSpec({
      partNumber: null,
      type: null,
      capacityBytes: null,
      speedMTs: null,
      configuredSpeedMTs: null,
    }),
    '未提供规格',
  );
});

test('状态与旧样本：非实时状态标明时间，available 不额外占提示', () => {
  assert.deepEqual(resourceStateMeta('available'), { label: '实时', tone: 'green', realtime: true });
  assert.deepEqual(resourceStateMeta('stale'), { label: '旧样本', tone: 'amber', realtime: false });
  assert.equal(resourceDisplayState('available', true), 'stale');
  assert.equal(resourceDisplayState('partial', true), 'stale');
  assert.equal(resourceDisplayState('available', false), 'available');
  assert.equal(resourceStateNotice('available', '2026-12-13T05:00:00Z', true), null);
  assert.equal(resourceStateNotice('partial', '2026-12-13T05:00:00Z', true).type, 'warning');
  assert.match(
    resourceStateNotice('offline', '2026-12-13T05:00:00Z', true).description,
    /2026-12-13 13:00:00/,
  );
  assert.equal(resourceStateNotice('unsupported', null, false).type, 'warning');
  assert.match(resourceStateNotice('stale', null, false).description, /旧状态/);
  assert.equal(sampleTimeText('available', '2026-12-13T05:00:00Z'), '采样于（北京时间）2026-12-13 13:00:00');
  assert.equal(sampleTimeText('offline', '2026-12-13T05:00:00Z'), '旧样本采样于（北京时间）2026-12-13 13:00:00');
  assert.equal(sampleTimeText('waiting', null), '未返回采样时间');
});

test('历史序列与断线：空点和缺失分钟都断开，不连成斜线', () => {
  const points = [
    { at: '2026-12-13T00:00:00Z', cpuUsagePercent: 10, memoryUsagePercent: 20 },
    { at: '2026-12-13T00:01:00Z', cpuUsagePercent: 20, memoryUsagePercent: 21 },
    { at: '2026-12-13T00:03:00Z', cpuUsagePercent: 40, memoryUsagePercent: 22 },
    { at: '2026-12-13T00:04:00Z', cpuUsagePercent: 50, memoryUsagePercent: 23 },
    { at: '2026-12-13T00:05:00Z', cpuUsagePercent: 60, memoryUsagePercent: 24 },
  ];
  const series = historyValueSeries(points, (point) => point.cpuUsagePercent);
  assert.deepEqual(series.map((item) => item.value), [10, 20, 40, 50, 60]);
  const domain = historyDomain('2026-12-13T00:00:00Z', '2026-12-13T00:06:00Z');
  assert.ok(domain);
  const segments = buildChartSegments(series, domain, 60, 600, 126, 100);
  // 00:00-00:01 一段；00:03-00:05 一段；中间缺 00:02 不连接
  assert.equal(segments.length, 2);

  const withNull = historyValueSeries(
    [
      { at: '2026-12-13T00:00:00Z', cpuUsagePercent: 10 },
      { at: '2026-12-13T00:01:00Z', cpuUsagePercent: null },
      { at: '2026-12-13T00:02:00Z', cpuUsagePercent: 30 },
      { at: '2026-12-13T00:03:00Z', cpuUsagePercent: 40 },
    ],
    (point) => point.cpuUsagePercent,
  );
  assert.equal(
    buildChartSegments(withNull, historyDomain('2026-12-13T00:00:00Z', '2026-12-13T00:04:00Z'), 60, 600, 126, 100).length,
    1,
  );
  assert.equal(chartMaxValue([series]), 66);
  assert.equal(chartMaxValue([series], 100), 100);
});

test('轮询与响应闸门：状态决定间隔，隐藏/换代/换目标丢弃迟到响应', () => {
  assert.equal(LIVE_REFRESH_MS, 5000);
  assert.equal(HISTORY_REFRESH_MS, 60000);
  assert.equal(livePollDelay('available'), 5000);
  assert.equal(livePollDelay('partial'), 5000);
  assert.equal(livePollDelay('stale'), 5000);
  assert.equal(livePollDelay('waiting'), 5000);
  assert.equal(livePollDelay('offline'), 30000);
  assert.equal(livePollDelay('maintenance'), 30000);
  assert.equal(livePollDelay('failed'), 30000);
  assert.equal(livePollDelay('unsupported'), null);
  assert.equal(liveRetryDelay(0), 5000);
  assert.equal(liveRetryDelay(1), 10000);
  assert.equal(liveRetryDelay(3), 30000);
  assert.equal(historyRefreshDelay(0), 60000);
  assert.equal(historyRefreshDelay(2), 240000);

  const base = {
    requestGeneration: 3,
    currentGeneration: 3,
    requestNodeId: 'node-a',
    currentNodeId: 'node-a',
    visible: true,
  };
  assert.equal(shouldApplyResourceResponse(base), true);
  assert.equal(shouldApplyResourceResponse({ ...base, currentGeneration: 4 }), false);
  assert.equal(shouldApplyResourceResponse({ ...base, currentNodeId: 'node-b' }), false);
  assert.equal(shouldApplyResourceResponse({ ...base, visible: false }), false);
});

test('历史区间与时间轴：数据按 UTC 分钟、展示按北京时间、排他 to、无有效点返回空', () => {
  const history = {
    from: '2026-12-13T00:00:00Z',
    to: '2026-12-13T01:00:00Z',
    stepSeconds: 60,
    points: [],
  };
  assert.match(historyRangeText(history), /历史区间（北京时间）2026-12-13 08:00:00 至 2026-12-13 09:00:00 前/);
  assert.match(historyRangeText(history), /60 秒/);
  assert.equal(formatChinaClock('2026-12-13T05:07:00Z'), '13:07');
  assert.equal(formatChinaClock('bad'), '—');
  assert.equal(historyDomain('bad', '2026-12-13T01:00:00Z'), null);
});

test('视觉色阶、近期趋势窗口与悬停采样点查找：严格遵循缺失不插值', () => {
  assert.equal(usageStrokeColor(null, 'primary'), 'var(--semi-color-fill-2)');
  assert.equal(usageStrokeColor(42, 'info'), 'var(--semi-color-info)');
  assert.equal(usageStrokeColor(78, 'primary'), 'var(--semi-color-warning)');
  assert.equal(usageStrokeColor(92, 'primary'), 'var(--semi-color-danger)');

  const fullHistory = {
    from: '2026-12-12T00:00:00Z',
    to: '2026-12-13T00:00:00Z',
    stepSeconds: 60,
    points: [
      { at: '2026-12-12T23:10:00Z', cpuUsagePercent: 20, memoryUsagePercent: 40, receiveBytesPerSecond: null, sendBytesPerSecond: null, readBytesPerSecond: null, writeBytesPerSecond: null },
      { at: '2026-12-12T23:50:00Z', cpuUsagePercent: 30, memoryUsagePercent: 42, receiveBytesPerSecond: null, sendBytesPerSecond: null, readBytesPerSecond: null, writeBytesPerSecond: null },
    ],
  };
  const recent = recentHistoryDomain(fullHistory, 120);
  assert.equal(recent.toMs - recent.fromMs, 120 * 60_000);

  const oldOnlyHistory = {
    ...fullHistory,
    points: [
      { at: '2026-12-12T02:00:00Z', cpuUsagePercent: 10, memoryUsagePercent: 20, receiveBytesPerSecond: null, sendBytesPerSecond: null, readBytesPerSecond: null, writeBytesPerSecond: null },
      { at: '2026-12-12T02:01:00Z', cpuUsagePercent: 12, memoryUsagePercent: 20, receiveBytesPerSecond: null, sendBytesPerSecond: null, readBytesPerSecond: null, writeBytesPerSecond: null },
    ],
  };
  const fallback = recentHistoryDomain(oldOnlyHistory, 120);
  assert.equal(fallback.toMs - fallback.fromMs, 24 * 60 * 60_000);

  const series = [
    { t: 100_000, value: 10 },
    { t: 220_000, value: 30 },
  ];
  assert.equal(nearestTimedValue(series, 110_000, 45_000)?.value, 10);
  assert.equal(nearestTimedValue(series, 160_000, 30_000), null);

  assert.equal(formatCompactSampleClock(null), '—');
  assert.equal(formatCompactSampleClock('bad'), '—');
  assert.equal(formatCompactSampleClock('2026-12-13T05:07:09Z'), '13:07:09');
});
