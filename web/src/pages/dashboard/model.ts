/**
 * 首页概览纯逻辑：实时时钟格式化、按节点实例统计、节点插件健康汇总、
 * 以及系统运行状态判定（「所有服务运行正常」vs「待处理」警告明细）。
 * 零 React/DOM 依赖，便于 node --test 回归验证。
 */
import type { InstanceSummary } from '../../api/instances';
import type { NodePluginInventory, NodeRecord } from '../../api/nodes';
import type { NodeResourceView } from '../../api/nodeResources';

export interface ClockParts {
  /** 北京时间 HH:mm:ss */
  time: string;
  /** 北京时间日期，YYYY年MM月DD日 */
  dateText: string;
  /** 星期日 ~ 星期六 */
  weekday: string;
  /** 固定为北京时间 */
  timezone: string;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, '0');
}

export function formatClockParts(date: Date): ClockParts {
  // 固定换算到 UTC+8，不读取浏览器本地时区，避免同一面板在不同电脑上显示不同时间
  const china = new Date(date.getTime() + CHINA_OFFSET_MS);
  const year = china.getUTCFullYear();
  const month = pad2(china.getUTCMonth() + 1);
  const day = pad2(china.getUTCDate());
  const hours = pad2(china.getUTCHours());
  const minutes = pad2(china.getUTCMinutes());
  const seconds = pad2(china.getUTCSeconds());
  const weekday = WEEKDAYS[china.getUTCDay()] ?? '';

  return {
    time: `${hours}:${minutes}:${seconds}`,
    dateText: `${year}年${month}月${day}日`,
    weekday,
    timezone: '北京时间',
  };
}

export interface NodeInstanceStats {
  total: number;
  running: number;
  stopped: number;
  other: number;
  abnormal: number;
}

export function emptyInstanceStats(): NodeInstanceStats {
  return { total: 0, running: 0, stopped: 0, other: 0, abnormal: 0 };
}

export interface InstanceIssueDetail {
  instanceId: string;
  instanceName: string;
  nodeId: string;
  nodeName: string;
  severity: 'danger' | 'warning';
  title: string;
  detail: string;
  /** 是否单纯由于所在节点离线造成；用于多节点全局告警去重 */
  causedByNodeOffline: boolean;
}

export function inspectInstanceAnomaly(
  instance: InstanceSummary,
  nodeNameFallback?: string,
): InstanceIssueDetail | null {
  const nodeName = (instance.nodeName ?? nodeNameFallback ?? instance.nodeId).trim() || instance.nodeId;
  const status = (instance.status ?? 'normal').trim();
  const state = (instance.state ?? '').trim().toLowerCase();
  const opStatus = (instance.operationStatus ?? '').trim();

  if (status === 'deploymentFailed') {
    const err = (instance.deploymentError ?? '').trim();
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      nodeId: instance.nodeId,
      nodeName,
      severity: 'danger',
      title: `实例「${instance.name}」部署失败`,
      detail: err === '' ? `节点 ${nodeName} 上最近一次部署或维护操作失败，请进入实例详情核查。` : err,
      causedByNodeOffline: false,
    };
  }

  if (status === 'nodeOffline') {
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      nodeId: instance.nodeId,
      nodeName,
      severity: 'danger',
      title: `实例「${instance.name}」所在节点离线`,
      detail: `节点「${nodeName}」当前离线，无法核实该实例的实时运行状态。`,
      causedByNodeOffline: true,
    };
  }

  if (state === 'error' || state === 'failed') {
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      nodeId: instance.nodeId,
      nodeName,
      severity: 'danger',
      title: `实例「${instance.name}」运行异常`,
      detail: `节点「${nodeName}」报告实例运行状态为「${state === 'failed' ? '失败' : '异常'}」，请检查日志或进程状态。`,
      causedByNodeOffline: false,
    };
  }

  if (instance.expiryPending === true) {
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      nodeId: instance.nodeId,
      nodeName,
      severity: 'warning',
      title: `实例「${instance.name}」已到期尚未停机`,
      detail: `节点「${nodeName}」上该实例已过到期时间但仍未确认停止，请核对停机状态。`,
      causedByNodeOffline: false,
    };
  }

  // 后端会把普通电源/到期停机的存量 needsReview 投影为 running；
  // 这里读到的 needsReview 只应是仍需人工核查的关键实例操作（创建、编辑、删除等），
  // 即使节点离线也不隐藏该风险，也不把 failed 说成成功。
  if (opStatus === 'failed' || opStatus === 'needsReview') {
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      nodeId: instance.nodeId,
      nodeName,
      severity: opStatus === 'failed' ? 'danger' : 'warning',
      title:
        opStatus === 'failed'
          ? `实例「${instance.name}」最近操作失败`
          : `实例「${instance.name}」最近操作待核查`,
      detail: `节点「${nodeName}」上的实例操作需要人工确认结果，请进入详情查看。`,
      causedByNodeOffline: false,
    };
  }

  return null;
}

/** 按节点聚合实例统计，口径与后端 summarizeInstanceViews 保持一致 */
export function summarizeInstancesByNode(
  instances: readonly InstanceSummary[],
): {
  overall: NodeInstanceStats;
  byNodeId: Record<string, NodeInstanceStats>;
} {
  const overall = emptyInstanceStats();
  const byNodeId: Record<string, NodeInstanceStats> = {};

  for (const instance of instances) {
    const bucket = byNodeId[instance.nodeId] ?? emptyInstanceStats();
    byNodeId[instance.nodeId] = bucket;

    bucket.total += 1;
    overall.total += 1;

    const status = (instance.status ?? 'normal').trim();
    const state = (instance.state ?? '').trim().toLowerCase();
    const anomaly = inspectInstanceAnomaly(instance);
    if (anomaly !== null) {
      bucket.abnormal += 1;
      overall.abnormal += 1;
    }

    if (status !== '' && status !== 'normal') {
      bucket.other += 1;
      overall.other += 1;
      continue;
    }

    if (state === 'running') {
      bucket.running += 1;
      overall.running += 1;
    } else if (state === 'stopped' || state === 'exited') {
      bucket.stopped += 1;
      overall.stopped += 1;
    } else {
      bucket.other += 1;
      overall.other += 1;
    }
  }

  return { overall, byNodeId };
}

export interface NodePluginIssueDetail {
  pluginId: string;
  pluginName: string;
  severity: 'danger' | 'warning';
  reason: string;
}

export interface NodePluginSummary {
  checked: boolean;
  installedCount: number;
  enabledCount: number;
  readyCount: number;
  problemCount: number;
  issues: NodePluginIssueDetail[];
}

export function summarizeNodePlugins(
  inventory: NodePluginInventory | undefined,
): NodePluginSummary {
  if (inventory === undefined) {
    return {
      checked: false,
      installedCount: 0,
      enabledCount: 0,
      readyCount: 0,
      problemCount: 0,
      issues: [],
    };
  }

  const readyIds = new Set(inventory.capabilities.map((cap) => cap.pluginId));
  const issues: NodePluginIssueDetail[] = [];
  let enabledCount = 0;

  for (const plugin of inventory.installed) {
    const pluginId = plugin.metadata.pluginId;
    const pluginName = (plugin.metadata.name ?? '').trim() || pluginId || '未命名插件';
    if (plugin.enabled) {
      enabledCount += 1;
    }

    if (plugin.problem !== undefined) {
      issues.push({
        pluginId,
        pluginName,
        severity: 'danger',
        reason: plugin.problem.message.trim() || plugin.problem.code || '插件报告故障',
      });
      continue;
    }

    if (plugin.uninstallPending) {
      issues.push({
        pluginId,
        pluginName,
        severity: 'warning',
        reason: '插件处于待卸载挂起状态，请前往节点插件区核实。',
      });
      continue;
    }

    if (plugin.enabled && !readyIds.has(pluginId)) {
      issues.push({
        pluginId,
        pluginName,
        severity: 'warning',
        reason: '插件已启用但未进入就绪能力表，可能正在启动或存在依赖未就绪。',
      });
    }
  }

  for (const problem of inventory.catalogProblems) {
    issues.push({
      pluginId: problem.relatedPluginIds?.[0] ?? 'catalog',
      pluginName: '插件目录',
      severity: 'warning',
      reason: problem.message.trim() || problem.code || '插件清单存在问题',
    });
  }

  return {
    checked: true,
    installedCount: inventory.installed.length,
    enabledCount,
    readyCount: readyIds.size,
    problemCount: issues.length,
    issues,
  };
}

export type HealthCategory = 'node' | 'plugin' | 'instance' | 'monitor';
export type OverallHealthStatus = 'healthy' | 'attention' | 'empty' | 'incomplete';

export interface HealthIssue {
  id: string;
  category: HealthCategory;
  severity: 'danger' | 'warning';
  title: string;
  detail: string;
  targetRoute: 'nodes' | 'instances';
  nodeId?: string;
  instanceId?: string;
}

export interface DashboardHealthReport {
  status: OverallHealthStatus;
  issues: HealthIssue[];
  counts: {
    totalIssues: number;
    nodeIssues: number;
    pluginIssues: number;
    instanceIssues: number;
    monitorIssues: number;
  };
}

export interface CollectAdminHealthInput {
  nodes: readonly NodeRecord[];
  instances: readonly InstanceSummary[];
  pluginsByNodeId: Readonly<Record<string, NodePluginInventory | undefined>>;
  pluginErrorsByNodeId: Readonly<Record<string, string | undefined>>;
  resourcesByNodeId: Readonly<Record<string, NodeResourceView | undefined>>;
  /** 核心列表本身读取失败时设为 true，不谎报健康 */
  hasLoadError: boolean;
}

/**
 * 超级管理全局运行健康聚合：
 * - 检测节点离线 / 维护下线 / 未识别状态；
 * - 检测在线节点的插件故障、挂起、启用未就绪、目录问题或清单拉取失败；
 * - 检测在线节点的资源监控异常（failed / notReady）；
 * - 检测实例部署失败、运行异常、到期未停、操作异常等（同节点离线不刷屏重复）。
 */
export function collectAdminHealth(input: CollectAdminHealthInput): DashboardHealthReport {
  const issues: HealthIssue[] = [];
  const offlineNodeIds = new Set<string>();
  const nodeNameById = new Map<string, string>();
  const instanceCounts = summarizeInstancesByNode(input.instances).byNodeId;

  let nodeIssues = 0;
  let pluginIssues = 0;
  let instanceIssues = 0;
  let monitorIssues = 0;

  for (const node of input.nodes) {
    nodeNameById.set(node.id, node.name);
    const affectedInstances = instanceCounts[node.id]?.total ?? 0;

    if (node.status === 'offline') {
      offlineNodeIds.add(node.id);
      nodeIssues += 1;
      const reason = (node.reason ?? '').trim();
      const impactText =
        affectedInstances > 0 ? `（影响 ${affectedInstances} 个已登记实例）` : '';
      issues.push({
        id: `node-offline:${node.id}`,
        category: 'node',
        severity: 'danger',
        title: `节点「${node.name}」离线${impactText}`,
        detail: reason === '' ? '当前无法连接该节点，面板会按退避自动重连。' : reason,
        targetRoute: 'nodes',
        nodeId: node.id,
      });
      continue;
    }

    if (node.status === 'maintenance') {
      nodeIssues += 1;
      issues.push({
        id: `node-maintenance:${node.id}`,
        category: 'node',
        severity: 'warning',
        title: `节点「${node.name}」处于维护下线`,
        detail: '本面板已断开该节点连接，暂停探测与新操作；如需恢复请进入节点管理。',
        targetRoute: 'nodes',
        nodeId: node.id,
      });
      continue;
    }

    if (node.status !== 'online') {
      nodeIssues += 1;
      issues.push({
        id: `node-unknown:${node.id}`,
        category: 'node',
        severity: 'warning',
        title: `节点「${node.name}」状态异常（${node.status || '未识别'}）`,
        detail: '节点未处于在线状态，请前往节点管理核实连接。',
        targetRoute: 'nodes',
        nodeId: node.id,
      });
      continue;
    }

    // 在线节点：核查插件健康
    const pluginError = input.pluginErrorsByNodeId[node.id];
    const inventory = input.pluginsByNodeId[node.id];
    if (pluginError !== undefined && inventory === undefined) {
      pluginIssues += 1;
      issues.push({
        id: `plugin-fetch:${node.id}`,
        category: 'plugin',
        severity: 'warning',
        title: `节点「${node.name}」插件状态读取失败`,
        detail: pluginError,
        targetRoute: 'nodes',
        nodeId: node.id,
      });
    } else if (inventory !== undefined) {
      const summary = summarizeNodePlugins(inventory);
      for (const item of summary.issues) {
        pluginIssues += 1;
        issues.push({
          id: `plugin:${node.id}:${item.pluginId}:${item.reason}`,
          category: 'plugin',
          severity: item.severity,
          title: `节点「${node.name}」插件「${item.pluginName}」异常`,
          detail: item.reason,
          targetRoute: 'nodes',
          nodeId: node.id,
        });
      }
    }

    // 在线节点：核查资源监控插件状态（如已由插件异常报出则不重复）
    const resourceView = input.resourcesByNodeId[node.id];
    const alreadyReportedMonitor = issues.some(
      (issue) =>
        issue.category === 'plugin' &&
        issue.nodeId === node.id &&
        issue.id.includes(':node.monitor:'),
    );
    if (
      !alreadyReportedMonitor &&
      resourceView !== undefined &&
      (resourceView.state === 'failed' || resourceView.state === 'notReady')
    ) {
      monitorIssues += 1;
      issues.push({
        id: `monitor:${node.id}:${resourceView.state}`,
        category: 'monitor',
        severity: resourceView.state === 'failed' ? 'danger' : 'warning',
        title:
          resourceView.state === 'failed'
            ? `节点「${node.name}」资源监控采样失败`
            : `节点「${node.name}」资源监控插件未就绪`,
        detail:
          resourceView.state === 'failed'
            ? '读取 node.monitor 快照失败，请检查插件状态与节点日志。'
            : 'node.monitor 已安装但尚未就绪，请前往节点插件区检查启用状态。',
        targetRoute: 'nodes',
        nodeId: node.id,
      });
    }
  }

  for (const instance of input.instances) {
    const anomaly = inspectInstanceAnomaly(instance, nodeNameById.get(instance.nodeId));
    if (anomaly === null) {
      continue;
    }
    // 已知节点离线产生的附带 nodeOffline 不逐条刷屏，节点离线项已汇总受影响实例数
    if (anomaly.causedByNodeOffline && offlineNodeIds.has(instance.nodeId)) {
      continue;
    }
    instanceIssues += 1;
    issues.push({
      id: `instance:${anomaly.instanceId}:${anomaly.title}`,
      category: 'instance',
      severity: anomaly.severity,
      title: anomaly.title,
      detail: anomaly.detail,
      targetRoute: 'instances',
      nodeId: anomaly.nodeId,
      instanceId: anomaly.instanceId,
    });
  }

  // 严重错误优先排在前面
  issues.sort((left, right) => {
    if (left.severity !== right.severity) {
      return left.severity === 'danger' ? -1 : 1;
    }
    return 0;
  });

  const totalIssues = issues.length;
  let status: OverallHealthStatus;
  if (totalIssues > 0) {
    status = 'attention';
  } else if (input.hasLoadError) {
    status = 'incomplete';
  } else if (input.nodes.length === 0) {
    status = 'empty';
  } else {
    status = 'healthy';
  }

  return {
    status,
    issues,
    counts: {
      totalIssues,
      nodeIssues,
      pluginIssues,
      instanceIssues,
      monitorIssues,
    },
  };
}

/** 普通用户概览健康聚合：仅基于其已分配实例，不触碰任何节点或插件数据 */
export function collectUserHealth(
  instances: readonly InstanceSummary[],
  hasLoadError: boolean,
): DashboardHealthReport {
  const issues: HealthIssue[] = [];
  for (const instance of instances) {
    const anomaly = inspectInstanceAnomaly(instance);
    if (anomaly === null) {
      continue;
    }
    issues.push({
      id: `instance:${anomaly.instanceId}:${anomaly.title}`,
      category: 'instance',
      severity: anomaly.severity,
      title: anomaly.title,
      detail: anomaly.detail,
      targetRoute: 'instances',
      instanceId: anomaly.instanceId,
    });
  }

  issues.sort((left, right) => {
    if (left.severity !== right.severity) {
      return left.severity === 'danger' ? -1 : 1;
    }
    return 0;
  });

  let status: OverallHealthStatus;
  if (issues.length > 0) {
    status = 'attention';
  } else if (hasLoadError) {
    status = 'incomplete';
  } else if (instances.length === 0) {
    status = 'empty';
  } else {
    status = 'healthy';
  }

  return {
    status,
    issues,
    counts: {
      totalIssues: issues.length,
      nodeIssues: 0,
      pluginIssues: 0,
      instanceIssues: issues.length,
      monitorIssues: 0,
    },
  };
}
