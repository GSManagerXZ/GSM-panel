/**
 * 首页概览与节点路由扩展纯逻辑测试：
 * node --test tests/dashboard.test.mjs
 * 覆盖时钟格式化、按节点实例统计、插件健康检查、系统健康状态聚合（「所有服务运行正常」vs「待处理」）、
 * 节点离线去重以及 #/nodes/{nodeId} 路由编码/解析。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectAdminHealth,
  collectUserHealth,
  formatClockParts,
  inspectInstanceAnomaly,
  summarizeInstancesByNode,
  summarizeNodePlugins,
} from '../src/pages/dashboard/model.ts';
import { locationHash, nodeHash, resolveLocation } from '../src/routes.ts';

const onlineNode = (id, name) => ({
  id,
  name,
  endpoint: `https://${id}.local:9443`,
  status: 'online',
});

const baseInstance = (overrides = {}) => ({
  id: 'inst-1',
  nodeId: 'node-a',
  nodeName: '主节点',
  name: 'MC 生存服',
  mode: 'native',
  status: 'normal',
  state: 'running',
  ...overrides,
});

const healthyInventory = {
  bootId: 'boot-1',
  supportsReload: true,
  supportsConfigEdit: true,
  installed: [
    {
      metadata: { pluginId: 'process.native', name: '原生进程', description: '', version: '1.0.0' },
      packageDigest: 'a'.repeat(64),
      enabled: true,
      uninstallPending: false,
      customReload: false,
      hasEditableConfig: false,
    },
    {
      metadata: { pluginId: 'node.monitor', name: '节点资源监控', description: '', version: '0.1.0' },
      packageDigest: 'b'.repeat(64),
      enabled: true,
      uninstallPending: false,
      customReload: false,
      hasEditableConfig: false,
    },
  ],
  candidates: [],
  catalogProblems: [],
  capabilities: [
    { pluginId: 'process.native', pluginVersion: '1.0.0', generation: '1', actions: [], streamingMethods: [] },
    { pluginId: 'node.monitor', pluginVersion: '0.1.0', generation: '1', actions: [], streamingMethods: [] },
  ],
};

test('时钟格式化固定按北京时间输出 HH:mm:ss、中文日期与星期', () => {
  const sample = new Date('2026-12-13T01:05:07Z');
  const parts = formatClockParts(sample);
  assert.equal(parts.time, '09:05:07');
  assert.equal(parts.dateText, '2026年12月13日');
  assert.equal(parts.weekday, '星期日');
  assert.equal(parts.timezone, '北京时间');
  const crossYear = formatClockParts(new Date('2026-12-31T16:30:05Z'));
  assert.equal(crossYear.time, '00:30:05');
  assert.equal(crossYear.dateText, '2027年01月01日');
  assert.equal(crossYear.weekday, '星期五');
});

test('按节点统计实例数量：准确区分运行中、已停止、其他与异常', () => {
  const { overall, byNodeId } = summarizeInstancesByNode([
    baseInstance({ id: 'i1', nodeId: 'n1', state: 'running', status: 'normal' }),
    baseInstance({ id: 'i2', nodeId: 'n1', state: 'stopped', status: 'normal' }),
    baseInstance({ id: 'i3', nodeId: 'n1', state: 'error', status: 'normal' }),
    baseInstance({ id: 'i4', nodeId: 'n2', state: 'running', status: 'deploymentFailed', deploymentError: '下载失败' }),
    baseInstance({ id: 'i5', nodeId: 'n2', state: 'exited', status: 'normal' }),
  ]);

  assert.deepEqual(overall, { total: 5, running: 1, stopped: 2, other: 2, abnormal: 2 });
  assert.deepEqual(byNodeId.n1, { total: 3, running: 1, stopped: 1, other: 1, abnormal: 1 });
  assert.deepEqual(byNodeId.n2, { total: 2, running: 0, stopped: 1, other: 1, abnormal: 1 });
});

test('插件健康汇总：识别插件报错、待卸载、启用未就绪与目录问题', () => {
  assert.equal(summarizeNodePlugins(healthyInventory).problemCount, 0);

  const broken = summarizeNodePlugins({
    ...healthyInventory,
    installed: [
      {
        ...healthyInventory.installed[0],
        problem: { code: 'ERR', message: 'Worker 崩溃' },
      },
      {
        ...healthyInventory.installed[1],
        uninstallPending: true,
      },
      {
        metadata: { pluginId: 'file.manager', name: '文件管理', description: '', version: '1.0.0' },
        packageDigest: 'c'.repeat(64),
        enabled: true,
        uninstallPending: false,
        customReload: false,
        hasEditableConfig: false,
      },
    ],
    catalogProblems: [{ code: 'CAT', message: '候选包损坏' }],
  });

  assert.equal(broken.checked, true);
  assert.equal(broken.problemCount, 4);
  assert.equal(broken.issues[0].severity, 'danger');
  assert.match(broken.issues[2].reason, /未进入就绪能力表/);
});

test('系统运行状态：全部节点在线、插件就绪且实例无异常时返回 healthy', () => {
  const report = collectAdminHealth({
    nodes: [onlineNode('node-a', '主节点'), onlineNode('node-b', '备用节点')],
    instances: [
      baseInstance({ id: 'i1', nodeId: 'node-a', state: 'running' }),
      baseInstance({ id: 'i2', nodeId: 'node-b', state: 'stopped' }),
    ],
    pluginsByNodeId: { 'node-a': healthyInventory, 'node-b': healthyInventory },
    pluginErrorsByNodeId: {},
    resourcesByNodeId: {
      'node-a': { state: 'available', sampledAt: '2026-12-13T07:00:00Z', sample: null },
      'node-b': { state: 'available', sampledAt: '2026-12-13T07:00:00Z', sample: null },
    },
    hasLoadError: false,
  });

  assert.equal(report.status, 'healthy');
  assert.equal(report.counts.totalIssues, 0);
  assert.deepEqual(report.issues, []);
});

test('系统运行状态：节点离线、插件异常、实例异常均触发待处理（attention）且离线节点实例不刷屏', () => {
  const report = collectAdminHealth({
    nodes: [
      onlineNode('node-a', '在线节点'),
      { id: 'node-off', name: '离线节点', endpoint: 'https://off:9443', status: 'offline', reason: '连接超时' },
    ],
    instances: [
      baseInstance({ id: 'i-off-1', nodeId: 'node-off', status: 'nodeOffline', state: 'unknown' }),
      baseInstance({ id: 'i-off-2', nodeId: 'node-off', status: 'nodeOffline', state: 'unknown' }),
      baseInstance({
        id: 'i-bad',
        nodeId: 'node-a',
        name: '帕鲁服',
        status: 'deploymentFailed',
        deploymentError: 'SteamCMD 退出码 5',
      }),
    ],
    pluginsByNodeId: {
      'node-a': {
        ...healthyInventory,
        installed: [
          {
            ...healthyInventory.installed[0],
            problem: { code: 'ERR', message: '插件启动失败' },
          },
        ],
      },
    },
    pluginErrorsByNodeId: {},
    resourcesByNodeId: {
      'node-a': { state: 'failed', sampledAt: null, sample: null },
    },
    hasLoadError: false,
  });

  assert.equal(report.status, 'attention');
  assert.equal(report.counts.nodeIssues, 1);
  assert.equal(report.counts.pluginIssues, 1);
  assert.equal(report.counts.monitorIssues, 1);
  // 离线节点上的 2 个 nodeOffline 实例折叠在节点离线告警中，只额外计入在线节点的异常实例 i-bad
  assert.equal(report.counts.instanceIssues, 1);
  assert.equal(report.counts.totalIssues, 4);
  assert.match(
    report.issues.find((item) => item.category === 'node').title,
    /影响 2 个已登记实例/,
  );
});

test('零节点或核心接口读取失败时不谎报所有服务运行正常', () => {
  const emptyReport = collectAdminHealth({
    nodes: [],
    instances: [],
    pluginsByNodeId: {},
    pluginErrorsByNodeId: {},
    resourcesByNodeId: {},
    hasLoadError: false,
  });
  assert.equal(emptyReport.status, 'empty');

  const incompleteReport = collectAdminHealth({
    nodes: [onlineNode('node-a', '节点 A')],
    instances: [],
    pluginsByNodeId: {},
    pluginErrorsByNodeId: {},
    resourcesByNodeId: {},
    hasLoadError: true,
  });
  assert.equal(incompleteReport.status, 'incomplete');
});

test('普通用户健康聚合只检查已分配实例，不依赖节点数据', () => {
  assert.equal(collectUserHealth([], false).status, 'empty');
  assert.equal(
    collectUserHealth([baseInstance({ state: 'running', status: 'normal' })], false).status,
    'healthy',
  );
  const bad = collectUserHealth(
    [baseInstance({ state: 'running', expiryPending: true })],
    false,
  );
  assert.equal(bad.status, 'attention');
  assert.equal(bad.counts.instanceIssues, 1);
  assert.ok(inspectInstanceAnomaly(baseInstance({ operationStatus: 'needsReview' })));
});

test('节点离线不叠加普通在途操作，关键操作的待核查仍单独提示且不当作成功', () => {
  const report = collectAdminHealth({
    nodes: [
      { id: 'node-off', name: '离线节点', endpoint: 'https://off:9443', status: 'offline', reason: '连接超时' },
    ],
    instances: [
      // 普通电源操作在后端投影为运行中：只保留节点离线告警，不再叠一条待核查
      baseInstance({
        id: 'i-power',
        nodeId: 'node-off',
        operationId: 'op-power',
        operationStatus: 'running',
      }),
      // 关键操作（编辑/删除/创建等）的待核查：节点离线时仍要显示风险，不能标成成功或藏掉
      baseInstance({
        id: 'i-critical',
        nodeId: 'node-off',
        name: '关键保存实例',
        operationId: 'op-critical',
        operationStatus: 'needsReview',
      }),
    ],
    pluginsByNodeId: {},
    pluginErrorsByNodeId: {},
    resourcesByNodeId: {},
    hasLoadError: false,
  });
  assert.equal(report.status, 'attention');
  assert.equal(report.counts.nodeIssues, 1);
  assert.equal(report.counts.instanceIssues, 1);
  const critical = report.issues.find((item) => item.category === 'instance');
  assert.match(critical.title, /最近操作待核查/);
  assert.equal(critical.severity, 'warning');
  assert.equal(
    report.issues.some((item) => item.instanceId === 'i-power'),
    false,
  );
});

test('节点详情路由解析与编码：管理员可直达 #/nodes/{nodeId}，普通用户仍退回概览', () => {
  assert.equal(nodeHash('node-alpha'), '#/nodes/node-alpha');
  assert.equal(locationHash({ route: 'nodes', nodeId: 'node-alpha' }), '#/nodes/node-alpha');
  assert.deepEqual(resolveLocation('#/nodes/node-alpha', 'admin'), {
    route: 'nodes',
    nodeId: 'node-alpha',
  });
  assert.deepEqual(resolveLocation('#/nodes', 'admin'), { route: 'nodes' });
  assert.deepEqual(resolveLocation('#/nodes/node-alpha', 'user'), { route: 'dashboard' });
});
